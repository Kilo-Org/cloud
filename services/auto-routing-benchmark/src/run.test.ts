import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CaseResultRow } from './db';
import { chunkArray } from '@kilocode/worker-utils/chunk-array';
import {
  BenchmarkJobMessageSchema,
  buildClassifierMessages,
  clearEngineIdentityCache,
  computeEngineIdentity,
  formatDailyCronSchedule,
  getDeciderContainerInstanceName,
  PLATFORM_SYNC_CRON,
  PLATFORM_SYNC_SCHEDULE,
  runCasesWithConcurrency,
  summarize,
} from './run';
import { deciderCasesForRouter, ENGINE_IDENTITY_REVISION } from './measurement-revision';
import { pickClassifierWinner } from './winner';
import { DECIDER_CASES, FRONTIER_CASES } from './datasets/decider-cases';
import { BenchmarkKindSchema } from '@kilocode/auto-routing-contracts';

function makeRow(overrides: Partial<CaseResultRow> = {}): CaseResultRow {
  return {
    run_id: 'run-1',
    model: 'model/a',
    variant: '',
    case_id: 'case-1',
    route_key: null,
    score: 1,
    latency_ms: 100,
    cost_usd: 0.001,
    input_tokens: null,
    cached_input_tokens: null,
    output_tokens: null,
    reasoning_tokens: null,
    error: null,
    fallback_reason: null,
    route_hit: null,
    retried: null,
    exit_code: null,
    output_prefix: null,
    event_count: null,
    last_event_types: null,
    tool_calls: null,
    tool_names: null,
    step_count: null,
    final_finish_reason: null,
    rep: 0,
    timed_out: 0,
    prompt_revision: 2,
    copied_from_run_id: null,
    ...overrides,
  };
}

describe('summarize — classifier kind', () => {
  it('averages token categories only over rows reporting each category', () => {
    const [summary] = summarize(
      [
        makeRow({ input_tokens: 10, cached_input_tokens: 0, output_tokens: 3 }),
        makeRow({ input_tokens: 15, output_tokens: 4, reasoning_tokens: 8 }),
        makeRow(),
      ],
      'classifier'
    );
    expect(summary).toMatchObject({
      avgInputTokens: 12.5,
      avgCachedInputTokens: 0,
      avgOutputTokens: 3.5,
      avgReasoningTokens: 8,
    });
  });

  it('returns null token averages when no row reports usage', () => {
    expect(summarize([makeRow()], 'decider')[0]).toMatchObject({
      avgInputTokens: null,
      avgCachedInputTokens: null,
      avgOutputTokens: null,
      avgReasoningTokens: null,
    });
  });

  it('groups all classifier rows under * route key', () => {
    const rows: CaseResultRow[] = [
      makeRow({
        model: 'model/a',
        case_id: 'c1',
        route_key: null,
        score: 1,
        latency_ms: 100,
        cost_usd: 0.001,
      }),
      makeRow({
        model: 'model/a',
        case_id: 'c2',
        route_key: null,
        score: 0.5,
        latency_ms: 200,
        cost_usd: 0.002,
      }),
    ];

    const summaries = summarize(rows, 'classifier');
    expect(summaries).toHaveLength(1);
    const [s] = summaries;
    expect(s.model).toBe('model/a');
    expect(s.routeKey).toBe('*');
    expect(s.cases).toBe(2);
  });

  it('computes accuracy correctly', () => {
    const rows: CaseResultRow[] = [
      makeRow({ score: 1.0 }),
      makeRow({ case_id: 'c2', score: 0.5 }),
      makeRow({ case_id: 'c3', score: 0.0 }),
    ];

    const [s] = summarize(rows, 'classifier');
    // (1.0 + 0.5 + 0.0) / 3 = 0.5
    expect(s.accuracy).toBe(0.5);
  });

  it('computes avgCostUsd excluding null cost rows', () => {
    const rows: CaseResultRow[] = [
      makeRow({ case_id: 'c1', cost_usd: 0.002 }),
      makeRow({ case_id: 'c2', cost_usd: null }),
      makeRow({ case_id: 'c3', cost_usd: 0.004 }),
    ];

    const [s] = summarize(rows, 'classifier');
    // (0.002 + 0.004) / 2 = 0.003
    expect(s.avgCostUsd).toBe(0.003);
  });

  it('returns null avgCostUsd when all cost_usd are null', () => {
    const rows: CaseResultRow[] = [
      makeRow({ case_id: 'c1', cost_usd: null }),
      makeRow({ case_id: 'c2', cost_usd: null }),
    ];

    const [s] = summarize(rows, 'classifier');
    expect(s.avgCostUsd).toBeNull();
  });

  it('computes p50LatencyMs', () => {
    const rows: CaseResultRow[] = [
      makeRow({ case_id: 'c1', latency_ms: 100 }),
      makeRow({ case_id: 'c2', latency_ms: 300 }),
      makeRow({ case_id: 'c3', latency_ms: 200 }),
    ];

    const [s] = summarize(rows, 'classifier');
    // sorted: [100, 200, 300], floor(3/2) = 1 → 200
    expect(s.p50LatencyMs).toBe(200);
  });

  it('counts errors correctly', () => {
    const rows: CaseResultRow[] = [
      makeRow({ case_id: 'c1', score: 0, error: 'timeout' }),
      makeRow({ case_id: 'c2', score: 1, error: null }),
      makeRow({ case_id: 'c3', score: 0, error: 'rate_limit' }),
    ];

    const [s] = summarize(rows, 'classifier');
    expect(s.errors).toBe(2);
    // error rows have score 0 which drags accuracy down
    expect(s.accuracy).toBe(Number((1 / 3).toFixed(4)));
  });

  it('computes routeAccuracy from route hits, counting failed cases as misses', () => {
    const rows: CaseResultRow[] = [
      makeRow({ case_id: 'c1', route_hit: true }),
      makeRow({ case_id: 'c2', route_hit: true }),
      makeRow({ case_id: 'c3', route_hit: false }),
      makeRow({ case_id: 'c4', score: 0, error: 'http_500', route_hit: false }),
    ];

    const [s] = summarize(rows, 'classifier');
    expect(s.routeAccuracy).toBe(0.5);
  });

  it('leaves routeAccuracy null when no row carries a route hit', () => {
    const [s] = summarize([makeRow({ route_key: 'implementation/code_generation' })], 'decider');
    expect(s.routeAccuracy).toBeNull();
  });
});

