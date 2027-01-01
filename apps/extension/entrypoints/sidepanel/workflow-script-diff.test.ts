/* eslint-disable sort-keys, max-lines -- expected diff shapes mirror the plan's `{ kind: 'hunks', hunks }` contract */
import { describe, expect, it, vi } from 'vitest';
import type { ScriptDiff, ScriptDiffHunk } from './workflow-script-diff';
import { buildUnifiedScriptDiff, MAX_DIFF_LINES } from './workflow-script-diff';

const splitLines = (script: string): string[] =>
  script === '' ? [] : script.split(/\r\n|[\r\n\u2028\u2029]/);

const expectHunks = (diff: ScriptDiff): ScriptDiffHunk[] => {
  if (diff.kind !== 'hunks') {
    throw new Error(`expected hunks, received ${diff.kind}`);
  }
  return diff.hunks;
};

const requestedElements = (argument: unknown): number => {
  if (typeof argument === 'number') {
    return argument;
  }
  if (typeof argument === 'object' && argument !== null && 'length' in argument) {
    const { length } = argument;
    if (typeof length === 'number') {
      return length;
    }
  }
  return 0;
};

const trackTypedArray = <ArrayType extends Int16Array | Int32Array>(
  Original: new (length: number) => ArrayType,
  requestedLengths: number[]
) =>
  new Proxy(Original, {
    construct(target, args: unknown[]) {
      const [first] = args;
      const length = requestedElements(first);
      requestedLengths.push(length);
      const TypedArray = target;
      return new TypedArray(length);
    },
  });

