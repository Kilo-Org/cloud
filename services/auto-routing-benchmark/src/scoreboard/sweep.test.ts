import { describe, expect, it, vi } from 'vitest';
import { DECIDER_CASES, FRONTIER_CASES } from '../datasets/decider-cases';
import { OfflineSweepSchema, type OfflineSweep } from './schema';
import {
  SWEEP_ERRORS,
  caseSplitForId,
  containerTtftMs,
  isGradedSweepResult,
  readSweepCompletion,
  requestDirectSweepCompletion,
  selectSweepCases,
  summarizeSweep,
} from './sweep';

type SweepResult = OfflineSweep['pairs'][number]['results'][number];
const result: SweepResult = {
  caseId: 'fixture-case',
  rep: 0,
  routeKey: 'implementation/code_generation',
  split: 'heldOut',
  score: 1,
  costUsd: 0.02,
  graderCostUsd: 0,
  latencyMs: 100,
  error: null,
  ttftMs: 25,
};
const pair = { model: 'fixture/model', variant: null };

describe('SWEEP_ERRORS', () => {
  it('keeps serialized sweep error strings stable and grades only usage-affected answers', () => {
    expect(SWEEP_ERRORS).toEqual({
      budgetExhaustedBeforeRequest: 'Sweep budget exhausted before request',
      usageMissing: 'usage_missing',
      openRouterMissingAnswer: 'OpenRouter response is missing answer content',
      openRouterTransportFailed: 'OpenRouter transport or body read failed',
      containerMissingAnswer: 'Container response is missing answer content',
      containerTransportFailed: 'Container transport or body read failed',
      graderFailed: 'grader_failed',
    });
    for (const error of [
      SWEEP_ERRORS.usageMissing,
      SWEEP_ERRORS.openRouterMissingAnswer,
      SWEEP_ERRORS.containerMissingAnswer,
    ]) {
      expect(isGradedSweepResult({ ...result, error })).toBe(true);
    }
    for (const error of [
      SWEEP_ERRORS.budgetExhaustedBeforeRequest,
      SWEEP_ERRORS.openRouterTransportFailed,
      SWEEP_ERRORS.containerTransportFailed,
      SWEEP_ERRORS.graderFailed,
    ]) {
      expect(isGradedSweepResult({ ...result, error })).toBe(false);
    }
  });
});

