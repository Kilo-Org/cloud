import { describe, expect, it, vi } from 'vitest';

import { parseMarkdownHtml, partialTagStart } from './markdown-html-tree';
import { countMarkdownWork } from './markdown-work-counter.test-helpers';

describe('parseMarkdownHtml', () => {
  it('does not fold the full input when no raw-text element is opened', () => {
    const value = `${'plain text '.repeat(2000)}<b>bold</b>`;
    const nativeToLowerCase = Reflect.get(String.prototype, 'toLowerCase') as (
      this: string
    ) => string;
    const foldedLengths: number[] = [];
    const spy = vi.spyOn(String.prototype, 'toLowerCase');
    spy.mockImplementation(function fold(this: string) {
      foldedLengths.push(this.length);
      return nativeToLowerCase.call(this);
    } as never);
    try {
      expect(parseMarkdownHtml(value, [])).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
    expect(foldedLengths.length).toBeGreaterThan(0);
    expect(foldedLengths.every(length => length < value.length)).toBe(true);
  });

  it('finds a trailing partial tag without copying the trailing text node', () => {
    const prefix = '<b>';
    const text = `${'x'.repeat(20_000)}<span`;
    const value = `${prefix}${text}`;
    let nodes: ReturnType<typeof parseMarkdownHtml> = [];
    const work = countMarkdownWork(() => {
      nodes = parseMarkdownHtml(value, []);
    });

    const contentEnd = prefix.length + text.length - '<span'.length;
    expect(work.copiedUnits).toBeLessThan(64);
    expect(nodes).toHaveLength(1);
    const bold = nodes[0];
    expect(bold?.kind).toBe('element');
    if (bold?.kind === 'element') {
      expect(bold.contentEnd).toBe(contentEnd);
      expect(bold.children).toEqual([{ kind: 'text', start: prefix.length, end: contentEnd }]);
    }
  });

  it('trims only a trailing partial tag from an open element', () => {
    expect(parseMarkdownHtml('<b>text<a href="x', [])).toEqual([
      {
        kind: 'element',
        name: 'b',
        attributes: new Map(),
        start: 0,
        contentStart: 3,
        contentEnd: 7,
        end: 17,
        children: [{ kind: 'text', start: 3, end: 7 }],
        malformed: false,
        containsBlockCode: false,
      },
    ]);
    const notPartial = parseMarkdownHtml('<b>text<1', []);
    const bold = notPartial[0];
    expect(bold?.kind).toBe('element');
    if (bold?.kind === 'element') {
      expect(bold.contentEnd).toBe(9);
      expect(bold.children).toEqual([{ kind: 'text', start: 3, end: 9 }]);
    }
  });

  it('keeps partial tag detection inside the supplied range', () => {
    expect(partialTagStart('</', 0, 1)).toBe(0);
    expect(partialTagStart('x</', 0, 3)).toBe(1);
    expect(partialTagStart('<', 0, 0)).toBe(-1);
    expect(partialTagStart('<a', 0, 0)).toBe(-1);
    expect(partialTagStart('<', 1, 1)).toBe(-1);
    expect(partialTagStart('text<span', 0, 9)).toBe(4);
    expect(partialTagStart('text<span>', 0, 10)).toBe(-1);
    expect(partialTagStart('text<1', 0, 6)).toBe(-1);
  });

  it('closes raw-text elements case-insensitively even when unclosed', () => {
    for (const tag of ['script', 'style', 'textarea', 'title']) {
      const open = `<${tag.toUpperCase()}>`;
      const content = 'a <b>c</b>';
      const close = `</${tag.toUpperCase()}>`;
      const value = `${open}${content}${close}after`;
      const nodes = parseMarkdownHtml(value, []);
      expect(nodes).toHaveLength(2);
      const element = nodes[0];
      expect(element?.kind).toBe('element');
      if (element?.kind === 'element') {
        const closeStart = open.length + content.length;
        expect(element.name).toBe(tag);
        expect(element.contentEnd).toBe(closeStart);
        expect(element.end).toBe(closeStart + close.length);
        expect(element.children).toEqual([{ kind: 'text', start: open.length, end: closeStart }]);
      }
    }

    const unclosed = '<STYLE>a <b>c';
    const nodes = parseMarkdownHtml(unclosed, []);
    expect(nodes).toHaveLength(1);
    const style = nodes[0];
    expect(style?.kind).toBe('element');
    if (style?.kind === 'element') {
      expect(style.end).toBe(unclosed.length);
      expect(style.contentEnd).toBe(unclosed.length);
      expect(style.children).toEqual([
        { kind: 'text', start: '<STYLE>'.length, end: unclosed.length },
      ]);
    }
  });

  it('parses frame as a void element so following siblings stay outside it', () => {
    const nodes = parseMarkdownHtml('<frame><b>x</b>', []);
    expect(nodes).toHaveLength(2);
    const frame = nodes[0];
    expect(frame?.kind).toBe('element');
    if (frame?.kind === 'element') {
      expect(frame.name).toBe('frame');
      expect(frame.children).toEqual([]);
    }
    const bold = nodes[1];
    expect(bold?.kind).toBe('element');
    if (bold?.kind === 'element') {
      expect(bold.name).toBe('b');
    }
  });
});
