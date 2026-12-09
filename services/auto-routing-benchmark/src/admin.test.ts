import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import {
  UTS_TEST_MINT_URL,
  mintingStsBinding,
  utsBotTokenAnswer,
} from './test-support/uts-bot-token';
import {
  BenchmarkModelSummarySchema,
  BenchmarkRegistryResponseSchema,
  BenchmarkRunSchema,
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
  benchmarkPairKey,
  routingTableKvKey,
  TAXONOMY_ROUTE_KEYS,
  type BenchmarkConfig,
  type PolicySettingOverrides,
  type BenchmarkRun,
  type RoutingTable,
} from '@kilocode/auto-routing-contracts';
import {
  KILO_API_AUDIENCE,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
} from '@kilocode/uts-contracts';
import { app } from './index';
import { STS_ENV, stsBearer, stsOnlyFetch, warmStsVerifier } from './test-support/sts-request-auth';
import type * as DbModule from './db';
import type * as ExecutableModelsModule from './executable-models';
import type * as ProfilesModule from './profiles';
import type * as SchedulerModule from './scheduler';
import type * as EligibilityModule from './probe/eligibility';
import { PROBE_ROUTE_KEYS } from './probe/eligibility';
import { claimScheduledChunks, recoverChunks, scheduleRunChunks } from './scheduler';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { CLASSIFIER_CASES } from './datasets/classifier-cases';
import { computeEngineIdentity, publishPlatformRoutingTable } from './run';
import {
  ACTIVE_MEASUREMENT_REVISION,
  deciderCasesForRouter,
  MEASUREMENT_REVISION,
} from './measurement-revision';
import { BenchmarkModelCatalogSchema } from './platform-models';
import { fetchExecutableBenchmarkModelCatalog } from './executable-models';
import {
  loadSubscriptionSnapshot,
  type SubscriptionOwner,
  type SubscriptionSnapshot,
} from './subscriptions';

const TEST_CONFIG: BenchmarkConfig = {
  router: 'efficient',
  accuracyNoiseBand: 0.05,
  classifierModels: ['google/gemini-2.5-flash-lite', 'google/gemini-2.5-flash'],
  deciderModels: [{ id: 'google/gemini-2.5-flash-lite' }, { id: 'anthropic/claude-sonnet-4.6' }],
  minAccuracy: 0.7,
  productionTokenProfile: null,
  switchHorizonTurns: null,
  benchmarkUserId: null,
  benchmarkOrgId: null,
  updatedAt: null,
  updatedBy: null,
};

// getConfigRows result that mapConfigRows resolves back to TEST_CONFIG.
const TEST_CONFIG_ROWS = {
  config: {
    id: 1 as const,
    router: 'efficient' as const,
    accuracy_noise_band: 0.05,
    frontier_min_accuracy_delta: 0,
    min_accuracy: TEST_CONFIG.minAccuracy,
    switch_cost_factor: 3,
    best_accuracy_switch_threshold: 0.05,
    production_token_profile: null,
    switch_horizon_turns: null,
    low_confidence_threshold: null,
    max_concurrency: 80,
    user_max_concurrency: 40,
    benchmark_user_id: TEST_CONFIG.benchmarkUserId,
    benchmark_org_id: TEST_CONFIG.benchmarkOrgId,
    classifier_repetitions: 1,
    decider_repetitions: 1,
    classifier_max_p95_latency_ms: 1000,
    policy_overrides: null,
    policy_computed: null,
    updated_at: '2026-06-01T00:00:00.000Z',
    updated_by: null,
  },
  classifierModels: TEST_CONFIG.classifierModels,
  deciderModels: TEST_CONFIG.deciderModels.map(m => ({
    model: m.id,
    variant: null,
    reasoning_effort: null,
  })),
};

// Stubs: the db module is mocked at its function boundary (drizzle generates
// the SQL, so statement-level stubbing would couple tests to its internals).

vi.mock('./executable-models', () => ({
  fetchExecutableBenchmarkModelCatalog: vi.fn(),
}));

vi.mock('./scheduler', async importOriginal => ({
  ...(await importOriginal<typeof SchedulerModule>()),
  claimScheduledChunks: vi.fn(),
  recoverChunks: vi.fn(),
  scheduleRunChunks: vi.fn(),
}));

// These tests publish a fully measured pool; the ineligible branch is covered by
// `src/probe/eligibility.test.ts` and `src/probe/publish.test.ts`.
const missingProbeResults = vi.hoisted(() =>
  vi.fn<(db: unknown, params: unknown) => Promise<Set<string>>>(async () => new Set<string>())
);
vi.mock('./probe/eligibility', async importOriginal => ({
  ...(await importOriginal<typeof EligibilityModule>()),
  pairsMissingProbeResults: missingProbeResults,
}));

vi.mock('./db', async importOriginal => {
  const actual = await importOriginal<typeof DbModule>();
  return {
    ...actual,
    getConfigRows: vi.fn(),
    replaceConfig: vi.fn(),
    listRuns: vi.fn(),
    listRunningRunIds: vi.fn(),
    listRunProgressCounts: vi.fn(),
    listRunTotals: vi.fn(),
    listRunModelIds: vi.fn(),
    listRunModelTotals: vi.fn(),
    getLatestRoutingTable: vi.fn(),
    getClassifierWinner: vi.fn(),
    getLatestSummariesByModel: vi.fn(),
    insertRun: vi.fn(),
    getRunWithModels: vi.fn(),
    countCaseResultsByLane: vi.fn().mockResolvedValue([]),
    listLaneFailures: vi.fn().mockResolvedValue([]),
    reuseDeciderCaseResults: vi.fn().mockResolvedValue(0),
    listQueuedRemeasures: vi.fn().mockResolvedValue([]),
    copyRemeasureBaselines: vi.fn().mockResolvedValue(0),
    settleRemeasuresForRun: vi.fn().mockResolvedValue('published'),
    markStaleRunsFailed: vi.fn(),
    listStaleRunningDeciderRuns: vi.fn(),
    listPendingCurrentProfiles: vi.fn(),
    syncPlatformRegistryRows: vi.fn(),
    listReadyCurrentProfilesForEntries: vi.fn(),
    getSummariesForRuns: vi.fn(),
    getRoutingCaseResultsForEntries: vi.fn().mockResolvedValue([]),
    countCurrentProfilesByStatus: vi.fn(),
    listCurrentPlatformProfileStatuses: vi.fn(),
    listCurrentFailedProfiles: vi.fn().mockResolvedValue([]),
    requeueRetryableCurrentProfiles: vi.fn(),
    countRequeueableCurrentProfiles: vi.fn().mockResolvedValue(0),
    markProfilesFailedForRun: vi.fn(),
    markProfilesRunningForRun: vi.fn(),
    markProfilesReadyForRun: vi.fn(),
    getQueueRunOccupancy: vi.fn(),
    getRunningRun: vi.fn(),
    getLiveContainerLanes: vi.fn(),
    existsNewerCompletedRun: vi.fn(),
    saveRoutingTable: vi.fn(),
  };
});

vi.mock('./profiles', async importOriginal => {
  const actual = await importOriginal<typeof ProfilesModule>();
  return {
    ...actual,
    registerProfiles: vi.fn(),
    lookupProfileStatuses: vi.fn(),
  };
});

import {
  getConfigRows,
  getClassifierWinner,
  getLatestRoutingTable,
  getLatestSummariesByModel,
  getQueueRunOccupancy,
  getRunningRun,
  getLiveContainerLanes,
  existsNewerCompletedRun,
  insertRun,
  MAX_RUNNING_RUNS_PER_QUEUE,
  getRunWithModels,
  listPendingCurrentProfiles,
  markProfilesFailedForRun,
  markProfilesRunningForRun,
  listReadyCurrentProfilesForEntries,
  getSummariesForRuns,
  syncPlatformRegistryRows,
  listCurrentFailedProfiles,
  listCurrentPlatformProfileStatuses,
  countCurrentProfilesByStatus,
  requeueRetryableCurrentProfiles,
  listRuns,
  listRunningRunIds,
  listRunProgressCounts,
  listRunTotals,
  listRunModelIds,
  listRunModelTotals,
  listStaleRunningDeciderRuns,
  markStaleRunsFailed,
  replaceConfig,
  saveRoutingTable,
} from './db';
import { lookupProfileStatuses, ProfileQuotaExceededError, registerProfiles } from './profiles';

const tokenGet = vi.fn<() => Promise<string>>();
const queueSendBatch = vi.fn();
const queueSend = vi.fn();

let sqlite: DatabaseSync;

function schedulerDatabase(db: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const bound = (params: unknown[]) => ({
        bind(...values: unknown[]) {
          return bound(values);
        },
        async first() {
          return db.prepare(sql).get(...(params as never[])) ?? null;
        },
        async all() {
          return { results: db.prepare(sql).all(...(params as never[])) };
        },
        async run() {
          return { meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes) } };
        },
      });
      return bound([]);
    },
    async batch(statements: D1PreparedStatement[]) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

const env = {
  ...STS_ENV,
  INTERNAL_API_SECRET_PROD: { get: tokenGet },
  STS: mintingStsBinding({
    INTERNAL_API_SECRET: 'bench-token',
  }),
  BENCH_DB: undefined,
  BENCH_QUEUE: { sendBatch: queueSendBatch, send: queueSend },
  BENCHMARK_SCHEDULER_CONFIG: '{}',
  AUTO_ROUTING_CONFIG: {
    put: vi.fn(),
    get: vi.fn(),
    getWithMetadata: vi.fn().mockResolvedValue({ value: null, metadata: null }),
    delete: vi.fn(),
  },
  KILO_WEB_API_BASE_URL: 'https://app.test',
} as unknown as Env;

