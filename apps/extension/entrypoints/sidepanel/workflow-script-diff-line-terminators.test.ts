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

  it('treats await and yield as identifiers outside async and generator contexts', () => {
    const scripts = [
      `({ page }) => { const await = 1; const x = await / 2; const s = 'a\u2028//'; page.click('#x'); }`,
      `function f() { const yield = 1; const x = yield / 2; const s = 'a\u2028//'; page.click('#x'); }`,
      `async function f() { const g = () => { const await = 1; const x = await / 2; const s = 'a\u2028//'; page.click('#x'); }; }`,
      `class C { m() { const await = 1; const x = await / 2; const s = 'a\u2028//'; page.click('#x'); } }`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('treats await and yield as expression keywords inside async and generator contexts', () => {
    const scripts = [
      `async function f() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); }`,
      `const f = async () => { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); };`,
      `const f = async () => await /'/; const s = 'a\u2028//'; page.click('#x');`,
      `function* g() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); }`,
      `class C { async m() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { *m() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('decodes Unicode escapes before matching contextual keywords', () => {
    const scripts = [
      `for (const x \\u006ff /'/.source ? [1] : [2]) { const s = 'a\u2028//'; page.click('#x'); }`,
      `\\u0061sync function f() {} /'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('discards a pending class header created by a class field named `class`', () => {
    const script = `class C { m() {} class\nx = 1; }\n{ if (0) {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); }`;

    expect(splitScriptLines(script)).toStrictEqual([
      'class C { m() {} class',
      'x = 1; }',
      "{ if (0) {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); }",
    ]);
  });

  it('tracks pending case clauses through nested constructs in the case expression', () => {
    const scripts = [
      `switch (1) { case (() => { let x = 1; return x; })(): {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); }`,
      `switch (1) { case (() => { switch (0) { default: } })(), 1: {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); }`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('treats `static` as a class static-block keyword only inside a class body before `{`', () => {
    const script = `for (static of /'/.source ? [1] : [2]) { const s = 'a\u2028//'; page.click('#x'); }`;

    expect(splitScriptLines(script)).toStrictEqual([script]);
  });

  it('ends concise async arrow contexts at ASI line breaks and ternary colons', () => {
    expect(
      splitScriptLines(
        `() => { const await = 1\nconst f = async () => 1\nconst x = await / 2; const s = 'a\u2028//'; page.click('#x'); }`
      )
    ).toStrictEqual([
      '() => { const await = 1',
      'const f = async () => 1',
      `const x = await / 2; const s = 'a\u2028//'; page.click('#x'); }`,
    ]);

    const ternaryScript = `() => { const await = 2; const x = 0 ? async () => 1 : await / 2; const s = 'a\u2028//'; page.click('#x'); }`;
    expect(splitScriptLines(ternaryScript)).toStrictEqual([ternaryScript]);

    const continuedArrowScript = `const f = async () => 1\n+ await /'/; const s = 'a\u2028//'; page.click('#x');`;
    expect(splitScriptLines(continuedArrowScript)).toStrictEqual([
      'const f = async () => 1',
      `+ await /'/; const s = 'a\u2028//'; page.click('#x');`,
    ]);

    const ternaryInsideArrowScript = `const f = async () => a ? b : await /'/; const s = 'a\u2028//'; page.click('#x');`;
    expect(splitScriptLines(ternaryInsideArrowScript)).toStrictEqual([ternaryInsideArrowScript]);
  });

  it('cancels async prefixes and modifiers at line terminators', () => {
    expect(
      splitScriptLines(
        `const async = 1, await = 2;\nasync\nfunction f() { const x = await / 2; const s = 'a\u2028//'; page.click('#x'); }`
      )
    ).toStrictEqual([
      'const async = 1, await = 2;',
      'async',
      `function f() { const x = await / 2; const s = 'a\u2028//'; page.click('#x'); }`,
    ]);

    expect(
      splitScriptLines(
        `const async = 1, await = 2;\nasync\n() => { const x = await / 2; const s = 'a\u2028//'; page.click('#x'); }`
      )
    ).toStrictEqual([
      'const async = 1, await = 2;',
      'async',
      `() => { const x = await / 2; const s = 'a\u2028//'; page.click('#x'); }`,
    ]);

    expect(
      splitScriptLines(
        `class C { async\nm() { const await = 1; const x = await / 2; const s = 'a\u2028//'; page.click('#x'); } }`
      )
    ).toStrictEqual([
      'class C { async',
      `m() { const await = 1; const x = await / 2; const s = 'a\u2028//'; page.click('#x'); } }`,
    ]);
  });

  it('keeps async and generator method modifiers for non-identifier method names', () => {
    const scripts = [
      `class C { async ['m']() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { *[Symbol.iterator]() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { *[foo()]() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { async 'm'() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { *1() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { async #m() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `const o = { async 'm'() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } };`,
      `const o = { *[Symbol.iterator]() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } };`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('keeps method modifiers across line breaks after the method name', () => {
    const scripts = [
      `class C { async m\n() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { *\nm() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { *[Symbol.iterator]\n() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
    ];

    for (const script of scripts) {
      const expected = script.split('\n');
      expect(splitScriptLines(script)).toStrictEqual(expected);
    }
  });

  it('treats a trailing decimal point as part of a numeric literal', () => {
    const script = `const x = 1.\n{} /'/.test(0); const s = 'a\u2028//'; page.click('#x');`;

    expect(splitScriptLines(script)).toStrictEqual([
      'const x = 1.',
      "{} /'/.test(0); const s = 'a\u2028//'; page.click('#x');",
    ]);

    const heritageScript = `try { class C extends 1. {} /'/.test(0); const s = 'a\u2028//'; } catch {} finally { page.click('#x'); }`;

    expect(splitScriptLines(heritageScript)).toStrictEqual([heritageScript]);
  });

  it('ends concise async arrow contexts before unary statement prefixes but not before inequality operators', () => {
    for (const prefix of ['!', '~']) {
      const script = `() => { const await = 2\nconst f = async () => 1\n${prefix}await / 2; const s = 'a\u2028//'; page.click('#x'); }`;

      expect(splitScriptLines(script)).toStrictEqual([
        '() => { const await = 2',
        'const f = async () => 1',
        `${prefix}await / 2; const s = 'a\u2028//'; page.click('#x'); }`,
      ]);
    }

    const continuedScript = `const f = async () => 1\n!= await /'/; const s = 'a\u2028//'; page.click('#x');`;

    expect(splitScriptLines(continuedScript)).toStrictEqual([
      'const f = async () => 1',
      `!= await /'/; const s = 'a\u2028//'; page.click('#x');`,
    ]);
  });

  it('treats async and function as names when they follow async or generator method modifiers', () => {
    const scripts = [
      `const f = async async => await /'/; const s = 'a\u2028//'; page.click('#x');`,
      `class C { async async() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { *async() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { *function() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { async *function() { const r = yield /'/; const a = await /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `const o = { async async() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } };`,
      `const o = { *async() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } };`,
      `const o = { *function() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } };`,
      `const o = { async *function() { const r = yield /'/; const a = await /'/; const s = 'a\u2028//'; page.click('#x'); } };`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('treats top-level await as an async workflow body context', () => {
    const script = `const r = await /'/; const s = 'a\u2028//'; page.click('#x');`;

    expect(splitScriptLines(script)).toStrictEqual([script]);
  });

  it('treats keyword-named methods as functions with their own async and generator contexts', () => {
    const scripts = [
      `class C { async if() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { *for() { const r = yield /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { async *switch() { const r = yield /'/; const a = await /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      `async function outer() { class C { if(x = await / 2) { return x; } } const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `const o = { async while(x = 1) { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } };`,
      `async function outer() { const o = { catch(x = await / 2) { return x; } }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('uses function and method parameter contexts while scanning parameter lists', () => {
    const scripts = [
      `async function outer() { function f(x = await / 2) {} const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `async function outer() { class C { m(x = await / 2) {} } const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `async function outer() { const o = { m(x = await / 2) {} }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `function* outer() { function f(x = yield / 2) {} const s = 'a\u2028//'; page.click('#x'); }`,
      `function* outer() { const o = { m(x = yield / 2) {} }; const s = 'a\u2028//'; page.click('#x'); }`,
      `async function outer() { const o = { a: foo(await /'/) }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `async function outer() { const o = { ...foo(await /'/) }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
  });

  it('resets await context inside class field initializers', () => {
    const scripts = [
      `class C { x = await / 2; } const s = 'a\u2028//'; page.click('#x');`,
      `async function outer() { class C { x = await / 2; } const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `async function outer() { class C { x = { y: await / 2 }; } const s = 'a\u2028//'; page.click('#x'); } outer();`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }

    const continued = `async function outer() { class C { x = foo\nif(y = await / 2) { return y; } } const s = 'a\u2028//'; page.click('#x'); } outer();`;
    expect(splitScriptLines(continued)).toStrictEqual([
      'async function outer() { class C { x = foo',
      `if(y = await / 2) { return y; } } const s = 'a\u2028//'; page.click('#x'); } outer();`,
    ]);
  });

  it('keeps a concise async arrow context across a line break before a ternary colon', () => {
    const script = `function outer() { const f = async () => a ? b\n: await /'/; const s = 'a\u2028//'; page.click('#x'); } outer();`;

    expect(splitScriptLines(script)).toStrictEqual([
      'function outer() { const f = async () => a ? b',
      ": await /'/; const s = 'a\u2028//'; page.click('#x'); } outer();",
    ]);
  });

  it('does not leak class or object member state into template substitutions', () => {
    const scripts = [
      `async function outer() { const o = { a: \`\${0, String(await /'/)}\` }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `const o = { async m() { const a = \`\${0, String(await /'/)}\`; const s = 'a\u2028//'; page.click('#x'); } };`,
      `class C { async m() { const a = \`\${0, String(await /'/)}\`; const s = 'a\u2028//'; page.click('#x'); } }`,
    ];
    const splitScripts = [
      `async function outer() { const o = { a: \`x\n\${String(await /'/)}\` }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `async function outer() { const o = { a: \`\${0}\n\${String(await /'/)}\` }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `async function outer() { const o = { a: \`\${0\n}\${String(await /'/)}\` }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `async function outer() { const o = { a: \`\${0}\n\` + String(await /'/) }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual([script]);
    }
    for (const script of splitScripts) {
      expect(splitScriptLines(script)).toStrictEqual(script.split('\n'));
    }
  });

  it('restores regex state after ASI line breaks following uninitialized declarations and arrow block bodies', () => {
    for (const head of ['let x', 'var x, y', 'let [a]', 'const f = () => {}']) {
      const tail = `/'/.test(0); const s = 'a\u2028//'; page.click('#x');`;

      expect(splitScriptLines(`${head}\n${tail}`)).toStrictEqual([head, tail]);
    }
  });

  it('does not track binding declarations in property access or non-declaration `let` uses', () => {
    const scripts = [
      `obj.var\nx\n/ 1; const s = 'a\u2028//'; page.click('#x');`,
      `let.a\nx\n/ 1; const s = 'a\u2028//'; page.click('#x');`,
      `let.a\n/ 1; const s = 'a\u2028//'; page.click('#x');`,
      `let = 1\nx\n/ 1; const s = 'a\u2028//'; page.click('#x');`,
      `for (a = let[0]\n/ 2; ;) { /* ' */ const s = 'a\u2028//'; page.click('#x'); }`,
      `for (; let[0]\n/ 2;) { /* ' */ const s = 'a\u2028//'; page.click('#x'); }`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual(script.split('\n'));
    }

    const exportScript = `export let x\n/'/.test(0); const s = 'a\u2028//'; page.click('#x');`;
    expect(splitScriptLines(exportScript)).toStrictEqual(exportScript.split('\n'));
  });

  it('keeps tracking binding lists when a binding is named `of` or `in`', () => {
    const scripts = [
      `let of, x\n/'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
      `let of = 1, x\n/'/.test(0); const s = 'a\u2028//'; page.click('#x');`,
    ];

    for (const script of scripts) {
      expect(splitScriptLines(script)).toStrictEqual(script.split('\n'));
    }
  });

  it('does not treat reserved words as binding identifiers after a declaration keyword', () => {
    for (const word of ['this', 'true', 'false', 'null']) {
      const script = `let\n${word}\n/ 2; const s = 'a\u2028//'; page.click('#x');`;

      expect(splitScriptLines(script)).toStrictEqual(script.split('\n'));
    }
  });

  it('does not apply template-text newlines to JavaScript line-break state', () => {
    const splitScripts = [
      `async function outer() { const o = { a: \`\${0}\n\${1}\` + String(await /'/) }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
      `async function outer() { const o = { a: \`\${0}\n\` + String(await /'/) }; const s = 'a\u2028//'; page.click('#x'); } outer();`,
    ];

    for (const script of splitScripts) {
      expect(splitScriptLines(script)).toStrictEqual(script.split('\n'));
    }
  });

  it('does not enter function expression state for a class field named function', () => {
    const script = `class C { function\nasync m() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } }\nawait new C().m();`;

    expect(splitScriptLines(script)).toStrictEqual([
      'class C { function',
      `async m() { const r = await /'/; const s = 'a\u2028//'; page.click('#x'); } }`,
      'await new C().m();',
    ]);
  });

  it('tracks class bodies after fields named class and static blocks with comments', () => {
    const scripts = [
      `class C { m() {} class\nx() { class D {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); } }`,
      `class C { static /* note */ { {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); } }`,
    ] as const;

    expect(splitScriptLines(scripts[0])).toStrictEqual([
      'class C { m() {} class',
      `x() { class D {} /'/.test(0); const s = 'a\u2028//'; page.click('#x'); } }`,
    ]);
    expect(splitScriptLines(scripts[1])).toStrictEqual([scripts[1]]);
  });
});
