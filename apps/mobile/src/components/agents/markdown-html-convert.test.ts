/* eslint-disable max-lines -- table conversion tests cover valid, ragged, streaming, and sparse HTML inputs in one suite */
import { describe, expect, it } from 'vitest';

import { convertHtmlToMarkdown } from './markdown-html-convert';

describe('convertHtmlToMarkdown inline tags', () => {
  it.each([
    ['<b>bold</b>', '**bold**'],
    ['<strong>bold</strong>', '**bold**'],
    ['<i>italic</i>', '*italic*'],
    ['<em>italic</em>', '*italic*'],
    ['<s>gone</s>', '~~gone~~'],
    ['<del>gone</del>', '~~gone~~'],
    ['<strike>gone</strike>', '~~gone~~'],
    ['<code>run()</code>', '`run()`'],
    ['Copy with <kbd>Ctrl</kbd>+<kbd>C</kbd>', 'Copy with `Ctrl`+`C`'],
    ['H<sub>2</sub>O', 'H₂O'],
    ['x<sup>2</sup> and e<sup>-(n+1)</sup>', 'x² and e⁻⁽ⁿ⁺¹⁾'],
    ['log<sub>x</sub>', 'logₓ'],
    ['Say <B>hi</B> now', 'Say **hi** now'],
  ])('converts %s', (html, markdown) => {
    expect(convertHtmlToMarkdown(html)).toBe(markdown);
  });

  it('nests inline tags', () => {
    expect(convertHtmlToMarkdown('<b>bold <i>and italic</i></b> and <i><s>both</s></i>')).toBe(
      '**bold *and italic*** and *~~both~~*'
    );
  });

  it('moves edge whitespace outside the delimiters and collapses inner whitespace', () => {
    expect(convertHtmlToMarkdown('a<b> spaced\n  out </b>b')).toBe('a **spaced out** b');
    expect(convertHtmlToMarkdown('a<b> </b>b')).toBe('a b');
  });

  it('keeps emphasis HTML that markdown would not parse back as emphasis', () => {
    // `**"x"**y`: a closing run after punctuation needs space or punctuation next.
    expect(convertHtmlToMarkdown('<b>"x"</b>y')).toBe('<b>"x"</b>y');
  });

  it('escapes backticks inside code', () => {
    expect(convertHtmlToMarkdown('<code>a`b</code>')).toBe('``a`b``');
    expect(convertHtmlToMarkdown('<code>`tick`</code>')).toBe('`` `tick` ``');
    expect(convertHtmlToMarkdown('<code>&lt;div&gt; &amp;</code>')).toBe('`<div> &`');
  });

  it('keeps code with markup or an unknown entity as HTML', () => {
    expect(convertHtmlToMarkdown('<code><b>x</b></code>')).toBe('<code><b>x</b></code>');
    for (const html of [
      '<code>&notarealentity;</code>',
      '<code>&constructor;</code>',
      '<code>&toString;</code>',
    ]) {
      expect(convertHtmlToMarkdown(html)).toBe(html);
    }
  });

  it('decodes any named reference inside a code span', () => {
    expect(convertHtmlToMarkdown('<code>a &rarr; b &hellip; &copy; &ne;</code>')).toBe(
      '`a → b … © ≠`'
    );
    expect(convertHtmlToMarkdown('<code>&mdash;&rarr;&#8594;</code>')).toBe('`—→→`');
  });

  it('converts links with their title and wraps destinations with spaces', () => {
    expect(convertHtmlToMarkdown('<a href="https://example.com">Docs</a>')).toBe(
      '[Docs](https://example.com)'
    );
    expect(
      convertHtmlToMarkdown(
        '<a href="https://example.com/a b" title="Say &quot;hi&quot;" target="_blank">x</a>'
      )
    ).toBe('[x](<https://example.com/a b> "Say &quot;hi&quot;")');
    expect(convertHtmlToMarkdown('<a href="https://x.dev"><b>bold</b> <code>c</code></a>')).toBe(
      '[**bold** `c`](https://x.dev)'
    );
  });

  it('keeps anchors without a usable destination as HTML', () => {
    expect(convertHtmlToMarkdown('<a name="top">x</a>')).toBe('<a name="top">x</a>');
    expect(convertHtmlToMarkdown('<a href="https://x.dev" class="c">x</a>')).toBe(
      '<a href="https://x.dev" class="c">x</a>'
    );
  });

  it('converts a bracket in link text, which its escape keeps literal', () => {
    expect(convertHtmlToMarkdown('<a href="https://x.dev">a]b</a>')).toBe(
      String.raw`[a\]b](https://x.dev)`
    );
  });

  it('converts HTTPS images to markdown images, which the image gate then handles', () => {
    expect(convertHtmlToMarkdown('<img src="https://tracker.example/p.png" alt="a [shot]">')).toBe(
      String.raw`![a \[shot\]](https://tracker.example/p.png)`
    );
    expect(
      convertHtmlToMarkdown('<a href="https://x.dev"><img src="https://x.dev/a.png" alt="i"></a>')
    ).toBe('[![i](https://x.dev/a.png)](https://x.dev)');
  });

  it('keeps images markdown cannot express the same way as HTML', () => {
    for (const html of [
      '<img src="http://x.dev/a.png">',
      '<img src="data:image/png;base64,AAAA">',
      '<img src="https://x.dev/a.png" width="40" height="20">',
    ]) {
      expect(convertHtmlToMarkdown(html)).toBe(html);
    }
  });

  it('turns a line break into a backslash break that continues the paragraph', () => {
    expect(convertHtmlToMarkdown('one<br>two')).toBe('one\\\ntwo');
    expect(convertHtmlToMarkdown('one<br/>\ntwo')).toBe('one\\\ntwo');
    expect(convertHtmlToMarkdown('one<br>')).toBe('one');
    expect(convertHtmlToMarkdown('one<br>\n\ntwo')).toBe('one\n\ntwo');
    expect(convertHtmlToMarkdown('one<br>\n- item')).toBe('one\n- item');
  });

  it('keeps a line break where a backslash break would change the block', () => {
    for (const value of ['# a<br>b', '- a<br>b', '| a<br>b |', '<br>start']) {
      expect(convertHtmlToMarkdown(value)).toBe(value);
    }
  });

  it('does not treat non-heading text or an ordered marker as a block edge', () => {
    expect(convertHtmlToMarkdown('#hashtag<br>next')).toBe('#hashtag\\\nnext');
    expect(convertHtmlToMarkdown('one<br>\n1.')).toBe('one\n1.');
  });
});