const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
const executionCtx = {
  waitUntil,
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function request(path: string, init: RequestInit = {}) {
  return app.request(`https://bench.example.com${path}`, init, env, executionCtx);
}

async function authedGet(path: string) {
  return request(path, {
    headers: { authorization: `Bearer ${await stsBearer('GET', path.split('?')[0] ?? path)}` },
  });
}

async function authedPost(path: string, body: unknown) {
  return request(path, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await stsBearer('POST', path.split('?')[0] ?? path)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

async function authedPut(path: string, body: unknown, extraHeaders: Record<string, string> = {}) {
  return request(path, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${await stsBearer('PUT', path.split('?')[0] ?? path)}`,
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  sqlite.close();
});

beforeEach(async () => {
  vi.stubGlobal('fetch', stsOnlyFetch);
  await warmStsVerifier();
  vi.clearAllMocks();
  sqlite = new DatabaseSync(':memory:');
  // The real migration set, not a hand-written subset: the save path drains a queue that
  // reads the cutover marker, admits case runs and books paid model requests, so a partial
  // schema would silently diverge from production on every new table.
  applyBenchmarkMigrations(sqlite);
  // Publishing a routing table requires the durable cutover marker; without it the save
  // path correctly skips publication, and its warnings would be silently absent here.
  sqlite
    .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
    .run('2026-06-01T00:00:00.000Z');
  for (const router of ['efficient', 'frontier']) {
    for (const model of TEST_CONFIG.deciderModels) {
      sqlite
        .prepare(
          'INSERT INTO config_decider_models (router, model, variant, reasoning_effort) VALUES (?, ?, NULL, NULL)'
        )
        .run(router, model.id);
    }
  }
  env.BENCH_DB = schedulerDatabase(sqlite);
  vi.mocked(fetchExecutableBenchmarkModelCatalog)
    .mockReset()
    .mockResolvedValue(
      BenchmarkModelCatalogSchema.parse({
        data: [
          ...TEST_CONFIG.deciderModels.map(model => ({ id: model.id })),
          { id: 'a/b' },
          { id: 'platform/a' },
          { id: 'shared/a' },
          { id: 'owner/a', opencode: { variants: { high: { reasoning: { effort: 'high' } } } } },
          ...Array.from({ length: 100 }, (_, i) => ({ id: `m/${i}` })),
        ],
      })
    );
  tokenGet.mockResolvedValue('bench-token');
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({
        data: [...TEST_CONFIG.deciderModels.map(model => ({ id: model.id })), { id: 'a/b' }],
      })
    )
  );
  vi.mocked(listCurrentPlatformProfileStatuses).mockResolvedValue([]);
  vi.mocked(countCurrentProfilesByStatus).mockResolvedValue([]);
  vi.mocked(getConfigRows).mockResolvedValue({
    config: null,
    classifierModels: [],
    deciderModels: [],
  });
  vi.mocked(replaceConfig).mockResolvedValue(undefined);
  vi.mocked(listRuns).mockResolvedValue([]);
  vi.mocked(listRunningRunIds).mockResolvedValue([]);
  vi.mocked(listRunProgressCounts).mockResolvedValue([]);
  vi.mocked(listRunTotals).mockResolvedValue([]);
  vi.mocked(listRunModelIds).mockResolvedValue(new Map());
  vi.mocked(listRunModelTotals).mockResolvedValue([]);
  vi.mocked(getLatestRoutingTable).mockResolvedValue(null);
  vi.mocked(getClassifierWinner).mockResolvedValue(null);
  vi.mocked(getLatestSummariesByModel).mockResolvedValue(new Map());
  vi.mocked(insertRun).mockResolvedValue({ admitted: true });
  vi.mocked(getRunWithModels)
    .mockReset()
    .mockImplementation(async (_db, id) => {
      const inserted = vi.mocked(insertRun).mock.calls.find(([, run]) => run.id === id);
      if (!inserted) return null;
      const [, run, models] = inserted;
      return {
        run: {
          ...run,
          started_at: run.startedAt,
          router: run.router ?? 'efficient',
          purpose: run.purpose ?? 'platform',
          accuracy_noise_band: run.accuracy_noise_band ?? 0.05,
          frontier_min_accuracy_delta: run.frontier_min_accuracy_delta ?? 0,
          measurement_revision: run.measurement_revision ?? ACTIVE_MEASUREMENT_REVISION,
          // A post-cutover row: only the Worker that owned the paid flow writes this, and
          // a null marker means the run is never claimable again. The insert input carries
          // no marker, so the mock states it directly.
          admission_marker: 'paid-cutover',
          plan_fingerprint: null,
          status: 'running',
          completed_at: null,
          error: null,
        },
        models,
      };
    });
  vi.mocked(scheduleRunChunks).mockReset().mockResolvedValue(true);
  vi.mocked(claimScheduledChunks).mockReset().mockResolvedValue([]);
  vi.mocked(recoverChunks).mockReset().mockResolvedValue([]);
  queueSend.mockReset().mockResolvedValue(undefined);
  vi.mocked(markStaleRunsFailed).mockResolvedValue(undefined);
  vi.mocked(listStaleRunningDeciderRuns).mockResolvedValue([]);
  vi.mocked(listPendingCurrentProfiles).mockResolvedValue([]);
  vi.mocked(markProfilesRunningForRun).mockImplementation(async (_db, _runId, entries) => [
    ...entries,
  ]);
  vi.mocked(syncPlatformRegistryRows).mockResolvedValue(undefined);
  vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue([]);
  vi.mocked(getSummariesForRuns).mockResolvedValue([]);
  vi.mocked(getRunningRun).mockResolvedValue(undefined);
  vi.mocked(getQueueRunOccupancy).mockResolvedValue({ activeRuns: 0, startingRunId: null });
  vi.mocked(getLiveContainerLanes).mockResolvedValue(0);
  vi.mocked(existsNewerCompletedRun).mockResolvedValue(false);
  vi.mocked(registerProfiles).mockReset();
  vi.mocked(lookupProfileStatuses).mockReset();
  queueSendBatch.mockResolvedValue(undefined);
});

describe('auth middleware', () => {
  it('rejects requests without a bearer token', async () => {
    const res = await request('/admin/config');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('rejects requests with the wrong bearer token', async () => {
    const res = await request('/admin/config', {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(res.status).toBe(401);
  });

  it('requires a bearer token to write the config', async () => {
    const res = await request('/admin/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(TEST_CONFIG),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(getConfigRows).not.toHaveBeenCalled();
    expect(replaceConfig).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a config write with a non-matching bearer token', async () => {
    const res = await request('/admin/config', {
      method: 'PUT',
      headers: { authorization: 'Bearer wrong-token', 'content-type': 'application/json' },
      body: JSON.stringify(TEST_CONFIG),
    });
    expect(res.status).toBe(401);
    expect(getConfigRows).not.toHaveBeenCalled();
    expect(replaceConfig).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requires a bearer token to read the routing table', async () => {
    const res = await request('/admin/routing-table');
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(getLatestRoutingTable).not.toHaveBeenCalled();
  });

  it('rejects a routing table read with a non-matching bearer token', async () => {
    const res = await request('/admin/routing-table', {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(res.status).toBe(401);
    expect(getLatestRoutingTable).not.toHaveBeenCalled();
  });
});

describe('GET /admin/config', () => {
  it('returns a null config when the DB rows are absent', async () => {
    // getConfigRows already returns null config by default
    const res = await authedGet('/admin/config');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ config: null, policySettings: null });
  });

  it('returns the stored config when DB rows exist', async () => {
    const classifierModels = ['some/model'];
    const deciderModels = TEST_CONFIG.deciderModels.map(m => ({
      model: m.id,
      variant: null,
      reasoning_effort: null,
    }));
    vi.mocked(getConfigRows).mockResolvedValueOnce({
      config: {
        id: 1,
        router: 'efficient',
        accuracy_noise_band: TEST_CONFIG.accuracyNoiseBand,
        frontier_min_accuracy_delta: 0,
        min_accuracy: 0.9,
        switch_cost_factor: 3,
        best_accuracy_switch_threshold: 0.05,
        production_token_profile: null,
        switch_horizon_turns: null,
        low_confidence_threshold: null,
        max_concurrency: 4,
        benchmark_user_id: null,
        benchmark_org_id: null,
        classifier_repetitions: 1,
        decider_repetitions: 1,
        classifier_max_p95_latency_ms: null,
        user_max_concurrency: 100,
        policy_overrides: null,
        policy_computed: null,
        updated_at: '2026-06-01T00:00:00.000Z',
        updated_by: 'admin@example.com',
      },
      classifierModels,
      deciderModels,
    });

    const res = await authedGet('/admin/config');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      config: { minAccuracy: number; updatedBy: string | null };
      policySettings: Record<
        string,
        { kind: string; effective: unknown; override: unknown; computed: unknown; reason: unknown }
      >;
    };
    expect(body.config.minAccuracy).toBe(0.9);
    expect(body.config.updatedBy).toBe('admin@example.com');
    expect(body.policySettings.minAccuracy).toMatchObject({
      kind: 'auto',
      effective: 0.9,
      override: null,
      computed: null,
    });
    expect(body.policySettings.switchCostFactor).toMatchObject({
      kind: 'fixed',
      effective: 3,
      reason: expect.any(String),
    });
  });

  it('keeps the previous release’s admin config fields on the resolved policy values', async () => {
    // The stored legacy columns are stale; the previous web release still
    // requires the fields, so they must carry the canonical policy value.
    vi.mocked(getConfigRows).mockResolvedValueOnce({
      ...TEST_CONFIG_ROWS,
      config: {
        ...TEST_CONFIG_ROWS.config,
        frontier_min_accuracy_delta: 0.4,
        switch_cost_factor: 50,
        best_accuracy_switch_threshold: 9,
        low_confidence_threshold: 0.8,
        classifier_repetitions: 3,
        decider_repetitions: 5,
        classifier_max_p95_latency_ms: 1000,
      },
    });

    const res = await authedGet('/admin/config');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { config: Record<string, unknown> };
    expect(body.config).toMatchObject({
      frontierMinAccuracyDelta: 0,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      lowConfidenceThreshold: null,
      classifierRepetitions: 1,
      deciderRepetitions: 3,
      classifierMaxP95LatencyMs: null,
    });
  });

  it('returns overrides and computed values per policy setting', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce({
      ...TEST_CONFIG_ROWS,
      config: {
        ...TEST_CONFIG_ROWS.config,
        policy_overrides: { minAccuracy: 0.95 },
        policy_computed: {
          accuracyNoiseBand: {
            value: 0.08,
            computedAt: '2026-06-02T00:00:00.000Z',
            source: 'held-out-grid',
            evidence: 'fixture',
          },
        },
      },
    });

    const res = await authedGet('/admin/config');
    const body = (await res.json()) as {
      policySettings: Record<string, { effective: number; override: number | null }>;
    };
    expect(body.policySettings.minAccuracy).toMatchObject({ effective: 0.95, override: 0.95 });
    expect(body.policySettings.accuracyNoiseBand).toMatchObject({
      effective: 0.08,
      override: null,
    });
  });
});

describe('PUT /admin/config', () => {
  it('rejects a non-JSON body', async () => {
    const res = await request('/admin/config', {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${await stsBearer('PUT', '/admin/config')}`,
        'content-type': 'application/json',
      },
      body: 'not json {{{',
    });
    expect(res.status).toBe(500);
  });

  it('returns 400 for a schema-invalid config', async () => {
    const res = await authedPut('/admin/config', { classifierModels: 'oops' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      success: false,
      error: 'Invalid benchmark config',
    });
    expect(replaceConfig).not.toHaveBeenCalled();
  });

  it('returns 400 when an override value does not fit its setting', async () => {
    const res = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      policyOverrides: { minAccuracy: { uncachedInputTokens: 1000, cachedInputTokens: 200 } },
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      success: false,
      error: 'Invalid benchmark config',
    });
    expect(replaceConfig).not.toHaveBeenCalled();
  });

  it('returns 400 for duplicate decider model ids instead of a D1 PK violation', async () => {
    const res = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      deciderModels: [
        { id: 'google/gemini-2.5-flash-lite' },
        { id: 'google/gemini-2.5-flash-lite' },
      ],
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      success: false,
      error: 'Invalid benchmark config',
    });
    expect(replaceConfig).not.toHaveBeenCalled();
  });

  it('persists a valid config and returns it', async () => {
    const validConfig = {
      ...TEST_CONFIG,
      minAccuracy: 0.85,
      deciderModels: [{ id: 'configured/model' }],
      updatedAt: null,
      updatedBy: null,
    };

    const res = await authedPut('/admin/config', validConfig, {
      'x-updated-by': 'igor@kilocode.ai',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      config: {
        minAccuracy: number;
        updatedBy: string | null;
        updatedAt: string | null;
      };
    };
    expect(body.config.minAccuracy).toBe(0.85);
    expect(body.config.updatedBy).toBe('igor@kilocode.ai');
    expect(typeof body.config.updatedAt).toBe('string');

    expect(replaceConfig).toHaveBeenCalledOnce();
    const [, configArg, , deciderModelRows, router] = vi.mocked(replaceConfig).mock.calls[0];
    expect(configArg.min_accuracy).toBe(0.85);
    expect(typeof configArg.updated_at).toBe('string');
    expect(configArg.updated_by).toBe('igor@kilocode.ai');
    expect(deciderModelRows).toEqual([
      { model: 'configured/model', variant: null, reasoning_effort: null },
    ]);
    expect(router).toBe('efficient');
  });

  it('syncs the registry and publishes before responding, with no warnings', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);

    const res = await authedPut('/admin/config', TEST_CONFIG);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ warnings: [] });
    expect(syncPlatformRegistryRows).toHaveBeenCalledOnce();
    // The publish reads the ready registry rows.
    expect(listReadyCurrentProfilesForEntries).toHaveBeenCalled();
  });

  it('returns the saved config with a registry warning and skips the publish when the sync fails', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(syncPlatformRegistryRows).mockRejectedValue(new Error('D1 overloaded'));
    vi.mocked(listReadyCurrentProfilesForEntries).mockRejectedValue(new Error('unreachable'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await authedPut('/admin/config', { ...TEST_CONFIG, minAccuracy: 0.85 });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      config: { minAccuracy: number };
      warnings: { kind: string; message: string }[];
    };
    expect(body.config.minAccuracy).toBe(0.85);
    expect(body.warnings).toEqual([
      { kind: 'registry_sync_failed', message: expect.stringContaining('D1 overloaded') },
    ]);
    expect(body.warnings[0].message).toContain('daily at 05:00 UTC');
    expect(replaceConfig).toHaveBeenCalledOnce();
    expect(listReadyCurrentProfilesForEntries).not.toHaveBeenCalled();
  });

  it('returns the saved config with a publish warning when the routing table publish fails', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listReadyCurrentProfilesForEntries).mockRejectedValue(new Error('D1 overloaded'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await authedPut('/admin/config', TEST_CONFIG);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { warnings: { kind: string; message: string }[] };
    expect(body.warnings).toEqual([
      { kind: 'routing_table_publish_failed', message: expect.stringContaining('D1 overloaded') },
    ]);
    expect(body.warnings[0].message).toContain('save again to retry now');
    expect(syncPlatformRegistryRows).toHaveBeenCalledOnce();
  });

  it('flushes an unchanged routing table on save after an earlier flush failed', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const pairs = TEST_CONFIG.deciderModels.map(model => ({ model: model.id, variant: null }));
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue(
      pairs.map(pair => ({ ...pair, variant: '', run_id: 'run-a' }))
    );
    vi.mocked(listCurrentPlatformProfileStatuses).mockResolvedValue([]);
    vi.mocked(getSummariesForRuns).mockResolvedValue(
      pairs.flatMap(pair =>
        TAXONOMY_ROUTE_KEYS.map(routeKey => ({
          ...pair,
          runId: 'run-a',
          routeKey,
          accuracy: 0.9,
          avgCostUsd: 0.001,
          avgInputTokens: null,
          avgCachedInputTokens: null,
          avgOutputTokens: null,
          avgReasoningTokens: null,
          avgLatencyMs: 100,
          p50LatencyMs: 90,
          p95LatencyMs: 120,
          cases: 5,
          errors: 0,
          timeouts: 0,
          routeAccuracy: null,
        }))
      )
    );
    const kvDelete = vi.mocked(env.AUTO_ROUTING_CONFIG.delete);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // The table reaches D1, then the KV flush fails.
    kvDelete.mockRejectedValueOnce(new Error('KV unavailable'));
    const failed = await authedPut('/admin/config', TEST_CONFIG);
    await expect(failed.json()).resolves.toMatchObject({
      warnings: [{ kind: 'routing_table_publish_failed' }],
    });
    expect(saveRoutingTable).toHaveBeenCalledOnce();
    const [, table] = vi.mocked(saveRoutingTable).mock.calls[0];
    vi.mocked(getLatestRoutingTable).mockResolvedValue({
      table,
      publishedAt: table.generatedAt,
      desiredPairs: null,
    });

    // The cron and run-end paths skip an unchanged desired set entirely: the publish
    // returns null without touching KV, so a cached table is not re-flushed on a timer.
    kvDelete.mockClear();
    await expect(publishPlatformRoutingTable(env, fetch)).resolves.toBeNull();
    expect(kvDelete).not.toHaveBeenCalled();

    // Saving again flushes the same version and reports success.
    const retried = await authedPut('/admin/config', TEST_CONFIG);
    expect(retried.status).toBe(200);
    await expect(retried.json()).resolves.toMatchObject({ warnings: [] });
    expect(kvDelete).toHaveBeenCalledExactlyOnceWith(routingTableKvKey('efficient'));
    expect(saveRoutingTable).toHaveBeenCalledOnce();
  });

  it('publishes a new table version when a save changes a policy knob', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const pairs = TEST_CONFIG.deciderModels.map(model => ({ model: model.id, variant: null }));
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue(
      pairs.map(pair => ({ ...pair, variant: '', run_id: 'run-a' }))
    );
    vi.mocked(listCurrentPlatformProfileStatuses).mockResolvedValue([]);
    vi.mocked(getSummariesForRuns).mockResolvedValue(
      pairs.flatMap(pair =>
        TAXONOMY_ROUTE_KEYS.map(routeKey => ({
          ...pair,
          runId: 'run-a',
          routeKey,
          accuracy: 0.9,
          avgCostUsd: 0.001,
          avgInputTokens: null,
          avgCachedInputTokens: null,
          avgOutputTokens: null,
          avgReasoningTokens: null,
          avgLatencyMs: 100,
          p50LatencyMs: 90,
          p95LatencyMs: 120,
          cases: 5,
          errors: 0,
          timeouts: 0,
          routeAccuracy: null,
        }))
      )
    );

    // The DB mock is static, so model the real write-then-read: the saved row must be what
    // the next read returns, or the publish would compare the old policy to itself.
    vi.mocked(replaceConfig).mockImplementation(async (_db, config, _classifier, decider) => {
      vi.mocked(getConfigRows).mockResolvedValue({
        ...TEST_CONFIG_ROWS,
        config: { ...TEST_CONFIG_ROWS.config, ...config },
        deciderModels: decider,
      });
    });

    // First save publishes the artifact for the current policy.
    const first = await authedPut('/admin/config', TEST_CONFIG);
    expect(first.status).toBe(200);
    expect(saveRoutingTable).toHaveBeenCalledOnce();
    const [, published] = vi.mocked(saveRoutingTable).mock.calls[0];
    vi.mocked(getLatestRoutingTable).mockResolvedValue({
      table: published,
      publishedAt: published.generatedAt,
      desiredPairs: null,
    });

    // Same pool, one policy knob changed. `switchHorizonTurns` is a table input, so the
    // save must rebuild and publish a new version rather than only repairing the cache.
    const res = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      switchHorizonTurns: 12,
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ warnings: [] });
    expect(saveRoutingTable).toHaveBeenCalledTimes(2);
    const [, rebuilt] = vi.mocked(saveRoutingTable).mock.calls[1];
    expect(rebuilt.switchHorizonTurns).toBe(12);
    expect(rebuilt.version).not.toBe(published.version);
  });

  it('publishes a new table version when only accuracyShrinkK changes', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const pairs = TEST_CONFIG.deciderModels.map(model => ({ model: model.id, variant: null }));
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue(
      pairs.map(pair => ({ ...pair, variant: '', run_id: 'run-a' }))
    );
    vi.mocked(listCurrentPlatformProfileStatuses).mockResolvedValue([]);
    vi.mocked(getSummariesForRuns).mockResolvedValue(
      pairs.flatMap(pair =>
        TAXONOMY_ROUTE_KEYS.map(routeKey => ({
          ...pair,
          runId: 'run-a',
          routeKey,
          accuracy: 0.9,
          avgCostUsd: 0.001,
          avgInputTokens: null,
          avgCachedInputTokens: null,
          avgOutputTokens: null,
          avgReasoningTokens: null,
          avgLatencyMs: 100,
          p50LatencyMs: 90,
          p95LatencyMs: 120,
          cases: 5,
          errors: 0,
          timeouts: 0,
          routeAccuracy: null,
        }))
      )
    );
    vi.mocked(replaceConfig).mockImplementation(async (_db, config, _classifier, decider) => {
      vi.mocked(getConfigRows).mockResolvedValue({
        ...TEST_CONFIG_ROWS,
        config: { ...TEST_CONFIG_ROWS.config, ...config },
        deciderModels: decider,
      });
    });

    const first = await authedPut('/admin/config', TEST_CONFIG);
    expect(first.status).toBe(200);
    expect(saveRoutingTable).toHaveBeenCalledOnce();
    const [, published] = vi.mocked(saveRoutingTable).mock.calls[0];
    vi.mocked(getLatestRoutingTable).mockResolvedValue({
      table: published,
      publishedAt: published.generatedAt,
      desiredPairs: null,
    });

    const res = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      policyOverrides: { accuracyShrinkK: 0 },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ warnings: [] });
    expect(saveRoutingTable).toHaveBeenCalledTimes(2);
    const [, rebuilt] = vi.mocked(saveRoutingTable).mock.calls[1];
    expect(rebuilt.version).not.toBe(published.version);
  });

  it('preserves stored accuracyShrinkK when omitted and clears it on null', async () => {
    const storedRows = {
      ...TEST_CONFIG_ROWS,
      config: { ...TEST_CONFIG_ROWS.config, policy_overrides: { accuracyShrinkK: 0 } },
    };
    vi.mocked(getConfigRows).mockResolvedValue(storedRows);
    const pairs = TEST_CONFIG.deciderModels.map(model => ({ model: model.id, variant: null }));
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue(
      pairs.map(pair => ({ ...pair, variant: '', run_id: 'run-a' }))
    );
    vi.mocked(listCurrentPlatformProfileStatuses).mockResolvedValue([]);
    vi.mocked(getSummariesForRuns).mockResolvedValue(
      pairs.flatMap(pair =>
        TAXONOMY_ROUTE_KEYS.map(routeKey => ({
          ...pair,
          runId: 'run-a',
          routeKey,
          accuracy: 0.9,
          avgCostUsd: 0.001,
          avgInputTokens: null,
          avgCachedInputTokens: null,
          avgOutputTokens: null,
          avgReasoningTokens: null,
          avgLatencyMs: 100,
          p50LatencyMs: 90,
          p95LatencyMs: 120,
          cases: 5,
          errors: 0,
          timeouts: 0,
          routeAccuracy: null,
        }))
      )
    );
    let storedOverrides: PolicySettingOverrides | null = storedRows.config.policy_overrides;
    vi.mocked(replaceConfig).mockImplementation(
      async (_db, config, _classifier, decider, _router, options) => {
        const prevShrink = storedOverrides?.accuracyShrinkK;
        storedOverrides =
          options?.preserveOmittedAccuracyShrinkK && typeof prevShrink === 'number'
            ? { ...(config.policy_overrides ?? {}), accuracyShrinkK: prevShrink }
            : (config.policy_overrides ?? null);
        vi.mocked(getConfigRows).mockResolvedValue({
          ...storedRows,
          config: { ...storedRows.config, ...config, policy_overrides: storedOverrides },
          deciderModels: decider,
        });
        return { policy_overrides: storedOverrides, policy_computed: null };
      }
    );

    const first = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      policyOverrides: { accuracyShrinkK: 0 },
    });
    expect(first.status).toBe(200);
    expect(saveRoutingTable).toHaveBeenCalledOnce();
    const [, published] = vi.mocked(saveRoutingTable).mock.calls[0];
    vi.mocked(getLatestRoutingTable).mockResolvedValue({
      table: published,
      publishedAt: published.generatedAt,
      desiredPairs: pairs.map(benchmarkPairKey).sort(),
    });

    // Ordinary save omitting accuracyShrinkK preserves 0 atomically with no false warning.
    const omitted = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      policyOverrides: null,
    });
    expect(omitted.status).toBe(200);
    await expect(omitted.json()).resolves.toMatchObject({
      config: { policyOverrides: { accuracyShrinkK: 0 } },
      warnings: [],
    });
    expect(saveRoutingTable).toHaveBeenCalledOnce();
    expect(replaceConfig).toHaveBeenLastCalledWith(
      env.BENCH_DB,
      expect.anything(),
      expect.any(Array),
      expect.any(Array),
      'efficient',
      { preserveOmittedAccuracyShrinkK: true }
    );

    // Explicit null clears accuracyShrinkK back to the router default and triggers republish.
    const cleared = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      policyOverrides: { accuracyShrinkK: null },
    });
    expect(cleared.status).toBe(200);
    await expect(cleared.json()).resolves.toMatchObject({ warnings: [] });
    expect(saveRoutingTable).toHaveBeenCalledTimes(2);
    const [, rebuilt] = vi.mocked(saveRoutingTable).mock.calls[1];
    expect(rebuilt.version).not.toBe(published.version);
    expect(replaceConfig).toHaveBeenLastCalledWith(
      env.BENCH_DB,
      expect.anything(),
      expect.any(Array),
      expect.any(Array),
      'efficient',
      { preserveOmittedAccuracyShrinkK: false }
    );
  });

  it('rebuilds a still-pooled table when retrying accuracyShrinkK = 0 save', async () => {
    const storedRows = {
      ...TEST_CONFIG_ROWS,
      config: { ...TEST_CONFIG_ROWS.config, policy_overrides: { accuracyShrinkK: 0 } },
    };
    vi.mocked(getConfigRows).mockResolvedValue(storedRows);
    const pairs = TEST_CONFIG.deciderModels.map(model => ({ model: model.id, variant: null }));
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue(
      pairs.map(pair => ({ ...pair, variant: '', run_id: 'run-a' }))
    );
    vi.mocked(listCurrentPlatformProfileStatuses).mockResolvedValue([]);
    vi.mocked(getSummariesForRuns).mockResolvedValue(
      pairs.flatMap(pair =>
        TAXONOMY_ROUTE_KEYS.map(routeKey => ({
          ...pair,
          runId: 'run-a',
          routeKey,
          accuracy: 0.9,
          avgCostUsd: 0.001,
          avgInputTokens: null,
          avgCachedInputTokens: null,
          avgOutputTokens: null,
          avgReasoningTokens: null,
          avgLatencyMs: 100,
          p50LatencyMs: 90,
          p95LatencyMs: 120,
          cases: 5,
          errors: 0,
          timeouts: 0,
          routeAccuracy: null,
        }))
      )
    );
    vi.mocked(replaceConfig).mockImplementation(async (_db, config, _classifier, decider) => {
      vi.mocked(getConfigRows).mockResolvedValue({
        ...storedRows,
        config: { ...storedRows.config, ...config },
        deciderModels: decider,
      });
      return { policy_overrides: config.policy_overrides ?? null, policy_computed: null };
    });
    vi.mocked(getLatestRoutingTable).mockResolvedValue({
      table: {
        version: 'still-pooled-version',
        generatedAt: '2026-06-01T00:00:00.000Z',
        minAccuracy: 0.7,
        accuracyNoiseBand: 0.05,
        switchCostFactor: 3,
        bestAccuracySwitchThreshold: 0.05,
        productionTokenProfile: null,
        switchHorizonTurns: null,
        lowConfidenceThreshold: null,
        source: 'benchmark',
        routes: Object.fromEntries(
          TAXONOMY_ROUTE_KEYS.map(routeKey => [
            routeKey,
            pairs.map(pair => ({
              model: pair.model,
              accuracy: 0.9,
              cases: 5,
              avgCostUsd: 0.001,
              meetsThreshold: true,
            })),
          ])
        ),
      },
      publishedAt: '2026-06-01T00:00:00.000Z',
      desiredPairs: pairs.map(benchmarkPairKey).sort(),
    });

    // Config already stores accuracyShrinkK = 0 (policyChanged === false),
    // but the live table is still pooled: retry must rebuild and publish k = 0.
    const retry = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      policyOverrides: { accuracyShrinkK: 0 },
    });
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toMatchObject({ warnings: [] });
    expect(saveRoutingTable).toHaveBeenCalledOnce();
    const [, rebuilt] = vi.mocked(saveRoutingTable).mock.calls[0];
    expect(rebuilt.version).not.toBe('still-pooled-version');
  });

  it('warns when accuracyShrinkK = 0 save skips routing table publish', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue([]);
    vi.mocked(replaceConfig).mockImplementation(async (_db, config, _classifier, decider) => {
      vi.mocked(getConfigRows).mockResolvedValue({
        ...TEST_CONFIG_ROWS,
        config: { ...TEST_CONFIG_ROWS.config, ...config },
        deciderModels: decider,
      });
    });

    const res = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      policyOverrides: { accuracyShrinkK: 0 },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      warnings: [
        {
          kind: 'routing_table_publish_failed',
          message: expect.stringContaining('has not taken effect yet'),
        },
      ],
    });
    expect(saveRoutingTable).not.toHaveBeenCalled();
  });

  it('warns when rolling back accuracyShrinkK to 0 while agentic routes are held', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const pairs = TEST_CONFIG.deciderModels.map(model => ({ model: model.id, variant: null }));
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue(
      pairs.map(pair => ({ ...pair, variant: '', run_id: 'run-a' }))
    );
    vi.mocked(listCurrentPlatformProfileStatuses).mockResolvedValue([]);
    vi.mocked(getSummariesForRuns).mockResolvedValue(
      pairs.flatMap(pair =>
        TAXONOMY_ROUTE_KEYS.map(routeKey => ({
          ...pair,
          runId: 'run-a',
          routeKey,
          accuracy: 0.9,
          avgCostUsd: 0.001,
          avgInputTokens: null,
          avgCachedInputTokens: null,
          avgOutputTokens: null,
          avgReasoningTokens: null,
          avgLatencyMs: 100,
          p50LatencyMs: 90,
          p95LatencyMs: 120,
          cases: 5,
          errors: 0,
          timeouts: 0,
          routeAccuracy: null,
        }))
      )
    );
    vi.mocked(replaceConfig).mockImplementation(async (_db, config, _classifier, decider) => {
      vi.mocked(getConfigRows).mockResolvedValue({
        ...TEST_CONFIG_ROWS,
        config: { ...TEST_CONFIG_ROWS.config, ...config },
        deciderModels: decider,
      });
    });

    const first = await authedPut('/admin/config', TEST_CONFIG);
    expect(first.status).toBe(200);
    const [, published] = vi.mocked(saveRoutingTable).mock.calls[0];
    vi.mocked(getLatestRoutingTable).mockResolvedValue({
      table: published,
      publishedAt: published.generatedAt,
      desiredPairs: pairs.map(benchmarkPairKey).sort(),
    });

    missingProbeResults.mockResolvedValueOnce(new Set(pairs.map(benchmarkPairKey)));
    const rollback = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      policyOverrides: { accuracyShrinkK: 0 },
    });
    expect(rollback.status).toBe(200);
    const body = (await rollback.json()) as { warnings: { kind: string; message: string }[] };
    const heldRoute = PROBE_ROUTE_KEYS[0];
    if (!heldRoute) throw new Error('Missing probe route fixture');
    expect(saveRoutingTable).toHaveBeenCalledTimes(2);
    expect(body.warnings).toEqual([
      {
        kind: 'routing_table_publish_failed',
        message: expect.stringContaining(heldRoute),
      },
    ]);
    expect(body.warnings[0]?.message).toContain('partial');
  });

  it('republishes an unchanged pool on POST /admin/registry/sync republish', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const pairs = TEST_CONFIG.deciderModels.map(model => ({ model: model.id, variant: null }));
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue(
      pairs.map(pair => ({ ...pair, variant: '', run_id: 'run-a' }))
    );
    vi.mocked(listCurrentPlatformProfileStatuses).mockResolvedValue([]);
    vi.mocked(getSummariesForRuns).mockResolvedValue(
      pairs.flatMap(pair =>
        TAXONOMY_ROUTE_KEYS.map(routeKey => ({
          ...pair,
          runId: 'run-a',
          routeKey,
          accuracy: 0.9,
          avgCostUsd: 0.001,
          avgInputTokens: null,
          avgCachedInputTokens: null,
          avgOutputTokens: null,
          avgReasoningTokens: null,
          avgLatencyMs: 100,
          p50LatencyMs: 90,
          p95LatencyMs: 120,
          cases: 5,
          errors: 0,
          timeouts: 0,
          routeAccuracy: null,
        }))
      )
    );
    vi.mocked(getLatestRoutingTable).mockResolvedValue({
      table: {
        version: 'legacy-unpooled-version',
        generatedAt: '2026-06-01T00:00:00.000Z',
        minAccuracy: 0.7,
        accuracyNoiseBand: 0.05,
        switchCostFactor: 3,
        bestAccuracySwitchThreshold: 0.05,
        productionTokenProfile: null,
        switchHorizonTurns: null,
        lowConfidenceThreshold: null,
        source: 'benchmark',
        routes: Object.fromEntries(
          TAXONOMY_ROUTE_KEYS.map(routeKey => [
            routeKey,
            pairs.map(pair => ({
              model: pair.model,
              accuracy: 0.9,
              cases: 5,
              avgCostUsd: 0.001,
              meetsThreshold: true,
            })),
          ])
        ),
      },
      publishedAt: '2026-06-01T00:00:00.000Z',
      desiredPairs: pairs.map(benchmarkPairKey).sort(),
    });

    const skipped = await authedPost('/admin/registry/sync', { router: 'efficient' });
    expect(skipped.status).toBe(200);
    await expect(skipped.json()).resolves.toMatchObject({
      router: 'efficient',
      version: null,
    });
    expect(saveRoutingTable).not.toHaveBeenCalled();

    const republished = await authedPost('/admin/registry/sync', {
      router: 'efficient',
      republish: true,
    });
    expect(republished.status).toBe(200);
    const body = (await republished.json()) as { version: string | null };
    expect(body.version).toBeTruthy();
    expect(body.version).not.toBe('legacy-unpooled-version');
    expect(saveRoutingTable).toHaveBeenCalledOnce();
  });

  it('keeps an identical save cache-only: no rebuild, no D1 write', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const pairs = TEST_CONFIG.deciderModels.map(model => ({ model: model.id, variant: null }));
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue(
      pairs.map(pair => ({ ...pair, variant: '', run_id: 'run-a' }))
    );
    vi.mocked(listCurrentPlatformProfileStatuses).mockResolvedValue([]);
    vi.mocked(getSummariesForRuns).mockResolvedValue(
      pairs.flatMap(pair =>
        TAXONOMY_ROUTE_KEYS.map(routeKey => ({
          ...pair,
          runId: 'run-a',
          routeKey,
          accuracy: 0.9,
          avgCostUsd: 0.001,
          avgInputTokens: null,
          avgCachedInputTokens: null,
          avgOutputTokens: null,
          avgReasoningTokens: null,
          avgLatencyMs: 100,
          p50LatencyMs: 90,
          p95LatencyMs: 120,
          cases: 5,
          errors: 0,
          timeouts: 0,
          routeAccuracy: null,
        }))
      )
    );
    const kvDelete = vi.mocked(env.AUTO_ROUTING_CONFIG.delete);

    vi.mocked(replaceConfig).mockImplementation(async (_db, config, _classifier, decider) => {
      vi.mocked(getConfigRows).mockResolvedValue({
        ...TEST_CONFIG_ROWS,
        config: { ...TEST_CONFIG_ROWS.config, ...config },
        deciderModels: decider,
      });
    });

    await authedPut('/admin/config', TEST_CONFIG);
    expect(saveRoutingTable).toHaveBeenCalledOnce();
    const [, published] = vi.mocked(saveRoutingTable).mock.calls[0];
    vi.mocked(getLatestRoutingTable).mockResolvedValue({
      table: published,
      publishedAt: published.generatedAt,
      desiredPairs: null,
    });

    // Nothing about the table's inputs changed, so the second save repairs the cache and
    // stops there: no second artifact write, and the same version is re-pointed.
    kvDelete.mockClear();
    const res = await authedPut('/admin/config', TEST_CONFIG);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ warnings: [] });
    expect(saveRoutingTable).toHaveBeenCalledOnce();
    expect(kvDelete).toHaveBeenCalledExactlyOnceWith(routingTableKvKey('efficient'));
  });

  it('drains the platform queue in the save request when the sync and publish land', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'platform/a', variant: '', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);

    const res = await authedPut('/admin/config', TEST_CONFIG);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      config: { minAccuracy: number };
      warnings: unknown[];
      drain: { runId: string | null; entryCount: number; skipped: string | null };
    };
    // The same save response contract, plus the drain outcome.
    expect(body.config.minAccuracy).toBe(TEST_CONFIG.minAccuracy);
    expect(body.warnings).toEqual([]);
    const [, runArg] = vi.mocked(insertRun).mock.calls[0];
    expect(body.drain).toEqual({ runId: runArg.id, entryCount: 1, skipped: null });
    expect(runArg.purpose).toBe('platform');
  });

  it('reports an occupied platform queue without starting a second run or warning', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'platform/a', variant: '', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);
    vi.mocked(getQueueRunOccupancy).mockResolvedValue({
      activeRuns: 1,
      startingRunId: 'run-active',
    });

    const res = await authedPut('/admin/config', TEST_CONFIG);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      warnings: [],
      drain: { runId: null, entryCount: 0, skipped: 'active_run' },
    });
    expect(insertRun).not.toHaveBeenCalled();
  });

  it('reports a slot taken after the pre-check as active_run', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'platform/a', variant: '', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);
    // The pre-check saw a free slot; another drain inserted its run before this
    // one's insert, so the admission statement refuses this run.
    vi.mocked(insertRun).mockResolvedValueOnce({
      admitted: false,
      occupancy: { activeRuns: 1, startingRunId: 'run-winner' },
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await authedPut('/admin/config', TEST_CONFIG);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      warnings: [],
      drain: { runId: null, entryCount: 0, skipped: 'active_run' },
    });
  });

  it('reports a batch another queue claimed as nothing_pending', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'platform/a', variant: '', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);
    // The user queue claimed every row between this drain's read and its claim,
    // so this run has nothing to measure.
    vi.mocked(markProfilesRunningForRun).mockResolvedValueOnce([]);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const res = await authedPut('/admin/config', TEST_CONFIG);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      warnings: [],
      drain: { runId: null, entryCount: 0, skipped: 'nothing_pending' },
    });
    expect(insertRun).not.toHaveBeenCalled();
  });

  it('returns the saved config and a drain warning when the drain throws', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'platform/a', variant: '', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);
    // A drain failure is not a save failure: the row was claimed, then the run write threw.
    vi.mocked(insertRun).mockRejectedValueOnce(new Error('D1 overloaded'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await authedPut('/admin/config', TEST_CONFIG);

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      config: { minAccuracy: number };
      warnings: unknown[];
      drain: { runId: string | null; entryCount: number; skipped: string | null };
    };
    expect(body.config.minAccuracy).toBe(TEST_CONFIG.minAccuracy);
    expect(body.warnings).toEqual([]);
    expect(body.drain).toEqual({ runId: null, entryCount: 0, skipped: 'failed' });

    // The next drain still starts it. `POST /admin/runs` calls the same
    // `drainQueues` the per-minute cron does; this mock D1 has no
    // `pending_decider_outputs`, so the cron's own recovery sweep cannot run here.
    vi.mocked(insertRun).mockResolvedValue({ admitted: true });
    const next = await authedPost('/admin/runs', { kind: 'decider', queue: 'platform' });

    expect(next.status).toBe(202);
    await expect(next.json()).resolves.toMatchObject({ startedRuns: [{ purpose: 'platform' }] });
    expect(insertRun).toHaveBeenCalledTimes(2);
    expect(vi.mocked(insertRun).mock.calls[1][1].purpose).toBe('platform');
  });

  it('returns the saved config and defers a drain that outlives its deadline', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    // The drain answers only when the test lets it, so the save's own deadline is
    // the only thing that ends the request.
    const pendingGate =
      Promise.withResolvers<{ model: string; variant: string; requested_at: string }[]>();
    vi.mocked(listPendingCurrentProfiles).mockReturnValue(pendingGate.promise);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const authorization = `Bearer ${await stsBearer('PUT', '/admin/config')}`;
    // The STS guard verifies with WebCrypto, a real async boundary: keep real macrotasks so the
    // handler reaches its deadline timer, then advance that faked timer.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      const pending = request('/admin/config', {
        method: 'PUT',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(TEST_CONFIG),
      });
      let res: Response | undefined;
      while (res === undefined) {
        await new Promise(resolve => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(5_001);
        res = await Promise.race([pending, Promise.resolve(undefined)]);
      }

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        config: { minAccuracy: number };
        warnings: unknown[];
        drain: { runId: string | null; entryCount: number; skipped: string | null };
      };
      expect(body.config.minAccuracy).toBe(TEST_CONFIG.minAccuracy);
      expect(body.warnings).toEqual([]);
      expect(body.drain).toEqual({ runId: null, entryCount: 0, skipped: 'timeout' });

      // The drain is still running when the response goes out, so the save hands
      // it to the request context: without that the runtime may end it between
      // claiming a run and inserting it.
      expect(waitUntil).toHaveBeenCalledOnce();
      expect(insertRun).not.toHaveBeenCalled();

      pendingGate.resolve([
        { model: 'platform/a', variant: '', requested_at: '2026-06-01T00:00:00.000Z' },
      ]);
      await vi.mocked(waitUntil).mock.calls[0][0];

      // The run the slow drain started is recorded after the save answered.
      expect(insertRun).toHaveBeenCalledOnce();
      expect(vi.mocked(insertRun).mock.calls[0][1].purpose).toBe('platform');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a platform queue with nothing pending as nothing_pending', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    // No run holds the slot and the registry has no current pending row: the
    // queue waits for a registration, not for a run to end.
    vi.mocked(getRunningRun).mockResolvedValue(undefined);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([]);

    const res = await authedPut('/admin/config', TEST_CONFIG);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      warnings: [],
      drain: { runId: null, entryCount: 0, skipped: 'nothing_pending' },
    });
    expect(insertRun).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('keeps the previous release’s admin config fields on the resolved policy values', async () => {
    // The stored legacy columns are stale; the previous web release still
    // requires the fields, so they must carry the canonical policy value.
    vi.mocked(getConfigRows).mockResolvedValue({
      ...TEST_CONFIG_ROWS,
      config: {
        ...TEST_CONFIG_ROWS.config,
        frontier_min_accuracy_delta: 0.4,
        switch_cost_factor: 50,
        best_accuracy_switch_threshold: 9,
        low_confidence_threshold: 0.8,
        classifier_repetitions: 3,
        decider_repetitions: 5,
        classifier_max_p95_latency_ms: 1000,
      },
    });

    const res = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      minAccuracy: 0.85,
      frontierMinAccuracyDelta: 0.4,
      switchCostFactor: 50,
      deciderRepetitions: 2,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { config: Record<string, unknown> };
    expect(body.config).toMatchObject({
      minAccuracy: 0.85,
      frontierMinAccuracyDelta: 0,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      lowConfidenceThreshold: null,
      classifierRepetitions: 1,
      deciderRepetitions: 3,
      classifierMaxP95LatencyMs: null,
    });
  });

  it('accepts the seven legacy policy keys and strips them before saving', async () => {
    const legacyBody = {
      ...TEST_CONFIG,
      minAccuracy: 0.85,
      deciderModels: [{ id: 'configured/model' }],
      frontierMinAccuracyDelta: 0.4,
      switchCostFactor: 50,
      bestAccuracySwitchThreshold: 9,
      lowConfidenceThreshold: 0.8,
      classifierRepetitions: 3,
      deciderRepetitions: 2,
      classifierMaxP95LatencyMs: 1000,
    };

    const res = await authedPut('/admin/config', legacyBody, {
      'x-updated-by': 'igor@kilocode.ai',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { config: Record<string, unknown> };
    // The previous web release still parses these fields, so the response
    // carries the canonical policy value rather than the payload's value.
    expect(body.config).toMatchObject({
      frontierMinAccuracyDelta: 0,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      lowConfidenceThreshold: null,
      classifierRepetitions: 1,
      deciderRepetitions: 3,
      classifierMaxP95LatencyMs: null,
    });
    expect(body.config.minAccuracy).toBe(0.85);

    // The legacy columns are not part of the payload: replaceConfig writes the
    // canonical fixed policy value into them itself.
    expect(replaceConfig).toHaveBeenCalledOnce();
    const [, configArg] = vi.mocked(replaceConfig).mock.calls[0];
    for (const column of [
      'frontier_min_accuracy_delta',
      'switch_cost_factor',
      'best_accuracy_switch_threshold',
      'low_confidence_threshold',
      'classifier_repetitions',
      'decider_repetitions',
      'classifier_max_p95_latency_ms',
    ]) {
      expect(configArg).not.toHaveProperty(column);
    }
  });
});

