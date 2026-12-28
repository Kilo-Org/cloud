import { describe, it, expect, vi } from 'vitest';

vi.mock('../util/ingest-limits', () => ({
  MAX_SINGLE_ITEM_BYTES: 256 * 1024,
}));

import { createItemExtractor, MAX_JSON_NESTING_DEPTH } from './item-extractor';

const encoder = new TextEncoder();
const CHUNK_BYTES = 4 * 1024;
const STRING_BUFFER_BYTES = 64 * 1024;

function writePayload(
  ext: { tokenizer: { write(chunk: Uint8Array): unknown; end(): void } },
  payload: string
): void {
  const bytes = encoder.encode(payload);
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
    ext.tokenizer.write(bytes.subarray(offset, offset + CHUNK_BYTES));
  }
  ext.tokenizer.end();
}

describe('createItemExtractor string buffering', () => {
  it('parses a normal item whose string spans multiple buffer flushes', () => {
    const ext = createItemExtractor('test-key', { logOversizedItems: false });
    const empty = JSON.stringify({
      data: [{ type: 'message', data: { id: 'msg_1', content: '' } }],
    });
    const contentStart = empty.indexOf('"content":"') + '"content":"'.length;
    // π runs bytes 65_534..65_535, 🚀 65_536..65_539 and é starts at 65_540,
    // so the characters straddle the 64 KiB string buffer boundary.
    const asciiBefore = STRING_BUFFER_BYTES - 2 - contentStart;
    const content = `${'a'.repeat(asciiBefore)}π🚀é${'a'.repeat(150_000)}\n"quoted"`;
    const payload = JSON.stringify({
      data: [{ type: 'message', data: { id: 'msg_1', content } }],
    });
    const boundaryBytes = encoder.encode('π🚀é');
    expect(
      encoder
        .encode(payload)
        .subarray(STRING_BUFFER_BYTES - 2, STRING_BUFFER_BYTES - 2 + boundaryBytes.length)
    ).toEqual(boundaryBytes);

    writePayload(ext, payload);

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(0);
    expect(ext.pending).toEqual([{ type: 'message', data: { id: 'msg_1', content } }]);
  });

  it('skips an oversized item and keeps parsing following items', () => {
    const ext = createItemExtractor('test-key', { logOversizedItems: false });
    const bigContent = 'x'.repeat(300_000);
    const payload = JSON.stringify({
      data: [
        { type: 'big', data: { content: bigContent } },
        { type: 'small', data: { ok: true } },
      ],
    });

    writePayload(ext, payload);

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(1);
    expect(ext.pending).toEqual([{ type: 'small', data: { ok: true } }]);
  });
});

describe('createItemExtractor nesting depth limit', () => {
  function nestedArrays(depth: number): string {
    return `${'['.repeat(depth)}1${']'.repeat(depth)}`;
  }

  it('accepts JSON at the exact maximum nesting depth', () => {
    // root object (1) -> data array (2) -> item object (3) -> data object (4) -> nested arrays
    const remainingDepth = MAX_JSON_NESTING_DEPTH - 4;
    const payload = `{"data":[{"type":"session","data":{"v":${nestedArrays(remainingDepth)}}}]}`;
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });

    writePayload(ext, payload);

    expect(ext.getParseError()).toBeNull();
    expect(ext.isComplete()).toBe(true);
    expect(ext.pending).toHaveLength(1);
  });

  it.each([
    { label: 'default mode', options: { logErrors: false } },
    { label: 'observeStructure', options: { logErrors: false, observeStructure: true } },
    { label: 'validateStructure', options: { logErrors: false, validateStructure: true } },
  ])('rejects JSON exceeding MAX_JSON_NESTING_DEPTH in $label', ({ options }) => {
    const remainingDepth = MAX_JSON_NESTING_DEPTH - 3;
    const payload = `{"data":[{"type":"session","data":{"v":${nestedArrays(remainingDepth)}}},{"type":"message","data":{"id":"msg_after"}}]}`;
    const ext = createItemExtractor('test-key', options);

    writePayload(ext, payload);

    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.getParseError()?.message).toContain(String(MAX_JSON_NESTING_DEPTH));
    expect(ext.isComplete()).toBe(false);
    expect(ext.pending).toEqual([]);
  });

  it('rejects deeply nested JSON outside $.data and inside skipped non-object items', () => {
    const outside = createItemExtractor('test-key', { logErrors: false, observeStructure: true });
    writePayload(outside, `{"extra":${nestedArrays(MAX_JSON_NESTING_DEPTH)},"data":[]}`);
    expect(outside.getParseError()).toBeInstanceOf(Error);
    expect(outside.isComplete()).toBe(false);

    const skipped = createItemExtractor('test-key', { logErrors: false, observeStructure: true });
    writePayload(skipped, `{"data":[${nestedArrays(MAX_JSON_NESTING_DEPTH - 1)}]}`);
    expect(skipped.getParseError()).toBeInstanceOf(Error);
    expect(skipped.isComplete()).toBe(false);
  });

  it('rejects unbalanced closing delimiters before they can drive depth negative', () => {
    const prefix = '}'.repeat(MAX_JSON_NESTING_DEPTH + 10);
    const ext = createItemExtractor('test-key', { logErrors: false });
    writePayload(ext, `${prefix}${nestedArrays(MAX_JSON_NESTING_DEPTH + 5)}`);
    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.isComplete()).toBe(false);
  });
});
