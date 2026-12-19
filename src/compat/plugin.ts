/**
 * The Bun runtime plugin that lets unmodified Supabase/Deno edge functions
 * load under Bun.
 *
 *   npm:pkg@range/sub     → host node_modules or the managed store (deps.ts)
 *   jsr:@scope/pkg@range  → npm.jsr.io compat package in the managed store
 *   https://… / http://…  → fetched + cached + rewritten (remote.ts)
 *   import-map aliases    → deno.json `imports` / `scopes` (import-map.ts)
 *   shared modules        → the gateway-owned singleton (shared-runtime.ts)
 *   shared dependencies   → one package instance for all functions (shared-deps.ts)
 *   worker references     → the URL of the worker's module (worker-reference.ts)
 *
 * All of it happens at resolve time. Bun hands every import to a runtime
 * plugin's `onResolve` — bare, relative and scheme-prefixed alike — so an
 * import made by a source file under a function root is answered here: an
 * alias resolves to its target, a shared module to its `1tube-shared` stub,
 * anything a function imports from outside its own directory to a
 * `1tube-dep` stub. Source files are never read or changed; Bun loads them
 * itself, so positions in stack traces are the ones on disk.
 *
 * `Bun.plugin()` is process-global and cannot be unregistered, so the
 * resolvers read everything from a mutable {@link CompatState}; the gateway
 * (and tests) reconfigure it via {@link configureCompat}. Every
 * `Bun.ModuleGraph` the function host creates resolves through it.
 */

import { isBuiltin } from "node:module";
import { dirname, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DependencyManager } from "./deps.ts";
import { type ImportMap, resolveImportMap } from "./import-map.ts";
import type { RemoteModuleCache } from "./remote.ts";
import type { SharedDependencies } from "./shared-deps.ts";
import {
  isRemoteSpecifier,
  parseJsrSpecifier,
  parseNpmSpecifier,
  parsePackageSpecifier,
} from "./specifiers.ts";
import { installWorkerReferences } from "./worker-reference.ts";

/** Namespace for modules the remote cache serves. */
const REMOTE_NS = "1tube-remote";
/** Scheme/namespace for the re-export stubs of shared modules. */
const SHARED_NS = "1tube-shared";
/** Scheme/namespace for the re-export stubs of shared dependencies. */
const DEP_NS = "1tube-dep";

/**
 * Gateway-side registry of shared modules. Function graphs importing a
 * shared source path receive a stub that re-exports from here.
 */
export interface SharedModuleProvider {
  /** Absolute source path → module id, for paths currently loaded. */
  idForPath(absPath: string): string | undefined;
  /** Export names of a loaded module (stub generation). */
  exportNames(id: string): readonly string[];
}

export interface CompatState {
  deps: DependencyManager | null;
  remote: RemoteModuleCache | null;
  importMap: ImportMap | undefined;
  shared: SharedModuleProvider | null;
  /**
   * When set, everything a function imports from outside its own
   * directory (packages and local shared code) shares one instance.
   */
  sharedDeps: SharedDependencies | null;
  /** The functions root: decides which files are "function-own". */
  functionsDir: string | undefined;
}

const state: CompatState = {
  deps: null,
  remote: null,
  importMap: undefined,
  shared: null,
  sharedDeps: null,
  functionsDir: undefined,
};

/** Global handle the shared-module stubs read from. */
export const SHARED_REGISTRY_KEY = Symbol.for("1tube.sharedModules");

/** 1tube's own sources never get their imports redirected. */
const OWN_SRC = dirname(dirname(fileURLToPath(import.meta.url))) + sep;

let installed = false;

/**
 * Directories whose source files get their imports redirected (no trailing
 * separator). Roots accumulate for the life of the process.
 */
const functionRoots = new Set<string>();

/**
 * Update the shared state. `functionRoots` registers directories whose
 * source files get import redirection (import maps, shared modules, shared
 * dependencies).
 */
