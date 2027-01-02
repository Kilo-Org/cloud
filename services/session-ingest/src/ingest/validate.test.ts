import { describe, expect, it, vi } from 'vitest';
import {
  jsonEscapedStringUtf8ByteLength,
  MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES,
} from '@kilocode/session-ingest-contracts';

import {
  INGEST_CHUNK_MAX_BYTES,
  INGEST_CHUNK_MAX_ITEMS,
  MAX_SINGLE_ITEM_BYTES,
} from '../util/ingest-limits';
import { MAX_JSON_NESTING_DEPTH } from './item-extractor';
import { serializedJsonUtf8ByteLength, validateAndParseIngestPayload } from './validate';

const encoder = new TextEncoder();

function validate(value: unknown) {
  return validateAndParseIngestPayload(encoder.encode(JSON.stringify(value)));
}

function expectedJsonEscapedBytes(value: string): number {
  return encoder.encode(JSON.stringify(value).slice(1, -1)).byteLength;
}

describe('jsonEscapedStringUtf8ByteLength', () => {
  it('matches JSON.stringify for isolated escape and code point boundaries', () => {
    const probes = [
      '',
      ...Array.from({ length: 0x80 }, (_, code) => String.fromCharCode(code)),
      '\u0080',
      '\u07ff',
      '\u0800',
      '\uffff',
      '\ud800',
      '\udbff',
      '\udc00',
      '\udfff',
      '\ud800\udc00',
      '\udbff\udfff',
      '\ud800a',
      'a\udc00',
      '\ud800\ud800',
      '\udc00\ud800',
    ];

    for (const probe of probes) {
      expect(jsonEscapedStringUtf8ByteLength(probe), `probe ${JSON.stringify(probe)}`).toBe(
        expectedJsonEscapedBytes(probe)
      );
    }
  });

  it('matches JSON.stringify for mixed escaped and multi-byte text', () => {
    const probes = [
      'quote"slash\\ back\b tab\t line\n form\f return\r nul\u0000 unit\u001f',
      'héllo 世界 😀🚀',
      'ключ\u0007',
      'a\ud800b\udfff c\ud83d\ude00d',
    ];

    for (const probe of probes) {
      expect(jsonEscapedStringUtf8ByteLength(probe)).toBe(expectedJsonEscapedBytes(probe));
    }
  });
});

