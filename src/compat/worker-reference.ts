/**
 * Worker references: how a function names the file a worker thread starts from.
 *
 *     import checkerUrl from "./checker.ts?worker&url";
 *     new Worker(new URL(checkerUrl), { workerData });
 *
 * The import's default export is the URL of a file that can be started as a
 * worker and loads the named module. Under the Bun runtime that is the module
 * itself. In a bundle it is an entry of the build made for it: a file that
 * holds the module and imports what it shares with the rest, and nothing of
 * the function that starts it.
 *
 * It is an import, with a literal path, so the scan that finds a function's
 * imports finds its workers too, and a build knows its worker entries before
 * it starts. The query is the one Vite gives the same meaning.
 */

import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What follows the path of a module in a worker reference. */
export const WORKER_REFERENCE_QUERY = "?worker&url";

/** Matches a worker reference among import specifiers. */
export const WORKER_REFERENCE_FILTER = /\?worker&url$/;

/** The namespace of the modules that export a worker's URL. */
export const WORKER_REFERENCE_NAMESPACE = "1tube-worker-reference";

/** The module path a worker reference names, or null for any other specifier. */
export function workerReferencePath(specifier: string): string | null {
  return specifier.endsWith(WORKER_REFERENCE_QUERY)
    ? specifier.slice(0, -WORKER_REFERENCE_QUERY.length)
    : null;
}

/** A worker is named by where its file is: relative to the importer, absolute, or a `file:` URL. */
export function isWorkerFilePath(path: string): boolean {
  return path.startsWith("./") || path.startsWith("../") || path.startsWith("/") ||
    path.startsWith("file://");
}

export function notAWorkerFilePath(specifier: string): string {
  return `"${specifier}" names a worker by something other than a file path; write the path of its module, such as "./worker.ts${WORKER_REFERENCE_QUERY}"`;
}

/**
 * The file a worker reference in `importer` names, with Bun's own resolver
 * (extensions, index files). Throws when the path leads nowhere.
 */
export function resolveWorkerFile(path: string, importer: string): string {
  if (!isWorkerFilePath(path)) throw new Error(notAWorkerFilePath(path + WORKER_REFERENCE_QUERY));
  const target = path.startsWith("file://") ? fileURLToPath(path) : path;
  return Bun.resolveSync(target, dirname(importer));
}

let installed = false;

/**
 * Answer worker references in this process: the default export is the URL of
 * the module's own file, which Bun starts as a worker as it is. Registered
 * once; `Bun.plugin()` is process-global.
 */
export function installWorkerReferences(): void {
  if (installed) return;
  installed = true;
  Bun.plugin({
    name: "1tube-worker-references",
    setup(build) {
      build.onResolve({ filter: WORKER_REFERENCE_FILTER }, (args) => ({
        path: resolveWorkerFile(workerReferencePath(args.path)!, args.importer),
        namespace: WORKER_REFERENCE_NAMESPACE,
      }));
      build.onLoad({ filter: /.*/, namespace: WORKER_REFERENCE_NAMESPACE }, (args) => ({
        exports: { default: pathToFileURL(args.path).href },
        loader: "object",
      }));
    },
  });
}
