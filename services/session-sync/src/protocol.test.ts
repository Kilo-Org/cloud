import { describe, expect, it } from 'vitest';

import { batchRequestSchema, encodeInlineValue, LIMITS, utf8Bytes, type Json } from './protocol';

function trackedValue(value: Record<string, Json>, onSerialize: () => void): Record<string, Json> {
  Object.defineProperty(value, 'toJSON', {
    enumerable: false,
    value: () => {
      onSerialize();
      return value;
    },
  });
  return value;
}

describe('utf8Bytes', () => {
  it('matches TextEncoder byte lengths for ASCII, multibyte text, and surrogates', () => {
    const samples = [
      '',
      'hello',
      'é',
      '€',
      '😀',
      '中文',
      '\u0000',
      'a\uD800b',
      '\uDC00',
      'a\uD83D\uDE00b',
      '\uD800\uD800\uDC00',
      'x'.repeat(257) + '😀é€',
    ];
    for (const sample of samples) {
      expect(utf8Bytes(sample)).toBe(new TextEncoder().encode(sample).byteLength);
    }
  });

  it('matches TextEncoder across deterministic code-unit ranges', () => {
    let seed = 0x12345678;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let iteration = 0; iteration < 64; iteration++) {
      let sample = '';
      for (let index = 0; index < 128; index++) {
        sample += String.fromCharCode(next() & 0xffff);
      }
      expect(utf8Bytes(sample)).toBe(new TextEncoder().encode(sample).byteLength);
    }
  });
});

describe('inline value encoding', () => {
  it('serializes and measures each parsed inline change once across validation and apply', () => {
    const plain: Record<string, Json> = { text: '😀é中文'.repeat(24), nested: [1, true, null] };
    let serializations = 0;
    const value = trackedValue(plain, () => {
      serializations++;
    });
    const parsed = batchRequestSchema.parse({
      version: 1,
      sourceID: '00000000-0000-4000-8000-000000000001',
      batchID: '00000000-0000-4000-8000-000000000002',
      after: 0,
      through: 1,
      changes: [{ op: 'put', kind: 'message', id: 'm1', value }],
    });
    expect(serializations).toBe(1);

    const change = parsed.changes[0]!;
    if (change.op !== 'put' || !('value' in change)) throw new Error('Missing inline change');
    const encoding = encodeInlineValue(change, change.value);
    expect(serializations).toBe(1);
    expect(encoding.value).toBe(JSON.stringify(plain));
    expect(encoding.bytes).toBe(utf8Bytes(JSON.stringify(plain)));
  });

  it('caches unparsed inline changes lazily and keeps byte limits exact', () => {
    const filler = 'a'.repeat(LIMITS.inlineBytes - 11);
    const plain: Record<string, Json> = { text: filler };
    const atLimit: Json = { text: filler };
    const oversizedValue: Json = { text: `${filler}a` };
    let serializations = 0;
    const direct = { op: 'put' as const, kind: 'message' as const, id: 'm1' };
    const first = encodeInlineValue(
      direct,
      trackedValue(plain, () => serializations++)
    );
    const second = encodeInlineValue(direct, plain);
    expect(serializations).toBe(1);
    expect(first).toBe(second);
    expect(first.bytes).toBe(LIMITS.inlineBytes);

    let replacementSerializations = 0;
    const replacementText = JSON.stringify({ text: `${filler}a` });
    const replacementPlain: Record<string, Json> = { text: `${filler}a` };
    const replacement = trackedValue(replacementPlain, () => replacementSerializations++);
    const third = encodeInlineValue(direct, replacement);
    expect(replacementSerializations).toBe(1);
    expect(third).not.toBe(first);
    expect(third.value).toBe(replacementText);
    expect(third.bytes).toBe(LIMITS.inlineBytes + 1);
    expect(encodeInlineValue(direct, replacement)).toBe(third);
    expect(replacementSerializations).toBe(1);

    const valid = batchRequestSchema.safeParse({
      version: 1,
      sourceID: '00000000-0000-4000-8000-000000000001',
      batchID: '00000000-0000-4000-8000-000000000002',
      after: 0,
      through: 1,
      changes: [{ op: 'put', kind: 'message', id: 'm1', value: atLimit }],
    });
    expect(valid.success).toBe(true);

    const oversized = batchRequestSchema.safeParse({
      version: 1,
      sourceID: '00000000-0000-4000-8000-000000000001',
      batchID: '00000000-0000-4000-8000-000000000002',
      after: 0,
      through: 1,
      changes: [{ op: 'put', kind: 'message', id: 'm1', value: oversizedValue }],
    });
    expect(oversized.success).toBe(false);
    if (!oversized.success) {
      const paths = oversized.error.issues.map(issue => issue.path.join('.'));
      expect(paths).toContain('changes.0.value');
    }
  });
});