describe('convertHtmlToMarkdown block tags', () => {
  it('converts paragraphs, headings, and rules as separate blocks', () => {
    expect(convertHtmlToMarkdown('<p>One <b>two</b></p>\n<p>Three</p>')).toBe(
      'One **two**\n\nThree'
    );
    expect(convertHtmlToMarkdown('<h1>Title</h1>\n<h3>Sub <i>x</i></h3>')).toBe(
      '# Title\n\n### Sub *x*'
    );
    expect(convertHtmlToMarkdown('Above\n<hr>\nBelow')).toBe('Above\n\n---\n\nBelow');
    expect(convertHtmlToMarkdown('<p>first\n<p>second')).toBe('first\n\nsecond');
  });

  it('escapes text that would start a markdown block', () => {
    expect(convertHtmlToMarkdown('<p>- not a list</p>')).toBe(String.raw`\- not a list`);
    expect(convertHtmlToMarkdown('<p>1. not a list</p>')).toBe(String.raw`1\. not a list`);
    expect(convertHtmlToMarkdown('<p>#hashtag</p>')).toBe('#hashtag');
    expect(convertHtmlToMarkdown('<p>> not a quote</p>')).toBe(String.raw`\> not a quote`);
    expect(convertHtmlToMarkdown('<p>---</p>')).toBe(String.raw`\---`);
    expect(convertHtmlToMarkdown('<h2>C #</h2>')).toBe(String.raw`## C \#`);
  });

  it('converts nested lists with their numbering', () => {
    expect(
      convertHtmlToMarkdown(
        '<ul>\n  <li>One</li>\n  <li>Two\n    <ol start="3"><li>Three</li><li>Four</li></ol>\n  </li>\n</ul>'
      )
    ).toBe('- One\n- Two\n  3. Three\n  4. Four');
    expect(convertHtmlToMarkdown('<ol><li>a<li>b</ol>')).toBe('1. a\n2. b');
  });

  it('converts blockquotes, including paragraphs and lists inside them', () => {
    expect(convertHtmlToMarkdown('<blockquote><p>One</p><p>Two</p></blockquote>')).toBe(
      '> One\n>\n> Two'
    );
    expect(convertHtmlToMarkdown('<blockquote>Quote<ul><li>x</li></ul></blockquote>')).toBe(
      '> Quote\n>\n> - x'
    );
  });

  it('converts pre and pre > code into fenced code', () => {
    expect(
      convertHtmlToMarkdown(
        '<pre><code class="language-ts">const a = 1 &lt; 2;\nconst b = `t`;\n</code></pre>'
      )
    ).toBe('```ts\nconst a = 1 < 2;\nconst b = `t`;\n```');
    expect(convertHtmlToMarkdown('<pre>\n```\nfence\n```\n</pre>')).toBe(
      '<pre>\n```\nfence\n```\n</pre>'
    );
    expect(convertHtmlToMarkdown('<pre>plain <b>x</b></pre>')).toBe('<pre>plain <b>x</b></pre>');
  });

  it('decodes any named reference inside a code block', () => {
    expect(
      convertHtmlToMarkdown(
        '<pre><code class="language-ts">a &rarr; b &hellip;\nlet ok = 1 &le; 2 &amp;&amp; 3 &ge; 2;\n</code></pre>'
      )
    ).toBe('```ts\na → b …\nlet ok = 1 ≤ 2 && 3 ≥ 2;\n```');
    expect(convertHtmlToMarkdown('<pre>a &copy; &mdash; b</pre>')).toBe('```\na © — b\n```');
    expect(convertHtmlToMarkdown('<pre>a &notarealentity;</pre>')).toBe(
      '<pre>a &notarealentity;</pre>'
    );
  });

  it('converts a simple table into a GFM table', () => {
    expect(
      convertHtmlToMarkdown(
        '<table>\n<thead><tr><th>Name</th><th>Note</th></tr></thead>\n<tbody>\n<tr><td><b>Kilo</b></td><td>a|b</td></tr>\n<tr><td>Short</td></tr>\n</tbody>\n</table>'
      )
    ).toBe('| Name | Note |\n| --- | --- |\n| **Kilo** | a\\|b |\n| Short |  |');
    expect(convertHtmlToMarkdown('<table><tr><th>A</th></tr><tr><td>1</td></tr></table>')).toBe(
      '| A |\n| --- |\n| 1 |'
    );
  });

  it('keeps a pipe inside a table cell, escaped once', () => {
    expect(convertHtmlToMarkdown('<table><tr><th>A</th></tr><tr><td>a|b</td></tr></table>')).toBe(
      '| A |\n| --- |\n| a\\|b |'
    );
    expect(
      convertHtmlToMarkdown(String.raw`<table><tr><th>A</th></tr><tr><td>a\|b</td></tr></table>`)
    ).toBe(String.raw`| A |
| --- |
| a\\\|b |`);
    expect(
      convertHtmlToMarkdown(String.raw`<table><tr><th>A</th></tr><tr><td>a\\|b</td></tr></table>`)
    ).toBe(String.raw`| A |
| --- |
| a\\\\\|b |`);
  });

  it('keeps tables markdown cannot express as HTML', () => {
    for (const html of [
      '<table><tr><td colspan="2">wide</td></tr></table>',
      '<table><tr><td>no header</td></tr></table>',
      '<table><tr><th>A</th></tr><tr><td>1</td><td>2</td></tr></table>',
      '<table><tr><th>A</th></tr><tr><td><ul><li>x</li></ul></td></tr></table>',
      '<table><tr><th>A<br>B</th></tr></table>',
      '<table class="x"><tr><th>A</th></tr></table>',
    ]) {
      expect(convertHtmlToMarkdown(html)).toBe(html);
    }
  });

  it('escapes consecutive, leading, trailing, and mixed-escape pipes in cells', () => {
    const row = (cellHtml: string) =>
      convertHtmlToMarkdown(
        `<table><tr><th>A</th></tr><tr><td>${cellHtml}</td></tr></table>`
      ).split('\n')[2];
    const tick = '`';
    expect(row('a||b')).toBe(String.raw`| a\|\|b |`);
    expect(row('|a|')).toBe(String.raw`| \|a\| |`);
    expect(row(String.raw`<code>|\||</code>`)).toBe(String.raw`| ${tick}\|\|\|${tick} |`);
    expect(row(String.raw`<code>a\|b</code>`)).toBe(String.raw`| ${tick}a\|b${tick} |`);
    expect(row(String.raw`<code>a\\|b</code>`)).toBe(String.raw`| ${tick}a\\\|b${tick} |`);
  });

  it('escapes long backslash runs in table cells without stalling', () => {
    const run = 100_000;
    const slashes = '\\'.repeat(run);
    const columns = '| A |\n| --- |\n';
    const noPipe = `<table><tr><th>A</th></tr><tr><td>${slashes}</td></tr></table>`;
    expect(convertHtmlToMarkdown(noPipe)).toBe(`${columns}| ${'\\'.repeat(run * 2)} |`);
    const beforePipe = `<table><tr><th>A</th></tr><tr><td>${slashes}x|y</td></tr></table>`;
    expect(convertHtmlToMarkdown(beforePipe)).toBe(`${columns}| ${'\\'.repeat(run * 2)}x\\|y |`);
  });

  it('keeps overly sparse HTML tables verbatim', () => {
    const sparseTable = (columns: number, emptyRows: number) =>
      `<table><tr>${'<th>h</th>'.repeat(columns)}</tr>${'<tr></tr>'.repeat(emptyRows)}</table>`;
    const single = sparseTable(100, 5);
    expect(convertHtmlToMarkdown(single)).toBe(single);
    const repeated = Array.from({ length: 20 }, () => sparseTable(2, 5)).join('\n');
    expect(convertHtmlToMarkdown(repeated)).toBe(repeated);
  });

  it('formats zero-cell and ragged rows at header width', () => {
    expect(
      convertHtmlToMarkdown(
        '<table><tr><th>A</th><th>B</th></tr><tr></tr><tr><td>x</td></tr></table>'
      )
    ).toBe('| A | B |\n| --- | --- |\n|  |  |\n| x |  |');
    expect(convertHtmlToMarkdown('<table><tr><th>Only</th></tr><tr></tr></table>')).toBe(
      '| Only |\n| --- |\n|  |'
    );
  });

  it('keeps a block that does not own its lines as HTML', () => {
    expect(convertHtmlToMarkdown('Text <p>inline</p>')).toBe('Text <p>inline</p>');
    expect(convertHtmlToMarkdown('- <p>item</p>')).toBe('- <p>item</p>');
  });
});