describe('GET /admin/runs', () => {
  it('returns an empty runs array when the table is empty', async () => {
    const res = await authedGet('/admin/runs');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ runs: [], runningRunIds: [] });
  });

  it('lists runs without writing, leaving the stale-run sweep to the cron', async () => {
    const target = env.BENCH_DB;
    const statements: string[] = [];
    env.BENCH_DB = {
      prepare(sql: string) {
        statements.push(sql);
        return target.prepare(sql);
      },
      batch: (list: D1PreparedStatement[]) => target.batch(list),
      exec: (sql: string) => target.exec(sql),
    } as D1Database;

    const res = await authedGet('/admin/runs');

    expect(res.status).toBe(200);
    expect(statements.filter(sql => /^\s*(insert|update|delete|replace)\b/i.test(sql))).toEqual([]);
    expect(listStaleRunningDeciderRuns).not.toHaveBeenCalled();
    expect(markStaleRunsFailed).not.toHaveBeenCalled();
  });

  it('attaches live progress to running runs only', async () => {
    const running: BenchmarkRun = {
      id: 'decider-2026-06-15T00-00-00-000Z',
      router: 'efficient',
      kind: 'decider',
      purpose: 'platform',
      status: 'running',
      startedAt: '2026-06-15T00:00:00.000Z',
      completedAt: null,
      error: null,
    };
    const completed: BenchmarkRun = {
      ...running,
      id: 'decider-2026-06-14T00-00-00-000Z',
      status: 'completed',
      completedAt: '2026-06-14T01:00:00.000Z',
    };
    vi.mocked(listRuns).mockResolvedValue([running, completed]);
    vi.mocked(listRunProgressCounts).mockResolvedValue([
      {
        runId: running.id,
        kind: 'decider',
        router: 'efficient',
        repetitions: 2,
        engineIdentity: computeEngineIdentity('decider', 'efficient'),
        measurementRevision: MEASUREMENT_REVISION,
        enqueuedModels: 3,
        completedCases: 40,
        failedCases: 3,
      },
    ]);

    const res = await authedGet('/admin/runs');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: BenchmarkRun[] };
    expect(body.runs[0].progress).toEqual({
      completedCases: 40,
      failedCases: 3,
      totalCases: 3 * deciderCasesForRouter('efficient', MEASUREMENT_REVISION).length * 2,
    });
    expect(body.runs[1].progress).toBeUndefined();
    // Only runs that can still change are tallied.
    expect(listRunProgressCounts).toHaveBeenCalledWith(env.BENCH_DB, [running.id]);
  });

  it('attaches cost and case totals plus enqueued models to every listed run', async () => {
    const completed: BenchmarkRun = {
      id: 'decider-2026-06-14T00-00-00-000Z',
      router: 'efficient',
      kind: 'decider',
      purpose: 'platform',
      status: 'completed',
      startedAt: '2026-06-14T00:00:00.000Z',
      completedAt: '2026-06-14T01:00:00.000Z',
      error: null,
    };
    const noCost: BenchmarkRun = {
      ...completed,
      id: 'decider-2026-06-13T00-00-00-000Z',
      startedAt: '2026-06-13T00:00:00.000Z',
    };
    const unmeasured: BenchmarkRun = {
      ...completed,
      id: 'decider-2026-06-12T00-00-00-000Z',
      startedAt: '2026-06-12T00:00:00.000Z',
    };
    vi.mocked(listRuns).mockResolvedValue([completed, noCost, unmeasured]);
    vi.mocked(listRunTotals).mockResolvedValue([
      { runId: completed.id, totalCostUsd: 0.42, measuredCases: 60, erroredCases: 2 },
      // A run whose cases reported no cost keeps a null total, not a fake zero.
      { runId: noCost.id, totalCostUsd: null, measuredCases: 12, erroredCases: 0 },
    ]);
    vi.mocked(listRunModelIds).mockResolvedValue(
      new Map([[completed.id, ['vendor/alpha', 'vendor/beta']]])
    );

    const res = await authedGet('/admin/runs');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: BenchmarkRun[] };
    // One aggregate for the whole page, never a request per run.
    expect(listRunTotals).toHaveBeenCalledOnce();
    expect(listRunTotals).toHaveBeenCalledWith(env.BENCH_DB, [
      completed.id,
      noCost.id,
      unmeasured.id,
    ]);
    expect(body.runs[0].totals).toEqual({
      totalCostUsd: 0.42,
      measuredCases: 60,
      erroredCases: 2,
    });
    expect(body.runs[1].totals).toEqual({
      totalCostUsd: null,
      measuredCases: 12,
      erroredCases: 0,
    });
    // A run with no graded case carries no totals block at all.
    expect(body.runs[2].totals).toBeUndefined();
    expect(body.runs[0].models).toEqual(['vendor/alpha', 'vendor/beta']);
    expect(body.runs[2].models).toBeUndefined();
  });

  it('still lists runs when the totals aggregate fails', async () => {
    const run: BenchmarkRun = {
      id: 'decider-2026-06-15T00-00-00-000Z',
      router: 'efficient',
      kind: 'decider',
      purpose: 'platform',
      status: 'completed',
      startedAt: '2026-06-15T00:00:00.000Z',
      completedAt: '2026-06-15T01:00:00.000Z',
      error: null,
    };
    vi.mocked(listRuns).mockResolvedValue([run]);
    vi.mocked(listRunTotals).mockRejectedValue(new Error('D1 overloaded'));
    vi.mocked(listRunModelIds).mockRejectedValue(new Error('D1 overloaded'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await authedGet('/admin/runs');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: BenchmarkRun[] };
    expect(body.runs.map(row => row.id)).toEqual([run.id]);
    expect(body.runs[0].totals).toBeUndefined();
    expect(body.runs[0].models).toBeUndefined();
  });

  it('still lists runs when the progress query fails', async () => {
    const running: BenchmarkRun = {
      id: 'decider-2026-06-15T00-00-00-000Z',
      router: 'efficient',
      kind: 'decider',
      purpose: 'platform',
      status: 'running',
      startedAt: '2026-06-15T00:00:00.000Z',
      completedAt: null,
      error: null,
    };
    vi.mocked(listRuns).mockResolvedValue([running]);
    vi.mocked(listRunProgressCounts).mockRejectedValue(new Error('D1 overloaded'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await authedGet('/admin/runs');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: BenchmarkRun[] };
    expect(body.runs.map(run => run.id)).toEqual([running.id]);
    expect(body.runs[0].progress).toBeUndefined();
  });

  it('keeps the previous release’s run fields so it still parses the list', async () => {
    // The previous web release's run-list contract: every run carries summaries.
    const PreviousReleaseRunsResponseSchema = z.object({
      runs: z.array(BenchmarkRunSchema.extend({ summaries: z.array(BenchmarkModelSummarySchema) })),
    });
    const running: BenchmarkRun = {
      id: 'decider-2026-06-15T00-00-00-000Z',
      router: 'efficient',
      kind: 'decider',
      purpose: 'platform',
      status: 'running',
      startedAt: '2026-06-15T00:00:00.000Z',
      completedAt: null,
      error: null,
    };
    vi.mocked(listRuns).mockResolvedValue([
      running,
      { ...running, id: 'classifier-1', kind: 'classifier', status: 'completed' },
    ]);
    vi.mocked(listRunProgressCounts).mockResolvedValue([
      {
        runId: running.id,
        kind: 'decider',
        router: 'efficient',
        repetitions: 1,
        engineIdentity: computeEngineIdentity('decider', 'efficient'),
        measurementRevision: MEASUREMENT_REVISION,
        enqueuedModels: 1,
        completedCases: 4,
        failedCases: 0,
      },
    ]);

    const res = await authedGet('/admin/runs');

    expect(res.status).toBe(200);
    const previous = PreviousReleaseRunsResponseSchema.parse(await res.json());
    expect(previous.runs.map(run => [run.id, run.summaries])).toEqual([
      [running.id, []],
      ['classifier-1', []],
    ]);
  });
});

