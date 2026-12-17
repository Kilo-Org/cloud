/**
 * Pure unified-diff builder for workflow scripts. The side panel renders a
 * stored workflow update as one diff instead of two full scripts, so a user
 * can see exactly what changed before approving the new version.
 *
 * The diff is line-based (split on '\n') and never looks inside a line, so the
 * syntax highlighter can stay a separate per-line module.
 */
export type ScriptDiffLineKind = 'context' | 'add' | 'del';
// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
export type ScriptDiffLine = { kind: ScriptDiffLineKind; text: string };
// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
export type ScriptDiffHunk = { header: string; lines: ScriptDiffLine[] };
export type ScriptDiff =
  | { kind: 'unchanged' }
  | { kind: 'tooLarge' }
  | { kind: 'hunks'; hunks: ScriptDiffHunk[] };

/**
 * MAX_DIFF_LINES caps each side at 1200 lines, which bounds Myers' trace
 * storage well below the quadratic DP table it replaces. Larger scripts fall
 * back to a plain script block.
 */
export const MAX_DIFF_LINES = 1200;
export const DIFF_CONTEXT_LINES = 3;

/**
 * An empty script is an empty file: zero lines. A script ending in '\n' keeps
 * the trailing empty line, so a trailing-newline-only change still diffs as
 * one changed line instead of being silently swallowed.
 */
const splitScriptLines = (script: string): string[] => (script === '' ? [] : script.split('\n'));

type EditOp =
  | { kind: 'context'; oldIndex: number; newIndex: number }
  | { kind: 'del'; oldIndex: number }
  | { kind: 'add'; newIndex: number };

/**
 * Myers shortest-edit-script line diff over the trimmed middle slice. Each
 * edit step's furthest-reaching coordinates are stored in a compact trace and
 * backtracked into operations; contiguous replacements are then ordered as
 * deletions before insertions.
 */
const computeEditScript = (
  oldLines: readonly string[],
  newLines: readonly string[],
  oldOffset: number,
  newOffset: number
): EditOp[] => {
  const oldLength = oldLines.length;
  const newLength = newLines.length;
  if (oldLength === 0) {
    return Array.from({ length: newLength }, (_unused, index) => ({
      kind: 'add' as const,
      newIndex: newOffset + index,
    }));
  }
  if (newLength === 0) {
    return Array.from({ length: oldLength }, (_unused, index) => ({
      kind: 'del' as const,
      oldIndex: oldOffset + index,
    }));
  }

  const maxDistance = oldLength + newLength;
  const offset = maxDistance + 1;
  const furthest = new Int16Array(2 * maxDistance + 3);
  furthest[offset + 1] = 0;
  const trace: Int16Array[] = [];
  let foundDistance = -1;

  for (let distance = 0; distance <= maxDistance && foundDistance === -1; distance += 1) {
    trace.push(furthest.slice(offset - distance, offset + distance + 1));
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      let x: number;
      if (diagonal === -distance) {
        x = furthest[offset + diagonal + 1] ?? 0;
      } else if (
        diagonal !== distance &&
        (furthest[offset + diagonal - 1] ?? 0) < (furthest[offset + diagonal + 1] ?? 0)
      ) {
        x = furthest[offset + diagonal + 1] ?? 0;
      } else {
        x = (furthest[offset + diagonal - 1] ?? 0) + 1;
      }
      let y = x - diagonal;
      while (x < oldLength && y < newLength && oldLines[x] === newLines[y]) {
        x += 1;
        y += 1;
      }
      furthest[offset + diagonal] = x;
      if (x >= oldLength && y >= newLength) {
        foundDistance = distance;
        break;
      }
    }
  }

  const reversed: EditOp[] = [];
  let x = oldLength;
  let y = newLength;
  for (let distance = foundDistance; distance >= 0; distance -= 1) {
    if (distance === 0) {
      while (x > 0 && y > 0) {
        x -= 1;
        y -= 1;
        reversed.push({
          kind: 'context',
          oldIndex: oldOffset + x,
          newIndex: newOffset + y,
        });
      }
      break;
    }
    const snapshot = trace[distance];
    if (snapshot === undefined) {
      break;
    }
    const diagonal = x - y;
    let previousDiagonal: number;
    if (diagonal === -distance) {
      previousDiagonal = diagonal + 1;
    } else if (
      diagonal !== distance &&
      (snapshot[diagonal - 1 + distance] ?? 0) < (snapshot[diagonal + 1 + distance] ?? 0)
    ) {
      previousDiagonal = diagonal + 1;
    } else {
      previousDiagonal = diagonal - 1;
    }
    const previousX = snapshot[previousDiagonal + distance] ?? 0;
    const previousY = previousX - previousDiagonal;
    while (x > previousX && y > previousY) {
      x -= 1;
      y -= 1;
      reversed.push({
        kind: 'context',
        oldIndex: oldOffset + x,
        newIndex: newOffset + y,
      });
    }
    if (x === previousX) {
      y -= 1;
      reversed.push({ kind: 'add', newIndex: newOffset + y });
    } else {
      x -= 1;
      reversed.push({ kind: 'del', oldIndex: oldOffset + x });
    }
    x = previousX;
    y = previousY;
  }
  reversed.reverse();

  const ops: EditOp[] = [];
  for (let index = 0; index < reversed.length; ) {
    const op = reversed[index];
    if (op === undefined) {
      break;
    }
    if (op.kind === 'context') {
      ops.push(op);
      index += 1;
      continue;
    }
    const deletions: EditOp[] = [];
    const additions: EditOp[] = [];
    while (index < reversed.length) {
      const current = reversed[index];
      if (current === undefined || current.kind === 'context') {
        break;
      }
      if (current.kind === 'del') {
        deletions.push(current);
      } else {
        additions.push(current);
      }
      index += 1;
    }
    ops.push(...deletions, ...additions);
  }
  return ops;
};

