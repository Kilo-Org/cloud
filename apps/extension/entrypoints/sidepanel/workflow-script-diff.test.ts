/* eslint-disable sort-keys -- expected diff shapes mirror the plan's `{ kind: 'hunks', hunks }` contract */
import { describe, expect, it, vi } from 'vitest';
import { buildUnifiedScriptDiff, MAX_DIFF_LINES, type ScriptDiff } from './workflow-script-diff';

const splitLines = (script: string): string[] => (script === '' ? [] : script.split('\n'));

const applyDiff = (oldScript: string, diff: ScriptDiff): string[] => {
  if (diff.kind !== 'hunks') {
    throw new Error(`expected hunks, received ${diff.kind}`);
  }
  const oldLines = splitLines(oldScript);
  const result: string[] = [];
  let oldCursor = 0;
  for (const hunk of diff.hunks) {
    const match = /^@@ -(\d+),(\d+) \+\d+,\d+ @@$/.exec(hunk.header);
    if (!match) {
      throw new Error(`unexpected hunk header ${hunk.header}`);
    }
    const oldStart = Number(match[1]);
    const oldCount = Number(match[2]);
    const hunkOldStart = oldCount === 0 ? 0 : oldStart - 1;
    result.push(...oldLines.slice(oldCursor, hunkOldStart));
    let oldIndex = hunkOldStart;
    for (const line of hunk.lines) {
      if (line.kind === 'add') {
        result.push(line.text);
      } else {
        expect(line.text).toBe(oldLines[oldIndex]);
        oldIndex += 1;
        if (line.kind === 'context') {
          result.push(line.text);
        }
      }
    }
    oldCursor = oldIndex;
  }
  result.push(...oldLines.slice(oldCursor));
  return result;
};