describe('run list and per-run summaries against D1', () => {
  const RUN_COLUMNS =
    'id, router, kind, purpose, status, started_at, min_accuracy, switch_cost_factor, max_concurrency';

  function seedRun(run: {
    id: string;
    router: 'efficient' | 'frontier';
    kind: 'classifier' | 'decider';
    status: 'running' | 'completed';
    startedAt: string;
  }) {
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (${RUN_COLUMNS}) VALUES (?, ?, ?, 'platform', ?, ?, 0.7, 3, 4)`
      )
      .run(run.id, run.router, run.kind, run.status, run.startedAt);
  }

  function seedSummary(runId: string, model: string, routeKey: string) {
    sqlite
      .prepare(
        `INSERT INTO model_summaries (run_id, model, route_key, accuracy, avg_latency_ms, cases, errors)
         VALUES (?, ?, ?, 0.8, 1000, 10, 0)`
      )
      .run(runId, model, routeKey);
  }

  beforeEach(async () => {
    const actual = await vi.importActual<typeof DbModule>('./db');
    vi.mocked(listRuns).mockImplementation(actual.listRuns);
    vi.mocked(listRunningRunIds).mockImplementation(actual.listRunningRunIds);
    sqlite.close();
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    env.BENCH_DB = sqliteD1(sqlite);

    seedRun({
      id: 'decider-efficient',
      router: 'efficient',
      kind: 'decider',
      status: 'completed',
      startedAt: '2026-06-02T00:00:00.000Z',
    });
    seedRun({
      id: 'decider-frontier',
      router: 'frontier',
      kind: 'decider',
      status: 'running',
      startedAt: '2026-06-03T00:00:00.000Z',
    });
    seedRun({
      id: 'classifier-shared',
      router: 'efficient',
      kind: 'classifier',
      status: 'completed',
      startedAt: '2026-06-01T00:00:00.000Z',
    });
    seedSummary('decider-efficient', 'a/model', 'debugging/bug_fixing');
    seedSummary('decider-efficient', 'b/model', 'debugging/bug_fixing');
    seedSummary('decider-efficient', 'a/model', 'investigation/repo_exploration');
    seedSummary('decider-frontier', 'c/model', 'debugging/bug_fixing');
    seedSummary('classifier-shared', 'classifier/model', '*');
  });

  it('lists runs without their summaries', async () => {
    const res = await authedGet('/admin/runs');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: Record<string, unknown>[]; runningRunIds: string[] };
    expect(body.runs.map(run => run.id)).toEqual(['decider-efficient', 'classifier-shared']);
    // Empty for the previous web release; the summaries route serves the rows.
    for (const run of body.runs) expect(run.summaries).toEqual([]);
    // Only the frontier router has a running run.
    expect(body.runningRunIds).toEqual([]);
  });

  it('reports every running run of the router even when the filter hides them', async () => {
    seedRun({
      id: 'decider-frontier-user',
      router: 'frontier',
      kind: 'decider',
      status: 'running',
      startedAt: '2026-06-04T00:00:00.000Z',
    });
    const res = await authedGet('/admin/runs?router=frontier&kind=classifier');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: { id: string }[]; runningRunIds: string[] };
    expect(body.runs.map(run => run.id)).toEqual(['classifier-shared']);
    expect(body.runningRunIds).toEqual(['decider-frontier', 'decider-frontier-user']);
  });

  it('returns one run’s summaries', async () => {
    const res = await authedGet('/admin/runs/decider-efficient/summaries');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { summaries: { model: string; routeKey: string }[] };
    expect(body.summaries.map(summary => `${summary.model} ${summary.routeKey}`).sort()).toEqual([
      'a/model debugging/bug_fixing',
      'a/model investigation/repo_exploration',
      'b/model debugging/bug_fixing',
    ]);
  });

  it('serves classifier summaries to every router but keeps decider runs router-scoped', async () => {
    const classifier = await authedGet('/admin/runs/classifier-shared/summaries?router=frontier');
    expect(classifier.status).toBe(200);
    await expect(classifier.json()).resolves.toMatchObject({
      summaries: [{ model: 'classifier/model', routeKey: '*' }],
    });

    const otherRouter = await authedGet('/admin/runs/decider-efficient/summaries?router=frontier');
    expect(otherRouter.status).toBe(404);

    const missing = await authedGet('/admin/runs/no-such-run/summaries');
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({ error: 'Run not found' });
  });
});

describe('POST /admin/runs', () => {
  it('rejects a non-JSON body', async () => {
    const res = await request('/admin/runs', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await stsBearer('POST', '/admin/runs')}`,
        'content-type': 'application/json',
      },
      body: '<<<',
    });
    expect(res.status).toBe(500);
  });

  it('returns 400 for an invalid kind', async () => {
    const res = await authedPost('/admin/runs', { kind: 'turbo' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      success: false,
      error: 'Invalid run request',
    });
    expect(queueSendBatch).not.toHaveBeenCalled();
  });

  it('returns 409 when a classifier run is already in progress', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(getRunningRun).mockResolvedValue({
      id: 'classifier-2026-06-15T00-00-00-000Z',
      kind: 'classifier',
      router: 'efficient',
      accuracy_noise_band: 0.05,
      frontier_min_accuracy_delta: 0,
      status: 'running',
      started_at: '2026-06-15T00:00:00.000Z',
      completed_at: null,
      error: null,
      min_accuracy: 0.7,
      switch_cost_factor: 3,
      best_accuracy_switch_threshold: 0.05,
      max_concurrency: 4,
      benchmark_user_id: null,
      benchmark_org_id: null,
      repetitions: 1,
      classifier_max_p95_latency_ms: 1000,
      engine_identity: 'v1:deadbeef',
      measurement_revision: 2,
      purpose: 'platform',
      admission_marker: 'paid-cutover',
      plan_fingerprint: null,
    });

    const res = await authedPost('/admin/runs', { kind: 'classifier' });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('already in progress'),
    });
    expect(insertRun).not.toHaveBeenCalled();
    expect(queueSendBatch).not.toHaveBeenCalled();
  });

  it('refuses a classifier run while the operator hold is live, then admits it after release', async () => {
    const actual = await vi.importActual<typeof DbModule>('./db');
    vi.mocked(insertRun).mockImplementation(actual.insertRun);
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    env.BENCH_DB = sqliteD1(sqlite);
    const rows = (table: string) =>
      sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };

    sqlite
      .prepare('UPDATE scheduler_dispatch_lock SET token = ?, lease_until = ? WHERE id = 1')
      .run('operator-pause-userpay', Date.now() + 3_600_000);

    const refused = await authedPost('/admin/runs', { kind: 'classifier' });

    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toEqual({ error: 'operator_hold_active' });
    expect(insertRun).toHaveBeenCalledOnce();
    expect(rows('benchmark_runs')).toEqual({ n: 0 });
    expect(rows('run_models')).toEqual({ n: 0 });
    expect(queueSendBatch).not.toHaveBeenCalled();
    expect(queueSend).not.toHaveBeenCalled();

    sqlite
      .prepare('UPDATE scheduler_dispatch_lock SET token = NULL, lease_until = 0 WHERE id = 1')
      .run();

    const admitted = await authedPost('/admin/runs', { kind: 'classifier' });

    expect(admitted.status).toBe(200);
    const body = (await admitted.json()) as { runId: string; enqueuedModels: number };
    expect(body.runId).toMatch(/^classifier-/);
    expect(body.enqueuedModels).toBe(TEST_CONFIG.classifierModels.length);
    // The classifier row carries the post-cutover admission marker the decider write stamps,
    // so `--legacy-residue` (which has no kind filter) never reports it as legacy work.
    const admittedRow = sqlite
      .prepare('SELECT status, admission_marker FROM benchmark_runs WHERE id = ?')
      .get(body.runId);
    expect(admittedRow).toEqual({
      status: 'running',
      admission_marker: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      ),
    });
    expect(rows('benchmark_runs')).toEqual({ n: 1 });
    expect(queueSendBatch).toHaveBeenCalled();
  });

  it('returns 400 when no config has been saved', async () => {
    // getConfigRows already returns null config by default
    const res = await authedPost('/admin/runs', { kind: 'classifier' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: 'benchmark config not set: save it in the admin panel before starting a run',
    });
    expect(insertRun).not.toHaveBeenCalled();
    expect(queueSendBatch).not.toHaveBeenCalled();
  });

  it('returns 400 before claiming anything when the saved user override is not an internal bot', async () => {
    vi.mocked(getConfigRows).mockResolvedValue({
      ...TEST_CONFIG_ROWS,
      config: { ...TEST_CONFIG_ROWS.config, benchmark_user_id: 'human-user' },
    });
    const res = await authedPost('/admin/runs', { kind: 'classifier' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('is not an internal bot user'),
    });
    expect(insertRun).not.toHaveBeenCalled();
    expect(queueSendBatch).not.toHaveBeenCalled();
  });

  it('starts a classifier run and returns runId + enqueuedModels', async () => {
    // No prior summaries → every configured model is enqueued. The stored legacy
    // columns hold stale values that the resolved policy must ignore.
    vi.mocked(getConfigRows).mockResolvedValue({
      ...TEST_CONFIG_ROWS,
      config: {
        ...TEST_CONFIG_ROWS.config,
        switch_cost_factor: 50,
        best_accuracy_switch_threshold: 9,
        classifier_max_p95_latency_ms: 1000,
        classifier_repetitions: 3,
      },
    });
    const res = await authedPost('/admin/runs', { kind: 'classifier' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; enqueuedModels: number };
    expect(body.runId).toMatch(/^classifier-/);
    expect(body.enqueuedModels).toBe(TEST_CONFIG.classifierModels.length);
    expect(insertRun).toHaveBeenCalledOnce();
    // The run row snapshots the resolved policy, not the legacy stored columns.
    const [, runArg] = vi.mocked(insertRun).mock.calls[0];
    expect(runArg.min_accuracy).toBe(TEST_CONFIG.minAccuracy);
    expect(runArg.switch_cost_factor).toBe(3);
    expect(runArg.best_accuracy_switch_threshold).toBe(0.05);
    expect(runArg.classifier_max_p95_latency_ms).toBeNull();
    expect(runArg.repetitions).toBe(1);
    expect(runArg.benchmark_user_id).toBe(DEFAULT_BENCHMARK_USER_ID);
    expect(runArg.benchmark_org_id).toBe(DEFAULT_BENCHMARK_ORG_ID);
    const queuedMessages = queueSendBatch.mock.calls.flatMap(([messages]) => messages);
    expect(queueSendBatch).toHaveBeenCalledTimes(2);
    expect(queuedMessages).toHaveLength(
      TEST_CONFIG.classifierModels.length * CLASSIFIER_CASES.length
    );
    expect(queuedMessages[0].body).toMatchObject({
      kind: 'classifier',
      caseIds: [CLASSIFIER_CASES[0].id],
      rep: 0,
    });
  });

  it('drains the platform queue after reconciling it with the decider list', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'platform/a', variant: '', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);

    const res = await authedPost('/admin/runs', { kind: 'decider', queue: 'platform' });

    expect(res.status).toBe(202);
    expect(listPendingCurrentProfiles).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'platform'
    );
    const body = (await res.json()) as { runId: string; startedRuns: { purpose: string }[] };
    expect(body.startedRuns.map(run => run.purpose)).toEqual(['platform']);
    const [, runArg] = vi.mocked(insertRun).mock.calls[0];
    expect(runArg.purpose).toBe('platform');
    expect(runArg.benchmark_user_id).toBe(DEFAULT_BENCHMARK_USER_ID);
    expect(runArg.benchmark_org_id).toBe(DEFAULT_BENCHMARK_ORG_ID);
  });

  it('answers the retired user queue without starting a run or reading a registry', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'owner/a', variant: 'high', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);

    const res = await authedPost('/admin/runs', { kind: 'decider', queue: 'user' });

    // The legacy user queue no longer starts anything: paid requests own that work now, so
    // the answer is the honest 200-with-no-run, and no registry read is made for it.
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      runId: null,
      enqueuedModels: 0,
      startedRuns: [],
      drainErrors: [],
    });
    expect(insertRun).not.toHaveBeenCalled();
    expect(syncPlatformRegistryRows).not.toHaveBeenCalled();
    expect(queueSend).not.toHaveBeenCalled();
  });

  it('answers a full user queue with no started run instead of a conflict', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(getQueueRunOccupancy).mockResolvedValue({
      activeRuns: MAX_RUNNING_RUNS_PER_QUEUE,
      startingRunId: null,
    });
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'owner/a', variant: 'high', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);

    const res = await authedPost('/admin/runs', { kind: 'decider', queue: 'user' });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      runId: null,
      startedRuns: [],
      drainErrors: [],
    });
    expect(insertRun).not.toHaveBeenCalled();
  });

  it('keeps the retired user queue out of a repeated start', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'owner/a', variant: 'high', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);

    const res = await authedPost('/admin/runs', { kind: 'decider', queue: 'user' });

    // Nothing is measured on the retired queue, so it cannot pick a revision or materialize
    // chunks: the paid request path owns that work now.
    expect(res.status).toBe(200);
    expect(insertRun).not.toHaveBeenCalled();
    expect(scheduleRunChunks).not.toHaveBeenCalled();
    expect(claimScheduledChunks).not.toHaveBeenCalled();
  });

  it('starts only the platform run for queue=both now that the user queue is retired', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'shared/a', variant: '', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);

    const res = await authedPost('/admin/runs', { kind: 'decider', queue: 'both' });

    expect(res.status).toBe(202);
    const body = (await res.json()) as { startedRuns: { purpose: string; entryCount: number }[] };
    // The selector still asks for both, but only the platform queue can start work; the
    // retired user queue reports nothing rather than inventing a run.
    expect(body.startedRuns.map(run => run.purpose)).toEqual(['platform']);
    expect(vi.mocked(insertRun).mock.calls.map(call => call[1].purpose)).toEqual(['platform']);
  });

  it('reports an empty queue honestly instead of inventing a run', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([]);
    vi.mocked(syncPlatformRegistryRows).mockResolvedValue(undefined);
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValue([]);
    vi.mocked(getSummariesForRuns).mockResolvedValue([]);

    const res = await authedPost('/admin/runs', { kind: 'decider', queue: 'both' });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      runId: null,
      enqueuedModels: 0,
      startedRuns: [],
    });
    expect(insertRun).not.toHaveBeenCalled();
  });

  it('admits the whole platform registry batch independently of retired concurrency limits', async () => {
    vi.mocked(getConfigRows).mockResolvedValue({
      ...TEST_CONFIG_ROWS,
      config: {
        ...TEST_CONFIG_ROWS.config,
        user_max_concurrency: 4,
        decider_repetitions: 5,
      },
    });
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue(
      Array.from({ length: 100 }, (_, i) => ({
        model: `m/${i}`,
        variant: '',
        requested_at: `2026-06-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
      }))
    );

    // The batch bound is the queue's business, and only the platform queue still drains.
    const res = await authedPost('/admin/runs', { kind: 'decider', queue: 'platform' });

    expect(res.status).toBe(202);
    const [, run, modelRows] = vi.mocked(insertRun).mock.calls[0];
    expect(modelRows).toHaveLength(100);
    expect(run).toMatchObject({ repetitions: 3, max_concurrency: 0, router: 'efficient' });
    expect(modelRows[0].model).toBe('m/0');
    expect(queueSend).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ runId: run.id, schedulerWake: true })
    );
    expect(scheduleRunChunks).not.toHaveBeenCalled();
    expect(queueSendBatch).not.toHaveBeenCalled();
  });

  it('starts a durable run when all live scheduler slots are occupied', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(getLiveContainerLanes).mockResolvedValue(250);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'm/1', variant: '', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);

    const res = await authedPost('/admin/runs', { kind: 'decider', queue: 'platform' });

    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      startedRuns: { purpose: string; entryCount: number }[];
      drainErrors: string[];
    };
    expect(body.startedRuns).toEqual([
      expect.objectContaining({ purpose: 'platform', entryCount: 1 }),
    ]);
    expect(body.drainErrors).toEqual([]);
    expect(insertRun).toHaveBeenCalledOnce();
    expect(scheduleRunChunks).not.toHaveBeenCalled();
    expect(claimScheduledChunks).not.toHaveBeenCalled();
    expect(queueSend).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'decider', model: 'm/1', schedulerWake: true })
    );
  });

  it('returns the started run as 202 when the scheduler wake cannot be sent', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockResolvedValue([
      { model: 'm/1', variant: '', requested_at: '2026-06-01T00:00:00.000Z' },
    ]);
    queueSend.mockRejectedValueOnce(new Error('D1 DB is overloaded'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await authedPost('/admin/runs', { kind: 'decider', queue: 'platform' });

    expect(res.status).toBe(202);
    const [, run] = vi.mocked(insertRun).mock.calls[0];
    await expect(res.json()).resolves.toMatchObject({
      runId: run.id,
      startedRuns: [{ runId: run.id, purpose: 'platform', entryCount: 1 }],
      drainErrors: [],
    });
    expect(scheduleRunChunks).not.toHaveBeenCalled();
    expect(markProfilesFailedForRun).not.toHaveBeenCalled();
  });

  it('reports a wedged platform queue as a drain error instead of a silent no-op', async () => {
    // The platform queue's registry read fails. Reporting that as "nothing pending" would
    // hide stuck work; with no run started the route answers 500 so a caller retries.
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(listPendingCurrentProfiles).mockImplementation(async () => {
      throw new Error('registry unavailable');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await authedPost('/admin/runs', { kind: 'decider', queue: 'platform' });

    expect(res.status).toBe(500);
    expect(insertRun).not.toHaveBeenCalled();
  });
});

describe('POST /admin/debug-cli', () => {
  it('returns 400 without minting when the saved user override is not an internal bot', async () => {
    vi.mocked(getConfigRows).mockResolvedValue({
      ...TEST_CONFIG_ROWS,
      config: { ...TEST_CONFIG_ROWS.config, benchmark_user_id: 'human-user' },
    });
    const res = await authedPost('/admin/debug-cli', { model: 'a/b', prompt: 'hello' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('is not an internal bot user'),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('mints separate inference, router list, gateway catalog and organization catalog grants', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const runnerFetch = vi.fn(async (_request: Request) =>
      Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' })
    );
    const runnerEnv = env as unknown as Record<string, unknown>;
    runnerEnv.BENCH_RUNNER = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: runnerFetch }),
    };
    runnerEnv.KILO_CLI_API_URL = 'http://localhost:3000';
    const gateway = utsBotTokenAnswer(KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_INFERENCE_SCOPE);
    const api = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_AUTO_ROUTING_READ_SCOPE);
    const catalog = utsBotTokenAnswer(KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE);
    const organizationCatalog = utsBotTokenAnswer(
      KILO_API_AUDIENCE,
      KILO_API_BENCHMARK_CATALOG_SCOPE
    );
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(gateway))
        .mockResolvedValueOnce(Response.json(api))
        .mockResolvedValueOnce(Response.json(catalog))
        .mockResolvedValueOnce(Response.json(organizationCatalog))
    );
    try {
      const res = await authedPost('/admin/debug-cli', { model: 'a/b', prompt: 'hello' });

      expect(res.status).toBe(200);
      expect(
        vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(init?.body as string))
      ).toEqual([
        {
          account: DEFAULT_BENCHMARK_USER_ID,
          audience: KILO_GATEWAY_AUDIENCE,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
        },
        {
          account: DEFAULT_BENCHMARK_USER_ID,
          audience: KILO_API_AUDIENCE,
          scope: KILO_API_AUTO_ROUTING_READ_SCOPE,
        },
        {
          account: DEFAULT_BENCHMARK_USER_ID,
          audience: KILO_GATEWAY_AUDIENCE,
          scope: KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
        },
        {
          account: DEFAULT_BENCHMARK_USER_ID,
          audience: KILO_API_AUDIENCE,
          scope: KILO_API_BENCHMARK_CATALOG_SCOPE,
        },
      ]);
      const runBody = JSON.parse(await runnerFetch.mock.calls[0]![0].text()) as {
        kiloToken: string;
        kiloApiToken?: string;
        debugCatalogToken?: string;
        debugOrganizationCatalogToken?: string;
      };
      expect(runBody.kiloToken).toBe(gateway.access_token);
      expect(runBody.kiloApiToken).toBe(api.access_token);
      expect(runBody.debugCatalogToken).toBe(catalog.access_token);
      expect(runBody.debugOrganizationCatalogToken).toBe(organizationCatalog.access_token);
    } finally {
      delete runnerEnv.BENCH_RUNNER;
      delete runnerEnv.KILO_CLI_API_URL;
    }
  });
});

describe('GET /admin/registry', () => {
  it.each([
    { query: '', router: 'efficient' as const },
    { query: '?router=efficient', router: 'efficient' as const },
    { query: '?router=frontier', router: 'frontier' as const },
  ])('emits $router for registry request "$query"', async ({ query, router }) => {
    vi.mocked(getConfigRows).mockResolvedValue({
      ...TEST_CONFIG_ROWS,
      config: { ...TEST_CONFIG_ROWS.config, router },
    });

    const response = await authedGet(`/admin/registry${query}`);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      router,
      engineIdentity: expect.any(String),
      repetitions: router === 'efficient' ? 3 : 1,
      platform: { pending: 0, running: 0, ready: 0, failed: 0 },
      user: { pending: 0, running: 0, ready: 0, failed: 0 },
      platformEntries: [],
      failedEntries: [],
      requeueablePlatformFailed: 0,
    });
    expect(BenchmarkRegistryResponseSchema.parse(body).router).toBe(router);
    expect(getConfigRows).toHaveBeenCalledWith(env.BENCH_DB, router);
  });

  it('exposes exact current platform-pair coverage separately from aggregate queue counts', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const platformEntries = [
      { model: 'model/a', variant: 'thinking', status: 'ready' as const, completed_at: null },
      { model: 'model/a', variant: 'instant', status: 'failed' as const, completed_at: null },
      { model: 'model/b', variant: null, status: 'pending' as const, completed_at: null },
    ];
    vi.mocked(listCurrentPlatformProfileStatuses).mockResolvedValue(platformEntries);
    const response = await authedGet('/admin/registry');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      router: 'efficient',
      repetitions: 3,
      platformEntries,
    });
  });

  it('lists failed entries of both queues with their retry state', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const failedEntries = [
      {
        model: 'model/gone',
        variant: null,
        queues: ['platform' as const, 'user' as const],
        runId: null,
        failure: {
          kind: 'permanent' as const,
          failureClass: 'catalog_absent' as const,
          reason: 'Not in the catalog.',
          attempts: 1,
          firstFailedAt: '2026-11-19T22:59:00.000Z',
          lastFailedAt: '2026-11-19T22:59:00.000Z',
          cause: 'terminal_class' as const,
        },
      },
    ];
    vi.mocked(listCurrentFailedProfiles).mockResolvedValueOnce(failedEntries);
    const response = await authedGet('/admin/registry');
    expect(response.status).toBe(200);
    const body = BenchmarkRegistryResponseSchema.parse(await response.json());
    expect(body.failedEntries).toEqual(failedEntries);
    expect(listCurrentFailedProfiles).toHaveBeenCalledWith(env.BENCH_DB, {
      router: 'efficient',
      engineIdentity: body.engineIdentity,
      repetitions: body.repetitions,
    });
  });
});

describe('POST /admin/registry/requeue', () => {
  it('moves every retryable row now on the immediate route', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(requeueRetryableCurrentProfiles).mockResolvedValue(3);

    const response = await authedPost('/admin/registry/requeue-immediate', {
      scope: 'platform',
      router: 'efficient',
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ requeued: 3 });
    expect(requeueRetryableCurrentProfiles).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.objectContaining({ router: 'efficient' }),
      'platform',
      undefined,
      { ignoreBackoff: true }
    );
  });

  it('keeps the plain route due-only even when the body asks to ignore backoff', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    vi.mocked(requeueRetryableCurrentProfiles).mockResolvedValue(0);

    const response = await authedPost('/admin/registry/requeue', {
      scope: 'both',
      ignoreBackoff: true,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ requeued: 0 });
    expect(requeueRetryableCurrentProfiles).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.objectContaining({ router: 'efficient' }),
      'both',
      undefined,
      { ignoreBackoff: false }
    );
  });

  it('returns 400 without a benchmark config', async () => {
    const response = await authedPost('/admin/registry/requeue', {
      scope: 'platform',
      ignoreBackoff: true,
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'benchmark config not set: save it in the admin panel first',
    });
    expect(requeueRetryableCurrentProfiles).not.toHaveBeenCalled();
  });

  it('rejects an invalid body before requeueing', async () => {
    const response = await authedPost('/admin/registry/requeue', {
      scope: 'nope',
      ignoreBackoff: true,
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      error: 'Invalid requeue request',
    });
    expect(requeueRetryableCurrentProfiles).not.toHaveBeenCalled();
  });
});

describe('POST /admin/registry/readmit', () => {
  it('routes a failedOnly refresh fallback to the readmit transition', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const engineIdentity = computeEngineIdentity('decider', 'efficient');
    // A historical permanent row at a repetition count no current config selects. A
    // generic refresh clears it from the catalog; readmit requires this batch's reset
    // row, and a readmit with no current row inserts none.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, failure_reason, failure_class, failure_attempts, first_failed_at, retry_after,
          requested_at, updated_at, platform_requested, user_requested)
         VALUES ('efficient', 'a/b', '', ?, 7, 'unavailable', 'gone', 'catalog_absent', 1,
          't0', NULL, 't0', 't0', 0, 1)`
      )
      .run(engineIdentity);

    const response = await authedPost('/admin/registry/refresh', {
      entries: [{ model: 'a/b', variant: null }],
      mode: 'refresh',
      failedOnly: true,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      refreshed: [],
      unavailable: [],
      skipped: [{ model: 'a/b', variant: null }],
      refusals: [],
    });
    expect(
      sqlite
        .prepare(`SELECT status FROM benchmark_profiles WHERE model = 'a/b' AND repetitions = 7`)
        .get()
    ).toEqual({ status: 'unavailable' });
  });

  it('pins the dedicated route to readmit even when the body asks for refresh', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const engineIdentity = computeEngineIdentity('decider', 'efficient');
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, requested_at, updated_at, platform_requested, user_requested)
         VALUES ('efficient', 'a/b', '', ?, 3, 'pending', 't0', 't0', 1, 0)`
      )
      .run(engineIdentity);

    const response = await authedPost('/admin/registry/readmit', {
      entries: [{ model: 'a/b', variant: null }],
      mode: 'refresh',
    });

    expect(response.status).toBe(200);
    // A refresh would have matched the pending row and reported it refreshed; the
    // dedicated route only performs the failed/unavailable readmit transition.
    await expect(response.json()).resolves.toEqual({
      refreshed: [],
      unavailable: [],
      skipped: [{ model: 'a/b', variant: null }],
      refusals: [],
    });
  });
});

describe('GET /admin/routing-table', () => {
  it('returns {table: null, publishedAt: null} when no rows exist', async () => {
    const res = await authedGet('/admin/routing-table');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ table: null, publishedAt: null });
  });

  it('returns the parsed table and publishedAt when a row exists', async () => {
    const candidate = {
      model: 'm',
      accuracy: 1,
      avgCostUsd: 0.1,
      meetsThreshold: true,
    };
    const tableData = {
      version: 'test-v1',
      generatedAt: '2026-06-01T10:00:00.000Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      source: 'benchmark',
      routes: { 'implementation/code_generation': [candidate] },
    };
    vi.mocked(getLatestRoutingTable).mockResolvedValueOnce({
      table: tableData as RoutingTable,
      publishedAt: '2026-06-01T10:00:00.000Z',
      // A legacy publication predates the desired-pair cutover, so the fixture names it
      // explicitly instead of relying on the old two-field shape.
      desiredPairs: null,
    });

    const res = await authedGet('/admin/routing-table');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      table: tableData,
      publishedAt: '2026-06-01T10:00:00.000Z',
    });
  });
});

describe('GET /admin/classifier-winner', () => {
  it('returns {winner: null} when no completed classifier run exists', async () => {
    const res = await authedGet('/admin/classifier-winner');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ winner: null });
  });

  it('returns the winner when a completed classifier run exists', async () => {
    const winner = {
      engine: 'system-one' as const,
      model: 'typesafe/jev-1.13',
      runId: 'classifier-2026-06-01T00-00-00-000Z',
      accuracy: 0.92,
      p95LatencyMs: null,
      generatedAt: '2026-06-01T10:00:00.000Z',
    };
    vi.mocked(getClassifierWinner).mockResolvedValueOnce(winner);

    const res = await authedGet('/admin/classifier-winner');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ winner });
  });
});

function stubCatalog(aliasTarget = 'a/b'): void {
  vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(
    BenchmarkModelCatalogSchema.parse({
      data: [
        {
          id: 'a/b',
          supported_parameters: ['tools'],
          opencode: {
            variants: {
              low: { reasoning: { effort: 'low' } },
              high: { reasoning: { effort: 'high' } },
              fast: {},
            },
          },
        },
        { id: 'c/d', supported_parameters: ['tools'] },
        { id: '~a/latest', alias_target: aliasTarget },
        { id: '~a/fast-latest', alias_target: aliasTarget },
      ],
    })
  );
}

function persistSnapshot(
  snapshot: SubscriptionSnapshot,
  owner: SubscriptionOwner = { ownerType: 'platform', ownerId: '' }
): void {
  if (owner.ownerType === 'platform') {
    sqlite.prepare("DELETE FROM config_decider_models WHERE router = 'efficient'").run();
    for (const entry of snapshot) {
      sqlite
        .prepare(
          'INSERT INTO config_decider_models (router, model, variant, reasoning_effort) VALUES (?, ?, NULL, NULL)'
        )
        .run('efficient', entry.model);
    }
  }
  sqlite
    .prepare(`
    INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
    .run(
      'efficient',
      owner.ownerType,
      owner.ownerId,
      crypto.randomUUID(),
      JSON.stringify({ entries: snapshot, previousEntries: [] }),
      '2026-06-01T00:00:00.000Z'
    );
}

describe('owner model aliases', () => {
  it.each(['register', 'status'])(
    'shares persisted concrete pairs and maps %s statuses back to each requested model',
    async action => {
      vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);
      stubCatalog();
      const statuses = [
        { entry: { model: 'a/b', variant: 'low' }, status: 'ready' as const, failureReason: null },
        {
          entry: { model: 'a/b', variant: 'high' },
          status: 'failed' as const,
          failureReason: 'Benchmark failed',
        },
      ];
      vi.mocked(registerProfiles).mockResolvedValueOnce({ statuses });
      vi.mocked(lookupProfileStatuses).mockResolvedValueOnce({ statuses });
      const entries = [{ model: '~a/latest' }, { model: '~a/fast-latest' }, { model: 'a/b' }];
      const pairs = [
        { model: 'a/b', variant: 'low' },
        { model: 'a/b', variant: 'high' },
      ];
      const owner = { ownerType: 'user' as const, ownerId: 'u1' };
      if (action === 'status') {
        persistSnapshot(
          entries.map(({ model }) => ({
            model,
            pairs,
            servingPairs: pairs,
            resolutionError: null,
          })),
          owner
        );
        stubCatalog('c/d');
      }
      const response = await authedPost(`/admin/profiles/${action}`, {
        ...owner,
        entries,
        retryEntries: [{ model: '~a/latest' }],
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        statuses: entries.flatMap(entry =>
          statuses.map(status => ({ ...status, entry: { ...status.entry, model: entry.model } }))
        ),
      });
      expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', owner)).toEqual(
        entries.map(({ model }) => ({
          model,
          pairs,
          servingPairs: action === 'status' ? pairs : [],
          resolutionError: null,
        }))
      );
      if (action === 'register') {
        expect(registerProfiles).toHaveBeenCalledWith(env.BENCH_DB, expect.anything(), {
          ...owner,
          pairs,
          retryPairs: pairs,
        });
      } else {
        expect(lookupProfileStatuses).toHaveBeenCalledWith(env.BENCH_DB, expect.anything(), {
          pairs,
        });
        expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
      }
    }
  );

  it('reuses the registered alias snapshot instead of retargeting on another admission', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    stubCatalog();
    const owner = { ownerType: 'org' as const, ownerId: 'o1' };
    const entries = [{ model: '~a/latest' }];
    const pairs = [
      { model: 'a/b', variant: 'low' },
      { model: 'a/b', variant: 'high' },
    ];
    const statuses = pairs.map(entry => ({
      entry,
      status: 'pending' as const,
      failureReason: null,
    }));
    vi.mocked(registerProfiles).mockResolvedValue({ statuses });
    const first = await authedPost('/admin/profiles/register', { ...owner, entries });
    expect(first.status).toBe(200);
    const saved = await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', owner);
    stubCatalog('c/d');
    const response = await authedPost('/admin/profiles/register', { ...owner, entries });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      statuses: statuses.map(status => ({
        ...status,
        entry: { model: '~a/latest', variant: status.entry.variant },
      })),
    });
    expect(registerProfiles).toHaveBeenLastCalledWith(env.BENCH_DB, expect.anything(), {
      ...owner,
      pairs,
      retryPairs: [],
    });
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', owner)).toEqual(saved);
  });

  it.each([false, true])(
    'repairs an unresolved first alias on re-registration with explicit retry=%s',
    async explicitRetry => {
      vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
      vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(
        BenchmarkModelCatalogSchema.parse({ data: [] })
      );
      const owner = { ownerType: 'user' as const, ownerId: 'retry-owner' };
      const entries = [{ model: '~a/latest' }];
      const first = await authedPost('/admin/profiles/register', { ...owner, entries });
      expect(first.status).toBe(200);
      await expect(first.json()).resolves.toMatchObject({
        statuses: [{ entry: { model: '~a/latest', variant: null }, status: 'failed' }],
      });
      expect(registerProfiles).not.toHaveBeenCalled();
      stubCatalog();
      const pairs = [
        { model: 'a/b', variant: 'low' },
        { model: 'a/b', variant: 'high' },
      ];
      vi.mocked(registerProfiles).mockResolvedValue({
        statuses: pairs.map(entry => ({ entry, status: 'pending' as const, failureReason: null })),
      });
      const response = await authedPost('/admin/profiles/register', {
        ...owner,
        entries,
        ...(explicitRetry ? { retryEntries: entries } : {}),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        statuses: pairs.map(pair => ({
          entry: { model: '~a/latest', variant: pair.variant },
          status: 'pending',
        })),
      });
      expect(registerProfiles).toHaveBeenCalledWith(env.BENCH_DB, expect.anything(), {
        ...owner,
        pairs,
        retryPairs: explicitRetry ? pairs : [],
      });
      expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', owner)).toEqual([
        { model: '~a/latest', pairs, servingPairs: [], resolutionError: null },
      ]);
    }
  );

  it('does not reuse a removed target when the same alias is saved as a new subscription', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    stubCatalog();
    const owner = { ownerType: 'user' as const, ownerId: 'readded-owner' };
    const entries = [{ model: '~a/latest' }];
    vi.mocked(registerProfiles).mockResolvedValue({ statuses: [] });
    expect((await authedPost('/admin/profiles/register', { ...owner, entries })).status).toBe(200);
    expect(
      (await authedPost('/admin/profiles/subscriptions', { ...owner, entries: null })).status
    ).toBe(200);
    stubCatalog('c/d');
    expect((await authedPost('/admin/profiles/register', { ...owner, entries })).status).toBe(200);
    expect(registerProfiles).toHaveBeenLastCalledWith(env.BENCH_DB, expect.anything(), {
      ...owner,
      pairs: [{ model: 'c/d', variant: null }],
      retryPairs: [],
    });
  });

  it('restores a removed serving snapshot only when compensation is explicit', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    stubCatalog();
    const owner = { ownerType: 'user' as const, ownerId: 'restore-owner' };
    const entries = [{ model: '~a/latest' }];
    const pairs = [
      { model: 'a/b', variant: 'low' },
      { model: 'a/b', variant: 'high' },
    ];
    persistSnapshot(
      [{ model: '~a/latest', pairs, servingPairs: pairs, resolutionError: null }],
      owner
    );
    expect(
      (await authedPost('/admin/profiles/subscriptions', { ...owner, entries: null })).status
    ).toBe(200);
    stubCatalog('c/d');
    vi.mocked(lookupProfileStatuses).mockResolvedValue({
      statuses: pairs.map(entry => ({ entry, status: 'ready' as const, failureReason: null })),
    });
    const response = await authedPost('/admin/profiles/subscriptions', {
      ...owner,
      entries,
      restorePrevious: true,
    });
    expect(response.status).toBe(200);
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', owner)).toEqual([
      { model: '~a/latest', pairs, servingPairs: pairs, resolutionError: null },
    ]);
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
  });

  it('assembles custom tables from saved serving pairs without resolving the live alias', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);
    stubCatalog('c/d');
    const owner = { ownerType: 'user' as const, ownerId: 'u1' };
    const pairs = [
      { model: 'a/b', variant: 'low' },
      { model: 'a/b', variant: 'high' },
    ];
    const snapshot = [
      {
        model: '~a/latest',
        pairs: [{ model: 'c/d', variant: null }],
        servingPairs: pairs,
        resolutionError: null,
      },
    ];
    persistSnapshot(snapshot, owner);
    persistSnapshot(
      [
        {
          model: '~a/latest',
          pairs: [{ model: 'c/d', variant: null }],
          servingPairs: [{ model: 'c/d', variant: null }],
          resolutionError: null,
        },
      ],
      { ownerType: 'org', ownerId: 'u1' }
    );
    vi.mocked(listReadyCurrentProfilesForEntries)
      .mockResolvedValueOnce([])
      .mockResolvedValue(
        pairs.map(pair => ({ ...pair, variant: pair.variant ?? '', run_id: 'run-a' }))
      );
    vi.mocked(getSummariesForRuns).mockResolvedValue(
      pairs.map(pair => ({
        ...pair,
        runId: 'run-a',
        routeKey: 'implementation/code_generation' as const,
        accuracy: 0.9,
        avgCostUsd: 0.001,
        avgInputTokens: null,
        avgCachedInputTokens: null,
        avgOutputTokens: null,
        avgReasoningTokens: null,
        avgLatencyMs: 100,
        p50LatencyMs: 90,
        p95LatencyMs: 120,
        cases: 5,
        errors: 0,
        timeouts: 0,
        routeAccuracy: null,
      }))
    );
    const response = await authedPost('/admin/custom-routing-table', {
      ...owner,
      entries: [{ model: '~a/latest' }, { model: 'c/d' }],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      table: { routes: Record<string, { model: string; variant: string }[]> };
    };
    expect(
      body.table.routes['implementation/code_generation']
        .map(({ model, variant }) => ({
          model,
          variant,
        }))
        .sort((left, right) => left.variant.localeCompare(right.variant))
    ).toEqual([
      { model: 'a/b', variant: 'high' },
      { model: 'a/b', variant: 'low' },
    ]);
    expect(listReadyCurrentProfilesForEntries).toHaveBeenCalledTimes(2);
    expect(listReadyCurrentProfilesForEntries).toHaveBeenLastCalledWith(
      env.BENCH_DB,
      expect.anything(),
      pairs
    );
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', owner)).toEqual(snapshot);
  });
});

