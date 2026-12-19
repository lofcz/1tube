const DIRECTIVE = "//# sourceMappingURL=";

function isBlank(code: number): boolean {
  // Line feed, carriage return, space, tab.
  return code === 10 || code === 13 || code === 32 || code === 9;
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
  let end = code.length;
  while (end > 0 && isBlank(code.charCodeAt(end - 1))) end--;
  const start = code.lastIndexOf("\n", end - 1) + 1;
  return code.startsWith(DIRECTIVE, start) ? { start, end } : null;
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
  if (!at) return code;
  const from = at.start > 0 && code[at.start - 1] === "\n"
    ? at.start - 1
    : at.start;
  return code.slice(0, from) + replacement + code.slice(at.end);
}
