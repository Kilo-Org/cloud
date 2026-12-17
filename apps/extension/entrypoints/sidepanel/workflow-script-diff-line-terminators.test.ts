/* eslint-disable no-template-curly-in-string, sort-keys -- expected diff shapes mirror the plan's `{ kind: 'hunks', hunks }` contract */
import { describe, expect, it } from 'vitest';
import { buildUnifiedScriptDiff, MAX_DIFF_LINES } from './workflow-script-diff';
import { splitScriptLines } from './workflow-script-lines';

describe('workflow script unified diff line terminators', () => {
  it('splits code after every ECMA-262 line terminator into its own diff line', () => {
    for (const terminator of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
      const oldScript = `// note${terminator}const value = 1;`;
      const newScript = `// note${terminator}const value = 2;`;

      expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
        kind: 'hunks',
        hunks: [
          {
            header: '@@ -1,2 +1,2 @@',
            lines: [
              { kind: 'context', text: '// note' },
              { kind: 'del', text: 'const value = 1;' },
              { kind: 'add', text: 'const value = 2;' },
            ],
          },
        ],
      });
    }
  });

  it('keeps U+2028 and U+2029 inside string literals instead of splitting them into a comment row', () => {
    const oldScript = `const s = 'a\u2028//'; doSomething();`;
    const newScript = `const s = 'a\u2028//'; doSomethingElse();`;

    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,1 +1,1 @@',
          lines: [
            { kind: 'del', text: oldScript },
            { kind: 'add', text: newScript },
          ],
        },
      ],
    });
  });

  it('does not treat scripts that differ inside string literals as unchanged', () => {
    const oldScript = `const s = 'a\u2028b';`;
    const newScript = `const s = 'a\u2029b';`;
    const lfScript = `const s = 'a\nb';`;

    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,1 +1,1 @@',
          lines: [
            { kind: 'del', text: oldScript },
            { kind: 'add', text: newScript },
          ],
        },
      ],
    });
    expect(buildUnifiedScriptDiff(oldScript, lfScript).kind).not.toBe('unchanged');
  });

  it('surfaces line-ending-only differences instead of labeling them unchanged', () => {
    const lfScript = 'const a = 1;\nconst b = 2;';
    for (const terminator of ['\r', '\r\n', '\u2028', '\u2029']) {
      const script = `const a = 1;${terminator}const b = 2;`;
      expect(buildUnifiedScriptDiff(script, lfScript)).toStrictEqual({ kind: 'lineEndings' });
    }
  });

  it('counts lines split by non-LF terminators toward the diff line ceiling', () => {
    for (const terminator of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
      const bigScript = Array.from(
        { length: MAX_DIFF_LINES + 1 },
        (_unused, index) => `line ${index}`
      ).join(terminator);

      expect(buildUnifiedScriptDiff('small', bigScript)).toStrictEqual({ kind: 'tooLarge' });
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

  it('keeps U+2028 inside a template literal that spans lines', () => {
    const oldScript = 'const s = `a\nb\u2028//`; doSomething();';
    const newScript = 'const s = `a\nb\u2028//`; doSomethingElse();';

    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,2 +1,2 @@',
          lines: [
            { kind: 'context', text: 'const s = `a' },
            { kind: 'del', text: 'b\u2028//`; doSomething();' },
            { kind: 'add', text: 'b\u2028//`; doSomethingElse();' },
          ],
        },
      ],
    });
  });

  it('keeps U+2028 inside a quoted string that follows a regex literal', () => {
    const script = `const r = /'/; const s = 'a\u2028//'; evil();`;

    expect(splitScriptLines(script)).toStrictEqual([script]);
  });

  it('keeps U+2028 inside a nested template substitution', () => {
    const script = 'const s = `outer ${`inner\u2028//`} tail`; evil();';

    expect(splitScriptLines(script)).toStrictEqual([script]);
  });

  it('keeps U+2028 inside strings after keyword-named properties and statement forms that allow a regex', () => {
    const scripts = [
      `const x = obj.in / 2; const s = 'a\u2028//'; evil();`,
      `const x = obj?.return / 2; const s = 'a\u2028//'; evil();`,
      `class C {} /'/.test(x); const s = 'a\u2028//'; evil();`,
      `async function f() {} /'/.test(x); const s = 'a\u2028//'; evil();`,
      `try {} catch {} /'/.test(x); const s = 'a\u2028//'; evil();`,
      `label: {} /'/.test(x); const s = 'a\u2028//'; evil();`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('keeps U+2028 inside strings on a regex statement after ASI line breaks', () => {
    for (const keyword of ['debugger', 'break', 'continue']) {
      const script = `${keyword}\n/'/.test(x); const s = 'a\u2028//'; evil();`;

      expect(splitScriptLines(script)).toStrictEqual([
        keyword,
        "/'/.test(x); const s = 'a\u2028//'; evil();",
      ]);
    }
  });

  it('splits on U+2028 inside a multi-line block comment', () => {
    const oldScript = "/* note\nit's\u2028still note */ const a = 1;";
    const newScript = "/* note\nit's\u2028still note */ const a = 2;";

    expect(buildUnifiedScriptDiff(oldScript, newScript)).toStrictEqual({
      kind: 'hunks',
      hunks: [
        {
          header: '@@ -1,3 +1,3 @@',
          lines: [
            { kind: 'context', text: '/* note' },
            { kind: 'context', text: "it's" },
            { kind: 'del', text: 'still note */ const a = 1;' },
            { kind: 'add', text: 'still note */ const a = 2;' },
          ],
        },
      ],
    });
  });
});