describe('POST /admin/profiles/register', () => {
  it('returns 400 when benchmark config is not set', async () => {
    const res = await authedPost('/admin/profiles/register', {
      ownerType: 'user',
      ownerId: 'u1',
      entries: [{ model: 'a/b' }],
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining('benchmark config not set'),
    });
    expect(registerProfiles).not.toHaveBeenCalled();
  });

  it('returns 400 for malformed body', async () => {
    // Validation fails before the handler reads config — do not queue a
    // mockResolvedValueOnce here or it will leak into later tests.
    const res = await authedPost('/admin/profiles/register', {
      ownerType: 'user',
      ownerId: 'u1',
      entries: [],
    });
    expect(res.status).toBe(400);
    expect(registerProfiles).not.toHaveBeenCalled();
  });

  it('returns 200 with statuses on successful admission', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);
    vi.mocked(registerProfiles).mockResolvedValueOnce({
      statuses: [
        { entry: { model: 'a/b', variant: null }, status: 'pending', failureReason: null },
      ],
    });

    const res = await authedPost('/admin/profiles/register', {
      ownerType: 'user',
      ownerId: 'u1',
      entries: [{ model: 'a/b' }],
      retryEntries: [{ model: 'a/b' }],
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      statuses: [
        { entry: { model: 'a/b', variant: null }, status: 'pending', failureReason: null },
      ],
    });
    expect(registerProfiles).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.objectContaining({
        minAccuracy: TEST_CONFIG.minAccuracy,
        accuracyNoiseBand: TEST_CONFIG.accuracyNoiseBand,
      }),
      expect.objectContaining({
        ownerType: 'user',
        ownerId: 'u1',
        pairs: [{ model: 'a/b', variant: null }],
        retryPairs: [{ model: 'a/b', variant: null }],
      })
    );
    expect(
      await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', {
        ownerType: 'user',
        ownerId: 'u1',
      })
    ).toEqual([
      {
        model: 'a/b',
        pairs: [{ model: 'a/b', variant: null }],
        servingPairs: [],
        resolutionError: null,
      },
    ]);
  });

  it.each([DEFAULT_BENCHMARK_ORG_ID, null])(
    'uses configured benchmark credentials rather than the requesting owner (%s)',
    async benchmarkOrgId => {
      const expectedOrganization = benchmarkOrgId ?? DEFAULT_BENCHMARK_ORG_ID;
      const originalCliUrl = env.KILO_CLI_API_URL;
      env.KILO_CLI_API_URL = 'http://localhost:3000';
      const actual = await vi.importActual<typeof ExecutableModelsModule>('./executable-models');
      vi.mocked(fetchExecutableBenchmarkModelCatalog).mockImplementation(
        actual.fetchExecutableBenchmarkModelCatalog
      );
      const catalog = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
      const mints: unknown[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn<typeof fetch>(async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.href === UTS_TEST_MINT_URL) {
            if (typeof init?.body !== 'string') throw new Error('expected a string request body');
            const body = JSON.parse(init.body) as {
              account: string;
              audience: string;
              scope: string;
            };
            mints.push(body);
            return Response.json(utsBotTokenAnswer(body.audience, body.scope));
          }
          if (
            url.href !== `http://localhost:3000/api/organizations/${expectedOrganization}/models`
          ) {
            return new Response('{}', { status: 404 });
          }
          const headers = new Headers(init?.headers);
          expect(headers.get('authorization')).toBe(`Bearer ${catalog.access_token}`);
          expect(headers.get('x-kilocode-organizationid')).toBe(expectedOrganization);
          return Response.json({ data: [{ id: 'a/b', supported_parameters: ['tools'] }] });
        })
      );
      try {
        vi.mocked(getConfigRows).mockResolvedValueOnce({
          ...TEST_CONFIG_ROWS,
          config: {
            ...TEST_CONFIG_ROWS.config,
            benchmark_user_id: DEFAULT_BENCHMARK_USER_ID,
            benchmark_org_id: benchmarkOrgId,
          },
        });
        const statuses = [
          {
            entry: { model: 'a/b', variant: null },
            status: 'pending' as const,
            failureReason: null,
          },
        ];
        vi.mocked(registerProfiles).mockResolvedValueOnce({ statuses });
        const response = await authedPost('/admin/profiles/register', {
          ownerType: 'org',
          ownerId: 'requesting-org',
          entries: [{ model: 'a/b' }],
        });
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ statuses });
        // The mint names the configured benchmark identity, never the requesting owner.
        expect(mints).toEqual([
          {
            account: DEFAULT_BENCHMARK_USER_ID,
            audience: KILO_API_AUDIENCE,
            scope: KILO_API_BENCHMARK_CATALOG_SCOPE,
          },
        ]);
        expect(registerProfiles).toHaveBeenCalledWith(env.BENCH_DB, expect.anything(), {
          ownerType: 'org',
          ownerId: 'requesting-org',
          pairs: [{ model: 'a/b', variant: null }],
          retryPairs: [],
        });
        expect(
          await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', {
            ownerType: 'org',
            ownerId: 'requesting-org',
          })
        ).toEqual([
          {
            model: 'a/b',
            pairs: [{ model: 'a/b', variant: null }],
            servingPairs: [],
            resolutionError: null,
          },
        ]);
      } finally {
        env.KILO_CLI_API_URL = originalCliUrl;
      }
    }
  );

  it('expands each model to every catalog effort and retries only listed models', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);
    stubCatalog();
    vi.mocked(registerProfiles).mockResolvedValueOnce({ statuses: [] });

    const res = await authedPost('/admin/profiles/register', {
      ownerType: 'org',
      ownerId: 'o1',
      entries: [{ model: 'a/b' }, { model: 'c/d' }],
      retryEntries: [{ model: 'a/b' }],
    });

    expect(res.status).toBe(200);
    expect(registerProfiles).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.anything(),
      expect.objectContaining({
        pairs: [
          { model: 'a/b', variant: 'low' },
          { model: 'a/b', variant: 'high' },
          { model: 'c/d', variant: null },
        ],
        retryPairs: [
          { model: 'a/b', variant: 'low' },
          { model: 'a/b', variant: 'high' },
        ],
      })
    );
  });

  it('reports unavailable models as failed while admitting unrelated executable pairs', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);
    stubCatalog();
    const pairs = [
      { model: 'a/b', variant: 'low' },
      { model: 'a/b', variant: 'high' },
    ];
    const statuses = pairs.map(entry => ({
      entry,
      status: 'pending' as const,
      failureReason: null,
    }));
    vi.mocked(registerProfiles).mockResolvedValueOnce({ statuses });
    const res = await authedPost('/admin/profiles/register', {
      ownerType: 'user',
      ownerId: 'u1',
      entries: [{ model: 'a/b' }, { model: 'gone/model' }],
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      statuses: [
        ...statuses,
        {
          entry: { model: 'gone/model', variant: null },
          status: 'failed',
          failureReason: 'Model is unavailable in the executable benchmark catalog.',
        },
      ],
    });
    expect(registerProfiles).toHaveBeenCalledWith(env.BENCH_DB, expect.anything(), {
      ownerType: 'user',
      ownerId: 'u1',
      pairs,
      retryPairs: [],
    });
    expect(
      await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', {
        ownerType: 'user',
        ownerId: 'u1',
      })
    ).toEqual([
      { model: 'a/b', pairs, servingPairs: [], resolutionError: null },
      {
        model: 'gone/model',
        pairs: [],
        servingPairs: [],
        resolutionError: 'Model is unavailable in the executable benchmark catalog.',
      },
    ]);
  });

  it('returns 429 with retryAt when quota is exceeded', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);
    vi.mocked(registerProfiles).mockRejectedValueOnce(
      new ProfileQuotaExceededError({
        error:
          'Profile benchmark request limit reached. New benchmarks can be requested after 2026-07-29T12:00:00.000Z.',
        retryAt: '2026-07-29T12:00:00.000Z',
      })
    );

    const res = await authedPost('/admin/profiles/register', {
      ownerType: 'org',
      ownerId: 'o1',
      entries: [{ model: 'a/b' }],
    });
    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toEqual({
      error:
        'Profile benchmark request limit reached. New benchmarks can be requested after 2026-07-29T12:00:00.000Z.',
      retryAt: '2026-07-29T12:00:00.000Z',
    });
  });
});

