/**
 * Target-agnostic edge-function bundler core.
 *
 * Runtimes like workerd and Vercel Node both need each function turned into
 * self-contained ESM files: they do not resolve `npm:`, `jsr:`, or
 * `https:` specifiers at runtime, so every module must be present on disk as a
 * fully-resolved ESM file before the function boots. This module fills that gap
 * by running Bun's bundler (`Bun.build`) over each function's `index.ts`,
 * with the compat bundler plugin (`src/compat/bundler-plugin.ts`) resolving
 * Deno-style specifiers against the same dependency store the Bun gateway
 * runtime uses.
 *
 * Everything backend-specific — the runtime shims injected as a banner/footer,
 * which platform/conditions to resolve under, which specifiers to keep
 * external, and any extra resolver plugins — is supplied by the caller as a
 * {@link BundleProfile}. The core never imports a backend, so a single bundling
 * pipeline serves every target without any of them knowing about the others.
 *
 * Two shapes are produced:
 *
 *  - {@link createBundler} emits one self-contained file per function (the
 *    workerd backend's per-function bundle path).
 *  - {@link bundleAllChunked} emits an entry per function plus shared ESM chunks
 *    via code splitting (the prebuilt/firmware + Vercel Build Output paths), so
 *    common dependencies are stored once. A module a function starts as a
 *    worker thread gets an entry of its own (`./worker-entries.ts`).
 *
 * This module is pure I/O orchestration around `Bun.build`. The test suite
 * drives it with real bundles against the playground fixtures — there is no
 * mock layer because the bundler's behaviour is the contract.
 */

import { existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CompatEnvironment,
  createCompatEnvironment,
} from "../compat/environment.ts";
import {
  compatBundlerPlugin,
  prepareBundleDependencies,
} from "../compat/bundler-plugin.ts";
import { readImportMap } from "../compat/import-map.ts";
import {
  SHARED_RUNTIME_TOKEN_ENV,
  SHARED_RUNTIME_URL_ENV,
  type SharedRuntimeModule,
} from "../backends/workerd/shared-runtime.ts";
import { cjsDynamicImportPlugin } from "./cjs-dynamic-import.ts";
import { mainFieldsPlugin } from "./main-fields.ts";
import type { BundleProfile } from "./profile.ts";
import { planWorkerEntries, workerEntryPlugin } from "./worker-entries.ts";

export type { BundleProfile };

export interface BundleInput {
  /** Logical function name (used as bundle filename and in capnp config). */
  name: string;
  /** Absolute path to the function's `index.ts` entrypoint. */
  entrypoint: string;
}

export interface BundleResult {
  /** Same as input. */
  name: string;
  /** Absolute path to the produced `.js` bundle. */
  bundlePath: string;
  /** Absolute path to the produced sourcemap, or null when there is no separate map file. */
  sourcemapPath: string | null;
  /** Bundle byte size — useful for diagnostics and CI assertions. */
  byteLength: number;
  /** Wall-clock time the bundler spent on this function. */
  durationMs: number;
}

export interface ChunkedBundleChunk {
  /** Manifest-relative POSIX path, e.g. `chunks/chunk-ABC123.js`. */
  file: string;
  /** Absolute path to the emitted chunk file. */
  path: string;
  /** Chunk byte size. */
  byteLength: number;
}

export interface ChunkedBundleResult extends BundleResult {
  /** Manifest-relative POSIX module files required by this worker, entry first. */
  moduleFiles: string[];
}

export interface ChunkedBundleAllResult {
  functions: ChunkedBundleResult[];
  chunks: ChunkedBundleChunk[];
}

export interface SharedModuleInput {
  /** Stable id used in the generated RPC path and prebuilt manifest. */
  id: string;
  /** Absolute source module path on disk. */
  sourcePath: string;
  /** Exported functions to expose through the shared runtime. */
  exportNames: readonly string[];
}

