import { beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetCallResults, mcpCallResultOf, rememberCallResult } from './remote-mcp-call-results';

/**
 * The answers kept for the rows that draw them: the newest is what a row asks
 * for, and nothing keeps a server's payload after its row is long gone.
 */

const answered = (callId: string, text: string) => ({
  tool: 'chart',
  callId,
  content: [{ type: 'text' as const, text }],
  structuredContent: undefined,
});

beforeEach(() => {
  forgetCallResults();
});

describe('the answers kept for a view', () => {
  it('keeps what a row asks for and drops the rest', () => {
    rememberCallResult(answered('call_1', 'one'));
    rememberCallResult(answered('call_2', 'two'));

    expect(mcpCallResultOf('call_2')?.callId).toBe('call_2');
    expect(mcpCallResultOf('call_1')?.callId).toBe('call_1');

    forgetCallResults();
    expect(mcpCallResultOf('call_1')).toBeUndefined();
  });

  it('keeps the newest answers, not an unbounded history', () => {
    for (let index = 0; index < 60; index += 1) {
      rememberCallResult(answered(`call_${String(index)}`, 'answer'));
    }

    expect(mcpCallResultOf('call_59')).toBeDefined();
    expect(mcpCallResultOf('call_0')).toBeUndefined();
  });

  it('keeps what fits and drops the oldest, so the size bound holds', () => {
    rememberCallResult(answered('call_old', 'x'.repeat(900_000)));
    rememberCallResult(answered('call_new', 'y'.repeat(900_000)));

    expect(mcpCallResultOf('call_new')).toBeDefined();
    expect(mcpCallResultOf('call_old')).toBeUndefined();
  });

  it('does not keep an answer that is over the bound on its own', () => {
    rememberCallResult(answered('call_kept', 'small'));
    rememberCallResult(answered('call_huge', 'x'.repeat(1_200_000)));

    expect(mcpCallResultOf('call_huge')).toBeUndefined();
    expect(mcpCallResultOf('call_kept')).toBeDefined();
  });

  it('keeps an answer whose serialized length is exactly the bound and drops one character more', () => {
    const exactId = 'call_exact';
    const exactBase = JSON.stringify(answered(exactId, '')).length;
    const exact = answered(exactId, 'x'.repeat(1_000_000 - exactBase));
    expect(JSON.stringify(exact).length).toBe(1_000_000);

    const overId = 'call_over_';
    const overBase = JSON.stringify(answered(overId, '')).length;
    const over = answered(overId, 'x'.repeat(1_000_001 - overBase));
    expect(JSON.stringify(over).length).toBe(1_000_001);

    rememberCallResult(exact);
    rememberCallResult(over);

    expect(mcpCallResultOf(exactId)).toBe(exact);
    expect(mcpCallResultOf(overId)).toBeUndefined();
  });

  it('drops an answer that fits raw but exceeds the bound once escaped', () => {
    const raw = '"'.repeat(600_000);
    expect(raw.length).toBeLessThan(1_000_000);

    rememberCallResult(answered('call_escaped', raw));

    expect(mcpCallResultOf('call_escaped')).toBeUndefined();
  });

  it('keeps an answer with many omitted properties that fits', () => {
    const structuredContent: Record<string, unknown> = { text: 'small' };
    for (let index = 0; index < 20_000; index += 1) {
      structuredContent[`${'u'.repeat(80)}_${String(index)}`] = undefined;
    }
    const answer = { ...answered('call_omitted', 'small'), structuredContent };

    rememberCallResult(answer);

    expect(mcpCallResultOf('call_omitted')).toBe(answer);
  });

  it('stops reading an answer once its lower bound is over the cap', () => {
    let readLater = false;
    const later: { type: 'text'; text: string } = { type: 'text', text: '' };
    Object.defineProperty(later, 'text', {
      enumerable: true,
      get() {
        readLater = true;
        return 'small';
      },
    });
    const answer = {
      ...answered('call_early', 'x'.repeat(1_200_000)),
      content: [{ type: 'text' as const, text: 'x'.repeat(1_200_000) }, later],
    };

    rememberCallResult(answer);

    expect(mcpCallResultOf('call_early')).toBeUndefined();
    expect(readLater).toBe(false);
  });

  it('stops reading subsequent object properties once the cap is exceeded', () => {
    let readLater = false;
    const structuredContent: Record<string, unknown> = {
      first: 'x'.repeat(1_200_000),
    };
    Object.defineProperty(structuredContent, 'later', {
      enumerable: true,
      get() {
        readLater = true;
        return 1;
      },
    });
    const answer = {
      ...answered('call_early_object', 'small'),
      structuredContent,
    };

    rememberCallResult(answer);

    expect(mcpCallResultOf('call_early_object')).toBeUndefined();
    expect(readLater).toBe(false);
  });

  it('measures every JSON form to the same length as JSON.stringify', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    const boxedNumberConversion = new Object(1);
    Object.defineProperty(boxedNumberConversion, Symbol.toPrimitive, { value: () => 123456 });
    const boxedStringConversion = new Object('a');
    Object.defineProperty(boxedStringConversion, Symbol.toPrimitive, {
      value: () => '1234567890',
    });
    const cases: Record<string, unknown> = {
      escapes: {
        quotes: '"\\',
        controls: '\u0000\u0008\u0009\u000A\u000B\u000C\u000D\u001F',
        separators: '\u2028\u2029',
      },
      surrogates: {
        loneHigh: '\uD800',
        loneLow: '\uDC00',
        pair: '\uD83D\uDE00',
        mixed: 'a\uD800\uD83D\uDE00\uDC00z',
      },
      numbers: {
        nan: Number.NaN,
        infinity: Number.POSITIVE_INFINITY,
        negativeInfinity: Number.NEGATIVE_INFINITY,
        negativeZero: -0,
        large: 1e21,
        small: 1e-7,
      },
      omitted: { undef: undefined, fn: () => 1, sym: Symbol('x'), keep: 1 },
      arrays: (() => {
        const flattened: unknown[] = [];
        flattened[0] = 1;
        flattened[2] = undefined;
        flattened[3] = () => 1;
        flattened[4] = Symbol('x');
        flattened[5] = null;
        flattened[6] = [2, 3];
        return flattened;
      })(),
      arraysAfterObject: [{ a: 1 }, 0, { b: 2 }, undefined, null],
      boxed: {
        number: new Object(42),
        numberPrototype: Number.prototype,
        numberPlainProto: Object.setPrototypeOf(new Object(1), Object.prototype),
        numberConversion: boxedNumberConversion,
        string: new Object('a"b'),
        stringPrototype: String.prototype,
        stringConversion: boxedStringConversion,
        boolean: new Object(true),
        booleanPrototype: Boolean.prototype,
      },
      toJSON: {
        payload: { toJSON: (key: string) => ({ key, value: 'v' }) },
        list: [{ toJSON: (key: string) => `${key}!` }],
        fn: Object.assign(() => 1, { toJSON: () => 'function value' }),
      },
      weirdKeys: {
        '"\\\n\u0000': 1,
        '\uD800': 2,
        '\uD83D\uDE00': 3,
      },
      nested: { emptyObject: {}, emptyArray: [], deep: { a: [{ b: true }] } },
    };

    for (const [name, value] of Object.entries(cases)) {
      const id = `call_${name}`;
      const overId = `${id}_over`;
      const build = (filler: string) => ({ payload: value, filler });
      const base = JSON.stringify({
        ...answered(id, 'small'),
        structuredContent: build(''),
      }).length;
      const overBase = JSON.stringify({
        ...answered(overId, 'small'),
        structuredContent: build(''),
      }).length;
      const exact = {
        ...answered(id, 'small'),
        structuredContent: build('x'.repeat(1_000_000 - base)),
      };
      const over = {
        ...answered(overId, 'small'),
        structuredContent: build('x'.repeat(1_000_001 - overBase)),
      };
      expect(JSON.stringify(exact).length).toBe(1_000_000);
      expect(JSON.stringify(over).length).toBe(1_000_001);

      rememberCallResult(exact);
      rememberCallResult(over);

      expect(mcpCallResultOf(id)).toBe(exact);
      expect(mcpCallResultOf(overId)).toBeUndefined();
      forgetCallResults();
    }
  });

  it('matches JSON.stringify for boxed conversions and ignores Symbol.toStringTag', () => {
    const expanded = new Object('a');
    Object.defineProperty(expanded, Symbol.toPrimitive, {
      value: () => 'x'.repeat(1_200_000),
    });
    let tagRead = false;
    const spoofed: Record<PropertyKey, unknown> = { data: 'y'.repeat(1_200_000) };
    Object.defineProperty(spoofed, Symbol.toStringTag, {
      enumerable: true,
      get() {
        tagRead = true;
        return 'Number';
      },
    });

    rememberCallResult({
      ...answered('call_expanded', 'small'),
      structuredContent: { expanded },
    });
    rememberCallResult({
      ...answered('call_spoofed', 'small'),
      structuredContent: spoofed,
    });

    expect(mcpCallResultOf('call_expanded')).toBeUndefined();
    expect(mcpCallResultOf('call_spoofed')).toBeUndefined();
    expect(tagRead).toBe(false);
  });

  it('keeps unmeasurable answers and bounds them by the answer count', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    const throwingGetter = {};
    Object.defineProperty(throwingGetter, 'value', {
      enumerable: true,
      get() {
        throw new Error('unreadable');
      },
    });
    const throwingToJSON = {
      toJSON() {
        throw new Error('unreadable');
      },
    };
    const unmeasurable = [cyclic, { big: 1n }, throwingGetter, throwingToJSON];
    const boxedBigInt = new Object(1n);
    expect(() => JSON.stringify(boxedBigInt)).toThrow();

    rememberCallResult({
      ...answered('call_cycle', 'small'),
      structuredContent: unmeasurable[0],
    });
    rememberCallResult({
      ...answered('call_bigint', 'small'),
      structuredContent: unmeasurable[1],
    });
    rememberCallResult({
      ...answered('call_getter', 'small'),
      structuredContent: unmeasurable[2],
    });
    rememberCallResult({
      ...answered('call_to_json', 'small'),
      structuredContent: unmeasurable[3],
    });
    rememberCallResult({
      ...answered('call_boxed_bigint', 'small'),
      structuredContent: { boxedBigInt },
    });
    expect(mcpCallResultOf('call_cycle')).toBeDefined();
    expect(mcpCallResultOf('call_bigint')).toBeDefined();
    expect(mcpCallResultOf('call_getter')).toBeDefined();
    expect(mcpCallResultOf('call_to_json')).toBeDefined();
    expect(mcpCallResultOf('call_boxed_bigint')).toBeDefined();

    for (let index = 0; index < 60; index += 1) {
      rememberCallResult({
        ...answered(`call_unmeasurable_${String(index)}`, 'small'),
        structuredContent: unmeasurable[0],
      });
    }
    expect(mcpCallResultOf('call_unmeasurable_59')).toBeDefined();
    expect(mcpCallResultOf('call_unmeasurable_0')).toBeUndefined();
  });

  it('counts an answer without serializing it through JSON.stringify', () => {
    const answer = {
      ...answered('call_work', 'small'),
      structuredContent: { payload: 'x'.repeat(200_000), list: [1, 2, 3] },
    };
    const oversized = {
      ...answered('call_work_over', 'small'),
      structuredContent: { text: 'x'.repeat(1_200_000) },
    };
    const spy = vi.spyOn(JSON, 'stringify');
    let calls = 0;
    try {
      rememberCallResult(answer);
      rememberCallResult(oversized);
      calls = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }

    expect(calls).toBe(0);
    expect(mcpCallResultOf('call_work')).toBe(answer);
    expect(mcpCallResultOf('call_work_over')).toBeUndefined();
  });
});
