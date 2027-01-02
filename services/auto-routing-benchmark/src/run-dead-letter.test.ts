import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { KILO_API_BENCHMARK_CATALOG_SCOPE } from '@kilocode/uts-contracts';
import {
  UTS_TEST_MINT_URL,
  mintingStsBinding,
  utsBotTokenAnswer,
} from './test-support/uts-bot-token';
import type * as DbModule from './db';
import type { RunModelRow, RunRow } from './db';
import type * as SchedulerModule from './scheduler';
import { DECIDER_CASES } from './datasets/decider-cases';

vi.mock('./db', async importOriginal => {
  const actual = await importOriginal<typeof DbModule>();
  return {
    ...actual,
    copyRemeasureBaselines: vi.fn(),
    reuseDeciderCaseResults: vi.fn(),
    getLiveContainerLanes: vi.fn(),
    getRunWithModels: vi.fn(),
    markProfilesFailedForEntries: vi.fn(),
    markProfilesFailedForRun: vi.fn(),
    markProfilesReadyForRun: vi.fn(),
    markRunCompleted: vi.fn(),
    markRunFailed: vi.fn(),
    recordLaneFailure: vi.fn(),
  };
});

vi.mock('./scheduler', async importOriginal => {
  const actual = await importOriginal<typeof SchedulerModule>();
  return {
    ...actual,
    claimScheduledChunks: vi.fn(),
    deferChunk: vi.fn(),
    deferNoModelCallChunk: vi.fn(),
    getChunk: vi.fn(),
    recoverChunks: vi.fn(),
    scheduleRunChunks: vi.fn(),
  };
});

import {
  getLiveContainerLanes,
  getRunWithModels,
  markProfilesFailedForEntries,
  markProfilesFailedForRun,
  markProfilesReadyForRun,
  markRunCompleted,
  markRunFailed,
  recordLaneFailure,
} from './db';
import {
  claimScheduledChunks,
  deferChunk,
  deferNoModelCallChunk,
  getChunk,
  recoverChunks,
  scheduleRunChunks,
  type SchedulerClaim,
} from './scheduler';
import { processDeadLetter } from './run';

const queueSend = vi.fn();
const queueSendBatch = vi.fn();
const schedulerFirst = vi.fn();
const schedulerAll = vi.fn();
const schedulerRun = vi.fn();
const schedulerPrepare = vi.fn((sql: string) => {
  const statement = {
    first: ((...args: unknown[]) => schedulerFirst(sql, ...args)) as typeof schedulerFirst,
    all: schedulerAll,
    run: schedulerRun,
  };
  return { ...statement, bind: vi.fn(() => statement) };
});
const runId = 'profile-dead-1';
const claim = {
  id: 'chunk-27',
  run_id: runId,
  model: 'b/dead',
  variant: 'high',
  rep: 0,
  chunk: 27,
  case_ids: JSON.stringify([DECIDER_CASES[27].id]),
  slot: 3,
  token: 'owned-token',
  attempts: 2,
  throttle_deferrals: 0,
  catalog_deferrals: 0,
  lease_reclaims: 0,
} satisfies SchedulerClaim;
const env = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  BENCH_DB: { prepare: schedulerPrepare } as unknown as D1Database,
  BENCH_QUEUE: { send: queueSend, sendBatch: queueSendBatch },
  BENCHMARK_SCHEDULER_CONFIG: '{}',
  KILO_CLI_API_URL: 'http://localhost:3000',
  STS: mintingStsBinding({}),
} as unknown as Env;

function deadLetterMessage() {
  return {
    runId,
    kind: 'decider' as const,
    model: claim.model,
    claimId: claim.id,
    claimToken: claim.token,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  schedulerFirst.mockImplementation(async (sql?: string) =>
    typeof sql === 'string' && sql.includes('RETURNING token') ? { token: 'dispatch-lease' } : null
  );
  schedulerAll.mockResolvedValue({ results: [] });
  schedulerRun.mockResolvedValue({ meta: { changes: 0 } });
  queueSend.mockResolvedValue(undefined);
  vi.mocked(getChunk).mockResolvedValue(claim);
  vi.mocked(deferChunk).mockResolvedValue('deferred');
  vi.mocked(deferNoModelCallChunk).mockResolvedValue('deferred');
  vi.mocked(claimScheduledChunks).mockResolvedValue([]);
  vi.mocked(recoverChunks).mockResolvedValue([]);
  vi.mocked(scheduleRunChunks).mockResolvedValue(true);
  vi.mocked(getLiveContainerLanes).mockResolvedValue(0);
});