/**
 * @deprecated Use {@link SharedModuleInput}. Retained as an alias so existing
 * importers (bun backend, tests) keep compiling.
 */
export type WorkerdSharedModuleInput = SharedModuleInput;

/** `true` and `"linked"` write a separate `.map` file next to each output. */
export type SourcemapOption = boolean | "linked" | "inline";

export interface BundlerOptions {
  /**
   * Backend bundling profile (banner/footer, platform/conditions, externals).
   * Owned by the backend; the core never branches on a target.
   */
  profile: BundleProfile;
  /**
   * Directory to write bundles into. Files are named `<name>.js` (+
   * `<name>.js.map` with linked sourcemaps). Created if missing.
   */
  outDir: string;
  /**
   * Path to the host project's `deno.json[c]`, read only for its import map
   * (`imports` / `scopes`). Optional — when omitted (or missing on disk) no
   * import map is applied.
   */
  configPath?: string;
  /**
   * Separate `.map` files (`true` or `"linked"`), maps inside the bundle
   * (`"inline"`), or none (`false`). Defaults to `"linked"` for
   * production-style debugging without bloating the bundle.
   */
  sourcemap?: SourcemapOption;
  /**
   * Modules that should be owned by the gateway process, not by each isolate.
   * Imports that resolve to one of these source paths are replaced with
   * generated RPC stubs.
   */
  sharedModules?: readonly SharedModuleInput[];
}

/** A per-function bundler whose configuration is captured once. */
export interface Bundler {
  /** Bundle a single function. */
  bundle(input: BundleInput): Promise<BundleResult>;
  /** Bundle every function with bounded concurrency. */
  bundleAll(
    inputs: BundleInput[],
    opts?: { concurrency?: number },
  ): Promise<BundleResult[]>;
}

export interface SharedBundleResult extends SharedRuntimeModule {
  byteLength: number;
  durationMs: number;
}

/**
 * Dependency store + remote cache, shared per (cwd, deps dir) so every
 * bundler in the process funnels installs through ONE dependency manager —
 * its install queue is what keeps concurrent builds from racing `bun
 * install` in the same store.
 */
const compatStores = new Map<string, Omit<CompatEnvironment, "importMap" | "configPath">>();

/**
 * Deno-compat resolution for a build: npm:/jsr: via the managed store,
 * https: via the remote cache, and the import map of `configPath` (only —
 * an omitted config means "no import map", never auto-discovery). The
 * import map is re-read per call so long-lived hosts pick up edits.
 */
function compatEnvironmentFor(configPath: string | undefined): CompatEnvironment {
  const config = configPath && existsSync(configPath) ? configPath : undefined;
  const key = `${process.cwd()}\0${process.env["1TUBE_DEPS_DIR"] ?? ""}`;
  let store = compatStores.get(key);
  if (!store) {
    const { deps, remote } = createCompatEnvironment({ configPath: config });
    store = { deps, remote };
    compatStores.set(key, store);
  }
  return { ...store, importMap: readImportMap(config), configPath: config };
}

/**
 * Bun's `isBuiltin` also reports modules Bun ships itself (`ws`, `undici`,
 * `bun`, `bun:*`). Bundles run on Node/workerd, where those are ordinary
 * npm packages that must be bundled.
 */
const BUN_ONLY_BUILTINS = new Set(["bun", "ws", "undici"]);

function isNodeBuiltin(spec: string): boolean {
  const head = spec.split("/", 1)[0];
  return isBuiltin(spec) && !spec.startsWith("bun:") && !BUN_ONLY_BUILTINS.has(head);
}

/**
 * The namespace of the browser polyfills Bun ships for Node builtins. Under
 * the `browser` platform the bundler answers a builtin name with one of them
 * when no package of that name is installed.
 */
const BUNDLER_POLYFILL_NAMESPACE = "node";