describe('workflow script unified diff', () => {
  it('returns unchanged for identical scripts', () => {
    const script = 'const a = 1;\nconst b = 2;';
    expect(buildUnifiedScriptDiff(script, script)).toStrictEqual({ kind: 'unchanged' });
  });

  it('builds one hunk with a git-style header and three context lines for a one-line edit', () => {
    const oldScript = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n');
    const newScript = ['a', 'b', 'c', 'd', 'E', 'f', 'g', 'h', 'i', 'j'].join('\n');

    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -2,7 +2,7 @@',
          lines: [
            { kind: 'context', text: 'b' },
            { kind: 'context', text: 'c' },
            { kind: 'context', text: 'd' },
            { kind: 'del', text: 'e' },
            { kind: 'add', text: 'E' },
            { kind: 'context', text: 'f' },
            { kind: 'context', text: 'g' },
            { kind: 'context', text: 'h' },
          ],
        },
      ],
    });
  });

  it('splits two distant edits into two hunks', () => {
    const oldScript = [
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
      'g',
      'h',
      'i',
      'j',
      'k',
      'l',
      'm',
      'n',
      'o',
      'p',
      'q',
      'r',
      's',
      't',
    ].join('\n');
    const newScript = [
      'a',
      'b',
      'c',
      'd',
      'E',
      'f',
      'g',
      'h',
      'i',
      'j',
      'k',
      'l',
      'm',
      'n',
      'O',
      'p',
      'q',
      'r',
      's',
      't',
    ].join('\n');

    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -2,7 +2,7 @@',
          lines: [
            { kind: 'context', text: 'b' },
            { kind: 'context', text: 'c' },
            { kind: 'context', text: 'd' },
            { kind: 'del', text: 'e' },
            { kind: 'add', text: 'E' },
            { kind: 'context', text: 'f' },
            { kind: 'context', text: 'g' },
            { kind: 'context', text: 'h' },
          ],
        },
        {
          header: '@@ -12,7 +12,7 @@',
          lines: [
            { kind: 'context', text: 'l' },
            { kind: 'context', text: 'm' },
            { kind: 'context', text: 'n' },
            { kind: 'del', text: 'o' },
            { kind: 'add', text: 'O' },
            { kind: 'context', text: 'p' },
            { kind: 'context', text: 'q' },
            { kind: 'context', text: 'r' },
          ],
        },
      ],
    });
  });

  it('merges two edits whose context runs touch into one hunk', () => {
    const oldScript = [
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
      'g',
      'h',
      'i',
      'j',
      'k',
      'l',
      'm',
      'n',
      'o',
      'p',
      'q',
      'r',
      's',
      't',
    ].join('\n');
    const newScript = [
      'a',
      'b',
      'c',
      'd',
      'E',
      'f',
      'g',
      'h',
      'i',
      'j',
      'K',
      'l',
      'm',
      'n',
      'o',
      'p',
      'q',
      'r',
      's',
      't',
    ].join('\n');

    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -2,13 +2,13 @@',
          lines: [
            { kind: 'context', text: 'b' },
            { kind: 'context', text: 'c' },
            { kind: 'context', text: 'd' },
            { kind: 'del', text: 'e' },
            { kind: 'add', text: 'E' },
            { kind: 'context', text: 'f' },
            { kind: 'context', text: 'g' },
            { kind: 'context', text: 'h' },
            { kind: 'context', text: 'i' },
            { kind: 'context', text: 'j' },
            { kind: 'del', text: 'k' },
            { kind: 'add', text: 'K' },
            { kind: 'context', text: 'l' },
            { kind: 'context', text: 'm' },
            { kind: 'context', text: 'n' },
          ],
        },
      ],
    });
  });

  it('builds a pure addition at the end of the script', () => {
    expect(buildUnifiedScriptDiff('a\nb\nc\nd', 'a\nb\nc\nd\ne')).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -2,3 +2,4 @@',
          lines: [
            { kind: 'context', text: 'b' },
            { kind: 'context', text: 'c' },
            { kind: 'context', text: 'd' },
            { kind: 'add', text: 'e' },
          ],
        },
      ],
    });
  });

  it('builds a pure deletion at the start of the script', () => {
    expect(buildUnifiedScriptDiff('x\na\nb\nc\nd', 'a\nb\nc\nd')).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,4 +1,3 @@',
          lines: [
            { kind: 'del', text: 'x' },
            { kind: 'context', text: 'a' },
            { kind: 'context', text: 'b' },
            { kind: 'context', text: 'c' },
          ],
        },
      ],
    });
  });

  it('prints -0,0 for a hunk whose old side is empty', () => {
    expect(buildUnifiedScriptDiff('', 'a\nb')).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -0,0 +1,2 @@',
          lines: [
            { kind: 'add', text: 'a' },
            { kind: 'add', text: 'b' },
          ],
        },
      ],
    });
  });

  it('returns tooLarge when a script exceeds the line ceiling', () => {
    const bigScript = Array.from(
      { length: MAX_DIFF_LINES + 1 },
      (_unused, index) => `line ${index}`
    ).join('\n');

    expect(buildUnifiedScriptDiff(bigScript, 'small')).toStrictEqual({ kind: 'tooLarge' });
    expect(buildUnifiedScriptDiff('small', bigScript)).toStrictEqual({ kind: 'tooLarge' });
  });

  it('still reports identical oversized scripts as unchanged', () => {
    const bigScript = Array.from(
      { length: MAX_DIFF_LINES + 1 },
      (_unused, index) => `line ${index}`
    ).join('\n');

    expect(buildUnifiedScriptDiff(bigScript, bigScript)).toStrictEqual({ kind: 'unchanged' });
  });

  it('reports a trailing-newline-only difference as exactly one changed line', () => {
    expect(buildUnifiedScriptDiff('const a = 1;', 'const a = 1;\n')).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,1 +1,2 @@',
          lines: [
            { kind: 'context', text: 'const a = 1;' },
            { kind: 'add', text: '' },
          ],
        },
      ],
    });

    expect(buildUnifiedScriptDiff('const a = 1;\n', 'const a = 1;')).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,2 +1,1 @@',
          lines: [
            { kind: 'context', text: 'const a = 1;' },
            { kind: 'del', text: '' },
          ],
        },
      ],
    });
  });

  it(
    'handles repeated lines and disjoint scripts with hunks that reconstruct the new script',
    () => {
      const cases: [string, string][] = [
        ['a\nb\na\nb', 'a\na\nb'],
        ['a\nb\nc', 'x\ny\nz'],
        ['x\ny\nz', 'a\nb\nc'],
        ['a\nb\nc\nd', ''],
        ['', 'a\nb\nc\nd'],
      ];
      for (const [oldScript, newScript] of cases) {
        const diff = buildUnifiedScriptDiff(oldScript, newScript);
        expect(diff.kind).toBe('hunks');
        expect(applyDiff(oldScript, diff)).toStrictEqual(splitLines(newScript));
      }
    }
  );

  it('handles large near-ceiling scripts with multiple hunks', () => {
    const oldLines = Array.from(
      { length: MAX_DIFF_LINES - 1 },
      (_unused, index) => `line ${index}`
    );
    const newLines = [...oldLines];
    newLines[100] = 'changed 100';
    newLines.splice(500, 1, 'changed 500a', 'changed 500b');
    newLines[newLines.length - 10] = 'changed tail';

    const oldScript = oldLines.join('\n');
    const newScript = newLines.join('\n');
    const diff = buildUnifiedScriptDiff(oldScript, newScript);
    expect(diff.kind).toBe('hunks');
    if (diff.kind === 'hunks') {
      expect(diff.hunks.length).toBeGreaterThan(1);
    }
    expect(applyDiff(oldScript, diff)).toStrictEqual(splitLines(newScript));
  });

  it('does not allocate a quadratic Int32Array for a localized edit in a large script', () => {
    const oldLines = Array.from(
      { length: MAX_DIFF_LINES },
      (_unused, index) => `line ${index}`
    );
    const newLines = [...oldLines];
    newLines[MAX_DIFF_LINES / 2] = 'changed';

    const OriginalInt32Array = globalThis.Int32Array;
    const requestedLengths: number[] = [];
    const TrackingInt32Array = new Proxy(OriginalInt32Array, {
      construct(target, args: unknown[]) {
        const length = typeof args[0] === 'number' ? args[0] : 0;
        requestedLengths.push(length);
        return Reflect.construct(target, args) as Int32Array;
      },
    });
    vi.stubGlobal('Int32Array', TrackingInt32Array);
    const diff = (() => {
      try {
        return buildUnifiedScriptDiff(oldLines.join('\n'), newLines.join('\n'));
      } finally {
        vi.unstubAllGlobals();
      }
    })();

    expect(diff.kind).toBe('hunks');
    expect(requestedLengths.filter(length => length > 10_000)).toStrictEqual([]);
    expect(applyDiff(oldLines.join('\n'), diff)).toStrictEqual(newLines);
  });
});
