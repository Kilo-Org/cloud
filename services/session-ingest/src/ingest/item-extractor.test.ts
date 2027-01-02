import { describe, it, expect, vi } from 'vitest';
import { Tokenizer } from '@streamparser/json';

vi.mock('../util/ingest-limits', () => ({
  MAX_SINGLE_ITEM_BYTES: 256 * 1024,
}));

import { createItemExtractor, MAX_JSON_NESTING_DEPTH } from './item-extractor';
import { MAX_SINGLE_ITEM_BYTES } from '../util/ingest-limits';

const encoder = new TextEncoder();
const CHUNK_BYTES = 4 * 1024;
const STRING_BUFFER_BYTES = 64 * 1024;

function writePayloadBytes(
  ext: { tokenizer: { write(chunk: Uint8Array): unknown; end(): void } },
  bytes: Uint8Array
): void {
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
    ext.tokenizer.write(bytes.subarray(offset, offset + CHUNK_BYTES));
  }
  ext.tokenizer.end();
}

function writePayload(
  ext: { tokenizer: { write(chunk: Uint8Array): unknown; end(): void } },
  payload: string
): void {
  writePayloadBytes(ext, encoder.encode(payload));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function wrapWithReadCount(bytes: Uint8Array, counter: { reads: number }): Uint8Array {
  return new Proxy(bytes, {
    get(target, prop) {
      if (prop === 'length') return target.length;
      if (prop === 'byteLength') return target.byteLength;
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        counter.reads += 1;
        return target[Number(prop)];
      }
      if (prop === 'subarray') {
        return (start?: number, end?: number) =>
          wrapWithReadCount(target.subarray(start, end), counter);
      }
      if (prop === 'slice') {
        return (start?: number, end?: number) =>
          wrapWithReadCount(target.slice(start, end), counter);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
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

  it.each([
    {
      label: 'observeStructure',
      options: { logErrors: false, logOversizedItems: false, observeStructure: true },
    },
    {
      label: 'validateStructure',
      options: { logErrors: false, logOversizedItems: false, validateStructure: true },
    },
  ])(
    'skips a single oversized string mid-token and still emits its sibling ($label)',
    ({ options }) => {
      const ext = createItemExtractor('test-key', options);
      const bigContent = 'x'.repeat(600_000);
      const payload = JSON.stringify({
        data: [
          { type: 'big', data: { content: bigContent } },
          { type: 'small', data: { ok: true } },
        ],
      });
      const bytes = encoder.encode(payload);
      const closingQuoteOffset = encoder.encode(
        payload.slice(0, payload.indexOf(bigContent) + bigContent.length)
      ).byteLength;
      // Stop while still inside the oversized string, well before its closing quote.
      const partialBytes = Math.min(bytes.byteLength, MAX_SINGLE_ITEM_BYTES + 5 * CHUNK_BYTES);
      expect(partialBytes).toBeLessThan(closingQuoteOffset);

      for (let offset = 0; offset < partialBytes; offset += CHUNK_BYTES) {
        ext.tokenizer.write(bytes.subarray(offset, Math.min(offset + CHUNK_BYTES, partialBytes)));
      }

      expect(ext.getParseError()).toBeNull();
      expect(ext.getOversizedItemCount()).toBe(1);
      expect(ext.getSkippedItemCount()).toBe(1);
      expect(ext.pending).toEqual([]);

      for (let offset = partialBytes; offset < bytes.byteLength; offset += CHUNK_BYTES) {
        ext.tokenizer.write(bytes.subarray(offset, offset + CHUNK_BYTES));
      }
      ext.tokenizer.end();

      expect(ext.getParseError()).toBeNull();
      expect(ext.getOversizedItemCount()).toBe(1);
      expect(ext.getSkippedItemCount()).toBe(1);
      expect(ext.pending).toEqual([{ type: 'small', data: { ok: true } }]);
      expect(ext.isComplete()).toBe(true);
      expect(ext.hasUniqueDataArray()).toBe(true);
    }
  );

  it('skips an oversized single-token string even when the payload is written in one call', () => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    const bigContent = 'y'.repeat(600_000);
    const payload = JSON.stringify({
      data: [
        { type: 'big', data: { content: bigContent } },
        { type: 'small', data: { ok: true } },
      ],
    });

    ext.tokenizer.write(encoder.encode(payload));
    ext.tokenizer.end();

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(1);
    expect(ext.pending).toEqual([{ type: 'small', data: { ok: true } }]);
    expect(ext.isComplete()).toBe(true);
  });

  it('still rejects malformed JSON inside a skipped oversized item', () => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    const good = 'x'.repeat(MAX_SINGLE_ITEM_BYTES + 8 * 1024);
    const payload = `{"data":[{"type":"big","data":{"content":"${good}\\q"}},{"type":"small","data":{"ok":true}}]}`;

    writePayload(ext, payload);

    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.pending).toEqual([]);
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

describe('createItemExtractor exact byte lexer bounds', () => {
  it('decodes a multi-byte emoji split across the old 8 KiB slice boundary', () => {
    const prefix = '{"data":[{"type":"message","data":{"id":"m","content":"';
    const emoji = '🚀';
    const padding = 'a'.repeat(8190 - encoder.encode(prefix).byteLength);
    const payload = `${prefix}${padding}${emoji}"}}]}`;
    const bytes = encoder.encode(payload);
    const emojiOffset = encoder.encode(`${prefix}${padding}`).byteLength;
    expect(emojiOffset).toBe(8190);
    expect(Array.from(bytes.subarray(emojiOffset, emojiOffset + 4))).toEqual([
      0xf0, 0x9f, 0x9a, 0x80,
    ]);

    // The first 8193-byte chunk ends after the emoji's third byte (offset
    // 8192); its final byte arrives at the start of the next chunk.
    const firstChunk = bytes.subarray(0, 8193);
    expect(firstChunk.byteLength).toBe(8193);
    expect(firstChunk.at(-1)).toBe(0x9a);

    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    ext.tokenizer.write(firstChunk);
    for (let offset = 8193; offset < bytes.byteLength; offset += 8193) {
      ext.tokenizer.write(bytes.subarray(offset, offset + 8193));
    }
    ext.tokenizer.end();

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(0);
    expect(ext.pending).toEqual([
      { type: 'message', data: { id: 'm', content: `${padding}${emoji}` } },
    ]);
  });

  it('skips an oversized item after a missing comma in observe mode', () => {
    const parts = Array.from({ length: 6000 }, (_, index) => `"part-${index}-${'x'.repeat(64)}"`);
    const bigItem = `{"type":"big","parts":[${parts.join(',')}]}`;
    expect(encoder.encode(bigItem).byteLength).toBeGreaterThan(MAX_SINGLE_ITEM_BYTES);
    const payload = `{"data":[{"type":"m"} ${bigItem}]}`;
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });

    writePayload(ext, payload);

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(1);
    expect(ext.getSkippedItemCount()).toBe(1);
    expect(ext.pending).toEqual([{ type: 'm' }]);
    expect(ext.isComplete()).toBe(false);
  });

  it('recovers exact item boundaries after escaped surrogate pairs and lone surrogates', () => {
    const firstItem = '{"type":"first","data":{"text":"\\ud83d\\ude00 and \\ud83d"}}';
    const thirdItem = '{"type":"third","data":{"ok":true}}';
    const oversized = JSON.stringify({
      type: 'big',
      data: { content: 'x'.repeat(MAX_SINGLE_ITEM_BYTES + 64 * 1024) },
    });
    const payload = `{"data":[${firstItem},${oversized},${thirdItem}]}`;
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });

    writePayload(ext, payload);

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(1);
    expect(ext.getSkippedItemCount()).toBe(1);
    expect(ext.pending).toHaveLength(2);
    expect(ext.pending[0]).toEqual({
      type: 'first',
      data: { text: expect.stringContaining('😀') },
    });
    expect(ext.pending[1]).toEqual(JSON.parse(thirdItem));
    expect(ext.isComplete()).toBe(true);
  });

  it('skips oversized strings containing escaped quotes, multi-byte UTF-8, and nested braces', () => {
    const bigContent = `${'x'.repeat(MAX_SINGLE_ITEM_BYTES)}"quoted" {} \n 🚀 ${'y'.repeat(4 * 1024)}`;
    const payload = JSON.stringify({
      data: [
        { type: 'big', data: { content: bigContent } },
        { type: 'small', data: { ok: true } },
      ],
    });
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });

    writePayload(ext, payload);

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(1);
    expect(ext.getSkippedItemCount()).toBe(1);
    expect(ext.pending).toEqual([{ type: 'small', data: { ok: true } }]);
    expect(ext.isComplete()).toBe(true);
  });

  it('skips an oversized bare string item mid-token and recovers its sibling', () => {
    const bigString = 'z'.repeat(MAX_SINGLE_ITEM_BYTES + 64 * 1024);
    const payload = `{"data":["${bigString}",{"type":"small"}]}`;
    const bytes = encoder.encode(payload);
    const closingQuoteOffset = encoder.encode(
      payload.slice(0, payload.indexOf(bigString) + bigString.length)
    ).byteLength;
    const partialBytes = MAX_SINGLE_ITEM_BYTES + 5 * CHUNK_BYTES;
    expect(partialBytes).toBeLessThan(closingQuoteOffset);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: true,
        validateStructure: true,
      });
      for (let offset = 0; offset < partialBytes; offset += CHUNK_BYTES) {
        ext.tokenizer.write(bytes.subarray(offset, offset + CHUNK_BYTES));
      }

      expect(warnSpy).toHaveBeenCalledWith(
        'Skipping oversized item in queue consumer (byte budget exceeded)',
        expect.objectContaining({ r2Key: 'test-key' })
      );
      expect(ext.getParseError()).toBeNull();
      expect(ext.getSkippedItemCount()).toBe(1);
      expect(ext.pending).toEqual([]);

      for (let offset = partialBytes; offset < bytes.byteLength; offset += CHUNK_BYTES) {
        ext.tokenizer.write(bytes.subarray(offset, offset + CHUNK_BYTES));
      }
      ext.tokenizer.end();

      expect(ext.getParseError()).toBeNull();
      expect(ext.getSkippedItemCount()).toBe(1);
      expect(ext.pending).toEqual([{ type: 'small' }]);
      expect(ext.isComplete()).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('skips an oversized string inside a nested-array item mid-token and recovers its sibling', () => {
    const bigString = 'w'.repeat(MAX_SINGLE_ITEM_BYTES + 64 * 1024);
    const payload = `{"data":[["${bigString}"],{"type":"small"}]}`;
    const bytes = encoder.encode(payload);
    const closingQuoteOffset = encoder.encode(
      payload.slice(0, payload.indexOf(bigString) + bigString.length)
    ).byteLength;
    const partialBytes = MAX_SINGLE_ITEM_BYTES + 5 * CHUNK_BYTES;
    expect(partialBytes).toBeLessThan(closingQuoteOffset);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: true,
        validateStructure: true,
      });
      for (let offset = 0; offset < partialBytes; offset += CHUNK_BYTES) {
        ext.tokenizer.write(bytes.subarray(offset, offset + CHUNK_BYTES));
      }

      expect(warnSpy).toHaveBeenCalledWith(
        'Skipping oversized item in queue consumer (byte budget exceeded)',
        expect.objectContaining({ r2Key: 'test-key' })
      );
      expect(ext.getParseError()).toBeNull();
      expect(ext.getOversizedItemCount()).toBe(0);
      expect(ext.getSkippedItemCount()).toBe(1);
      expect(ext.pending).toEqual([]);

      for (let offset = partialBytes; offset < bytes.byteLength; offset += CHUNK_BYTES) {
        ext.tokenizer.write(bytes.subarray(offset, offset + CHUNK_BYTES));
      }
      ext.tokenizer.end();

      expect(ext.getParseError()).toBeNull();
      expect(ext.getOversizedItemCount()).toBe(0);
      expect(ext.getSkippedItemCount()).toBe(1);
      expect(ext.pending).toEqual([{ type: 'small' }]);
      expect(ext.isComplete()).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('fails closed before an oversized root-level string token closes', () => {
    const bigString = 'q'.repeat(MAX_SINGLE_ITEM_BYTES + 32 * 1024);
    const payload = `{"x":"${bigString}","data":[{"type":"small"}]}`;
    const bytes = encoder.encode(payload);
    const closingQuoteOffset = encoder.encode(
      payload.slice(0, payload.indexOf(bigString) + bigString.length)
    ).byteLength;
    const partialBytes = MAX_SINGLE_ITEM_BYTES + 5 * CHUNK_BYTES;
    expect(partialBytes).toBeLessThan(closingQuoteOffset);

    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    for (let offset = 0; offset < partialBytes; offset += CHUNK_BYTES) {
      ext.tokenizer.write(bytes.subarray(offset, offset + CHUNK_BYTES));
    }

    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.pending).toEqual([]);
    expect(ext.isComplete()).toBe(false);

    for (let offset = partialBytes; offset < bytes.byteLength; offset += CHUNK_BYTES) {
      ext.tokenizer.write(bytes.subarray(offset, offset + CHUNK_BYTES));
    }
    ext.tokenizer.end();
    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.pending).toEqual([]);
  });

  it('fails closed immediately on invalid UTF-8 in a root key', () => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    const prefix = new Uint8Array([0x7b, 0x22, 0xf0, 0x22, 0x20, 0x20]); // {"\xF0"  (invalid 4-byte lead)
    ext.tokenizer.write(prefix);
    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.pending).toEqual([]);
  });

  it('fails closed immediately on invalid UTF-8 in a data array element', () => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    const header = encoder.encode('{"data":[');
    const badElem = new Uint8Array([0x22, 0xf0, 0x22, 0x20, 0x20]); // "\xF0"  (invalid 4-byte lead)
    ext.tokenizer.write(header);
    ext.tokenizer.write(badElem);
    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.pending).toEqual([]);
  });

  it('refuses items when malformed root syntax puts data outside tracked byte budget', () => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    // Missing colon between "a" and "data": lexer treats "data" as the value of "a"
    // while @streamparser/json still records pendingKey = "data" before "[".
    const payload = '{"a" "data" [{"type":"small"}]}';
    writePayload(ext, payload);
    expect(ext.pending).toEqual([]);
    expect(ext.getParseError()?.message).toBe('Malformed data array outside tracked byte budget');
  });

  it('rejects excessive nesting depth immediately during full-chunk lexer scan', () => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    // Single 1 MiB chunk of '[' must fail at depth 65 without pushing 1M lexer frames.
    ext.tokenizer.write(encoder.encode('['.repeat(1024 * 1024)));
    expect(ext.getParseError()?.message).toMatch(/nesting depth/i);
  });

  it('preserves 4-byte UTF-8 emojis and UTF-8 BOM across 1-byte and 2-byte external chunk splits', () => {
    const emoji = '🚀';
    const payload = `{"data":[{"type":"utf8","text":"${'a'.repeat(10)}${emoji}${'b'.repeat(10)}"}]}`;
    const bodyBytes = encoder.encode(payload);
    const withBom = new Uint8Array(3 + bodyBytes.length);
    withBom.set([0xef, 0xbb, 0xbf], 0);
    withBom.set(bodyBytes, 3);
    const emojiOffset = withBom.indexOf(0xf0);
    expect(emojiOffset).toBeGreaterThan(3);

    for (const splitAfterLead of [1, 2, 3]) {
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: false,
        validateStructure: true,
      });
      // Split the BOM (1 byte + 2 bytes) and split inside the 4-byte emoji.
      ext.tokenizer.write(withBom.subarray(0, 1));
      ext.tokenizer.write(withBom.subarray(1, emojiOffset + splitAfterLead));
      ext.tokenizer.write(withBom.subarray(emojiOffset + splitAfterLead));
      ext.tokenizer.end();

      expect(ext.getParseError()).toBeNull();
      expect(ext.pending).toEqual([
        { type: 'utf8', text: `${'a'.repeat(10)}${emoji}${'b'.repeat(10)}` },
      ]);
    }
  });

  it('does not misclassify a bare scalar at the exact MAX_SINGLE_ITEM_BYTES budget as oversized', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const exactScalar = '1'.repeat(MAX_SINGLE_ITEM_BYTES);
      const payload = `{"data":[${exactScalar},{"type":"after"}]}`;
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: true,
        validateStructure: true,
      });
      writePayload(ext, payload);
      expect(ext.getParseError()).toBeNull();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(ext.pending).toEqual([{ type: 'after' }]);
      expect(ext.getSkippedItemCount()).toBe(1);
      expect(ext.getOversizedItemCount()).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('rejects malformed JSON grammar inside skipped oversized objects and scalars under validateStructure', () => {
    const bigPad = 'x'.repeat(MAX_SINGLE_ITEM_BYTES + 1024);
    const badPayloads = [
      // Missing colon after key past the byte cap
      `{"data":[{"pad":"${bigPad}","a" 1}]}`,
      // Leading-zero invalid JSON number past the byte cap
      `{"data":[{"pad":"${bigPad}","x":01}]}`,
      // Oversized bare scalar with invalid leading zero
      `{"data":[0${'1'.repeat(MAX_SINGLE_ITEM_BYTES + 1024)}]}`,
      // Missing comma before an oversized bare string under validateStructure
      `{"data":[{"type":"ok"}"${bigPad}"]}`,
    ];
    for (const payload of badPayloads) {
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: false,
        validateStructure: true,
      });
      writePayload(ext, payload);
      expect(ext.getParseError()).toBeInstanceOf(Error);
    }
  });

  it('flushes preceding valid items in the same chunk when a later item crosses the byte cap', () => {
    const bigPad = 'z'.repeat(MAX_SINGLE_ITEM_BYTES + 1024);
    const payload = `{"data":[{"type":"first"},{"type":"second"},{"type":"huge","pad":"${bigPad}"},{"type":"third"}]}`;
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    // Deliver the entire payload in a single write to verify batched items before the skip are retained.
    ext.tokenizer.write(encoder.encode(payload));
    ext.tokenizer.end();

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(1);
    expect(ext.pending).toEqual([{ type: 'first' }, { type: 'second' }, { type: 'third' }]);
  });

  it('rejects malformed syntax before the byte cap inside a single-write oversized item', () => {
    const bigPad = 'x'.repeat(MAX_SINGLE_ITEM_BYTES + 1024);
    const badBeforeCap = [
      `{"data":[{"a" 1,"pad":"${bigPad}"}]}`,
      `{"data":[{"x":01,"pad":"${bigPad}"}]}`,
    ];
    for (const payload of badBeforeCap) {
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: false,
        validateStructure: true,
      });
      ext.tokenizer.write(encoder.encode(payload));
      ext.tokenizer.end();
      expect(ext.getParseError()).toBeInstanceOf(Error);
    }
  });

  it('rejects an incomplete UTF-8 BOM prefix instead of dropping it silently', () => {
    const body = encoder.encode('{"data":[]}');
    const badBom = new Uint8Array(1 + body.length);
    badBom[0] = 0xef;
    badBom.set(body, 1);
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    ext.tokenizer.write(badBom);
    ext.tokenizer.end();
    expect(ext.getParseError()).toBeInstanceOf(Error);
  });

  it('accepts an exact-budget scalar after a separate leading whitespace write', () => {
    const exactScalar = '1'.repeat(MAX_SINGLE_ITEM_BYTES);
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    ext.tokenizer.write(encoder.encode('{"data":['));
    ext.tokenizer.write(encoder.encode('   '));
    ext.tokenizer.write(encoder.encode(exactScalar));
    ext.tokenizer.write(encoder.encode(',{"type":"after"}]}'));
    ext.tokenizer.end();

    expect(ext.getParseError()).toBeNull();
    expect(ext.pending).toEqual([{ type: 'after' }]);
    expect(ext.getOversizedItemCount()).toBe(0);
    expect(ext.getSkippedItemCount()).toBe(1);
  });

  it('excludes leading whitespace in a mixed write for exact-budget scalars and oversized strings', () => {
    // Same-write whitespace + exact-budget scalar
    const exactScalar = '1'.repeat(MAX_SINGLE_ITEM_BYTES);
    const extScalar = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    extScalar.tokenizer.write(encoder.encode(`{"data":[   ${exactScalar},{"type":"ok"}]}`));
    extScalar.tokenizer.end();
    expect(extScalar.getParseError()).toBeNull();
    expect(extScalar.pending).toEqual([{ type: 'ok' }]);

    // Same-write whitespace + oversized bare string recovers later sibling
    const bigStr = 's'.repeat(MAX_SINGLE_ITEM_BYTES + 1024);
    const extStr = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    extStr.tokenizer.write(encoder.encode(`{"data":[ "${bigStr}",{"type":"small"}]}`));
    extStr.tokenizer.end();
    expect(extStr.getParseError()).toBeNull();
    expect(extStr.pending).toEqual([{ type: 'small' }]);
  });

  it('does not double-count a buffered UTF-8 tail when skipping an oversized multi-byte string', () => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    // Chunk 1 ends mid-emoji after emitting a token (1,"); chunk 2 finishes the oversized string.
    const prefix = encoder.encode('{"data":[1,"🚀');
    const splitAt = prefix.indexOf(0xf0) + 2; // 2-byte incomplete UTF-8 tail
    const rest = encoder.encode(`${'a'.repeat(MAX_SINGLE_ITEM_BYTES + 1024)}",{"type":"ok"}]}`);
    ext.tokenizer.write(prefix.subarray(0, splitAt));
    ext.tokenizer.write(prefix.subarray(splitAt));
    ext.tokenizer.write(rest);
    ext.tokenizer.end();

    expect(ext.getParseError()).toBeNull();
    expect(ext.pending).toEqual([{ type: 'ok' }]);
  });

  it('rejects incomplete UTF-8 BOM prefixes at EOF (including split writes)', () => {
    for (const chunks of [
      [new Uint8Array([0xef])],
      [new Uint8Array([0xef, 0xbb])],
      [new Uint8Array([0xef]), new Uint8Array([0xbb])],
    ]) {
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: false,
        validateStructure: true,
      });
      for (const c of chunks) ext.tokenizer.write(c);
      ext.tokenizer.end();
      expect(ext.getParseError()).toBeInstanceOf(Error);
    }
  });

  it('does not count inter-token whitespace after a write ending on true/false/null', () => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    ext.tokenizer.write(encoder.encode('{"data":[true'));
    const wsChunk = encoder.encode(' '.repeat(64 * 1024));
    const chunksNeeded = Math.ceil((MAX_SINGLE_ITEM_BYTES + 16 * 1024) / wsChunk.byteLength);
    for (let c = 0; c < chunksNeeded; c += 1) {
      ext.tokenizer.write(wsChunk);
    }
    ext.tokenizer.write(encoder.encode(',{"type":"ok"}]}'));
    ext.tokenizer.end();

    expect(ext.getParseError()).toBeNull();
    expect(ext.pending).toEqual([{ type: 'ok' }]);
  });

  it('rejects malformed tokens that span the byte cap in a single write under validateStructure', () => {
    const bigPad = 'x'.repeat(MAX_SINGLE_ITEM_BYTES + 1024);
    const bigDigits = '1'.repeat(MAX_SINGLE_ITEM_BYTES + 1024);
    for (const payload of [
      `{"data":[{"a" "${bigPad}","b":2}]}`,
      `{"data":[{"a" ${bigDigits},"b":2}]}`,
    ]) {
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: false,
        validateStructure: true,
      });
      ext.tokenizer.write(encoder.encode(payload));
      ext.tokenizer.end();
      expect(ext.getParseError()).toBeInstanceOf(Error);
    }
  });

  it('rejects invalid UTF-8 bytes inside the skipped suffix of an oversized item', () => {
    const prefix = encoder.encode(`{"data":[{"pad":"${'a'.repeat(MAX_SINGLE_ITEM_BYTES + 16)}`);
    const badSuffix = new Uint8Array([0xff, ...encoder.encode('"},{"type":"ok"}]}')]);
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    ext.tokenizer.write(prefix);
    ext.tokenizer.write(badSuffix);
    ext.tokenizer.end();
    expect(ext.getParseError()).toBeInstanceOf(Error);
  });

  it('rejects an incomplete UTF-8 sequence at EOF even after a valid JSON root', () => {
    const body = encoder.encode('{"data":[]}');
    const withTrailingPartial = new Uint8Array(body.length + 2);
    withTrailingPartial.set(body, 0);
    withTrailingPartial[body.length] = 0xf0;
    withTrailingPartial[body.length + 1] = 0x9f;
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    ext.tokenizer.write(withTrailingPartial);
    ext.tokenizer.end();
    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.isComplete()).toBe(false);
  });

  it('handles many duplicate root data arrays without splitting per duplicate member', () => {
    const dupes = Array.from({ length: 500 }, () => '"data":[]').join(',');
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    ext.tokenizer.write(encoder.encode(`{${dupes}}`));
    ext.tokenizer.end();
    expect(ext.getParseError()).toBeNull();
    expect(ext.hasUniqueDataArray()).toBe(false);
  });

  it('refuses an untracked data array even when preceded and followed by valid data arrays', () => {
    const payload = '{"data":[],"a" "data" [{"type":"small"}],"data":[]}';
    // Single-write form (lexer scans the trailing tracked array before tokenizer sees the middle one)
    const extSingle = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    extSingle.tokenizer.write(encoder.encode(payload));
    extSingle.tokenizer.end();
    expect(extSingle.pending).toEqual([]);
    expect(extSingle.getParseError()?.message).toBe(
      'Malformed data array outside tracked byte budget'
    );

    // Chunked form
    const extChunked = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    for (let i = 0; i < payload.length; i += 7) {
      extChunked.tokenizer.write(encoder.encode(payload.slice(i, i + 7)));
    }
    extChunked.tokenizer.end();
    expect(extChunked.pending).toEqual([]);
    expect(extChunked.getParseError()?.message).toBe(
      'Malformed data array outside tracked byte budget'
    );
  });

  it('clears data-array tracking when a mismatched brace closes the data array', () => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    ext.tokenizer.write(encoder.encode('{"data":[},"x":[{"type":"small"}]}'));
    ext.tokenizer.end();
    expect(ext.pending).toEqual([]);
  });

  it('marks structure invalid when a comma is missing before an oversized bare string in observe mode', () => {
    const bigStr = 'x'.repeat(MAX_SINGLE_ITEM_BYTES + 1024);
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      observeStructure: true,
    });
    writePayload(ext, `{"data":[{"type":"ok"}"${bigStr}",{"type":"after"}]}`);
    expect(ext.getParseError()).toBeNull();
    expect(ext.isComplete()).toBe(false);
    expect(ext.pending).toEqual([{ type: 'ok' }, { type: 'after' }]);
  });
});