/**
 * Node builtins stay external for every target, as they did under Deno's
 * loader: `node:*` always, and a bare builtin name (`buffer`, `crypto`, …)
 * when no installed package answers to it — a package that ships its own
 * polyfill dependency (the npm `buffer` package) still gets it bundled, while
 * the bundler's own polyfill never is. The runtime supplies the module
 * (workerd via `nodejs_compat`, Vercel's Node itself).
 */
function nodeBuiltinsPlugin(): Bun.BunPlugin {
  return {
    name: "1tube-node-builtins",
    setup(build) {
      build.onResolve({ filter: /^node:/ }, (args) => ({
        path: args.path,
        external: true,
      }));
      build.onResolve({ filter: /^[a-z_][a-z0-9_/]*$/ }, async (args) => {
        if (!isNodeBuiltin(args.path)) return undefined;
        // Never answer a probe — ours or another plugin's — with another
        // probe: two probing plugins would bounce a specifier forever.
        const data = args.pluginData as { builtinProbe?: boolean; probe?: boolean } | undefined;
        if (data?.builtinProbe || data?.probe) return undefined;
        const probe = await build.resolve(args.path, {
          importer: args.importer,
          kind: args.kind,
          resolveDir: args.resolveDir,
          namespace: args.namespace,
          pluginData: { builtinProbe: true },
        });
        if (
          probe.errors.length === 0 && !probe.external &&
          probe.namespace !== BUNDLER_POLYFILL_NAMESPACE
        ) {
          return probe;
        }
        return { path: `node:${args.path}`, external: true };
      });
    },
  };
}

/**
 * Install every npm:/jsr: package reachable from `inputs` in one batch
 * before the build runs. The plugin's resolver is synchronous, so anything
 * missed here would fall back to a blocking per-package install mid-build.
 * Returns the worker modules each input references, by input name.
 */
async function prepareInputs(
  env: CompatEnvironment,
  inputs: readonly BundleInput[],
): Promise<Map<string, readonly string[]>> {
  if (inputs.length === 0) return new Map();
  return await prepareBundleDependencies(inputs, env);
}

function sharedModuleStubSource(module: SharedModuleInput): string {
  const exports = module.exportNames.map((name) =>
    `export async function ${name}(...args) {
  return await callShared(${JSON.stringify(name)}, args);
}`
  ).join("\n\n");
  return `
const RUNTIME_URL_ENV = ${JSON.stringify(SHARED_RUNTIME_URL_ENV)};
const RUNTIME_TOKEN_ENV = ${JSON.stringify(SHARED_RUNTIME_TOKEN_ENV)};
const MODULE_ID = ${JSON.stringify(module.id)};

function env(name) {
  const v = globalThis.Deno?.env?.get?.(name) ?? globalThis.process?.env?.[name];
  return typeof v === "string" ? v : "";
}

async function callShared(exportName, args) {
  const base = env(RUNTIME_URL_ENV);
  const token = env(RUNTIME_TOKEN_ENV);
  if (!base || !token) {
    throw new Error("1tube shared runtime is not configured");
  }
  const res = await fetch(
    base + "/modules/" + encodeURIComponent(MODULE_ID) + "/call/" + encodeURIComponent(exportName),
    {
    method: "POST",
    headers: {
      "authorization": "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ args }),
    },
  );
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(payload?.error || "1tube shared runtime request failed");
  }
  return payload.value;
}

${exports}
`;
}

function importerToPath(importer: string): string | null {
  if (!importer) return null;
  try {
    if (importer.startsWith("file:")) return fileURLToPath(importer);
    return importer;
  } catch {
    return null;
  }
}

function resolveLocalImport(args: Bun.OnResolveArgs): string | null {
  if (
    !args.path.startsWith(".") && !args.path.startsWith("/") &&
    !/^[A-Za-z]:[\\/]/.test(args.path)
  ) {
    return null;
  }
  if (args.path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(args.path)) {
    return resolvePath(args.path);
  }
  const importerPath = importerToPath(args.importer);
  if (!importerPath) return null;
  return resolvePath(dirname(importerPath), args.path);
}

