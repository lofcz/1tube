/**
 * Flags the build commands took once and no longer do. Passing one is an
 * error that says what holds instead, so a script that still passes it does
 * not go on believing the flag had an effect.
 */
const REMOVED_BUILD_FLAGS: Readonly<Record<string, string>> = {
  "--ecma-target":
    "the bundler has no syntax target; bundles keep the syntax of their sources, which workerd and Node 24 run as it is",
  "--minify": "bundles are always minified",
};

/** Why `arg` (`--flag` or `--flag=value`) is refused, or null when it is not a removed flag. */
export function removedBuildFlag(arg: string): string | null {
  const eq = arg.indexOf("=");
  const flag = eq === -1 ? arg : arg.slice(0, eq);
  const reason = REMOVED_BUILD_FLAGS[flag];
  return reason === undefined ? null : `${flag} was removed: ${reason}`;
}
