jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  pool: { totalCount: 4, idleCount: 1, waitingCount: 0, options: { max: 10 } },
}));

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import {
  CLASSIFICATION_SOURCE_CODES,
  ROUTING_MODE_CODES,
  ROUTING_MODE_OVERRIDE_CODES,
  ROUTING_OUTCOME_CODES,
  RoutingUsageMetadataSchema,
  SWITCH_REASON_CODES,
} from '@kilocode/usage-contracts';
import type { RoutingUsageMetadata } from '@kilocode/usage-contracts';
import {
  KILO_AUTO_BALANCED_MODEL,
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FRONTIER_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';

import {
  createPhaseTimer,
  describeDatabaseError,
  emitUsageRecordTiming,
  isDependencyUnavailableError,
  isUsageRowConflict,
  observeUsageRecordCompletion,
  parseTraceContext,
  readPoolGauges,
  shouldEmitUsageRecordTiming,
  stackFramesUnderHeader,
} from './usage-record-diagnostics';

describe('shared usage completion observations', () => {
  const usage = {
    id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
    created_at: '2026-04-29T01:16:12.945Z',
    model: 'sensitive-served-model',
    http_user_agent: 'sensitive-agent',
    secret: 'sensitive-secret',
  };
  const recorded = {
    usageId: usage.id,
    createdAt: usage.created_at,
    newMicrodollarsUsed: 1234,
    wasRedelivery: false,
    isFirstUsage: false,
  };
  let info: jest.SpiedFunction<typeof console.info>;
  let warn: jest.SpiedFunction<typeof console.warn>;
  beforeEach(() => {
    info = jest.spyOn(console, 'info').mockImplementation(() => {});
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'test',
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      VERCEL_REGION: 'fra1',
      USAGE_RECORD_COMPLETION_SAMPLE_RATE: undefined,
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const autoMetadata = (
    auto_model: string | null,
    routing: Partial<RoutingUsageMetadata> = {}
  ) => ({ ...RoutingUsageMetadataSchema.parse(routing), auto_model });

  const freshPick = {
    routing_outcome: ROUTING_OUTCOME_CODES.auto,
    classification_source: CLASSIFICATION_SOURCE_CODES.fresh,
    task_type: 1,
    subtask_type: 1,
    context_complexity: 1,
    reasoning_complexity: 1,
    risk_level: 1,
    execution_mode: 1,
    requires_tools: false,
    picked_model: 'sensitive-picked-model',
    routing_table_version: 'sensitive-version',
    fresh_pick_model: 'sensitive-picked-model',
    fresh_pick_mode: ROUTING_MODE_CODES.best_accuracy,
    routing_mode_setting: ROUTING_MODE_CODES.best_accuracy,
    routing_mode_source: 1,
    routing_candidates: [
      {
        model: 'sensitive-picked-model',
        variant: null,
        accuracy: 0.9,
        avgCostUsd: 0.1,
        estimatedRequestCostUsd: null,
      },
    ],
    routing_candidate_count: 1,
    parent_session_id: 'sensitive-session',
  } satisfies Partial<RoutingUsageMetadata>;

  test.each([
    [KILO_AUTO_EFFICIENT_MODEL.id, 'efficient', 'gateway', 'unknown'],
    [KILO_AUTO_BALANCED_MODEL.id, 'efficient', 'writer_endpoint', 'region_handoff'],
    [KILO_AUTO_FRONTIER_MODEL.id, 'frontier', 'writer_endpoint', 'queue'],
  ] as const)(
    'reports expected fields on a first pick for %s',
    async (alias, tier, entrypoint, writer_caller) => {
      const metadata = autoMetadata(alias, freshPick);
      expect(
        await observeUsageRecordCompletion(
          usage,
          async () => recorded,
          { entrypoint, writer_caller },
          metadata
        )
      ).toBe(recorded);
      expect(JSON.parse(info.mock.calls[0][0])).toMatchObject({
        auto_routing_tier: tier,
        routing_fields_expected: [
          'routing_outcome',
          'task_type',
          'subtask_type',
          'picked_model',
          'routing_table_version',
          'classification_source',
          'fresh_pick_mode',
          'routing_mode_setting',
          'routing_mode_source',
          'fresh_pick_model',
          'routing_candidates',
          'routing_candidate_count',
          'context_complexity',
          'reasoning_complexity',
          'risk_level',
          'execution_mode',
          'requires_tools',
        ],
        routing_fields_missing: [],
      });
      expect(info.mock.calls[0][0]).not.toContain('sensitive-');
    }
  );

  test('counts missing values on a switched cached pick without counting false as missing', async () => {
    const metadata = autoMetadata('kilo-auto/frontier', {
      ...freshPick,
      classification_source: CLASSIFICATION_SOURCE_CODES.cache,
      model_switched: true,
      routing_mode_setting: ROUTING_MODE_CODES.cheapest,
      risk_level: null,
      picked_model: 'bad\0model',
      routing_candidates: null,
    });
    await observeUsageRecordCompletion(usage, async () => recorded, undefined, metadata);
    expect(JSON.parse(info.mock.calls[0][0])).toMatchObject({
      routing_fields_missing: [
        'picked_model',
        'routing_candidates',
        'risk_level',
        'switch_reason',
        'routing_mode_override',
      ],
    });
  });

  test('keeps job labels and ranking on a sticky answer while excluding classifier attributes', async () => {
    const metadata = autoMetadata('kilo-auto/efficient', {
      ...freshPick,
      classification_source: CLASSIFICATION_SOURCE_CODES.sticky,
      model_switched: false,
      requires_tools: null,
      risk_level: null,
      fresh_pick_model: null,
    });
    await observeUsageRecordCompletion(usage, async () => recorded, undefined, metadata);
    const event = JSON.parse(info.mock.calls[0][0]);
    expect(event.routing_fields_expected).toEqual(
      expect.arrayContaining(['task_type', 'routing_candidates', 'model_switched'])
    );
    expect(event.routing_fields_expected).not.toContain('requires_tools');
    expect(event.routing_fields_expected).not.toContain('switch_reason');
    expect(event.routing_fields_missing).toEqual(['fresh_pick_model']);
  });

  test('counts only fields backed by evidence on a static fallback', async () => {
    const fallback = { routing_outcome: ROUTING_OUTCOME_CODES.fallback };
    await observeUsageRecordCompletion(
      usage,
      async () => recorded,
      undefined,
      autoMetadata('kilo-auto/efficient', fallback)
    );
    await observeUsageRecordCompletion(
      usage,
      async () => recorded,
      undefined,
      autoMetadata('kilo-auto/efficient', { ...fallback, subtask_type: 1, requires_tools: false })
    );
    expect(JSON.parse(info.mock.calls[0][0])).toMatchObject({
      routing_fields_expected: ['routing_outcome'],
      routing_fields_missing: [],
    });
    expect(JSON.parse(info.mock.calls[1][0])).toMatchObject({
      routing_fields_expected: [
        'routing_outcome',
        'task_type',
        'subtask_type',
        'context_complexity',
        'reasoning_complexity',
        'risk_level',
        'execution_mode',
        'requires_tools',
      ],
      routing_fields_missing: [
        'task_type',
        'context_complexity',
        'reasoning_complexity',
        'risk_level',
        'execution_mode',
      ],
    });
  });

  test.each(['kilo-auto/efficient', 'kilo-auto/frontier'])(
    'excludes a recorded %s answer saved as unavailable despite decision evidence',
    async alias => {
      for (const routing_outcome of [
        ROUTING_OUTCOME_CODES.unavailable,
        ROUTING_OUTCOME_CODES.fallback,
      ]) {
        await observeUsageRecordCompletion(
          usage,
          async () => recorded,
          undefined,
          autoMetadata(alias, { ...freshPick, routing_outcome })
        );
      }
      expect(info).toHaveBeenCalledTimes(2);
      const [unavailable, fallback] = info.mock.calls.map(([log]) => JSON.parse(log));
      expect(unavailable).toMatchObject({ outcome: 'recorded' });
      expect(unavailable).not.toHaveProperty('auto_routing_tier');
      expect(unavailable).not.toHaveProperty('routing_fields_expected');
      expect(unavailable).not.toHaveProperty('routing_fields_missing');
      expect(fallback).toMatchObject({
        auto_routing_tier: alias === KILO_AUTO_FRONTIER_MODEL.id ? 'frontier' : 'efficient',
        routing_fields_missing: [],
      });
      expect(fallback.routing_fields_expected).toEqual(
        expect.arrayContaining(['routing_outcome', 'picked_model', 'requires_tools'])
      );
    }
  );

  test('uses a saved decision to expect a dispatch outcome even if that field is missing', async () => {
    const metadata = autoMetadata('kilo-auto/frontier', { ...freshPick, routing_outcome: null });
    await observeUsageRecordCompletion(usage, async () => recorded, undefined, metadata);
    expect(JSON.parse(info.mock.calls[0][0])).toMatchObject({
      routing_fields_missing: ['routing_outcome'],
    });
  });

  test('includes a saved switch reason when the switch flag is missing', async () => {
    const metadata = autoMetadata('kilo-auto/frontier', {
      ...freshPick,
      model_switched: null,
      switch_reason: SWITCH_REASON_CODES.cost,
    });
    await observeUsageRecordCompletion(usage, async () => recorded, undefined, metadata);
    const event = JSON.parse(info.mock.calls[0][0]);
    expect(event.routing_fields_expected).toContain('switch_reason');
    expect(event.routing_fields_missing).toEqual(['model_switched']);
  });

  test('counts a lost switch flag when the incumbent differed from the fresh winner', async () => {
    const metadata = autoMetadata('kilo-auto/frontier', {
      ...freshPick,
      picked_model: 'retained-incumbent',
      model_switched: null,
    });
    await observeUsageRecordCompletion(usage, async () => recorded, undefined, metadata);
    const event = JSON.parse(info.mock.calls[0][0]);
    expect(event.routing_fields_expected).not.toContain('switch_reason');
    expect(event.routing_fields_missing).toEqual(['model_switched']);
  });

  test.each(['thinking', 'instant'])(
    'expects the switch flag only when the saved %s variant differs from the fresh winner',
    async pickedVariant => {
      const metadata = autoMetadata('kilo-auto/frontier', {
        ...freshPick,
        classification_source: CLASSIFICATION_SOURCE_CODES.cache,
        picked_variant: pickedVariant,
        fresh_pick_variant: 'instant',
        model_switched: null,
      });
      await observeUsageRecordCompletion(usage, async () => recorded, undefined, metadata);
      const event = JSON.parse(info.mock.calls[0][0]);
      expect(event.routing_fields_expected).not.toContain('switch_reason');
      expect(event.routing_fields_missing).toEqual(
        pickedVariant === 'thinking' ? ['model_switched'] : []
      );
    }
  );

  test.each(['picked_model', 'fresh_pick_model'] as const)(
    'counts the missing switch flag when known variants differ and %s is missing',
    async missingModel => {
      const metadata = autoMetadata('kilo-auto/frontier', {
        ...freshPick,
        classification_source: CLASSIFICATION_SOURCE_CODES.cache,
        [missingModel]: null,
        picked_variant: 'thinking',
        fresh_pick_variant: 'instant',
        model_switched: null,
      });
      await observeUsageRecordCompletion(usage, async () => recorded, undefined, metadata);
      const event = JSON.parse(info.mock.calls[0][0]);
      expect(event.routing_fields_expected).not.toContain('switch_reason');
      expect(event.routing_fields_missing).toEqual([missingModel, 'model_switched']);
    }
  );

  test.each([
    { variants: ['high'], count: 1, expected: true },
    { variants: ['high', 'low'], count: 2, expected: true },
    { variants: [null], count: 1, expected: false },
    { variants: ['high', null], count: 2, expected: false },
    { variants: ['high'], count: 2, expected: false },
    { variants: [], count: 0, expected: false },
  ])(
    'infers a missing fresh variant when every candidate in a complete ranking has one: %j',
    async ({ variants, count, expected }) => {
      const metadata = autoMetadata('kilo-auto/frontier', {
        ...freshPick,
        routing_candidates: variants.map(variant => ({
          ...freshPick.routing_candidates[0],
          variant,
        })),
        routing_candidate_count: count,
        fresh_pick_variant: null,
      });
      await observeUsageRecordCompletion(usage, async () => recorded, undefined, metadata);
      const event = JSON.parse(info.mock.calls[0][0]);
      expect(event.routing_fields_expected.includes('fresh_pick_variant')).toBe(expected);
      expect(event.routing_fields_missing).toEqual(expected ? ['fresh_pick_variant'] : []);
    }
  );

  test.each([
    { fresh_pick_variant: 'high' },
    { routing_mode_override: ROUTING_MODE_OVERRIDE_CODES.low_confidence },
  ])('recognizes a fallback with a partial ranking snapshot: %j', async ranking => {
    const metadata = autoMetadata('kilo-auto/efficient', {
      routing_outcome: ROUTING_OUTCOME_CODES.fallback,
      ...ranking,
    });
    await observeUsageRecordCompletion(usage, async () => recorded, undefined, metadata);
    const event = JSON.parse(info.mock.calls[0][0]);
    const [retainedField] = Object.keys(ranking);
    expect(event.routing_fields_expected).toContain(retainedField);
    expect(event.routing_fields_missing).toEqual(
      expect.arrayContaining([
        'picked_model',
        'fresh_pick_model',
        'routing_mode_setting',
        'routing_candidates',
      ])
    );
    expect(event.routing_fields_missing).not.toContain(retainedField);
  });

  test('omits routing coverage for legacy, classifier, manual, other strategies and unsuccessful writes', async () => {
    const metadata = autoMetadata('kilo-auto/frontier', freshPick);
    await observeUsageRecordCompletion(
      usage,
      async () => recorded,
      undefined,
      autoMetadata('kilo-auto/frontier')
    );
    await observeUsageRecordCompletion(
      { ...usage, model: 'auto-routing/classifier' },
      async () => recorded,
      undefined,
      metadata
    );
    for (const alias of [null, 'kilo-auto/free', 'kilo-auto/org', 'kilo-auto/custom/org/pool']) {
      await observeUsageRecordCompletion(
        usage,
        async () => recorded,
        undefined,
        autoMetadata(alias, freshPick)
      );
    }
    await observeUsageRecordCompletion(
      usage,
      async () => ({ ...recorded, wasRedelivery: true }),
      undefined,
      metadata
    );
    await observeUsageRecordCompletion(usage, async () => null, undefined, metadata);
    expect(info).toHaveBeenCalledTimes(7);
    expect(warn).toHaveBeenCalledTimes(1);
    for (const [log] of [...info.mock.calls, ...warn.mock.calls]) {
      expect(JSON.parse(log)).not.toHaveProperty('routing_fields_expected');
    }
  });

  test.each([false, true])(
    'logs every nonproduction completion, including duplicate=%s',
    async wasRedelivery => {
      const result = { ...recorded, wasRedelivery };
      jest.spyOn(Math, 'random').mockReturnValue(1);
      expect(await observeUsageRecordCompletion(usage, async () => result)).toBe(result);
      expect(info).toHaveBeenCalledTimes(1);
      expect(JSON.parse(info.mock.calls[0][0])).toEqual({
        level: 'info',
        event: 'usage_record_completion',
        sample_rate: 1,
        usage_id: usage.id,
        outcome: wasRedelivery ? 'duplicate' : 'recorded',
        entrypoint: 'unknown',
        writer_caller: 'unknown',
        duration_ms: expect.any(Number),
        event_age_ms: expect.any(Number),
        execution_region: 'fra1',
      });
      expect(warn).not.toHaveBeenCalled();
      expect(JSON.stringify(info.mock.calls)).not.toContain('sensitive');
    }
  );

  test.each([false, true])(
    'defaults production to full logging, including duplicate=%s',
    async wasRedelivery => {
      process.env.VERCEL_ENV = 'production';
      const random = jest.spyOn(Math, 'random').mockReturnValue(1);
      const result = { ...recorded, wasRedelivery };
      const write = jest.fn(async () => result);
      expect(await observeUsageRecordCompletion(usage, write)).toBe(result);
      expect(write).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledTimes(1);
      expect(JSON.parse(info.mock.calls[0][0])).toMatchObject({
        outcome: wasRedelivery ? 'duplicate' : 'recorded',
        sample_rate: 1,
      });
      expect(random).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    }
  );

  test.each([
    { node: 'production', vercel: 'production', target: undefined, rate: 0.01 },
    { node: 'production', vercel: 'production', target: 'staging', rate: 0.01 },
    { node: 'test', vercel: 'production', target: 'staging', rate: 0.01 },
    { node: 'production', vercel: undefined, target: 'staging', rate: 0.01 },
    { node: 'production', vercel: 'preview', target: undefined, rate: 1 },
    { node: 'production', vercel: 'development', target: undefined, rate: 1 },
    { node: 'production', vercel: undefined, target: undefined, rate: 0.01 },
    { node: 'test', vercel: undefined, target: undefined, rate: 1 },
    { node: 'development', vercel: undefined, target: undefined, rate: 1 },
    { node: undefined, vercel: undefined, target: undefined, rate: 1 },
  ] as const)(
    'uses deployment context for success sampling: %j',
    async ({ node, vercel, target, rate }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        NODE_ENV: node ?? 'test',
        VERCEL_ENV: vercel,
        VERCEL_TARGET_ENV: target,
        USAGE_RECORD_COMPLETION_SAMPLE_RATE: rate === 1 ? '0' : '0.01',
      });
      if (node === undefined) Reflect.deleteProperty(process.env, 'NODE_ENV');
      const random = jest.spyOn(Math, 'random').mockReturnValue(0.005);
      expect(await observeUsageRecordCompletion(usage, async () => recorded)).toBe(recorded);
      expect(info).toHaveBeenCalledTimes(1);
      expect(JSON.parse(info.mock.calls[0][0]).sample_rate).toBe(rate);
      expect(random).toHaveBeenCalledTimes(rate === 1 ? 0 : 1);
    }
  );

  test.each([
    { value: '0', random: 0, emitted: false, rate: 0 },
    { value: '0.01', random: 0.009999, emitted: true, rate: 0.01 },
    { value: '0.1', random: 0.099999, emitted: true, rate: 0.1 },
    { value: '0.1', random: 0.1, emitted: false, rate: 0.1 },
    { value: ' 0.25 ', random: 0.2, emitted: true, rate: 0.25 },
    { value: '1', random: 1, emitted: true, rate: 1 },
  ])('uses the configured production probability: %j', async ({ value, random, emitted, rate }) => {
    process.env.VERCEL_ENV = 'production';
    process.env.USAGE_RECORD_COMPLETION_SAMPLE_RATE = value;
    jest.spyOn(Math, 'random').mockReturnValue(random);
    for (const wasRedelivery of [false, true]) {
      const result = { ...recorded, wasRedelivery };
      const write = jest.fn(async () => result);
      expect(await observeUsageRecordCompletion(usage, write)).toBe(result);
      expect(write).toHaveBeenCalledTimes(1);
    }
    expect(info).toHaveBeenCalledTimes(emitted ? 2 : 0);
    for (const [value] of info.mock.calls) {
      expect(JSON.parse(value).sample_rate).toBe(rate);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  test.each(['', ' ', 'invalid', '0.1junk', '-0.1', '1.01', 'NaN', 'Infinity'])(
    'falls back to 100%% for invalid configuration %j',
    async value => {
      process.env.VERCEL_ENV = 'production';
      process.env.USAGE_RECORD_COMPLETION_SAMPLE_RATE = value;
      const random = jest.spyOn(Math, 'random').mockReturnValue(1);
      await observeUsageRecordCompletion(usage, async () => recorded);
      expect(JSON.parse(info.mock.calls[0][0]).sample_rate).toBe(1);
      expect(info).toHaveBeenCalledTimes(1);
      expect(random).not.toHaveBeenCalled();
    }
  );

  test.each(['preview', 'development', undefined])(
    'ignores the production override in nonproduction VERCEL_ENV=%s',
    async vercelEnv => {
      process.env.USAGE_RECORD_COMPLETION_SAMPLE_RATE = '0';
      jest.replaceProperty(process, 'env', { ...process.env, VERCEL_ENV: vercelEnv });
      jest.spyOn(Math, 'random').mockReturnValue(1);
      await observeUsageRecordCompletion(usage, async () => recorded);
      expect(JSON.parse(info.mock.calls[0][0]).sample_rate).toBe(1);
    }
  );

  test.each(['queue', 'region_handoff'] as const)(
    'retains finite %s caller context without changing the write result',
    async writerCaller => {
      expect(
        await observeUsageRecordCompletion(usage, async () => recorded, {
          entrypoint: 'writer_endpoint',
          writer_caller: writerCaller,
        })
      ).toBe(recorded);
      expect(JSON.parse(info.mock.calls[0][0])).toMatchObject({
        entrypoint: 'writer_endpoint',
        writer_caller: writerCaller,
      });
    }
  );

  test('includes trace_id in completion logs only when a trace context was provided', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    await observeUsageRecordCompletion(usage, async () => recorded, {
      entrypoint: 'writer_endpoint',
      writer_caller: 'queue',
      trace_id: traceId,
    });
    expect(JSON.parse(info.mock.calls[0][0])).toMatchObject({ trace_id: traceId });
    info.mockClear();
    await observeUsageRecordCompletion(usage, async () => recorded, {
      entrypoint: 'writer_endpoint',
      writer_caller: 'queue',
    });
    expect(JSON.parse(info.mock.calls[0][0])).not.toHaveProperty('trace_id');
  });

  test('waits for the full operation and measures monotonic elapsed time', async () => {
    let now = 100;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(usage.created_at) + 2000);
    const delayed = Promise.withResolvers<typeof recorded>();
    const work = observeUsageRecordCompletion(usage, () => delayed.promise);
    expect(info).not.toHaveBeenCalled();
    now = 375;
    delayed.resolve(recorded);
    expect(await work).toBe(recorded);
    expect(JSON.parse(info.mock.calls[0][0])).toMatchObject({
      duration_ms: 275,
      event_age_ms: 2000,
    });
  });

  test('distinguishes null outcomes from thrown failures without exposing errors', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.USAGE_RECORD_COMPLETION_SAMPLE_RATE = '0';
    const random = jest.spyOn(Math, 'random').mockReturnValue(1);
    expect(await observeUsageRecordCompletion(usage, async () => null)).toBeNull();
    const failure = new Error('sensitive exception with SQL and credentials');
    await expect(
      observeUsageRecordCompletion(usage, async () => {
        throw failure;
      })
    ).rejects.toBe(failure);
    expect(
      warn.mock.calls.map(([value]) => {
        const log = JSON.parse(value);
        return { outcome: log.outcome, sample_rate: log.sample_rate };
      })
    ).toEqual([
      { outcome: 'not_recorded', sample_rate: 1 },
      { outcome: 'error', sample_rate: 1 },
    ]);
    expect(random).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive');
  });

  test.each([0, 0.5])(
    'preserves results/errors with broken console and random=%s',
    async random => {
      process.env.VERCEL_ENV = 'production';
      process.env.USAGE_RECORD_COMPLETION_SAMPLE_RATE = '0.01';
      jest.spyOn(Math, 'random').mockReturnValue(random);
      info.mockImplementation(() => {
        throw new Error('synthetic log failure');
      });
      warn.mockImplementation(() => {
        throw new Error('synthetic log failure');
      });
      expect(await observeUsageRecordCompletion(usage, async () => recorded)).toBe(recorded);
      const duplicate = { ...recorded, wasRedelivery: true };
      expect(await observeUsageRecordCompletion(usage, async () => duplicate)).toBe(duplicate);
      expect(info).toHaveBeenCalledTimes(random === 0 ? 2 : 0);
      expect(await observeUsageRecordCompletion(usage, async () => null)).toBeNull();
      const failure = new Error('original write failure');
      await expect(
        observeUsageRecordCompletion(usage, async () => {
          throw failure;
        })
      ).rejects.toBe(failure);
    }
  );

  test('handles database-shaped timestamps, clock skew and unknown timestamps/regions safely', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse(usage.created_at) + 2000);
    await observeUsageRecordCompletion(
      { ...usage, created_at: '2026-04-29 01:16:12.945+00' },
      async () => recorded
    );
    expect(JSON.parse(info.mock.calls[0][0]).event_age_ms).toBe(2000);
    jest.spyOn(Date, 'now').mockReturnValue(0);
    await observeUsageRecordCompletion(usage, async () => recorded);
    expect(JSON.parse(info.mock.calls[1][0]).event_age_ms).toBe(0);
    process.env.VERCEL_REGION = 'sensitive-unexpected-value';
    await observeUsageRecordCompletion(
      { ...usage, created_at: 'sensitive-invalid-timestamp' },
      async () => recorded
    );
    const log = JSON.parse(info.mock.calls[2][0]);
    expect(log).not.toHaveProperty('event_age_ms');
    expect(log.execution_region).toBe('unknown');
    expect(JSON.stringify(info.mock.calls)).not.toContain('sensitive');
  });
});

