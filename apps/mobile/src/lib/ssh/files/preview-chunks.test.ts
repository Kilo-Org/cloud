import { describe, expect, it } from 'vitest';

import { MAX_PREVIEW_BYTES } from './paths';
import {
  chunkPreviewText,
  PREVIEW_CHUNK_MAX_CHARS,
  PREVIEW_CHUNK_MAX_LINES,
} from './preview-chunks';

/** UTF-16 surrogate code units, U+D800 through U+DFFF. */
const SURROGATE_MIN = 55_296;
const SURROGATE_MAX = 57_343;

function assertBounded(text: string, chunks: string[]): void {
  expect(chunks.join('')).toBe(text);
  for (const chunk of chunks) {
    expect(chunk.length).toBeLessThanOrEqual(PREVIEW_CHUNK_MAX_CHARS);
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk.split('\n').length).toBeLessThanOrEqual(PREVIEW_CHUNK_MAX_LINES + 1);
    let hasLoneSurrogate = false;
    for (const char of chunk) {
      const code = char.codePointAt(0) ?? 0;
      if (code >= SURROGATE_MIN && code <= SURROGATE_MAX) {
        hasLoneSurrogate = true;
        break;
      }
    }
    expect(hasLoneSurrogate).toBe(false);
  }
}

describe('chunkPreviewText', () => {
  it('returns no chunks for empty text', () => {
    expect(chunkPreviewText('')).toEqual([]);
  });

  it('keeps short text and trailing newlines in one chunk', () => {
    const text = 'first line\nsecond line\n';
    expect(chunkPreviewText(text)).toEqual([text]);
  });

  it('bounds chunks by line count', () => {
    const text = Array.from(
      { length: PREVIEW_CHUNK_MAX_LINES * 2 + 5 },
      (_, i) => `line ${i}\n`
    ).join('');
    const chunks = chunkPreviewText(text);
    expect(chunks).toHaveLength(3);
    assertBounded(text, chunks);
    expect(chunks.every(chunk => chunk.length <= PREVIEW_CHUNK_MAX_CHARS)).toBe(true);
  });

  it('bounds a single-line file up to the preview byte limit without newlines', () => {
    const text = 'a'.repeat(MAX_PREVIEW_BYTES);
    const chunks = chunkPreviewText(text);
    expect(chunks.length).toBe(Math.ceil(MAX_PREVIEW_BYTES / PREVIEW_CHUNK_MAX_CHARS));
    assertBounded(text, chunks);
  });

  it('never splits a surrogate pair at a chunk boundary', () => {
    const text = 'a'.repeat(PREVIEW_CHUNK_MAX_CHARS - 1) + '😀'.repeat(20);
    const chunks = chunkPreviewText(text);
    expect(chunks.length).toBeGreaterThan(1);
    assertBounded(text, chunks);
    expect(chunks[0]).toBe('a'.repeat(PREVIEW_CHUNK_MAX_CHARS - 1));
  });

  it('preserves mixed lines and long lines exactly', () => {
    const longLine = 'b'.repeat(PREVIEW_CHUNK_MAX_CHARS * 2 + 17);
    const text = `head\n${longLine}\n${'tail\n'.repeat(PREVIEW_CHUNK_MAX_LINES + 2)}`;
    const chunks = chunkPreviewText(text);
    assertBounded(text, chunks);
  });
});
