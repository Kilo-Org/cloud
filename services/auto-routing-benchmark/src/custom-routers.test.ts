import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stsBinding } from './test-support/sts-bundle';
import {
  CUSTOM_ROUTER_STATUS_BATCH_PATH,
  CUSTOM_ROUTER_STATUS_PATH,
  PLATFORM_MEASUREMENTS_PATH,
  PlatformMeasurementsResponseSchema,
} from '@kilocode/auto-routing-contracts';
import type {
  BenchmarkConfig,
  ClientCustomRouterEntry,
  CustomRouterBenchmarkContext,
  CustomRouterEntry,
  CustomRouterStatusRequest,
  CustomRoutingTable,
  GatewayCustomRouterEntry,
} from '@kilocode/auto-routing-contracts';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import {
  assembleCustomRouterTable,
  computeCustomRouterReadinessVersion,
  invalidateCustomRouterCatalogCache,
  lookupCustomRouterBlockers,
  lookupCustomRouterStatuses,
  lookupCustomRouterStatusesBatch,
  resolveCustomRouterEntries,
} from './custom-routers';
import { DECIDER_CASES } from './datasets/decider-cases';
import { CLIENT_PROFILE_ALL_FAILED_REASON } from './client-profiles';
import { CLIENT_EVAL_REVISION, clientEvalCaseCountForRouter } from './measurement-revision';
import { BenchmarkModelCatalogSchema } from './platform-models';
import { computeEngineIdentity } from './run';
import { countCurrentProfilesByStatus, listCurrentPlatformProfileStatuses } from './db';
import { saveBenchmarkConfig } from './config';
import { app } from './index';
import { STS_ENV, stsBearer, stsOnlyFetch, warmStsVerifier } from './test-support/sts-request-auth';

beforeEach(async () => {
  invalidateCustomRouterCatalogCache();
  vi.stubGlobal('fetch', stsOnlyFetch);
  await warmStsVerifier();
});

const CONFIG: BenchmarkConfig = {
  router: 'efficient',
  accuracyNoiseBand: 0.05,
  classifierModels: ['typesafe/jev-1.13'],
  deciderModels: [{ id: 'vendor/platform' }],
  minAccuracy: 0.7,
  productionTokenProfile: null,
  switchHorizonTurns: null,
  benchmarkUserId: null,
  benchmarkOrgId: null,
  updatedAt: null,
  updatedBy: null,
};

const ENGINE = computeEngineIdentity('decider', 'efficient');
const OLD_ENGINE = 'efficient:v0:old';
const ROUTE = 'implementation/code_generation';
const LOCAL = 'client:ollama/qwen3:32b';

const localModel: ClientCustomRouterEntry = {
  kind: 'client',
  provider: 'ollama',
  model: 'qwen3:32b',
  variants: ['low'],
  capabilities: {
    contextLength: 32_768,
    inputModalities: ['text'],
    toolCall: true,
    reasoning: true,
  },
  pricing: null,
};

const clientOnly: CustomRouterBenchmarkContext = {
  ownerType: 'user',
  ownerId: 'user-1',
  baseRouter: 'efficient',
  entries: [localModel],
  clientEvalEntryKeys: [LOCAL],
};

const catalogFetch: typeof fetch = async () =>
  Response.json({
    data: [{ id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } }],
  });

const withGateway: CustomRouterBenchmarkContext = {
  ...clientOnly,
  entries: [localModel, { kind: 'gateway', model: 'vendor/gw' }],
};

const source = {
  catalogEnv: { KILO_WEB_API_BASE_URL: 'https://app.test' },
  fetchImpl: catalogFetch,
  now: new Date('2026-10-16T12:00:00.000Z'),
};

function summary(model: string, variant: string | null, accuracy: number) {
  return {
    model,
    variant,
    routeKey: ROUTE,
    accuracy,
    avgCostUsd: 0,
    avgLatencyMs: 900,
    p50LatencyMs: 900,
    p95LatencyMs: 1200,
    cases: 20,
    errors: 0,
    timeouts: 0,
    routeAccuracy: null,
  };
}