const applyDiff = (oldScript: string, diff: ScriptDiff): string[] => {
  if (diff.kind !== 'hunks') {
    throw new Error(`expected hunks, received ${diff.kind}`);
  }
  const oldLines = splitLines(oldScript);
  const result: string[] = [];
  let oldCursor = 0;
  for (const hunk of diff.hunks) {
    const match = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(hunk.header);
    if (!match) {
      throw new Error(`unexpected hunk header ${hunk.header}`);
    }
    const oldStart = Number(match[1]);
    const oldCount = Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = Number(match[4]);
    const hunkOldStart = oldCount === 0 ? 0 : oldStart - 1;
    const hunkNewStart = newCount === 0 ? 0 : newStart - 1;
    if (hunkOldStart < oldCursor) {
      throw new Error(`hunk old side overlaps previous hunk: ${hunk.header}`);
    }
    result.push(...oldLines.slice(oldCursor, hunkOldStart));
    expect(hunkNewStart).toBe(result.length);
    let oldIndex = hunkOldStart;
    let oldEmitted = 0;
    let newEmitted = 0;
    for (const line of hunk.lines) {
      if (line.kind === 'add') {
        result.push(line.text);
        newEmitted += 1;
      } else {
        expect(line.text).toBe(oldLines[oldIndex]);
        oldIndex += 1;
        oldEmitted += 1;
        if (line.kind === 'context') {
          result.push(line.text);
          newEmitted += 1;
        }
      }
    }
    expect(oldEmitted).toBe(oldCount);
    expect(newEmitted).toBe(newCount);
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

  it('deletes a first line without flagging the next line after terminator normalization', () => {
    expect(buildUnifiedScriptDiff('x\r\na\r\nb\r\nc\r\nd', 'a\nb\nc\nd')).toStrictEqual({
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

  it('treats scripts differing only in CR, LF, and CRLF terminators as unchanged', () => {
    expect(buildUnifiedScriptDiff('a\r\nb\r\nc', 'a\nb\nc')).toStrictEqual({ kind: 'unchanged' });
    expect(buildUnifiedScriptDiff('a\rb\rc', 'a\nb\nc')).toStrictEqual({ kind: 'unchanged' });
  });

  it('surfaces CR, LF, and CRLF differences inside template raw values', () => {
    const expectedFor = (oldTerminator: string) => ({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,2 +1,2 @@',
          lines: [
            { kind: 'context', text: 'const v = String.raw`a' },
            { kind: 'del', leadingTerminator: oldTerminator, text: 'b`;' },
            { kind: 'add', leadingTerminator: '\n', text: 'b`;' },
          ],
        },
      ],
    });
    expect(
      buildUnifiedScriptDiff('const v = String.raw`a\r\nb`;', 'const v = String.raw`a\nb`;')
    ).toStrictEqual(expectedFor('\r\n'));
    expect(
      buildUnifiedScriptDiff('const v = String.raw`a\rb`;', 'const v = String.raw`a\nb`;')
    ).toStrictEqual(expectedFor('\r'));
  });

  it('still treats line-ending differences inside template expressions as unchanged', () => {
    const expressionScript = (terminator: string): string =>
      `const v = \`a\${1${terminator} + 2}b\`;`;
    const nestedScript = (terminator: string): string =>
      `const v = \`a\${/* } \` */ /}/.test(x)${terminator} ? 1 : 2}b\`;`;
    expect(buildUnifiedScriptDiff(expressionScript('\r\n'), expressionScript('\n'))).toStrictEqual({
      kind: 'unchanged',
    });
    expect(buildUnifiedScriptDiff(nestedScript('\r\n'), nestedScript('\n'))).toStrictEqual({
      kind: 'unchanged',
    });
    expect(
      buildUnifiedScriptDiff("const s = '`';\r\nconst v = 1;", "const s = '`';\nconst v = 1;")
    ).toStrictEqual({ kind: 'unchanged' });
  });

  it('tracks raw template terminators after a regex statement body', () => {
    const oldScript = 'if (ok) /`/.test(s);\nconst v = String.raw`a\r\nb`;';
    const newScript = 'if (ok) /`/.test(s);\nconst v = String.raw`a\nb`;';
    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,3 +1,3 @@',
          lines: [
            { kind: 'context', text: 'if (ok) /`/.test(s);' },
            { kind: 'context', text: 'const v = String.raw`a' },
            { kind: 'del', leadingTerminator: '\r\n', text: 'b`;' },
            { kind: 'add', leadingTerminator: '\n', text: 'b`;' },
          ],
        },
      ],
    });
  });

  it('tracks raw template terminators after a for await header', () => {
    const oldScript = 'for await (const x of y) /`/.test(x);\nconst v = String.raw`a\r\nb`;';
    const newScript = 'for await (const x of y) /`/.test(x);\nconst v = String.raw`a\nb`;';
    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,3 +1,3 @@',
          lines: [
            { kind: 'context', text: 'for await (const x of y) /`/.test(x);' },
            { kind: 'context', text: 'const v = String.raw`a' },
            { kind: 'del', leadingTerminator: '\r\n', text: 'b`;' },
            { kind: 'add', leadingTerminator: '\n', text: 'b`;' },
          ],
        },
      ],
    });
  });

  it('does not treat control-flow keywords used as property names as control heads', () => {
    const oldScript = 'obj.if(x) / `a/b` / 2;\nconst v = String.raw`a\r\nb`;';
    const newScript = 'obj.if(x) / `a/b` / 2;\nconst v = String.raw`a\nb`;';
    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,3 +1,3 @@',
          lines: [
            { kind: 'context', text: 'obj.if(x) / `a/b` / 2;' },
            { kind: 'context', text: 'const v = String.raw`a' },
            { kind: 'del', leadingTerminator: '\r\n', text: 'b`;' },
            { kind: 'add', leadingTerminator: '\n', text: 'b`;' },
          ],
        },
      ],
    });
  });

  it('does not treat control-flow private names as control heads', () => {
    const oldScript =
      'class C { #if() {} m() { this.#if() / `a/b` / 2; } }\nconst v = String.raw`a\r\nb`;';
    const newScript =
      'class C { #if() {} m() { this.#if() / `a/b` / 2; } }\nconst v = String.raw`a\nb`;';
    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,3 +1,3 @@',
          lines: [
            { kind: 'context', text: 'class C { #if() {} m() { this.#if() / `a/b` / 2; } }' },
            { kind: 'context', text: 'const v = String.raw`a' },
            { kind: 'del', leadingTerminator: '\r\n', text: 'b`;' },
            { kind: 'add', leadingTerminator: '\n', text: 'b`;' },
          ],
        },
      ],
    });
  });

  it('keeps member-access keyword suppression after a trailing-decimal numeric literal', () => {
    const oldScript = '1..if() / `a/b` / 2;\nconst v = String.raw`a\r\nb`;';
    const newScript = '1..if() / `a/b` / 2;\nconst v = String.raw`a\nb`;';
    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,3 +1,3 @@',
          lines: [
            { kind: 'context', text: '1..if() / `a/b` / 2;' },
            { kind: 'context', text: 'const v = String.raw`a' },
            { kind: 'del', leadingTerminator: '\r\n', text: 'b`;' },
            { kind: 'add', leadingTerminator: '\n', text: 'b`;' },
          ],
        },
      ],
    });
  });

  it('keeps regex context after a spread operator', () => {
    const oldScript = 'fn(...await /`/.test(x) ? [1] : []);\nconst v = String.raw`a\r\nb`;';
    const newScript = 'fn(...await /`/.test(x) ? [1] : []);\nconst v = String.raw`a\nb`;';
    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,3 +1,3 @@',
          lines: [
            { kind: 'context', text: 'fn(...await /`/.test(x) ? [1] : []);' },
            { kind: 'context', text: 'const v = String.raw`a' },
            { kind: 'del', leadingTerminator: '\r\n', text: 'b`;' },
            { kind: 'add', leadingTerminator: '\n', text: 'b`;' },
          ],
        },
      ],
    });
  });

  it('keeps U+2028 and U+2029 inside string literals as data characters', () => {
    for (const separator of ['\u2028', '\u2029']) {
      const oldScript = `const s = "a${separator}b"; const v = String.raw\`x\r\ny\`;`;
      const newScript = `const s = "a${separator}b"; const v = String.raw\`x\ny\`;`;
      expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
        kind: 'hunks',
        hunks: [
          {
            header: '@@ -1,3 +1,3 @@',
            lines: [
              { kind: 'context', text: 'const s = "a' },
              {
                kind: 'context',
                leadingTerminator: separator,
                text: 'b"; const v = String.raw`x',
              },
              { kind: 'del', leadingTerminator: '\r\n', text: 'y`;' },
              { kind: 'add', leadingTerminator: '\n', text: 'y`;' },
            ],
          },
        ],
      });
    }
  });

  it('surfaces terminator changes after an escaped backtick inside a raw template value', () => {
    expect(buildUnifiedScriptDiff('const v = `a\\`\r\nb`;', 'const v = `a\\`\nb`;')).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,2 +1,2 @@',
          lines: [
            { kind: 'context', text: 'const v = `a\\`' },
            { kind: 'del', leadingTerminator: '\r\n', text: 'b`;' },
            { kind: 'add', leadingTerminator: '\n', text: 'b`;' },
          ],
        },
      ],
    });
  });

  it('surfaces changes when U+2028 or U+2029 terminators differ', () => {
    const expectedFor = (separator: string) => ({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,2 +1,2 @@',
          lines: [
            { kind: 'context', text: 'a' },
            { kind: 'del', text: 'b' },
            { kind: 'add', leadingTerminator: separator, text: 'b' },
          ],
        },
      ],
    });
    expect(buildUnifiedScriptDiff('a\r\nb', 'a\u2028b')).toStrictEqual(expectedFor('\u2028'));
    expect(buildUnifiedScriptDiff('a\rb', 'a\u2029b')).toStrictEqual(expectedFor('\u2029'));
  });

  it('splits lines on CR, U+2028, and U+2029 without phantom empty lines', () => {
    const terminatorCases = [
      {
        terminator: '\r',
        expectedLines: [
          { kind: 'del', text: 'alert(1)' },
          { kind: 'add', text: 'alert(2)' },
        ],
      },
      {
        terminator: '\u2028',
        expectedLines: [
          { kind: 'del', leadingTerminator: '\u2028', text: 'alert(1)' },
          { kind: 'add', leadingTerminator: '\u2028', text: 'alert(2)' },
        ],
      },
      {
        terminator: '\u2029',
        expectedLines: [
          { kind: 'del', leadingTerminator: '\u2029', text: 'alert(1)' },
          { kind: 'add', leadingTerminator: '\u2029', text: 'alert(2)' },
        ],
      },
    ];
    for (const { terminator, expectedLines } of terminatorCases) {
      expect(
        buildUnifiedScriptDiff(`// note${terminator}alert(1)`, `// note${terminator}alert(2)`)
      ).toStrictEqual({
        kind: 'hunks',
        hunks: [
          {
            header: '@@ -1,2 +1,2 @@',
            lines: [{ kind: 'context', text: '// note' }, ...expectedLines],
          },
        ],
      });
    }
    expect(buildUnifiedScriptDiff('a\r\nb\r\nc', 'a\r\nB\r\nc')).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,3 +1,3 @@',
          lines: [
            { kind: 'context', text: 'a' },
            { kind: 'del', text: 'b' },
            { kind: 'add', text: 'B' },
            { kind: 'context', text: 'c' },
          ],
        },
      ],
    });
  });

  it('enforces the line ceiling across every ECMA-262 line terminator', () => {
    for (const terminator of ['\r', '\r\n', '\u2028', '\u2029']) {
      const bigScript = Array.from(
        { length: MAX_DIFF_LINES + 1 },
        (_unused, index) => `line ${index}`
      ).join(terminator);

      expect(buildUnifiedScriptDiff(bigScript, 'small')).toStrictEqual({ kind: 'tooLarge' });
    }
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

  it('handles repeated lines and disjoint scripts with hunks that reconstruct the new script', () => {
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
  });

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
    const hunks = expectHunks(diff);
    expect(hunks.length).toBeGreaterThan(1);
    expect(applyDiff(oldScript, diff)).toStrictEqual(splitLines(newScript));
  });

  it('keeps typed-array allocation linear for localized and disjoint large scripts', () => {
    const oldLines = Array.from({ length: MAX_DIFF_LINES }, (_unused, index) => `line ${index}`);
    const localized = [...oldLines];
    localized[MAX_DIFF_LINES / 2] = 'changed';
    const disjoint = Array.from({ length: MAX_DIFF_LINES }, (_unused, index) => `other ${index}`);

    const OriginalInt16Array = globalThis.Int16Array;
    const OriginalInt32Array = globalThis.Int32Array;
    const requestedLengths: number[] = [];
    vi.stubGlobal('Int16Array', trackTypedArray(OriginalInt16Array, requestedLengths));
    vi.stubGlobal('Int32Array', trackTypedArray(OriginalInt32Array, requestedLengths));
    // eslint-disable-next-line typescript/unbound-method -- delegate to the original prototype method inside the spy
    const originalSlice16 = OriginalInt16Array.prototype.slice;
    // eslint-disable-next-line typescript/unbound-method -- delegate to the original prototype method inside the spy
    const originalSlice32 = OriginalInt32Array.prototype.slice;
    vi.spyOn(Int16Array.prototype, 'slice').mockImplementation(function trackedSlice16(
      this: Int16Array,
      start?: number,
      end?: number
    ) {
      const result = originalSlice16.call(this, start, end);
      requestedLengths.push(result.length);
      return result;
    });
    vi.spyOn(Int32Array.prototype, 'slice').mockImplementation(function trackedSlice32(
      this: Int32Array,
      start?: number,
      end?: number
    ) {
      const result = originalSlice32.call(this, start, end);
      requestedLengths.push(result.length);
      return result;
    });
    const run = (newLines: string[]): number => {
      requestedLengths.length = 0;
      const oldScript = oldLines.join('\n');
      const newScript = newLines.join('\n');
      const diff = buildUnifiedScriptDiff(oldScript, newScript);
      expect(diff.kind).toBe('hunks');
      expect(applyDiff(oldScript, diff)).toStrictEqual(newLines);
      return requestedLengths.reduce((total, length) => total + length, 0);
    };
    const totals = (() => {
      try {
        return [run(localized), run(disjoint)];
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    })();

    for (const total of totals) {
      expect(total).toBeLessThanOrEqual(4 * MAX_DIFF_LINES + 10);
    }
  });
});
