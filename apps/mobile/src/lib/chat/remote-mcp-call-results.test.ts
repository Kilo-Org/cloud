import { beforeEach, describe, expect, it } from 'vitest';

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

  it('measures strings with JSON escaping and other JSON kinds exactly', () => {
    const sparse = [1, undefined, 3];
    const holey: number[] = [];
    holey[0] = 1;
    holey[2] = 3;
    const complex = {
      text: 'quote" slash\\ \b\t\n\f\r \u0000\u001F \uD800 \uDC00 \uD83D\uDE00',
      numbers: [0, -0, 1.5, 1e21, Infinity, Number.NaN, -Infinity],
      booleans: [true, false, null],
      omitted: [undefined, () => 1, Symbol('s'), sparse[1]],
      sparse,
      holey,
      toJSONValue: {
        toJSON(key: string) {
          return { key };
        },
      },
      boxed: [
        Reflect.construct(Number, [12]),
        Reflect.construct(String, ['ok"']),
        Reflect.construct(Boolean, [false]),
      ],
      object: { kept: 1, gone: undefined, symbol: Symbol('s') },
    };
    const exactId = 'call_a';
    const baseLength = JSON.stringify({
      ...answered(exactId, ''),
      structuredContent: complex,
    }).length;
    const exact = {
      ...answered(exactId, 'x'.repeat(1_000_000 - baseLength)),
      structuredContent: complex,
    };
    const over = {
      ...answered('call_b', 'x'.repeat(1_000_001 - baseLength)),
      structuredContent: complex,
    };
    expect(JSON.stringify(exact).length).toBe(1_000_000);
    expect(JSON.stringify(over).length).toBe(1_000_001);

    rememberCallResult(exact);
    rememberCallResult(over);

    expect(mcpCallResultOf(exactId)).toBe(exact);
    expect(mcpCallResultOf('call_b')).toBeUndefined();
  });

  it('keeps answers that JSON cannot measure', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const throwing = {
      get boom(): never {
        throw new Error('unreadable');
      },
    };

    rememberCallResult({ ...answered('call_bigint', 'x'), structuredContent: { value: 1n } });
    rememberCallResult({ ...answered('call_cycle', 'x'), structuredContent: cyclic });
    rememberCallResult({ ...answered('call_throw', 'x'), structuredContent: throwing });

    const boxedBigInt = new Object(1n) as unknown as Record<string, unknown>;
    rememberCallResult({
      ...answered('call_boxed_bigint', 'x'),
      structuredContent: boxedBigInt,
    });

    expect(mcpCallResultOf('call_bigint')).toBeDefined();
    expect(mcpCallResultOf('call_cycle')).toBeDefined();
    expect(mcpCallResultOf('call_throw')).toBeDefined();
    expect(mcpCallResultOf('call_boxed_bigint')).toBeDefined();
  });

  it('uses boxed primitives conversion methods when sizing', () => {
    const expanding = Reflect.construct(String, ['small']);
    Object.defineProperty(expanding, 'toString', {
      value: () => '"'.repeat(600_000),
    });
    rememberCallResult({
      ...answered('call_boxed_string', 'x'),
      structuredContent: { value: expanding } as unknown as Record<string, unknown>,
    });

    const widening = Reflect.construct(Number, [1]);
    Object.defineProperty(widening, 'valueOf', { value: () => 12_345 });
    const makeAnswer = (callId: string, text: string) => ({
      ...answered(callId, text),
      structuredContent: { value: widening } as unknown as Record<string, unknown>,
    });
    const baseLength = JSON.stringify(makeAnswer('call_boxed_a', '')).length;
    const exact = makeAnswer('call_boxed_a', 'x'.repeat(1_000_000 - baseLength));
    const over = makeAnswer('call_boxed_b', 'x'.repeat(1_000_001 - baseLength));
    expect(JSON.stringify(exact).length).toBe(1_000_000);
    expect(JSON.stringify(over).length).toBe(1_000_001);

    rememberCallResult(exact);
    rememberCallResult(over);

    expect(mcpCallResultOf('call_boxed_string')).toBeUndefined();
    expect(mcpCallResultOf('call_boxed_a')).toBe(exact);
    expect(mcpCallResultOf('call_boxed_b')).toBeUndefined();
  });

  it('snapshots an array length before reading its elements when sizing', () => {
    const makeArray = () => {
      const array: unknown[] = [1, 2, 3];
      Object.defineProperty(array, 0, {
        enumerable: true,
        get() {
          array.length = 1;
          return 1;
        },
      });
      return array;
    };
    const makeAnswer = (callId: string, text: string) => ({
      ...answered(callId, text),
      structuredContent: { items: makeArray() } as unknown as Record<string, unknown>,
    });
    const rawLength = JSON.stringify(makeAnswer('call_length_a', '')).length;
    const exactText = 'x'.repeat(1_000_000 - rawLength);
    const overText = 'x'.repeat(1_000_001 - rawLength);
    expect(JSON.stringify(makeAnswer('call_length_a', exactText)).length).toBe(1_000_000);
    expect(JSON.stringify(makeAnswer('call_length_b', overText)).length).toBe(1_000_001);
    const exact = makeAnswer('call_length_a', exactText);
    const over = makeAnswer('call_length_b', overText);

    rememberCallResult(exact);
    rememberCallResult(over);

    expect(mcpCallResultOf('call_length_a')).toBe(exact);
    expect(mcpCallResultOf('call_length_b')).toBeUndefined();
  });

  it('ignores a spoofed toStringTag when sizing an object', () => {
    const spoofed = {
      [Symbol.toStringTag]: 'Number',
      huge: 'x'.repeat(1_200_000),
    };

    rememberCallResult({ ...answered('call_spoofed', 'x'), structuredContent: spoofed });

    expect(mcpCallResultOf('call_spoofed')).toBeUndefined();
  });
});
