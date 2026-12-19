/**
 * A profile's main fields: which `package.json` field names the entry file of
 * a package that has no `exports`.
 *
 * The bundler has no setting for them. It reads a list of its own for each
 * platform (`main` before `module` for Node; `browser`, `module`, `main`
 * for the browser), so a package that ships an ES module build beside a
 * CommonJS one would be bundled from whichever the platform prefers. This
 * plugin asks the bundler where a bare import leads and, when that is the
 * entry of a directory with a `package.json`, picks the entry by the
 * profile's fields instead.
 *
 * Only the choice of the entry file is made here. Which directory a package
 * is found in, `exports`, extensions and index files stay the bundler's.
 */

import { readFile, stat } from "node:fs/promises";
import { join, sep } from "node:path";

type ProbeData = { mainFieldsProbe?: boolean } & Record<string, unknown>;

/** `pkg`, `@scope/pkg` and what follows the name, or null for a specifier that names no package. */
function splitPackageSpecifier(specifier: string): { name: string; subpath: string } | null {
  const parts = specifier.split("/");
  const count = specifier.startsWith("@") ? 2 : 1;
  if (parts.length < count || parts.slice(0, count).some((part) => part === "")) return null;
  return { name: parts.slice(0, count).join("/"), subpath: parts.slice(count).join("/") };
}

/** The directory of package `name` that `file` lies in, or null when it lies in none. */
function packageRootOf(file: string, name: string): string | null {
  const marker = `${sep}node_modules${sep}${name.split("/").join(sep)}${sep}`;
  const at = file.lastIndexOf(marker);
  return at === -1 ? null : file.slice(0, at + marker.length - 1);
}

async function readPackageJson(dir: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    return parsed !== null && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export function mainFieldsPlugin(mainFields: readonly string[]): Bun.BunPlugin {
  return {
    name: "1tube-main-fields",
    setup(build) {
      // The entry of a directory depends on nothing but the directory.
      const entries = new Map<string, Promise<string | null>>();

      const entryOf = (dir: string, kind: Bun.ImportKind, data: ProbeData): Promise<string | null> => {
        let entry = entries.get(dir);
        if (!entry) {
          entry = (async () => {
            const manifest = await readPackageJson(dir);
            if (!manifest) return null;
            for (const field of mainFields) {
              const target = manifest[field];
              if (typeof target !== "string" || target === "") continue;
              // The bundler completes the path: an extension, or the index file of a directory.
              const found = await build.resolve(`./${target.replace(/^\.?\/+/, "")}`, {
                kind,
                resolveDir: dir,
                importer: join(dir, "package.json"),
                pluginData: data,
              });
              if (found.errors.length === 0 && !found.external && found.namespace === "file") {
                return found.path;
              }
            }
            return null;
          })();
          entries.set(dir, entry);
        }
        return entry;
      };

      build.onResolve({ filter: /^[^./#]/ }, async (args) => {
        // A scheme (`node:`, `npm:`, `https:`) or a drive path names no package directory.
        if (args.path.includes(":")) return undefined;
        const incoming = args.pluginData as ProbeData | undefined;
        if (incoming?.mainFieldsProbe) return undefined;
        const specifier = splitPackageSpecifier(args.path);
        if (!specifier) return undefined;

        // Where the import leads when every resolver has had its say. The other
        // probing resolvers stand down for `probe`, and this one for its own mark.
        const data: ProbeData = { ...incoming, probe: true, mainFieldsProbe: true };
        const found = await build.resolve(args.path, {
          importer: args.importer,
          kind: args.kind,
          resolveDir: args.resolveDir,
          namespace: args.namespace,
          pluginData: data,
        });
        if (found.errors.length > 0 || found.external || found.namespace !== "file") return undefined;

        const root = packageRootOf(found.path, specifier.name);
        if (!root) return found;
        // With `exports` the package itself says what every specifier leads to.
        const manifest = await readPackageJson(root);
        if (!manifest || manifest.exports !== undefined) return found;
        const dir = specifier.subpath === "" ? root : join(root, ...specifier.subpath.split("/"));
        if (dir !== root && !(await isDirectory(dir))) return found;

        const entry = await entryOf(dir, args.kind, data);
        return entry === null || entry === found.path ? found : { ...found, path: entry };
      });
    },
  };
}
