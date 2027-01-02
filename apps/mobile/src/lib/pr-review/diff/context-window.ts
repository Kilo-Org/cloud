// Pure window arithmetic for context expansion. A gap is loaded in
// `windowSize`-line slices; `startLine` comes from the expand separator,
// which already points at the first unloaded line. The end is clamped by
// the gap's own `endLine` so the last slice never overshoots the gap.

export type ContextWindow = {
  startLine: number;
  endLine: number;
};

export function buildContextWindow(args: {
  startLine: number;
  endLine: number;
  windowSize: number;
}): ContextWindow {
  const nextEndLine = Math.min(args.endLine, args.startLine + args.windowSize - 1);
  return { startLine: args.startLine, endLine: nextEndLine };
}