function sharedModulesExternalPlugin(
  sharedModules: readonly SharedModuleInput[],
): Bun.BunPlugin {
  const byPath = new Map(
    sharedModules.map((m) => [resolvePath(m.sourcePath), m]),
  );
  return {
    name: "1tube-shared-modules",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        const resolved = resolveLocalImport(args);
        if (!resolved) return null;
        const mod = byPath.get(resolved);
        if (!mod) return null;
        return { path: mod.id, namespace: "1tube-shared-runtime" };
      });
      build.onLoad(
        { filter: /.*/, namespace: "1tube-shared-runtime" },
        (args) => ({
          contents: sharedModuleStubSource(
            sharedModules.find((m) => m.id === args.path)!,
          ),
          loader: "js",
        }),
      );
    },
  };
}

/**
 * Where the entry modules of a code-split build are written for the bundler,
 * below the output directory, and removed when the build is over. An entry
 * module's place in it is its output's place in the output directory.
 */
const ENTRY_MODULE_DIR = ".1tube-entries";

/** Where a build puts an entry module and a shared chunk, relative to its output directory. */
const CHUNKED_NAMING = {
  entry: "[dir]/[name].[ext]",
  chunk: "chunks/[name]-[hash].[ext]",
} as const;

/**
 * Identifiers every bundle keeps as run-time reads. The bundler would
 * otherwise replace `process.env.NODE_ENV` with a value of its own, and a
 * function has to see the one of the process it runs in.
 */
const RUNTIME_DEFINES: Readonly<Record<string, string>> = {
  "process.env.NODE_ENV": "process.env.NODE_ENV",
};

function toPosix(path: string): string {
  return path.replace(/\\/g, "/");
}

function entryProxySource(entrypoint: string, profile: BundleProfile): string {
  return `${profile.banner}
await import(${JSON.stringify(entrypoint)});
${profile.footer}
`;
}

function sourcemapMode(option: SourcemapOption | undefined): "linked" | "inline" | "none" {
  if (option === undefined || option === true || option === "linked") return "linked";
  return option === "inline" ? "inline" : "none";
}

/**
 * Minification that leaves every expression as it was written. Rewriting
 * them would put a constant into the `import()` or `require()` it is passed
 * to, and the bundler would then bundle a module that the source loads at run
 * time on purpose.
 */
const MINIFIED = { whitespace: true, identifiers: true, syntax: false } as const;

/**
 * What every build of a profile shares: how it resolves and what it replaces.
 * `workerEntries` are the worker modules the build emits an entry for, with
 * each one's output file; a build without them refuses a worker reference.
 */
function profileBuildConfig(
  profile: BundleProfile,
  plugins: Bun.BunPlugin[],
  workerEntries: ReadonlyMap<string, string> = new Map(),
) {
  return {
    plugins: [
      // First: a worker reference is not an import of the module it names.
      workerEntryPlugin(profile, workerEntries),
      ...plugins,
      // Last, so it sees what every other resolver made of an import.
      mainFieldsPlugin(profile.mainFields),
    ],
    format: "esm",
    target: profile.platform,
    conditions: [...profile.conditions],
    // `external` is applied before any plugin's onResolve, so these
    // specifiers are never resolved (e.g. optional native deps a library
    // require()s behind a try/catch).
    ...(profile.external ? { external: [...profile.external] } : {}),
    define: { ...RUNTIME_DEFINES, ...profile.define },
    // No variable of the building machine's environment is written into a bundle.
    env: "disable",
    // Unused npm surface (e.g. server-only Supabase code paths) is dropped.
    treeShaking: true,
    // Failures are thrown, with every message of the build (see describeBuildFailure).
    throw: true,
  } as const satisfies Partial<Bun.BuildConfig>;
}

/** Source that opens an output file: the profile's preamble, then whatever else belongs at the top. */
function openingSource(...parts: Array<string | undefined>): string | undefined {
  const present = parts.filter((part): part is string => !!part);
  return present.length > 0 ? present.join("\n") : undefined;
}