export function configureCompat(
  next: Partial<CompatState> & { functionRoots?: readonly string[] },
): void {
  const { functionRoots: roots, ...rest } = next;
  Object.assign(state, rest);
  // The first root is the functions dir unless one was given explicitly.
  if (!("functionsDir" in next) && roots?.length) {
    state.functionsDir = roots[0].replace(/[\\/]+$/, "");
  }
  installCompatPlugin();
  for (const root of roots ?? []) functionRoots.add(root.replace(/[\\/]+$/, ""));
}

export function compatState(): Readonly<CompatState> {
  return state;
}

function isDependencyPath(p: string): boolean {
  return p.includes(`${sep}node_modules${sep}`) || p.includes("/node_modules/");
}

function requireDeps(): DependencyManager {
  if (!state.deps) {
    throw new Error("[1tube] npm:/jsr: specifiers need the dependency manager (configureCompat)");
  }
  return state.deps;
}

// ---------------------------------------------------------------------------
// Import redirection
// ---------------------------------------------------------------------------

/** Where an import loads from instead of where Bun would resolve it. */
export interface ImportRedirect {
  path: string;
  namespace?: string;
}

/** A JavaScript or TypeScript module file, by extension. */
const MODULE_FILE = /\.[cm]?[jt]sx?$/i;

/**
 * True for a source file whose imports are redirected: a module file under
 * a function root, outside `node_modules` and outside 1tube itself.
 *
 * `Bun.resolveSync(spec, dir)` and a graph's entry import reach `onResolve`
 * as well, with a directory or the graph itself as the importer. Neither is
 * a module file, so the gateway's own lookups (the dep-graph, the
 * dependency manager) always get Bun's plain answer.
 */
export function isRedirectedSource(importer: string): boolean {
  if (!MODULE_FILE.test(importer) || importer.startsWith(OWN_SRC)) return false;
  for (const root of functionRoots) {
    if (!importer.startsWith(root)) continue;
    const rest = importer.slice(root.length);
    if ((rest.startsWith("/") || rest.startsWith("\\")) && !isDependencyPath(rest)) return true;
  }
  return false;
}

/**
 * True for files inside a function's own directory
 * (`<functionsDir>/<name>/…`, `<name>` not `_`-prefixed / `_shared`-suffixed).
 * Everything else a function imports is shared code.
 */
export function isFunctionOwnFile(path: string): boolean {
  const root = state.functionsDir;
  if (!root || !path.startsWith(root)) return false;
  const rest = path.slice(root.length).replace(/^[\\/]+/, "");
  const slash = rest.search(/[\\/]/);
  if (slash <= 0) return false; // a file directly in the root
  const seg = rest.slice(0, slash);
  return !seg.startsWith("_") && !seg.startsWith(".") && !seg.endsWith("_shared") &&
    seg !== "node_modules";
}

function isPackageSpecifier(spec: string): boolean {
  if (parsePackageSpecifier(spec) || isRemoteSpecifier(spec)) return true;
  if (hasScheme(spec)) return false; // node:, bun:, data:, …
  if (spec.startsWith(".") || spec.startsWith("/")) return false;
  return !isBuiltin(spec);
}

function hasScheme(spec: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(spec);
}

function isPathLike(spec: string): boolean {
  return spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(spec);
}

/**
 * The file URL of the importer, as the import map wants it. Imports arrive
 * file by file, so remembering the last one saves most conversions.
 */
let lastImporter = "";
let lastImporterUrl = "";
function importerUrl(importer: string): string {
  if (importer !== lastImporter) {
    lastImporter = importer;
    lastImporterUrl = pathToFileURL(importer).href;
  }
  return lastImporterUrl;
}

