/**
 * A flag the build commands no longer take is refused with what holds
 * instead, never accepted and ignored.
 */

import { test } from "bun:test";
import { assert, assertEquals } from "./_assert.ts";
import { runBuild } from "../src/cli/build.ts";
import { runPackage } from "../src/cli/package.ts";
import { removedBuildFlag } from "../src/cli/removed-flags.ts";

async function refusal(run: () => Promise<number>): Promise<{ code: number; said: string }> {
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    return { code: await run(), said: errors.join("\n") };
  } finally {
    console.error = originalError;
  }
}

test("removed build flags: recognised with and without a value", () => {
  assert(removedBuildFlag("--ecma-target")?.startsWith("--ecma-target was removed: "));
  assert(removedBuildFlag("--ecma-target=es2022")?.startsWith("--ecma-target was removed: "));
  assert(removedBuildFlag("--minify")?.startsWith("--minify was removed: "));
  assertEquals(removedBuildFlag("--sourcemap"), null);
  assertEquals(removedBuildFlag("--minify-more"), null);
});

for (const target of ["workerd", "vercel"]) {
  for (const args of [["--ecma-target", "es2022"], ["--ecma-target=esnext"], ["--minify"]]) {
    test(`build --target ${target} refuses ${args[0]}`, async () => {
      const { code, said } = await refusal(() => runBuild(["--target", target, ...args]));
      assertEquals(code, 2);
      assert(said.includes(`${args[0].split("=")[0]} was removed: `), said);
      // Said once, on its own: not the "unknown argument" answer with the usage text.
      assert(!said.includes("unknown argument"), said);
    });
  }
}

test("package refuses --minify", async () => {
  const { code, said } = await refusal(() => runPackage(["--functions", "./nowhere", "--out", "x.1tube", "--minify"]));
  assertEquals(code, 2);
  assert(said.includes("--minify was removed: bundles are always minified"), said);
});
