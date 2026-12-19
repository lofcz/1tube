/**
 * One gateway owns its port. A second gateway started on the same port must
 * fail to bind and say so, instead of joining the first on the socket and
 * taking a share of its connections.
 */

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devGatewayEnv } from "./_helpers.ts";

const SERVER = join(import.meta.dir, "..", "src", "server.ts");

/** A project whose one function answers with `who`. */
async function project(root: string, who: string): Promise<string> {
  const functions = join(root, who, "functions");
  await mkdir(join(functions, "whoami"), { recursive: true });
  await writeFile(
    join(functions, "whoami", "index.ts"),
    `globalThis.__edgeFunctionRegistry.register(() => Response.json({ who: ${JSON.stringify(who)} }), { public: true });\n`,
  );
  return functions;
}

function startGateway(root: string, functions: string, port: number) {
  return Bun.spawn(
    [process.execPath, "--no-env-file", SERVER, "--dev", "--functions", functions, "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: root,
      env: { ...process.env, ...devGatewayEnv({ "1TUBE_DISABLE_RATE_LIMIT": "1", "1TUBE_INVOCATION_LOGS": "0" }) },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

test("a second gateway on a taken port exits with a port-in-use error", async () => {
  const root = await mkdtemp(join(tmpdir(), "1tube-port-exclusive-"));
  const reservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = reservation.port!;
  reservation.stop(true);
  const url = `http://127.0.0.1:${port}/functions/v1/whoami`;

  const first = startGateway(root, await project(root, "first"), port);
  const firstLogs = Promise.all([new Response(first.stdout).text(), new Response(first.stderr).text()]);
  let second: ReturnType<typeof startGateway> | undefined;
  try {
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(500) });
        ready = response.ok;
        await response.body?.cancel();
      } catch { /* gateway is still starting */ }
      if (!ready) await Bun.sleep(50);
    }
    expect(ready).toBe(true);

    second = startGateway(root, await project(root, "second"), port);
    // A gateway that does bind keeps running; give it a bounded wait so the
    // failure is reported as the wrong exit rather than as a hung test.
    const hung = setTimeout(() => second?.kill("SIGKILL"), 20_000);
    const [stderr, code] = await Promise.all([new Response(second.stderr).text(), second.exited]);
    clearTimeout(hung);
    expect(stderr).toContain(`Port ${port} is already in use on 127.0.0.1.`);
    expect(code).toBe(1);

    // The port still belongs to the first gateway alone: fresh connections
    // all reach it.
    for (let i = 0; i < 8; i++) {
      const response = await fetch(url, { headers: { connection: "close" } });
      expect(await response.json()).toEqual({ who: "first" });
    }
  } finally {
    second?.kill("SIGKILL");
    first.kill("SIGTERM");
    await first.exited;
    await firstLogs;
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
