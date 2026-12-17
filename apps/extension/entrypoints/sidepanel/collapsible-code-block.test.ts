import { describe, expect, it } from 'vitest';
import {
  COLLAPSE_LINE_THRESHOLD,
  COLLAPSE_PREVIEW_LINES,
  summarizeCodeBlock,
} from './collapsible-code-block';

const lines = (count: number, ending = '\n'): string =>
  Array.from({ length: count }, (_unused, index) => `line-${index + 1}`).join('\n') + ending;

describe('code block summary', () => {
  it('returns an empty summary for the empty string and a lone trailing newline', () => {
    expect(summarizeCodeBlock('')).toStrictEqual({ collapsible: false, lineCount: 0, preview: '' });
    expect(summarizeCodeBlock('\n')).toStrictEqual({
      collapsible: false,
      lineCount: 0,
      preview: '',
    });
    expect(summarizeCodeBlock('\r')).toStrictEqual({
      collapsible: false,
      lineCount: 0,
      preview: '',
    });
    expect(summarizeCodeBlock('\r\n')).toStrictEqual({
      collapsible: false,
      lineCount: 0,
      preview: '',
    });
  });

  it('does not count a single trailing newline as a phantom empty line', () => {
    expect(summarizeCodeBlock('a\n').lineCount).toBe(1);
    expect(summarizeCodeBlock('a\nb\n').lineCount).toBe(2);
    expect(summarizeCodeBlock('a').lineCount).toBe(1);
    expect(summarizeCodeBlock('a\nb').lineCount).toBe(2);
  });

  it('handles CRLF and bare CR line endings', () => {
    expect(summarizeCodeBlock('a\r\nb\r\n').lineCount).toBe(2);
    expect(summarizeCodeBlock('a\rb\r').lineCount).toBe(2);
    expect(summarizeCodeBlock('a\r\nb\rc\n').lineCount).toBe(3);
  });

  it('counts a real empty line before a trailing newline', () => {
    expect(summarizeCodeBlock('a\n\n').lineCount).toBe(2);
  });

  it(`is not collapsible at the threshold (${COLLAPSE_LINE_THRESHOLD} lines)`, () => {
    expect(summarizeCodeBlock(lines(COLLAPSE_LINE_THRESHOLD))).toMatchObject({
      collapsible: false,
      lineCount: COLLAPSE_LINE_THRESHOLD,
    });
    expect(summarizeCodeBlock(lines(COLLAPSE_LINE_THRESHOLD, ''))).toMatchObject({
      collapsible: false,
      lineCount: COLLAPSE_LINE_THRESHOLD,
    });
  });

  it(`is collapsible above the threshold (${COLLAPSE_LINE_THRESHOLD + 1} lines)`, () => {
    expect(summarizeCodeBlock(lines(COLLAPSE_LINE_THRESHOLD + 1))).toMatchObject({
      collapsible: true,
      lineCount: COLLAPSE_LINE_THRESHOLD + 1,
    });
    expect(summarizeCodeBlock(lines(COLLAPSE_LINE_THRESHOLD + 1, ''))).toMatchObject({
      collapsible: true,
      lineCount: COLLAPSE_LINE_THRESHOLD + 1,
    });
  });

  it('is not collapsible for short blocks', () => {
    expect(summarizeCodeBlock(lines(1)).collapsible).toBe(false);
  });

  it(`previews the first ${COLLAPSE_PREVIEW_LINES} lines`, () => {
    const code = lines(20);
    const { preview } = summarizeCodeBlock(code);
    expect(preview.split('\n')).toHaveLength(COLLAPSE_PREVIEW_LINES);
    expect(preview).toBe(lines(COLLAPSE_PREVIEW_LINES, ''));
  });

  it('returns the full short block when under the preview length', () => {
    expect(summarizeCodeBlock('a\nb').preview).toBe('a\nb');
    expect(summarizeCodeBlock('a\nb\n').preview).toBe('a\nb');
  });

  it('normalizes mixed line endings and trailing newlines in the preview prefix', () => {
    expect(summarizeCodeBlock('a\r\nb\rc\n').preview).toBe('a\nb\nc');
    expect(summarizeCodeBlock(lines(20, '\r\n')).preview).toBe(lines(COLLAPSE_PREVIEW_LINES, ''));
  });
});
