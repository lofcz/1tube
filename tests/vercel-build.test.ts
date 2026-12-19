/**
 * Tests for the `1tube vercel-build` CLI command and the Vercel Build Output
 * API artifacts it emits.
 *
 * Like `build-cli.test.ts`, these are real integration tests: they run esbuild
 * against the playground fixtures, write `.vercel/output` function dirs, then
 * verify the Build Output API shape (`.vc-config.json`, `package.json`, handler
 * files). One test also imports an emitted entry module under Bun (which, like
 * Vercel's Node runtime, has no `Deno` global) and invokes its exported Node
 * handler with a mock req/res to prove the `Deno.serve` capture + Node<->Web
 * bridge works end-to-end.
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "./_assert.ts";
import { setDefaultTimeout, test } from "bun:test";
import {
  link as hardLink,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runBuild } from "../src/cli/build.ts";
import {
  buildVercel,
  runVercelBuild,
  validateDeploymentId,
} from "../src/cli/vercel-build.ts";

// Real esbuild runs over the playground; cold dependency installs are slow.
setDefaultTimeout(120_000);

const PROJECT_ROOT = resolvePath(fileURLToPath(new URL("..", import.meta.url)));
const PLAYGROUND = join(PROJECT_ROOT, "playground");

/**
 * Importing an emitted Vercel entry runs its banner, which installs a
 * `globalThis.Deno` (env + capturing `serve`) and an `EdgeRuntime` shim when
 * the host has none — as under Bun and on Vercel's Node runtime. Snapshot both
 * globals so a test can put the realm back the way it found it.
 */
function snapshotRuntimeGlobals(): () => void {
  const g = globalThis as { Deno?: unknown; EdgeRuntime?: unknown };
  const hadDeno = "Deno" in g;
  const origDeno = g.Deno;
  const hadEdge = "EdgeRuntime" in g;
  const origEdge = g.EdgeRuntime;
  return () => {
    if (hadDeno) g.Deno = origDeno;
    else delete g.Deno;
    if (hadEdge) g.EdgeRuntime = origEdge;
    else delete g.EdgeRuntime;
  };
}

async function tmpOutDir(label: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), `1tube-vercel-${label}-`));
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

