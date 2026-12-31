import { describe, expect, it } from 'vitest';

import { convertHtmlToMarkdown } from './markdown-html-convert';

describe('markdown block-line syntax', () => {
  it('requires an ATX heading space or line end after the hashes', () => {
    expect(convertHtmlToMarkdown('#tag<br>x')).toBe('#tag\\\nx');
    expect(convertHtmlToMarkdown('# title<br>x')).toBe('# title<br>x');
  });

  it('rejects mixed setext underlines when converting and escaping', () => {
    expect(convertHtmlToMarkdown('one<br>\n=-')).toBe('one\\\n=-');
    expect(convertHtmlToMarkdown('<p>=-<br>more</p>')).toBe('=-\\\nmore');
  });

  it('rejects backtick fences whose info string contains a backtick', () => {
    expect(convertHtmlToMarkdown('one<br>\n```a`b')).toBe('one\\\n```a`b');
    expect(convertHtmlToMarkdown('one<br>\n```ts')).toBe('one\n```ts');
  });

  it('requires a thematic break to repeat the same character', () => {
    expect(convertHtmlToMarkdown('one<br>\n*_*')).toBe('one\\\n*_*');
    expect(convertHtmlToMarkdown('one<br>\n***')).toBe('one\n***');
  });
});
