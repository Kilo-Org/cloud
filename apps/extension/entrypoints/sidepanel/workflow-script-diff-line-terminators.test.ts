/* eslint-disable max-lines, no-template-curly-in-string, sort-keys -- expected diff shapes mirror the plan's `{ kind: 'hunks', hunks }` contract */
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

  it('keeps U+2028 inside strings after contextual `of` used as an identifier', () => {
    const script = `const of = 1; const x = of / 2; const s = 'a\u2028//'; page.click('#x');`;

    expect(splitScriptLines(script)).toStrictEqual([script]);
  });

  it('only treats `of` as the for-of separator in the separator position', () => {
    const scripts = [
      `for (const x of [of / 2]) { const s = 'a\u2028//'; page.click('#x'); }`,
      `for (let of = 1; of / 2 > 0; of++) { const s = 'a\u2028//'; page.click('#x'); }`,
      `for (const x of of / 2) { const s = 'a\u2028//'; page.click('#x'); }`,
      `for (of of []) /'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
      `for (const of of []) { const s = 'a\u2028//'; page.click('#x'); }`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('restores statement-start state at ASI line breaks', () => {
    const tails = [
      `{} /'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
      `function f() {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
      `class C {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
    ];
    for (const breakLine of ['void 0', 'debugger']) {
      for (const tail of tails) {
        expect(splitScriptLines(`${breakLine}\n${tail}`)).toStrictEqual([breakLine, tail]);
      }
    }
  });

  it('tracks statement-start state inside function, arrow, method, and static block bodies', () => {
    const scripts = [
      `async ({ page }) => { {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); }`,
      `const f = function () { {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); };`,
      `const o = { m() { {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); } };`,
      `class C { m() { {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); } static { {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); } }`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('preserves the control paren across `for await`', () => {
    const script = `for await (const x of []) /'/.test(0); const s = 'a\u2028//'; page.click('#x');`;

    expect(splitScriptLines(script)).toStrictEqual([script]);
  });

  it('scopes case-clause colons to switch blocks and ignores ternary colons', () => {
    const scripts = [
      `const o = { default: {} / 2 }; const s = 'a\u2028//'; page.click('#x');`,
      `const o = { case: {} / 2 }; const s = 'a\u2028//'; page.click('#x');`,
      `switch (1) { case 1 ? 1 : 2: {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); }`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('tracks nested class headers and class-named property keys', () => {
    const scripts = [
      `class C extends (class {}) {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
      "class C extends tag`${({})}` {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');",
      `const o = { class: 1, x: () => { {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); } };`,
      `const o = { class }; const s = 'a\u2028//'; page.click('#x');`,
      `class C { class = 1; } /'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
      `class C { class() { {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); } }`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('tracks bracket depth in class heritage expressions', () => {
    const script = `const m = { '[object Object]': Object }; class C extends m[{}] {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');`;

    expect(splitScriptLines(script)).toStrictEqual([script]);
  });

  it('does not consume the class body slot with a brace in the heritage expression', () => {
    const scripts = [
      `class C extends {} {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
      `class C extends a + {} {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
      `class C extends function() {} {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
      `const C = class extends {} {} / 2; const s = 'a\u2028//'; page.click('#x');`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('treats spread as an expression-start operator rather than property access', () => {
    const scripts = [
      `const a = [...typeof /'/]; const s = 'a\u2028//'; page.click('#x');`,
      `const a = [...of / 2]; const s = 'a\u2028//'; page.click('#x');`,
      `for (const x of [...typeof /'/]) { const s = 'a\u2028//'; page.click('#x'); }`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('treats every ECMA-262 whitespace code point as whitespace between a keyword and regex', () => {
    const spaces = [
      '\u1680',
      '\u2000',
      '\u2001',
      '\u2002',
      '\u2003',
      '\u2004',
      '\u2005',
      '\u2006',
      '\u2007',
      '\u2008',
      '\u2009',
      '\u200A',
      '\u202F',
      '\u205F',
      '\u3000',
    ];
    for (const space of spaces) {
      const script = `const t = typeof${space}/'/; const s = 'a\u2028//'; page.click('#x');`;
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('treats private names as property names rather than keywords', () => {
    const script = `class C { #return = 10; m() { const x = this.#return / 2; const s = 'a\u2028//'; page.click('#x'); } } new C().m();`;

    expect(splitScriptLines(script)).toStrictEqual([script]);
  });

  it('keeps pending function state through a Unicode escape in the function name', () => {
    const scripts = [
      "function \\u0066() {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');",
      "function \\u{66}() {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');",
      "class \\u{43} extends Object {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');",
      "class \\u{43} extends (class {}) {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');",
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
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

  it('keeps concise arrow bodies starting with class or function expressions out of declaration state', () => {
    const scripts = [
      `const f = () => class {} / 2; const s = 'a\u2028//'; page.click('#x');`,
      `const f = () => function () {} / 2; const s = 'a\u2028//'; page.click('#x');`,
      `const f = () => async function () {} / 2; const s = 'a\u2028//'; page.click('#x');`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('keeps a line break between a function expression paren and its body from allowing a trailing regex', () => {
    const script = `const f = function ()\n{ return 1; } / 2; const s = 'a\u2028//'; page.click('#x');`;

    expect(splitScriptLines(script)).toStrictEqual([
      'const f = function ()',
      "{ return 1; } / 2; const s = 'a\u2028//'; page.click('#x');",
    ]);
  });

  it('treats `?` followed by a dot and digit as a ternary with a leading-dot numeric literal', () => {
    const script = `switch (1) { case a?.1:2: {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); }`;

    expect(splitScriptLines(script)).toStrictEqual([script]);
  });
});