describe('summarize — exact-pair identity', () => {
  it('groups two variants of one model separately', () => {
    const rows: CaseResultRow[] = [
      makeRow({
        model: 'model/a',
        variant: 'xhigh',
        case_id: 'c1',
        route_key: 'implementation/code_generation',
        score: 1,
      }),
      makeRow({
        model: 'model/a',
        variant: 'max',
        case_id: 'c1',
        route_key: 'implementation/code_generation',
        score: 0,
      }),
    ];
    const summaries = summarize(rows, 'decider');
    expect(summaries).toHaveLength(2);
    const xhigh = summaries.find(s => s.variant === 'xhigh');
    const max = summaries.find(s => s.variant === 'max');
    expect(xhigh?.accuracy).toBe(1);
    expect(max?.accuracy).toBe(0);
  });

  it('emits null variant when stored as empty string', () => {
    const [s] = summarize(
      [makeRow({ variant: '', route_key: 'implementation/code_generation' })],
      'decider'
    );
    expect(s.variant).toBeNull();
  });
});

describe('summarize — decider kind', () => {
  it('groups by taxonomy route key', () => {
    const rows: CaseResultRow[] = [
      makeRow({
        model: 'model/a',
        case_id: 'impl-1',
        route_key: 'implementation/code_generation',
        score: 1,
      }),
      makeRow({
        model: 'model/a',
        case_id: 'impl-2',
        route_key: 'implementation/code_generation',
        score: 0,
      }),
      makeRow({
        model: 'model/a',
        case_id: 'debug-1',
        route_key: 'debugging/bug_fixing',
        score: 1,
      }),
      makeRow({
        model: 'model/b',
        case_id: 'impl-3',
        route_key: 'implementation/code_generation',
        score: 1,
      }),
    ];

    const summaries = summarize(rows, 'decider');
    expect(summaries).toHaveLength(3);

    const aImpl = summaries.find(
      s => s.model === 'model/a' && s.routeKey === 'implementation/code_generation'
    );
    expect(aImpl?.cases).toBe(2);
    expect(aImpl?.accuracy).toBe(0.5);

    const aDebug = summaries.find(
      s => s.model === 'model/a' && s.routeKey === 'debugging/bug_fixing'
    );
    expect(aDebug?.cases).toBe(1);
    expect(aDebug?.accuracy).toBe(1);

    const bImpl = summaries.find(
      s => s.model === 'model/b' && s.routeKey === 'implementation/code_generation'
    );
    expect(bImpl?.cases).toBe(1);
  });

  it('uses * fallback when route key is null', () => {
    const rows: CaseResultRow[] = [makeRow({ route_key: null, score: 1 })];
    const [s] = summarize(rows, 'decider');
    expect(s.routeKey).toBe('*');
  });

  it('computes avgLatencyMs as rounded mean', () => {
    const rows: CaseResultRow[] = [
      makeRow({ case_id: 'c1', route_key: 'implementation/code_generation', latency_ms: 100 }),
      makeRow({ case_id: 'c2', route_key: 'implementation/code_generation', latency_ms: 301 }),
    ];

    const [s] = summarize(rows, 'decider');
    expect(s.avgLatencyMs).toBe(Math.round((100 + 301) / 2));
  });

  it('handles single-element groups for p50', () => {
    const rows: CaseResultRow[] = [
      makeRow({ route_key: 'implementation/code_generation', latency_ms: 500 }),
    ];
    const [s] = summarize(rows, 'decider');
    expect(s.p50LatencyMs).toBe(500);
  });
});