describe('POST /admin/profiles/subscriptions', () => {
  it('requires authentication before replacing subscriptions', async () => {
    const response = await request('/admin/profiles/subscriptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerType: 'user', ownerId: 'u1', entries: null }),
    });
    expect(response.status).toBe(401);
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT * FROM benchmark_subscriptions').all()).toEqual([]);
  });

  it('returns 400 without a benchmark config', async () => {
    const response = await authedPost('/admin/profiles/subscriptions', {
      ownerType: 'user',
      ownerId: 'u1',
      entries: [{ model: 'a/b' }],
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Benchmark config is not configured.',
    });
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
    expect(lookupProfileStatuses).not.toHaveBeenCalled();
  });

  it.each([
    { ownerType: 'platform', ownerId: 'u1', entries: null },
    { ownerType: 'user', ownerId: '', entries: null },
    { ownerType: 'user', ownerId: 'u1', entries: [] },
    { ownerType: 'user', ownerId: 'u1' },
  ])('rejects invalid replacement $ownerType/$ownerId', async body => {
    const response = await authedPost('/admin/profiles/subscriptions', body);
    expect(response.status).toBe(400);
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT * FROM benchmark_subscriptions').all()).toEqual([]);
  });

  it.each(['user', 'org'] as const)(
    'bootstraps a saved %s pool and reports alias statuses using concrete measurements',
    async ownerType => {
      vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
      stubCatalog();
      const owner = { ownerType, ownerId: 'owner' };
      const entries = [{ model: '~a/latest' }, { model: 'a/b' }];
      const pairs = [
        { model: 'a/b', variant: 'low' },
        { model: 'a/b', variant: 'high' },
      ];
      const statuses = [
        { entry: pairs[0], status: 'ready' as const, failureReason: null },
        { entry: pairs[1], status: 'pending' as const, failureReason: null },
      ];
      vi.mocked(lookupProfileStatuses).mockResolvedValue({ statuses });

      const response = await authedPost('/admin/profiles/subscriptions', { ...owner, entries });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        statuses: entries.flatMap(({ model }) =>
          statuses.map(status => ({ ...status, entry: { ...status.entry, model } }))
        ),
      });
      expect(lookupProfileStatuses).toHaveBeenCalledExactlyOnceWith(
        env.BENCH_DB,
        expect.objectContaining({ router: 'efficient' }),
        { pairs }
      );
      expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', owner)).toEqual(
        entries.map(({ model }) => ({ model, pairs, servingPairs: [], resolutionError: null }))
      );
      // An owner pool row is registered with neither request flag: legacy user-queue
      // admission is retired, so only the paid request path may claim owner work. A row
      // that flipped user_requested here would re-admit it behind the owner's back.
      expect(
        sqlite
          .prepare(`
        SELECT model, variant, status, platform_requested, user_requested
        FROM benchmark_profiles ORDER BY variant
      `)
          .all()
      ).toEqual([
        {
          model: 'a/b',
          variant: 'high',
          status: 'pending',
          platform_requested: 0,
          user_requested: 0,
        },
        {
          model: 'a/b',
          variant: 'low',
          status: 'pending',
          platform_requested: 0,
          user_requested: 0,
        },
      ]);
      expect(registerProfiles).not.toHaveBeenCalled();
    }
  );

  it('fully replaces and removes only the selected owner pool without retargeting saved aliases', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    stubCatalog();
    const owner = { ownerType: 'user' as const, ownerId: 'owner' };
    const otherOwner = { ownerType: 'org' as const, ownerId: 'owner' };
    const otherSnapshot = [
      {
        model: 'c/d',
        pairs: [{ model: 'c/d', variant: null }],
        servingPairs: [{ model: 'c/d', variant: null }],
        resolutionError: null,
      },
    ];
    persistSnapshot(otherSnapshot, otherOwner);
    const pairs = [
      { model: 'a/b', variant: 'low' },
      { model: 'a/b', variant: 'high' },
    ];
    vi.mocked(lookupProfileStatuses).mockImplementation(async (_db, _config, { pairs }) => ({
      statuses: pairs.map(entry => ({ entry, status: 'pending' as const, failureReason: null })),
    }));
    const initial = await authedPost('/admin/profiles/subscriptions', {
      ...owner,
      entries: [{ model: '~a/latest' }, { model: 'c/d' }],
    });
    expect(initial.status).toBe(200);
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockClear();
    stubCatalog('c/d');

    const replacement = await authedPost('/admin/profiles/subscriptions', {
      ...owner,
      entries: [{ model: '~a/latest' }],
    });
    expect(replacement.status).toBe(200);
    await expect(replacement.json()).resolves.toEqual({
      statuses: pairs.map(pair => ({
        entry: { model: '~a/latest', variant: pair.variant },
        status: 'pending',
        failureReason: null,
      })),
    });
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', owner)).toEqual([
      { model: '~a/latest', pairs, servingPairs: [], resolutionError: null },
    ]);
    expect(lookupProfileStatuses).toHaveBeenLastCalledWith(env.BENCH_DB, expect.anything(), {
      pairs,
    });
    vi.mocked(lookupProfileStatuses).mockClear();
    const removal = await authedPost('/admin/profiles/subscriptions', { ...owner, entries: null });
    expect(removal.status).toBe(200);
    await expect(removal.json()).resolves.toEqual({ statuses: [] });
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', owner)).toEqual([]);
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', otherOwner)).toEqual(
      otherSnapshot
    );
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
    expect(lookupProfileStatuses).not.toHaveBeenCalled();
    expect(registerProfiles).not.toHaveBeenCalled();
  });

  it('keeps unavailable subscriptions failed without blocking an executable subscription', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);
    vi.mocked(lookupProfileStatuses).mockResolvedValueOnce({
      statuses: [
        { entry: { model: 'a/b', variant: null }, status: 'pending', failureReason: null },
      ],
    });
    const owner = { ownerType: 'user' as const, ownerId: 'u1' };
    const response = await authedPost('/admin/profiles/subscriptions', {
      ...owner,
      entries: [{ model: 'gone/model' }, { model: 'a/b' }],
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      statuses: [
        {
          entry: { model: 'gone/model', variant: null },
          status: 'failed',
          failureReason: 'Model is unavailable in the executable benchmark catalog.',
        },
        { entry: { model: 'a/b', variant: null }, status: 'pending', failureReason: null },
      ],
    });
    expect(sqlite.prepare('SELECT model, variant FROM benchmark_profiles').all()).toEqual([
      { model: 'a/b', variant: '' },
    ]);
    expect(registerProfiles).not.toHaveBeenCalled();
  });
});