/** Shape of the drizzle wrapper: a message carrying the statement, plus a cause. */
function drizzleError(cause: Record<string, unknown>) {
  const error = new Error(
    'Failed query: WITH microdollar_usage_ins AS (...) params: 3f5826e7,You are Kilo,134.82.68.167'
  );
  error.name = 'DrizzleQueryError';
  (error as unknown as { cause: unknown }).cause = Object.assign(new Error('driver'), cause);
  return error;
}

describe('describeDatabaseError', () => {
  test('extracts driver fields from the wrapped cause', () => {
    const described = describeDatabaseError(
      drizzleError({
        code: '23505',
        constraint: 'PK_a71b90d910e7882358c3defe8e2',
        table: 'microdollar_usage',
        routine: '_bt_check_unique',
      })
    );
    expect(described).toEqual({
      name: 'DrizzleQueryError',
      code: '23505',
      constraint: 'PK_a71b90d910e7882358c3defe8e2',
      table: 'microdollar_usage',
      routine: '_bt_check_unique',
    });
  });

  // The whole point of this helper: nothing it returns may carry the statement or
  // its interpolated parameters, which include prompt text and the client IP.
  test('returns no field containing the statement or its parameters', () => {
    const described = describeDatabaseError(
      drizzleError({ code: '23505', table: 'microdollar_usage' })
    );
    const serialized = JSON.stringify(described);
    expect(serialized).not.toContain('You are Kilo');
    expect(serialized).not.toContain('134.82.68.167');
    expect(serialized).not.toContain('microdollar_usage_ins');
    expect(serialized).not.toContain('params:');
  });

  test('omits detail, which PostgreSQL fills with the conflicting values', () => {
    const described = describeDatabaseError(
      drizzleError({
        code: '23505',
        table: 'microdollar_usage',
        detail: 'Key (id)=(3f5826e7-b563-4850-b34d-d9e4cd3978fc) already exists.',
      })
    );
    expect(JSON.stringify(described)).not.toContain('already exists');
  });

  test('walks a nested cause chain', () => {
    const inner = Object.assign(new Error('driver'), { code: '40P01' });
    const middle = Object.assign(new Error('mid'), { cause: inner });
    const outer = Object.assign(new Error('outer'), { cause: middle });
    expect(describeDatabaseError(outer).code).toBe('40P01');
  });

  test('degrades to nulls for a non-database error', () => {
    expect(describeDatabaseError(new Error('boom'))).toEqual({
      name: 'Error',
      code: null,
      constraint: null,
      table: null,
      routine: null,
    });
  });

  test('does not throw on null or a primitive', () => {
    expect(describeDatabaseError(null).code).toBeNull();
    expect(describeDatabaseError('nope').code).toBeNull();
  });
});