/** The messages of a failed build, one per line, each after the place it points at. */
function describeBuildFailure(err: unknown): string {
  const messages: unknown[] = err instanceof AggregateError ? err.errors : [err];
  return messages.map((message) => {
    if (message instanceof BuildMessage || message instanceof ResolveMessage) {
      const at = message.position;
      const where = at?.file ? `${at.file}:${at.line}:${at.column}: ` : "";
      return `${where}${message.level}: ${message.message}`;
    }
    return message instanceof Error ? message.message : String(message);
  }).join("\n");
}

/**
 * A build has to consist of JavaScript alone. An import the bundler has no
 * JavaScript form for (a `.wasm` or `.node` file, an image) comes out as a
 * separate asset file, which neither target is given next to its modules.
 */
function assertJavaScriptOnly(result: Bun.BuildOutput, profile: BundleProfile): void {
  const assets = result.outputs.filter((output) => output.kind === "asset");
  if (assets.length === 0) return;
  throw new Error(
    `${profile.id} bundle imports ${assets.length} file(s) that cannot be bundled as JavaScript: ${
      assets.map((asset) => toPosix(asset.path).split("/").pop()).sort().join(", ")
    }`,
  );
}

/**
 * Construct a per-function bundler. It holds no state apart from its
 * configuration, captured in the closure.
 */
export function createBundler(
  opts: BundlerOptions & {
    /** Emit minified output. Defaults to false (keeps readable stack traces). */
    minify?: boolean;
  },
): Bundler {
  const profile = opts.profile;
  const sourcemap = sourcemapMode(opts.sourcemap);

  // The compat plugin resolves npm:/jsr:/https:/import-map specifiers
  // through the same dependency store the Bun runtime uses, so a bundle
  // binds to exactly the package versions a local run would. Created once
  // and reused across builds; pinning lives in `.1tube/deps/bun.lock`.
  const env = compatEnvironmentFor(opts.configPath);
  const sharedModules = opts.sharedModules ?? [];
  const config = profileBuildConfig(profile, [
    ...(profile.resolverPlugins ?? []),
    ...(sharedModules.length > 0
      ? [sharedModulesExternalPlugin(sharedModules)]
      : []),
    nodeBuiltinsPlugin(),
    compatBundlerPlugin(env),
  ]);
  const banner = openingSource(profile.outputPreamble, profile.banner);

  const buildOne = async (input: BundleInput): Promise<BundleResult> => {
    const start = performance.now();
    const outfile = join(opts.outDir, `${input.name}.js`);

    let result: Bun.BuildOutput;
    try {
      result = await Bun.build({
        ...config,
        // Absolute path: the bundler's own resolver takes the entry, the
        // compat plugin only claims Deno-style specifiers inside it.
        entrypoints: [input.entrypoint],
        outdir: opts.outDir,
        naming: { entry: `${input.name}.[ext]` },
        ...(banner ? { banner } : {}),
        footer: profile.footer,
        sourcemap,
        minify: opts.minify ? MINIFIED : false,
      });
      assertJavaScriptOnly(result, profile);
    } catch (err) {
      // Name the function first so the operator immediately knows which one
      // broke without scanning the (potentially long) list of messages.
      throw new Error(
        `${profile.id} bundle failed for function "${input.name}" (${input.entrypoint})\n${
          describeBuildFailure(err)
        }`,
        { cause: err instanceof Error ? err : undefined },
      );
    }

    const entry = result.outputs.find((output) => output.kind === "entry-point");
    if (!entry || resolvePath(entry.path) !== resolvePath(outfile)) {
      throw new Error(
        `${profile.id} bundle for function "${input.name}" was written to ${
          entry?.path ?? "no file"
        }, not ${outfile}`,
      );
    }

    return {
      name: input.name,
      bundlePath: outfile,
      sourcemapPath: sourcemap === "linked" ? `${outfile}.map` : null,
      byteLength: entry.size,
      durationMs: performance.now() - start,
    };
  };

  return {
    async bundle(input) {
      await mkdir(opts.outDir, { recursive: true });
      await prepareInputs(env, [input]);
      return await buildOne(input);
    },
    async bundleAll(inputs, runOpts = {}) {
      await mkdir(opts.outDir, { recursive: true });
      await prepareInputs(env, inputs);
      // Every build already spreads over the bundler's thread pool, so a few
      // at a time keep a 50-function project from thrashing a laptop.
      const concurrency = Math.max(1, runOpts.concurrency ?? 4);
      const results: BundleResult[] = new Array(inputs.length);
      let cursor = 0;
      const workers = Array.from(
        { length: Math.min(concurrency, inputs.length) },
        async () => {
          while (true) {
            const i = cursor++;
            if (i >= inputs.length) return;
            results[i] = await buildOne(inputs[i]);
          }
        },
      );
      await Promise.all(workers);
      return results;
    },
  };
}

