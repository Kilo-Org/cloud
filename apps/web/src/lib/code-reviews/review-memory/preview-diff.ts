export type ReviewGuidanceDiffLineType = 'context' | 'add' | 'remove';

export type ReviewGuidanceDiffLine = {
  type: ReviewGuidanceDiffLineType;
  text: string;
};

export type ReviewGuidanceDiff = {
  lines: ReviewGuidanceDiffLine[];
  added: number;
  removed: number;
};

const MAX_LCS_CELLS = 1_000_000;

function splitLines(content: string): string[] {
  if (content.length === 0) return [];
  return content.replace(/\r\n?/g, '\n').split('\n');
}

export function matchReviewGuidanceLineEndings(content: string, existing: string | null): string {
  if (existing === null) return content;
  const lineEnding = existing.match(/\r\n|\r|\n/)?.[0] ?? '\n';
  const normalized = content.replace(/\r\n?/g, '\n');
  return lineEnding === '\n' ? normalized : normalized.replace(/\n/g, lineEnding);
}

function diffMiddle(
  oldLines: readonly string[],
  newLines: readonly string[]
): ReviewGuidanceDiffLine[] {
  if (oldLines.length === 0) {
    return newLines.map(text => ({ type: 'add', text }));
  }
  if (newLines.length === 0) {
    return oldLines.map(text => ({ type: 'remove', text }));
  }
  if (oldLines.length * newLines.length > MAX_LCS_CELLS) {
    return [
      ...oldLines.map(text => ({ type: 'remove' as const, text })),
      ...newLines.map(text => ({ type: 'add' as const, text })),
    ];
  }

  const rows = oldLines.length + 1;
  const columns = newLines.length + 1;
  const lengths: Uint32Array[] = Array.from({ length: rows }, () => new Uint32Array(columns));
  for (let oldIndex = oldLines.length - 1; oldIndex >= 0; oldIndex -= 1) {
    const row = lengths[oldIndex];
    const nextRow = lengths[oldIndex + 1];
    const oldLine = oldLines[oldIndex];
    for (let newIndex = newLines.length - 1; newIndex >= 0; newIndex -= 1) {
      row[newIndex] =
        oldLine === newLines[newIndex]
          ? nextRow[newIndex + 1] + 1
          : Math.max(nextRow[newIndex], row[newIndex + 1]);
    }
  }

  const result: ReviewGuidanceDiffLine[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  while (oldIndex < oldLines.length && newIndex < newLines.length) {
    const oldLine = oldLines[oldIndex];
    if (oldLine === newLines[newIndex]) {
      result.push({ type: 'context', text: oldLine });
      oldIndex += 1;
      newIndex += 1;
    } else if ((lengths[oldIndex + 1][newIndex] ?? 0) >= (lengths[oldIndex][newIndex + 1] ?? 0)) {
      result.push({ type: 'remove', text: oldLine });
      oldIndex += 1;
    } else {
      result.push({ type: 'add', text: newLines[newIndex] });
      newIndex += 1;
    }
  }
  while (oldIndex < oldLines.length) {
    result.push({ type: 'remove', text: oldLines[oldIndex] });
    oldIndex += 1;
  }
  while (newIndex < newLines.length) {
    result.push({ type: 'add', text: newLines[newIndex] });
    newIndex += 1;
  }
  return result;
}

export function buildReviewGuidanceDiff(before: string | null, after: string): ReviewGuidanceDiff {
  const oldLines = splitLines(before ?? '');
  const newLines = splitLines(after);

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const lines: ReviewGuidanceDiffLine[] = [
    ...oldLines.slice(0, prefix).map(text => ({ type: 'context' as const, text })),
    ...diffMiddle(oldLines.slice(prefix, oldEnd), newLines.slice(prefix, newEnd)),
    ...oldLines.slice(oldEnd).map(text => ({ type: 'context' as const, text })),
  ];
  const added = lines.filter(line => line.type === 'add').length;
  const removed = lines.filter(line => line.type === 'remove').length;
  return { lines, added, removed };
}