describe('isDependencyUnavailableError', () => {
  test('ignores Drizzle wrapper message text so prompt params cannot trigger a 503', () => {
    const error = new Error(
      'Failed query: insert ... params: please explain timeout exceeded when trying to connect'
    );
    error.name = 'DrizzleQueryError';
    Object.assign(error, {
      cause: Object.assign(new Error('duplicate key'), { code: '23505' }),
    });
    expect(isDependencyUnavailableError(error)).toBe(false);
  });

  test('still matches the driver cause message under a Failed query wrapper', () => {
    const error = new Error('Failed query: insert ... params: harmless');
    error.name = 'DrizzleQueryError';
    Object.assign(error, { cause: new Error('timeout exceeded when trying to connect') });
    expect(isDependencyUnavailableError(error)).toBe(true);
  });
});

describe('stackFramesUnderHeader', () => {
  // The regression this exists to prevent: `error.stack` opens with
  // `name: message`, so copying it verbatim onto a redacted error puts the
  // interpolated statement straight back into the Sentry event.
  test('drops the original header, which contains the statement', () => {
    const stack = stackFramesUnderHeader(
      drizzleError({ code: '23505', table: 'microdollar_usage' }),
      'Error: insertUsageRecord failed (code=23505)'
    );
    expect(stack).not.toContain('You are Kilo');
    expect(stack).not.toContain('134.82.68.167');
    expect(stack).not.toContain('microdollar_usage_ins');
    expect(stack).not.toContain('params:');
    expect(stack).not.toContain('Failed query');
  });

  test('keeps the frames, so the throw site survives redaction', () => {
    const error = new Error('secret message');
    error.stack = 'Error: secret message\n    at inner (chunk.js:1:1)\n    at outer (chunk.js:2:2)';
    expect(stackFramesUnderHeader(error, 'Error: redacted')).toBe(
      'Error: redacted\n    at inner (chunk.js:1:1)\n    at outer (chunk.js:2:2)'
    );
  });

  test('removes a multi-line message in full', () => {
    const error = new Error('line one\nline two\nparams: secret');
    error.stack = 'Error: line one\nline two\nparams: secret\n    at inner (chunk.js:1:1)';
    expect(stackFramesUnderHeader(error, 'Error: redacted')).toBe(
      'Error: redacted\n    at inner (chunk.js:1:1)'
    );
  });

  // A client-controlled value, such as a user agent, can contain a stack trace and
  // is interpolated into the message. Anchoring on the first frame-shaped line would
  // start the slice inside the message and carry the remaining parameters — client
  // IP, city — into the result.
  test('does not leak parameters when a parameter itself contains a stack trace', () => {
    const userAgent = 'Fix this:\n    at handler (app.js:10:5)\n    at run (app.js:2:1)';
    const error = new Error(
      `Failed query: WITH microdollar_usage_ins AS (...)\nparams: 3f5826e7,${userAgent},134.82.68.167,Miami`
    );
    error.name = 'DrizzleQueryError';

    const stack = stackFramesUnderHeader(error, 'Error: redacted');

    expect(stack).not.toContain('134.82.68.167');
    expect(stack).not.toContain('Miami');
    expect(stack).not.toContain('Fix this');
    expect(stack).not.toContain('app.js');
    expect(stack).not.toContain('params:');
  });

  // Fails closed: an unrecognised header means the message boundary is unknown.
  test('emits no frames when the stack does not start with the expected header', () => {
    const error = new Error('secret params: 134.82.68.167');
    error.stack = 'SomethingElse: unrelated\n    at inner (chunk.js:1:1)';
    expect(stackFramesUnderHeader(error, 'Error: redacted')).toBe('Error: redacted');
  });

  test('handles an empty message, whose header is the name alone', () => {
    const error = new Error('');
    error.stack = 'Error\n    at inner (chunk.js:1:1)';
    expect(stackFramesUnderHeader(error, 'Error: redacted')).toBe(
      'Error: redacted\n    at inner (chunk.js:1:1)'
    );
  });

  test('drops non-frame lines that survive the strip', () => {
    const error = new Error('boom');
    error.stack = 'Error: boom\ntrailing junk\n    at inner (chunk.js:1:1)';
    expect(stackFramesUnderHeader(error, 'Error: redacted')).toBe(
      'Error: redacted\n    at inner (chunk.js:1:1)'
    );
  });

  test('falls back to the header alone when there are no frames', () => {
    const error = new Error('boom');
    error.stack = 'Error: boom';
    expect(stackFramesUnderHeader(error, 'Error: redacted')).toBe('Error: redacted');
  });

  test('returns the header for a non-error', () => {
    expect(stackFramesUnderHeader('nope', 'Error: redacted')).toBe('Error: redacted');
    expect(stackFramesUnderHeader(null, 'Error: redacted')).toBe('Error: redacted');
  });
});