describe('POST /admin/profiles/status', () => {
  it('returns 400 when benchmark config is not set', async () => {
    const res = await authedPost('/admin/profiles/status', {
      entries: [{ model: 'a/b' }],
    });
    expect(res.status).toBe(400);
    expect(lookupProfileStatuses).not.toHaveBeenCalled();
  });

  it('returns current statuses', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);
    persistSnapshot([
      {
        model: 'a/b',
        pairs: [{ model: 'a/b', variant: null }],
        servingPairs: [{ model: 'a/b', variant: null }],
        resolutionError: null,
      },
    ]);
    vi.mocked(lookupProfileStatuses).mockResolvedValueOnce({
      statuses: [{ entry: { model: 'a/b', variant: null }, status: 'ready', failureReason: null }],
    });

    const res = await authedPost('/admin/profiles/status', {
      entries: [{ model: 'a/b' }],
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      statuses: [{ entry: { model: 'a/b', variant: null }, status: 'ready', failureReason: null }],
    });
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
  });

  it('looks up snapshots by both owner type and owner id rather than the platform snapshot', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    stubCatalog('c/d');
    const user = { ownerType: 'user' as const, ownerId: 'owner' };
    const org = { ownerType: 'org' as const, ownerId: 'owner' };
    persistSnapshot(
      [
        {
          model: '~a/latest',
          pairs: [{ model: 'a/b', variant: 'high' }],
          servingPairs: [],
          resolutionError: null,
        },
      ],
      user
    );
    persistSnapshot(
      [
        {
          model: '~a/latest',
          pairs: [{ model: 'c/d', variant: null }],
          servingPairs: [],
          resolutionError: null,
        },
      ],
      org
    );
    persistSnapshot([
      {
        model: '~a/latest',
        pairs: [{ model: 'platform/old', variant: null }],
        servingPairs: [],
        resolutionError: null,
      },
    ]);
    vi.mocked(lookupProfileStatuses)
      .mockResolvedValueOnce({
        statuses: [
          {
            entry: { model: 'a/b', variant: 'high' },
            status: 'ready',
            failureReason: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        statuses: [
          {
            entry: { model: 'c/d', variant: null },
            status: 'pending',
            failureReason: null,
          },
        ],
      });
    const userResponse = await authedPost('/admin/profiles/status', {
      ...user,
      entries: [{ model: '~a/latest' }],
    });
    expect(userResponse.status).toBe(200);
    await expect(userResponse.json()).resolves.toEqual({
      statuses: [
        {
          entry: { model: '~a/latest', variant: 'high' },
          status: 'ready',
          failureReason: null,
        },
      ],
    });
    const orgResponse = await authedPost('/admin/profiles/status', {
      ...org,
      entries: [{ model: '~a/latest' }],
    });
    expect(orgResponse.status).toBe(200);
    await expect(orgResponse.json()).resolves.toEqual({
      statuses: [
        {
          entry: { model: '~a/latest', variant: null },
          status: 'pending',
          failureReason: null,
        },
      ],
    });
    expect(lookupProfileStatuses).toHaveBeenNthCalledWith(1, env.BENCH_DB, expect.anything(), {
      pairs: [{ model: 'a/b', variant: 'high' }],
    });
    expect(lookupProfileStatuses).toHaveBeenNthCalledWith(2, env.BENCH_DB, expect.anything(), {
      pairs: [{ model: 'c/d', variant: null }],
    });
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('looks up every persisted effort and reports unsaved models as failed', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);
    persistSnapshot([
      {
        model: 'a/b',
        pairs: [
          { model: 'a/b', variant: 'low' },
          { model: 'a/b', variant: 'high' },
        ],
        servingPairs: [],
        resolutionError: null,
      },
    ]);
    const statuses = [
      { entry: { model: 'a/b', variant: 'low' }, status: 'ready' as const, failureReason: null },
      { entry: { model: 'a/b', variant: 'high' }, status: 'pending' as const, failureReason: null },
    ];
    vi.mocked(lookupProfileStatuses).mockResolvedValueOnce({ statuses });

    const res = await authedPost('/admin/profiles/status', {
      entries: [{ model: 'gone/model' }, { model: 'a/b' }],
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      statuses: [
        {
          entry: { model: 'gone/model', variant: null },
          status: 'failed',
          failureReason: 'Model is unavailable in the executable benchmark catalog.',
        },
        ...statuses,
      ],
    });
    expect(lookupProfileStatuses).toHaveBeenCalledWith(env.BENCH_DB, expect.anything(), {
      pairs: [
        { model: 'a/b', variant: 'low' },
        { model: 'a/b', variant: 'high' },
      ],
    });
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
  });

  it('skips lookup and live resolution when no requested subscription is persisted', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);

    const res = await authedPost('/admin/profiles/status', {
      entries: [{ model: 'gone/model' }],
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      statuses: [
        {
          entry: { model: 'gone/model', variant: null },
          status: 'failed',
          failureReason: 'Model is unavailable in the executable benchmark catalog.',
        },
      ],
    });
    expect(lookupProfileStatuses).not.toHaveBeenCalled();
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
  });
});

