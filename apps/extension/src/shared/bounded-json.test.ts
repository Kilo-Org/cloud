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

  it('serializes callable values with toJSON and omits callables without it', () => {
    const withToJSON = Object.assign(() => {}, {
      toJSON: (key: string) => ({ key }),
    });
    const withoutToJSON = () => {};

    expectPrefixesMatch(withToJSON);
    expectPrefixesMatch([withToJSON, withoutToJSON]);
    expectPrefixesMatch({ callable: withToJSON, omitted: withoutToJSON });
    expect(stringifyJsonBounded(withToJSON, 100)).toBe('{"key":""}');
    expect(stringifyJsonBounded(withoutToJSON, 100)).toBeUndefined();
  });

  it('unboxes genuine wrapper slots without consulting Symbol.toStringTag', () => {
    // oxlint-disable-next-line unicorn/new-for-builtins, eslint/no-new-wrappers -- genuine boxed wrappers are required to test wrapper-slot unboxing
    const boxedNumber = (value: number) => new Number(value);
    // oxlint-disable-next-line unicorn/new-for-builtins, eslint/no-new-wrappers -- genuine boxed wrappers are required to test wrapper-slot unboxing
    const boxedString = (value: string) => new String(value);
    // oxlint-disable-next-line unicorn/new-for-builtins, eslint/no-new-wrappers -- genuine boxed wrappers are required to test wrapper-slot unboxing
    const boxedBoolean = (value: boolean) => new Boolean(value);

    const taggedPlain = { [Symbol.toStringTag]: 'Number', value: 1 };
    const throwingTag = Object.defineProperty({}, Symbol.toStringTag, {
      get() {
        throw new Error('Symbol.toStringTag must not be read');
      },
    });
    const taggedNumber = Object.defineProperty(boxedNumber(5), Symbol.toStringTag, {
      value: 'String',
    });
    const taggedString = Object.defineProperty(boxedString('boxed'), Symbol.toStringTag, {
      value: 'Number',
    });
    const booleanWrapper = boxedBoolean(false);
    booleanWrapper.valueOf = () => true;
    const numberWithValueOf = boxedNumber(2);
    numberWithValueOf.valueOf = () => 7;
    const numberWithToPrimitive = boxedNumber(3);
    Object.defineProperty(numberWithToPrimitive, Symbol.toPrimitive, { value: () => 9 });
    const numberWithBigIntValueOf = boxedNumber(1);
    Object.defineProperty(numberWithBigIntValueOf, 'valueOf', { value: () => 1n });
    const numberWithBigIntToPrimitive = boxedNumber(1);
    Object.defineProperty(numberWithBigIntToPrimitive, Symbol.toPrimitive, { value: () => 1n });
    const stringWithToString = boxedString('old');
    stringWithToString.toString = () => 'new';
    const stringWithToPrimitive = boxedString('old');
    Object.defineProperty(stringWithToPrimitive, Symbol.toPrimitive, { value: () => 12 });

    const values: unknown[] = [
      taggedPlain,
      throwingTag,
      taggedNumber,
      taggedString,
      booleanWrapper,
      numberWithValueOf,
      numberWithToPrimitive,
      stringWithToString,
      stringWithToPrimitive,
      Number.prototype,
      String.prototype,
      Boolean.prototype,
      { list: [taggedString, throwingTag], nested: taggedNumber },
    ];

    for (const value of values) {
      expectPrefixesMatch(value);
    }
    expect(stringifyJsonBounded(taggedPlain, 100)).toBe('{"value":1}');
    expect(stringifyJsonBounded(taggedNumber, 100)).toBe('5');
    expect(stringifyJsonBounded(booleanWrapper, 100)).toBe('false');

    for (const value of [numberWithBigIntValueOf, numberWithBigIntToPrimitive]) {
      expect(() => JSON.stringify(value)).toThrow(TypeError);
      expect(() => stringifyJsonBounded(value, 100)).toThrow(TypeError);
    }
  });

  it('snapshots array length before iterating elements', () => {
    const makeArray = (): unknown[] => {
      const array: unknown[] = ['a', 'b', 'c'];
      Object.defineProperty(array, '0', {
        enumerable: true,
        get() {
          array.length = 1;
          return 'a';
        },
      });
      return array;
    };

    expect(JSON.stringify(makeArray())).toBe('["a",null,null]');
    expect(stringifyJsonBounded(makeArray(), 100)).toBe('["a",null,null]');
  });

  it('snapshots own enumerable keys without walking the prototype chain', () => {
    const inheritedProxy = new Proxy(
      { inherited: 'value' },
      {
        ownKeys() {
          throw new Error('prototype keys must not be enumerated');
        },
      }
    );
    const value = { own: 'value' };
    Object.setPrototypeOf(value, inheritedProxy);

    expectPrefixesMatch(value);
    expect(stringifyJsonBounded(value, 100)).toBe('{"own":"value"}');
  });

  it('throws TypeError for circular references and bigint values', () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;

    expect(() => stringifyJsonBounded(circular, 100)).toThrow(TypeError);
    expect(() => stringifyJsonBounded({ nested: 10n }, 100)).toThrow(TypeError);
  });

  it('checks the budget before resolving any object property', () => {
    let reads = 0;
    const value: Record<string, unknown> = {};
    Object.defineProperty(value, 'first', {
      enumerable: true,
      get() {
        reads += 1;
        return 'first';
      },
    });

    const omitted: Record<string, unknown> = {};
    Object.defineProperty(omitted, 'leadingOmitted', {
      enumerable: true,
      get(): undefined {
        reads += 1;
        return undefined;
      },
    });

    expect(serializeJsonBounded(value, 1)).toStrictEqual({ text: '{', truncated: true });
    expect(serializeJsonBounded(omitted, 1)).toStrictEqual({ text: '{', truncated: true });
    expect(reads).toBe(0);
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