describe('custom router tables and statuses (real SQLite)', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
  });

  function clientProfile(row: {
    id: string;
    engine?: string;
    accuracy: number;
    updatedAt: string;
    ownerId?: string;
    variant?: string;
    status?: 'pending' | 'ready' | 'failed';
    results?: number;
  }) {
    sqlite
      .prepare(
        `INSERT INTO client_profiles (id, owner_type, owner_id, router, entry_kind, provider, model,
          variant, engine_identity, repetitions, status, results, accuracy, p50_latency_ms,
          route_summaries, created_at, updated_at)
         VALUES (?, 'user', ?, 'efficient', 'client', 'ollama', 'qwen3:32b', ?, ?, 3, ?, ?, ?, 900,
           ?, ?, ?)`
      )
      .run(
        row.id,
        row.ownerId ?? 'user-1',
        row.variant ?? 'low',
        row.engine ?? ENGINE,
        row.status ?? 'ready',
        row.results ?? DECIDER_CASES.length * 3,
        row.accuracy,
        JSON.stringify([summary(LOCAL, row.variant ?? 'low', row.accuracy)]),
        row.updatedAt,
        row.updatedAt
      );
  }

  function platformProfile(row: {
    engine: string;
    status: 'pending' | 'ready';
    runId: string | null;
    accuracy?: number;
  }) {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions, status,
          run_id, requested_at, updated_at, completed_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/gw', '', ?, 3, ?, ?, '2026-10-01', '2026-10-01', '2026-10-01', 0, 1)`
      )
      .run(row.engine, row.status, row.runId);
    if (row.runId && row.accuracy !== undefined) {
      sqlite
        .prepare(
          `INSERT INTO model_summaries (run_id, model, variant, route_key, accuracy, avg_cost_usd,
            avg_latency_ms, p50_latency_ms, cases, errors, p95_latency_ms, timeouts)
           VALUES (?, 'vendor/gw', '', ?, ?, 0.001, 800, 800, 20, 0, 900, 0)`
        )
        .run(row.runId, ROUTE, row.accuracy);
    }
  }

  // The run that produced a ready row, as the deployed table and the paid flow write it.
  // `admission_marker` is the durable paid-flow proof; NULL is exactly a legacy measurement.
  function runRow(id: string, admitted: boolean, model = 'vendor/gw') {
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (id, router, kind, purpose, status, started_at, completed_at,
          min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity,
          admission_marker)
         VALUES (?, 'efficient', 'decider', 'platform', 'completed', '2026-10-01', '2026-10-01',
           0.7, 3, 0, 3, ?, ?)`
      )
      .run(id, ENGINE, admitted ? `marker-${id}` : null);
    sqlite
      .prepare(`INSERT INTO run_models (run_id, model, variant, enqueued) VALUES (?, ?, '', 1)`)
      .run(id, model);
  }

  const candidates = (table: CustomRoutingTable | null) =>
    (table?.routes[ROUTE] ?? []).map(c => ({
      model: c.model,
      variant: c.variant,
      accuracy: c.accuracy,
      stale: c.stale ?? false,
      estimatedRequestCostUsd: c.estimatedRequestCostUsd,
    }));

  it('emits a current client measurement as a $0 client candidate', async () => {
    clientProfile({ id: 'current', accuracy: 0.9, updatedAt: '2026-10-10' });
    const { table } = await assembleCustomRouterTable(db, CONFIG, clientOnly, source);
    expect(candidates(table)).toEqual([
      { model: LOCAL, variant: 'low', accuracy: 0.9, stale: false, estimatedRequestCostUsd: 0 },
    ]);
  });

  it('reports a failing client row with a finite attempt count and its reason', async () => {
    // A genuine failed client row round trip: client_profiles has no attempt counters, class
    // or `unavailable` state, so the reported failure must be one concrete attempt with the
    // row's own reason — never `undefined`/NaN on the wire.
    clientProfile({ id: 'current', accuracy: 0.4, updatedAt: '2026-10-10' });
    sqlite.exec(`UPDATE client_profiles SET status = 'failed',
      failure_reason = 'Client evaluation failed on this device.'`);
    const statuses = await lookupCustomRouterStatuses(db, CONFIG, clientOnly, source);
    const variant = statuses.entries[0]?.variants[0];
    expect(variant).toMatchObject({
      status: 'failed',
      availability: 'unbenchmarked',
      failure: {
        kind: 'retryable',
        attempts: 1,
        failureClass: 'unknown',
        reason: 'Client evaluation failed on this device.',
      },
    });
    expect(Number.isFinite(variant?.failure?.attempts)).toBe(true);
    // The whole payload stays JSON-clean: a NaN would serialize as null.
    expect(JSON.parse(JSON.stringify(variant))).toEqual(JSON.parse(JSON.stringify(variant)));
    expect(JSON.stringify(variant)).not.toContain('null,"attempts"');
  });

  it('serves an older-engine measurement flagged stale', async () => {
    clientProfile({ id: 'old', engine: OLD_ENGINE, accuracy: 0.8, updatedAt: '2026-10-01' });
    const { table } = await assembleCustomRouterTable(db, CONFIG, clientOnly, source);
    expect(candidates(table)).toEqual([expect.objectContaining({ accuracy: 0.8, stale: true })]);
  });

  it('prefers the current measurement over a more recently updated older one', async () => {
    clientProfile({ id: 'current', accuracy: 0.9, updatedAt: '2026-10-01' });
    clientProfile({ id: 'old', engine: OLD_ENGINE, accuracy: 0.8, updatedAt: '2026-10-09' });
    const { table } = await assembleCustomRouterTable(db, CONFIG, clientOnly, source);
    expect(candidates(table)).toEqual([expect.objectContaining({ accuracy: 0.9, stale: false })]);
  });

  it('keeps serving a complete stale measurement while the current one is partial', async () => {
    clientProfile({ id: 'partial', accuracy: 1, updatedAt: '2026-10-12', results: 3 });
    clientProfile({ id: 'old', engine: OLD_ENGINE, accuracy: 0.8, updatedAt: '2026-10-01' });
    const { table } = await assembleCustomRouterTable(db, CONFIG, clientOnly, source);
    expect(candidates(table)).toEqual([expect.objectContaining({ accuracy: 0.8, stale: true })]);
    const status = await lookupCustomRouterStatuses(db, CONFIG, clientOnly, source);
    expect(status.entries[0]?.variants).toEqual([
      {
        variant: 'low',
        status: 'stale',
        failureReason: null,
        linked: false,
        availability: 'stale',
      },
    ]);
  });

  it('serves a partial current measurement when no stale one exists', async () => {
    clientProfile({ id: 'partial', accuracy: 1, updatedAt: '2026-10-12', results: 3 });
    const { table } = await assembleCustomRouterTable(db, CONFIG, clientOnly, source);
    expect(candidates(table)).toEqual([expect.objectContaining({ accuracy: 1, stale: false })]);
  });

  it('materializes client rollups only for table reads, keeping status reads read-only', async () => {
    sqlite
      .prepare(
        `INSERT INTO client_profiles (id, owner_type, owner_id, router, entry_kind, provider,
          model, variant, engine_identity, repetitions, status, upload_seq, created_at, updated_at)
         VALUES ('dirty', 'user', 'user-1', 'efficient', 'client', 'ollama', 'qwen3:32b', 'low', ?,
           3, 'pending', 1, '2026-10-10', '2026-10-10')`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO client_case_results (profile_id, case_id, rep, route_key, output,
          cost_usd, duration_ms, exit_code, timed_out, score, grader_cost_usd, uploaded_at, revision)
         VALUES ('dirty', 'case-1', 0, ?, 'answer', 0, 900, 0, 0, 1, 0, '2026-10-10', 1)`
      )
      .run(ROUTE);
    const dirtyRow = () =>
      sqlite
        .prepare('SELECT status, results, p50_latency_ms FROM client_profiles WHERE id = ?')
        .get('dirty');

    const captureQueries = (queries: string[]) =>
      new Proxy(db, {
        get(target, property) {
          if (property === 'prepare') {
            return (sql: string) => {
              queries.push(sql);
              return target.prepare(sql);
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as D1Database;

    const readinessQueries: string[] = [];
    await computeCustomRouterReadinessVersion(
      captureQueries(readinessQueries),
      CONFIG,
      clientOnly,
      source
    );
    expect(
      readinessQueries.some(query =>
        /client_profile|client_case_results|client_case_grading/i.test(query)
      )
    ).toBe(false);
    expect(dirtyRow()).toEqual({
      status: 'pending',
      results: 0,
      p50_latency_ms: null,
    });

    const statusQueries: string[] = [];
    const statuses = await lookupCustomRouterStatuses(
      captureQueries(statusQueries),
      CONFIG,
      clientOnly,
      source
    );
    expect(statuses.entries[0]?.variants[0]).toMatchObject({
      status: 'ready',
      availability: 'ready',
    });
    expect(statusQueries.some(query => /^\s*(update|insert|delete)\b/i.test(query))).toBe(false);
    expect(dirtyRow()).toEqual({
      status: 'pending',
      results: 0,
      p50_latency_ms: null,
    });

    const { table } = await assembleCustomRouterTable(db, CONFIG, clientOnly, source);
    expect(candidates(table)).toEqual([
      expect.objectContaining({ model: LOCAL, accuracy: 1, stale: false }),
    ]);
    expect(dirtyRow()).toEqual({
      status: 'ready',
      results: 1,
      p50_latency_ms: 900,
    });
  });

  it('reports dirty client profile statuses from the grouped case aggregate in single and batch lookups', async () => {
    const planned = clientEvalCaseCountForRouter('efficient', CLIENT_EVAL_REVISION) * 3;
    const insertDirtyProfile = (id: string, ownerId: string, total: number, succeeded: boolean) => {
      sqlite
        .prepare(
          `INSERT INTO client_profiles (id, owner_type, owner_id, router, entry_kind, provider,
            model, variant, engine_identity, repetitions, status, upload_seq, created_at, updated_at)
           VALUES (?, 'user', ?, 'efficient', 'client', 'ollama', 'qwen3:32b', 'low', ?,
             3, 'pending', 1, '2026-10-10', '2026-10-10')`
        )
        .run(id, ownerId, ENGINE);
      for (let index = 0; index < total; index += 1) {
        const ran = succeeded && index === 0;
        sqlite
          .prepare(
            `INSERT INTO client_case_results (profile_id, case_id, rep, route_key, output,
              cost_usd, duration_ms, exit_code, timed_out, score, grader_cost_usd, uploaded_at,
              revision)
             VALUES (?, ?, 0, ?, ?, 0, 900, ?, 0, 1, 0, '2026-10-10', 1)`
          )
          .run(id, `case-${index}`, ROUTE, ran ? 'answer' : '', ran ? 0 : 1);
      }
    };
    insertDirtyProfile('dirty-ready', 'user-ready', 1, true);
    insertDirtyProfile('dirty-failed', 'user-failed', planned, false);
    insertDirtyProfile('dirty-pending', 'user-pending', 1, false);
    const contexts: CustomRouterStatusRequest[] = [
      { ...clientOnly, ownerId: 'user-ready' },
      { ...clientOnly, ownerId: 'user-failed' },
      { ...clientOnly, ownerId: 'user-pending' },
    ];
    const singles = [];
    for (const context of contexts) {
      singles.push(await lookupCustomRouterStatuses(db, CONFIG, context, source));
    }
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);
    const batch = await lookupCustomRouterStatusesBatch(db, contexts, configs, source);

    expect(singles.map(status => status.entries[0]?.variants[0])).toMatchObject([
      { status: 'ready', failureReason: null, availability: 'ready' },
      {
        status: 'failed',
        failureReason: CLIENT_PROFILE_ALL_FAILED_REASON,
        availability: 'unbenchmarked',
      },
      { status: 'pending', failureReason: null, availability: 'benchmarking' },
    ]);
    expect(batch).toEqual(singles.map(status => ({ ok: true, ...status })));
    expect(
      sqlite.prepare('SELECT status, results FROM client_profiles WHERE id = ?').get('dirty-ready')
    ).toEqual({ status: 'pending', results: 0 });
  });

  it('skips the child-case aggregate query for clean client profiles', async () => {
    clientProfile({ id: 'clean', accuracy: 0.9, updatedAt: '2026-10-10' });
    const queries: string[] = [];
    const capture = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            queries.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const status = await lookupCustomRouterStatuses(capture, CONFIG, clientOnly, source);

    expect(status.entries[0]?.variants[0]).toMatchObject({
      status: 'ready',
      availability: 'ready',
    });
    expect(
      queries.some(query => /client_case_results/i.test(query) && /group\s+by/i.test(query))
    ).toBe(false);
  });

  it('uses the newest ready measurement among older engines', async () => {
    clientProfile({
      id: 'older',
      engine: 'efficient:v0:a',
      accuracy: 0.7,
      updatedAt: '2026-09-01',
    });
    clientProfile({
      id: 'newer',
      engine: 'efficient:v0:b',
      accuracy: 0.85,
      updatedAt: '2026-10-01',
    });
    clientProfile({
      id: 'current-pending',
      accuracy: 0,
      updatedAt: '2026-10-15',
      status: 'pending',
    });
    const { table } = await assembleCustomRouterTable(db, CONFIG, clientOnly, source);
    expect(candidates(table)).toEqual([expect.objectContaining({ accuracy: 0.85, stale: true })]);
  });

  it('never serves another owner or an unlisted variant', async () => {
    clientProfile({ id: 'other', ownerId: 'user-2', accuracy: 0.9, updatedAt: '2026-10-10' });
    clientProfile({ id: 'max', variant: 'max', accuracy: 0.9, updatedAt: '2026-10-10' });
    expect(await assembleCustomRouterTable(db, CONFIG, clientOnly, source)).toEqual({
      table: null,
    });
  });

  it('serves a stale platform gateway measurement beside client candidates', async () => {
    clientProfile({ id: 'current', accuracy: 0.9, updatedAt: '2026-10-10' });
    platformProfile({ engine: OLD_ENGINE, status: 'ready', runId: 'run-old', accuracy: 0.95 });
    platformProfile({ engine: ENGINE, status: 'pending', runId: null });
    const { table } = await assembleCustomRouterTable(db, CONFIG, withGateway, source);
    expect(candidates(table)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: 'vendor/gw', accuracy: 0.95, stale: true }),
        expect.objectContaining({ model: LOCAL, stale: false }),
      ])
    );
    expect(table?.version).toMatch(/^registry-/);
  });

  it('ranks a pinned alias under its logical entry key and reports the target it serves', async () => {
    const alias = '~vendor/latest';
    const pinnedSource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/gw' },
            { id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } },
          ],
        })) as typeof fetch,
    };
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-gw', accuracy: 0.95 });
    const context: CustomRouterBenchmarkContext = {
      ownerType: 'user',
      ownerId: 'user-1',
      baseRouter: 'efficient',
      entries: [
        {
          kind: 'gateway',
          model: alias,
          servingPin: { model: 'vendor/gw', pinnedAt: '2026-11-20T00:00:00.000Z' },
        },
      ],
      clientEvalEntryKeys: [],
    };
    const result = await assembleCustomRouterTable(db, CONFIG, context, pinnedSource);
    expect(candidates(result.table)).toEqual([
      expect.objectContaining({ model: alias, accuracy: 0.95 }),
    ]);
    expect(result.servingPins).toEqual({ [`gateway:${alias}`]: 'vendor/gw' });
    expect((await lookupCustomRouterStatuses(db, CONFIG, context, pinnedSource)).entries).toEqual([
      {
        key: `gateway:${alias}`,
        aliasTarget: 'vendor/gw',
        variants: [
          {
            variant: null,
            status: 'ready',
            failureReason: null,
            linked: false,
            servingModel: 'vendor/gw',
            availability: 'ready',
          },
        ],
      },
    ]);
  });

  it('serves the live alias target with a fallback warning when the pinned target is gone', async () => {
    const alias = '~vendor/latest';
    const pinnedSource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/gw' },
            { id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } },
          ],
        })) as typeof fetch,
    };
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-gw', accuracy: 0.95 });
    const context: CustomRouterBenchmarkContext = {
      ownerType: 'user',
      ownerId: 'user-1',
      baseRouter: 'efficient',
      entries: [
        {
          kind: 'gateway',
          model: alias,
          servingPin: { model: 'vendor/gone', pinnedAt: '2026-11-20T00:00:00.000Z' },
        },
      ],
      clientEvalEntryKeys: [],
    };
    const result = await assembleCustomRouterTable(db, CONFIG, context, pinnedSource);
    expect(candidates(result.table)).toEqual([
      expect.objectContaining({ model: alias, accuracy: 0.95 }),
    ]);
    expect(result.servingPins).toBeUndefined();
    expect((await lookupCustomRouterStatuses(db, CONFIG, context, pinnedSource)).entries).toEqual([
      {
        key: `gateway:${alias}`,
        aliasTarget: 'vendor/gw',
        variants: [
          {
            variant: null,
            status: 'ready',
            failureReason: null,
            linked: false,
            servingFallback: true,
            availability: 'ready',
          },
        ],
      },
    ]);
  });

  it('reports an explicit null alias target when the catalog cannot resolve an alias', async () => {
    const alias = '~vendor/unresolved';
    const missingSource = {
      ...source,
      fetchImpl: (async () => Response.json({ data: [] })) as typeof fetch,
    };
    const context: CustomRouterStatusRequest = {
      ownerType: 'user',
      ownerId: 'user-1',
      baseRouter: 'efficient',
      entries: [{ kind: 'gateway', model: alias }],
      clientEvalEntryKeys: [],
    };
    const status = await lookupCustomRouterStatuses(db, CONFIG, context, missingSource);
    expect(status.entries[0]).toMatchObject({
      key: `gateway:${alias}`,
      aliasTarget: null,
    });
  });

  it('keeps the deployed concrete candidate for an un-pinned legacy alias, and not the alias id', async () => {
    const alias = '~vendor/latest';
    const aliasSource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/gw' },
            { id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } },
          ],
        })) as typeof fetch,
    };
    // The measurement predates the paid flow: its run has no admission marker.
    runRow('run-legacy', false);
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-legacy', accuracy: 0.95 });
    const context: CustomRouterBenchmarkContext = {
      ownerType: 'user',
      ownerId: 'user-1',
      baseRouter: 'efficient',
      entries: [{ kind: 'gateway', model: alias }],
      clientEvalEntryKeys: [],
    };

    const result = await assembleCustomRouterTable(db, CONFIG, context, aliasSource);
    // Same ranked id and measurement the deployed table published for this pool.
    expect(candidates(result.table)).toEqual([
      expect.objectContaining({ model: 'vendor/gw', accuracy: 0.95, stale: false }),
    ]);
    expect(
      Object.values(result.table?.routes ?? {})
        .flat()
        .map(candidate => candidate.model)
    ).not.toContain(alias);
    expect(result.servingPins).toBeUndefined();
    // Reading the pool wrote no pin and no measurement row.
    expect(
      sqlite.prepare(`SELECT COUNT(*) AS n FROM benchmark_profiles WHERE status = 'pending'`).get()
    ).toEqual({ n: 0 });
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM benchmark_runs`).get()).toEqual({ n: 1 });
  });

  it('ranks an un-pinned alias under its own id only for a paid-flow measurement', async () => {
    const alias = '~vendor/latest';
    const aliasSource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/gw' },
            { id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } },
          ],
        })) as typeof fetch,
    };
    // This run carries the paid-flow admission marker, so its result is the shared paid result.
    runRow('run-paid', true);
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-paid', accuracy: 0.95 });
    const context: CustomRouterBenchmarkContext = {
      ownerType: 'user',
      ownerId: 'user-1',
      baseRouter: 'efficient',
      entries: [{ kind: 'gateway', model: alias }],
      clientEvalEntryKeys: [],
    };
    const result = await assembleCustomRouterTable(db, CONFIG, context, aliasSource);
    expect(candidates(result.table)).toEqual([
      expect.objectContaining({ model: alias, accuracy: 0.95 }),
    ]);
    // Still no pin: the pool was never asked and never confirmed.
    expect(result.servingPins).toBeUndefined();
  });

  it('lets a no-pin alias observer rank a target another pool just completed', async () => {
    const alias = '~vendor/latest';
    const sharedSource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/gw' },
            { id: 'vendor/other', pricing: { prompt: '0.000001', completion: '0.000002' } },
            { id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } },
          ],
        })) as typeof fetch,
    };
    // Pool A measures the alias target through the paid flow; pool B only has the alias, with a
    // different default entry, and never clicks or pays.
    runRow('run-paid', true);
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-paid', accuracy: 0.95 });
    const plan = await assembleCustomRouterTable(
      db,
      CONFIG,
      {
        ownerType: 'user',
        ownerId: 'user-b',
        baseRouter: 'efficient',
        entries: [
          { kind: 'gateway', model: alias },
          { kind: 'gateway', model: 'vendor/other' },
        ],
        clientEvalEntryKeys: [],
      },
      sharedSource
    );
    // The shared paid result ranks under the alias, which is B's non-default entry. The default
    // (`vendor/other`) has no measurement, so a route that ignored the alias would fall through
    // to an entry this table cannot rank at all.
    expect(candidates(plan.table)).toEqual([
      expect.objectContaining({ model: alias, accuracy: 0.95 }),
    ]);
    expect(
      Object.values(plan.table?.routes ?? {})
        .flat()
        .map(candidate => candidate.model)
    ).not.toContain('vendor/other');
    expect(plan.servingPins).toBeUndefined();
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM benchmark_runs`).get()).toEqual({ n: 1 });
    expect(
      sqlite.prepare(`SELECT COUNT(*) AS n FROM benchmark_profiles WHERE status = 'pending'`).get()
    ).toEqual({ n: 0 });
  });

  it('keeps the duplicate source ready rows in the table version but emits one candidate', async () => {
    const alias = '~vendor/latest';
    const aliasSource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/gw' },
            { id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } },
          ],
        })) as typeof fetch,
    };
    runRow('run-legacy', false);
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-legacy', accuracy: 0.95 });
    const base = {
      ownerType: 'user' as const,
      ownerId: 'user-1',
      baseRouter: 'efficient' as const,
      clientEvalEntryKeys: [] as string[],
    };
    const both = await assembleCustomRouterTable(
      db,
      CONFIG,
      {
        ...base,
        entries: [
          { kind: 'gateway', model: alias },
          { kind: 'gateway', model: 'vendor/gw' },
        ],
      },
      aliasSource
    );
    const aliasOnly = await assembleCustomRouterTable(
      db,
      CONFIG,
      { ...base, entries: [{ kind: 'gateway', model: alias }] },
      aliasSource
    );
    // One emitted row, exactly as deployed published it.
    expect(candidates(both.table)).toEqual([expect.objectContaining({ model: 'vendor/gw' })]);
    // The deployed fingerprint counted the alias and its own concrete entry as two ready
    // contributors, so the pool's version differs from the alias-only pool.
    expect(both.table?.version).not.toBe(aliasOnly.table?.version);
  });

  it('reports a permanently failed resolved pair for add-time validation without writing', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, failure_reason, failure_class,
          failure_attempts, model_failure_attempts, first_failed_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/gw', '', ?, 3, 'unavailable', NULL, '2026-10-01',
           '2026-10-01', '2026-10-01', 'does not support tools', 'unsupported', 1, 1,
           '2026-10-01', 0, 1)`
      )
      .run(ENGINE);
    const result = await lookupCustomRouterBlockers(
      db,
      CONFIG,
      { router: 'efficient', models: ['vendor/gw'] },
      source
    );
    expect(result.blocked).toEqual([
      {
        model: 'vendor/gw',
        pair: { model: 'vendor/gw', variant: null },
        failure: expect.objectContaining({ kind: 'permanent', failureClass: 'unsupported' }),
      },
    ]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_profiles').get()).toEqual({ n: 1 });
  });

  it('reports a user-only permanent pair measured at another repetition count', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, failure_reason, failure_class,
          failure_attempts, model_failure_attempts, first_failed_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/gw', '', ?, 1, 'unavailable', NULL, '2026-10-01',
           '2026-10-01', '2026-10-01', 'context too small', 'context_too_small', 1, 0,
           '2026-10-01', 0, 1)`
      )
      .run(ENGINE);
    // `deciderRepetitions` is fixed per router (efficient 3), so the row above sits at a count no
    // live profile uses; the lookup must still find it, and it must not need a queue flag.
    expect(
      await lookupCustomRouterBlockers(
        db,
        CONFIG,
        { router: 'efficient', models: ['vendor/gw'] },
        source
      )
    ).toEqual({
      router: 'efficient',
      blocked: [
        {
          model: 'vendor/gw',
          pair: { model: 'vendor/gw', variant: null },
          failure: expect.objectContaining({
            kind: 'permanent',
            failureClass: 'context_too_small',
          }),
        },
      ],
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_profiles').get()).toEqual({ n: 1 });
  });

  it('serves one shared concrete result to two pools, pinned or not', async () => {
    const alias = '~vendor/latest';
    const sharedSource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/gw' },
            { id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } },
          ],
        })) as typeof fetch,
    };
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-shared', accuracy: 0.91 });
    const base = {
      ownerType: 'user' as const,
      baseRouter: 'efficient' as const,
      clientEvalEntryKeys: [] as string[],
    };
    // Pool A benchmarked the alias and pinned its target; pool B has the same alias without a pin.
    const pinned = await assembleCustomRouterTable(
      db,
      CONFIG,
      {
        ...base,
        ownerId: 'user-a',
        entries: [
          {
            kind: 'gateway',
            model: alias,
            servingPin: { model: 'vendor/gw', pinnedAt: '2026-11-20T00:00:00.000Z' },
          },
        ],
      },
      sharedSource
    );
    const unpinned = await assembleCustomRouterTable(
      db,
      CONFIG,
      { ...base, ownerId: 'user-b', entries: [{ kind: 'gateway', model: alias }] },
      sharedSource
    );
    // Both pools rank the one ready result: the measurement is global, not per owner.
    expect(candidates(pinned.table)).toEqual([
      expect.objectContaining({ model: alias, accuracy: 0.91 }),
    ]);
    // B has no pin, and this measurement predates the paid flow: it keeps the concrete candidate
    // id the deployed table published for an un-pinned alias.
    expect(candidates(unpinned.table)).toEqual([
      expect.objectContaining({ model: 'vendor/gw', accuracy: 0.91 }),
    ]);
    // Only the pinned pool dispatches the concrete target; the other keeps its live alias.
    expect(pinned.servingPins).toEqual({ [`gateway:${alias}`]: 'vendor/gw' });
    expect(unpinned.servingPins).toBeUndefined();
  });

  it('publishes a partly ready family as soon as one pair finalizes', async () => {
    const alias = '~vendor/latest';
    const multiVariantSource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/gw' },
            {
              id: 'vendor/gw',
              opencode: {
                variants: {
                  low: { reasoning: { enabled: true, effort: 'low' } },
                  high: { reasoning: { enabled: true, effort: 'high' } },
                },
              },
              pricing: { prompt: '0.000001', completion: '0.000002' },
            },
          ],
        })) as typeof fetch,
    };
    const context: CustomRouterBenchmarkContext = {
      ownerType: 'user',
      ownerId: 'user-1',
      baseRouter: 'efficient',
      entries: [{ kind: 'gateway', model: alias }],
      clientEvalEntryKeys: [],
    };
    const empty = await computeCustomRouterReadinessVersion(
      db,
      CONFIG,
      context,
      multiVariantSource
    );
    // Nothing ready yet: both variants are queued or failed and neither ranks.
    expect(
      (await assembleCustomRouterTable(db, CONFIG, context, multiVariantSource)).table
    ).toBeNull();

    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/gw', ?, ?, 3, 'ready', ?, '2026-10-01', '2026-10-01',
           '2026-10-01', 0, 1)`
      )
      .run('low', ENGINE, 'run-low');
    sqlite
      .prepare(
        `INSERT INTO model_summaries (run_id, model, variant, route_key, accuracy, avg_cost_usd,
          avg_latency_ms, p50_latency_ms, cases, errors, p95_latency_ms, timeouts)
         VALUES ('run-low', 'vendor/gw', 'low', ?, 0.93, 0.001, 800, 800, 20, 0, 900, 0)`
      )
      .run(ROUTE);
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, failure_class, failure_attempts,
          platform_requested, user_requested)
         VALUES ('efficient', 'vendor/gw', 'high', ?, 3, 'unavailable', NULL, '2026-10-01',
           '2026-10-01', '2026-10-01', 'unsupported', 1, 0, 1)`
      )
      .run(ENGINE);

    // X is final, Y failed: the fingerprint advanced and the ready half already routes everywhere.
    expect(
      await computeCustomRouterReadinessVersion(db, CONFIG, context, multiVariantSource)
    ).not.toBe(empty);
    const ready = await assembleCustomRouterTable(db, CONFIG, context, multiVariantSource);
    // No pin and no admission marker: the deployed concrete candidate id is preserved.
    expect(candidates(ready.table)).toEqual([
      expect.objectContaining({ model: 'vendor/gw', variant: 'low', accuracy: 0.93 }),
    ]);
  });

  it('answers a changed saved policy on the first read without enqueueing work', async () => {
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-gw', accuracy: 0.8 });

    // Only the saved policy moves: the ready contributor and every profile row stay untouched.
    const strict: BenchmarkConfig = { ...CONFIG, minAccuracy: 0.95 };
    const lenient: BenchmarkConfig = { ...CONFIG, minAccuracy: 0.7 };
    const before = await assembleCustomRouterTable(db, strict, withGateway, source);
    expect(before.table?.routes[ROUTE] ?? []).toEqual([
      expect.objectContaining({ model: 'vendor/gw', meetsThreshold: false }),
    ]);

    const rowsBefore = sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_profiles').get();

    const after = await assembleCustomRouterTable(db, lenient, withGateway, source);
    expect(after.table?.routes[ROUTE] ?? []).toEqual([
      expect.objectContaining({ model: 'vendor/gw', meetsThreshold: true }),
    ]);

    // Neither read enqueued or re-measured anything: the policy change alone re-ranked the route.
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_profiles').get()).toEqual(
      rowsBefore
    );
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM benchmark_profiles WHERE status = 'pending'").get()
    ).toEqual({ n: 0 });
  });

  it('maps saved policy knobs into the readiness fingerprint', async () => {
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-gw', accuracy: 0.8 });

    const strict: BenchmarkConfig = { ...CONFIG, minAccuracy: 0.95 };
    const lenient: BenchmarkConfig = { ...CONFIG, minAccuracy: 0.7 };
    const strictVersion = await computeCustomRouterReadinessVersion(
      db,
      strict,
      withGateway,
      source
    );
    const lenientVersion = await computeCustomRouterReadinessVersion(
      db,
      lenient,
      withGateway,
      source
    );

    expect(strictVersion).not.toBe(lenientVersion);
    expect(await computeCustomRouterReadinessVersion(db, strict, withGateway, source)).toBe(
      strictVersion
    );
  });

  it('keeps the readiness fingerprint stable while adding a non-ready profile', async () => {
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-gw', accuracy: 0.95 });
    const before = await computeCustomRouterReadinessVersion(db, CONFIG, withGateway, source);
    expect(await computeCustomRouterReadinessVersion(db, CONFIG, withGateway, source)).toBe(before);
    // A request that is queued but not ready changes no ranked candidate, so dependent pools must
    // not rebuild their tables for it.
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/gw', 'high', ?, 3, 'pending', NULL, '2026-10-02',
           '2026-10-02', 0, 1)`
      )
      .run(ENGINE);
    expect(await computeCustomRouterReadinessVersion(db, CONFIG, withGateway, source)).toBe(before);
    // A newly ready measurement is a new contributor, so every pool ranking that concrete target
    // sees a new fingerprint and rebuilds without a click.
    sqlite.exec(`UPDATE benchmark_profiles SET status = 'ready', run_id = 'run-gw-new'`);
    expect(await computeCustomRouterReadinessVersion(db, CONFIG, withGateway, source)).not.toBe(
      before
    );
  });

  it('reports measurement availability independently of any billing state', async () => {
    const ready = await lookupCustomRouterStatuses(db, CONFIG, withGateway, source);
    expect(ready.entries[1]?.variants[0]?.availability).toBe('unbenchmarked');
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-gw', accuracy: 0.95 });
    const measured = await lookupCustomRouterStatuses(db, CONFIG, withGateway, source);
    expect(measured.entries[1]?.variants[0]?.availability).toBe('ready');
    // A retryable failure is not a billing state and stays measurable on a fresh confirmation.
    sqlite.exec(`UPDATE benchmark_profiles SET status = 'failed', run_id = NULL,
      failure_class = 'provider_unavailable', failure_attempts = 1`);
    const retryable = await lookupCustomRouterStatuses(db, CONFIG, withGateway, source);
    expect(retryable.entries[1]?.variants[0]).toMatchObject({
      status: 'failed',
      availability: 'unbenchmarked',
      failure: expect.objectContaining({ kind: 'retryable' }),
    });
    sqlite.exec(`UPDATE benchmark_profiles SET status = 'unavailable',
      failure_class = 'unsupported'`);
    const permanent = await lookupCustomRouterStatuses(db, CONFIG, withGateway, source);
    expect(permanent.entries[1]?.variants[0]).toMatchObject({
      availability: 'permanent_failure',
      failure: expect.objectContaining({ kind: 'permanent' }),
    });
  });

  it('reports legacy serving provenance without adopting it as a pin', async () => {
    const alias = '~vendor/latest';
    const legacySource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/gw' },
            { id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } },
          ],
        })) as typeof fetch,
    };
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-gw', accuracy: 0.9 });
    sqlite
      .prepare(
        `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot,
          updated_at) VALUES ('efficient', 'user', 'user-1', 'rev-1', ?, '2026-10-01')`
      )
      .run(
        JSON.stringify({
          entries: [
            {
              model: alias,
              pairs: [{ model: 'vendor/gw', variant: null }],
              servingPairs: [{ model: 'vendor/gw', variant: null }],
              resolutionError: null,
            },
          ],
          previousEntries: [],
        })
      );
    const context: CustomRouterBenchmarkContext = {
      ownerType: 'user',
      ownerId: 'user-1',
      baseRouter: 'efficient',
      entries: [{ kind: 'gateway', model: alias }],
      clientEvalEntryKeys: [],
    };
    const status = await lookupCustomRouterStatuses(db, CONFIG, context, legacySource);
    // Displayed because exactly one concrete model was recorded...
    expect(status.entries[0]).toMatchObject({
      legacyServingTarget: 'vendor/gw',
      legacyServingAmbiguous: false,
    });
    // ...but never adopted: the entry stays unpinned and keeps serving its live alias.
    const entry = context.entries[0];
    expect(entry.kind === 'gateway' ? entry.servingPin : null).toBeUndefined();
    expect(
      (await assembleCustomRouterTable(db, CONFIG, context, legacySource)).servingPins
    ).toBeUndefined();
  });

  it('refuses to name a legacy target when the old snapshot recorded several', async () => {
    const alias = '~vendor/latest';
    const aliasSource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/gw' },
            { id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } },
          ],
        })) as typeof fetch,
    };
    sqlite
      .prepare(
        `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot,
          updated_at) VALUES ('efficient', 'user', 'user-1', 'rev-1', ?, '2026-10-01')`
      )
      .run(
        JSON.stringify({
          entries: [
            {
              model: alias,
              pairs: [{ model: 'vendor/gw', variant: null }],
              servingPairs: [
                { model: 'vendor/gw', variant: null },
                { model: 'vendor/old', variant: null },
              ],
              resolutionError: null,
            },
          ],
          previousEntries: [],
        })
      );
    const status = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      {
        ownerType: 'user',
        ownerId: 'user-1',
        baseRouter: 'efficient',
        entries: [{ kind: 'gateway', model: alias }],
        clientEvalEntryKeys: [],
      },
      aliasSource
    );
    expect(status.entries[0]).toMatchObject({
      legacyServingTarget: null,
      legacyServingAmbiguous: true,
    });
  });

  it('flags a moved alias under a served pin as needing a re-benchmark', async () => {
    const alias = '~vendor/latest';
    const pinnedSource = {
      ...source,
      // The alias now resolves to a newer target; the saved pin keeps serving the older one.
      fetchImpl: (async () =>
        Response.json({
          data: [
            { id: alias, alias_target: 'vendor/new' },
            { id: 'vendor/new', pricing: { prompt: '0.000001', completion: '0.000002' } },
            { id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } },
          ],
        })) as typeof fetch,
    };
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-gw', accuracy: 0.95 });
    const context: CustomRouterBenchmarkContext = {
      ownerType: 'user',
      ownerId: 'user-1',
      baseRouter: 'efficient',
      entries: [
        {
          kind: 'gateway',
          model: alias,
          servingPin: { model: 'vendor/gw', pinnedAt: '2026-11-20T00:00:00.000Z' },
        },
      ],
      clientEvalEntryKeys: [],
    };
    const status = await lookupCustomRouterStatuses(db, CONFIG, context, pinnedSource);
    expect(status.entries[0]?.variants[0]).toMatchObject({
      status: 'ready',
      servingModel: 'vendor/gw',
      availability: 'alias_rebenchmark_needed',
    });
    // The move changes no serving decision: the shared result of the old concrete target keeps
    // ranking under the alias and dispatching it, and the new target is never run or billed here.
    const { table, servingPins } = await assembleCustomRouterTable(
      db,
      CONFIG,
      context,
      pinnedSource
    );
    expect(candidates(table)).toEqual([expect.objectContaining({ model: alias, accuracy: 0.95 })]);
    expect(servingPins).toEqual({ [`gateway:${alias}`]: 'vendor/gw' });
    const executed = Object.values(table?.routes ?? {}).flatMap(route =>
      route.map(candidate => candidate.model)
    );
    expect(executed).not.toContain('vendor/new');
  });

  it('changes the table version with each upload to the served profile', async () => {
    clientProfile({ id: 'current', accuracy: 0.9, updatedAt: '2026-10-10' });
    const before = await assembleCustomRouterTable(db, CONFIG, clientOnly, source);
    sqlite.exec(`UPDATE client_profiles SET results = results + 1`);
    const after = await assembleCustomRouterTable(db, CONFIG, clientOnly, source);
    expect(after.table?.version).not.toBe(before.table?.version);
  });

  it('reports ready, stale and missing per variant without admitting a run', async () => {
    clientProfile({ id: 'old', engine: OLD_ENGINE, accuracy: 0.8, updatedAt: '2026-10-01' });
    platformProfile({ engine: OLD_ENGINE, status: 'ready', runId: 'run-old', accuracy: 0.95 });
    const statuses = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      {
        ...withGateway,
        entries: [{ ...localModel, variants: ['low', 'high'] }, withGateway.entries[1]!],
      },
      source
    );
    expect(statuses.entries).toEqual([
      {
        key: LOCAL,
        variants: [
          {
            variant: 'low',
            status: 'stale',
            failureReason: null,
            linked: false,
            availability: 'stale',
          },
          {
            variant: 'high',
            status: 'missing',
            failureReason: null,
            linked: false,
            availability: 'unbenchmarked',
          },
        ],
      },
      {
        key: 'gateway:vendor/gw',
        variants: [
          {
            variant: null,
            status: 'stale',
            failureReason: null,
            linked: false,
            availability: 'stale',
          },
        ],
      },
    ]);
    // A status read never admits a measurement: only an explicit paid confirmation does.
    expect(
      sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM benchmark_profiles WHERE engine_identity = ? AND status = 'pending'"
        )
        .get(ENGINE)
    ).toEqual({ n: 0 });
  });

  it('reuses same-name platform variants while unmatched variants retain client measurements', async () => {
    clientProfile({ id: 'local-low', accuracy: 0.75, updatedAt: '2026-10-10' });
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'platform-ready', accuracy: 0.95 });
    const context = {
      ...clientOnly,
      entries: [{ ...localModel, variants: ['low'], measuredAs: 'vendor/gw' }],
    };
    const unmatched = await assembleCustomRouterTable(db, CONFIG, context, source);
    expect(candidates(unmatched.table)).toEqual([
      expect.objectContaining({ model: LOCAL, variant: 'low', accuracy: 0.75 }),
    ]);
    const linkedContext = {
      ...context,
      entries: [{ ...localModel, variants: [], measuredAs: 'vendor/gw' }],
    };
    const linked = await assembleCustomRouterTable(db, CONFIG, linkedContext, source);
    expect(linked.table?.routes[ROUTE]).toEqual([
      expect.objectContaining({ model: LOCAL, variant: null, accuracy: 0.95, avgCostUsd: 0 }),
    ]);
    expect(
      (await lookupCustomRouterStatuses(db, CONFIG, linkedContext, source)).entries[0]?.variants
    ).toEqual([
      {
        variant: null,
        linked: true,
        status: 'ready',
        failureReason: null,
        availability: 'ready',
      },
    ]);
  });

  it('reprices linked summaries exactly from token means and older summaries by price ratio', async () => {
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'platform-ready', accuracy: 0.95 });
    const context = {
      ...clientOnly,
      entries: [
        {
          ...localModel,
          variants: [],
          measuredAs: 'vendor/gw',
          pricing: { inputPerMTokUsd: 2, outputPerMTokUsd: 4, cacheReadPerMTokUsd: 1 },
        },
      ],
    };
    const ratio = await assembleCustomRouterTable(db, CONFIG, context, source);
    expect(ratio.table?.routes[ROUTE]?.[0]?.avgCostUsd).toBeCloseTo(0.002);
    sqlite.exec(`UPDATE model_summaries SET avg_input_tokens = 100, avg_cached_input_tokens = 50,
      avg_output_tokens = 20, avg_reasoning_tokens = 10`);
    const exact = await assembleCustomRouterTable(db, CONFIG, context, source);
    expect(exact.table?.routes[ROUTE]?.[0]).toMatchObject({
      model: LOCAL,
      pricing: {
        promptUsdPerToken: 0.000002,
        completionUsdPerToken: 0.000004,
        cacheReadUsdPerToken: 0.000001,
      },
    });
    expect(exact.table?.routes[ROUTE]?.[0]?.avgCostUsd).toBeCloseTo(0.00037);
  });

  it('serves linked history as stale after the platform model leaves the catalog without admission', async () => {
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'platform-ready', accuracy: 0.95 });
    const context = {
      ...clientOnly,
      entries: [{ ...localModel, variants: [], measuredAs: 'vendor/gw' }],
    };
    const removed = { ...source, fetchImpl: async () => Response.json({ data: [] }) };
    const { table } = await assembleCustomRouterTable(db, CONFIG, context, removed);
    expect(table?.routes[ROUTE]?.[0]).toMatchObject({ model: LOCAL, stale: true, avgCostUsd: 0 });
    const status = await lookupCustomRouterStatuses(db, CONFIG, context, removed);
    expect(status.entries[0]?.variants).toEqual([
      { variant: null, linked: true, status: 'stale', failureReason: null, availability: 'stale' },
    ]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM profile_request_events').get()).toEqual({
      n: 0,
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_profiles').get()).toEqual({ n: 1 });
  });

  it('uses the direct gateway entry price and candidate name for linked measurements', async () => {
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'platform-ready', accuracy: 0.95 });
    const context: CustomRouterBenchmarkContext = {
      ...clientOnly,
      entries: [{ kind: 'gateway', model: 'owner/model', measuredAs: 'vendor/gw' }],
      clientEvalEntryKeys: ['gateway:owner/model'],
    };
    const { table } = await assembleCustomRouterTable(db, CONFIG, context, {
      ...source,
      fetchImpl: async () =>
        Response.json({
          data: [
            { id: 'vendor/gw', pricing: { prompt: 0.000001, completion: 0.000002 } },
            { id: 'owner/model', pricing: { prompt: 0.000003, completion: 0.000006 } },
          ],
        }),
    });
    expect(table?.routes[ROUTE]?.[0]).toMatchObject({ model: 'owner/model' });
    expect(table?.routes[ROUTE]?.[0]?.avgCostUsd).toBeCloseTo(0.003);
  });

  it('omits a linked summary when neither tokens nor a platform price can reprice it', async () => {
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'platform-ready', accuracy: 0.95 });
    const { table } = await assembleCustomRouterTable(
      db,
      CONFIG,
      {
        ...clientOnly,
        entries: [
          {
            ...localModel,
            variants: [],
            measuredAs: 'vendor/gw',
            pricing: { inputPerMTokUsd: 2, outputPerMTokUsd: 4 },
          },
        ],
      },
      { ...source, fetchImpl: async () => Response.json({ data: [{ id: 'vendor/gw' }] }) }
    );
    expect(table).toBeNull();
  });

  it('lists ready platform measurements across identities only for the requested base router', async () => {
    platformProfile({ engine: OLD_ENGINE, status: 'ready', runId: 'old-ready' });
    platformProfile({ engine: ENGINE, status: 'pending', runId: null });
    sqlite.exec(`INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
      status, run_id, requested_at, updated_at)
      VALUES ('frontier', 'other/model', 'high', 'older', 1, 'ready', 'frontier-ready', 'a', 'a')`);
    const env = {
      ...STS_ENV,
      BENCH_DB: db,
      INTERNAL_API_SECRET_PROD: { get: async () => 'test-secret' },
      STS: stsBinding({ INTERNAL_API_SECRET: 'test-secret' }),
    } as unknown as Env;
    const response = await app.request(
      `https://bench.test${PLATFORM_MEASUREMENTS_PATH}?router=efficient`,
      {
        headers: { authorization: `Bearer ${await stsBearer('GET', PLATFORM_MEASUREMENTS_PATH)}` },
      },
      env
    );
    expect(response.status).toBe(200);
    expect(PlatformMeasurementsResponseSchema.parse(await response.json())).toEqual({
      baseRouter: 'efficient',
      models: [{ model: 'vendor/gw', variants: [null] }],
    });
    const denied = await app.request(`https://bench.test${PLATFORM_MEASUREMENTS_PATH}`, {}, env);
    expect(denied.status).toBe(401);
  });

  it('omits a ready virtual auto model that a linked entry cannot name', async () => {
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'platform-ready' });
    sqlite.exec(`INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
      status, run_id, requested_at, updated_at)
      VALUES ('efficient', 'kilo-auto/free', '', 'older', 1, 'ready', 'virtual-ready', 'a', 'a')`);
    const env = {
      ...STS_ENV,
      BENCH_DB: db,
      INTERNAL_API_SECRET_PROD: { get: async () => 'test-secret' },
      STS: stsBinding({ INTERNAL_API_SECRET: 'test-secret' }),
    } as unknown as Env;
    const response = await app.request(
      `https://bench.test${PLATFORM_MEASUREMENTS_PATH}?router=efficient`,
      {
        headers: { authorization: `Bearer ${await stsBearer('GET', PLATFORM_MEASUREMENTS_PATH)}` },
      },
      env
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      baseRouter: 'efficient',
      models: [{ model: 'vendor/gw', variants: [null] }],
    });
  });

  it('answers batch statuses positionally with the same entries as single lookups', async () => {
    clientProfile({ id: 'current', accuracy: 0.9, updatedAt: '2026-10-10' });
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-gw' });
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);
    const results = await lookupCustomRouterStatusesBatch(
      db,
      [withGateway, clientOnly],
      configs,
      source
    );

    expect(results).toEqual([
      { ok: true, ...(await lookupCustomRouterStatuses(db, CONFIG, withGateway, source)) },
      { ok: true, ...(await lookupCustomRouterStatuses(db, CONFIG, clientOnly, source)) },
    ]);
  });

  it('reads client profiles in a batch for kind:client entries even with no client eval keys', async () => {
    clientProfile({ id: 'current', accuracy: 0.9, updatedAt: '2026-10-10' });
    const noKeys: CustomRouterBenchmarkContext = { ...clientOnly, clientEvalEntryKeys: [] };
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);
    const results = await lookupCustomRouterStatusesBatch(db, [noKeys], configs, source);
    const single = await lookupCustomRouterStatuses(db, CONFIG, noKeys, source);

    expect(results).toEqual([{ ok: true, ...single }]);
    expect(results[0]).toMatchObject({
      ok: true,
      entries: [
        {
          variants: [
            {
              status: 'ready',
              availability: 'ready',
            },
          ],
        },
      ],
    });
  });

  it('deduplicates batch status reads across requests for the same router and owner', async () => {
    platformProfile({ engine: ENGINE, status: 'ready', runId: 'run-gw' });
    const queries: string[] = [];
    const capture = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            queries.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);

    const results = await lookupCustomRouterStatusesBatch(
      capture,
      [withGateway, withGateway],
      configs,
      source
    );

    expect(results.every(result => result.ok)).toBe(true);
    expect(queries.filter(query => /benchmark_profiles/i.test(query))).toHaveLength(1);
    expect(queries.filter(query => /benchmark_cutover/i.test(query))).toHaveLength(1);
    expect(queries.filter(query => /benchmark_subscriptions/i.test(query))).toHaveLength(1);
    expect(queries.filter(query => /paid_benchmark_requests/i.test(query))).toHaveLength(1);
  });

  it('isolates a catalog read failure to catalog-dependent batch items', async () => {
    clientProfile({ id: 'current', accuracy: 0.9, updatedAt: '2026-10-10' });
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);
    const results = await lookupCustomRouterStatusesBatch(db, [withGateway, clientOnly], configs, {
      ...source,
      fetchImpl: async () => {
        throw new Error('catalog read failed');
      },
    });

    expect(results[0]).toEqual({ ok: false, error: 'catalog read failed' });
    expect(results[1]).toMatchObject({
      ok: true,
      entries: [{ variants: [{ status: 'ready' }] }],
    });
  });

  it('isolates a failed owner read to that owner in a batch', async () => {
    clientProfile({ id: 'current', ownerId: 'user-1', accuracy: 0.9, updatedAt: '2026-10-10' });
    const otherOwner: CustomRouterBenchmarkContext = { ...clientOnly, ownerId: 'user-2' };
    const failing = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!/client_profiles/i.test(sql)) return statement;
            return new Proxy(statement, {
              get(statementTarget, statementProperty) {
                if (statementProperty === 'bind') {
                  return (...values: unknown[]) => {
                    if (values.includes('user-2')) throw new Error('owner read failed');
                    return statementTarget.bind(...values);
                  };
                }
                const value = Reflect.get(statementTarget, statementProperty);
                return typeof value === 'function' ? value.bind(statementTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);

    const results = await lookupCustomRouterStatusesBatch(
      failing,
      [clientOnly, otherOwner],
      configs,
      source
    );

    expect(results[0]).toMatchObject({
      ok: true,
      entries: [{ variants: [{ status: 'ready' }] }],
    });
    expect(results[1]).toEqual(
      expect.objectContaining({ ok: false, error: 'Database query failed' })
    );
  });

  it('returns an item failure when the shared platform profile read rejects', async () => {
    const failing = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            if (/benchmark_profiles/i.test(sql)) throw new Error('profile read failed');
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);

    const results = await lookupCustomRouterStatusesBatch(failing, [withGateway], configs, source);

    expect(results).toEqual([{ ok: false, error: 'profile read failed' }]);
  });

  it('fails only the unconfigured router item in a batch', async () => {
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);
    const frontierContext: CustomRouterBenchmarkContext = {
      ...clientOnly,
      baseRouter: 'frontier',
    };
    const results = await lookupCustomRouterStatusesBatch(
      db,
      [clientOnly, frontierContext],
      configs,
      source
    );

    expect(results[0]).toMatchObject({ ok: true });
    expect(results[1]).toEqual({
      ok: false,
      error: 'benchmark config not set for the frontier router',
    });
  });

  it('starts linked-pair reads alongside catalog and cutover in a batch', async () => {
    const { promise: linkedStarted, resolve: markLinkedStarted } = Promise.withResolvers<void>();
    const { promise: catalogGate, resolve: releaseCatalog } = Promise.withResolvers<void>();
    void linkedStarted.then(() => releaseCatalog());
    const gatedDb = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            if (/select\s+distinct/i.test(sql) && /benchmark_profiles/i.test(sql)) {
              markLinkedStarted();
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const linkedClient: CustomRouterBenchmarkContext = {
      ...clientOnly,
      entries: [{ ...localModel, measuredAs: 'vendor/linked' }],
    };
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);
    const results = await lookupCustomRouterStatusesBatch(gatedDb, [linkedClient], configs, {
      ...source,
      fetchImpl: (async () => {
        await catalogGate;
        return Response.json({ data: [{ id: 'vendor/linked' }] });
      }) as typeof fetch,
    });
    expect(results[0]).toMatchObject({ ok: true });
  });

  it('retries a failed speculative linked read for the catalog-independent subset', async () => {
    clientProfile({ id: 'current', ownerId: 'user-2', accuracy: 0.9, updatedAt: '2026-10-10' });
    let linkedReads = 0;
    const failingDb = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!/select\s+distinct/i.test(sql) || !/benchmark_profiles/i.test(sql)) {
              return statement;
            }
            linkedReads += 1;
            return new Proxy(statement, {
              get(statementTarget, statementProperty) {
                if (statementProperty === 'bind') {
                  return () => {
                    throw new Error('linked read failed');
                  };
                }
                if (statementProperty === 'all') {
                  return async () => {
                    throw new Error('linked read failed');
                  };
                }
                const value = Reflect.get(statementTarget, statementProperty);
                return typeof value === 'function' ? value.bind(statementTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const catalogDependent: CustomRouterBenchmarkContext = {
      ...clientOnly,
      entries: [localModel, { ...localModel, model: 'qwen3:14b', measuredAs: 'vendor/a' }],
    };
    const catalogIndependent: CustomRouterBenchmarkContext = {
      ...clientOnly,
      ownerId: 'user-2',
    };
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);
    const results = await lookupCustomRouterStatusesBatch(
      failingDb,
      [catalogDependent, catalogIndependent],
      configs,
      {
        ...source,
        fetchImpl: async () => {
          throw new Error('catalog read failed');
        },
      }
    );
    expect(results[0]).toEqual({ ok: false, error: 'catalog read failed' });
    expect(results[1]).toMatchObject({
      ok: true,
      entries: [{ variants: [{ status: 'ready' }] }],
    });
    expect(linkedReads).toBe(1);
  });

  it('reads paid admission inline with table and fingerprint profiles', async () => {
    const aliases = ['missing', 'null', 'empty', 'pinned', 'stale'] as const;
    const aliasSource = {
      ...source,
      fetchImpl: (async () =>
        Response.json({
          data: [
            ...aliases.map(name => ({
              id: `~vendor/${name}`,
              alias_target: `vendor/${name}`,
            })),
            ...aliases.map(name => ({
              id: `vendor/${name}`,
              pricing: { prompt: '0.000001', completion: '0.000002' },
            })),
          ],
        })) as typeof fetch,
    };
    const insertReady = (model: string, engine: string, runId: string) => {
      sqlite
        .prepare(
          `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
            status, run_id, requested_at, updated_at, completed_at, platform_requested,
            user_requested)
           VALUES ('efficient', ?, '', ?, 3, 'ready', ?, '2026-10-01', '2026-10-01',
             '2026-10-01', 0, 1)`
        )
        .run(model, engine, runId);
      sqlite
        .prepare(
          `INSERT INTO model_summaries (run_id, model, variant, route_key, accuracy, avg_cost_usd,
            avg_latency_ms, p50_latency_ms, cases, errors, p95_latency_ms, timeouts)
           VALUES (?, ?, '', ?, 0.9, 0.001, 800, 800, 20, 0, 900, 0)`
        )
        .run(runId, model, ROUTE);
    };
    insertReady('vendor/missing', ENGINE, 'run-missing');
    runRow('run-null', false, 'vendor/null');
    insertReady('vendor/null', ENGINE, 'run-null');
    runRow('run-empty', true, 'vendor/empty');
    sqlite.prepare(`UPDATE benchmark_runs SET admission_marker = '' WHERE id = 'run-empty'`).run();
    insertReady('vendor/empty', ENGINE, 'run-empty');
    insertReady('vendor/pinned', ENGINE, 'run-pinned');
    runRow('run-stale', true, 'vendor/stale');
    insertReady('vendor/stale', OLD_ENGINE, 'run-stale');
    const context: CustomRouterBenchmarkContext = {
      ownerType: 'user',
      ownerId: 'user-1',
      baseRouter: 'efficient',
      entries: [
        { kind: 'gateway', model: '~vendor/missing' },
        { kind: 'gateway', model: '~vendor/null' },
        { kind: 'gateway', model: '~vendor/empty' },
        {
          kind: 'gateway',
          model: '~vendor/pinned',
          servingPin: { model: 'vendor/pinned', pinnedAt: '2026-11-20T00:00:00.000Z' },
        },
        { kind: 'gateway', model: '~vendor/stale' },
      ],
      clientEvalEntryKeys: [],
    };
    const captureQueries = (queries: string[]) =>
      new Proxy(db, {
        get(target, property) {
          if (property === 'prepare') {
            return (sql: string) => {
              queries.push(sql);
              return target.prepare(sql);
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as D1Database;
    const standaloneAdmissionQuery = (query: string) =>
      /^\s*select\b/i.test(query) &&
      !/\bbenchmark_profiles\b/i.test(query) &&
      /\bfrom\s+["`]?benchmark_runs\b/i.test(query);

    const tableQueries: string[] = [];
    const result = await assembleCustomRouterTable(
      captureQueries(tableQueries),
      CONFIG,
      context,
      aliasSource
    );
    const byModel = new Map(
      candidates(result.table).map(candidate => [candidate.model, candidate])
    );
    expect(byModel.get('vendor/missing')).toMatchObject({ stale: false });
    expect(byModel.get('vendor/null')).toMatchObject({ stale: false });
    expect(byModel.get('~vendor/empty')).toMatchObject({ stale: false });
    expect(byModel.get('~vendor/pinned')).toMatchObject({ stale: false });
    expect(byModel.get('~vendor/stale')).toMatchObject({ stale: true });
    expect(byModel.has('~vendor/missing')).toBe(false);
    expect(tableQueries.some(standaloneAdmissionQuery)).toBe(false);
    expect(
      tableQueries.some(
        query => /benchmark_profiles/i.test(query) && /admission_marker/i.test(query)
      )
    ).toBe(true);

    const fingerprintQueries: string[] = [];
    await computeCustomRouterReadinessVersion(
      captureQueries(fingerprintQueries),
      CONFIG,
      context,
      aliasSource
    );
    expect(fingerprintQueries).toHaveLength(1);
    expect(fingerprintQueries.some(standaloneAdmissionQuery)).toBe(false);
    expect(fingerprintQueries[0]).toMatch(/["`]?admission_marker["`]?\s+is\s+not\s+null/i);
  });

  it('starts catalog and linked-pair reads concurrently during entry resolution', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, platform_requested,
          user_requested)
         VALUES ('efficient', 'vendor/linked', 'low', ?, 3, 'ready', 'run-linked',
           '2026-10-01', '2026-10-01', '2026-10-01', 0, 1)`
      )
      .run(ENGINE);
    const { promise: linkedStarted, resolve: markLinkedStarted } = Promise.withResolvers<void>();
    const { promise: catalogGate, resolve: releaseCatalog } = Promise.withResolvers<void>();
    void linkedStarted.then(() => releaseCatalog());
    const gatedDb = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            if (/select\s+distinct/i.test(sql) && /benchmark_profiles/i.test(sql)) {
              markLinkedStarted();
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const linkedModel = { ...localModel, measuredAs: 'vendor/linked' };
    const { resolved } = await resolveCustomRouterEntries(
      [{ kind: 'gateway', model: 'vendor/gw' }, linkedModel],
      [],
      {
        catalogEnv: { KILO_WEB_API_BASE_URL: 'https://app.test' },
        fetchImpl: (async () => {
          await catalogGate;
          return Response.json({ data: [{ id: 'vendor/gw' }] });
        }) as typeof fetch,
      },
      { db: gatedDb, router: 'efficient' }
    );
    expect(resolved[0]?.measuredBy).toBe('platform');
    expect(resolved[1]?.measuredBy).toBe('client');
    if (resolved[1]?.measuredBy === 'client') {
      expect(resolved[1].linkedVariants?.has('low')).toBe(true);
    }
  }, 2000);

  it('builds the catalog index once across entries and linked ready rows', async () => {
    const catalog = BenchmarkModelCatalogSchema.parse({
      data: [
        ...Array.from({ length: 12 }, (_, index) => ({
          id: `~vendor/alias-${index}`,
          alias_target: `vendor/gateway-${index}`,
        })),
        ...Array.from({ length: 12 }, (_, index) => ({ id: `vendor/gateway-${index}` })),
        ...Array.from({ length: 40 }, (_, index) => ({ id: `vendor/filler-${index}` })),
      ],
    });
    for (let index = 0; index < 12; index += 1) {
      sqlite
        .prepare(
          `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
            status, run_id, requested_at, updated_at, completed_at, platform_requested,
            user_requested)
           VALUES ('efficient', ?, 'low', ?, 3, 'ready', ?, '2026-10-01', '2026-10-01',
             '2026-10-01', 0, 1)`
        )
        .run(`vendor/linked-${index}`, ENGINE, `run-linked-${index}`);
    }
    const measureCatalogPasses = async (count: number) => {
      let passes = 0;
      const data = new Proxy(catalog.data, {
        get(target, property, receiver) {
          if (property === 'map' || property === Symbol.iterator) passes += 1;
          return Reflect.get(target, property, receiver);
        },
      });
      const entries: CustomRouterEntry[] = [];
      for (let index = 0; index < count; index += 1) {
        entries.push({ kind: 'gateway', model: `~vendor/alias-${index}` });
        entries.push({
          ...localModel,
          model: `local-${index}:7b`,
          measuredAs: `vendor/linked-${index}`,
        });
      }
      const { resolved } = await resolveCustomRouterEntries(
        entries,
        [],
        source,
        { db, router: 'efficient' },
        { catalog: { ...catalog, data } }
      );
      expect(resolved).toHaveLength(count * 2);
      return passes;
    };
    const small = await measureCatalogPasses(1);
    const large = await measureCatalogPasses(12);
    expect(small).toBe(1);
    expect(large).toBe(small);
  });
});

describe('embedded paused benchmark status (real SQLite)', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;
  const ROUTER_A = '00000000-0000-4000-8000-000000000011';
  const ROUTER_B = '00000000-0000-4000-8000-000000000012';

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
  });

  function insertRequest(row: {
    id: string;
    routerId: string;
    status: 'preparing' | 'active' | 'paused' | 'completed' | 'failed';
    createdAt: string;
    ownerId?: string;
    pauseReason?: 'no_funds' | 'owner' | null;
  }) {
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_requests (id, owner_type, owner_id, router, router_id,
          pool_version, engine_identity, status, quote_id, estimate_microdollars,
          maximum_microdollars, actor_user_id, context, created_at, updated_at, pause_reason)
         VALUES (?, 'user', ?, 'efficient', ?, 'v1', ?, ?, 'quote', 0, 0, 'actor', '{}', ?, ?, ?)`
      )
      .run(
        row.id,
        row.ownerId ?? 'user-1',
        row.routerId,
        ENGINE,
        row.status,
        row.createdAt,
        row.createdAt,
        row.pauseReason ?? null
      );
  }

  function insertPausedCase(requestId: string, model: string) {
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases (request_id, engine_identity, model, variant,
          rep, case_id, status, updated_at)
         VALUES (?, ?, ?, '', 0, ?, 'paused', '2026-10-10T00:00:00.000Z')`
      )
      .run(requestId, ENGINE, model, `case-${model}`);
  }

  it('embeds the latest paused request summary only when routerId is provided', async () => {
    insertRequest({
      id: 'request-a',
      routerId: ROUTER_A,
      status: 'paused',
      createdAt: '2026-10-10T00:00:00.000Z',
      pauseReason: 'no_funds',
    });
    insertPausedCase('request-a', 'vendored/model');
    insertPausedCase('request-a', 'vendored/other');

    const withId = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      { ...clientOnly, routerId: ROUTER_A },
      source
    );
    expect(withId.pausedBenchmark).toEqual({
      reason: 'insufficient funds',
      pausedModels: ['vendored/model', 'vendored/other'],
    });
    const withoutId = await lookupCustomRouterStatuses(db, CONFIG, clientOnly, source);
    expect(withoutId).not.toHaveProperty('pausedBenchmark');
    expect(withoutId).not.toHaveProperty('activeBenchmark');
  });

  it('reports a preparing or active request before its pairs are enrolled', async () => {
    insertRequest({
      id: 'request-preparing',
      routerId: ROUTER_A,
      status: 'preparing',
      createdAt: '2026-10-10T00:00:00.000Z',
    });
    insertRequest({
      id: 'request-active',
      routerId: ROUTER_B,
      status: 'active',
      createdAt: '2026-10-10T00:00:00.000Z',
    });

    const preparing = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      { ...clientOnly, routerId: ROUTER_A },
      source
    );
    expect(preparing.activeBenchmark).toEqual({ status: 'preparing' });
    expect(preparing.pausedBenchmark).toBeNull();
    // The existing row stays missing until launch enrolls it, but the live
    // request summary still lets the card keep polling.
    expect(preparing.entries[0]?.variants[0]).toMatchObject({ status: 'missing' });

    const active = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      { ...clientOnly, routerId: ROUTER_B },
      source
    );
    expect(active.activeBenchmark).toEqual({ status: 'active' });

    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);
    const batch = await lookupCustomRouterStatusesBatch(
      db,
      [
        { ...clientOnly, routerId: ROUTER_A },
        { ...clientOnly, routerId: ROUTER_B },
      ],
      configs,
      source
    );
    expect(batch).toMatchObject([
      { ok: true, activeBenchmark: { status: 'preparing' } },
      { ok: true, activeBenchmark: { status: 'active' } },
    ]);
  });

  it('reports an owner pause without a reason and ignores superseded paused requests', async () => {
    insertRequest({
      id: 'older-pause',
      routerId: ROUTER_A,
      status: 'paused',
      createdAt: '2026-10-09T00:00:00.000Z',
      pauseReason: 'owner',
    });
    insertPausedCase('older-pause', 'vendored/model');
    insertRequest({
      id: 'newer-failed',
      routerId: ROUTER_A,
      status: 'failed',
      createdAt: '2026-10-10T00:00:00.000Z',
    });
    insertRequest({
      id: 'owner-pause',
      routerId: ROUTER_B,
      status: 'paused',
      createdAt: '2026-10-10T00:00:00.000Z',
      pauseReason: 'owner',
    });
    insertPausedCase('owner-pause', 'vendored/other');

    const superseded = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      { ...clientOnly, routerId: ROUTER_A },
      source
    );
    expect(superseded.pausedBenchmark).toBeNull();
    const ownerPaused = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      { ...clientOnly, routerId: ROUTER_B },
      source
    );
    expect(ownerPaused.pausedBenchmark).toEqual({
      reason: null,
      pausedModels: ['vendored/other'],
    });
  });

  it('batches paused summaries per owner and reads cases only when a latest request is paused', async () => {
    insertRequest({
      id: 'request-a',
      routerId: ROUTER_A,
      status: 'paused',
      createdAt: '2026-10-10T00:00:00.000Z',
      pauseReason: 'no_funds',
    });
    insertPausedCase('request-a', 'vendored/model');
    insertRequest({
      id: 'request-b',
      routerId: ROUTER_B,
      status: 'completed',
      createdAt: '2026-10-10T00:00:00.000Z',
    });
    const queries: string[] = [];
    const capture = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            queries.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);

    const results = await lookupCustomRouterStatusesBatch(
      capture,
      [
        { ...clientOnly, routerId: ROUTER_A },
        { ...clientOnly, routerId: ROUTER_B },
      ],
      configs,
      source
    );

    expect(results).toMatchObject([
      {
        ok: true,
        pausedBenchmark: { reason: 'insufficient funds', pausedModels: ['vendored/model'] },
      },
      { ok: true, pausedBenchmark: null },
    ]);
    expect(queries.filter(sql => sql.includes('FROM json_each(?) AS requested'))).toHaveLength(1);
    expect(queries.filter(sql => sql.includes("AND status = 'paused'"))).toHaveLength(1);
    expect(queries.filter(sql => /SELECT DISTINCT request_id, model/.test(sql))).toHaveLength(1);

    queries.length = 0;
    const notPaused = await lookupCustomRouterStatusesBatch(
      capture,
      [{ ...clientOnly, routerId: ROUTER_B }],
      configs,
      source
    );
    expect(notPaused).toMatchObject([{ ok: true, pausedBenchmark: null }]);
    expect(queries.filter(sql => /SELECT DISTINCT request_id, model/.test(sql))).toHaveLength(0);
  });

  it('isolates a failed paused lookup to that owner in a batch', async () => {
    insertRequest({
      id: 'request-a',
      routerId: ROUTER_A,
      status: 'paused',
      createdAt: '2026-10-10T00:00:00.000Z',
    });
    insertPausedCase('request-a', 'vendored/model');
    insertRequest({
      id: 'request-b',
      routerId: ROUTER_B,
      status: 'paused',
      createdAt: '2026-10-10T00:00:00.000Z',
      ownerId: 'user-2',
    });
    insertPausedCase('request-b', 'vendored/model');
    const failing = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.includes('FROM json_each(?) AS requested')) return statement;
            return new Proxy(statement, {
              get(statementTarget, statementProperty) {
                if (statementProperty === 'bind') {
                  return (...values: unknown[]) => {
                    if (values.includes('user-2')) throw new Error('owner read failed');
                    return statementTarget.bind(...values);
                  };
                }
                const value = Reflect.get(statementTarget, statementProperty);
                return typeof value === 'function' ? value.bind(statementTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const configs = new Map<BenchmarkConfig['router'], BenchmarkConfig>([['efficient', CONFIG]]);

    const results = await lookupCustomRouterStatusesBatch(
      failing,
      [
        { ...clientOnly, routerId: ROUTER_A },
        { ...clientOnly, ownerId: 'user-2', routerId: ROUTER_B },
      ],
      configs,
      source
    );

    expect(results[0]).toMatchObject({
      ok: true,
      pausedBenchmark: { reason: null, pausedModels: ['vendored/model'] },
    });
    expect(results[1]).toEqual(expect.objectContaining({ ok: false, error: 'owner read failed' }));
  });
});

describe('observed serving pin (real SQLite)', () => {
  const ALIAS = '~vendor/latest';
  const OLD_TARGET = 'vendor/old';
  const NEW_TARGET = 'vendor/new';
  const OBSERVED_AT = '2026-11-20T09:00:00.000Z';
  const CONFIRMED_AT = '2026-11-20T10:00:00.000Z';

  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
  });

  function catalog(liveTarget: string, extra: string[] = []): typeof source {
    return {
      ...source,
      fetchImpl: async () =>
        Response.json({
          data: [
            { id: ALIAS, alias_target: liveTarget },
            ...[liveTarget, ...extra].map(id => ({
              id,
              pricing: { prompt: '0.000001', completion: '0.000002' },
            })),
          ],
        }),
    };
  }

  function readyProfile(model: string, runId: string, admitted: boolean, accuracy = 0.95) {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions, status,
          run_id, requested_at, updated_at, completed_at, platform_requested, user_requested)
         VALUES ('efficient', ?, '', ?, 3, 'ready', ?, '2026-10-01', '2026-10-01', '2026-10-01', 0, 1)`
      )
      .run(model, ENGINE, runId);
    sqlite
      .prepare(
        `INSERT INTO model_summaries (run_id, model, variant, route_key, accuracy, avg_cost_usd,
          avg_latency_ms, p50_latency_ms, cases, errors, p95_latency_ms, timeouts)
         VALUES (?, ?, '', ?, ?, 0.001, 800, 800, 20, 0, 900, 0)`
      )
      .run(runId, model, ROUTE, accuracy);
    sqlite
      .prepare(
        `INSERT INTO benchmark_runs (id, router, kind, purpose, status, started_at, completed_at,
          min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity,
          admission_marker)
         VALUES (?, 'efficient', 'decider', 'platform', 'completed', '2026-10-01', '2026-10-01',
           0.7, 3, 0, 3, ?, ?)`
      )
      .run(runId, ENGINE, admitted ? `marker-${runId}` : null);
    sqlite
      .prepare(`INSERT INTO run_models (run_id, model, variant, enqueued) VALUES (?, ?, '', 1)`)
      .run(runId, model);
  }

  function context(pin?: { model: string; source?: 'observed' }): CustomRouterBenchmarkContext {
    const entry: GatewayCustomRouterEntry = { kind: 'gateway', model: ALIAS };
    if (pin) {
      entry.servingPin = pin.source
        ? { model: pin.model, pinnedAt: OBSERVED_AT, source: 'observed' }
        : { model: pin.model, pinnedAt: OBSERVED_AT, confirmedAt: CONFIRMED_AT };
    }
    return {
      ownerType: 'user',
      ownerId: 'user-b',
      baseRouter: 'efficient',
      entries: [entry],
      clientEvalEntryKeys: [],
    };
  }

  const rankedModels = (table: CustomRoutingTable | null) =>
    Object.values(table?.routes ?? {})
      .flat()
      .map(candidate => candidate.model);

  it('serves a promoted observation with a stale catalog that still reports its old target', async () => {
    readyProfile(OLD_TARGET, 'run-old', true);
    const result = await assembleCustomRouterTable(
      db,
      CONFIG,
      context({ model: OLD_TARGET, source: 'observed' }),
      catalog(OLD_TARGET)
    );
    expect(rankedModels(result.table)).toEqual([ALIAS]);
    expect(result.servingPins).toEqual({ [`gateway:${ALIAS}`]: OLD_TARGET });
    expect(result.table?.routes[ROUTE]).toHaveLength(1);

    const statuses = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      context({ model: OLD_TARGET, source: 'observed' }),
      catalog(OLD_TARGET)
    );
    expect(statuses.entries[0]?.variants[0]).toMatchObject({
      status: 'ready',
      servingModel: OLD_TARGET,
      availability: 'ready',
    });
    expect(statuses.entries[0]?.variants[0]).not.toHaveProperty('servingFallback');
  });

  it('reads identically to a confirmed pin of the same target, so promotion has no dispatch gap', async () => {
    readyProfile(OLD_TARGET, 'run-old', true);
    const observed = await assembleCustomRouterTable(
      db,
      CONFIG,
      context({ model: OLD_TARGET, source: 'observed' }),
      catalog(OLD_TARGET)
    );
    const confirmed = await assembleCustomRouterTable(
      db,
      CONFIG,
      context({ model: OLD_TARGET }),
      catalog(OLD_TARGET)
    );
    expect(observed.table?.routes).toEqual(confirmed.table?.routes);
    expect(observed.table?.version).toBe(confirmed.table?.version);
    expect(observed.servingPins).toEqual(confirmed.servingPins);
    expect(
      await computeCustomRouterReadinessVersion(
        db,
        CONFIG,
        context({ model: OLD_TARGET, source: 'observed' }),
        catalog(OLD_TARGET)
      )
    ).toBe(await computeCustomRouterReadinessVersion(db, CONFIG, context(), catalog(OLD_TARGET)));
  });

  it('keeps the observed target ranked and warns once the catalog reports the move', async () => {
    readyProfile(OLD_TARGET, 'run-old', true, 0.95);
    readyProfile(NEW_TARGET, 'run-new', true, 0.9);
    const moved = catalog(NEW_TARGET, [OLD_TARGET]);
    const result = await assembleCustomRouterTable(
      db,
      CONFIG,
      context({ model: OLD_TARGET, source: 'observed' }),
      moved
    );
    expect(
      Object.values(result.table?.routes ?? {}).map(route =>
        route.map(candidate => ({ model: candidate.model, accuracy: candidate.accuracy }))
      )
    ).toEqual([[{ model: ALIAS, accuracy: 0.95 }]]);
    expect(result.servingPins).toEqual({ [`gateway:${ALIAS}`]: OLD_TARGET });
    expect(rankedModels(result.table)).not.toContain(NEW_TARGET);

    const statuses = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      context({ model: OLD_TARGET, source: 'observed' }),
      moved
    );
    expect(statuses.entries[0]?.variants[0]).toMatchObject({
      status: 'ready',
      servingModel: OLD_TARGET,
      availability: 'alias_rebenchmark_needed',
    });
    expect(statuses.entries[0]?.variants[0]).not.toHaveProperty('servingFallback');
  });

  it('keeps a listed but unmeasured saved pin as the dispatch target', async () => {
    const moved = catalog(NEW_TARGET, [OLD_TARGET]);
    const pinnedContext = context({ model: OLD_TARGET });

    const result = await assembleCustomRouterTable(db, CONFIG, pinnedContext, moved);
    expect(result.table).toBeNull();
    expect(result.servingPins).toEqual({ [`gateway:${ALIAS}`]: OLD_TARGET });
    expect(result.servingFallback).toBeUndefined();
    const statuses = await lookupCustomRouterStatuses(db, CONFIG, pinnedContext, moved);
    const variant = statuses.entries[0]?.variants[0];
    expect(variant).toMatchObject({ status: 'missing', availability: 'unbenchmarked' });
    expect(variant).not.toHaveProperty('servingFallback');
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_profiles').get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_runs').get()).toEqual({ n: 0 });
  });

  it('falls back to the live target with a warning when the observed target is gone', async () => {
    readyProfile(OLD_TARGET, 'run-old', true, 0.95);
    const gone = catalog(NEW_TARGET);
    const result = await assembleCustomRouterTable(
      db,
      CONFIG,
      context({ model: OLD_TARGET, source: 'observed' }),
      gone
    );
    expect(result.table).toBeNull();
    expect(result.servingPins).toBeUndefined();
    expect(result.servingFallback).toEqual([`gateway:${ALIAS}`]);

    const statuses = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      context({ model: OLD_TARGET, source: 'observed' }),
      gone
    );
    expect(statuses.entries[0]?.variants[0]).toMatchObject({
      servingFallback: true,
      status: 'missing',
      availability: 'alias_rebenchmark_needed',
    });

    readyProfile(NEW_TARGET, 'run-new', true, 0.9);
    const recovered = await assembleCustomRouterTable(
      db,
      CONFIG,
      context({ model: OLD_TARGET, source: 'observed' }),
      gone
    );
    expect(
      Object.values(recovered.table?.routes ?? {})
        .flat()
        .map(candidate => candidate.model)
    ).toEqual([ALIAS]);
    expect(recovered.servingPins).toBeUndefined();
    expect(recovered.servingFallback).toEqual([`gateway:${ALIAS}`]);
    const recoveredStatuses = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      context({ model: OLD_TARGET, source: 'observed' }),
      gone
    );
    expect(recoveredStatuses.entries[0]?.variants[0]).toMatchObject({
      servingFallback: true,
      status: 'ready',
      availability: 'ready',
    });
  });

  it('preserves the legacy concrete candidate and duplicate dedupe for un-pinned rows', async () => {
    readyProfile(OLD_TARGET, 'run-legacy', false, 0.95);
    const aliasOnly = await assembleCustomRouterTable(db, CONFIG, context(), catalog(OLD_TARGET));
    expect(rankedModels(aliasOnly.table)).toEqual([OLD_TARGET]);
    expect(aliasOnly.servingPins).toBeUndefined();

    const duplicate = await assembleCustomRouterTable(
      db,
      CONFIG,
      {
        ...context(),
        entries: [
          { kind: 'gateway', model: ALIAS },
          { kind: 'gateway', model: OLD_TARGET },
        ],
      },
      catalog(OLD_TARGET)
    );
    expect(rankedModels(duplicate.table)).toEqual([OLD_TARGET]);
    expect(duplicate.servingPins).toBeUndefined();
    expect(duplicate.table?.version).not.toBe(aliasOnly.table?.version);
  });

  it('ranks a paid observation of the same live target with the un-pinned alias version', async () => {
    readyProfile(OLD_TARGET, 'run-paid', true, 0.95);
    const unpinned = await assembleCustomRouterTable(db, CONFIG, context(), catalog(OLD_TARGET));
    expect(rankedModels(unpinned.table)).toEqual([ALIAS]);
    const promoted = await assembleCustomRouterTable(
      db,
      CONFIG,
      context({ model: OLD_TARGET, source: 'observed' }),
      catalog(OLD_TARGET)
    );
    expect(rankedModels(promoted.table)).toEqual([ALIAS]);
    expect(promoted.table?.version).toBe(unpinned.table?.version);
  });
});

/**
 * Only a `pending` row with a demand flag requested at or after the cutover is queue work. A
 * bookkeeping, pre-cutover or parked row reads as not benchmarked; ready, running and failed
 * rows keep their meaning, and a missing marker fails pending closed.
 */
describe('inert pending rows are not queue work (real migrated SQLite)', () => {
  const CUTOVER = '2026-11-21T00:00:00.000Z';
  const AFTER = '2026-11-21T06:00:00.000Z';
  const BEFORE = '2026-11-19T00:00:00.000Z';
  const PARKED = '1970-01-01T00:00:00.000Z';

  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    sqlite.close();
  });

  const markCutover = () =>
    sqlite.prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)').run(CUTOVER);

  /** A live paid request with one queued case for the pair, as the paid launch leaves it. */
  function paidRequest(row: {
    model?: string;
    requestStatus?: 'preparing' | 'active' | 'paused' | 'completed' | 'failed';
    caseStatus?: 'queued' | 'running' | 'reused' | 'done' | 'failed' | 'paused';
    ownerId?: string;
    router?: 'efficient' | 'frontier';
  }) {
    const requestId = `req-${Math.random().toString(36).slice(2)}`;
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_requests (id, owner_type, owner_id, router, router_id,
          pool_version, engine_identity, status, quote_id, estimate_microdollars,
          maximum_microdollars, actor_user_id, context, created_at, updated_at, activated_at)
         VALUES (?, 'user', ?, ?, 'router-id', 'v1', ?, ?, 'quote', 0, 0, 'actor', '{}',
           '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z', '2026-11-19T00:00:00.000Z')`
      )
      .run(
        requestId,
        row.ownerId ?? 'user-inert',
        row.router ?? 'efficient',
        ENGINE,
        row.requestStatus ?? 'active'
      );
    sqlite
      .prepare(
        `INSERT INTO paid_benchmark_request_cases (request_id, engine_identity, model, variant,
          rep, case_id, status, updated_at)
         VALUES (?, ?, ?, '', 0, 'case-1', ?, '2026-11-19T00:00:00.000Z')`
      )
      .run(requestId, ENGINE, row.model ?? 'vendor/gw', row.caseStatus ?? 'queued');
  }

  function profile(row: {
    status: string;
    requestedAt: string;
    platformRequested?: boolean;
    userRequested?: boolean;
    runId?: string | null;
    engine?: string;
    variant?: string;
    model?: string;
  }) {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, platform_requested,
          user_requested)
         VALUES ('efficient', ?, ?, ?, 3, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.model ?? 'vendor/gw',
        row.variant ?? '',
        row.engine ?? ENGINE,
        row.status,
        row.runId ?? null,
        row.requestedAt,
        row.requestedAt,
        row.status === 'ready' ? row.requestedAt : null,
        row.platformRequested ? 1 : 0,
        row.userRequested ? 1 : 0
      );
  }

  const statusContext: CustomRouterBenchmarkContext = {
    ownerType: 'user',
    ownerId: 'user-inert',
    baseRouter: 'efficient',
    entries: [{ kind: 'gateway', model: 'vendor/gw' }],
    clientEvalEntryKeys: [],
  };

  async function statusVariant() {
    const status = await lookupCustomRouterStatuses(db, CONFIG, statusContext, source);
    return status.entries[0]?.variants[0];
  }

  it('does not present a bookkeeping pending row as benchmarking', async () => {
    markCutover();
    profile({
      status: 'pending',
      requestedAt: AFTER,
      platformRequested: false,
      userRequested: false,
    });
    expect(await statusVariant()).toMatchObject({
      status: 'missing',
      availability: 'unbenchmarked',
    });
  });

  it('does not present a pre-cutover user-only pending row as benchmarking', async () => {
    markCutover();
    profile({ status: 'pending', requestedAt: BEFORE, userRequested: true });
    expect(await statusVariant()).toMatchObject({
      status: 'missing',
      availability: 'unbenchmarked',
    });
  });

  it('does not present a parked epoch pending row as benchmarking', async () => {
    markCutover();
    profile({ status: 'pending', requestedAt: PARKED, platformRequested: true });
    expect(await statusVariant()).toMatchObject({
      status: 'missing',
      availability: 'unbenchmarked',
    });
  });

  it('presents a current post-cutover platform demand row as benchmarking', async () => {
    markCutover();
    profile({ status: 'pending', requestedAt: AFTER, platformRequested: true });
    expect(await statusVariant()).toMatchObject({
      status: 'pending',
      availability: 'benchmarking',
    });
  });

  it('presents a current post-cutover user-only demand row as benchmarking', async () => {
    // The union of both queues: a paid user request is real work even though the platform flag
    // is clear, so it must not be filtered like bookkeeping.
    markCutover();
    profile({ status: 'pending', requestedAt: AFTER, userRequested: true });
    expect(await statusVariant()).toMatchObject({
      status: 'pending',
      availability: 'benchmarking',
    });
  });

  it('keeps a running row visible whatever its request time says', async () => {
    profile({
      status: 'running',
      requestedAt: BEFORE,
      userRequested: false,
      platformRequested: false,
      runId: 'run-live',
    });
    expect(await statusVariant()).toMatchObject({
      status: 'running',
      availability: 'benchmarking',
    });
  });

  it('keeps a ready measurement visible whatever its request time says', async () => {
    profile({
      status: 'ready',
      requestedAt: BEFORE,
      userRequested: false,
      platformRequested: false,
      runId: 'run-ready',
    });
    expect(await statusVariant()).toMatchObject({ status: 'ready', availability: 'ready' });
  });

  it('keeps a settled failure visible whatever its request time says', async () => {
    profile({
      status: 'failed',
      requestedAt: BEFORE,
      userRequested: false,
      platformRequested: false,
    });
    sqlite.exec(
      `UPDATE benchmark_profiles SET failure_class = 'provider_unavailable', failure_attempts = 1`
    );
    expect(await statusVariant()).toMatchObject({
      status: 'failed',
      availability: 'unbenchmarked',
      failure: expect.objectContaining({ kind: 'retryable' }),
    });
  });

  it('keeps an older-engine ready measurement as stale beside an inert pending row', async () => {
    profile({
      status: 'ready',
      requestedAt: BEFORE,
      runId: 'run-old',
      engine: 'efficient:v0:old',
      platformRequested: false,
      userRequested: false,
    });
    profile({
      status: 'pending',
      requestedAt: AFTER,
      platformRequested: false,
      userRequested: false,
    });
    expect(await statusVariant()).toMatchObject({ status: 'stale', availability: 'stale' });
  });

  it('fails closed on pending rows when the cutover marker is missing', async () => {
    profile({ status: 'pending', requestedAt: AFTER, platformRequested: true });
    // No `benchmark_cutover` row: a demand row cannot prove it is post-cutover work.
    expect(await statusVariant()).toMatchObject({
      status: 'missing',
      availability: 'unbenchmarked',
    });
    // The read is read-only: it must not create the marker to satisfy itself.
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_cutover').get()).toEqual({ n: 0 });
  });

  it('counts and lists only real demand for the admin registry', async () => {
    markCutover();
    profile({
      status: 'pending',
      requestedAt: AFTER,
      platformRequested: true,
      model: 'vendor/eligible',
    });
    profile({
      status: 'pending',
      requestedAt: AFTER,
      userRequested: true,
      model: 'vendor/user-eligible',
    });
    profile({
      status: 'pending',
      requestedAt: AFTER,
      platformRequested: false,
      userRequested: false,
      model: 'vendor/bookkeeping',
    });
    profile({
      status: 'pending',
      requestedAt: BEFORE,
      userRequested: true,
      model: 'vendor/legacy',
    });
    profile({
      status: 'ready',
      requestedAt: BEFORE,
      runId: 'run-ready',
      platformRequested: true,
      model: 'vendor/served',
    });
    profile({
      status: 'failed',
      requestedAt: BEFORE,
      platformRequested: true,
      model: 'vendor/failed',
    });
    const current = { router: 'efficient' as const, engineIdentity: ENGINE, repetitions: 3 };

    expect(await countCurrentProfilesByStatus(db, current, 'platform', CUTOVER)).toEqual([
      { status: 'failed', count: 1 },
      { status: 'pending', count: 1 },
      { status: 'ready', count: 1 },
    ]);
    expect(await countCurrentProfilesByStatus(db, current, 'user', CUTOVER)).toEqual([
      { status: 'pending', count: 1 },
    ]);

    const entries = await listCurrentPlatformProfileStatuses(db, current, CUTOVER);
    expect(entries.map(row => `${row.model}:${row.status}`).sort()).toEqual([
      'vendor/eligible:pending',
      'vendor/failed:failed',
      'vendor/served:ready',
    ]);
  });

  it('serves the status API route through the same fence', async () => {
    markCutover();
    // The status route answers 400 without a saved router config, so seed the real one.
    await saveBenchmarkConfig(db, CONFIG, 'test');
    // Serve the catalog without egress; afterEach restores the global.
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async () =>
        Response.json({
          data: [{ id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } }],
        })
      )
    );
    profile({
      status: 'pending',
      requestedAt: AFTER,
      platformRequested: false,
      userRequested: false,
    });
    const env = {
      ...STS_ENV,
      BENCH_DB: db,
      INTERNAL_API_SECRET_PROD: { get: async () => 'test-secret' },
      STS: stsBinding({ INTERNAL_API_SECRET: 'test-secret' }),
      KILO_WEB_API_BASE_URL: 'https://app.test',
    } as unknown as Env;
    const response = await app.request(
      `https://bench.test${CUSTOM_ROUTER_STATUS_PATH}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await stsBearer('POST', CUSTOM_ROUTER_STATUS_PATH)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(statusContext),
      },
      env
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      entries: { variants: { status: string; availability?: string }[] }[];
    };
    expect(body.entries[0]?.variants[0]).toMatchObject({
      status: 'missing',
      availability: 'unbenchmarked',
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM benchmark_cutover').get()).toEqual({ n: 1 });
  });

  // The deferred explicit-paid path: `enrollPaidPairStatements` creates the row with both
  // demand flags off, and a capped launch's release returns it to `pending` keeping its old
  // request time. Only the durable paid request proves it is work.
  it('presents a deferred paid request with a flag-0 pre-cutover pending row as benchmarking', async () => {
    markCutover();
    profile({
      status: 'pending',
      requestedAt: BEFORE,
      platformRequested: false,
      userRequested: false,
    });
    paidRequest({ requestStatus: 'active', caseStatus: 'queued' });
    expect(await statusVariant()).toMatchObject({
      status: 'pending',
      availability: 'benchmarking',
    });
  });

  it('presents a preparing paid request whose case is already running as benchmarking', async () => {
    markCutover();
    profile({ status: 'pending', requestedAt: PARKED, userRequested: false });
    paidRequest({ requestStatus: 'preparing', caseStatus: 'running' });
    expect(await statusVariant()).toMatchObject({
      status: 'pending',
      availability: 'benchmarking',
    });
  });

  it('keeps a flag-0 pending row missing when the only paid request case is terminal', async () => {
    markCutover();
    profile({
      status: 'pending',
      requestedAt: AFTER,
      platformRequested: false,
      userRequested: false,
    });
    paidRequest({ requestStatus: 'completed', caseStatus: 'done' });
    expect(await statusVariant()).toMatchObject({
      status: 'missing',
      availability: 'unbenchmarked',
    });
  });

  it("does not adopt another owner's paid request for this pair", async () => {
    markCutover();
    profile({
      status: 'pending',
      requestedAt: AFTER,
      platformRequested: false,
      userRequested: false,
    });
    paidRequest({ requestStatus: 'active', caseStatus: 'queued', ownerId: 'someone-else' });
    expect(await statusVariant()).toMatchObject({
      status: 'missing',
      availability: 'unbenchmarked',
    });
  });

  it('serves the batch status API route through the same fence', async () => {
    markCutover();
    await saveBenchmarkConfig(db, CONFIG, 'test');
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async () =>
        Response.json({
          data: [{ id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } }],
        })
      )
    );
    profile({
      status: 'pending',
      requestedAt: AFTER,
      platformRequested: false,
      userRequested: false,
    });
    const env = {
      ...STS_ENV,
      BENCH_DB: db,
      INTERNAL_API_SECRET_PROD: { get: async () => 'test-secret' },
      STS: stsBinding({ INTERNAL_API_SECRET: 'test-secret' }),
      KILO_WEB_API_BASE_URL: 'https://app.test',
    } as unknown as Env;
    const response = await app.request(
      `https://bench.test${CUSTOM_ROUTER_STATUS_BATCH_PATH}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await stsBearer('POST', CUSTOM_ROUTER_STATUS_BATCH_PATH)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          requests: [statusContext, { ...statusContext, baseRouter: 'frontier' }],
        }),
      },
      env
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      results: (
        | { ok: true; entries: { variants: { status: string }[] }[] }
        | { ok: false; error: string }
      )[];
    };
    expect(body.results[0]).toMatchObject({
      ok: true,
      entries: [{ variants: [{ status: 'missing' }] }],
    });
    expect(body.results[1]).toMatchObject({ ok: false });
  });

  it('loads status policy without hydrating configured models', async () => {
    markCutover();
    await saveBenchmarkConfig(db, CONFIG, 'test');
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async () =>
        Response.json({
          data: [{ id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } }],
        })
      )
    );
    profile({
      status: 'pending',
      requestedAt: AFTER,
      platformRequested: false,
      userRequested: false,
    });
    const queries: string[] = [];
    const counted = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (query: string) => {
            queries.push(query);
            return target.prepare(query);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const env = {
      ...STS_ENV,
      BENCH_DB: counted,
      INTERNAL_API_SECRET_PROD: { get: async () => 'test-secret' },
      STS: stsBinding({ INTERNAL_API_SECRET: 'test-secret' }),
      KILO_WEB_API_BASE_URL: 'https://app.test',
    } as unknown as Env;
    const requestStatus = async () =>
      app.request(
        `https://bench.test${CUSTOM_ROUTER_STATUS_PATH}`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${await stsBearer('POST', CUSTOM_ROUTER_STATUS_PATH)}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(statusContext),
        },
        env
      );

    const response = await requestStatus();
    const configQueries = queries.filter(
      query =>
        query.includes('benchmark_config') ||
        query.includes('config_classifier_models') ||
        query.includes('config_decider_models')
    );
    expect(configQueries).toHaveLength(1);
    expect((configQueries[0]!.match(/EXISTS\s*\(/gi) ?? []).length).toBe(2);
    expect(configQueries[0]).not.toMatch(/from\s+"config_(?:classifier|decider)_models"/i);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      entries: [
        {
          key: 'gateway:vendor/gw',
          variants: [
            {
              variant: null,
              linked: false,
              status: 'missing',
              failureReason: null,
              availability: 'unbenchmarked',
            },
          ],
        },
      ],
    });

    sqlite.prepare('DELETE FROM config_classifier_models').run();
    const missingClassifier = await requestStatus();
    expect(missingClassifier.status).toBe(400);
    await expect(missingClassifier.json()).resolves.toEqual({
      error: 'benchmark config not set for the efficient router',
    });
    sqlite
      .prepare(
        `INSERT INTO config_classifier_models (router, model) VALUES ('efficient', 'typesafe/jev-1.13')`
      )
      .run();
    sqlite.prepare('DELETE FROM config_decider_models').run();
    const missingDecider = await requestStatus();
    expect(missingDecider.status).toBe(400);
    await expect(missingDecider.json()).resolves.toEqual({
      error: 'benchmark config not set for the efficient router',
    });
  });

  it('overlaps single status profile and owner reads', async () => {
    markCutover();
    profile({
      status: 'pending',
      requestedAt: BEFORE,
      platformRequested: false,
      userRequested: false,
    });
    paidRequest({ requestStatus: 'active', caseStatus: 'queued' });

    const observed: string[] = [];
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const { promise: platformStarted, resolve: markPlatformStarted } =
      Promise.withResolvers<void>();
    const wrapStatement = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
      new Proxy(statement, {
        get(target, property) {
          const value = Reflect.get(target, property) as unknown;
          if (property === 'bind') {
            return (...values: unknown[]) =>
              wrapStatement(
                (value as (...args: unknown[]) => D1PreparedStatement).apply(target, values),
                sql
              );
          }
          if (
            sql.includes('benchmark_profiles') &&
            sql.includes('json_each') &&
            (property === 'all' || property === 'first' || property === 'run' || property === 'raw')
          ) {
            return async (...args: unknown[]) => {
              markPlatformStarted();
              await gate;
              return (value as (...inner: unknown[]) => Promise<unknown>).apply(target, args);
            };
          }
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        },
      }) as D1PreparedStatement;
    const gated = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (query: string) => {
            observed.push(query);
            return wrapStatement(target.prepare(query), query);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;

    const pendingStatus = lookupCustomRouterStatuses(gated, CONFIG, statusContext, source);
    let seenBeforeRelease: string[] = [];
    try {
      await platformStarted;
      seenBeforeRelease = [...observed];
    } finally {
      release();
    }
    const paidStatus = await pendingStatus;
    expect(seenBeforeRelease.some(query => query.includes('benchmark_cutover'))).toBe(true);
    expect(seenBeforeRelease.some(query => query.includes('benchmark_subscriptions'))).toBe(true);
    expect(seenBeforeRelease.some(query => query.includes('paid_benchmark_requests'))).toBe(true);
    expect(paidStatus.entries[0]?.variants[0]).toMatchObject({
      status: 'pending',
      availability: 'benchmarking',
    });
    const inertStatus = await lookupCustomRouterStatuses(
      db,
      CONFIG,
      { ...statusContext, ownerId: 'someone-else' },
      source
    );
    expect(inertStatus.entries[0]?.variants[0]).toMatchObject({
      status: 'missing',
      availability: 'unbenchmarked',
    });
  });

  it('starts cutover and router summary reads while catalog resolution is pending', async () => {
    const { promise: catalogGate, resolve: releaseCatalog } = Promise.withResolvers<void>();
    let cutoverStarted = false;
    let summaryStarted = false;
    const maybeRelease = () => {
      if (cutoverStarted && summaryStarted) releaseCatalog();
    };
    const gatedDb = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            if (/benchmark_cutover/i.test(sql)) {
              cutoverStarted = true;
              maybeRelease();
            }
            if (/latest\.router_id/i.test(sql)) {
              summaryStarted = true;
              maybeRelease();
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const status = await lookupCustomRouterStatuses(
      gatedDb,
      CONFIG,
      { ...statusContext, routerId: 'router-1' },
      {
        ...source,
        fetchImpl: (async () => {
          await catalogGate;
          return Response.json({ data: [{ id: 'vendor/gw' }] });
        }) as typeof fetch,
      }
    );
    expect(cutoverStarted).toBe(true);
    expect(summaryStarted).toBe(true);
    expect(status).toMatchObject({ pausedBenchmark: null, activeBenchmark: null });
  }, 2000);
});