test(
  "buildVercel emits Build Output API function dirs",
  async () => {
    const out = await tmpOutDir("boa");
    try {
      const result = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello", "echo"],
        sourcemap: false,
      });

      assertEquals(result.runtime, "nodejs24.x");
      assertEquals(result.pathPrefix, "functions/v1");
      assertEquals(result.functions.map((f) => f.name).sort(), [
        "echo",
        "hello",
      ]);

      for (const fn of result.functions) {
        const funcDir = join(
          out,
          "functions",
          "functions",
          "v1",
          `${fn.name}.func`,
        );
        assert(await exists(funcDir), `${funcDir} should exist`);

        const vc = await readJson(join(funcDir, ".vc-config.json"));
        assertEquals(vc.runtime, "nodejs24.x");
        assertEquals(vc.launcherType, "Nodejs");
        assertEquals(vc.supportsResponseStreaming, true);
        assertEquals(vc.handler, fn.handler);
        assert(typeof vc.maxDuration === "number" && vc.maxDuration >= 1);

        // The handler file referenced by .vc-config.json must exist.
        assert(
          await exists(join(funcDir, fn.handler)),
          `handler ${fn.handler} should exist in ${funcDir}`,
        );

        const pkg = await readJson(join(funcDir, "package.json"));
        assertEquals(pkg.type, "module");
      }
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel derives maxDuration from 1tube.json timeoutMs",
  async () => {
    const out = await tmpOutDir("maxdur");
    try {
      const result = await buildVercel({
        functionsDir: PLAYGROUND,
        // hello has timeoutMs 5000 (-> 5s); echo has no manifest (-> default).
        only: ["hello", "echo"],
        outDir: out,
        sourcemap: false,
        defaultMaxDuration: 123,
      });

      const hello = result.functions.find((f) => f.name === "hello")!;
      const echo = result.functions.find((f) => f.name === "echo")!;
      assertEquals(hello.maxDuration, 5);
      assertEquals(echo.maxDuration, 123);
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel derives maxDuration from a declared serve({ timeoutMs }) and overrides the manifest",
  async () => {
    // Faithful to `_shared/handler.ts`: register against the gateway registry
    // when present (the capture path), else fall back to Deno.serve (the
    // bundled-runtime path). No bare imports, so it bundles + imports offline.
    const serveLike = (timeoutMs: number) =>
      `const reg = (globalThis as any).__edgeFunctionRegistry;
const handler = () => new Response("ok");
if (reg) reg.register(handler, { public: true, timeoutMs: ${timeoutMs} });
else Deno.serve(handler);
`;
    const dir = await mkdtemp(join(tmpdir(), "1tube-vercel-declared-"));
    const out = await tmpOutDir("declared");
    try {
      await writeFile(
        join(dir, "deno.json"),
        JSON.stringify({ imports: {} }),
      );
      // declared-only: serve() timeout, no manifest -> 45s.
      await mkdir(join(dir, "declared-only"), { recursive: true });
      await writeFile(
        join(dir, "declared-only", "index.ts"),
        serveLike(45_000),
      );
      // override: serve() timeout (30s) wins over a 1tube.json timeout (300s).
      await mkdir(join(dir, "override"), { recursive: true });
      await writeFile(
        join(dir, "override", "index.ts"),
        serveLike(30_000),
      );
      await writeFile(
        join(dir, "override", "1tube.json"),
        JSON.stringify({ timeoutMs: 300_000 }),
      );

      const result = await buildVercel({
        functionsDir: dir,
        outDir: out,
        configPath: join(dir, "deno.json"),
        only: ["declared-only", "override"],
        sourcemap: false,
        defaultMaxDuration: 123,
      });

      const declaredOnly = result.functions.find((f) =>
        f.name === "declared-only"
      )!;
      const override = result.functions.find((f) => f.name === "override")!;
      assertEquals(declaredOnly.maxDuration, 45);
      assertEquals(override.maxDuration, 30);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel honours a custom path prefix and runtime",
  async () => {
    const out = await tmpOutDir("prefix");
    try {
      const result = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello"],
        sourcemap: false,
        pathPrefix: "/api/edge/",
        runtime: "nodejs20.x",
      });
      assertEquals(result.pathPrefix, "api/edge");
      assertEquals(result.functions[0].route, "api/edge/hello");
      const funcDir = join(out, "functions", "api", "edge", "hello.func");
      assert(await exists(funcDir));
      const vc = await readJson(join(funcDir, ".vc-config.json"));
      assertEquals(vc.runtime, "nodejs20.x");

      // The sub-path rewrite uses the custom prefix too.
      const config = await readJson(join(out, "config.json"));
      const routes = config.routes as Array<Record<string, unknown>>;
      assert(
        routes.some((r) =>
          r.src === "^/api/edge/hello/.*$" && r.dest === "/api/edge/hello"
        ),
        "expected a custom-prefix sub-path route",
      );
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel writes per-function sub-path rewrite routes into config.json",
  async () => {
    const out = await tmpOutDir("routes");
    try {
      const result = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello", "echo"],
        sourcemap: false,
      });

      assertEquals(result.subpathRoutes, 2);
      const config = await readJson(join(out, "config.json"));
      assertEquals(config.version, 3);
      const routes = config.routes as Array<Record<string, unknown>>;

      const hello = routes.find((r) => r.dest === "/functions/v1/hello");
      assertEquals(hello?.src, "^/functions/v1/hello/.*$");
      const echo = routes.find((r) => r.dest === "/functions/v1/echo");
      assertEquals(echo?.src, "^/functions/v1/echo/.*$");

      // The exact path is left to Vercel's filesystem routing — no route claims
      // it — so the change is purely additive for sub-paths.
      assert(
        !routes.some((r) =>
          typeof r.src === "string" && r.src === "^/functions/v1/hello$"
        ),
        "exact path must not be rewritten",
      );
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel merges sub-path routes before the filesystem handle and preserves existing routes",
  async () => {
    const out = await tmpOutDir("merge");
    try {
      // Seed a Build Output API config like `vercel build` emits: a continue
      // header route, the filesystem marker, then a SPA fallback rewrite.
      await mkdir(out, { recursive: true });
      const seeded = {
        version: 3,
        routes: [
          {
            src: "^/assets/(.*)$",
            headers: { "cache-control": "max-age=1" },
            continue: true,
          },
          { handle: "filesystem" },
          { src: "^/((?!functions/).*)$", dest: "/index.html" },
        ],
      };
      await writeFile(
        join(out, "config.json"),
        JSON.stringify(seeded),
      );

      const result = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello", "echo"],
        sourcemap: false,
      });
      assertEquals(result.subpathRoutes, 2);

      const config = await readJson(join(out, "config.json"));
      const routes = config.routes as Array<Record<string, unknown>>;
      const headerIdx = routes.findIndex((r) => r.src === "^/assets/(.*)$");
      const handleIdx = routes.findIndex((r) => r.handle === "filesystem");
      const helloIdx = routes.findIndex((r) =>
        r.dest === "/functions/v1/hello"
      );
      const echoIdx = routes.findIndex((r) => r.dest === "/functions/v1/echo");

      // Our routes land in the main phase: after the header route, before the
      // filesystem marker.
      assert(headerIdx >= 0 && handleIdx > headerIdx);
      assert(helloIdx > headerIdx && helloIdx < handleIdx);
      assert(echoIdx > headerIdx && echoIdx < handleIdx);
      // The pre-existing SPA fallback survives after the filesystem marker.
      assert(
        routes.some((r) => r.dest === "/index.html"),
        "SPA fallback must be preserved",
      );
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel sub-path route merge is idempotent across re-runs",
  async () => {
    const out = await tmpOutDir("idem");
    try {
      const opts = {
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello", "echo"],
        sourcemap: false,
      } as const;
      await buildVercel(opts);
      await buildVercel(opts);

      const config = await readJson(join(out, "config.json"));
      const routes = config.routes as Array<Record<string, unknown>>;
      const hello = routes.filter((r) => r.dest === "/functions/v1/hello");
      const echo = routes.filter((r) => r.dest === "/functions/v1/echo");
      assertEquals(hello.length, 1);
      assertEquals(echo.length, 1);
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test("validateDeploymentId mirrors Vercel's custom deploymentId rules", () => {
  assertEquals(validateDeploymentId(" abc-123_XYZ "), "abc-123_XYZ");
  assertEquals(validateDeploymentId("a".repeat(32)), "a".repeat(32));
  assertThrows(() => validateDeploymentId(""), Error, "must not be empty");
  assertThrows(() => validateDeploymentId("   "), Error, "must not be empty");
  assertThrows(
    () => validateDeploymentId("a".repeat(33)),
    Error,
    "exceeds 32 characters",
  );
  assertThrows(
    () => validateDeploymentId("has.dot"),
    Error,
    "invalid characters",
  );
  assertThrows(
    () => validateDeploymentId("has space"),
    Error,
    "invalid characters",
  );
});

test(
  "buildVercel writes a custom deploymentId into config.json for Skew Protection",
  async () => {
    const out = await tmpOutDir("dpl");
    try {
      // Seed a frontend `vercel build` config so we prove the id is ADDED to
      // the merged file rather than replacing it.
      await mkdir(out, { recursive: true });
      await writeFile(
        join(out, "config.json"),
        JSON.stringify({
          version: 3,
          routes: [{ handle: "filesystem" }, {
            src: "^/((?!functions/).*)$",
            dest: "/index.html",
          }],
        }),
      );

      const result = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello"],
        sourcemap: false,
        deploymentId: "abc1234-m1k2j3",
      });
      assertEquals(result.deploymentId, "abc1234-m1k2j3");

      const config = await readJson(join(out, "config.json"));
      assertEquals(config.deploymentId, "abc1234-m1k2j3");
      assertEquals(config.version, 3);
      const routes = config.routes as Array<Record<string, unknown>>;
      assert(
        routes.some((r) => r.dest === "/index.html"),
        "existing routes must survive",
      );
      assert(routes.some((r) => r.dest === "/functions/v1/hello"));

      // A follow-up incremental build WITHOUT the option must not strip the id
      // (CI may build the function set in several `--only` passes).
      const again = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["echo"],
        sourcemap: false,
      });
      assertEquals(again.deploymentId, undefined);
      const merged = await readJson(join(out, "config.json"));
      assertEquals(merged.deploymentId, "abc1234-m1k2j3");

      // A new id replaces the old one.
      await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello"],
        sourcemap: false,
        deploymentId: "next-2",
      });
      const replaced = await readJson(join(out, "config.json"));
      assertEquals(replaced.deploymentId, "next-2");
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel omits deploymentId from config.json when none is requested",
  async () => {
    const out = await tmpOutDir("nodpl");
    try {
      await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello"],
        sourcemap: false,
      });
      const config = await readJson(join(out, "config.json"));
      assertEquals("deploymentId" in config, false);
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel rejects an invalid deploymentId before bundling",
  async () => {
    const out = await tmpOutDir("baddpl");
    try {
      await assertRejects(
        () =>
          buildVercel({
            functionsDir: PLAYGROUND,
            outDir: out,
            only: ["hello"],
            sourcemap: false,
            deploymentId: "dpl with spaces",
          }),
        Error,
        "invalid characters",
      );
      // Nothing was emitted — validation ran up front.
      assertEquals(await exists(join(out, "config.json")), false);
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "runVercelBuild accepts --deployment-id and the 1TUBE_VERCEL_DEPLOYMENT_ID env fallback",
  async () => {
    const outFlag = await tmpOutDir("cli-dpl-flag");
    const outEnv = await tmpOutDir("cli-dpl-env");
    const outBad = await tmpOutDir("cli-dpl-bad");
    const prevEnv = process.env["1TUBE_VERCEL_DEPLOYMENT_ID"];
    delete process.env["1TUBE_VERCEL_DEPLOYMENT_ID"];
    try {
      const codeFlag = await runVercelBuild([
        "--functions",
        PLAYGROUND,
        "--out",
        outFlag,
        "--no-config",
        "--only",
        "hello",
        "--sourcemap",
        "none",
        "--deployment-id=flag-id_1",
      ]);
      assertEquals(codeFlag, 0);
      assertEquals(
        (await readJson(join(outFlag, "config.json"))).deploymentId,
        "flag-id_1",
      );

      process.env["1TUBE_VERCEL_DEPLOYMENT_ID"] = "env-id-2";
      const codeEnv = await runVercelBuild([
        "--functions",
        PLAYGROUND,
        "--out",
        outEnv,
        "--no-config",
        "--only",
        "hello",
        "--sourcemap",
        "none",
      ]);
      assertEquals(codeEnv, 0);
      assertEquals(
        (await readJson(join(outEnv, "config.json"))).deploymentId,
        "env-id-2",
      );

      // Explicit flag beats the env, and a bad value is a usage error (2)
      // rather than a late upload failure.
      const codeBad = await runVercelBuild([
        "--functions",
        PLAYGROUND,
        "--out",
        outBad,
        "--no-config",
        "--only",
        "hello",
        "--sourcemap",
        "none",
        "--deployment-id",
        "x".repeat(33),
      ]);
      assertEquals(codeBad, 2);
      assertEquals(await exists(join(outBad, "config.json")), false);
    } finally {
      if (prevEnv === undefined) delete process.env["1TUBE_VERCEL_DEPLOYMENT_ID"];
      else process.env["1TUBE_VERCEL_DEPLOYMENT_ID"] = prevEnv;
      for (const d of [outFlag, outEnv, outBad]) {
        await rm(d, { recursive: true, force: true }).catch(() => {});
      }
    }
  },
);

test(
  "buildVercel output runs as a Vercel Node handler (Deno.serve capture + req/res bridge)",
  async () => {
    const out = await tmpOutDir("exec");
    // The Vercel banner installs a Deno shim whose serve() captures the
    // handler, plus an EdgeRuntime shim. Snapshot + restore so other tests in
    // the same realm aren't affected.
    const restoreGlobals = snapshotRuntimeGlobals();
    try {
      const result = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello"],
        sourcemap: false,
      });
      const fn = result.functions[0];
      const entryAbs = join(fn.funcDir, fn.handler);
      const mod = await import(pathToFileURL(entryAbs).href);
      const handler = mod.default as (
        req: unknown,
        res: unknown,
      ) => Promise<void>;
      assertEquals(typeof handler, "function");

      const chunks: Uint8Array[] = [];
      const resHeaders: Record<string, string | string[]> = {};
      let statusCode = 0;
      const res = {
        statusCode: 200,
        headersSent: false,
        setHeader(k: string, v: string | string[]) {
          resHeaders[k.toLowerCase()] = v;
        },
        write(chunk: Uint8Array | string) {
          chunks.push(
            typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk,
          );
          return true;
        },
        once(_event: string, _cb: () => void) {},
        end(chunk?: Uint8Array | string) {
          if (chunk !== undefined) this.write(chunk);
          statusCode = this.statusCode;
        },
      };
      const req = {
        method: "GET",
        url: "/",
        headers: { host: "localhost" },
      };

      await handler(req, res);

      assertEquals(statusCode, 200);
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.length;
      }
      const body = JSON.parse(new TextDecoder().decode(merged));
      assertStringIncludes(String(body.message), "hello");
      assertStringIncludes(
        String(resHeaders["content-type"] ?? ""),
        "application/json",
      );
    } finally {
      restoreGlobals();
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

/** Minimal Node `res` double for driving an emitted Vercel handler. */
function mockNodeRes() {
  const headers: Record<string, string | string[]> = {};
  const chunks: Uint8Array[] = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(k: string, v: string | string[]) {
      headers[k.toLowerCase()] = v;
    },
    write(chunk: Uint8Array | string) {
      chunks.push(
        typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk,
      );
      return true;
    },
    once(_event: string, _cb: () => void) {},
    end(chunk?: Uint8Array | string) {
      if (chunk !== undefined) this.write(chunk);
    },
  };
  return { res, headers, chunks };
}

test("Vercel request URL uses the routed Host, never a forwarded host or absolute target", async () => {
  const root = await tmpOutDir("request-url");
  const restore = snapshotRuntimeGlobals();
  try {
    await mkdir(join(root, "functions", "url"), { recursive: true });
    await writeFile(join(root, "functions", "url", "index.ts"),
      `Deno.serve(req => Response.json({ url: req.url, host: req.headers.get("x-forwarded-host") }));`);
    const built = await buildVercel({ functionsDir: join(root, "functions"), outDir: join(root, "out") });
    const fn = built.functions[0];
    const { default: handler } = await import(pathToFileURL(join(fn.funcDir, fn.handler)).href);
    for (const path of ["/news?x=1", "https://attacker.invalid/news?x=1"]) {
      const { res, chunks } = mockNodeRes();
      await handler({ method: "GET", url: path, headers: {
        host: "preview.example:8443", "x-forwarded-host": "169.254.169.254",
        "x-forwarded-proto": "https",
      } }, res);
      assertEquals(res.statusCode, 200);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assertEquals(body.url, "https://preview.example:8443/news?x=1");
      assertEquals(body.host, "preview.example:8443");
    }
    const local = mockNodeRes();
    await handler({ method: "GET", url: "//attacker.invalid/path", headers: {
      host: "localhost:8080", "x-forwarded-proto": "http",
    } }, local.res);
    assertEquals(JSON.parse(Buffer.concat(local.chunks).toString()).url,
      "http://localhost:8080//attacker.invalid/path");
    for (const headers of [
      { "x-forwarded-host": "attacker.invalid" },
      { host: "site.example@attacker.invalid" },
      { host: "site.example,attacker.invalid" },
      { host: "site.example/path" },
      { host: "site.example", "x-forwarded-proto": "file" },
      { host: "site.example", "x-forwarded-proto": "https,http" },
    ]) {
      const bad = mockNodeRes();
      await handler({ method: "GET", url: "/news", headers }, bad.res);
      assertEquals(bad.res.statusCode, 400);
    }
  } finally {
    restore();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "Vercel handler echoes VERCEL_DEPLOYMENT_ID as x-deployment-id unless the function set one",
  async () => {
    const out = await tmpOutDir("dpl-hdr");
    // A fixture that pins its own id; must not be overridden by the wrapper.
    const fixtures = await mkdtemp(join(tmpdir(), "1tube-vercel-dplfx-"));
    await mkdir(join(fixtures, "pinned"));
    await writeFile(
      join(fixtures, "pinned", "index.ts"),
      `Deno.serve(() =>
  new Response("pinned", { headers: { "x-deployment-id": "from-fn" } }));
`,
    );
    const restoreGlobals = snapshotRuntimeGlobals();
    const prevId = process.env["VERCEL_DEPLOYMENT_ID"];
    try {
      const hello = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello"],
        sourcemap: false,
      });
      const helloMod = await import(
        pathToFileURL(
          join(hello.functions[0].funcDir, hello.functions[0].handler),
        )
          .href
      );
      const helloHandler = helloMod.default as (
        req: unknown,
        res: unknown,
      ) => Promise<void>;
      const req = { method: "GET", url: "/", headers: { host: "localhost" } };

      // No deployment id in the environment → header absent (local / non-Vercel).
      delete process.env["VERCEL_DEPLOYMENT_ID"];
      const plain = mockNodeRes();
      await helloHandler(req, plain.res);
      assertEquals(plain.headers["x-deployment-id"], undefined);

      // Vercel-provided id → echoed on the response.
      process.env["VERCEL_DEPLOYMENT_ID"] = "dpl_abc123";
      const tagged = mockNodeRes();
      await helloHandler(req, tagged.res);
      assertEquals(tagged.headers["x-deployment-id"], "dpl_abc123");
      assertStringIncludes(
        String(tagged.headers["content-type"] ?? ""),
        "application/json",
      );

      // A function that sets the header itself wins over the wrapper.
      const pinned = await buildVercel({
        functionsDir: fixtures,
        outDir: out,
        only: ["pinned"],
        sourcemap: false,
      });
      const pinnedMod = await import(
        pathToFileURL(
          join(pinned.functions[0].funcDir, pinned.functions[0].handler),
        ).href
      );
      const pinnedHandler = pinnedMod.default as (
        req: unknown,
        res: unknown,
      ) => Promise<void>;
      const own = mockNodeRes();
      await pinnedHandler(req, own.res);
      assertEquals(own.headers["x-deployment-id"], "from-fn");
    } finally {
      if (prevId === undefined) delete process.env["VERCEL_DEPLOYMENT_ID"];
      else process.env["VERCEL_DEPLOYMENT_ID"] = prevId;
      restoreGlobals();
      await rm(out, { recursive: true, force: true }).catch(() => {});
      await rm(fixtures, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel throws on unknown function name in only",
  async () => {
    const out = await tmpOutDir("miss");
    try {
      await assertRejects(
        () =>
          buildVercel({
            functionsDir: PLAYGROUND,
            outDir: out,
            only: ["does-not-exist"],
            sourcemap: false,
          }),
        Error,
        "no functions matched",
      );
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel externalises an unresolvable optional dependency instead of failing",
  async () => {
    // Regression guard for the optional-dependency resolver: libraries
    // routinely require()/import() a native or peer package behind a
    // try/catch and degrade when it's absent (ws→bufferutil, debug→
    // supports-color, …). Those are uninstalled optionalDependencies the
    // bundler's resolver can't resolve, which used to abort the whole bundle unless the
    // exact package was on a hand-curated allowlist. The Vercel profile now
    // probes resolution and externalises ON FAILURE, so the build survives any
    // such package — not just a fixed three — and reports what it externalised.
    //
    // The fixture imports a bare specifier with no import-map entry, which
    // esbuild rejects at RESOLVE time (offline, deterministic — exactly the
    // phase the `Could not find package …` optional-dep failure happens in).
    // A failure at LOAD time instead — e.g. an import-map alias pointing at a
    // missing file — is a real error and is intentionally NOT swallowed.
    const dir = await mkdtemp(join(tmpdir(), "1tube-vercel-optdep-"));
    const out = await tmpOutDir("optdep");
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      await writeFile(
        join(dir, "deno.json"),
        JSON.stringify({ imports: {} }),
      );
      await mkdir(join(dir, "opt"), { recursive: true });
      await writeFile(
        join(dir, "opt", "index.ts"),
        `let optional = null;
try {
  optional = await import("phantom-optional-dep");
} catch {
  // optionalDependency absent — degrade gracefully.
}
Deno.serve(() => Response.json({ ok: true, hadOptional: optional !== null }));
`,
      );

      const result = await buildVercel({
        functionsDir: dir,
        outDir: out,
        configPath: join(dir, "deno.json"),
        only: ["opt"],
        sourcemap: false,
      });

      assertEquals(result.functions.map((f) => f.name), ["opt"]);
      const warned = warnings.join("\n");
      assertStringIncludes(warned, "phantom-optional-dep");
      assertStringIncludes(warned, "externalised");
    } finally {
      console.warn = originalWarn;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel output survives a CJS dependency that require()s at module init",
  async () => {
    // Regression guard for the Node createRequire shim. CJS deps that
    // `require()` during module initialisation (e.g. google-auth-library →
    // `require("node:child_process")`) compile to esbuild's `__require` helper,
    // which esbuild hoists into a SHARED CHUNK. esbuild's `banner` never
    // reaches chunks, so without the profile's `outputPreamble` that chunk has
    // no `require` in scope and throws "Dynamic require of … is not supported"
    // at runtime. The fixture below forces exactly that code path with a local
    // CommonJS module (offline, deterministic — `node:os` is a builtin).
    const dir = await mkdtemp(join(tmpdir(), "1tube-vercel-dynreq-"));
    const out = await tmpOutDir("dynreq");
    const restoreGlobals = snapshotRuntimeGlobals();
    try {
      await writeFile(
        join(dir, "deno.json"),
        JSON.stringify({ imports: {} }),
      );
      await mkdir(join(dir, "dynreq"), { recursive: true });
      // CommonJS: esbuild wraps this in __commonJS and rewrites the require()
      // call to __require(...), evaluated lazily when the module is first used.
      await writeFile(
        join(dir, "dynreq", "dep.cjs"),
        `const os = require("node:os");
module.exports = { platform: typeof os.platform === "function" ? os.platform() : "unknown" };
`,
      );
      await writeFile(
        join(dir, "dynreq", "index.ts"),
        `import dep from "./dep.cjs";
Deno.serve(() => Response.json({ ok: true, platform: dep.platform }));
`,
      );

      const result = await buildVercel({
        functionsDir: dir,
        outDir: out,
        configPath: join(dir, "deno.json"),
        only: ["dynreq"],
        sourcemap: false,
      });
      const fn = result.functions[0];

      // Importing the emitted module runs the __commonJS wrapper, which invokes
      // __require("node:os"). Before the fix this threw "Dynamic require…".
      const entryAbs = join(fn.funcDir, fn.handler);
      const mod = await import(pathToFileURL(entryAbs).href);
      assertEquals(typeof mod.default, "function");
    } finally {
      restoreGlobals();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "build --target vercel happy path returns 0 and writes artifacts",
  async () => {
    const out = await tmpOutDir("cli");
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    let code: number;
    try {
      code = await runBuild([
        "--target",
        "vercel",
        "--functions",
        PLAYGROUND,
        "--out",
        out,
        "--only",
        "hello",
        "--sourcemap",
        "none",
        "--no-config",
      ]);
    } finally {
      console.log = originalLog;
    }
    assertEquals(code, 0);
    const funcDir = join(out, "functions", "functions", "v1", "hello.func");
    assert(await exists(join(funcDir, ".vc-config.json")));
    assert(await exists(join(funcDir, "package.json")));
    const output = logs.join("\n");
    assertStringIncludes(output, "bundling 1 function(s) for Vercel Node");
    assertStringIncludes(output, "/functions/v1/hello");
    await rm(out, { recursive: true, force: true }).catch(() => {});
  },
);

test(
  "build --target vercel returns 2 on unknown flag",
  async () => {
    const code = await runBuild([
      "--target",
      "vercel",
      "--made-up-flag",
      "foo",
    ]);
    assertEquals(code, 2);
  },
);

test("build rejects an unknown --target", async () => {
  const code = await runBuild(["--target", "bogus"]);
  assertEquals(code, 2);
});

test.skipIf(process.platform === "win32")(
  "buildVercel stages correctly when the temp directory sits behind a symlink (macOS /var -> /private/var)",
  async () => {
    // macOS `os.tmpdir()` is under /var/folders, and /var links to
    // /private/var. Reproduce that anywhere with a symlinked TMPDIR.
    const real = await mkdtemp(join(await realpath(tmpdir()), "1tube-vercel-realtmp-"));
    const link = `${real}-link`;
    await symlink(real, link, "dir");
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = link;
    try {
      const result = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: join(link, "out"),
        only: ["hello", "echo"],
        sourcemap: false,
      });
      assertEquals(result.functions.map((fn) => fn.name).sort(), ["echo", "hello"]);
      for (const fn of result.functions) {
        assert(await exists(join(fn.funcDir, ".vc-config.json")), `${fn.name}: .vc-config.json`);
        assert(await exists(join(fn.funcDir, fn.handler)), `${fn.name}: handler`);
        for (const file of fn.moduleFiles) {
          assert(!file.startsWith(".."), `${fn.name}: module file escapes the function dir: ${file}`);
        }
      }
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      await rm(link, { force: true }).catch(() => {});
      await rm(real, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "EdgeRuntime.waitUntil leaves promises the platform accepted to the platform",
  async () => {
    const root = await tmpOutDir("waituntil");
    const restore = snapshotRuntimeGlobals();
    const contextKey = Symbol.for("@vercel/request-context");
    const g = globalThis as Record<symbol, unknown>;
    const hadContext = contextKey in g;
    const previousContext = g[contextKey];
    // `undefined` = no platform waitUntil, as when the bundle runs locally.
    let platform: { waitUntil(p: Promise<unknown>): void } | undefined;
    g[contextKey] = { get: () => platform };
    try {
      await mkdir(join(root, "functions", "bg"), { recursive: true });
      await writeFile(join(root, "functions", "bg", "index.ts"), `
        Deno.serve((req) => {
          const url = new URL(req.url);
          if (url.searchParams.has("never")) EdgeRuntime.waitUntil(new Promise(() => {}));
          if (url.searchParams.has("late")) {
            EdgeRuntime.waitUntil(new Promise((r) => setTimeout(r, 50)).then(() => { globalThis.__bgDone = true; }));
          }
          return new Response("ok");
        });`);
      const built = await buildVercel({ functionsDir: join(root, "functions"), outDir: join(root, "out") });
      const fn = built.functions[0];
      const { default: handler } = await import(pathToFileURL(join(fn.funcDir, fn.handler)).href);
      const call = async (path: string) => {
        const { res } = mockNodeRes();
        await handler({ method: "GET", url: path, headers: { host: "localhost" } }, res);
        return res.statusCode;
      };
      const within = <T>(ms: number, p: Promise<T>) =>
        Promise.race([p, new Promise<"timed out">((r) => setTimeout(() => r("timed out"), ms))]);

      // A warm instance: the platform takes background work that outlives the request.
      const taken: Promise<unknown>[] = [];
      platform = { waitUntil: (p) => void taken.push(p) };
      assertEquals(await call("/?never"), 200);
      assertEquals(taken.length, 1);

      // A later request with no platform waitUntil drains only its own work,
      // not the earlier promise the platform already owns.
      platform = undefined;
      assertEquals(await within(2000, call("/")), 200);

      // Without a platform, background work is still awaited before the handler resolves.
      (globalThis as { __bgDone?: boolean }).__bgDone = false;
      assertEquals(await within(2000, call("/?late")), 200);
      assertEquals((globalThis as { __bgDone?: boolean }).__bgDone, true);
    } finally {
      delete (globalThis as { __bgDone?: boolean }).__bgDone;
      if (hadContext) g[contextKey] = previousContext;
      else delete g[contextKey];
      restore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

/** Whether the temp filesystem accepts hard links (the build copies otherwise). */
async function tempDirHardLinks(): Promise<boolean> {
  const dir = await tmpOutDir("linkprobe");
  try {
    await writeFile(join(dir, "a"), "x");
    await hardLink(join(dir, "a"), join(dir, "b"));
    return true;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Module files (with their source maps) that both functions carry. */
async function sharedArtifacts(
  a: { funcDir: string; moduleFiles: string[] },
  b: { funcDir: string; moduleFiles: string[] },
): Promise<string[]> {
  const shared: string[] = [];
  for (const file of a.moduleFiles) {
    if (!b.moduleFiles.includes(file)) continue;
    shared.push(file);
    if (await exists(join(a.funcDir, `${file}.map`))) shared.push(`${file}.map`);
  }
  return shared;
}

test(
  "buildVercel hard-links module files shared between functions",
  async () => {
    const out = await tmpOutDir("links");
    try {
      const result = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello", "echo"],
      });
      const [a, b] = result.functions;
      const shared = await sharedArtifacts(a, b);
      assert(
        shared.some((f) => f.endsWith(".js")) && shared.some((f) => f.endsWith(".map")),
        "hello and echo should share a chunk and its source map",
      );

      // Every placed file is counted once, as a link or as a copy.
      let placed = 0;
      for (const fn of result.functions) {
        for (const file of fn.moduleFiles) {
          placed++;
          if (await exists(join(fn.funcDir, `${file}.map`))) placed++;
        }
      }
      assertEquals(result.linkedFiles + result.copiedFiles, placed);

      const linkable = await tempDirHardLinks();
      if (linkable) assertEquals(result.copiedFiles, 0);
      for (const file of shared) {
        const first = await stat(join(a.funcDir, file));
        const second = await stat(join(b.funcDir, file));
        // Each function holds the file itself, never a symlink to elsewhere.
        assert(first.isFile() && second.isFile());
        assertEquals(
          await readFile(join(a.funcDir, file), "utf8"),
          await readFile(join(b.funcDir, file), "utf8"),
        );
        if (linkable) {
          assertEquals(first.nlink, 2, `${file} should be one file with two names`);
          assertEquals(second.nlink, 2);
          if (process.platform !== "win32") assertEquals(first.ino, second.ino);
        }
      }
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel writes separate copies with linkFiles: false",
  async () => {
    const out = await tmpOutDir("copies");
    try {
      const result = await buildVercel({
        functionsDir: PLAYGROUND,
        outDir: out,
        only: ["hello", "echo"],
        linkFiles: false,
      });
      assertEquals(result.linkedFiles, 0);
      assert(result.copiedFiles > 0);
      const [a, b] = result.functions;
      const shared = await sharedArtifacts(a, b);
      assert(shared.length > 0, "hello and echo should share a chunk");
      for (const file of shared) {
        assertEquals((await stat(join(a.funcDir, file))).nlink, 1);
        assertEquals((await stat(join(b.funcDir, file))).nlink, 1);
      }
    } finally {
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test(
  "buildVercel places a shared file once when many functions are emitted together",
  async () => {
    // More functions than are emitted at a time, all carrying one shared chunk.
    const names = Array.from({ length: 24 }, (_, i) => `fn-${String(i).padStart(2, "0")}`);
    const dir = await mkdtemp(join(tmpdir(), "1tube-vercel-many-"));
    const out = await tmpOutDir("many");
    try {
      await writeFile(join(dir, "deno.json"), JSON.stringify({ imports: {} }));
      await mkdir(join(dir, "_shared"), { recursive: true });
      await writeFile(join(dir, "_shared", "common.ts"), `export const tag = "shared-by-all";\n`);
      for (const name of names) {
        await mkdir(join(dir, name), { recursive: true });
        await writeFile(
          join(dir, name, "index.ts"),
          `import { tag } from "../_shared/common.ts";\nDeno.serve(() => new Response(tag + ":${name}"));\n`,
        );
      }
      const announced: string[] = [];
      const result = await buildVercel({
        functionsDir: dir,
        outDir: out,
        configPath: join(dir, "deno.json"),
        onProgress: (event) => {
          if (event.phase === "emit-function") announced.push(event.name);
        },
      });
      // Announced in input order, whichever function finished first.
      assertEquals(announced, names);
      assertEquals(result.functions.map((f) => f.name), names);

      const shared = result.functions[0].moduleFiles.filter((file) =>
        result.functions.every((f) => f.moduleFiles.includes(file))
      );
      assert(shared.length > 0, "every function should carry the shared chunk");
      let placed = 0;
      for (const fn of result.functions) {
        for (const file of fn.moduleFiles) {
          placed++;
          if (await exists(join(fn.funcDir, `${file}.map`))) placed++;
        }
      }
      assertEquals(result.linkedFiles + result.copiedFiles, placed);
      if (await tempDirHardLinks()) {
        assertEquals(result.copiedFiles, 0);
        for (const file of shared) {
          for (const fn of result.functions) {
            assertEquals(
              (await stat(join(fn.funcDir, file))).nlink,
              names.length,
              `${file} should be one file with a name in every function`,
            );
          }
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      await rm(out, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test("runVercelBuild accepts --no-link-files", async () => {
  const out = await tmpOutDir("flag");
  try {
    const code = await runVercelBuild([
      "--functions",
      PLAYGROUND,
      "--out",
      out,
      "--only",
      "hello",
      "--sourcemap",
      "none",
      "--no-link-files",
    ]);
    assertEquals(code, 0);
  } finally {
    await rm(out, { recursive: true, force: true }).catch(() => {});
  }
});
