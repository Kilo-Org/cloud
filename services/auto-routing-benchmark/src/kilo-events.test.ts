import { describe, expect, it } from 'vitest';
import { parseKiloRunEvents } from './kilo-events';

describe('parseKiloRunEvents', () => {
  it('sums token categories across step-finish spellings with cached reads inside input', () => {
    const result = parseKiloRunEvents([
      JSON.stringify({
        type: 'step_finish',
        part: { tokens: { input: 10, cache: { read: 30, write: 20 }, output: 4, reasoning: 8 } },
      }),
      JSON.stringify({
        type: 'step-finish',
        part: { tokens: { input: 5, cache: { read: 0, write: 0 }, output: 2 } },
      }),
      JSON.stringify({ type: 'text', part: { tokens: { input: 999 } } }),
    ]);
    expect(result).toMatchObject({
      inputTokens: 65,
      cachedInputTokens: 30,
      outputTokens: 6,
      reasoningTokens: 8,
    });
  });

  it('keeps missing token categories null and preserves reported zero counts', () => {
    expect(parseKiloRunEvents([])).toMatchObject({
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
    });
    expect(
      parseKiloRunEvents([
        JSON.stringify({
          type: 'step_finish',
          part: {
            tokens: {
              input: 0,
              cache: { read: '4', write: Number.MAX_SAFE_INTEGER + 2 },
              output: -1,
              reasoning: 0.5,
            },
          },
        }),
      ])
    ).toMatchObject({
      inputTokens: 0,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
    });
    expect(
      parseKiloRunEvents([
        JSON.stringify({
          type: 'step_finish',
          part: { tokens: { cache: { read: 1.5, write: -2 } } },
        }),
      ])
    ).toMatchObject({
      inputTokens: null,
      cachedInputTokens: null,
    });
  });

  it('taints cumulative input to null when one step total overflows while keeping its cached read', () => {
    const step = (tokens: Record<string, unknown>) =>
      JSON.stringify({ type: 'step_finish', part: { tokens } });
    expect(
      parseKiloRunEvents([
        step({ input: Number.MAX_SAFE_INTEGER, cache: { read: 20 } }),
        step({ input: 10, cache: { read: 0 }, output: 4 }),
      ])
    ).toMatchObject({ inputTokens: null, cachedInputTokens: 20, outputTokens: 4 });
  });

  it('returns null for a cumulative token total beyond the safe-integer range', () => {
    const step = (tokens: Record<string, unknown>) =>
      JSON.stringify({ type: 'step_finish', part: { tokens } });
    // 2^52 is a safe integer whose sum with itself is 2^53, just past MAX_SAFE_INTEGER.
    const large = 4_503_599_627_370_496;
    expect(
      parseKiloRunEvents([
        step({ input: large, output: large, reasoning: large }),
        step({ input: large, output: large, reasoning: large }),
      ])
    ).toMatchObject({
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
    });
    expect(
      parseKiloRunEvents([step({ cache: { read: large } }), step({ cache: { read: large } })])
    ).toMatchObject({
      inputTokens: null,
      cachedInputTokens: null,
    });
    expect(
      parseKiloRunEvents([
        step({ input: Number.MAX_SAFE_INTEGER }),
        step({ input: 1 }),
        step({ input: 4 }),
      ])
    ).toMatchObject({ inputTokens: null });
  });

  it('assembles completed text parts and sums step-finish costs (part.* shape)', () => {
    const lines = [
      JSON.stringify({ type: 'text', part: { text: 'partial', time: { start: 1 } } }), // no end → skipped
      JSON.stringify({ type: 'text', part: { text: 'The answer is', time: { end: 10 } } }),
      JSON.stringify({ type: 'step-finish', part: { cost: 0.0012, tokens: { input: 5 } } }),
      JSON.stringify({ type: 'text', part: { text: '```\n20-40\n```', time: { end: 20 } } }),
      JSON.stringify({ type: 'step-finish', part: { cost: 0.0008 } }),
    ];

    const { text, costUsd } = parseKiloRunEvents(lines);
    expect(text).toBe('The answer is\n```\n20-40\n```');
    expect(costUsd).toBeCloseTo(0.002, 10);
  });

  it('skips unparseable lines without throwing', () => {
    const lines = [
      'not json',
      '',
      JSON.stringify({ type: 'text', part: { text: 'hello', time: { end: 1 } } }),
      '{ broken',
    ];
    const { text, costUsd } = parseKiloRunEvents(lines);
    expect(text).toBe('hello');
    expect(costUsd).toBeNull();
  });

  it('returns null cost when no step-finish event is seen', () => {
    const lines = [JSON.stringify({ type: 'text', part: { text: 'x', time: { end: 1 } } })];
    expect(parseKiloRunEvents(lines).costUsd).toBeNull();
  });

  it('accepts the flattened top-level event shape (evt.text / evt.cost)', () => {
    const lines = [
      JSON.stringify({ type: 'text', text: 'flat answer', time: { end: 5 } }),
      JSON.stringify({ type: 'step-finish', cost: 0.5 }),
    ];
    const { text, costUsd } = parseKiloRunEvents(lines);
    expect(text).toBe('flat answer');
    expect(costUsd).toBe(0.5);
  });

  it('prefers part.* over top-level fields when both present', () => {
    const lines = [
      JSON.stringify({ type: 'text', text: 'top', part: { text: 'nested', time: { end: 1 } } }),
      JSON.stringify({ type: 'step-finish', cost: 9, part: { cost: 0.01 } }),
    ];
    const { text, costUsd } = parseKiloRunEvents(lines);
    expect(text).toBe('nested');
    expect(costUsd).toBe(0.01);
  });

  it('returns empty text and null cost for no relevant events', () => {
    const lines = [
      JSON.stringify({ type: 'tool', part: { name: 'read' } }),
      JSON.stringify({ type: 'start' }),
    ];
    expect(parseKiloRunEvents(lines)).toMatchObject({ text: '', costUsd: null });
  });

  const event = (type: string, part: Record<string, unknown> = {}) =>
    JSON.stringify({ type, timestamp: 1, sessionID: 'ses_1', part });

  it('counts every tool call of a long run, not only the last three events', () => {
    const lines = [
      event('step_start'),
      event('tool_use', { tool: 'bash', state: { status: 'completed' } }),
      event('tool_use', { tool: 'read', state: { status: 'completed' } }),
      event('step_finish', { reason: 'tool-calls', cost: 0.001 }),
      event('step_start'),
      event('tool_use', { tool: 'bash', state: { status: 'error' } }),
      event('step_finish', { reason: 'tool-calls', cost: 0.001 }),
      event('step_start'),
      event('text', { text: '{"total":15}', time: { end: 2 } }),
      event('step_finish', { reason: 'stop', cost: 0.001 }),
    ];

    const result = parseKiloRunEvents(lines);

    expect(result.lastEventTypes).toEqual(['step_start', 'text', 'step_finish']);
    expect(result.tools).toEqual({
      calls: 3,
      names: ['bash', 'read'],
      steps: 3,
      finalFinishReason: 'stop',
    });
  });

  it('reports a turn that narrates its next step and stops as zero tool calls', () => {
    const result = parseKiloRunEvents([
      event('step_start'),
      event('text', { text: "Next I'll run the tests.", time: { end: 2 } }),
      event('step_finish', { reason: 'stop', cost: 0.0004 }),
    ]);

    expect(result.text).toBe("Next I'll run the tests.");
    expect(result.tools).toEqual({ calls: 0, names: [], steps: 1, finalFinishReason: 'stop' });
  });

  it('extracts throttle and ordered model-lookup diagnostics without retaining payloads', () => {
    const result = parseKiloRunEvents([
      JSON.stringify({ type: 'error', error: { data: { statusCode: 429 } } }),
      JSON.stringify({
        type: 'error',
        error: {
          _tag: 'ProviderModelNotFoundError',
          data: { providerID: 'kilo', modelID: 'other/model' },
        },
      }),
      JSON.stringify({
        type: 'error',
        error: {
          name: 'ProviderModelNotFoundError',
          providerID: 'kilo',
          modelID: 'candidate/model',
        },
      }),
    ]);

    expect(result.hasThrottleError).toBe(true);
    expect(result.notFoundModels).toEqual(['kilo/other/model', 'kilo/candidate/model']);
  });
});
