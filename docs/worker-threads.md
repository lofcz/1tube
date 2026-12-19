# Worker threads in a function

A function names the module of a worker thread with a worker reference: an import of the
module's path followed by `?worker&url`. Its default export is the URL of a file the thread
can be started from.

```ts
/// <reference types="1tube/worker" />
import { Worker } from "node:worker_threads";
import checkerUrl from "./checker.ts?worker&url";

const worker = new Worker(new URL(checkerUrl), { workerData: { limit: 3 } });
```

```ts
// checker.ts
import { parentPort, workerData } from "node:worker_threads";
import { check } from "./check.ts"; // the function may import this module too

parentPort!.on("message", (files) => parentPort!.postMessage(check(files, workerData.limit)));
```

The reference is written the same way wherever the function runs:

| Where | What the URL names |
| --- | --- |
| The gateway on Bun, with and without `--dev` and `--hmr` | the module's own file, which Bun starts as it is |
| `1tube test`, and `bun test` in a test file that imports `1tube/test` | the same |
| `1tube build --target vercel` | `workers/<name>-<digest>.js`, an entry of the build |
| `1tube build` and the workerd backend | nothing: the build fails at the import, because a workerd isolate has no threads |

In a bundle the worker's entry holds the worker module and imports the chunks it shares with
the rest of the build. It contains nothing of the function that starts it, so the thread
runs the worker module and what that module imports, and the function's own module is not
evaluated there. Every function that references the module gets the same entry, placed in
its `.func` directory with the chunks it loads.

Rules:

- The path is a file path: relative to the importing file, absolute, or a `file:` URL. The
  path is a string literal, as in any import, so the build finds every worker before it
  starts. A dynamic `await import("./checker.ts?worker&url")` works as well and resolves
  when it runs.
- Under plain `bun test` the reference is answered from the moment `1tube/test` has been
  evaluated. A reference in a static import of the test file's own graph is resolved before
  that; run such a file with `1tube test`, or reach the reference through a dynamic import.
- On the gateway, editing the worker module reloads the functions that reference it, like
  any other file they import. A thread already running keeps the code it started with.
- Under the Bun runtime a worker thread loads its imports with Bun's own resolver. Import-map
  aliases and `npm:` / `jsr:` specifiers resolve in a bundle, where the build resolves them,
  and not inside a thread on the gateway.
