/**
 * A bundle's source-map directive is its last line and nothing else. Regression: the minify
 * pass removed the first "//# sourceMappingURL=" it found anywhere in a file, to the end of
 * that line. A function that bundles a compiler carries those characters in a string literal
 * (TypeScript's emitter does), and in a minified, one-line chunk the rest of the program went
 * with them: the chunk no longer parsed.
 */

import { afterEach, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assert, assertEquals } from "./_assert.ts";
import { bundleAllChunked } from "../src/bundler/core.ts";
import { VERCEL_PROFILE } from "../src/backends/vercel/bundle-profile.ts";
import {
  replaceSourceMapDirective,
  trailingSourceMapDirective,
  withoutSourceMapReference,
} from "../src/bundler/source-map-directive.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

test("source-map directive: only the last line of a file is one", () => {
  const directive = "//# sourceMappingURL=";
  assertEquals(trailingSourceMapDirective("a;\n" + directive + "a.js.map\n"), { start: 3, end: 3 + directive.length + 8 });
  assertEquals(trailingSourceMapDirective("a;\n" + directive + "a.js.map\r\n\n"), { start: 3, end: 3 + directive.length + 8 });
  assertEquals(trailingSourceMapDirective('const s="' + directive + '";\nb();\n'), null);
  assertEquals(trailingSourceMapDirective('const s="' + directive + '";b();'), null);
  assertEquals(trailingSourceMapDirective(""), null);

  assertEquals(replaceSourceMapDirective("a;\n" + directive + "a.js.map\n", ""), "a;\n");
  assertEquals(replaceSourceMapDirective("a;\n" + directive + "a.js.map\n", "\n"), "a;\n\n");
  assertEquals(replaceSourceMapDirective(directive + "only.map", ""), "");
  const program = 'const s="' + directive + 'x";b();';
  assertEquals(replaceSourceMapDirective(program, ""), program);
  // A literal in the program and a real directive after it: only the directive goes.
  assertEquals(replaceSourceMapDirective(program + "\n" + directive + "p.js.map\n", ""), program + "\n");
});

test("source-map reference: the directive and the debug id above it are not part of the program", () => {
  const directive = "//# sourceMappingURL=a.js.map";
  const debugId = "//# debugId=0123456789ABCDEF0123456789ABCDEF";
  assertEquals(withoutSourceMapReference("a;\n\n" + debugId + "\n" + directive + "\n").trim(), "a;");
  assertEquals(withoutSourceMapReference("a;\n" + directive + "\n").trim(), "a;");
  assertEquals(withoutSourceMapReference("a;\n" + debugId + "\n").trim(), "a;");
  // Two builds of one program differ only in these lines.
  assertEquals(
    withoutSourceMapReference("a;\n\n" + debugId + "\n" + directive + "\n"),
    withoutSourceMapReference("a;\n\n//# debugId=FEDCBA9876543210FEDCBA9876543210\n//# sourceMappingURL=renamed.js.map\n"),
  );
  // Inside the program the same characters are a string of its own.
  const program = 'const s="' + debugId + '";b();';
  assertEquals(withoutSourceMapReference(program), program);
  assertEquals(withoutSourceMapReference(program + "\n" + debugId + "\n" + directive).trim(), program);
});

test("bundler: a string that looks like a source-map directive survives minify with linked maps", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "1tube-sourcemap-directive-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const entry = join(dir, "functions", "emit", "index.ts");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(
    entry,
    'export function footer(name: string): string {\n  return "//# sourceMappingURL=" + name + ".map";\n}\nconsole.log(footer("x"), "still here after the literal");\n',
  );

  const out = join(dir, "out");
  await bundleAllChunked({
    inputs: [{ name: "emit", entrypoint: entry }],
    outDir: out,
    profile: VERCEL_PROFILE,
    sourcemap: "linked",
  });

  const files: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else files.push(p);
    }
  };
  await walk(out);
  const scripts = files.filter((file) => file.endsWith(".js") || file.endsWith(".mjs"));
  assert(scripts.length > 0, "the bundle has scripts");
  let holdsLiteral = false;
  for (const script of scripts) {
    const code = await readFile(script, "utf8");
    // Throws on a chunk that no longer parses.
    new Bun.Transpiler({ loader: "js" }).scan(code);
    if (code.includes("still here after the literal")) holdsLiteral = true;
    if (files.includes(script + ".map")) {
      const at = trailingSourceMapDirective(code);
      assert(at !== null, "a script with a map ends with its directive: " + script);
      assertEquals(code.slice(at!.start, at!.end), "//# sourceMappingURL=" + script.split("/").pop() + ".map");
    }
  }
  assert(holdsLiteral, "what follows the literal is still in the bundle");
});