describe('remote model catalog cache', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
  });

  afterEach(() => {
    invalidateCustomRouterCatalogCache();
    vi.restoreAllMocks();
  });

  const gatewayOnly: CustomRouterBenchmarkContext = {
    ownerType: 'user',
    ownerId: 'user-1',
    baseRouter: 'efficient',
    entries: [{ kind: 'gateway', model: 'vendor/gw' }],
    clientEvalEntryKeys: [],
  };

  const catalogBody = {
    data: [{ id: 'vendor/gw', pricing: { prompt: '0.000001', completion: '0.000002' } }],
  };

  function countingFetch() {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return Response.json(catalogBody);
    }) as typeof fetch;
    return { fetchImpl, calls: () => calls };
  }

  it('reuses one catalog fetch across sequential custom-router resolution paths', async () => {
    const { fetchImpl, calls } = countingFetch();
    const catalogSource = {
      catalogEnv: { KILO_WEB_API_BASE_URL: 'https://app.test' },
      fetchImpl,
    };
    await assembleCustomRouterTable(db, CONFIG, gatewayOnly, catalogSource);
    await assembleCustomRouterTable(db, CONFIG, gatewayOnly, catalogSource);
    await lookupCustomRouterStatuses(db, CONFIG, gatewayOnly, catalogSource);
    await lookupCustomRouterBlockers(
      db,
      CONFIG,
      { router: 'efficient', models: ['vendor/gw'] },
      catalogSource
    );
    expect(calls()).toBe(1);
  });

  it('isolates cache buckets by normalized base URL and fetch implementation', async () => {
    const first = countingFetch();
    const second = countingFetch();
    const normalized = await assembleCustomRouterTable(db, CONFIG, gatewayOnly, {
      catalogEnv: { KILO_WEB_API_BASE_URL: 'https://app.test/' },
      fetchImpl: first.fetchImpl,
    });
    const canonical = await assembleCustomRouterTable(db, CONFIG, gatewayOnly, {
      catalogEnv: { KILO_WEB_API_BASE_URL: 'https://app.test' },
      fetchImpl: first.fetchImpl,
    });
    expect(canonical.table).toEqual(normalized.table);
    expect(first.calls()).toBe(1);

    await assembleCustomRouterTable(db, CONFIG, gatewayOnly, {
      catalogEnv: { KILO_WEB_API_BASE_URL: 'https://other.test' },
      fetchImpl: first.fetchImpl,
    });
    await assembleCustomRouterTable(db, CONFIG, gatewayOnly, {
      catalogEnv: { KILO_WEB_API_BASE_URL: 'https://app.test' },
      fetchImpl: second.fetchImpl,
    });
    expect(first.calls()).toBe(2);
    expect(second.calls()).toBe(1);
  });

  it('computes client-only readiness without fetching the catalog or reading D1', async () => {
    const queries: string[] = [];
    const capture = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            queries.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    let catalogFetches = 0;
    const context: CustomRouterBenchmarkContext = {
      ...clientOnly,
      entries: [
        { ...localModel, variants: [], measuredAs: 'vendor/gw' },
        { kind: 'gateway', model: 'vendor/gw' },
      ],
      clientEvalEntryKeys: [LOCAL, 'gateway:vendor/gw'],
    };
    const version = await computeCustomRouterReadinessVersion(capture, CONFIG, context, {
      catalogEnv: { KILO_WEB_API_BASE_URL: 'https://app.test' },
      fetchImpl: (async () => {
        catalogFetches += 1;
        return Response.json({ data: [] });
      }) as typeof fetch,
    });
    expect(catalogFetches).toBe(0);
    expect(queries).toEqual([]);
    expect(version).toBeTruthy();
  });

  it('reads only ready readiness columns without touching client profile tables', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/gw', '', ?, 3, 'ready', 'run-gw', '2026-10-01',
           '2026-10-01', '2026-10-01', 0, 1)`
      )
      .run(ENGINE);
    const queries: string[] = [];
    const binds: unknown[] = [];
    const capture = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            queries.push(sql);
            const stmt = target.prepare(sql);
            return new Proxy(stmt, {
              get(statement, key) {
                if (key === 'bind') {
                  return (...args: unknown[]) => {
                    binds.push(...args);
                    return statement.bind(...args);
                  };
                }
                const value = Reflect.get(statement, key);
                return typeof value === 'function' ? value.bind(statement) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    await computeCustomRouterReadinessVersion(capture, CONFIG, withGateway, source);
    expect(queries).toHaveLength(1);
    expect(queries.filter(query => /client_profiles/i.test(query))).toEqual([]);
    const query = queries[0] ?? '';
    expect(query).toMatch(/benchmark_profiles/i);
    expect(binds).toContain('ready');
    expect(query).not.toMatch(/failure_reason|\*/i);
    expect(query).toMatch(/["`]?admission_marker["`]?\s+is\s+not\s+null/i);
    expect(queries.filter(q => /^\s*select\s+id\s+from\s+["`]?benchmark_runs/i.test(q))).toEqual(
      []
    );
    const projection = (query.match(/\bselect\s+([\s\S]*?)\s+from\b/i)?.[1] ?? '').replace(
      /^\s*distinct\s+/i,
      ''
    );
    const terms = projection.split(',').map(term => term.trim());
    expect(terms.some(term => /^exists\s*\(/i.test(term))).toBe(true);
    const projectedColumns = terms
      .filter(term => !/^exists\s*\(/i.test(term))
      .map(term =>
        term
          .replace(/\s+as\s+.*$/i, '')
          .replace(/[`"[\]]/g, '')
          .trim()
          .replace(/^.*\./, '')
          .toLowerCase()
      )
      .sort();
    expect(projectedColumns).toEqual([
      'completed_at',
      'engine_identity',
      'model',
      'repetitions',
      'router',
      'run_id',
      'status',
      'updated_at',
      'variant',
    ]);
  });

  it('batches measuredAs profile lookups into one query across entries', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/a', 'low', ?, 3, 'ready', 'run-a', '2026-10-01',
           '2026-10-01', '2026-10-01', 0, 1)`
      )
      .run(ENGINE);
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions,
          status, run_id, requested_at, updated_at, completed_at, platform_requested, user_requested)
         VALUES ('efficient', 'vendor/b', 'low', ?, 3, 'ready', 'run-b', '2026-10-01',
           '2026-10-01', '2026-10-01', 0, 1)`
      )
      .run(ENGINE);
    const queries: string[] = [];
    const binds: unknown[] = [];
    const capture = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            queries.push(sql);
            const stmt = target.prepare(sql);
            return new Proxy(stmt, {
              get(statement, key) {
                if (key === 'bind') {
                  return (...args: unknown[]) => {
                    binds.push(...args);
                    return statement.bind(...args);
                  };
                }
                const value = Reflect.get(statement, key);
                return typeof value === 'function' ? value.bind(statement) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;
    const { resolved } = await resolveCustomRouterEntries(
      [
        { ...localModel, variants: ['low'], measuredAs: 'vendor/a' },
        { ...localModel, model: 'other:7b', variants: ['low'], measuredAs: 'vendor/b' },
      ],
      [],
      source,
      { db: capture, router: 'efficient' }
    );
    expect(queries.filter(query => /benchmark_profiles/i.test(query))).toHaveLength(1);
    expect(binds).toEqual(expect.arrayContaining(['vendor/a', 'vendor/b']));
    const linked = (item: (typeof resolved)[number] | undefined) =>
      item?.measuredBy === 'client' ? [...(item.linkedVariants?.keys() ?? [])] : null;
    expect(linked(resolved[0])).toEqual(['low']);
    expect(linked(resolved[1])).toEqual(['low']);
  });
});
