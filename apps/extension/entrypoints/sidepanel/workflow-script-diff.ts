/* eslint-disable max-lines, id-length, max-params -- Myers diagonal coordinates use compact x/y names and the split helpers mirror the algorithm's parameter lists. */
/**
 * Pure unified-diff builder for workflow scripts. The side panel renders a
 * stored workflow update as one diff instead of two full scripts, so a user
 * can see exactly what changed before approving the new version.
 *
 * The rendered diff is line-based, so the syntax highlighter can stay a
 * separate per-line module.
 */
export type ScriptDiffLineKind = 'context' | 'add' | 'del';
export type ScriptLineTerminator = '\r\n' | '\r' | '\n' | '\u2028' | '\u2029';
// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
export type ScriptDiffLine = {
  kind: ScriptDiffLineKind;
  text: string;
  leadingTerminator?: ScriptLineTerminator;
};
// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
export type ScriptDiffHunk = { header: string; lines: ScriptDiffLine[] };
export type ScriptDiff =
  | { kind: 'unchanged' }
  | { kind: 'tooLarge' }
  | { kind: 'hunks'; hunks: ScriptDiffHunk[] };

/**
 * MAX_DIFF_LINES caps each side at 1200 lines. Larger scripts fall back to a
 * plain script block. The Myers search below uses linear-space divide and
 * conquer, so its scratch buffers stay O(n + m) regardless of edit distance.
 */
export const MAX_DIFF_LINES = 1200;
export const DIFF_CONTEXT_LINES = 3;

/**
 * ECMA-262 line terminator sequences: CRLF counts as one break, and a script
 * ending in a terminator keeps the trailing empty line, so a
 * trailing-newline-only change still diffs as one changed line instead of
 * being silently swallowed.
 *
 * Each line also carries a comparison key that includes its preceding line
 * terminator. Outside a template literal's raw text, CR, LF, and CRLF are
 * equivalent line breaks and map to the empty key prefix, so pure line-ending
 * normalization or a line moving to the start of the script does not look
 * like a content edit; U+2028 and U+2029 keep their identity because they are
 * data characters in strings and templates. Inside template literal raw text,
 * the exact terminator is kept in the key so any source change to a raw
 * template segment is surfaced instead of reported as unchanged.
 */
// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
type ScriptLines = { keys: string[]; lines: string[] };

// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
type LexFrame =
  | {
      kind: 'code';
      braceDepth: number;
      regexAllowed: boolean;
      parenStack: boolean[];
      controlPending: boolean;
      afterDot: boolean;
    }
  | { kind: 'template' }
  | { kind: 'string'; quote: '"' | "'" }
  | { kind: 'lineComment' }
  | { kind: 'blockComment' }
  | { kind: 'regex'; inClass: boolean };

// eslint-disable-next-line typescript-eslint/consistent-type-definitions -- AGENTS.md prefers type
type LexerStep = { escaped: boolean; nextIndex: number; text: string };

