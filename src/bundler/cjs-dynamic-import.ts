/**
 * Node's shape for `import()` of a CommonJS module in code-split bundles.
 *
 * In Node the namespace of a dynamically imported CommonJS module has
 * `module.exports` as its `default`, plus one named export per name that
 * `cjs-module-lexer` detects statically. The bundler reads an `__esModule`
 * marker the way Babel does instead and makes `exports.default` the
 * `default`, so code written against Node gets something else once bundled.
 *
 * This plugin gives the bundle Node's shape: a dynamic import that resolves to
 * a CommonJS file is routed through a small ESM wrapper that re-exports
 * `module.exports` as `default` plus one named export per detected name.
 */

import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { init as initCjsLexer, parse as parseCjs } from "cjs-module-lexer";
import { init as initEsmLexer, parse as parseEsm } from "es-module-lexer";

const NAMESPACE = "1tube-cjs-dynamic";

type ProbeData = { cjsDynamicProbe?: boolean; probe?: boolean; builtinProbe?: boolean };

async function isCommonJs(path: string, source: string): Promise<boolean> {
  if (path.endsWith(".cjs")) return true;
  if (!path.endsWith(".js")) return false;
  // The format is read from the file's syntax, as the bundler reads it, not
  // from `package.json#type`.
  await initEsmLexer;
  try {
    return !parseEsm(source)[3];
  } catch {
    return false;
  }
}

/** Export names of a CommonJS module, following `module.exports = require(…)`. */
async function commonJsExportNames(
  build: Bun.PluginBuilder,
  path: string,
  seen = new Set<string>(),
): Promise<Set<string>> {
  const names = new Set<string>();
  if (seen.has(path)) return names;
  seen.add(path);
  await initCjsLexer();
  const { exports, reexports } = parseCjs(await readFile(path, "utf8"));
  // A string export name must be well-formed Unicode, or the build fails.
  for (const name of exports) if (name.isWellFormed()) names.add(name);
  for (const specifier of reexports) {
    const target = await build.resolve(specifier, {
      kind: "require-call",
      resolveDir: dirname(path),
      importer: path,
      pluginData: { cjsDynamicProbe: true },
    });
    if (target.errors.length > 0 || target.external || target.namespace !== "file") continue;
    for (const name of await commonJsExportNames(build, target.path, seen)) names.add(name);
  }
  names.delete("default");
  names.delete("__esModule");
  return names;
}

/**
 * Every name is exported as a string module export name (`export { x as "y" }`),
 * so the bundler's parser decides how to print it instead of us classifying
 * identifiers and reserved words. Locals are generated, so they never clash.
 */
function wrapperSource(path: string, names: Iterable<string>): string {
  const lines = [
    `const __cjs = require(${JSON.stringify(path)});`,
    "export default __cjs;",
  ];
  const specifiers: string[] = [];
  let index = 0;
  for (const name of names) {
    const local = `__cjs_${index++}`;
    lines.push(`const ${local} = __cjs[${JSON.stringify(name)}];`);
    specifiers.push(`${local} as ${JSON.stringify(name)}`);
  }
  if (specifiers.length > 0) lines.push(`export { ${specifiers.join(", ")} };`);
  return lines.join("\n") + "\n";
}

export function cjsDynamicImportPlugin(): Bun.BunPlugin {
  return {
    name: "1tube-cjs-dynamic-import",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind !== "dynamic-import") return undefined;
        const data = args.pluginData as ProbeData | undefined;
        if (data?.cjsDynamicProbe || data?.probe || data?.builtinProbe) return undefined;
        // Resolve as a static import so this plugin does not see its own probe.
        const resolved = await build.resolve(args.path, {
          kind: "import-statement",
          importer: args.importer,
          resolveDir: args.resolveDir,
          namespace: args.namespace,
          pluginData: { cjsDynamicProbe: true },
        });
        if (resolved.errors.length > 0 || resolved.external || resolved.namespace !== "file") {
          return undefined;
        }
        let source: string;
        try {
          source = await readFile(resolved.path, "utf8");
        } catch {
          return undefined;
        }
        if (!(await isCommonJs(resolved.path, source))) return undefined;
        return { path: resolved.path, namespace: NAMESPACE };
      });

      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, async (args) => ({
        contents: wrapperSource(args.path, await commonJsExportNames(build, args.path)),
        loader: "js",
        resolveDir: dirname(args.path),
      }));
    },
  };
}