/**
 * Bundle every function in one code-split build: an entry module per
 * function under `functions/`, one per worker module under `workers/`, and
 * the modules they share under `chunks/`. The output is always minified.
 */
export async function bundleAllChunked(
  opts: BundlerOptions & {
    inputs: BundleInput[];
  },
): Promise<ChunkedBundleAllResult> {
  await mkdir(opts.outDir, { recursive: true });
  const start = performance.now();
  const profile = opts.profile;
  const sourcemap = sourcemapMode(opts.sourcemap);
  const sharedModules = opts.sharedModules ?? [];
  const env = compatEnvironmentFor(opts.configPath);
  const workersByFunction = await prepareInputs(env, opts.inputs);
  // A profile without worker threads gets no worker entries: the reference
  // itself fails the build, at the import that makes it.
  const workerEntries = profile.workerThreads
    ? planWorkerEntries(
      [...workersByFunction.values()].flat(),
      opts.inputs.map((input) => input.entrypoint),
    )
    : new Map<string, string>();
  const config = profileBuildConfig(profile, [
    // Splitting turns `import()` of a CommonJS module into a default-only
    // chunk. Runs first so it sees the dynamic import before the probing
    // resolvers below claim it; its own probe still goes through all of them.
    cjsDynamicImportPlugin(),
    // Backend resolver plugins (e.g. node-builtin externalisation) must run
    // before the compat plugin gets a chance to resolve those specifiers.
    ...(profile.resolverPlugins ?? []),
    ...(sharedModules.length > 0
      ? [sharedModulesExternalPlugin(sharedModules)]
      : []),
    nodeBuiltinsPlugin(),
    compatBundlerPlugin(env),
  ], workerEntries);

  // Each function gets an entry module that sets up the profile's runtime,
  // loads the function and exports the profile's handler. A worker's entry
  // module loads the worker module and nothing else.
  const entryRoot = join(opts.outDir, ENTRY_MODULE_DIR);
  const entryModules = new Map<string, string>();
  for (const input of opts.inputs) {
    entryModules.set(
      join(entryRoot, "functions", `${input.name}.js`),
      entryProxySource(input.entrypoint, profile),
    );
  }
  for (const [module, file] of workerEntries) {
    entryModules.set(join(entryRoot, file), `import ${JSON.stringify(module)};\n`);
  }

  let result: Bun.BuildOutput;
  try {
    for (const [path, source] of entryModules) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, source);
    }
    result = await Bun.build({
      ...config,
      entrypoints: [...entryModules.keys()],
      root: entryRoot,
      outdir: opts.outDir,
      naming: CHUNKED_NAMING,
      splitting: true,
      // The chunks are loaded by the runtime's module loader. The `browser`
      // platform would otherwise add code that announces them to a document.
      modulePreload: false,
      // Written at the top of every output file, entry modules and chunks alike.
      ...(profile.outputPreamble ? { banner: profile.outputPreamble } : {}),
      sourcemap,
      minify: MINIFIED,
      legalComments: "none",
      metafile: true,
    });
    assertJavaScriptOnly(result, profile);
  } catch (err) {
    throw new Error(
      `${profile.id} chunked bundle failed\n${describeBuildFailure(err)}`,
      { cause: err instanceof Error ? err : undefined },
    );
  } finally {
    await rm(entryRoot, { recursive: true, force: true });
  }
  if (!result.metafile) {
    throw new Error(`${profile.id} chunked bundle produced no metafile`);
  }

  // The metafile names every output relative to the output directory, and
  // the outputs each of them imports the same way.
  const outputFile = (key: string): string => toPosix(key).replace(/^\.\//, "");
  const sizeByFile = new Map<string, number>();
  const importsByFile = new Map<string, string[]>();
  for (const [key, output] of Object.entries(result.metafile.outputs)) {
    const file = outputFile(key);
    if (!file.endsWith(".js")) continue;
    sizeByFile.set(file, output.bytes);
    importsByFile.set(file, output.imports.map((i) => outputFile(i.path)));
  }

  const collectReachable = (entry: string): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    const visit = (file: string) => {
      // An import of something outside the build (a Node builtin) is no file of ours.
      if (seen.has(file) || !sizeByFile.has(file)) return;
      seen.add(file);
      out.push(file);
      for (const dep of importsByFile.get(file) ?? []) visit(dep);
    };
    visit(entry);
    return out;
  };

  const chunks: ChunkedBundleChunk[] = [...sizeByFile.keys()]
    .filter((file) => file.startsWith("chunks/"))
    .sort()
    .map((file) => ({
      file,
      path: join(opts.outDir, file),
      byteLength: sizeByFile.get(file)!,
    }));

  const durationMs = performance.now() - start;
  const functions: ChunkedBundleResult[] = [];
  for (const input of opts.inputs) {
    const entry = `functions/${input.name}.js`;
    const byteLength = sizeByFile.get(entry);
    if (byteLength === undefined) {
      throw new Error(
        `${profile.id} chunked bundle missing entry output for ${input.name}`,
      );
    }
    const bundlePath = join(opts.outDir, entry);
    // What the function loads by import, then what its workers load: a worker
    // entry is reached by its URL, which no import of the build shows.
    const moduleFiles = new Set(collectReachable(entry));
    for (const module of workersByFunction.get(input.name) ?? []) {
      const workerFile = workerEntries.get(module);
      if (workerFile) for (const file of collectReachable(workerFile)) moduleFiles.add(file);
    }
    functions.push({
      name: input.name,
      bundlePath,
      sourcemapPath: sourcemap === "linked" ? `${bundlePath}.map` : null,
      byteLength,
      durationMs: durationMs / Math.max(1, opts.inputs.length),
      moduleFiles: [...moduleFiles],
    });
  }

  return { functions, chunks };
}

