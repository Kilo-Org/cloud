import { describe, expect, it } from 'vitest';
import { highlightScriptLine } from './workflow-script-highlight';

describe('workflow script line highlighting', () => {
  it('marks keywords and numbers', () => {
    expect(highlightScriptLine('const x = 1;')).toStrictEqual([
      { text: 'const', token: 'keyword' },
      { text: ' x = ', token: 'plain' },
      { text: '1', token: 'number' },
      { text: ';', token: 'plain' },
    ]);
  });

  it('marks both string quote forms', () => {
    expect(highlightScriptLine(`page.fill('#a', "b")`)).toStrictEqual([
      { text: 'page.fill(', token: 'plain' },
      { text: "'#a'", token: 'string' },
      { text: ', ', token: 'plain' },
      { text: '"b"', token: 'string' },
      { text: ')', token: 'plain' },
    ]);
  });

  it('marks backtick strings', () => {
    expect(highlightScriptLine('const sel = `#row-1`;')).toStrictEqual([
      { text: 'const', token: 'keyword' },
      { text: ' sel = ', token: 'plain' },
      { text: '`#row-1`', token: 'string' },
      { text: ';', token: 'plain' },
    ]);
  });

  it('honours backslash escapes inside strings', () => {
    expect(highlightScriptLine(`const label = 'it\\'s';`)).toStrictEqual([
      { text: 'const', token: 'keyword' },
      { text: ' label = ', token: 'plain' },
      { text: "'it\\'s'", token: 'string' },
      { text: ';', token: 'plain' },
    ]);
  });

  it('marks line and block comments', () => {
    expect(highlightScriptLine('// note')).toStrictEqual([{ text: '// note', token: 'comment' }]);
    expect(highlightScriptLine('/* note */')).toStrictEqual([
      { text: '/* note */', token: 'comment' },
    ]);
    expect(highlightScriptLine('const a = 1; /* trailing */')).toStrictEqual([
      { text: 'const', token: 'keyword' },
      { text: ' a = ', token: 'plain' },
      { text: '1', token: 'number' },
      { text: '; ', token: 'plain' },
      { text: '/* trailing */', token: 'comment' },
    ]);
  });

  it('merges plain text into one span when no token separates it', () => {
    expect(highlightScriptLine('result')).toStrictEqual([{ text: 'result', token: 'plain' }]);
    expect(highlightScriptLine(`page.textAll('.row')`)).toStrictEqual([
      { text: 'page.textAll(', token: 'plain' },
      { text: "'.row'", token: 'string' },
      { text: ')', token: 'plain' },
    ]);
  });

  it('runs an unterminated quote to the end of the line without throwing', () => {
    expect(highlightScriptLine("const s = 'oops")).toStrictEqual([
      { text: 'const', token: 'keyword' },
      { text: ' s = ', token: 'plain' },
      { text: "'oops", token: 'string' },
    ]);
  });

  it('ends single-line comments at every ECMA-262 line terminator', () => {
    for (const terminator of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
      const source = `// note${terminator}const a = 1;`;
      const spans = highlightScriptLine(source);
      expect(spans).toStrictEqual([
        { text: '// note', token: 'comment' },
        { text: terminator, token: 'plain' },
        { text: 'const', token: 'keyword' },
        { text: ' a = ', token: 'plain' },
        { text: '1', token: 'number' },
        { text: ';', token: 'plain' },
      ]);
      expect(spans.map(span => span.text).join('')).toBe(source);
    }
  });

  it('ends quoted string literals at every line-ending control character', () => {
    for (const terminator of ['\n', '\r', '\r\n']) {
      const source = `const s = 'a${terminator}const b = 2;`;
      const spans = highlightScriptLine(source);
      expect(spans).toStrictEqual([
        { text: 'const', token: 'keyword' },
        { text: ' s = ', token: 'plain' },
        { text: "'a", token: 'string' },
        { text: terminator, token: 'plain' },
        { text: 'const', token: 'keyword' },
        { text: ' b = ', token: 'plain' },
        { text: '2', token: 'number' },
        { text: ';', token: 'plain' },
      ]);
      expect(spans.map(span => span.text).join('')).toBe(source);
    }
  });

  it('keeps U+2028 and U+2029 inside quoted and template string literals', () => {
    for (const terminator of ['\u2028', '\u2029']) {
      for (const source of [
        `const s = 'a${terminator}//'; doSomething();`,
        `const s = "a${terminator}//"; doSomething();`,
        `const s = \`a${terminator}//\`; doSomething();`,
      ]) {
        const spans = highlightScriptLine(source);
        expect(spans).toStrictEqual([
          { text: 'const', token: 'keyword' },
          { text: ' s = ', token: 'plain' },
          { text: source.slice(10, source.indexOf(';')), token: 'string' },
          { text: '; doSomething();', token: 'plain' },
        ]);
      }
    }
  });
});
