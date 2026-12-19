import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface PackageManifest {
  version?: string;
  engines?: { bun?: string };
}

function readManifest(): PackageManifest {
  try {
    const dir = fileURLToPath(new URL(".", import.meta.url));
    return JSON.parse(readFileSync(join(dir, "..", "package.json"), "utf8"));
  } catch {
    return {};
  }
}

const manifest = readManifest();

export const VERSION = manifest.version ?? "unknown";

/**
 * The Bun versions this package runs on: `engines.bun` of package.json, the
 * only place the requirement is written down. Undefined when the manifest
 * cannot be read.
 */
export const BUN_RANGE: string | undefined = manifest.engines?.bun;
