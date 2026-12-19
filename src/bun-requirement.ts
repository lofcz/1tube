/**
 * The check that the running Bun can run 1tube.
 *
 * Neither npm nor Bun stops a package from starting on a runtime outside its
 * `engines` range, and an older Bun fails late and obscurely: the gateway
 * depends on runtime-plugin and `Bun.serve` behaviour that older versions
 * lack. The CLI and the gateway therefore compare `Bun.version` with the
 * range themselves before doing anything else.
 */

import { BUN_RANGE, VERSION } from "./version.ts";

/**
 * One line saying why `bunVersion` cannot run 1tube, or null when it can.
 * A manifest without a range (unreadable package.json) accepts every version.
 */
export function unsupportedBunMessage(
  bunVersion: string = Bun.version,
  range: string | undefined = BUN_RANGE,
): string | null {
  if (!range || Bun.semver.satisfies(bunVersion, range)) return null;
  return `[1tube] Bun ${bunVersion} cannot run 1tube ${VERSION}: it needs Bun ${range}. ` +
    "Upgrade Bun (https://bun.sh/docs/installation) and start again.";
}
