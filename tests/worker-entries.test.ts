/**
 * Worker references (`./x.ts?worker&url`): one way of writing a worker in a
 * function, in every place the function runs.
 *
 * The same project is used throughout: a function that starts a worker, a
 * module both of them import, and a mark the function's module body leaves
 * on its global object. The worker answers with what it computed with the
 * shared module and with whether it finds that mark in its own thread: a
 * thread that had evaluated the function's module would.
 */

import { afterEach, describe, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, assertEquals, assertRejects } from "./_assert.ts";
import { devGatewayEnv, signJwt } from "./_helpers.ts";
import { createDepGraph } from "../src/backends/bun/dep-graph.ts";
import { WORKERD_PROFILE } from "../src/backends/workerd/bundle-profile.ts";
import { bundleAllChunked, createBundler } from "../src/bundler/core.ts";
import { planWorkerEntries } from "../src/bundler/worker-entries.ts";
import { buildVercel } from "../src/cli/vercel-build.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER = join(ROOT, "src", "server.ts");
const LAUNCH = join(ROOT, "src", "launch.ts");
const JWT_SECRET = "super-secret-jwt-token-with-at-least-32-characters-long";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/** What the worker answers when it ran alone and used the shared module. */
const EXPECTED = { own: 2, reply: { doubled: 42, role: "counter", functionBodyRan: false } };

const SHARED = "export const double = (n: number): number => n * 2;\n";
const WORKER = [
  'import { parentPort, workerData } from "node:worker_threads";',
  'import { double } from "./double.ts";',
  "",
  'parentPort!.on("message", (n: number) => {',
  "  parentPort!.postMessage({",
  "    doubled: double(n),",
  "    role: workerData.role,",
  "    functionBodyRan: (globalThis as { __functionBodyRan?: boolean }).__functionBodyRan === true,",
  "  });",
  "});",
  "",
].join("\n");
/** Starts the worker, asks it once, ends it. `reference` is how the module gets the worker's URL. */
const ask = (reference: string, shared: string) => [
  'import { Worker } from "node:worker_threads";',
  `import { double } from "${shared}";`,
  reference,
  "",
  "export async function ask(n: number): Promise<unknown> {",
  '  const worker = new Worker(new URL(await workerUrl()), { workerData: { role: "counter" } });',
  "  try {",
  "    const reply = await new Promise((resolve, reject) => {",
  '      worker.once("message", resolve);',
  '      worker.once("error", reject);',
  "      worker.postMessage(n);",
  "    });",
  "    return { own: double(1), reply };",
  "  } finally {",
  "    await worker.terminate();",
  "  }",
  "}",
  "",
].join("\n");
const STATIC_REFERENCE = 'import url from "../_shared/counter.ts?worker&url";\nconst workerUrl = async () => url;';
const DYNAMIC_REFERENCE = 'const workerUrl = async () => (await import("../_shared/counter.ts?worker&url")).default;';
const FUNCTION = [
  'import { ask } from "./ask.ts";',
  "",
  "(globalThis as { __functionBodyRan?: boolean }).__functionBodyRan = true;",
  "Deno.serve(async () => Response.json(await ask(21)));",
  "",
].join("\n");

/** A project with the function `threads` (static reference) and `threads-dynamic` (dynamic one). */
async function project(label: string): Promise<{ root: string; functionsDir: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `1tube-worker-${label}-`)));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const functionsDir = join(root, "supabase", "functions");
  await write(join(functionsDir, "_shared", "double.ts"), SHARED);
  await write(join(functionsDir, "_shared", "counter.ts"), WORKER);
  await write(join(functionsDir, "threads", "ask.ts"), ask(STATIC_REFERENCE, "../_shared/double.ts"));
  await write(join(functionsDir, "threads", "index.ts"), FUNCTION);
  await write(join(functionsDir, "threads-dynamic", "ask.ts"), ask(DYNAMIC_REFERENCE, "../_shared/double.ts"));
  await write(join(functionsDir, "threads-dynamic", "index.ts"), FUNCTION);
  return { root, functionsDir };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