describe('isUsageRowConflict', () => {
  test('is true for the usage row primary key', () => {
    expect(isUsageRowConflict(drizzleError({ code: '23505', table: 'microdollar_usage' }))).toBe(
      true
    );
  });

  test('is true for the usage metadata primary key, also keyed by the delivery id', () => {
    expect(
      isUsageRowConflict(drizzleError({ code: '23505', table: 'microdollar_usage_metadata' }))
    ).toBe(true);
  });

  test.each([
    ['microdollar_usage_v2', 'microdollar_usage_v2_id_created_at_pk'],
    ['microdollar_usage_v2_2026_12', 'microdollar_usage_v2_2026_12_pkey'],
  ])(
    'recognizes the fixed delivery key on %s with or without table details',
    (table, constraint) => {
      expect(isUsageRowConflict(drizzleError({ code: '23505', table }))).toBe(true);
      expect(isUsageRowConflict(drizzleError({ code: '23505', constraint }))).toBe(true);
    }
  );

  // These MUST stay retryable: two concurrent writes can both pass the
  // `WHERE NOT EXISTS` guard for a new value, and the retry then skips the insert.
  test.each([
    'http_ip',
    'http_user_agent',
    'system_prompt_kind',
    'ja4_digest',
    'vercel_ip_city',
    'finish_reason',
    'usage_machine',
    'usage_session',
  ])('is false for the deduplicated lookup table %s', table => {
    expect(isUsageRowConflict(drizzleError({ code: '23505', table }))).toBe(false);
  });

  test('falls back to the constraint name when the driver omits table', () => {
    expect(
      isUsageRowConflict(
        drizzleError({ code: '23505', constraint: 'PK_a71b90d910e7882358c3defe8e2' })
      )
    ).toBe(true);
    expect(isUsageRowConflict(drizzleError({ code: '23505', constraint: 'http_ip_pkey' }))).toBe(
      false
    );
  });

  test.each([
    ['serialization failure', '40001'],
    ['deadlock', '40P01'],
    ['statement timeout', '57014'],
    ['connection failure', '08006'],
  ])('is false for %s, which a retry can resolve', (_label, code) => {
    expect(isUsageRowConflict(drizzleError({ code, table: 'microdollar_usage' }))).toBe(false);
  });

  test('is false for an error with no driver code', () => {
    expect(isUsageRowConflict(new Error('boom'))).toBe(false);
  });
});