describe('JSON value byte lengths', () => {
  it('matches JSON.stringify for scalar, array, and object data values', () => {
    const payloads: unknown[] = [
      null,
      true,
      false,
      0,
      -0,
      1,
      -1,
      12.5,
      1e21,
      1e-7,
      Number.MAX_VALUE,
      Number.MIN_VALUE,
      '',
      'plain',
      'héllo',
      'quote"slash\\',
      '😀🚀',
      '\ud800',
      [],
      [null],
      [1, 2, 3],
      [[1], [2, [3]]],
      {},
      { a: 1 },
      { a: 1, b: 'x', c: null, d: true, e: [1, 2] },
      { 'ключ\u0007': { '😀key': 'value' } },
      { nested: { deep: { unicode: 'é😀' } } },
      { b: 1, 2: 'two', 1: 'one' },
      { control: '\u0000\u001f\u007f\u2028\u2029' },
    ];
    const items = payloads.map((payload, index) => ({
      type: 'message',
      data: { id: `msg_${index}`, payload },
    }));

    const result = validate({ data: items });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const expected = items.map(item => encoder.encode(JSON.stringify(item)).byteLength);
    expect(result.validItemCount).toBe(items.length);
    expect(result.totalValidItemBytes).toBe(expected.reduce((sum, bytes) => sum + bytes, 0));
    expect(result.maxValidItemBytes).toBe(Math.max(...expected));
  });

  it('measures raw item spans when JSON numbers overflow to Infinity', () => {
    const itemJson =
      '{"type":"message","data":{"id":"msg_overflow","big":1e400,"neg":-1e400,"nested":[1e400]}}';
    const payload = encoder.encode(`{"data":[${itemJson}]}`);

    const result = validateAndParseIngestPayload(payload);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const [item] = result.items;
    expect(item).toBeDefined();
    if (item === undefined) return;

    expect(JSON.stringify(item.data)).toContain('"big":null');
    expect(result.totalValidItemBytes).toBe(encoder.encode(itemJson).byteLength);
    expect(result.maxValidItemBytes).toBe(encoder.encode(itemJson).byteLength);
  });

  it('computes byte lengths for deeply nested arrays and objects without stack overflow', () => {
    const depth = 15_000;
    let nestedArray: unknown = 1;
    let nestedObject: unknown = 1;
    for (let i = 0; i < depth; i += 1) {
      nestedArray = [nestedArray];
      nestedObject = { a: nestedObject };
    }

    expect(serializedJsonUtf8ByteLength(nestedArray)).toBe(depth * 2 + 1);
    expect(serializedJsonUtf8ByteLength(nestedObject)).toBe(depth * 6 + 1);
  });

  it('validates nested payloads up to the nesting limit and reports their serialized byte lengths', () => {
    // Envelope uses 3 levels: root object (1) -> data array (2) -> item object (3).
    const arrayDepth = MAX_JSON_NESTING_DEPTH - 4;
    const objectDepth = MAX_JSON_NESTING_DEPTH - 3;
    const nestedArrayJson = `{"nested":${'['.repeat(arrayDepth)}1${']'.repeat(arrayDepth)}}`;
    const nestedObjectJson = `${'{"a":'.repeat(objectDepth)}1${'}'.repeat(objectDepth)}`;
    const payload = encoder.encode(
      `{"data":[{"type":"session","data":${nestedArrayJson}},{"type":"session","data":${nestedObjectJson}}]}`
    );

    const result = validateAndParseIngestPayload(payload);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const item1Json = `{"type":"session","data":${nestedArrayJson}}`;
    const item2Json = `{"type":"session","data":${nestedObjectJson}}`;
    const expectedArrayBytes = encoder.encode(item1Json).byteLength;
    const expectedObjectBytes = encoder.encode(item2Json).byteLength;
    expect(result.validItemCount).toBe(2);
    expect(result.totalValidItemBytes).toBe(expectedArrayBytes + expectedObjectBytes);
    expect(result.maxValidItemBytes).toBe(Math.max(expectedArrayBytes, expectedObjectBytes));
  });
});