describe('createItemExtractor incremental UTF-8 validation', () => {
  const jsonPrefix = encoder.encode('{"data":[{"type":"m","data":{"text":"');
  const jsonSuffix = encoder.encode('"}}]}');
  const withSequence = (sequence: readonly number[]): Uint8Array =>
    concatBytes(jsonPrefix, Uint8Array.from(sequence), jsonSuffix);

  const invalidSequences = [
    { label: 'stray continuation byte', bytes: [0x80] },
    { label: 'overlong two-byte lead c0', bytes: [0xc0, 0x80] },
    { label: 'overlong two-byte lead c1', bytes: [0xc1, 0xbf] },
    { label: 'overlong three-byte sequence', bytes: [0xe0, 0x9f, 0xbf] },
    { label: 'UTF-16 surrogate half', bytes: [0xed, 0xa0, 0x80] },
    { label: 'overlong four-byte sequence', bytes: [0xf0, 0x8f, 0xbf, 0xbf] },
    { label: 'code point above U+10FFFF', bytes: [0xf4, 0x90, 0x80, 0x80] },
    { label: 'invalid four-byte lead', bytes: [0xf5, 0x80, 0x80, 0x80] },
    { label: 'invalid continuation byte', bytes: [0xc2, 0x20] },
    { label: 'truncated three-byte sequence', bytes: [0xe2, 0x82] },
    { label: 'truncated four-byte sequence', bytes: [0xf0, 0x9f, 0x9a] },
  ] as const;

  it.each(invalidSequences)(
    'rejects $label when written in one chunk and byte-by-byte',
    ({ bytes }) => {
      const payload = withSequence(bytes);
      for (const chunkSize of [payload.byteLength, 1]) {
        const ext = createItemExtractor('test-key', {
          logErrors: false,
          logOversizedItems: false,
          validateStructure: true,
        });
        for (let offset = 0; offset < payload.byteLength; offset += chunkSize) {
          ext.tokenizer.write(payload.subarray(offset, offset + chunkSize));
        }
        ext.tokenizer.end();
        expect(ext.getParseError()).toBeInstanceOf(Error);
        expect(ext.pending).toEqual([]);
        expect(ext.isComplete()).toBe(false);
      }
    }
  );

  it('rejects malformed sequences split across arbitrary write boundaries', () => {
    for (const { bytes } of invalidSequences) {
      const payload = withSequence(bytes);
      for (let split = jsonPrefix.byteLength; split < payload.byteLength; split += 1) {
        const ext = createItemExtractor('test-key', {
          logErrors: false,
          logOversizedItems: false,
          validateStructure: true,
        });
        ext.tokenizer.write(payload.subarray(0, split));
        ext.tokenizer.write(payload.subarray(split));
        ext.tokenizer.end();
        expect(ext.getParseError()).toBeInstanceOf(Error);
      }
    }
  });

  it('rejects incomplete multi-byte sequences at EOF across every split', () => {
    const body = encoder.encode('{"data":[]}');
    for (const truncated of [
      Uint8Array.from([0xc2]),
      Uint8Array.from([0xe2, 0x82]),
      Uint8Array.from([0xf0, 0x9f, 0x9a]),
    ]) {
      const payload = concatBytes(body, truncated);
      for (let split = body.byteLength; split <= payload.byteLength; split += 1) {
        const ext = createItemExtractor('test-key', {
          logErrors: false,
          logOversizedItems: false,
          validateStructure: true,
        });
        ext.tokenizer.write(payload.subarray(0, split));
        ext.tokenizer.write(payload.subarray(split));
        ext.tokenizer.end();
        expect(ext.getParseError()).toBeInstanceOf(Error);
        expect(ext.isComplete()).toBe(false);
      }
    }
  });

  it('accepts valid boundary sequences split across writes', () => {
    const decoder = new TextDecoder();
    for (const sequence of [
      [0xc2, 0x80],
      [0xdf, 0xbf],
      [0xe0, 0xa0, 0x80],
      [0xed, 0x9f, 0xbf],
      [0xf0, 0x90, 0x80, 0x80],
      [0xf4, 0x8f, 0xbf, 0xbf],
    ]) {
      const payload = withSequence(sequence);
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: false,
        validateStructure: true,
      });
      for (let offset = 0; offset < payload.byteLength; offset += 1) {
        ext.tokenizer.write(payload.subarray(offset, offset + 1));
      }
      ext.tokenizer.end();
      const expected = decoder.decode(Uint8Array.from(sequence));
      expect(ext.getParseError()).toBeNull();
      expect(ext.pending).toEqual([{ type: 'm', data: { text: expected } }]);
      expect(ext.isComplete()).toBe(true);
    }
  });

  it('continues UTF-8 state from the primary lexer into oversized item skipping', () => {
    const itemHeader = '{"pad":"';
    const asciiPadding = 'a'.repeat(
      MAX_SINGLE_ITEM_BYTES - encoder.encode(itemHeader).byteLength - 1
    );
    const payload = encoder.encode(
      `{"data":[${itemHeader}${asciiPadding}🚀${'b'.repeat(1024)}"},{"type":"ok"}]}`
    );
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    writePayloadBytes(ext, payload);

    expect(ext.getParseError()).toBeNull();
    expect(ext.getOversizedItemCount()).toBe(1);
    expect(ext.pending).toEqual([{ type: 'ok' }]);
    expect(ext.isComplete()).toBe(true);
  });

  it('rejects an invalid continuation byte split from its lead at the skip boundary', () => {
    const itemHeader = '{"pad":"';
    const asciiPadding = 'a'.repeat(
      MAX_SINGLE_ITEM_BYTES - encoder.encode(itemHeader).byteLength - 1
    );
    const payload = concatBytes(
      encoder.encode(`{"data":[${itemHeader}${asciiPadding}`),
      Uint8Array.from([0xf0, 0x80, 0x80, 0x80]),
      encoder.encode(`"},{"type":"ok"}]}`)
    );
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    writePayloadBytes(ext, payload);

    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.pending).toEqual([]);
  });

  it('validates each payload byte once during the primary lexer pass', () => {
    const text = 'a'.repeat(64 * 1024);
    const payload = encoder.encode(`{"data":[{"type":"m","data":{"text":"${text}"}}]}`);
    const counter = { reads: 0 };
    const filtered = wrapWithReadCount(payload, counter);
    const writeSpy = vi.spyOn(Tokenizer.prototype, 'write').mockImplementation(() => undefined);
    try {
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: false,
        validateStructure: true,
      });
      ext.tokenizer.write(filtered);
      expect(ext.getParseError()).toBeNull();
    } finally {
      writeSpy.mockRestore();
    }
    expect(counter.reads).toBeGreaterThanOrEqual(payload.byteLength);
    expect(counter.reads).toBeLessThan(payload.byteLength + 64);
  });

  it('records whole-item byte spans aligned with pending items', () => {
    const first = '{"type":"m","data":{"text":"a \\"quoted\\" é"}}';
    const oversized = `{"pad":"${'x'.repeat(MAX_SINGLE_ITEM_BYTES)}"}`;
    const second = '{"type":"m","data":{"text":"b"}}';
    const payload = encoder.encode(`{"data":[${first}, ${oversized}, 42, ${second}]}`);
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    writePayloadBytes(ext, payload);

    expect(ext.getParseError()).toBeNull();
    expect(ext.pending).toHaveLength(2);
    expect(ext.pendingItemByteLengths).toEqual([
      encoder.encode(first).byteLength,
      encoder.encode(second).byteLength,
    ]);
  });

  it('does not accumulate item byte spans in streaming mode', () => {
    const first = '{"type":"m","data":{"text":"a"}}';
    const second = '{"type":"m","data":{"text":"b"}}';
    const payload = encoder.encode(`{"data":[${first}, ${second}]}`);
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
    });
    writePayloadBytes(ext, payload);

    expect(ext.getParseError()).toBeNull();
    expect(ext.pending).toHaveLength(2);
    expect(ext.pendingItemByteLengths).toEqual([]);
  });
});