/** Bundle a gateway-owned shared module into one minified file, `<id>.js`. */
export async function bundleSharedModule(opts: {
  /** Backend bundling profile (resolution platform/conditions). */
  profile: BundleProfile;
  module: SharedModuleInput;
  outDir: string;
  configPath?: string;
}): Promise<SharedBundleResult> {
  await mkdir(opts.outDir, { recursive: true });
  const start = performance.now();
  const profile = opts.profile;
  const outfile = join(opts.outDir, `${opts.module.id}.js`);
  const env = compatEnvironmentFor(opts.configPath);
  await prepareInputs(env, [{
    name: opts.module.id,
    entrypoint: opts.module.sourcePath,
  }]);
  let result: Bun.BuildOutput;
  try {
    result = await Bun.build({
      ...profileBuildConfig(profile, [
        ...(profile.resolverPlugins ?? []),
        nodeBuiltinsPlugin(),
        compatBundlerPlugin(env),
      ]),
      entrypoints: [opts.module.sourcePath],
      outdir: opts.outDir,
      naming: { entry: `${opts.module.id}.[ext]` },
      ...(profile.outputPreamble ? { banner: profile.outputPreamble } : {}),
      sourcemap: "none",
      minify: MINIFIED,
      legalComments: "none",
    });
    assertJavaScriptOnly(result, profile);
  } catch (err) {
    throw new Error(
      `${profile.id} bundle failed for shared module "${opts.module.id}" (${opts.module.sourcePath})\n${
        describeBuildFailure(err)
      }`,
      { cause: err instanceof Error ? err : undefined },
    );
  }
  const entry = result.outputs.find((output) => output.kind === "entry-point");
  if (!entry || resolvePath(entry.path) !== resolvePath(outfile)) {
    throw new Error(
      `${profile.id} bundle for shared module "${opts.module.id}" was written to ${
        entry?.path ?? "no file"
      }, not ${outfile}`,
    );
  }
  return {
    id: opts.module.id,
    bundlePath: outfile,
    exportNames: opts.module.exportNames,
    byteLength: entry.size,
    durationMs: performance.now() - start,
  };
}