describe('summarizeSweep', () => {
  it.each([
    'OpenRouter transport or body read failed',
    'OpenRouter returned HTTP 429',
    'OpenRouter response is missing valid usage.cost',
  ])('excludes legacy infrastructure failure %s from graded metrics', error => {
    const summaries = summarizeSweep([
      {
        ...pair,
        results: [result, { ...result, caseId: 'infra-case', score: 0, latencyMs: 10000, error }],
      },
    ]);
    expect(summaries).toEqual([
      {
        ...pair,
        routeKey: result.routeKey,
        split: result.split,
        accuracy: 1,
        cases: 1,
        errors: 1,
        avgCostUsd: 0.02,
        p50LatencyMs: 100,
        p50TtftMs: 25,
      },
    ]);
  });

  it('includes a graded answer with missing usage in accuracy and latency, but not the cost mean', () => {
    const summaries = summarizeSweep([
      {
        ...pair,
        results: [
          result,
          {
            ...result,
            caseId: 'usage-missing',
            output: 'A graded answer',
            score: 0.5,
            costUsd: null,
            latencyMs: 300,
            error: 'usage_missing',
          },
        ],
      },
    ]);
    expect(summaries[0]).toMatchObject({
      accuracy: 0.75,
      cases: 2,
      errors: 0,
      avgCostUsd: 0.02,
      p50LatencyMs: 200,
    });
  });

  it.each([
    'OpenRouter response is missing answer content',
    'Container response is missing answer content',
  ])('counts an empty answer as a model failure without usage: %s', error => {
    const summaries = summarizeSweep([
      {
        ...pair,
        results: [
          result,
          {
            ...result,
            caseId: 'empty-answer',
            output: '',
            score: 0,
            costUsd: null,
            error,
          },
        ],
      },
    ]);
    expect(summaries[0]).toMatchObject({ accuracy: 0.5, cases: 2, errors: 0, avgCostUsd: 0.02 });
  });

  it('retains an all-infrastructure route as unavailable with its excluded count', () => {
    const summaries = summarizeSweep([
      { ...pair, results: [{ ...result, score: null, error: 'grader_failed' }] },
    ]);
    expect(summaries[0]).toMatchObject({
      accuracy: null,
      cases: 0,
      errors: 1,
      avgCostUsd: null,
      p50LatencyMs: null,
    });
  });

  it('keeps unknown cost unavailable rather than inventing a free request', () => {
    const summaries = summarizeSweep([
      { ...pair, results: [{ ...result, costUsd: null, error: 'usage_missing' }] },
    ]);
    expect(summaries[0]).toMatchObject({ accuracy: 1, cases: 1, errors: 0, avgCostUsd: null });
  });

  it('keeps pair, route and split summaries separate without mutating stored results', () => {
    const pairs: OfflineSweep['pairs'] = [
      { ...pair, results: [result, { ...result, split: 'train', score: 0 }] },
      { ...pair, variant: 'high', results: [{ ...result, routeKey: 'debugging/bug_fixing' }] },
    ];
    const original = structuredClone(pairs);
    const summaries = summarizeSweep(pairs);
    expect(summaries).toHaveLength(3);
    expect(summaries.map(summary => summary.accuracy)).toEqual([1, 0, 1]);
    expect(pairs).toEqual(original);
  });

  it('round-trips null grader scores and missing legacy scores through the resume schema', () => {
    const sweep: OfflineSweep = {
      startedAt: '2026-01-01T00:00:00.000Z',
      truncated: false,
      costUsd: 0.02,
      graderCostUsd: 0,
      pairs: [{ ...pair, results: [{ ...result, score: null, error: 'grader_failed' }] }],
      summaries: [],
    };
    sweep.summaries = summarizeSweep(sweep.pairs);
    expect(OfflineSweepSchema.parse(JSON.parse(JSON.stringify(sweep)))).toEqual(sweep);
    const { score, ...withoutScore } = result;
    expect(score).toBe(1);
    const legacy = OfflineSweepSchema.parse({
      ...sweep,
      pairs: [
        {
          ...pair,
          results: [{ ...withoutScore, error: 'OpenRouter response is missing valid usage.cost' }],
        },
      ],
    });
    expect(legacy.pairs[0].results[0].score).toBeNull();
    expect(summarizeSweep(legacy.pairs)[0].cases).toBe(0);
  });

  it('derives result splits and summaries when parsing legacy artifacts', () => {
    const parsed = OfflineSweepSchema.parse({
      startedAt: '2026-01-01T00:00:00.000Z',
      truncated: false,
      costUsd: 0.03,
      graderCostUsd: 0,
      pairs: [
        {
          ...pair,
          results: [
            {
              caseId: 'fixture-case',
              rep: 0,
              routeKey: result.routeKey,
              score: 1,
              costUsd: 0.02,
              graderCostUsd: 0,
              latencyMs: 100,
              error: null,
            },
            {
              caseId: 'usage-missing',
              rep: 0,
              routeKey: result.routeKey,
              score: 0,
              costUsd: 0.01,
              graderCostUsd: 0,
              latencyMs: 300,
              error: null,
            },
          ],
        },
      ],
    });
    expect(parsed.pairs[0].results.map(row => row.split)).toEqual([
      caseSplitForId('fixture-case'),
      caseSplitForId('usage-missing'),
    ]);
    expect(parsed.summaries).toEqual(summarizeSweep(parsed.pairs));
  });

  it('overwrites stale stored splits and summaries from raw pairs on parse', () => {
    const staleSummary = {
      ...pair,
      routeKey: result.routeKey,
      split: 'train' as const,
      accuracy: 0,
      cases: 9,
      avgCostUsd: null,
      p50LatencyMs: null,
    };
    const parsed = OfflineSweepSchema.parse({
      startedAt: '2026-01-01T00:00:00.000Z',
      truncated: false,
      costUsd: 0.02,
      graderCostUsd: 0,
      pairs: [
        {
          ...pair,
          results: [
            {
              ...result,
              caseId: 'fixture-case',
              split: 'train',
              score: 1,
              costUsd: 0.02,
              graderCostUsd: 0,
              latencyMs: 100,
              error: null,
            },
          ],
        },
      ],
      summaries: [staleSummary],
    });
    expect(parsed.pairs[0].results[0].split).toBe('heldOut');
    expect(parsed.summaries).toEqual(summarizeSweep(parsed.pairs));
    expect(parsed.summaries[0]).toMatchObject({ split: 'heldOut', accuracy: 1, cases: 1 });
  });

  it('preserves stored summaries for legacy summary-only sweeps without raw results', () => {
    const summaries = [
      {
        ...pair,
        routeKey: result.routeKey,
        split: 'heldOut' as const,
        accuracy: 0.5,
        cases: 2,
        avgCostUsd: 0.01,
        p50LatencyMs: 200,
      },
    ];
    const parsed = OfflineSweepSchema.parse({
      startedAt: '2026-01-01T00:00:00.000Z',
      truncated: false,
      costUsd: 0.02,
      graderCostUsd: 0,
      pairs: [],
      summaries,
    });
    expect(parsed.summaries).toEqual(summaries);
  });

  it('takes TTFT medians only from graded rows with measured first tokens', () => {
    const summaries = summarizeSweep([
      {
        ...pair,
        results: [
          result,
          { ...result, ttftMs: 75 },
          { ...result, ttftMs: null },
          { ...result, ttftMs: 10000, score: null, error: 'grader_failed' },
        ],
      },
    ]);
    expect(summaries[0]).toMatchObject({ cases: 3, errors: 1, p50TtftMs: 50 });
    expect(
      summarizeSweep([{ ...pair, results: [{ ...result, ttftMs: undefined }] }])[0].p50TtftMs
    ).toBeNull();
  });
});

