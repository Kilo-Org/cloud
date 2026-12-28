import { boundedJsonObject } from './bounded-json-object';

function encode(value: unknown, times: number): unknown {
  let encoded = value;
  for (let count = 0; count < times; count++) encoded = JSON.stringify(encoded);
  return encoded;
}

describe('boundedJsonObject', () => {
  it('refuses an oversized payload without decoding its strings', () => {
    const schema = boundedJsonObject({ maxBytes: 64, maxDepth: 32 });
    const value = { log: encode('x'.repeat(64), 5) };
    const parse = jest.spyOn(JSON, 'parse');
    try {
      const result = schema.safeParse(value);
      expect(parse).not.toHaveBeenCalled();
      expect(result.error?.issues.map(issue => issue.message)).toEqual([
        'JSON must be at most 64 bytes',
      ]);
    } finally {
      parse.mockRestore();
    }
  });

  it('refuses strings encoded past the depth limit, even around a scalar', () => {
    const schema = boundedJsonObject({ maxBytes: 1024, maxDepth: 3 });
    expect(schema.safeParse({ value: encode('x', 2) }).success).toBe(true);
    expect(schema.safeParse({ value: encode('x', 3) }).success).toBe(false);
  });

  it('accepts plain scalars at the deepest allowed level', () => {
    const schema = boundedJsonObject({ maxBytes: 1024, maxDepth: 1 });
    expect(schema.safeParse({ text: 'plain', number: '12', empty: 'null' }).success).toBe(true);
    expect(schema.safeParse({ nested: {} }).success).toBe(false);
  });

  it('refuses nesting too deep to serialize instead of throwing', () => {
    let nested: unknown = [];
    for (let depth = 0; depth < 200_000; depth++) nested = [nested];
    const schema = boundedJsonObject({ maxBytes: 1024 * 1024, maxDepth: 32 });
    expect(schema.safeParse({ nested }).success).toBe(false);
  });
});