const REGEX_PRECEDING_KEYWORDS = new Set([
  'await',
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

const CONTROL_FLOW_KEYWORDS = new Set(['for', 'if', 'while', 'with']);

const canonicalTerminator = (terminator: string): string =>
  terminator === '\u2028' || terminator === '\u2029' ? terminator : '';

const lineTerminatorAt = (script: string, index: number): ScriptLineTerminator | undefined => {
  const char = script[index];
  if (char === '\r') {
    return script[index + 1] === '\n' ? '\r\n' : '\r';
  }
  if (char === '\n' || char === '\u2028' || char === '\u2029') {
    return char;
  }
  return undefined;
};

const isIdentifierStart = (code: number | undefined): boolean =>
  code !== undefined &&
  ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 36 || code === 95);

const isIdentifierPart = (code: number | undefined): boolean =>
  isIdentifierStart(code) || (code !== undefined && code >= 48 && code <= 57);

const hasRegexTerminator = (script: string, start: number): boolean => {
  let inClass = false;
  let escaped = false;
  for (let index = start; index < script.length; index += 1) {
    if (lineTerminatorAt(script, index) !== undefined) {
      return false;
    }
    const char = script[index];
    if (escaped) {
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
    } else if (char === '[') {
      inClass = true;
    } else if (char === ']') {
      inClass = false;
    } else if (char === '/' && !inClass) {
      return true;
    }
  }
  return false;
};

/**
 * Advance the lexical scan by one character or token. The frame stack only
 * needs to tell template raw text apart from JavaScript code, so strings,
 * comments, and regexes are tracked to avoid misreading braces or backticks
 * inside template expressions.
 */
const advanceLexer = (script: string, start: number, states: LexFrame[]): LexerStep => {
  const frame = states.at(-1);
  const char = script[start] ?? '';
  if (frame === undefined) {
    return { escaped: false, nextIndex: start + 1, text: char };
  }
  switch (frame.kind) {
    case 'code': {
      if (isIdentifierPart(script.codePointAt(start))) {
        let end = start;
        while (end < script.length && isIdentifierPart(script.codePointAt(end))) {
          end += 1;
        }
        const word = script.slice(start, end);
        const startsIdentifier = isIdentifierStart(script.codePointAt(start));
        const followsDot = frame.afterDot;
        const previousControlPending = frame.controlPending;
        frame.afterDot = false;
        const keywordAllowed = startsIdentifier && !followsDot;
        frame.regexAllowed = keywordAllowed && REGEX_PRECEDING_KEYWORDS.has(word);
        frame.controlPending =
          keywordAllowed &&
          (CONTROL_FLOW_KEYWORDS.has(word) || (word === 'await' && previousControlPending));
        return { escaped: false, nextIndex: end, text: word };
      }
      if (char === '"' || char === "'") {
        frame.afterDot = false;
        frame.regexAllowed = false;
        frame.controlPending = false;
        states.push({ kind: 'string', quote: char });
        return { escaped: false, nextIndex: start + 1, text: char };
      }
      if (char === '`') {
        frame.afterDot = false;
        frame.regexAllowed = false;
        frame.controlPending = false;
        states.push({ kind: 'template' });
        return { escaped: false, nextIndex: start + 1, text: char };
      }
      if (char === '/' && script[start + 1] === '/') {
        states.push({ kind: 'lineComment' });
        return { escaped: false, nextIndex: start + 2, text: '//' };
      }
      if (char === '/' && script[start + 1] === '*') {
        states.push({ kind: 'blockComment' });
        return { escaped: false, nextIndex: start + 2, text: '/*' };
      }
      if (char === '/' && frame.regexAllowed && hasRegexTerminator(script, start + 1)) {
        frame.afterDot = false;
        frame.regexAllowed = false;
        frame.controlPending = false;
        states.push({ inClass: false, kind: 'regex' });
        return { escaped: false, nextIndex: start + 1, text: char };
      }
      if (char === '{') {
        frame.afterDot = false;
        frame.braceDepth += 1;
        frame.regexAllowed = true;
        frame.controlPending = false;
      } else if (char === '}') {
        frame.afterDot = false;
        frame.controlPending = false;
        if (frame.braceDepth > 0) {
          frame.braceDepth -= 1;
          frame.regexAllowed = true;
        } else if (states.length > 1) {
          states.pop();
        } else {
          frame.regexAllowed = true;
        }
      } else if (char === '(') {
        frame.afterDot = false;
        frame.parenStack.push(frame.controlPending);
        frame.controlPending = false;
        frame.regexAllowed = true;
      } else if (char === ')') {
        frame.afterDot = false;
        frame.regexAllowed = frame.parenStack.pop() === true;
        frame.controlPending = false;
      } else if (char === '.' && script[start + 1] === '.' && script[start + 2] === '.') {
        frame.afterDot = false;
        frame.regexAllowed = true;
        frame.controlPending = false;
        return { escaped: false, nextIndex: start + 3, text: '...' };
      } else if (char === '.') {
        frame.afterDot = true;
        frame.regexAllowed = false;
        frame.controlPending = false;
      } else if (char === '#') {
        frame.afterDot = true;
        frame.regexAllowed = false;
        frame.controlPending = false;
      } else if (char === ']') {
        frame.afterDot = false;
        frame.regexAllowed = false;
        frame.controlPending = false;
      } else if (char !== ' ' && char !== '\t' && char !== '\u000B' && char !== '\u000C') {
        frame.afterDot = false;
        frame.regexAllowed = true;
        frame.controlPending = false;
      }
      return { escaped: false, nextIndex: start + 1, text: char };
    }
    case 'template': {
      if (char === '\\') {
        return { escaped: true, nextIndex: start + 1, text: char };
      }
      if (char === '`') {
        states.pop();
        return { escaped: false, nextIndex: start + 1, text: char };
      }
      if (char === '$' && script[start + 1] === '{') {
        states.push({
          afterDot: false,
          braceDepth: 0,
          controlPending: false,
          kind: 'code',
          parenStack: [],
          regexAllowed: true,
        });
        return { escaped: false, nextIndex: start + 2, text: '${' };
      }
      return { escaped: false, nextIndex: start + 1, text: char };
    }
    case 'string': {
      if (char === '\\') {
        return { escaped: true, nextIndex: start + 1, text: char };
      }
      if (char === frame.quote) {
        states.pop();
      }
      return { escaped: false, nextIndex: start + 1, text: char };
    }
    case 'lineComment': {
      return { escaped: false, nextIndex: start + 1, text: char };
    }
    case 'blockComment': {
      if (char === '*' && script[start + 1] === '/') {
        states.pop();
        return { escaped: false, nextIndex: start + 2, text: '*/' };
      }
      return { escaped: false, nextIndex: start + 1, text: char };
    }
    case 'regex': {
      if (char === '\\') {
        return { escaped: true, nextIndex: start + 1, text: char };
      }
      if (char === '[') {
        frame.inClass = true;
      } else if (char === ']') {
        frame.inClass = false;
      } else if (char === '/' && !frame.inClass) {
        states.pop();
      }
      return { escaped: false, nextIndex: start + 1, text: char };
    }
  }
};

/**
 * Split a script and build per-line comparison keys. A small lexical scan
 * tracks whether each terminator lands in template literal raw text, which
 * is the one place a line-ending difference must stay visible in the key.
 */
const splitScriptLines = (script: string): ScriptLines => {
  if (script === '') {
    return { keys: [], lines: [] };
  }
  const lines: string[] = [];
  const keys: string[] = [];
  const states: LexFrame[] = [
    {
      afterDot: false,
      braceDepth: 0,
      controlPending: false,
      kind: 'code',
      parenStack: [],
      regexAllowed: true,
    },
  ];
  let line = '';
  let keyPrefix = '';
  let escaped = false;
  let index = 0;

  while (index < script.length) {
    const top = states.at(-1);
    if (top === undefined) {
      break;
    }
    const terminator = lineTerminatorAt(script, index);
    if (terminator !== undefined) {
      const insideRawTemplate = top.kind === 'template';
      lines.push(line);
      keys.push(keyPrefix + line);
      keyPrefix = insideRawTemplate ? terminator : canonicalTerminator(terminator);
      line = '';
      if (top.kind === 'lineComment' || top.kind === 'regex') {
        states.pop();
      } else if (
        top.kind === 'string' &&
        !escaped &&
        terminator !== '\u2028' &&
        terminator !== '\u2029'
      ) {
        states.pop();
      }
      escaped = false;
      index += terminator.length;
    } else if (escaped) {
      line += script[index] ?? '';
      escaped = false;
      index += 1;
    } else {
      const { escaped: nextEscaped, nextIndex, text } = advanceLexer(script, index, states);
      line += text;
      index = nextIndex;
      escaped = nextEscaped;
    }
  }

  lines.push(line);
  keys.push(keyPrefix + line);
  return { keys, lines };
};

const linesEqual = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((line, index) => line === right[index]);

type EditOp =
  | { kind: 'context'; oldIndex: number; newIndex: number }
  | { kind: 'del'; oldIndex: number }
  | { kind: 'add'; newIndex: number };

/**
 * Myers shortest-edit-script line diff using the linear-space divide-and-
 * conquer refinement. Forward and backward furthest-reaching coordinates
 * share two O(oldLength + newLength) scratch buffers, so a maximal edit
 * distance cannot allocate a quadratic trace. Each recursive slice trims its
 * common prefix and suffix, and contiguous replacements are ordered as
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
  const ops: EditOp[] = [];

  if (oldLength === 0) {
    for (let index = 0; index < newLength; index += 1) {
      ops.push({ kind: 'add', newIndex: newOffset + index });
    }
    return ops;
  }
  if (newLength === 0) {
    for (let index = 0; index < oldLength; index += 1) {
      ops.push({ kind: 'del', oldIndex: oldOffset + index });
    }
    return ops;
  }

  const maxSteps = Math.ceil((oldLength + newLength) / 2);
  const offset = maxSteps + 2;
  const furthestForward = new Int16Array(2 * maxSteps + 5);
  const furthestBackward = new Int16Array(2 * maxSteps + 5);

  /**
   * Find a split point lying on a shortest edit path through the middle of
   * the edit graph. `furthestForward` tracks the furthest x on each diagonal
   * from the start; `furthestBackward` tracks the same on reversed diagonals
   * from the end.
   */
  const findMiddleSplit = (
    oldStart: number,
    oldEnd: number,
    newStart: number,
    newEnd: number
  ): [number, number] => {
    const oldCount = oldEnd - oldStart;
    const newCount = newEnd - newStart;
    const delta = oldCount - newCount;
    const oddDelta = (delta & 1) === 1;
    const maxDistance = Math.ceil((oldCount + newCount) / 2);

    furthestForward[offset + 1] = 0;
    furthestBackward[offset + 1] = 0;

    const findOverlap = (
      distance: number,
      reverseDistance: number
    ): [number, number] | undefined => {
      for (
        let reverseDiagonal = -reverseDistance;
        reverseDiagonal <= reverseDistance;
        reverseDiagonal += 2
      ) {
        const diagonal = delta - reverseDiagonal;
        if (diagonal >= -distance && diagonal <= distance) {
          const x = furthestForward[offset + diagonal] ?? 0;
          const y = x - diagonal;
          const reverseX = oldCount - (furthestBackward[offset + reverseDiagonal] ?? 0);
          if (x <= oldCount && y >= 0 && y <= newCount && x >= reverseX) {
            return [x, y];
          }
        }
      }
      return undefined;
    };

    for (let distance = 0; distance <= maxDistance; distance += 1) {
      for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
        const left = furthestForward[offset + diagonal - 1] ?? 0;
        const right = furthestForward[offset + diagonal + 1] ?? 0;
        let x =
          diagonal === -distance || (diagonal !== distance && left < right) ? right : left + 1;
        let y = x - diagonal;
        while (x < oldCount && y < newCount && oldLines[oldStart + x] === newLines[newStart + y]) {
          x += 1;
          y += 1;
        }
        furthestForward[offset + diagonal] = x;
      }

      if (oddDelta && distance > 0) {
        const split = findOverlap(distance, distance - 1);
        if (split !== undefined) {
          return split;
        }
      }

      for (let reverseDiagonal = -distance; reverseDiagonal <= distance; reverseDiagonal += 2) {
        const left = furthestBackward[offset + reverseDiagonal - 1] ?? 0;
        const right = furthestBackward[offset + reverseDiagonal + 1] ?? 0;
        let x =
          reverseDiagonal === -distance || (reverseDiagonal !== distance && left < right)
            ? right
            : left + 1;
        let y = x - reverseDiagonal;
        while (
          x < oldCount &&
          y < newCount &&
          oldLines[oldEnd - 1 - x] === newLines[newEnd - 1 - y]
        ) {
          x += 1;
          y += 1;
        }
        furthestBackward[offset + reverseDiagonal] = x;
      }

      if (!oddDelta) {
        const split = findOverlap(distance, distance);
        if (split !== undefined) {
          return split;
        }
      }
    }

    throw new Error('Myers middle snake did not find an overlap');
  };

  const diffRange = (oldStart: number, oldEnd: number, newStart: number, newEnd: number): void => {
    const oldCount = oldEnd - oldStart;
    const newCount = newEnd - newStart;
    if (oldCount === 0) {
      for (let index = 0; index < newCount; index += 1) {
        ops.push({ kind: 'add', newIndex: newOffset + newStart + index });
      }
      return;
    }
    if (newCount === 0) {
      for (let index = 0; index < oldCount; index += 1) {
        ops.push({ kind: 'del', oldIndex: oldOffset + oldStart + index });
      }
      return;
    }

    const minimum = Math.min(oldCount, newCount);
    let prefix = 0;
    while (prefix < minimum && oldLines[oldStart + prefix] === newLines[newStart + prefix]) {
      prefix += 1;
    }
    for (let index = 0; index < prefix; index += 1) {
      ops.push({
        kind: 'context',
        newIndex: newOffset + newStart + index,
        oldIndex: oldOffset + oldStart + index,
      });
    }

    let suffix = 0;
    while (
      suffix < minimum - prefix &&
      oldLines[oldEnd - 1 - suffix] === newLines[newEnd - 1 - suffix]
    ) {
      suffix += 1;
    }

    const oldMiddleStart = oldStart + prefix;
    const oldMiddleEnd = oldEnd - suffix;
    const newMiddleStart = newStart + prefix;
    const newMiddleEnd = newEnd - suffix;
    if (oldMiddleStart < oldMiddleEnd && newMiddleStart < newMiddleEnd) {
      const [splitOld, splitNew] = findMiddleSplit(
        oldMiddleStart,
        oldMiddleEnd,
        newMiddleStart,
        newMiddleEnd
      );
      diffRange(
        oldMiddleStart,
        oldMiddleStart + splitOld,
        newMiddleStart,
        newMiddleStart + splitNew
      );
      diffRange(oldMiddleStart + splitOld, oldMiddleEnd, newMiddleStart + splitNew, newMiddleEnd);
    } else if (oldMiddleStart < oldMiddleEnd) {
      for (let index = oldMiddleStart; index < oldMiddleEnd; index += 1) {
        ops.push({ kind: 'del', oldIndex: oldOffset + index });
      }
    } else if (newMiddleStart < newMiddleEnd) {
      for (let index = newMiddleStart; index < newMiddleEnd; index += 1) {
        ops.push({ kind: 'add', newIndex: newOffset + index });
      }
    }

    for (let index = 0; index < suffix; index += 1) {
      ops.push({
        kind: 'context',
        newIndex: newOffset + newMiddleEnd + index,
        oldIndex: oldOffset + oldMiddleEnd + index,
      });
    }
  };

  diffRange(0, oldLength, 0, newLength);

  const ordered: EditOp[] = [];
  let index = 0;
  while (index < ops.length) {
    const op = ops[index];
    if (op === undefined) {
      break;
    }
    if (op.kind === 'context') {
      ordered.push(op);
      index += 1;
    } else {
      const deletions: EditOp[] = [];
      const additions: EditOp[] = [];
      while (index < ops.length) {
        const current = ops[index];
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
      ordered.push(...deletions, ...additions);
    }
  }
  return ordered;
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

const makeDiffLine = (kind: ScriptDiffLineKind, text: string, key: string): ScriptDiffLine => {
  const leadingTerminator = lineTerminatorAt(key, 0);
  if (leadingTerminator === undefined) {
    return { kind, text };
  }
  return { kind, leadingTerminator, text };
};

export const buildUnifiedScriptDiff = (oldScript: string, newScript: string): ScriptDiff => {
  if (oldScript === newScript) {
    return { kind: 'unchanged' };
  }
  const oldSource = splitScriptLines(oldScript);
  const newSource = splitScriptLines(newScript);
  if (linesEqual(oldSource.keys, newSource.keys)) {
    return { kind: 'unchanged' };
  }
  const oldLines = oldSource.lines;
  const newLines = newSource.lines;
  if (oldLines.length > MAX_DIFF_LINES || newLines.length > MAX_DIFF_LINES) {
    return { kind: 'tooLarge' };
  }

  const oldKeys = oldSource.keys;
  const newKeys = newSource.keys;
  const minimumLength = Math.min(oldKeys.length, newKeys.length);
  let prefixLength = 0;
  while (prefixLength < minimumLength && oldKeys[prefixLength] === newKeys[prefixLength]) {
    prefixLength += 1;
  }
  let suffixLength = 0;
  const maximumSuffix = minimumLength - prefixLength;
  while (
    suffixLength < maximumSuffix &&
    oldKeys[oldKeys.length - 1 - suffixLength] === newKeys[newKeys.length - 1 - suffixLength]
  ) {
    suffixLength += 1;
  }

  const oldMiddle = oldKeys.slice(prefixLength, oldKeys.length - suffixLength);
  const newMiddle = newKeys.slice(prefixLength, newKeys.length - suffixLength);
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
      const key = oldKeys[oldIndex];
      if (text !== undefined && key !== undefined) {
        lines.push(makeDiffLine('context', text, key));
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
        const key = newKeys[op.newIndex];
        if (text !== undefined && key !== undefined) {
          lines.push(makeDiffLine('add', text, key));
        }
      } else {
        const text = oldLines[op.oldIndex];
        const key = oldKeys[op.oldIndex];
        if (text !== undefined && key !== undefined) {
          lines.push(makeDiffLine(op.kind, text, key));
        }
      }
      opCursor += 1;
    }

    const suffixOldStart = oldLines.length - suffixLength;
    const suffixFrom = Math.max(oldStart, suffixOldStart);
    const suffixTo = Math.min(oldEnd, oldLines.length);
    for (let oldIndex = suffixFrom; oldIndex < suffixTo; oldIndex += 1) {
      const text = oldLines[oldIndex];
      const key = oldKeys[oldIndex];
      if (text !== undefined && key !== undefined) {
        lines.push(makeDiffLine('context', text, key));
      }
    }

    hunks.push({ header: `@@ -${oldPart} +${newPart} @@`, lines });
  }

  return { hunks, kind: 'hunks' };
};