describe('selectSweepCases', () => {
  it('defaults to efficient without frontier cases', () => {
    expect(selectSweepCases()).toBe(DECIDER_CASES);
    expect(selectSweepCases('efficient').every(benchCase => benchCase.tier !== 'frontier')).toBe(
      true
    );
    expect(selectSweepCases().some(benchCase => benchCase.taskType === 'agentic_execution')).toBe(
      true
    );
  });

  it('selects only the frontier suite, including its long-context cases', () => {
    expect(selectSweepCases('frontier')).toBe(FRONTIER_CASES);
    expect(FRONTIER_CASES.length).toBeGreaterThan(0);
    expect(FRONTIER_CASES.every(benchCase => benchCase.tier === 'frontier')).toBe(true);
    expect(FRONTIER_CASES.some(benchCase => benchCase.longContext)).toBe(true);
    const efficientIds = new Set(DECIDER_CASES.map(benchCase => benchCase.id));
    expect(FRONTIER_CASES.some(benchCase => efficientIds.has(benchCase.id))).toBe(false);
  });
});

describe('requestDirectSweepCompletion', () => {
  it.each(['transport', 'incomplete-stream', 'http-error'])(
    'retains one unknown-cost attempt after %s without automatic redispatch',
    async failure => {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
        if (failure === 'transport') throw new Error('Connection closed');
        if (failure === 'http-error') return new Response('', { status: 503 });
        return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      });
      const onAttemptComplete = vi.fn();
      const completion = await requestDirectSweepCompletion({
        model: 'fixture/model',
        fragment: {},
        systemPrompt: 'system',
        userPrompt: 'user',
        apiKey: 'fixture-key',
        attributionHeaders: {},
        budgetAvailable: () => true,
        fetchImpl,
        onAttemptComplete,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(completion).toMatchObject({
        output: null,
        costUsd: null,
        error:
          failure === 'http-error'
            ? 'OpenRouter returned HTTP 503'
            : 'OpenRouter transport or body read failed',
      });
      expect(onAttemptComplete).toHaveBeenCalledExactlyOnceWith(completion);
    }
  );
});