describe('runCasesWithConcurrency', () => {
  it('processes all items exactly once', async () => {
    const processed: number[] = [];
    await runCasesWithConcurrency([1, 2, 3, 4, 5], 2, async item => {
      processed.push(item);
    });
    expect(processed.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it('processes empty array without error', async () => {
    await expect(runCasesWithConcurrency([], 4, async () => {})).resolves.toBeUndefined();
  });

  it('respects the concurrency cap', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const concurrency = 3;

    await runCasesWithConcurrency(
      Array.from({ length: 10 }, (_, i) => i),
      concurrency,
      async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Yield to allow other workers to start
        await new Promise(resolve => setTimeout(resolve, 0));
        inFlight--;
      }
    );

    expect(maxInFlight).toBeLessThanOrEqual(concurrency);
    expect(maxInFlight).toBeGreaterThan(0);
  });

  it('works when concurrency exceeds item count', async () => {
    const processed: number[] = [];
    await runCasesWithConcurrency([1, 2], 10, async item => {
      processed.push(item);
    });
    expect(processed.sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it('propagates errors from the callback', async () => {
    await expect(
      runCasesWithConcurrency([1], 1, async () => {
        throw new Error('test error');
      })
    ).rejects.toThrow('test error');
  });
});

describe('computeEngineIdentity', () => {
  it('is deterministic for a given kind', () => {
    expect(computeEngineIdentity('classifier')).toBe(computeEngineIdentity('classifier'));
    expect(computeEngineIdentity('decider')).toBe(computeEngineIdentity('decider'));
  });

  it('differs between classifier and decider datasets', () => {
    expect(computeEngineIdentity('classifier')).not.toBe(computeEngineIdentity('decider'));
  });

  it('keeps the deployed identities, so a measurement revision re-measures only its cases', () => {
    expect(computeEngineIdentity('decider', 'efficient')).toBe('efficient:v1:6649fed2');
    expect(computeEngineIdentity('decider', 'frontier')).toBe('frontier:v1:a80048f2');
  });

  it('is versioned (carries the engine version prefix)', () => {
    expect(computeEngineIdentity('decider')).toMatch(/^efficient:v\d+:[0-9a-f]{8}$/);
    expect(computeEngineIdentity('classifier')).toMatch(/^efficient:v1:[0-9a-f]{8}$/);
  });

  it('defaults to efficient and keeps the classifier shared', () => {
    expect(computeEngineIdentity('decider')).toBe(computeEngineIdentity('decider', 'efficient'));
    expect(computeEngineIdentity('classifier', 'frontier')).toBe(
      computeEngineIdentity('classifier')
    );
  });

  it('selects the frontier dataset and hashes every selected input', () => {
    expect(deciderCasesForRouter('efficient', ENGINE_IDENTITY_REVISION)).toBe(DECIDER_CASES);
    expect(deciderCasesForRouter('frontier', ENGINE_IDENTITY_REVISION)).toBe(FRONTIER_CASES);
    expect(FRONTIER_CASES.every(c => c.tier === 'frontier')).toBe(true);
    expect(computeEngineIdentity('decider', 'frontier')).not.toBe(computeEngineIdentity('decider'));
    for (const router of ['efficient', 'frontier'] as const) {
      let hash = 0x811c9dc5;
      const signature = JSON.stringify(deciderCasesForRouter(router, ENGINE_IDENTITY_REVISION));
      for (let i = 0; i < signature.length; i++) {
        hash ^= signature.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
      expect(computeEngineIdentity('decider', router)).toBe(
        `${router}:v1:${(hash >>> 0).toString(16).padStart(8, '0')}`
      );
    }
  });
});

describe('computeEngineIdentity memoization', () => {
  afterEach(() => {
    clearEngineIdentityCache();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('serializes the dataset once for repeated calls sharing a normalized key', () => {
    clearEngineIdentityCache();
    const stringify = vi.spyOn(JSON, 'stringify');
    const first = computeEngineIdentity('classifier', 'frontier');
    const second = computeEngineIdentity('classifier');
    expect(second).toBe(first);
    expect(computeEngineIdentity('decider', 'efficient')).toBe(computeEngineIdentity('decider'));
    expect(stringify).toHaveBeenCalledTimes(2);
  });

  it('recomputes after the cache TTL expires', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    clearEngineIdentityCache();
    const stringify = vi.spyOn(JSON, 'stringify');
    const first = computeEngineIdentity('decider', 'efficient');
    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    expect(computeEngineIdentity('decider', 'efficient')).toBe(first);
    expect(stringify).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(computeEngineIdentity('decider', 'efficient')).toBe(first);
    expect(stringify).toHaveBeenCalledTimes(2);
  });

  it('recomputes after explicit cache invalidation', () => {
    clearEngineIdentityCache();
    const stringify = vi.spyOn(JSON, 'stringify');
    const first = computeEngineIdentity('decider', 'frontier');
    clearEngineIdentityCache();
    const second = computeEngineIdentity('decider', 'frontier');
    expect(second).toBe(first);
    expect(stringify).toHaveBeenCalledTimes(2);
  });
});

describe('pickClassifierWinner', () => {
  const summary = (model: string, accuracy: number, avgCostUsd: number | null) => ({
    model,
    routeKey: '*' as const,
    accuracy,
    avgCostUsd,
    avgInputTokens: null,
    avgCachedInputTokens: null,
    avgOutputTokens: null,
    avgReasoningTokens: null,
    avgLatencyMs: 100,
    p50LatencyMs: 90,
    p95LatencyMs: 90,
    cases: 36,
    errors: 0,
    timeouts: 0,
    routeAccuracy: null,
  });

  it('picks the cheapest model meeting the threshold', () => {
    const winner = pickClassifierWinner(
      [summary('pricy', 0.95, 0.01), summary('cheap', 0.9, 0.001), summary('weak', 0.5, 0.0001)],
      0.7
    );
    expect(winner?.model).toBe('cheap');
  });

  it('falls back to highest accuracy when nothing meets the threshold', () => {
    const winner = pickClassifierWinner([summary('a', 0.5, 0.001), summary('b', 0.6, 0.01)], 0.9);
    expect(winner?.model).toBe('b');
  });

  it('treats null cost as most expensive', () => {
    const winner = pickClassifierWinner(
      [summary('nocost', 0.95, null), summary('cheap', 0.9, 0.001)],
      0.7
    );
    expect(winner?.model).toBe('cheap');
  });

  it('ignores decider route summaries and returns null when nothing is graded', () => {
    expect(
      pickClassifierWinner(
        [{ ...summary('m', 1, 0.001), routeKey: 'implementation/code_generation' as const }],
        0.7
      )
    ).toBeNull();
    expect(pickClassifierWinner([], 0.7)).toBeNull();
  });

  // helper with explicit p95LatencyMs
  const summaryWithLatency = (
    model: string,
    accuracy: number,
    avgCostUsd: number | null,
    p95: number | null = 90
  ) => ({
    model,
    routeKey: '*' as const,
    accuracy,
    avgCostUsd,
    avgInputTokens: null,
    avgCachedInputTokens: null,
    avgOutputTokens: null,
    avgReasoningTokens: null,
    avgLatencyMs: 100,
    p50LatencyMs: 80,
    p95LatencyMs: p95,
    timeouts: 0,
    routeAccuracy: null,
    cases: 36,
    errors: 0,
  });

  it('latency gate: picks cheapest within budget when both meet accuracy and latency', () => {
    const winner = pickClassifierWinner(
      [
        summaryWithLatency('fast-cheap', 0.9, 0.001, 800),
        summaryWithLatency('fast-pricy', 0.95, 0.01, 500),
        summaryWithLatency('slow', 0.9, 0.0005, 1500),
      ],
      0.7,
      1000
    );
    expect(winner?.model).toBe('fast-cheap');
  });

  it('latency gate fallback: picks lowest p95 among accuracy-meeting when none in budget', () => {
    const winner = pickClassifierWinner(
      [
        summaryWithLatency('almost', 0.9, 0.001, 1200),
        summaryWithLatency('closest', 0.85, 0.002, 1100),
        summaryWithLatency('way-off', 0.9, 0.0005, 2000),
      ],
      0.8,
      1000
    );
    expect(winner?.model).toBe('closest');
  });

  it('null budget disables latency gate', () => {
    const winner = pickClassifierWinner(
      [
        summaryWithLatency('cheap-slow', 0.9, 0.001, 5000),
        summaryWithLatency('pricy-fast', 0.95, 0.01, 100),
      ],
      0.7,
      null
    );
    expect(winner?.model).toBe('cheap-slow');
  });

  it('null p95 on summary fails non-null latency constraint', () => {
    const winner = pickClassifierWinner(
      [
        summaryWithLatency('no-p95', 0.9, 0.001, null),
        summaryWithLatency('has-p95', 0.85, 0.01, 800),
      ],
      0.7,
      1000
    );
    // no-p95 fails the gate (null p95 cannot meet non-null constraint)
    // has-p95 meets both → wins
    expect(winner?.model).toBe('has-p95');
  });
});

describe('summarize — p95 and timeouts', () => {
  it('computes p95LatencyMs using nearest-rank formula', () => {
    // 20 rows, sorted latencies at 95th percentile: ceil(0.95*20)-1 = 18
    const rows = Array.from({ length: 20 }, (_, i) =>
      makeRow({ case_id: `c${i}`, latency_ms: (i + 1) * 100 })
    );
    const [s] = summarize(rows, 'classifier');
    // sorted latencies: [100, 200, ..., 2000], index 18 = 1900
    expect(s.p95LatencyMs).toBe(1900);
  });

  it('counts timeouts', () => {
    const rows = [
      makeRow({ case_id: 'c1', timed_out: 1 }),
      makeRow({ case_id: 'c2', timed_out: 0 }),
      makeRow({ case_id: 'c3', timed_out: 1 }),
    ];
    const [s] = summarize(rows, 'classifier');
    expect(s.timeouts).toBe(2);
  });

  it('aggregates multi-rep rows correctly (same case_id different rep)', () => {
    const rows = [
      makeRow({ case_id: 'c1', rep: 0, score: 1, latency_ms: 100 }),
      makeRow({ case_id: 'c1', rep: 1, score: 0, latency_ms: 200 }),
      makeRow({ case_id: 'c2', rep: 0, score: 1, latency_ms: 150 }),
      makeRow({ case_id: 'c2', rep: 1, score: 1, latency_ms: 250 }),
    ];
    const [s] = summarize(rows, 'classifier');
    expect(s.cases).toBe(4);
    expect(s.accuracy).toBe(0.75);
  });
});

describe('decider scheduler message compatibility', () => {
  it('accepts token-owned claims without legacy chunk ownership', () => {
    const message = {
      runId: 'r1',
      kind: 'decider',
      model: 'm1',
      claimId: 'chunk-1',
      claimToken: 'lease-1',
    };
    expect(BenchmarkJobMessageSchema.parse(message)).toEqual(message);
  });

  it('accepts scheduler wakeups without a claim', () => {
    const message = { runId: 'r1', kind: 'decider', model: 'm1', schedulerWake: true };
    expect(BenchmarkJobMessageSchema.parse(message)).toEqual(message);
  });

  it.each(['claimId', 'claimToken'])('rejects empty %s values', field => {
    expect(
      BenchmarkJobMessageSchema.safeParse({
        runId: 'r1',
        kind: 'decider',
        model: 'm1',
        claimId: 'chunk-1',
        claimToken: 'lease-1',
        [field]: '',
      }).success
    ).toBe(false);
  });

  it('retains pre-scheduler payloads for whole-run migration', () => {
    const legacy = {
      runId: 'r1',
      kind: 'decider',
      model: 'm1',
      variant: 'max',
      rep: 2,
      shard: 1,
      shardCount: 4,
      caseIds: ['a'],
      chunk: 0,
      chunkSize: 1,
      importedChunks: [0],
    };
    expect(BenchmarkJobMessageSchema.parse(legacy)).toEqual(legacy);
  });

  it('accepts every canonical benchmark kind in a queue message', () => {
    for (const kind of BenchmarkKindSchema.options) {
      const message = { runId: 'r1', kind, model: 'm1' };
      expect(BenchmarkJobMessageSchema.parse(message)).toEqual(message);
    }
    expect(
      BenchmarkJobMessageSchema.safeParse({ runId: 'r1', kind: 'unknown', model: 'm1' }).success
    ).toBe(false);
  });

  it('keeps nullable variants and optional classifier repetition compatible', () => {
    expect(
      BenchmarkJobMessageSchema.parse({
        runId: 'r1',
        kind: 'decider',
        model: 'm1',
        variant: null,
      }).variant
    ).toBeNull();
    expect(
      BenchmarkJobMessageSchema.parse({ runId: 'r1', kind: 'classifier', model: 'm1' }).rep
    ).toBeUndefined();
  });

  it('retains run-scoped container identity only for legacy cleanup', () => {
    expect(
      getDeciderContainerInstanceName({
        runId: 'legacy',
        model: 'm1',
        variant: 'max',
        rep: 2,
        shard: 3,
      })
    ).toBe('legacy:m1:max:2:3');
  });
});

describe('classifier message fan-out', () => {
  it('buildClassifierMessages: produces models × reps × chunks messages with case IDs', () => {
    const cases72 = Array.from({ length: 72 }, (_, i) => ({ id: `case-${i}` }));
    const chunks = chunkArray(cases72, 4);
    expect(chunks).toHaveLength(18);

    const models = ['model/a', 'model/b'];
    const repetitions = 3;
    const messages = buildClassifierMessages('run-test', models, repetitions, chunks);

    expect(messages).toHaveLength(models.length * repetitions * chunks.length);

    for (let rep = 0; rep < repetitions; rep++) {
      const forRep = messages.filter(m => m.body.rep === rep);
      expect(forRep).toHaveLength(models.length * chunks.length);
    }

    for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
      const forChunk = messages.filter(m => m.body.chunk === chunkIdx);
      expect(forChunk).toHaveLength(models.length * repetitions);
      for (const { body } of forChunk) {
        expect(body.kind).toBe('classifier');
        expect(body.caseIds).toEqual(chunks[chunkIdx].map(c => c.id));
      }
    }
  });
});

describe('platform sync cron parity', () => {
  it('matches wrangler.jsonc triggers and derives the schedule from the cron', () => {
    const source = readFileSync(resolve(import.meta.dirname ?? '.', '../wrangler.jsonc'), 'utf8');
    const errors: ParseError[] = [];
    const config = parseJsonc(source, errors, { allowTrailingComma: true }) as {
      triggers?: { crons?: string[] };
    };
    expect(errors).toEqual([]);

    const crons = config.triggers?.crons ?? [];
    expect(crons).toContain(PLATFORM_SYNC_CRON);
    expect(PLATFORM_SYNC_CRON).toBe('0 5 * * *');
    expect(PLATFORM_SYNC_SCHEDULE).toBe(formatDailyCronSchedule(PLATFORM_SYNC_CRON));
    expect(PLATFORM_SYNC_SCHEDULE).toBe('daily at 05:00 UTC');
  });

  it('rejects non-daily or out-of-range cron expressions', () => {
    expect(formatDailyCronSchedule('15 6 * * *')).toBe('daily at 06:15 UTC');
    expect(() => formatDailyCronSchedule('* * * * *')).toThrow();
    expect(() => formatDailyCronSchedule('0 5 * * 1')).toThrow();
    expect(() => formatDailyCronSchedule('60 5 * * *')).toThrow();
    expect(() => formatDailyCronSchedule('0 24 * * *')).toThrow();
  });
});