/**
 * Where `spec`, imported by the source file `importer`, loads from — or
 * undefined when Bun's own resolution is already right.
 *
 *   - an import-map alias resolves to its target;
 *   - a shared module resolves to its stub, unless the importer is itself a
 *     shared module (they live in one graph and import each other directly);
 *   - with shared dependencies on, whatever a function's own file imports
 *     from outside its directory — packages and local shared code — resolves
 *     to a stub of the one shared instance. Shared code itself imports
 *     directly, so its internal (possibly cyclic) imports stay native.
 *
 * An alias target Bun cannot find throws its resolution error, which names
 * the target.
 */
export function redirectImport(spec: string, importer: string): ImportRedirect | undefined {
  const mapped = state.importMap
    ? resolveImportMap(spec, importerUrl(importer), state.importMap)
    : null;
  let target = mapped ?? spec;
  if (target.startsWith("file://")) target = fileURLToPath(target);

  const shareFromHere = state.sharedDeps !== null && isFunctionOwnFile(importer);

  if (isPathLike(target)) {
    if (mapped === null && !state.shared && !shareFromHere) return undefined;
    let abs: string | null = null;
    try {
      abs = Bun.resolveSync(target, dirname(importer));
    } catch {
      // Not resolvable (yet): Bun reports it, below or on its own.
    }
    if (abs !== null) {
      if (
        state.shared && state.shared.idForPath(importer) === undefined &&
        state.shared.idForPath(abs) !== undefined
      ) {
        return { path: abs, namespace: SHARED_NS };
      }
      if (shareFromHere && !isFunctionOwnFile(abs)) return { path: abs, namespace: DEP_NS };
    }
    if (mapped === null) return undefined;
    return { path: abs ?? Bun.resolveSync(target, dirname(importer)) };
  }

  if (shareFromHere && isPackageSpecifier(target)) {
    return { path: resolvePackageKey(target, importer), namespace: DEP_NS };
  }
  if (mapped === null) return undefined;

  const pkg = parsePackageSpecifier(target);
  if (pkg) return { path: requireDeps().resolveSync(pkg, importer) };
  if (isRemoteSpecifier(target)) return { path: target, namespace: REMOTE_NS };
  if (hasScheme(target)) return { path: target }; // node:, bun:, …
  return { path: Bun.resolveSync(target, dirname(importer)) };
}

/**
 * {@link redirectImport} for one `onResolve` call: only imports made by a
 * redirected source file, and only `import` forms. `require()` keeps Bun's
 * resolution — a stub is an ES module whose shared instance may still be
 * loading.
 *
 * `import.meta.resolve()` is resolved like a dynamic import (Bun reports
 * the two alike), so for a shared module or dependency it returns the
 * stub's `1tube-shared:` / `1tube-dep:` specifier, which imports the same
 * instance.
 */
function redirectFor(
  spec: string,
  args: { importer: string; kind: string },
): ImportRedirect | undefined {
  if (args.kind !== "import-statement" && args.kind !== "dynamic-import") return undefined;
  if (!(state.importMap || state.shared || state.sharedDeps)) return undefined;
  if (!isRedirectedSource(args.importer)) return undefined;
  return redirectImport(spec, args.importer);
}

// ---------------------------------------------------------------------------
// Resolvers
// ---------------------------------------------------------------------------

/** Resolve a package specifier (npm:/jsr:/https:/bare) to a load key. */
function resolvePackageKey(spec: string, importer: string): string {
  const pkg = parsePackageSpecifier(spec);
  if (pkg) return requireDeps().resolveSync(pkg, importer);
  if (isRemoteSpecifier(spec)) return spec;
  return Bun.resolveSync(spec, dirname(importer));
}

function stubSource(registryKey: string, key: string, names: readonly string[]): string {
  const k = JSON.stringify(key);
  const lines = [
    `const __m = globalThis[Symbol.for(${JSON.stringify(registryKey)})]?.get(${k});`,
    `if (!__m) throw new Error("[1tube] shared module " + ${k} + " is not loaded");`,
  ];
  // Bindings are snapshots of the singleton's exports; string export names
  // keep non-identifier names (and `default`) valid.
  names.forEach((n, i) => {
    const q = JSON.stringify(n);
    lines.push(`const __e${i} = __m[${q}];`, `export { __e${i} as ${q} };`);
  });
  return lines.join("\n");
}

