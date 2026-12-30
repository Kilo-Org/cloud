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

// oxlint-disable unicorn/new-for-builtins, eslint/no-new-wrappers -- boxed primitive wrappers are required to exercise JSON unboxing
function boxedPrimitives(): unknown[] {
  return [new Number(5), new String('a"b'), new Boolean(false), new Number(Number.NaN)];
}
// oxlint-enable unicorn/new-for-builtins, eslint/no-new-wrappers

function boundaryAnswer(callId: string, make: () => unknown, length: number) {
  const base = {
    tool: 'chart',
    callId,
    content: [{ type: 'text' as const, text: '' }],
    structuredContent: { value: make() },
  };
  const fill = length - JSON.stringify(base).length;
  const answer = {
    ...base,
    content: [{ type: 'text' as const, text: 'x'.repeat(fill) }],
  };
  expect(JSON.stringify(answer).length).toBe(length);
  return answer;
}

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

  it('stops before reading a later property once the cap is exceeded', () => {
    let readLater = false;
    const structuredContent: Record<string, unknown> = { first: 'x'.repeat(1_200_000) };
    Object.defineProperty(structuredContent, 'later', {
      enumerable: true,
      get() {
        readLater = true;
        return 'small';
      },
    });

    rememberCallResult({ ...answered('call_late', 'small'), structuredContent });

    expect(mcpCallResultOf('call_late')).toBeUndefined();
    expect(readLater).toBe(false);
  });

  it('measures every JSON value the same way JSON.stringify does', () => {
    const cases: { name: string; make: () => unknown }[] = [
      {
        name: 'escapes',
        make: () => ['"\\', '\u0000\u0008\u0009\u000A\u000C\u000D\u001F\u007F'].join(''),
      },
      {
        name: 'surrogates',
        make: () => ['\uD800', '\uDFFF', '\uD83D\uDE00', 'a\uD800b'].join(''),
      },
      { name: 'numbers', make: () => [0, -0, 1.5, 1e21, 1e-7, Number.NaN, Infinity, -Infinity] },
      { name: 'primitives', make: () => [true, false, null] },
      {
        name: 'omitted object properties',
        make: () => ({ keep: 1, dropped: undefined, fn: () => 1, sym: Symbol('x') }),
      },
      {
        name: 'array holes and omitted entries',
        make: () => {
          const sparse: unknown[] = [1];
          sparse[2] = 3;
          sparse[3] = undefined;
          sparse[4] = () => 1;
          sparse[5] = Symbol('x');
          sparse[6] = { nested: undefined };
          return sparse;
        },
      },
      {
        name: 'boxed primitives',
        make: () => boxedPrimitives(),
      },
      {
        name: 'toJSON results',
        make: () => ({
          keep: 1,
          changed: { toJSON: () => 'changed' },
          dropped: { toJSON: () => undefined },
          keyed: { toJSON: (key: string) => ({ key }) },
        }),
      },
      { name: 'object keys with escapes', make: () => ({ 'a"b\\c\n': 'value' }) },
    ];

    for (const [index, testCase] of cases.entries()) {
      const exact = boundaryAnswer(`call_exact_${String(index)}`, testCase.make, 1_000_000);
      const over = boundaryAnswer(`call_over_${String(index)}`, testCase.make, 1_000_001);

      rememberCallResult(exact);
      rememberCallResult(over);

      expect(mcpCallResultOf(exact.callId), testCase.name).toBe(exact);
      expect(mcpCallResultOf(over.callId), testCase.name).toBeUndefined();
    }
  });

  it('keeps an answer that cannot be measured as one character', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const cyclic = { ...answered('call_cycle', 'small'), structuredContent: cycle };
    const throwing = {};
    Object.defineProperty(throwing, 'value', {
      enumerable: true,
      get() {
        throw new Error('cannot read');
      },
    });
    const broken = { ...answered('call_broken', 'small'), structuredContent: throwing };
    const bigint = { ...answered('call_bigint', 'small'), structuredContent: { value: 1n } };

    rememberCallResult(cyclic);
    rememberCallResult(broken);
    rememberCallResult(bigint);

    expect(mcpCallResultOf('call_cycle')).toBe(cyclic);
    expect(mcpCallResultOf('call_broken')).toBe(broken);
    expect(mcpCallResultOf('call_bigint')).toBe(bigint);
  });

  it('measures answers without calling JSON.stringify', () => {
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      rememberCallResult(answered('call_one', 'small'));
      rememberCallResult({
        ...answered('call_two', 'x'.repeat(900_000)),
        structuredContent: {
          quoted: 'text " with \\ escapes\n',
          nested: [1, undefined, { toJSON: () => 'value' }],
        },
      });
      rememberCallResult(answered('call_escaped', '"'.repeat(600_000)));

      expect(stringify).not.toHaveBeenCalled();
      expect(mcpCallResultOf('call_one')?.callId).toBe('call_one');
      expect(mcpCallResultOf('call_two')?.callId).toBe('call_two');
      expect(mcpCallResultOf('call_escaped')).toBeUndefined();
    } finally {
      stringify.mockRestore();
    }
  });
});
