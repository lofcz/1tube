const DIRECTIVE = "//# sourceMappingURL=";
const DEBUG_ID = "//# debugId=";

function isBlank(code: number): boolean {
  // Line feed, carriage return, space, tab.
  return code === 10 || code === 13 || code === 32 || code === 9;
}

/** The last line of `code`, apart from blank space after it, when it starts with `prefix`. */
function trailingLine(
  code: string,
  prefix: string,
): { start: number; end: number } | null {
  let end = code.length;
  while (end > 0 && isBlank(code.charCodeAt(end - 1))) end--;
  const start = code.lastIndexOf("\n", end - 1) + 1;
  return code.startsWith(prefix, start) ? { start, end } : null;
}

/** `code` with the line at `at`, and the line break before it, replaced by `replacement`. */
function replaceLine(
  code: string,
  at: { start: number; end: number },
  replacement: string,
): string {
  const from = at.start > 0 && code[at.start - 1] === "\n"
    ? at.start - 1
    : at.start;
  return code.slice(0, from) + replacement + code.slice(at.end);
}

/**
 * Where a file's source-map directive is: on its last line, apart from blank
 * space after it. The same characters anywhere else belong to the program (a
 * compiler bundled into a function holds them in a string literal, as
 * TypeScript's emitter does), so nothing before the last line is a directive.
 *
 * Returns the directive's range without its line break, or null.
 */
export function trailingSourceMapDirective(
  code: string,
): { start: number; end: number } | null {
  return trailingLine(code, DIRECTIVE);
}

/**
 * `code` with its source-map directive, and the line break before it,
 * replaced by `replacement`. Code without a directive is returned as it is.
 */
export function replaceSourceMapDirective(
  code: string,
  replacement: string,
): string {
  const at = trailingSourceMapDirective(code);
  return at ? replaceLine(code, at, replacement) : code;
}

/**
 * `code` without the lines that tie it to its source map: the directive that
 * names the map file and, above it, the debug id the bundler derives from the
 * map. Both describe the map, which holds the paths of the sources, so the
 * same program built in another place has different ones.
 */
export function withoutSourceMapReference(code: string): string {
  const withoutDirective = replaceSourceMapDirective(code, "\n");
  const debugId = trailingLine(withoutDirective, DEBUG_ID);
  return debugId ? replaceLine(withoutDirective, debugId, "\n") : withoutDirective;
}
