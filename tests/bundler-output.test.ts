/**
 * What a bundle is made of, whichever profile built it: the profile's own
 * settings reach every output file, the values a function reads at run time
 * stay run-time reads, and nothing of the building machine is written in.
 */

import { afterEach, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assert, assertEquals, assertRejects } from "./_assert.ts";
import { bundleAllChunked, createBundler } from "../src/bundler/core.ts";
import type { BundleProfile } from "../src/bundler/profile.ts";
import { VERCEL_PROFILE } from "../src/backends/vercel/bundle-profile.ts";
import { buildVercel } from "../src/cli/vercel-build.ts";
import { WORKERD_PROFILE } from "../src/backends/workerd/bundle-profile.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function project(label: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), `1tube-output-${label}-`)));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function scripts(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (p.endsWith(".js")) found.set(p, await readFile(p, "utf8"));
    }
  };
  await walk(dir);
  return found;
}

async function runNode(script: string, env: Record<string, string> = {}): Promise<string> {
  const run = Bun.spawn(["node", script], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited,
  ]);
  assertEquals(exitCode, 0, stderr);
  return stdout;
}

/**
 * The chunks a client receives from a function served the way Vercel's Node
 * launcher serves it: each with its text and when it came, in milliseconds
 * after the response began.
 */