describe('convertHtmlToMarkdown leaves the rest alone', () => {
  it('keeps unknown tags and tags with meaningful attributes, with their children', () => {
    for (const html of [
      '<span style="color:red"><b>x</b></span>',
      '<kbd><b>Ctrl</b></kbd>',
      'note<sup>[1]</sup>',
      'H<sub>2<i>x</i></sub>',
      'foo<sub> 2</sub>bar',
      'H<sub>&nbsp;2</sub>O',
      '<details><summary>More</summary><b>body</b></details>',
      '<custom-tag>hello</custom-tag>',
      '<b class="loud">x</b>',
      '<div>\n<p>x</p>\n</div>',
    ]) {
      expect(convertHtmlToMarkdown(html)).toBe(html);
    }
  });

  it('converts around elements it keeps', () => {
    expect(convertHtmlToMarkdown('See <u>this</u> and <b>go</b>')).toBe(
      'See <u>this</u> and **go**'
    );
  });

  it('keeps a key or code element as HTML when its code span would touch another', () => {
    // `Ctrl``C` would read as one code span holding both labels.
    expect(convertHtmlToMarkdown('Press <kbd>Ctrl</kbd><kbd>C</kbd>')).toBe(
      'Press `Ctrl`<kbd>C</kbd>'
    );
    expect(convertHtmlToMarkdown('<code>a</code><code>b</code>')).toBe('`a`<code>b</code>');
    expect(convertHtmlToMarkdown('<p><kbd>Ctrl</kbd><kbd>C</kbd></p>')).toBe(
      '<p><kbd>Ctrl</kbd><kbd>C</kbd></p>'
    );
  });

  it('keeps misnested markup as HTML', () => {
    expect(convertHtmlToMarkdown('<b><i>x</b></i>')).toBe('<b><i>x</b></i>');
  });

  it('never converts inside code spans, fences, indented code, or comments', () => {
    for (const value of [
      '`<b>x</b>`',
      '``a <b>x</b> ` b``',
      '```html\n<b>x</b>\n```',
      '~~~\n<b>x</b>\n~~~',
      '> ```\n> <b>x</b>\n> ```',
      'para\n\n    <b>x</b>',
      '# Title\n    <b>x</b>',
      'Title\n--\n    <b>x</b>',
      '***\n    <b>x</b>',
      '```\ncode\n```\n    <b>x</b>',
      '```\n    ```\n<b>x</b>\n```',
      '<!-- <b>x</b> -->',
      String.raw`\<b>x</b>`,
    ]) {
      expect(convertHtmlToMarkdown(value)).toBe(value);
    }
    expect(convertHtmlToMarkdown('```\n<b>x</b>\n```\n\n<b>y</b>')).toBe(
      '```\n<b>x</b>\n```\n\n**y**'
    );
    // An indented line inside a paragraph continues it, so it still converts.
    expect(convertHtmlToMarkdown('para\n    <b>y</b>')).toBe('para\n    **y**');
    // A mixed run is text, and a lone dash with no paragraph above is a list
    // marker; neither is a setext underline, so the next line still converts.
    expect(convertHtmlToMarkdown('=-\n    <b>y</b>')).toBe('=-\n    **y**');
    expect(convertHtmlToMarkdown('-\n    <b>y</b>')).toBe('-\n    **y**');
  });

  it('returns a value with no tags unchanged', () => {
    for (const value of ['', 'plain', 'a < b and c > d', '<https://example.com>']) {
      expect(convertHtmlToMarkdown(value)).toBe(value);
    }
  });
});