describe('createPhaseTimer', () => {
  test('records each phase duration and the running total', () => {
    let now = 1_000;
    const timer = createPhaseTimer(() => now);
    now = 1_010;
    timer.mark('validate');
    now = 1_035;
    timer.mark('dedupe_check');
    now = 6_035;
    timer.mark('write');
    expect(timer.phases()).toEqual([
      { phase: 'validate', ms: 10 },
      { phase: 'dedupe_check', ms: 25 },
      { phase: 'write', ms: 5_000 },
    ]);
    expect(timer.totalMs()).toBe(5_035);
  });
});

describe('readPoolGauges', () => {
  test('reports the in-process pool counters, not Supavisor stats', () => {
    expect(readPoolGauges()).toEqual({ total: 4, idle: 1, waiting: 0 });
  });
});

describe('shouldEmitUsageRecordTiming', () => {
  test('always emits at or above the slow threshold', () => {
    expect(shouldEmitUsageRecordTiming(1_000, () => 1)).toBe(true);
    expect(shouldEmitUsageRecordTiming(50_000, () => 1)).toBe(true);
  });

  test('samples a small fraction of fast requests for a baseline', () => {
    expect(shouldEmitUsageRecordTiming(5, () => 0.005)).toBe(true);
    expect(shouldEmitUsageRecordTiming(5, () => 0.01)).toBe(false);
    expect(shouldEmitUsageRecordTiming(5, () => 0.05)).toBe(false);
    expect(shouldEmitUsageRecordTiming(5, () => 0.5)).toBe(false);
  });
});

