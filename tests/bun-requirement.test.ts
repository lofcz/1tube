/**
 * The Bun requirement is written once, in `engines.bun` of package.json.
 * The start-up check reads it from there, and the CI and release workflows
 * must install a Bun inside it.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../package.json";
import { unsupportedBunMessage } from "../src/bun-requirement.ts";
import { BUN_RANGE } from "../src/version.ts";

const ROOT = join(import.meta.dir, "..");

describe("bun requirement", () => {
  test("the range comes from package.json and admits the running Bun", () => {
    expect(BUN_RANGE).toBe(manifest.engines.bun);
    expect(unsupportedBunMessage()).toBeNull();
  });

  test("a Bun outside the range gets one line naming both versions", () => {
    expect(unsupportedBunMessage("1.5.0", ">=1.5.0")).toBeNull();
    expect(unsupportedBunMessage("1.6.2", ">=1.5.0")).toBeNull();
    const message = unsupportedBunMessage("1.4.3", ">=1.5.0");
    expect(message).toContain("Bun 1.4.3");
    expect(message).toContain(">=1.5.0");
    expect(message!.split("\n")).toHaveLength(1);
  });

  test("the CLI and the gateway refuse to start outside the range", async () => {
    // A copy of the package whose manifest asks for a Bun nobody has.
    const copy = await mkdtemp(join(tmpdir(), "1tube-bun-requirement-"));
    try {
      await cp(join(ROOT, "src"), join(copy, "src"), { recursive: true });
      await symlink(join(ROOT, "node_modules"), join(copy, "node_modules"));
      await writeFile(
        join(copy, "package.json"),
        JSON.stringify({ ...manifest, engines: { bun: ">=999.0.0" } }),
      );
      for (const entry of ["launch.ts", "server.ts"]) {
        const run = spawnSync(process.execPath, ["--no-env-file", join(copy, "src", entry), "--version"], {
          cwd: copy,
          encoding: "utf8",
        });
        expect(run.stderr.trim()).toBe(
          `[1tube] Bun ${Bun.version} cannot run 1tube ${manifest.version}: it needs Bun >=999.0.0. ` +
            "Upgrade Bun (https://bun.sh/docs/installation) and start again.",
        );
        expect(run.stdout).toBe("");
        expect(run.status).toBe(78);
      }
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  test("the workflows install a Bun inside the range", async () => {
    for (const workflow of ["ci.yml", "release.yml"]) {
      const doc = Bun.YAML.parse(await readFile(join(ROOT, ".github", "workflows", workflow), "utf8")) as {
        jobs: Record<string, { steps: Array<{ uses?: string; with?: Record<string, unknown> }> }>;
      };
      const versions = Object.values(doc.jobs)
        .flatMap((job) => job.steps)
        .filter((step) => step.uses?.startsWith("oven-sh/setup-bun@"))
        .map((step) => String(step.with?.["bun-version"]));
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) {
        expect(Bun.semver.satisfies(version, manifest.engines.bun)).toBe(true);
      }
    }
  });
});