describe('convertHtmlToMarkdown while streaming', () => {
  it('converts an open inline tag as if it closed at the end', () => {
    expect(convertHtmlToMarkdown('Hello <b>wor')).toBe('Hello **wor**');
    expect(convertHtmlToMarkdown('Hello <b>world</')).toBe('Hello **world**');
    expect(convertHtmlToMarkdown('Hello <b>world</b>')).toBe('Hello **world**');
    expect(convertHtmlToMarkdown('<a href="https://x.dev">Do')).toBe('[Do](https://x.dev)');
  });

  it('leaves a tag that has not finished arriving as text', () => {
    expect(convertHtmlToMarkdown('Hello <b')).toBe('Hello <b');
    expect(convertHtmlToMarkdown('Hello <a href="https://x')).toBe('Hello <a href="https://x');
  });

  it('closes an open inline tag at the end of its paragraph', () => {
    expect(convertHtmlToMarkdown('<b>one\n\ntwo')).toBe('**one**\n\ntwo');
  });

  it('converts a streaming table and list row by row', () => {
    const table = '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td';
    expect(convertHtmlToMarkdown(table)).toBe('| A | B |\n| --- | --- |\n| 1 |  |');
    expect(convertHtmlToMarkdown('<ul><li>one</li><li>tw')).toBe('- one\n- tw');
  });

  it('does not convert inside a code span or fence that is still open', () => {
    expect(convertHtmlToMarkdown('Use `<b>x</b>')).toBe('Use `<b>x</b>');
    expect(convertHtmlToMarkdown('```\n<b>x</b>')).toBe('```\n<b>x</b>');
  });

  it('never throws on any prefix of a mixed document', () => {
    const document =
      '# T\n\n<p>A <b>b</b> <a href="https://x.dev" title="t">c</a><br>d</p>\n\n<table><thead><tr><th>h</th></tr></thead><tbody><tr><td>`c`</td></tr></tbody></table>\n\n```\n<b>x</b>\n```\n<details><summary>s</summary>\n\nbody\n\n</details>\n<ul><li>1<ol><li>2</li></ol></li></ul>';
    for (let end = 0; end <= document.length; end += 1) {
      expect(() => convertHtmlToMarkdown(document.slice(0, end))).not.toThrow();
    }
  });
});