describe('readSweepCompletion', () => {
  it.each(['content', 'reasoning', 'reasoning_content', 'reasoning_details'])(
    'measures first %s delta from a fragmented SSE fixture and retains final usage',
    async field => {
      const firstDelta =
        field === 'reasoning_details'
          ? { reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque-reasoning' }] }
          : { [field]: field === 'content' ? 'A' : 'Thinking' };
      const fixture = [
        ': OPENROUTER PROCESSING',
        '',
        'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}',
        '',
        `data: ${JSON.stringify({ choices: [{ delta: firstDelta }] })}`,
        '',
        'data: {"choices":[{"delta":{"content":"é"}}]}',
        '',
        'data: {"choices":[],"usage":{"cost":0.012}}',
        '',
        'data: [DONE]',
        '',
        '',
      ].join('\r\n');
      const bytes = new TextEncoder().encode(fixture);
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === bytes.length) {
            controller.close();
            return;
          }
          controller.enqueue(bytes.slice(offset, offset + 7));
          offset = Math.min(bytes.length, offset + 7);
        },
      });
      const now = vi.fn(() => 175);
      expect(await readSweepCompletion(new Response(stream), 100, now)).toEqual({
        output: field === 'content' ? 'Aé' : 'é',
        costUsd: 0.012,
        ttftMs: 75,
      });
      expect(now).toHaveBeenCalledTimes(1);
    }
  );

  it('leaves absent usage and first tokens unavailable', async () => {
    const response = new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n');
    expect(await readSweepCompletion(response, 100)).toEqual({
      output: '',
      costUsd: null,
      ttftMs: null,
    });
  });

  it.each([
    [
      'the router fee plus provider-billed upstream cost for BYOK',
      { cost: 0.0004, is_byok: true, cost_details: { upstream_inference_cost: 0.008 } },
      0.0084,
    ],
    [
      'the router cost without BYOK',
      { cost: 0.012, is_byok: false, cost_details: { upstream_inference_cost: 0.009 } },
      0.012,
    ],
    ['an unknown cost when BYOK omits the upstream cost', { cost: 0.0004, is_byok: true }, null],
    [
      'an unknown cost when BYOK omits the router fee',
      { is_byok: true, cost_details: { upstream_inference_cost: 0.008 } },
      null,
    ],
    [
      'an unknown cost when BYOK reports a null upstream cost',
      { cost: 0.0004, is_byok: true, cost_details: { upstream_inference_cost: null } },
      null,
    ],
    [
      'a known zero cost when BYOK reports zero fee and zero upstream cost',
      { cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 0 } },
      0,
    ],
    [
      'a known zero cost without BYOK',
      { cost: 0, is_byok: false, cost_details: { upstream_inference_cost: 0.009 } },
      0,
    ],
  ])('reports %s', async (_label, usage, expected) => {
    const response = new Response(
      `data: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`
    );
    const costUsd = (await readSweepCompletion(response, 100, () => 175)).costUsd;
    if (expected === null) expect(costUsd).toBeNull();
    else expect(costUsd).toBeCloseTo(expected, 12);
  });

  it.each([
    [
      'settles the final complete BYOK receipt after a partial fee-only frame',
      [
        { cost: 0.0002, is_byok: true },
        { cost: 0.0004, is_byok: true, cost_details: { upstream_inference_cost: 0.008 } },
      ],
      0.0084,
    ],
    [
      'replaces an intermediate cumulative BYOK receipt with the final one instead of adding them',
      [
        { cost: 0.0002, is_byok: true, cost_details: { upstream_inference_cost: 0.004 } },
        { cost: 0.0004, is_byok: true, cost_details: { upstream_inference_cost: 0.008 } },
      ],
      0.0084,
    ],
    [
      'leaves cost unknown when the final BYOK receipt is partial after a complete intermediate receipt',
      [
        { cost: 0.0002, is_byok: true, cost_details: { upstream_inference_cost: 0.004 } },
        { cost: 0.0004, is_byok: true },
      ],
      null,
    ],
    [
      'leaves cost unknown when the final BYOK receipt nulls both charges',
      [
        { cost: 0.0004, is_byok: true, cost_details: { upstream_inference_cost: 0.008 } },
        { cost: null, is_byok: true, cost_details: { upstream_inference_cost: null } },
      ],
      null,
    ],
    [
      'leaves cost unknown when the final ordinary receipt nulls the total',
      [{ cost: 0.012 }, { cost: null, prompt_tokens: 10 }],
      null,
    ],
    [
      'leaves cost unknown when the final ordinary receipt gives only its upstream breakdown',
      [{ cost: 0.012 }, { cost_details: { upstream_inference_cost: 0.009 } }],
      null,
    ],
    [
      'leaves cost unknown when a later frame affirms BYOK without the upstream cost',
      [{ cost: 0.012 }, { cost: 0.0004, is_byok: true }],
      null,
    ],
    [
      'leaves cost unknown when a trailing frame first affirms BYOK with no charges',
      [{ cost: 0.012 }, { is_byok: true, prompt_tokens: 10 }],
      null,
    ],
    [
      'keeps the settled BYOK receipt when a trailing frame carries only token counts',
      [
        { cost: 0.0004, is_byok: true, cost_details: { upstream_inference_cost: 0.008 } },
        { prompt_tokens: 10, completion_tokens: 5 },
      ],
      0.0084,
    ],
    [
      'settles a known zero from the final receipt after a partial frame',
      [
        { prompt_tokens: 10 },
        { cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 0 } },
      ],
      0,
    ],
  ])('%s', async (_label, usages, expected) => {
    const events = ['data: {"choices":[{"delta":{"content":"answer"}}]}', ''];
    for (const usage of usages) events.push(`data: ${JSON.stringify({ choices: [], usage })}`, '');
    events.push('data: [DONE]', '', '');
    const response = new Response(events.join('\n'));
    const costUsd = (await readSweepCompletion(response, 100, () => 175)).costUsd;
    if (expected === null) expect(costUsd).toBeNull();
    else expect(costUsd).toBeCloseTo(expected, 12);
  });

  it('accepts explicit null error fields in answer and usage chunks', async () => {
    const response = new Response(
      [
        'data: {"error":null,"choices":[{"delta":{"content":"answer"}}]}',
        '',
        'data: {"error":null,"choices":[],"usage":{"cost":0.012}}',
        '',
        'data: [DONE]',
        '',
        '',
      ].join('\n')
    );
    expect(await readSweepCompletion(response, 100, () => 175)).toEqual({
      output: 'answer',
      costUsd: 0.012,
      ttftMs: 75,
    });
  });

  it.each(['', 'data: {"error":{"message":"after completion"}}\n\n'])(
    'cancels an open connection at [DONE] without consuming trailing data: %s',
    async trailingData => {
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"answer"}}]}\n\n' +
                'data: {"choices":[],"usage":{"cost":0.012}}\n\n' +
                'data: [DONE]\n\n' +
                trailingData
            )
          );
        },
        cancel,
      });
      expect(await readSweepCompletion(new Response(stream), 100, () => 175)).toEqual({
        output: 'answer',
        costUsd: 0.012,
        ttftMs: 75,
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(stream.locked).toBe(false);
    }
  );

  it('rejects incomplete and failed streams instead of grading partial answers', async () => {
    await expect(
      readSweepCompletion(
        new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
        0
      )
    ).rejects.toThrow('before [DONE]');
    await expect(
      readSweepCompletion(
        new Response('data: {"error":{"message":"provider failure"}}\n\ndata: [DONE]\n\n'),
        0
      )
    ).rejects.toThrow('stream returned an error');
  });
});

describe('containerTtftMs', () => {
  it('uses the first text event timestamp relative to request start', () => {
    expect(
      containerTtftMs(
        [
          'not json',
          '{"type":"step_start","timestamp":1010}',
          '{"type":"text","timestamp":1040,"part":{"text":"answer","time":{"end":1090}}}',
          '{"type":"text","timestamp":1090,"part":{"text":"more"}}',
        ],
        1000
      )
    ).toBe(40);
  });

  it('accepts text start timestamps and leaves untimed events unavailable', () => {
    expect(
      containerTtftMs(
        ['{"type":"text","part":{"text":"answer","time":{"start":1060,"end":1100}}}'],
        1000
      )
    ).toBe(60);
    expect(containerTtftMs(['{"type":"text","part":{"text":"answer"}}'], 1000)).toBeNull();
    expect(containerTtftMs(['{"type":"text","timestamp":900,"text":"answer"}'], 1000)).toBeNull();
  });
});