/**
 * One contiguous run of edits. The old/new ranges are half-open index ranges
 * into the split line arrays; a pure insertion or deletion has an empty range
 * on the side it does not touch.
 */
// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
type ChangeBlock = {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
};

const collectBlocks = (
  ops: readonly EditOp[],
  oldOffset: number,
  newOffset: number
): ChangeBlock[] => {
  const blocks: ChangeBlock[] = [];
  let oldPos = oldOffset;
  let newPos = newOffset;
  let block: ChangeBlock | undefined = undefined;
  for (const op of ops) {
    if (op.kind === 'context') {
      if (block !== undefined) {
        blocks.push(block);
        block = undefined;
      }
      oldPos += 1;
      newPos += 1;
    } else {
      block ??= { newEnd: newPos, newStart: newPos, oldEnd: oldPos, oldStart: oldPos };
      if (op.kind === 'del') {
        block.oldEnd = oldPos + 1;
        oldPos += 1;
      } else {
        block.newEnd = newPos + 1;
        newPos += 1;
      }
    }
  }
  if (block !== undefined) {
    blocks.push(block);
  }
  return blocks;
};

/**
 * Merge two blocks when their DIFF_CONTEXT_LINES-wide context runs touch or
 * overlap. Context runs are unclamped here; clamping happens when the hunk is
 * emitted, so a merge at a file boundary only ever draws extra context lines.
 */
const mergeBlocks = (blocks: readonly ChangeBlock[]): ChangeBlock[] => {
  const merged: ChangeBlock[] = [];
  for (const block of blocks) {
    const previous = merged.at(-1);
    if (previous && block.oldStart - previous.oldEnd <= DIFF_CONTEXT_LINES * 2) {
      previous.oldEnd = Math.max(previous.oldEnd, block.oldEnd);
      previous.newEnd = Math.max(previous.newEnd, block.newEnd);
    } else {
      merged.push(block);
    }
  }
  return merged;
};