/** Install the plugin once. Safe to call repeatedly. */
export function installCompatPlugin(): void {
  if (installed) return;
  installed = true;
  // Registered first: a worker reference is answered before any redirect.
  installWorkerReferences();
  Bun.plugin({
    name: "1tube-deno-compat",
    setup(build) {
      // Bare and relative imports. Scheme-prefixed ones go to the handler
      // of their scheme below, which asks for a redirect first.
      build.onResolve({ filter: /.*/, namespace: "file" }, (args) => redirectFor(args.path, args));

      build.onResolve({ filter: /.*/, namespace: "npm" }, (args) => {
        const redirect = redirectFor(`npm:${args.path}`, args);
        if (redirect) return redirect;
        const req = parseNpmSpecifier(args.path);
        if (!req) throw new Error(`Invalid npm: specifier "npm:${args.path}"`);
        return { path: requireDeps().resolveSync(req, args.importer) };
      });

      build.onResolve({ filter: /.*/, namespace: "jsr" }, (args) => {
        const redirect = redirectFor(`jsr:${args.path}`, args);
        if (redirect) return redirect;
        const req = parseJsrSpecifier(args.path);
        if (!req) throw new Error(`Invalid jsr: specifier "jsr:${args.path}"`);
        return { path: requireDeps().resolveSync(req, args.importer) };
      });

      for (const scheme of ["https", "http"]) {
        build.onResolve({ filter: /.*/, namespace: scheme }, (args) => {
          const url = `${scheme}:${args.path}`;
          return redirectFor(url, args) ?? { path: url, namespace: REMOTE_NS };
        });
      }

      build.onLoad({ filter: /.*/, namespace: REMOTE_NS }, async (args) => {
        if (!state.remote) {
          throw new Error(`[1tube] remote imports are not configured (${args.path})`);
        }
        const mod = await state.remote.load(args.path);
        return { contents: mod.code, loader: "js" };
      });

      // `1tube-shared:<abs path>` → stub re-exporting the gateway singleton.
      // The specifier form is what `import.meta.resolve()` returns for a
      // shared module; importing it loads the same stub.
      build.onResolve({ filter: /.*/, namespace: SHARED_NS }, (args) => ({
        path: args.path,
        namespace: SHARED_NS,
      }));

      build.onLoad({ filter: /.*/, namespace: SHARED_NS }, (args) => {
        const id = state.shared?.idForPath(args.path);
        if (id === undefined) {
          throw new Error(`[1tube] shared module no longer loaded: ${args.path}`);
        }
        return {
          contents: stubSource("1tube.sharedModules", id, state.shared!.exportNames(id)),
          loader: "js",
        };
      });

      // `1tube-dep:<specifier>` → stub re-exporting the shared package instance.
      build.onResolve({ filter: /.*/, namespace: DEP_NS }, (args) => ({
        path: resolvePackageKey(args.path, args.importer),
        namespace: DEP_NS,
      }));

      build.onLoad({ filter: /.*/, namespace: DEP_NS }, async (args) => {
        if (!state.sharedDeps) {
          // Sharing was switched off after this import resolved to a stub:
          // load the package into the importing graph as usual.
          const p = JSON.stringify(args.path);
          return {
            contents: `import * as __m from ${p};\nexport * from ${p};\nexport default __m.default;`,
            loader: "js",
          };
        }
        const { registryKey, exportNames } = await state.sharedDeps.load(args.path);
        return {
          contents: stubSource("1tube.sharedDependencies", registryKey, exportNames),
          loader: "js",
        };
      });
    },
  });
}
