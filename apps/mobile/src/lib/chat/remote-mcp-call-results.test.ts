import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  forgetCallResults,
  forgetCallResultsFor,
  mcpCallResultOf,
  rememberCallResult,
} from './remote-mcp-call-results';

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

type Answer = Parameters<typeof rememberCallResult>[0];

function answerAtSerializedLength(
  callId: string,
  total: number,
  extra?: Record<string, unknown>
): Answer {
  const base: Record<string, unknown> = { ...answered(callId, '') };
  if (extra !== undefined) {
    base.structuredContent = extra;
  }
  const padding = total - JSON.stringify(base).length;
  if (padding < 0) {
    throw new Error('base answer is larger than requested length');
  }
  const answer = { ...base, content: [{ type: 'text', text: 'x'.repeat(padding) }] };
  if (JSON.stringify(answer).length !== total) {
    throw new Error('fixture does not have requested serialized length');
  }
  return answer as unknown as Answer;
}

beforeEach(() => {
  forgetCallResults();
});

describe('the answers kept for a view', () => {
  it('delivers an answer only to the server, config and tool it was recorded for', () => {
    const config = 'https://alpha.example/mcp\u001Fnone\u001F1';
    rememberCallResult(answered('call_1', 'one'), { serverId: 'alpha', config });

    expect(
      mcpCallResultOf('call_1', { serverId: 'alpha', serverToolName: 'chart', config })?.callId
    ).toBe('call_1');
    expect(
      mcpCallResultOf('call_1', { serverId: 'beta', serverToolName: 'chart', config })
    ).toBeUndefined();
    expect(
      mcpCallResultOf('call_1', { serverId: 'alpha', serverToolName: 'other', config })
    ).toBeUndefined();
    expect(
      mcpCallResultOf('call_1', {
        serverId: 'alpha',
        serverToolName: 'chart',
        config: 'https://moved.example/mcp\u001Fnone\u001F1',
      })
    ).toBeUndefined();
  });

  it('drops one server’s answers without touching another server’s', () => {
    rememberCallResult(answered('call_alpha', 'alpha'), {
      serverId: 'alpha',
      config: 'https://alpha.example/mcp\u001Fnone\u001F1',
    });
    rememberCallResult(answered('call_beta', 'beta'), {
      serverId: 'beta',
      config: 'https://beta.example/mcp\u001Fnone\u001F1',
    });

    forgetCallResultsFor('alpha');

    expect(mcpCallResultOf('call_alpha')).toBeUndefined();
    expect(
      mcpCallResultOf('call_beta', {
        serverId: 'beta',
        serverToolName: 'chart',
        config: 'https://beta.example/mcp\u001Fnone\u001F1',
      })?.callId
    ).toBe('call_beta');
  });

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

  it('counts string escapes, surrogates, arrays, boxed values and toJSON like JSON.stringify', () => {
    const mixed: unknown[] = [];
    mixed.length = 3;
    mixed[0] = 1;
    mixed[2] = 3;
    mixed.push(
      undefined,
      () => 1,
      Symbol('s'),
      null,
      true,
      false,
      -0,
      Number.NaN,
      Infinity,
      1e21,
      1e-7
    );
    const withHook: Record<string, unknown> = { marker: 1 };
    withHook.toJSON = function hook(this: unknown, key: string) {
      return { key, same: this === withHook };
    };
    const cases: Record<string, Record<string, unknown>> = {
      escapes: {
        text: 'quote" backslash\\ controls:\u0000\u0001\b\f\n\r\t high:\uDBFF low:\uDFFF pair:\uD83D\uDE00',
      },
      array: { mixed },
      omitted: {
        keep: 1,
        gone: undefined,
        fn: () => 1,
        sym: Symbol('x'),
        nested: { alsoGone: undefined },
      },
      hook: { withHook, nested: { child: { toJSON: (key: string) => `k:${key}` } } },
      boxed: {
        // oxlint-disable unicorn/new-for-builtins -- boxed primitives exercise JSON.stringify unboxing
        // oxlint-disable eslint/no-new-wrappers -- boxed primitives exercise JSON.stringify unboxing
        values: [
          new Number(5),
          new String('a"b\\c\n\uD800'),
          new Boolean(false),
          new Object(Symbol('boxed')),
        ],
        // oxlint-enable unicorn/new-for-builtins
        // oxlint-enable eslint/no-new-wrappers
      },
    };

    for (const [name, extra] of Object.entries(cases)) {
      const keptId = `call_kept_${name}`;
      rememberCallResult(answerAtSerializedLength(keptId, 1_000_000, extra));
      expect(mcpCallResultOf(keptId), name).toBeDefined();
      forgetCallResults();

      const droppedId = `call_dropped_${name}`;
      rememberCallResult(answerAtSerializedLength(droppedId, 1_000_001, extra));
      expect(mcpCallResultOf(droppedId), name).toBeUndefined();
      forgetCallResults();
    }
  });

  it('keeps non-measurable answers and counts each as one character', () => {
    const cyclic: Record<string, unknown> = { name: 'cycle' };
    cyclic.self = cyclic;
    const unmeasurable = [
      { ...answered('call_cycle', 'small'), structuredContent: cyclic },
      { ...answered('call_bigint', 'small'), structuredContent: { big: 1n } },
      {
        ...answered('call_getter', 'small'),
        structuredContent: {
          get bad(): never {
            throw new Error('unreadable');
          },
        },
      },
      {
        callId: 'call_to_json_throws',
        toJSON() {
          throw new Error('unreadable');
        },
      },
      {
        callId: 'call_to_json_undefined',
        toJSON() {
          return undefined;
        },
      },
    ];

    for (const answer of unmeasurable) {
      rememberCallResult(answer as unknown as Answer);
    }
    const fillsRest = answerAtSerializedLength('call_fills_rest', 1_000_000 - unmeasurable.length);
    rememberCallResult(fillsRest);

    for (const answer of unmeasurable) {
      expect(mcpCallResultOf((answer as { callId: string }).callId)).toBe(answer);
    }
    expect(mcpCallResultOf('call_fills_rest')).toBe(fillsRest);
  });

  it('measures an answer without calling JSON.stringify', () => {
    const spy = vi.spyOn(JSON, 'stringify');
    try {
      rememberCallResult(answered('call_spy', 'small'));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(mcpCallResultOf('call_spy')).toBeDefined();
  });
});