function expectNoDirectLaneDeath() {
  expect(recordLaneFailure).not.toHaveBeenCalled();
  expect(markRunCompleted).not.toHaveBeenCalled();
  expect(markRunFailed).not.toHaveBeenCalled();
  expect(markProfilesFailedForEntries).not.toHaveBeenCalled();
  expect(markProfilesReadyForRun).not.toHaveBeenCalled();
}

describe('processDeadLetter — scheduler claims', () => {
  it('defers only queued matching ownership without revoking a live execution', async () => {
    await processDeadLetter(env, deadLetterMessage());
    expect(getChunk).not.toHaveBeenCalled();
    // A dead-lettered message never reached the model, so the release refunds the attempt
    // instead of spending the block's last one.
    expect(deferNoModelCallChunk).toHaveBeenCalledWith(
      env.BENCH_DB,
      claim.id,
      claim.token,
      expect.any(Number),
      true
    );
    expect(deferChunk).not.toHaveBeenCalled();
    expect(recoverChunks).toHaveBeenCalledWith(env.BENCH_DB, expect.any(Number));
    expect(claimScheduledChunks).toHaveBeenCalled();
    expect(queueSendBatch).not.toHaveBeenCalled();
    expectNoDirectLaneDeath();
  });

  it('ignores stale ownership while still dispatching other work', async () => {
    vi.mocked(getChunk).mockResolvedValue(null);
    await processDeadLetter(env, { ...deadLetterMessage(), claimToken: 'stale-token' });
    expect(getChunk).not.toHaveBeenCalled();
    expect(deferNoModelCallChunk).toHaveBeenCalledWith(
      env.BENCH_DB,
      claim.id,
      'stale-token',
      expect.any(Number),
      true
    );
    expect(claimScheduledChunks).toHaveBeenCalled();
    expectNoDirectLaneDeath();
  });

  it('dispatches a replacement using the newly claimed token rather than the dead message', async () => {
    const next = { ...claim, id: 'next-chunk', token: 'fresh-token', model: 'other/model' };
    vi.mocked(claimScheduledChunks).mockResolvedValueOnce([next]).mockResolvedValue([]);
    await processDeadLetter(env, deadLetterMessage());
    expect(queueSendBatch).toHaveBeenCalledWith([
      {
        body: {
          runId,
          kind: 'decider',
          model: 'other/model',
          claimId: 'next-chunk',
          claimToken: 'fresh-token',
        },
      },
    ]);
    expect(queueSend).not.toHaveBeenCalled();
    expectNoDirectLaneDeath();
  });

  it('propagates reconciliation failures so the DLQ message can be retried', async () => {
    vi.mocked(recoverChunks).mockRejectedValueOnce(new Error('D1 transient'));
    await expect(processDeadLetter(env, deadLetterMessage())).rejects.toThrow('D1 transient');
    expect(claimScheduledChunks).not.toHaveBeenCalled();
    expectNoDirectLaneDeath();
  });

  it('drops malformed messages without touching claims or lane accounting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await processDeadLetter(env, { nope: true });
      expect(getChunk).not.toHaveBeenCalled();
      expect(deferChunk).not.toHaveBeenCalled();
      expect(claimScheduledChunks).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('benchmark_deadletter_invalid_message')
      );
      expectNoDirectLaneDeath();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('processDeadLetter — run state lookups', () => {
  it('propagates transient run-state read failures for a benchmark job', async () => {
    vi.mocked(getRunWithModels).mockRejectedValueOnce(new Error('D1_ERROR: overloaded'));
    await expect(
      processDeadLetter(env, { runId, kind: 'classifier', model: 'b/dead' })
    ).rejects.toThrow('D1_ERROR: overloaded');
    expectNoDirectLaneDeath();
  });

  it('warns and settles when the run row is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(getRunWithModels).mockResolvedValueOnce(null);
    try {
      await processDeadLetter(env, { runId, kind: 'classifier', model: 'b/dead' });
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({ event: 'benchmark_deadletter_run_not_running', runId })
      );
      expectNoDirectLaneDeath();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('processDeadLetter — legacy migration', () => {
  function mockRun(
    status: 'running' | 'completed' | 'failed' = 'running',
    organizationId: string | null = DEFAULT_BENCHMARK_ORG_ID
  ) {
    const run: RunRow = {
      id: runId,
      router: 'efficient',
      kind: 'decider',
      status,
      started_at: '2026-08-07T09:00:00.000Z',
      completed_at: null,
      error: null,
      min_accuracy: 0.7,
      accuracy_noise_band: 0.05,
      frontier_min_accuracy_delta: 0,
      switch_cost_factor: 3,
      best_accuracy_switch_threshold: 0.05,
      max_concurrency: 0,
      benchmark_user_id: DEFAULT_BENCHMARK_USER_ID,
      benchmark_org_id: organizationId,
      repetitions: 2,
      classifier_max_p95_latency_ms: null,
      engine_identity: '',
      purpose: 'platform',
      measurement_revision: 2,
      // A run the dead letter re-materializes is current work: the cutover fence retires
      // only runs without this marker.
      admission_marker: 'marker-dead-letter',
      plan_fingerprint: null,
    };
    const models: RunModelRow[] = [
      {
        run_id: runId,
        model: 'b/dead',
        variant: 'high',
        enqueued: true,
        reasoning_effort: 'high',
      },
      {
        run_id: runId,
        model: 'b/dead',
        variant: 'low',
        enqueued: true,
        reasoning_effort: 'low',
      },
    ];
    vi.mocked(getRunWithModels).mockResolvedValue({ run, models });
  }

  it('materializes legacy work under its persisted execution scope', async () => {
    const organizationId = DEFAULT_BENCHMARK_ORG_ID;
    mockRun('running', organizationId);
    const catalogUrl = `http://localhost:3000/api/organizations/${organizationId}/models`;
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const headers = new Headers(init?.headers);
      if (url.href === UTS_TEST_MINT_URL) {
        if (typeof init?.body !== 'string') throw new Error('Expected a JSON token request.');
        expect(init?.method).toBe('POST');
        expect(JSON.parse(init.body)).toEqual({
          account: DEFAULT_BENCHMARK_USER_ID,
          audience: KILO_API_AUDIENCE,
          scope: KILO_API_BENCHMARK_CATALOG_SCOPE,
        });
        return Response.json(minted);
      }
      if (url.href === catalogUrl) {
        expect(headers.get('authorization')).toBe(`Bearer ${minted.access_token}`);
        expect(headers.get('X-KiloCode-OrganizationId')).toBe(organizationId);
        return Response.json({
          data: [
            {
              id: 'b/dead',
              supported_parameters: ['tools'],
              opencode: {
                variants: {
                  high: { reasoning: { effort: 'high' } },
                  low: { reasoning: { effort: 'low' } },
                },
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected fixture request: ${url.href}`);
    });
    try {
      await processDeadLetter(env, {
        runId,
        kind: 'decider',
        model: 'b/dead',
        rep: 99,
        shard: 8,
        chunk: 999,
        caseIds: ['obsolete-case'],
      });
      expect(scheduleRunChunks).toHaveBeenCalledWith(env.BENCH_DB, {
        runId,
        entries: [
          { model: 'b/dead', variant: 'high' },
          { model: 'b/dead', variant: 'low' },
        ],
        repetitions: 2,
        caseIds: DECIDER_CASES.map(c => c.id),
        chunkSize: 1,
      });
      expect(deferChunk).not.toHaveBeenCalled();
      expect(claimScheduledChunks).toHaveBeenCalled();
      expectNoDirectLaneDeath();
    } finally {
      fetcher.mockRestore();
    }
  });

  it('fails a running legacy run without an org snapshot instead of minting a token', async () => {
    mockRun('running', null);
    const fetcher = vi.spyOn(globalThis, 'fetch');
    try {
      await processDeadLetter(env, { runId, kind: 'decider', model: 'b/dead' });
      expect(fetcher).not.toHaveBeenCalled();
      expect(scheduleRunChunks).not.toHaveBeenCalled();
      expect(markProfilesFailedForRun).toHaveBeenCalledWith(env.BENCH_DB, runId, {
        failureClass: 'run_init_failed',
        reason: 'Benchmark run is missing its execution identity.',
      });
      expect(markRunFailed).toHaveBeenCalledWith(
        env.BENCH_DB,
        runId,
        'Benchmark run is missing its execution identity.'
      );
    } finally {
      fetcher.mockRestore();
    }
  });

  it('propagates transient run-state read failures in the legacy decider path', async () => {
    vi.mocked(getRunWithModels).mockRejectedValueOnce(new Error('D1_ERROR: overloaded'));
    await expect(
      processDeadLetter(env, { runId, kind: 'decider', model: 'b/dead' })
    ).rejects.toThrow('D1_ERROR: overloaded');
    expect(scheduleRunChunks).not.toHaveBeenCalled();
    expectNoDirectLaneDeath();
  });

  it.each(['completed', 'failed'] as const)('does not initialize a %s legacy run', async status => {
    mockRun(status);
    await processDeadLetter(env, { runId, kind: 'decider', model: 'b/dead' });
    expect(scheduleRunChunks).not.toHaveBeenCalled();
    expect(claimScheduledChunks).toHaveBeenCalled();
    expectNoDirectLaneDeath();
  });
});