async function streamedChunks(dir: string, handler: string): Promise<{ status: number; type: string; received: Array<{ text: string; atMs: number }> }> {
  const launcher = join(dir, "stream.mjs");
  await write(launcher, [
    'import http from "node:http";',
    'import { pathToFileURL } from "node:url";',
    "const handler = (await import(pathToFileURL(process.argv[2]).href)).default;",
    "const server = http.createServer((req, res) => handler(req, res));",
    'server.listen(0, "127.0.0.1", () => {',
    '  http.get({ host: "127.0.0.1", port: server.address().port, path: "/" }, (res) => {',
    "    const began = performance.now();",
    "    const received = [];",
    '    res.on("data", (chunk) => received.push({ text: chunk.toString("utf8"), atMs: Math.round(performance.now() - began) }));',
    '    res.on("end", () => {',
    '      console.log("CHUNKS " + JSON.stringify({ status: res.statusCode, type: res.headers["content-type"], received }));',
    "      server.close();",
    "    });",
    "  });",
    "});",
    "",
  ].join("\n"));
  const run = Bun.spawn(["node", launcher, handler], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  const line = stdout.split("\n").find((one) => one.startsWith("CHUNKS "));
  assert(line !== undefined, stdout + stderr);
  return JSON.parse(line!.slice(7));
}

test("bundler: a profile's output preamble opens every file of a code-split build", async () => {
  const dir = await project("preamble");
  await write(join(dir, "functions", "_shared", "both.ts"), 'export const both = "shared by two";\n');
  for (const name of ["one", "two"]) {
    await write(join(dir, "functions", name, "index.ts"),
      `import { both } from "../_shared/both.ts";\nconsole.log("${name}", both);\n`);
  }
  const profile: BundleProfile = { ...VERCEL_PROFILE, outputPreamble: "var __everyFile = 1;" };
  const result = await bundleAllChunked({
    inputs: ["one", "two"].map((name) => ({ name, entrypoint: join(dir, "functions", name, "index.ts") })),
    outDir: join(dir, "out"),
    profile,
    sourcemap: false,
  });
  assert(result.chunks.length > 0, "the build has shared chunks");
  const files = await scripts(join(dir, "out"));
  assertEquals(files.size, result.functions.length + result.chunks.length);
  for (const [file, code] of files) {
    assert(code.startsWith("var __everyFile = 1;"), "the preamble opens " + file);
  }
});

test("bundler: NODE_ENV is read when the function runs, not when it is built", async () => {
  const dir = await project("node-env");
  await write(join(dir, "node_modules", "mode", "package.json"),
    JSON.stringify({ name: "mode", version: "1.0.0", main: "index.js" }));
  await write(join(dir, "node_modules", "mode", "index.js"), "module.exports = process.env.NODE_ENV;\n");
  await write(join(dir, "functions", "env", "index.ts"),
    'import mode from "mode";\nconsole.log("MODE " + JSON.stringify([mode, process.env.NODE_ENV, process.env.BUILD_ONLY ?? null]));\n');
  process.env.BUILD_ONLY = "from the building machine";
  cleanups.push(async () => { delete process.env.BUILD_ONLY; });
  const result = await bundleAllChunked({
    inputs: [{ name: "env", entrypoint: join(dir, "functions", "env", "index.ts") }],
    outDir: join(dir, "out"),
    profile: VERCEL_PROFILE,
    sourcemap: false,
  });
  const stdout = await runNode(result.functions[0].bundlePath, { NODE_ENV: "set-at-run-time", BUILD_ONLY: "" });
  const line = stdout.split("\n").find((one) => one.startsWith("MODE "));
  assertEquals(JSON.parse(line!.slice(5)), ["set-at-run-time", "set-at-run-time", ""]);
});

test("workerd bundles leave Node builtins to the runtime and hold no path of the building machine", async () => {
  const dir = await project("workerd");
  await write(join(dir, "node_modules", "paths", "package.json"),
    JSON.stringify({ name: "paths", version: "1.0.0", main: "index.js" }));
  await write(join(dir, "node_modules", "paths", "index.js"),
    'const { EventEmitter } = require("events");\nmodule.exports = { emitter: typeof EventEmitter, dir: typeof __dirname, file: typeof __filename };\n');
  await write(join(dir, "functions", "paths", "index.ts"),
    'import paths from "paths";\nimport { Buffer } from "buffer";\n(globalThis as any).__paths = { ...paths, buffer: typeof Buffer };\n');
  const entrypoint = join(dir, "functions", "paths", "index.ts");

  const chunked = await bundleAllChunked({
    inputs: [{ name: "paths", entrypoint }],
    outDir: join(dir, "chunked"),
    profile: WORKERD_PROFILE,
    sourcemap: false,
  });
  const single = await createBundler({ profile: WORKERD_PROFILE, outDir: join(dir, "single"), sourcemap: false })
    .bundle({ name: "paths", entrypoint });
  assert(chunked.functions.length === 1 && single.byteLength > 0);

  for (const out of ["chunked", "single"]) {
    const code = [...(await scripts(join(dir, out))).values()].join("\n");
    assert(code.includes("node:events"), out + ": events is the runtime's");
    assert(code.includes("node:buffer"), out + ": buffer is the runtime's");
    assert(!code.includes("EventEmitter.prototype"), out + ": no polyfill of events is bundled");
    // The bundler would write each CommonJS file's own directory and path as string literals.
    assert(!code.includes(JSON.stringify(join(dir, "node_modules", "paths"))), out + ": no directory of the building machine");
    assert(!code.includes(JSON.stringify(join(dir, "node_modules", "paths", "index.js"))), out + ": no path of the building machine");
    // Nothing in a function's module announces its chunks to a document.
    assert(!code.includes("modulepreload"), out + ": no preload code");
  }
});

test("bundler: a package without exports is entered by the profile's main fields", async () => {
  const dir = await project("main-fields");
  const pkg = async (name: string, manifest: Record<string, unknown>, files: Record<string, string>) => {
    await write(join(dir, "node_modules", name, "package.json"), JSON.stringify({ name, version: "1.0.0", ...manifest }));
    for (const [file, text] of Object.entries(files)) await write(join(dir, "node_modules", name, file), text);
  };
  // Every build the bundler could pick, each saying which one it is.
  await pkg("fields", { main: "main.js", module: "module.js", browser: "browser.js" }, {
    "main.js": 'module.exports = "fields MAIN build";\n',
    "module.js": 'export default "fields MODULE build";\n',
    "browser.js": 'export default "fields BROWSER build";\n',
    "file.js": 'export default "fields FILE itself";\n',
    "nested/package.json": JSON.stringify({ main: "main.js", module: "module" }),
    "nested/main.js": 'module.exports = "nested MAIN build";\n',
    "nested/module.js": 'export default "nested MODULE build";\n',
  });
  await pkg("@scope/exporting", { main: "main.js", module: "module.js", exports: { ".": "./exported.js" } }, {
    "main.js": 'module.exports = "exporting MAIN build";\n',
    "module.js": 'export default "exporting MODULE build";\n',
    "exported.js": 'export default "exporting EXPORTS build";\n',
  });
  await pkg("only-main", { main: "lib/index" }, { "lib/index.js": 'module.exports = "only-main MAIN build";\n' });
  await write(join(dir, "functions", "fields", "index.ts"), [
    'import fields from "fields";',
    'import file from "fields/file.js";',
    'import nested from "fields/nested";',
    'import exporting from "@scope/exporting";',
    'import onlyMain from "only-main";',
    "console.log(JSON.stringify([fields, file, nested, exporting, onlyMain]));",
    "",
  ].join("\n"));
  const entrypoint = join(dir, "functions", "fields", "index.ts");

  const built: Record<string, string> = {};
  await bundleAllChunked({ inputs: [{ name: "fields", entrypoint }], outDir: join(dir, "vercel"), profile: VERCEL_PROFILE, sourcemap: false });
  await bundleAllChunked({ inputs: [{ name: "fields", entrypoint }], outDir: join(dir, "workerd-chunked"), profile: WORKERD_PROFILE, sourcemap: false });
  await createBundler({ profile: WORKERD_PROFILE, outDir: join(dir, "workerd-single"), sourcemap: false }).bundle({ name: "fields", entrypoint });
  for (const out of ["vercel", "workerd-chunked", "workerd-single"]) {
    built[out] = [...(await scripts(join(dir, out))).values()].join("\n");
  }

  for (const [out, code] of Object.entries(built)) {
    for (const present of ["fields MODULE build", "fields FILE itself", "nested MODULE build", "exporting EXPORTS build", "only-main MAIN build"]) {
      assert(code.includes(present), `${out} holds the ${present}`);
    }
    for (const absent of ["fields MAIN build", "fields BROWSER build", "nested MAIN build", "exporting MAIN build", "exporting MODULE build"]) {
      assert(!code.includes(absent), `${out} does not hold the ${absent}`);
    }
  }
});

test("bundler: a constant passed to import() or require() stays a run-time load", async () => {
  const dir = await project("hidden");
  await write(join(dir, "node_modules", "kept-out", "package.json"),
    JSON.stringify({ name: "kept-out", version: "1.0.0", main: "index.js" }));
  await write(join(dir, "node_modules", "kept-out", "index.js"), 'module.exports = "KEPT OUT OF THE BUNDLE";\n');
  await write(join(dir, "functions", "hidden", "index.ts"), [
    "export async function load(): Promise<unknown> {",
    '  const specifier: string = "kept-out";',
    "  return await import(specifier);",
    "}",
    "(globalThis as any).__load = load;",
    "",
  ].join("\n"));
  const entrypoint = join(dir, "functions", "hidden", "index.ts");
  await bundleAllChunked({ inputs: [{ name: "hidden", entrypoint }], outDir: join(dir, "chunked"), profile: VERCEL_PROFILE, sourcemap: false });
  await createBundler({ profile: WORKERD_PROFILE, outDir: join(dir, "single"), sourcemap: false, minify: true }).bundle({ name: "hidden", entrypoint });
  for (const out of ["chunked", "single"]) {
    const code = [...(await scripts(join(dir, out))).values()].join("\n");
    assert(!code.includes("KEPT OUT OF THE BUNDLE"), out + ": the package is not bundled");
    assert(code.includes('"kept-out"'), out + ": its name is still there to load");
  }
});

test("Vercel functions: an error thrown in a function is reported at its source file and line", async () => {
  const dir = await project("source-map");
  await write(join(dir, "functions", "_shared", "explode.ts"), [
    "export function explode(reason: string): never {",
    "  const padded: string = reason.padEnd(4);",
    '  throw new Error("thrown on line three: " + padded);',
    "}",
    "",
  ].join("\n"));
  await write(join(dir, "functions", "boom", "index.ts"), [
    'import { explode } from "../_shared/explode.ts";',
    "",
    "Deno.serve(() => {",
    '  explode("now");',
    '  return new Response("never");',
    "});",
    "",
  ].join("\n"));
  const result = await buildVercel({ functionsDir: join(dir, "functions"), outDir: join(dir, "out"), only: ["boom"], sourcemap: "linked" });
  const fn = result.functions[0];
  // What Vercel's Node launcher does: the handler gets a request and a response of an HTTP server.
  const launcher = join(dir, "launch.mjs");
  await write(launcher, [
    'import http from "node:http";',
    'import { pathToFileURL } from "node:url";',
    "const handler = (await import(pathToFileURL(process.argv[2]).href)).default;",
    "const server = http.createServer((req, res) => handler(req, res));",
    'server.listen(0, "127.0.0.1", async () => {',
    '  const response = await fetch("http://127.0.0.1:" + server.address().port + "/functions/v1/boom");',
    '  console.log("STATUS " + response.status + " " + await response.text());',
    "  server.close();",
    "});",
    "",
  ].join("\n"));
  const run = Bun.spawn(["node", "--enable-source-maps", launcher, join(fn.funcDir, fn.handler)], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  assert(stdout.includes('STATUS 500 {"error":"thrown on line three: now "}'), stdout + stderr);
  assert(stderr.includes(join(dir, "functions", "_shared", "explode.ts") + ":3:"), "the throw is at explode.ts line 3: " + stderr);
  assert(stderr.includes(join(dir, "functions", "boom", "index.ts") + ":4:"), "its caller is at index.ts line 4: " + stderr);
});

test("Vercel functions: a streamed response reaches the client chunk by chunk", async () => {
  const dir = await project("stream");
  // Events written apart in time, the last one without a pause before the stream closes.
  await write(join(dir, "functions", "events", "index.ts"), [
    'const EVENTS = ["event: start\\ndata: one\\n\\n", "data: two\\n\\n", "data: " + "3".repeat(3000) + "\\n\\n", "event: end\\ndata: four\\n\\n"];',
    "Deno.serve(() => {",
    "  const encoder = new TextEncoder();",
    "  const body = new ReadableStream<Uint8Array>({",
    "    async start(controller) {",
    "      for (const [index, event] of EVENTS.entries()) {",
    "        if (index > 0) await new Promise((resolve) => setTimeout(resolve, 60));",
    "        controller.enqueue(encoder.encode(event));",
    "      }",
    "      controller.close();",
    "    },",
    "  });",
    '  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });',
    "});",
    "",
  ].join("\n"));
  const result = await buildVercel({ functionsDir: join(dir, "functions"), outDir: join(dir, "out"), only: ["events"], sourcemap: false });
  const fn = result.functions[0];
  assertEquals(JSON.parse(await readFile(join(fn.funcDir, ".vc-config.json"), "utf8")).supportsResponseStreaming, true);
  const chunks = await streamedChunks(dir, join(fn.funcDir, fn.handler));
  assertEquals(chunks.status, 200);
  assertEquals(chunks.type, "text/event-stream");
  // Each event is a chunk of its own, in order, and arrives when it is written, not at the end.
  assertEquals(chunks.received.map((chunk) => chunk.text), ["event: start\ndata: one\n\n", "data: two\n\n", "data: " + "3".repeat(3000) + "\n\n", "event: end\ndata: four\n\n"]);
  assert(chunks.received[3].atMs - chunks.received[0].atMs >= 150, "the events are spread over the time they were written in: " + JSON.stringify(chunks.received.map((chunk) => chunk.atMs)));
});

test("bundler: an import that is not JavaScript fails the build", async () => {
  const dir = await project("asset");
  await write(join(dir, "functions", "asset", "data.wasm"), "not a module");
  await write(join(dir, "functions", "asset", "index.ts"),
    'import data from "./data.wasm";\nconsole.log(data);\n');
  const entrypoint = join(dir, "functions", "asset", "index.ts");
  await assertRejects(
    () => bundleAllChunked({
      inputs: [{ name: "asset", entrypoint }],
      outDir: join(dir, "chunked"),
      profile: VERCEL_PROFILE,
      sourcemap: false,
    }),
    Error,
    "cannot be bundled as JavaScript",
  );
  await assertRejects(
    () => createBundler({ profile: WORKERD_PROFILE, outDir: join(dir, "single"), sourcemap: false })
      .bundle({ name: "asset", entrypoint }),
    Error,
    "cannot be bundled as JavaScript",
  );
});

test("bundler: a failed build names the file and the line of each message", async () => {
  const dir = await project("failure");
  await write(join(dir, "functions", "bad", "index.ts"),
    'import { missing } from "./not-there.ts";\nconsole.log(missing);\n');
  const entrypoint = join(dir, "functions", "bad", "index.ts");
  let message = "";
  try {
    await bundleAllChunked({
      inputs: [{ name: "bad", entrypoint }],
      outDir: join(dir, "out"),
      profile: VERCEL_PROFILE,
      sourcemap: false,
    });
  } catch (err) {
    message = (err as Error).message;
  }
  assert(message.startsWith("vercel chunked bundle failed\n"), message);
  assert(message.includes(entrypoint + ":1:"), "the message points into the source: " + message);
  assert(message.includes("not-there.ts"), message);
});
