import { describe, expect, it } from 'vitest';
import { serializeJsonBounded, stringifyJsonBounded } from './bounded-json';

const expectPrefixesMatch = (value: unknown, extraChars = 2): void => {
  const full = JSON.stringify(value);
  const limit = (full?.length ?? 0) + extraChars;

  for (let maxChars = 0; maxChars <= limit; maxChars += 1) {
    expect(stringifyJsonBounded(value, maxChars)).toBe(full?.slice(0, maxChars));
  }
};

describe('bounded JSON serialization', () => {
  it('matches JSON.stringify prefixes at every UTF-16 boundary', () => {
    const sparse: unknown[] = [];
    sparse[2] = 'value';
    sparse[4] = undefined;

    const values: unknown[] = [
      null,
      true,
      false,
      0,
      -0,
      1.25,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '',
      'plain text',
      'quote " slash \\ control \b\t\n\f\r\u0000\u001F',
      'surrogate pair 😀 and lone \uD800 and \uDFFF',
      [1, 'two', null, { nested: ['x', undefined] }],
      sparse,
      {
        alpha: 1,
        beta: undefined,
        delta: Symbol('omitted'),
        epsilon: { zeta: 'g' },
        gamma: () => 'omitted',
      },
      undefined,
      Symbol('root'),
      () => 'root',
    ];

    for (const value of values) {
      expectPrefixesMatch(value);
    }
    expect(stringifyJsonBounded(null, 4)).toBe('null');
  });

  it('splits surrogate pairs at the exact requested code unit', () => {
    const value = 'a😀b';
    const full = JSON.stringify(value);
    expect(full?.length).toBe(6);
    expect(stringifyJsonBounded(value, 3)).toBe(full?.slice(0, 3));
    expect(stringifyJsonBounded(value, 3)).toBe('"a\uD83D');
  });

  it('applies toJSON and boxed primitive conversion like JSON.stringify', () => {
    const calls: string[] = [];
    const withToJSON = {
      toJSON(key: string) {
        calls.push(key);
        return { key, value: 'converted' };
      },
    };
    const boxedValues: unknown[] = [
      withToJSON,
      { nested: withToJSON },
      new Object(42),
      new Object('boxed "string"'),
      new Object(false),
      new Date('2025-01-02T03:04:05.000Z'),
    ];

    for (const value of boxedValues) {
      expectPrefixesMatch(value);
    }

    expect(calls).toContain('');
    expect(calls).toContain('nested');

    expect(() => stringifyJsonBounded(new Object(10n), 100)).toThrow(TypeError);
    expect(() => JSON.stringify(new Object(10n))).toThrow(TypeError);
  });

  it('throws TypeError for circular references and bigint values', () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;

    expect(() => stringifyJsonBounded(circular, 100)).toThrow(TypeError);
    expect(() => stringifyJsonBounded({ nested: 10n }, 100)).toThrow(TypeError);
  });

  it('stops traversing once the output budget is exceeded', () => {
    let lateRead = false;
    const value: Record<string, unknown> = { first: 'x'.repeat(500) };
    Object.defineProperty(value, 'late', {
      enumerable: true,
      get() {
        lateRead = true;
        return 'late';
      },
    });

    const result = serializeJsonBounded(value, 50);

    expect(result.truncated).toBe(true);
    expect(result.text).toBe(JSON.stringify({ first: 'x'.repeat(500) }).slice(0, 50));
    expect(lateRead).toBe(false);
  });
});