describe('validateAndParseIngestPayload', () => {
  it('returns parsed valid items and their raw item sizes', () => {
    const items = [
      { type: 'session', data: { title: 'Hello' } },
      { type: 'message', data: { id: 'msg_1', text: 'hi' } },
    ];

    expect(validate({ data: items })).toEqual({
      ok: true,
      items,
      dataArray: 'present',
      uniqueDataArray: true,
      validItemCount: 2,
      skippedItemCount: 0,
      skippedItemTypes: [],
      skippedItemReasons: [],
      totalValidItemBytes:
        encoder.encode(JSON.stringify(items[0])).byteLength +
        encoder.encode(JSON.stringify(items[1])).byteLength,
      maxValidItemBytes: encoder.encode(JSON.stringify(items[1])).byteLength,
    });
  });

  it('measures raw whole-item spans for escaped and multi-byte data', () => {
    const items = [
      {
        type: 'message',
        data: {
          id: 'msg_escapes',
          text: 'quote"slash\\ back\b tab\t line\n form\f return\r nul\u0000 unit\u001f',
          del: 'del\u007f',
          separators: 'sep\u2028\u2029',
          nested: { array: [null, true, false, 0, -12.5, 1e21, '', 'x'] },
        },
      },
      {
        type: 'message',
        data: {
          id: 'msg_unicode',
          latin: 'héllo',
          cjk: '世界',
          emoji: '😀🚀',
          boundaries: '\u007f\u0080\u07ff\u0800\uffff',
          'ключ\u0007': { '😀key': 'value' },
        },
      },
      {
        type: 'message',
        data: { id: 'msg_surrogates', lone: 'a\ud800b\udfff' + 'c\ud83d\ude00d' },
      },
      {
        type: 'agent_notification',
        data: { id: 'notif_1', message: '  trimmed message  ' },
      },
      {
        type: 'model',
        data: [{ id: '  model_1  ', extra: { unicode: 'é😀' } }],
      },
      {
        type: 'session_close',
        data: {
          reason: 'completed',
          turnId: 123,
          requestedModel: { providerID: 'provider', modelID: 'bad\u0001' },
          isAuto: 'yes',
          continuationIds: ['not/valid'],
        },
      },
    ];

    const result = validate({ data: items });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const expected = items.map(item => encoder.encode(JSON.stringify(item)).byteLength);
    expect(result.validItemCount).toBe(items.length);
    expect(result.totalValidItemBytes).toBe(expected.reduce((sum, bytes) => sum + bytes, 0));
    expect(result.maxValidItemBytes).toBe(Math.max(...expected));
  });

  it('measures items from lexer spans without traversing parsed values again', () => {
    const nested = Object.fromEntries(
      Array.from({ length: 128 }, (_, index) => [
        `key_${index}`,
        { text: `value ${index}`, flag: index % 2 === 0 },
      ])
    );
    const items = [
      {
        type: 'message',
        data: {
          id: 'msg_work_1',
          content: 'escaped "text" with \\ slash and héllo 😀',
          nested,
        },
      },
      { type: 'message', data: { id: 'msg_work_2', content: 'plain' } },
    ];
    const payload = encoder.encode(JSON.stringify({ data: items }));
    // Warm schemas before measuring serialization traversal work.
    expect(validateAndParseIngestPayload(payload).ok).toBe(true);

    const hasOwnSpy = vi.spyOn(Object, 'hasOwn');
    let objectKeyVisits = 0;
    let result: ReturnType<typeof validateAndParseIngestPayload> | undefined;
    try {
      result = validateAndParseIngestPayload(payload);
      objectKeyVisits = hasOwnSpy.mock.calls.length;
    } finally {
      hasOwnSpy.mockRestore();
    }

    expect(result?.ok).toBe(true);
    if (result?.ok !== true) return;
    // Traversing all nested object keys with serializedJsonUtf8ByteLength would
    // visit well over 256 keys; raw lexer spans visit none of them.
    expect(objectKeyVisits).toBeLessThan(64);
    const expected = items.map(item => encoder.encode(JSON.stringify(item)).byteLength);
    expect(result.totalValidItemBytes).toBe(expected.reduce((sum, bytes) => sum + bytes, 0));
    expect(result.maxValidItemBytes).toBe(Math.max(...expected));
  });

  it('rejects payloads that exceed the maximum JSON nesting depth', () => {
    const tooDeep = `{"data":[{"type":"session","data":{"v":${'['.repeat(65)}1${']'.repeat(65)}}}]}`;
    expect(validateAndParseIngestPayload(encoder.encode(tooDeep))).toEqual({
      ok: false,
      error: 'malformed_json',
    });
  });

  it('does not serialize with JSON.stringify or encode with TextEncoder while validating', () => {
    const payload = encoder.encode(
      JSON.stringify({
        data: [
          { type: 'message', data: { id: 'msg_1', text: 'héllo "world" 😀' } },
          { type: 'session', data: { nested: [1, true, null, { key: 'value' }] } },
        ],
      })
    );
    // Zod compiles each object shape parser on first use, which serializes the
    // shape's keys. Warm the schemas before spying so the check measures only
    // validation work and does not depend on test order.
    expect(validateAndParseIngestPayload(payload).ok).toBe(true);

    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
    let stringifyCalls = 0;
    let encodeCalls = 0;
    let ok = false;
    try {
      const result = validateAndParseIngestPayload(payload);
      stringifyCalls = stringifySpy.mock.calls.length;
      encodeCalls = encodeSpy.mock.calls.length;
      ok = result.ok;
    } finally {
      stringifySpy.mockRestore();
      encodeSpy.mockRestore();
    }

    expect(ok).toBe(true);
    expect(stringifyCalls).toBe(0);
    expect(encodeCalls).toBe(0);
  });

  it.each([
    [
      'valid prefix with malformed tail',
      '{"data":[{"type":"message","data":{"id":"msg_1"}},broken',
    ],
    ['truncated body', '{"data":[{"type":"message","data":{"id":"msg_1"}}'],
  ])('rejects %s', (_name, body) => {
    expect(validateAndParseIngestPayload(encoder.encode(body))).toEqual({
      ok: false,
      error: 'malformed_json',
    });
  });

  it.each(['', '   ', '{]', '[}', '{}{}', '{"data":[]} null'])(
    'rejects structurally invalid JSON %j',
    body => {
      expect(validateAndParseIngestPayload(encoder.encode(body))).toEqual({
        ok: false,
        error: 'malformed_json',
      });
    }
  );

  it.each([
    ['missing', {}, 'missing'],
    ['wrong-shaped', { data: {} }, 'wrong_type'],
    ['empty', { data: [] }, 'present'],
  ] as const)('distinguishes %s data arrays', (_name, payload, dataArray) => {
    expect(validate(payload)).toEqual({
      ok: true,
      items: [],
      dataArray,
      uniqueDataArray: dataArray === 'present',
      validItemCount: 0,
      skippedItemCount: 0,
      skippedItemTypes: [],
      skippedItemReasons: [],
      totalValidItemBytes: 0,
      maxValidItemBytes: 0,
    });
  });

  it('skips invalid items without charging count or byte budgets', () => {
    const validItem = { type: 'message', data: { id: 'msg_valid' } };
    const result = validate({
      data: [
        validItem,
        { type: 'message', data: {} },
        { type: 'unknown', data: { content: 'x'.repeat(1000) } },
      ],
    });

    expect(result).toMatchObject({
      ok: true,
      items: [validItem],
      validItemCount: 1,
      skippedItemCount: 2,
      totalValidItemBytes: encoder.encode(JSON.stringify(validItem)).byteLength,
    });
  });

  it('skips a message whose id does not satisfy the cursor id contract', () => {
    const validItem = { type: 'message', data: { id: 'msg_valid' } };
    const result = validate({
      data: [
        validItem,
        {
          type: 'message',
          data: { id: `msg${'"'.repeat(MAX_KILO_SDK_MESSAGES_CURSOR_ID_BYTES)}` },
        },
        { type: 'message', data: { id: 'not_a_message_id' } },
      ],
    });

    expect(result).toMatchObject({
      ok: true,
      items: [validItem],
      validItemCount: 1,
      skippedItemCount: 2,
    });
  });

  it('keeps a scheduled session_status item instead of dropping it', () => {
    const scheduledItem = {
      type: 'session_status',
      data: { status: 'scheduled', scheduledAt: '2026-09-24T09:00:00.000Z' },
    };

    expect(validate({ data: [scheduledItem] })).toMatchObject({
      ok: true,
      items: [scheduledItem],
      validItemCount: 1,
      skippedItemCount: 0,
    });
  });

  it('keeps a session_status item with an unrecognized status', () => {
    const futureItem = { type: 'session_status', data: { status: 'some-future-status' } };

    expect(validate({ data: [futureItem] })).toMatchObject({
      ok: true,
      items: [futureItem],
      validItemCount: 1,
      skippedItemCount: 0,
    });
  });

  it('counts non-object data array entries as skipped', () => {
    expect(
      validate({
        data: [null, 42, 'invalid', true, [], { type: 'message', data: { id: 'msg_valid' } }],
      })
    ).toMatchObject({
      ok: true,
      validItemCount: 1,
      skippedItemCount: 5,
      skippedItemTypes: ['non_object_item'],
    });
  });

  it('accepts a superseded session_close item', () => {
    expect(
      validate({ data: [{ type: 'session_close', data: { reason: 'superseded' } }] })
    ).toMatchObject({
      ok: true,
      validItemCount: 1,
      skippedItemCount: 0,
      skippedItemTypes: [],
    });
  });

  it('reports the type and issue code of a skipped item', () => {
    const result = validate({
      data: [
        { type: 'session_close', data: { reason: 'cancelled' } },
        { type: 'message', data: { id: 'msg_valid' } },
      ],
    });

    expect(result).toMatchObject({
      ok: true,
      validItemCount: 1,
      skippedItemCount: 1,
      skippedItemTypes: ['session_close'],
      skippedItemReasons: ['invalid_value'],
    });
  });

  it('never copies an unrecognized item type into the diagnostics', () => {
    const privateValue = 'user@example.com';
    const result = validate({
      data: [
        { type: privateValue, data: {} },
        { type: `${privateValue}-${'x'.repeat(200)}`, data: {} },
        { type: 'message', data: { id: 'msg_valid' } },
      ],
    });

    expect(result).toMatchObject({
      ok: true,
      validItemCount: 1,
      skippedItemCount: 2,
      skippedItemTypes: ['unknown'],
      skippedItemReasons: ['invalid_union'],
    });
    expect(JSON.stringify(result)).not.toContain(privateValue);
  });

  it('counts only valid items when raw item count exceeds the RPC item budget', () => {
    const validItems = Array.from({ length: INGEST_CHUNK_MAX_ITEMS }, (_, index) => ({
      type: 'message',
      data: { id: `msg_${index}` },
    }));
    const result = validate({ data: [{ type: 'message', data: {} }, ...validItems] });

    expect(result).toMatchObject({
      ok: true,
      validItemCount: INGEST_CHUNK_MAX_ITEMS,
      skippedItemCount: 1,
    });
  });

  it('reports more than one RPC chunk worth of valid items', () => {
    const items = Array.from({ length: INGEST_CHUNK_MAX_ITEMS + 1 }, (_, index) => ({
      type: 'message',
      data: { id: `msg_${index}` },
    }));

    expect(validate({ data: items })).toMatchObject({
      ok: true,
      validItemCount: INGEST_CHUNK_MAX_ITEMS + 1,
      skippedItemCount: 0,
    });
  });

  it('reports a large valid item using its raw item span', () => {
    const data = { id: 'msg_large', content: 'x'.repeat(2 * 1024 * 1024) };
    const itemBytes = encoder.encode(JSON.stringify({ type: 'message', data })).byteLength;

    expect(validate({ data: [{ type: 'message', data }] })).toMatchObject({
      ok: true,
      validItemCount: 1,
      totalValidItemBytes: itemBytes,
      maxValidItemBytes: itemBytes,
    });
  });

  it('reports parser-skipped oversized items as ineligible', () => {
    const result = validate({
      data: [
        { type: 'message', data: { id: 'msg_huge', content: 'x'.repeat(MAX_SINGLE_ITEM_BYTES) } },
      ],
    });

    expect(result).toMatchObject({
      ok: true,
      validItemCount: 0,
      skippedItemCount: 1,
      maxValidItemBytes: MAX_SINGLE_ITEM_BYTES + 1,
    });
  }, 30_000);

  it.each([
    ['at', INGEST_CHUNK_MAX_BYTES],
    ['over', INGEST_CHUNK_MAX_BYTES + 1],
  ])('reports valid-item raw totals %s the RPC byte budget', (_name, expectedBytes) => {
    const prefix = encoder.encode(
      JSON.stringify({ type: 'message', data: { id: 'msg_boundary', content: '' } })
    ).byteLength;
    const data = { id: 'msg_boundary', content: 'x'.repeat(expectedBytes - prefix) };

    expect(validate({ data: [{ type: 'message', data }] })).toMatchObject({
      ok: true,
      validItemCount: 1,
      totalValidItemBytes: expectedBytes,
      maxValidItemBytes: expectedBytes,
    });
  });
});
