import { describe, expect, it } from 'vitest';

import { THEMATIC_BREAK_SOURCE } from './markdown-html-block-syntax';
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

  it('accepts spaced and tabbed thematic breaks ending the line', () => {
    const breakLine = new RegExp(`^${THEMATIC_BREAK_SOURCE}`);
    for (const marker of ['*', '-', '_']) {
      for (const separator of ['', ' ', '\t', ' \t ']) {
        const body = Array.from({ length: 3 }, () => marker).join(separator);
        for (const trailing of ['', ' ', '\t', ' \t ']) {
          for (const ending of ['', '\n', '\r\n']) {
            expect(breakLine.test(body + trailing + ending)).toBe(true);
          }
        }
      }
      expect(breakLine.test(marker.repeat(2))).toBe(false);
      expect(breakLine.test(`${marker} ${marker}`)).toBe(false);
      expect(breakLine.test(`${marker.repeat(3)} x`)).toBe(false);
      expect(breakLine.test(`${marker.repeat(3)}   x`)).toBe(false);
    }
    for (const mixed of ['*-*', '*_*', '-_-', '-*-', '_*_', '_-_']) {
      expect(breakLine.test(mixed)).toBe(false);
    }
  });

  it('rejects long trailing whitespace runs on thematic break lines in linear time', () => {
    const breakLine = new RegExp(`^${THEMATIC_BREAK_SOURCE}`);
    for (const marker of ['*', '-', '_']) {
      const line = `${marker.repeat(3)}${' '.repeat(40_000)}x`;
      const regexStarted = performance.now();
      expect(breakLine.test(line)).toBe(false);
      expect(performance.now() - regexStarted).toBeLessThan(500);
      const convertStarted = performance.now();
      expect(convertHtmlToMarkdown(`one<br>\n${line}`)).toBe(`one\\\n${line}`);
      expect(performance.now() - convertStarted).toBeLessThan(500);
    }
  });

  it('keeps a break blocked after hashes that a removed break would turn into a heading', () => {
    expect(convertHtmlToMarkdown('#<br>')).toBe('#<br>');
    expect(convertHtmlToMarkdown('#<br>\n# heading')).toBe('#<br>\n# heading');
    expect(convertHtmlToMarkdown('#tag<br>x')).toBe('#tag\\\nx');
  });

  it('only lets paragraph-interrupting list markers end the paragraph after a break', () => {
    for (const marker of ['*', '+', '1.']) {
      expect(convertHtmlToMarkdown(`one<br>\n${marker}`)).toBe(`one\\\n${marker}`);
    }
    expect(convertHtmlToMarkdown('one<br>\n2. item')).toBe('one\\\n2. item');
    expect(convertHtmlToMarkdown('one<br>\n1. item')).toBe('one\n1. item');
    expect(convertHtmlToMarkdown('one<br>\n* item')).toBe('one\n* item');
  });

  it('handles CRLF fences and headings consistently', () => {
    expect(convertHtmlToMarkdown('```\r\ncode\r\n```\r\n<p>x</p>')).toBe(
      '```\r\ncode\r\n```\r\n\nx'
    );
    expect(convertHtmlToMarkdown('one<br>\n#\r\nnext')).toBe('one\n#\r\nnext');
    expect(convertHtmlToMarkdown('one<br>\r\n#\r\nnext')).toBe('one\r\n#\r\nnext');
  });
});
