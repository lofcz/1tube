/**
 * Worker entries of a build.
 *
 * A function names the module of a worker thread with a worker reference
 * (`./x.ts?worker&url`, compat/worker-reference.ts). In a code-split build
 * each such module becomes an entry point beside the functions': a file under
 * `workers/` that loads the module and imports the chunks it shares with the
 * rest, as any entry does. It has no function's banner, footer or entry
 * module in it, so a thread started from it runs the worker and nothing else.
 *
 * The reference itself is bundled as a module that exports the URL of that
 * file, relative to the output file the module ends up in.
 */

import { dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isWorkerFilePath,
  notAWorkerFilePath,
  WORKER_REFERENCE_FILTER,
  WORKER_REFERENCE_NAMESPACE,
  workerReferencePath,
} from "../compat/worker-reference.ts";
import type { BundleProfile } from "./profile.ts";

/** The directory every one of `dirs` lies in. */
function commonDirectory(dirs: readonly string[]): string {
  let common = dirs[0].split(sep);
  for (const dir of dirs.slice(1)) {
    const parts = dir.split(sep);
    let same = 0;
    while (same < common.length && same < parts.length && common[same] === parts[same]) same++;
    common = common.slice(0, same);
  }
  return common.join(sep) || sep;
}

/**
 * Where each worker module of a build is emitted, relative to the output
 * directory: `workers/<module name>-<digest>.js`.
 *
 * The digest is of the module's path below the directory the functions share,
 * so two modules of the same name never meet, one module used by several
 * functions has one entry, and the name is the same wherever and with
 * whichever subset of functions the project is built.
 */
export function planWorkerEntries(
  workerModules: Iterable<string>,
  functionEntrypoints: readonly string[],
): Map<string, string> {
  const entries = new Map<string, string>();
  const modules = [...new Set(workerModules)].sort();
  if (modules.length === 0) return entries;
  // A function is `<functions dir>/<name>/index.ts`.
  const base = commonDirectory(functionEntrypoints.map((entry) => dirname(dirname(entry))));
  for (const module of modules) {
    const place = relative(base, module).split(sep).join("/");
    const digest = new Bun.CryptoHasher("sha256").update(place).digest("hex").slice(0, 8);
    const name = place.split("/").pop()!.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_-]/g, "-");
    entries.set(module, `workers/${name}-${digest}.js`);
  }
  return entries;
}

/**
 * Resolves worker references against the worker entries of the build.
 * `entries` maps a worker module to its output file ({@link planWorkerEntries});
 * a build that emits none passes an empty map, and a reference fails it.
 */
export function workerEntryPlugin(
  profile: BundleProfile,
  entries: ReadonlyMap<string, string>,
): Bun.BunPlugin {
  return {
    name: "1tube-worker-entries",
    setup(build) {
      build.onResolve({ filter: WORKER_REFERENCE_FILTER }, async (args) => {
        const path = workerReferencePath(args.path)!;
        if (!profile.workerThreads) {
          return {
            errors: [{
              text: `"${args.path}" is a worker reference, and a ${profile.id} function cannot start worker threads`,
            }],
          };
        }
        if (!isWorkerFilePath(path)) return { errors: [{ text: notAWorkerFilePath(args.path) }] };
        const found = await build.resolve(path.startsWith("file://") ? fileURLToPath(path) : path, {
          importer: args.importer,
          kind: "import-statement",
          resolveDir: args.resolveDir,
          namespace: args.namespace,
          // The probing resolvers stand down: this asks where a file is.
          pluginData: { probe: true, cjsDynamicProbe: true },
        });
        if (found.errors.length > 0 || found.external || found.namespace !== "file") {
          return { errors: [{ text: `the worker module of "${args.path}" was not found` }] };
        }
        if (!entries.has(found.path)) {
          return {
            errors: [{
              text: `"${args.path}" is a worker reference, and this build emits no entry for ${found.path}; worker entries belong to a code-split build`,
            }],
          };
        }
        return { path: found.path, namespace: WORKER_REFERENCE_NAMESPACE };
      });

      // Every output file is one directory below the output directory, so the
      // way from any of them to a worker entry is the same.
      build.onLoad({ filter: /.*/, namespace: WORKER_REFERENCE_NAMESPACE }, (args) => ({
        contents: `export default new URL(${
          JSON.stringify(`../${entries.get(args.path)}`)
        }, import.meta.url).href;\n`,
        loader: "js",
      }));
    },
  };
}
