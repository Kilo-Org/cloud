/**
 * Shared PR review line-range labels: single lines use `L{line}` and
 * multi-line selections use an en-dash range, `L{startLine}–L{line}`.
 */
export function formatLineRangeLabel(line: number, startLine?: number): string {
  if (startLine !== undefined && startLine !== line) {
    return `L${startLine}–L${line}`;
  }
  return `L${line}`;
}

/** `path:L…` location label for the pending list and no-anchor fallback body. */
export function formatLineLocation(path: string, line: number, startLine?: number): string {
  return `${path}:${formatLineRangeLabel(line, startLine)}`;
}