export const buildUnifiedScriptDiff = (oldScript: string, newScript: string): ScriptDiff => {
  if (oldScript === newScript) {
    return { kind: 'unchanged' };
  }
  const oldLines = splitScriptLines(oldScript);
  const newLines = splitScriptLines(newScript);
  if (oldLines.length > MAX_DIFF_LINES || newLines.length > MAX_DIFF_LINES) {
    return { kind: 'tooLarge' };
  }

  const minimumLength = Math.min(oldLines.length, newLines.length);
  let prefixLength = 0;
  while (prefixLength < minimumLength && oldLines[prefixLength] === newLines[prefixLength]) {
    prefixLength += 1;
  }
  let suffixLength = 0;
  const maximumSuffix = minimumLength - prefixLength;
  while (
    suffixLength < maximumSuffix &&
    oldLines[oldLines.length - 1 - suffixLength] === newLines[newLines.length - 1 - suffixLength]
  ) {
    suffixLength += 1;
  }

  const oldMiddle = oldLines.slice(prefixLength, oldLines.length - suffixLength);
  const newMiddle = newLines.slice(prefixLength, newLines.length - suffixLength);
  const ops = computeEditScript(oldMiddle, newMiddle, prefixLength, prefixLength);
  const blocks = mergeBlocks(collectBlocks(ops, prefixLength, prefixLength));

  let opCursor = 0;
  const hunks: ScriptDiffHunk[] = [];
  for (const block of blocks) {
    const oldStart = Math.max(0, block.oldStart - DIFF_CONTEXT_LINES);
    const oldEnd = Math.min(oldLines.length, block.oldEnd + DIFF_CONTEXT_LINES);
    const newStart = Math.max(0, block.newStart - DIFF_CONTEXT_LINES);
    const newEnd = Math.min(newLines.length, block.newEnd + DIFF_CONTEXT_LINES);

    /**
     * Git-style header: 1-based starts, counts covering the hunk's own lines,
     * a zero-length side printed as `-0,0` / `+0,0`.
     */
    const oldCount = oldEnd - oldStart;
    const newCount = newEnd - newStart;
    const oldPart = oldCount === 0 ? '0,0' : `${oldStart + 1},${oldCount}`;
    const newPart = newCount === 0 ? '0,0' : `${newStart + 1},${newCount}`;

    const lines: ScriptDiffLine[] = [];
    const prefixEnd = Math.min(oldEnd, prefixLength);
    for (let oldIndex = oldStart; oldIndex < prefixEnd; oldIndex += 1) {
      const text = oldLines[oldIndex];
      if (text !== undefined) {
        lines.push({ kind: 'context', text });
      }
    }

    const isInHunk = (op: EditOp): boolean => {
      if (op.kind === 'add') {
        return op.newIndex >= newStart && op.newIndex < newEnd;
      }
      if (op.kind === 'del') {
        return op.oldIndex >= oldStart && op.oldIndex < oldEnd;
      }
      return (
        op.oldIndex >= oldStart &&
        op.oldIndex < oldEnd &&
        op.newIndex >= newStart &&
        op.newIndex < newEnd
      );
    };
    const isBeforeHunk = (op: EditOp): boolean =>
      op.kind === 'add' ? op.newIndex < newStart : op.oldIndex < oldStart;

    while (opCursor < ops.length) {
      const op = ops[opCursor];
      if (op === undefined || isInHunk(op)) {
        break;
      }
      if (!isBeforeHunk(op)) {
        break;
      }
      opCursor += 1;
    }
    while (opCursor < ops.length) {
      const op = ops[opCursor];
      if (op === undefined || !isInHunk(op)) {
        break;
      }
      if (op.kind === 'add') {
        const text = newLines[op.newIndex];
        if (text !== undefined) {
          lines.push({ kind: 'add', text });
        }
      } else {
        const text = oldLines[op.oldIndex];
        if (text !== undefined) {
          lines.push({ kind: op.kind, text });
        }
      }
      opCursor += 1;
    }

    const suffixOldStart = oldLines.length - suffixLength;
    const suffixFrom = Math.max(oldStart, suffixOldStart);
    const suffixTo = Math.min(oldEnd, oldLines.length);
    for (let oldIndex = suffixFrom; oldIndex < suffixTo; oldIndex += 1) {
      const text = oldLines[oldIndex];
      if (text !== undefined) {
        lines.push({ kind: 'context', text });
      }
    }

    hunks.push({ header: `@@ -${oldPart} +${newPart} @@`, lines });
  }

  return { hunks, kind: 'hunks' };
};