/** Boot the gateway on the Bun backend and return what a function answers. */
async function askGateway(root: string, functionsDir: string, modeArgs: string[], names: string[]): Promise<unknown[]> {
  const port = freePort();
  const proc = Bun.spawn(
    [process.execPath, SERVER, ...modeArgs, "--functions", functionsDir, "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: root,
      env: {
        ...process.env,
        ...devGatewayEnv({
          JWT_SECRET,
          "1TUBE_DEPS_DIR": join(root, ".1tube", "deps"),
          "1TUBE_DISABLE_RATE_LIMIT": "1",
          "1TUBE_INVOCATION_LOGS": "0",
        }),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(([o, e]) => o + e);
  cleanups.push(async () => {
    proc.kill("SIGTERM");
    await Promise.race([proc.exited, sleep(5000)]);
    proc.kill("SIGKILL");
  });
  const headers = { authorization: `Bearer ${await signJwt(JWT_SECRET)}` };
  const answers: unknown[] = [];
  for (const name of names) {
    const deadline = performance.now() + 30_000;
    let last = "";
    while (true) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/functions/v1/${name}`, { headers });
        last = `${res.status} ${await res.text()}`;
        if (res.ok) {
          answers.push(JSON.parse(last.slice(last.indexOf(" ") + 1)));
          break;
        }
      } catch (err) {
        last = String(err);
      }
      if (performance.now() > deadline) {
        proc.kill("SIGTERM");
        throw new Error(`${name} did not answer: ${last}\n${await output}`);
      }
      await sleep(100);
    }
  }
  return answers;
}

describe("worker references on the Bun gateway", () => {
  for (const [label, modeArgs] of [["--dev --hmr", ["--dev", "--hmr"]], ["without --dev", []]] as const) {
    test(`a function starts a worker from its reference (${label})`, async () => {
      const { root, functionsDir } = await project("gateway");
      const answers = await askGateway(root, functionsDir, [...modeArgs], ["threads", "threads-dynamic"]);
      assertEquals(answers, [EXPECTED, EXPECTED]);
    }, 60_000);
  }
});

describe("worker references in tests", () => {
  async function testProject(): Promise<string> {
    const { root, functionsDir } = await project("tests");
    // `1tube/test` resolves to this checkout, as it does from an installed package.
    await mkdir(join(root, "node_modules"), { recursive: true });
    await symlink(ROOT, join(root, "node_modules", "1tube"), "dir");
    // The first reaches the reference through a static import, the second through a dynamic one.
    await write(join(functionsDir, "threads", "static.test.ts"), [
      'import { expect, test } from "1tube/test";',
      'import { ask } from "./ask.ts";',
      `test("worker", async () => expect(await ask(21)).toEqual(${JSON.stringify(EXPECTED)}));`,
      "",
    ].join("\n"));
    await write(join(functionsDir, "threads-dynamic", "dynamic.test.ts"), [
      'import { expect, test } from "1tube/test";',
      'import { ask } from "./ask.ts";',
      `test("worker", async () => expect(await ask(21)).toEqual(${JSON.stringify(EXPECTED)}));`,
      "",
    ].join("\n"));
    return root;
  }

  test("1tube test answers a reference in a static import and in a dynamic one", async () => {
    const root = await testProject();
    const run = spawnSync(process.execPath, [LAUNCH, "test", "--functions", "supabase/functions"], { cwd: root, encoding: "utf8" });
    const out = run.stdout + run.stderr;
    assert(out.includes("2 pass") && run.status === 0, out);
  }, 60_000);

  test("bun test answers a reference once the test file has imported 1tube/test", async () => {
    const root = await testProject();
    const run = spawnSync(process.execPath, ["test", "./supabase/functions/threads-dynamic/dynamic.test.ts"], { cwd: root, encoding: "utf8" });
    const out = run.stdout + run.stderr;
    assert(out.includes("1 pass") && run.status === 0, out);
  }, 60_000);
});

describe("worker references in a Vercel build", () => {
  /** What Vercel's Node launcher does: the handler gets a request and a response of an HTTP server. */
  async function askFunction(root: string, handler: string): Promise<unknown> {
    const launcher = join(root, "launch.mjs");
    await write(launcher, [
      'import http from "node:http";',
      'import { pathToFileURL } from "node:url";',
      "const handler = (await import(pathToFileURL(process.argv[2]).href)).default;",
      "const server = http.createServer((req, res) => handler(req, res));",
      'server.listen(0, "127.0.0.1", async () => {',
      '  const response = await fetch("http://127.0.0.1:" + server.address().port + "/");',
      '  console.log("ANSWER " + await response.text());',
      "  server.close();",
      "});",
      "",
    ].join("\n"));
    const run = spawnSync("node", [launcher, handler], { encoding: "utf8" });
    const line = run.stdout.split("\n").find((one) => one.startsWith("ANSWER "));
    assert(line !== undefined, run.stdout + run.stderr);
    return JSON.parse(line.slice(7));
  }

  test("the worker has an entry of its own, shipped with each function that references it", async () => {
    const { root, functionsDir } = await project("vercel");
    // A second worker module of the same name, in another directory.
    await write(join(functionsDir, "other", "counter.ts"), WORKER.replace("./double.ts", "../_shared/double.ts"));
    await write(join(functionsDir, "other", "ask.ts"), ask('import url from "./counter.ts?worker&url";\nconst workerUrl = async () => url;', "../_shared/double.ts"));
    await write(join(functionsDir, "other", "index.ts"), FUNCTION);
    await write(join(functionsDir, "plain", "index.ts"), 'import { double } from "../_shared/double.ts";\nDeno.serve(() => Response.json({ own: double(1) }));\n');

    const out = join(root, ".vercel", "output");
    const result = await buildVercel({ functionsDir, outDir: out, sourcemap: "linked" });
    const byName = new Map(result.functions.map((fn) => [fn.name, fn]));
    const workersOf = (name: string) => byName.get(name)!.moduleFiles.filter((file) => file.startsWith("workers/"));

    // One entry for the module two functions reference, another for its namesake, none where there is no worker.
    assertEquals(workersOf("threads").length, 1);
    assertEquals(workersOf("threads-dynamic"), workersOf("threads"));
    assertEquals(workersOf("other").length, 1);
    assert(workersOf("other")[0] !== workersOf("threads")[0], "two modules named counter.ts have two entries");
    assertEquals(workersOf("plain"), []);
    for (const name of ["threads", "threads-dynamic", "other"]) {
      assert(/^workers\/counter-[0-9a-f]{8}\.js$/.test(workersOf(name)[0]), workersOf(name)[0]);
    }

    for (const name of ["threads", "threads-dynamic", "other"]) {
      const fn = byName.get(name)!;
      assertEquals(await askFunction(root, join(fn.funcDir, fn.handler)), EXPECTED);
      // The entry is a file of the function's directory, with its source map, and holds no function's wrapper.
      const entry = await readFile(join(fn.funcDir, workersOf(name)[0]), "utf8");
      assert(!entry.includes("__1tubeCapturedHandler"), "the worker entry has no function banner or footer");
      assert((await readdir(join(fn.funcDir, "workers"))).includes(workersOf(name)[0].slice(8) + ".map"));
    }

    // The same names when one function is built alone.
    const alone = await buildVercel({ functionsDir, outDir: join(root, "alone"), only: ["other"], sourcemap: false });
    assertEquals(alone.functions[0].moduleFiles.filter((file) => file.startsWith("workers/")), workersOf("other"));
    // Nothing but what the Build Output API defines is left in the output.
    assertEquals((await readdir(out)).sort(), ["config.json", "functions"]);
    assertEquals((await readdir(join(out, "functions", "functions", "v1"))).sort(), ["other.func", "plain.func", "threads-dynamic.func", "threads.func"]);
    assertEquals((await readdir(dirname(out))).sort(), ["output"]);
  }, 120_000);

  test("a worker's name does not depend on where the project is", () => {
    const names = ["/a/project", "/elsewhere/deeper/project"].map((root) =>
      [...planWorkerEntries(
        [`${root}/functions/_shared/counter.ts`, `${root}/functions/other/counter.ts`],
        [`${root}/functions/one/index.ts`, `${root}/functions/other/index.ts`],
      ).values()]
    );
    assertEquals(names[0], names[1]);
    assertEquals(new Set(names[0]).size, 2);
  });
});

describe("worker references where there are no threads", () => {
  test("a workerd build fails at the reference", async () => {
    const { functionsDir } = await project("workerd");
    const entrypoint = join(functionsDir, "threads", "index.ts");
    const says = "is a worker reference, and a workerd function cannot start worker threads";
    const chunked = await assertRejects(
      () => bundleAllChunked({ inputs: [{ name: "threads", entrypoint }], outDir: join(functionsDir, "..", "dist"), profile: WORKERD_PROFILE, sourcemap: false }),
      Error,
      says,
    );
    // The message points at the import.
    assert(chunked.message.includes(join(functionsDir, "threads", "ask.ts") + ":3:"), chunked.message);
    await assertRejects(
      () => createBundler({ profile: WORKERD_PROFILE, outDir: join(functionsDir, "..", "cache"), sourcemap: false }).bundle({ name: "threads", entrypoint }),
      Error,
      says,
    );
  });
});

describe("worker references in the dependency graph", () => {
  test("a worker's module and what it imports belong to the function that references it", async () => {
    const { functionsDir } = await project("graph");
    const graph = createDepGraph();
    await graph.refreshMany(["threads", "threads-dynamic"].map((name) => ({ name, entry: join(functionsDir, name, "index.ts") })));
    const worker = join(functionsDir, "_shared", "counter.ts");
    for (const name of ["threads", "threads-dynamic"]) {
      assertEquals(graph.workersFor(name), [worker]);
      assert(graph.filesFor(name).includes(worker));
      assert(graph.filesFor(name).includes(join(functionsDir, "_shared", "double.ts")));
    }
    // A change of the worker reloads the functions that start it.
    assertEquals([...graph.affected([worker])].sort(), ["threads", "threads-dynamic"]);
  });
});