function moduleIdFromPath(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? "shared";
  return base.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_-]/g, "-");
}

function extractExportedFunctionNames(source: string): string[] {
  const names = new Set<string>();
  for (
    const match of source.matchAll(
      /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g,
    )
  ) {
    names.add(match[1]);
  }
  for (
    const match of source.matchAll(
      /export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g,
    )
  ) {
    names.add(match[1]);
  }
  for (
    const match of source.matchAll(
      /export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*async\s+/g,
    )
  ) {
    names.add(match[1]);
  }
  return [...names].sort();
}

async function maybeSharedModule(
  path: string,
): Promise<SharedModuleInput | null> {
  try {
    if (!(await stat(path)).isFile()) return null;
    const source = await readFile(path, "utf8");
    const exportNames = extractExportedFunctionNames(source);
    if (exportNames.length === 0) {
      throw new Error(`shared module ${path} does not export any functions`);
    }
    return {
      id: moduleIdFromPath(path),
      sourcePath: resolvePath(path),
      exportNames,
    };
  } catch (err) {
    if ((err as { code?: string })?.code === "ENOENT") return null;
    throw err;
  }
}

export async function discoverSharedModules(
  functionsDir: string,
  explicitPaths: readonly string[] = [],
): Promise<SharedModuleInput[]> {
  const root = resolvePath(functionsDir);
  const candidates = explicitPaths.length > 0
    ? explicitPaths.map((p) =>
      /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") ? p : resolvePath(root, p)
    )
    : [];

  // Built-in convention: if a Supabase-style profile cache exists, run
  // it as a gateway-owned shared module unless the caller already named it.
  const defaultProfile = join(root, "_shared", "profile-cache.ts");
  if (!candidates.some((p) => resolvePath(p) === resolvePath(defaultProfile))) {
    candidates.push(defaultProfile);
  }

  const out: SharedModuleInput[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = resolvePath(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const mod = await maybeSharedModule(resolved);
    if (mod) out.push(mod);
  }
  return out;
}

/**
 * Convenience: discover function entrypoints under `functionsDir` (one
 * subdirectory per function, each containing `index.ts`) and return the
 * canonical `BundleInput[]`. Mirrors `src/discovery.ts` filtering rules so
 * every backend sees the same function set as the Bun backend.
 */
export async function discoverEntrypoints(
  functionsDir: string,
): Promise<BundleInput[]> {
  const root = resolvePath(functionsDir);
  const out: BundleInput[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith("_") || entry.name.endsWith("_shared")) continue;
    const indexPath = join(root, entry.name, "index.ts");
    try {
      if (!(await stat(indexPath)).isFile()) continue;
    } catch {
      continue;
    }
    out.push({ name: entry.name, entrypoint: indexPath });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