describe('parseTraceContext', () => {
  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const headers = (values: Record<string, string>) => ({
    get(name: string) {
      return values[name] ?? null;
    },
  });

  test.each([
    ['oversized', `v=${'a'.repeat(512)}`],
    ['CRLF', 'congo=ok\r\ninjected=1'],
    ['non-printable ASCII', 'congo=bad\u0001value'],
  ])(
    'drops a malformed tracestate (%s) while preserving a valid traceparent',
    (_label, tracestate) => {
      expect(parseTraceContext(headers({ traceparent, tracestate }))).toEqual({
        traceparent,
        traceId,
      });
    }
  );

  test('drops the entire context when traceparent is malformed', () => {
    expect(
      parseTraceContext(
        headers({
          traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          tracestate: 'congo=t61rcWkgMzE',
        })
      )
    ).toBeUndefined();
  });
});

describe('emitUsageRecordTiming', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('includes trace_id only when a trace context was provided', () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const timing = {
      usageId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      outcome: 'recorded' as const,
      totalMs: 12,
      phases: [{ phase: 'write', ms: 12 }],
      poolBefore: { total: 1, idle: 1, waiting: 0 },
      poolAfter: { total: 1, idle: 1, waiting: 0 },
      poolWaitingPeak: 0,
    };
    emitUsageRecordTiming({ ...timing, traceId });
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      type: 'usage_record_timing',
      trace_id: traceId,
    });
    emitUsageRecordTiming(timing);
    expect(JSON.parse(log.mock.calls[1][0])).not.toHaveProperty('trace_id');
  });
});