describe('createItemExtractor non-data string forwarding', () => {
  it('forwards only a bounded prefix of large non-data strings to the tokenizer', () => {
    const cases = [
      {
        payload: JSON.stringify({
          ['k'.repeat(4096)]: 'v'.repeat(4096),
          data: [{ type: 'small' }],
          nested: { ['n'.repeat(2048)]: 'w'.repeat(2048) },
        }),
        expectedPending: [{ type: 'small' }],
      },
      {
        payload: JSON.stringify('z'.repeat(8192)),
        expectedPending: [],
      },
    ];

    for (const { payload, expectedPending } of cases) {
      const writeSpy = vi.spyOn(Tokenizer.prototype, 'write');
      try {
        const ext = createItemExtractor('test-key', {
          logErrors: false,
          logOversizedItems: false,
          validateStructure: true,
        });
        writePayload(ext, payload);
        expect(ext.getParseError()).toBeNull();
        expect(ext.pending).toEqual(expectedPending);
        expect(ext.isComplete()).toBe(true);
      } finally {
        const forwarded = writeSpy.mock.calls.reduce(
          (sum, [slice]) => sum + (slice as Uint8Array).byteLength,
          0
        );
        writeSpy.mockRestore();
        expect(forwarded).toBeLessThan(1024);
      }
    }
  });

  it('stops forwarding at clean escape and UTF-8 boundaries across one-byte writes', () => {
    const keyRaw = `${'k'.repeat(125)}🚀${'k'.repeat(60)}`;
    const valueRaw = `${'v'.repeat(122)}\\u0064${'v'.repeat(60)}`;
    const payload = `{"${keyRaw}":"${valueRaw}","data":[{"type":"small","data":{"ok":true}}]}`;
    const bytes = encoder.encode(payload);
    const writeSpy = vi.spyOn(Tokenizer.prototype, 'write');
    try {
      const ext = createItemExtractor('test-key', {
        logErrors: false,
        logOversizedItems: false,
        validateStructure: true,
      });
      for (let offset = 0; offset < bytes.byteLength; offset += 1) {
        ext.tokenizer.write(bytes.subarray(offset, offset + 1));
      }
      ext.tokenizer.end();
      expect(ext.getParseError()).toBeNull();
      expect(ext.pending).toEqual([{ type: 'small', data: { ok: true } }]);
      expect(ext.isComplete()).toBe(true);
    } finally {
      const forwarded = writeSpy.mock.calls.reduce(
        (sum, [slice]) => sum + (slice as Uint8Array).byteLength,
        0
      );
      writeSpy.mockRestore();
      expect(forwarded).toBeLessThan(1024);
    }
  });

  it.each([
    {
      label: 'invalid escape sequence',
      bytes: encoder.encode(`{"${'k'.repeat(200)}\\q":1,"data":[]}`),
    },
    {
      label: 'unescaped control character',
      bytes: encoder.encode(`{"${'k'.repeat(200)}\n":1,"data":[]}`),
    },
    {
      label: 'invalid UTF-8 byte',
      bytes: concatBytes(
        encoder.encode(`{"${'k'.repeat(200)}`),
        Uint8Array.from([0xff]),
        encoder.encode('":1,"data":[]}')
      ),
    },
  ])('fails closed on a $label inside a skipped non-data string tail', ({ bytes }) => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
    });
    writePayloadBytes(ext, bytes);
    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.pending).toEqual([]);
    expect(ext.isComplete()).toBe(false);
  });

  it('stays incomplete and fails at EOF inside a skipped non-data string', () => {
    const ext = createItemExtractor('test-key', {
      logErrors: false,
      logOversizedItems: false,
      validateStructure: true,
    });
    ext.tokenizer.write(encoder.encode(`{"${'k'.repeat(300)}`));
    expect(ext.isComplete()).toBe(false);
    ext.tokenizer.end();
    expect(ext.getParseError()).toBeInstanceOf(Error);
    expect(ext.isComplete()).toBe(false);
  });
});