describe('POST /admin/custom-routing-table', () => {
  it('assembles from every saved serving effort of the requested pool models', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);
    const snapshot = [
      {
        model: 'a/b',
        pairs: [
          { model: 'a/b', variant: 'low' },
          { model: 'a/b', variant: 'high' },
        ],
        servingPairs: [
          { model: 'a/b', variant: 'low' },
          { model: 'a/b', variant: 'high' },
        ],
        resolutionError: null,
      },
      {
        model: 'c/d',
        pairs: [{ model: 'c/d', variant: null }],
        servingPairs: [{ model: 'c/d', variant: null }],
        resolutionError: null,
      },
    ];
    persistSnapshot(snapshot);
    vi.mocked(listReadyCurrentProfilesForEntries).mockResolvedValueOnce([]);

    const res = await authedPost('/admin/custom-routing-table', {
      entries: [{ model: 'a/b' }, { model: 'gone/model' }, { model: 'c/d' }],
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ table: null });
    expect(listReadyCurrentProfilesForEntries).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.objectContaining({ repetitions: 3 }),
      [
        { model: 'a/b', variant: 'low' },
        { model: 'a/b', variant: 'high' },
        { model: 'c/d', variant: null },
      ]
    );
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
  });

  it('returns a null table without a registry read when no subscription is persisted', async () => {
    vi.mocked(getConfigRows).mockResolvedValueOnce(TEST_CONFIG_ROWS);

    const res = await authedPost('/admin/custom-routing-table', {
      entries: [{ model: 'gone/model' }],
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ table: null });
    expect(listReadyCurrentProfilesForEntries).not.toHaveBeenCalled();
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
  });
});

describe('router selection', () => {
  it('uses the selected router preset when a configuration omits its pool', async () => {
    const response = await authedPut('/admin/config?router=frontier', {
      ...TEST_CONFIG,
      deciderModels: undefined,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      config: { router: 'frontier', deciderModels: [{ id: '~openai/gpt-sol-latest' }] },
    });
  });

  it('saves frontier config using query router and its independent thresholds', async () => {
    const response = await authedPut('/admin/config?router=frontier', {
      ...TEST_CONFIG,
      accuracyNoiseBand: 0.03,
      frontierMinAccuracyDelta: 0.02,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { config: Record<string, unknown> };
    expect(body.config).toMatchObject({ router: 'frontier', accuracyNoiseBand: 0.03 });
    // The payload's delta is not saved; the response carries the canonical
    // fixed policy value the previous web release still parses.
    expect(body.config).toMatchObject({ frontierMinAccuracyDelta: 0 });
    expect(replaceConfig).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.objectContaining({ accuracy_noise_band: 0.03 }),
      expect.any(Array),
      expect.any(Array),
      'frontier',
      { preserveOmittedAccuracyShrinkK: true }
    );
    const [, saved] = vi.mocked(replaceConfig).mock.calls[0];
    expect(saved).not.toHaveProperty('frontier_min_accuracy_delta');
  });

  it('keeps classifier starts on the shared efficient benchmark identity', async () => {
    vi.mocked(getConfigRows).mockResolvedValue(TEST_CONFIG_ROWS);
    const response = await authedPost('/admin/runs?router=frontier', { kind: 'classifier' });
    expect(response.status).toBe(200);
    expect(getConfigRows).toHaveBeenCalledWith(env.BENCH_DB, 'efficient');
    expect(insertRun).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.objectContaining({
        kind: 'classifier',
        router: 'efficient',
        benchmark_user_id: DEFAULT_BENCHMARK_USER_ID,
        benchmark_org_id: DEFAULT_BENCHMARK_ORG_ID,
      }),
      expect.any(Array),
      expect.any(Array)
    );
  });

  it('defaults config and table reads to efficient', async () => {
    await authedGet('/admin/config');
    await authedGet('/admin/routing-table');
    expect(getConfigRows).toHaveBeenCalledWith(env.BENCH_DB, 'efficient');
    expect(getLatestRoutingTable).toHaveBeenCalledWith(env.BENCH_DB, 'efficient');
  });

  it('selects frontier config, runs and table independently', async () => {
    vi.mocked(getConfigRows).mockResolvedValue({
      ...TEST_CONFIG_ROWS,
      config: { ...TEST_CONFIG_ROWS.config, router: 'frontier' },
    });
    const response = await authedGet('/admin/config?router=frontier');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      config: { router: 'frontier', accuracyNoiseBand: 0.05 },
    });
    await authedGet('/admin/runs?router=frontier');
    await authedGet('/admin/routing-table?router=frontier');
    expect(getConfigRows).toHaveBeenCalledWith(env.BENCH_DB, 'frontier');
    expect(listRuns).toHaveBeenCalledWith(
      env.BENCH_DB,
      20,
      expect.objectContaining({ router: 'frontier' })
    );
    expect(getLatestRoutingTable).toHaveBeenCalledWith(env.BENCH_DB, 'frontier');
  });

  it('rejects invalid routers', async () => {
    expect((await authedGet('/admin/config?router=unknown')).status).toBe(400);
  });

  it('inspects owner queue coverage for frontier', async () => {
    vi.mocked(getConfigRows).mockResolvedValue({
      ...TEST_CONFIG_ROWS,
      config: { ...TEST_CONFIG_ROWS.config, router: 'frontier' },
    });
    const response = await authedGet('/admin/registry?router=frontier');
    expect(response.status).toBe(200);
    expect(countCurrentProfilesByStatus).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.objectContaining({ router: 'frontier' }),
      'user',
      '2026-06-01T00:00:00.000Z'
    );
  });
});

describe('retired concurrency knobs', () => {
  it('saves a config from a previous admin UI without the retired knobs', async () => {
    const response = await authedPut('/admin/config', {
      ...TEST_CONFIG,
      maxConcurrency: 150,
      userMaxConcurrency: 100,
    });

    expect(response.status).toBe(200);
    const [, saved] = vi.mocked(replaceConfig).mock.calls[0];
    expect(saved).not.toHaveProperty('maxConcurrency');
    expect(saved).not.toHaveProperty('userMaxConcurrency');
  });
});

describe('body router selection', () => {
  it('saves frontier from the body when no query router is supplied', async () => {
    const response = await authedPut('/admin/config', { ...TEST_CONFIG, router: 'frontier' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ config: { router: 'frontier' } });
    expect(replaceConfig).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.anything(),
      expect.any(Array),
      expect.any(Array),
      'frontier',
      { preserveOmittedAccuracyShrinkK: true }
    );
  });

  it('admits frontier owner profiles under the frontier config', async () => {
    vi.mocked(getConfigRows).mockImplementation(async (_db, router = 'efficient') => ({
      ...TEST_CONFIG_ROWS,
      config: { ...TEST_CONFIG_ROWS.config, router },
    }));
    vi.mocked(registerProfiles).mockResolvedValueOnce({ statuses: [] });
    const response = await authedPost('/admin/profiles/register', {
      router: 'frontier',
      ownerType: 'user',
      ownerId: 'owner',
      entries: [{ model: 'a/b' }],
    });
    expect(response.status).toBe(200);
    expect(getConfigRows).toHaveBeenCalledWith(env.BENCH_DB, 'frontier');
    expect(registerProfiles).toHaveBeenCalledWith(
      env.BENCH_DB,
      expect.objectContaining({ router: 'frontier' }),
      expect.objectContaining({ ownerId: 'owner' })
    );
  });
});
