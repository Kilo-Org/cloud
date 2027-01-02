import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { stsBinding } from './test-support/sts-bundle';
import {
  CUSTOM_ROUTER_EVAL_RESULT_PATH,
  CustomRouterErrorResponseSchema,
  toCustomRouterEntryRef,
  type BenchmarkConfig,
  type ClientCustomRouterEntry,
  type InternalClientEvalResultRequest,
} from '@kilocode/auto-routing-contracts';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { toUsageRecordWireBody } from '@kilocode/usage-contracts';
import * as z from 'zod';
import { runDeciderCaseViaCli } from './cli-runner';
import {
  ClientEvalError,
  clientEvalCase,
  gradeClientEvalResult,
  planClientEval,
  type ClientEvalDeps,
} from './client-eval';
import {
  clientCaseRan,
  clientCaseRanSql,
  deleteClientCaseUpload,
  ensureClientProfile,
  getClientCase,
  getClientRoutingCaseResults,
  listOwnerClientProfiles,
  listOwnerClientProfilesWithRollups,
  materializeOwnerClientProfiles,
  refreshClientProfileRollup,
  rollUpClientCases,
} from './client-profiles';
import { saveBenchmarkConfig } from './config';
import { clientCaseResults } from './db-schema';
import { DECIDER_CASES, type DeciderCase } from './datasets/decider-cases';
import type { DeciderJudge } from './grading';
import { app } from './index';
import { STS_ENV, stsBearer, stsOnlyFetch, warmStsVerifier } from './test-support/sts-request-auth';
import { computeEngineIdentity } from './run';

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
const ORG_ID = '7d1f0a6e-2c4b-4f7a-9a51-3b8e2f6c9d10';

const localModel: ClientCustomRouterEntry = {
  kind: 'client',
  provider: 'ollama',
  model: 'qwen3:32b',
  variants: ['low', 'high'],
  capabilities: {
    contextLength: 32_768,
    inputModalities: ['text'],
    toolCall: true,
    reasoning: true,
  },
  pricing: null,
};
const localKey = 'client:ollama/qwen3:32b';
const context = {
  routerId: '00000000-0000-4000-8000-000000000001',
  ownerType: 'org' as const,
  ownerId: ORG_ID,
  baseRouter: 'efficient' as const,
  entries: [localModel],
  clientEvalEntryKeys: [localKey],
};

const exactCase = DECIDER_CASES.find(c => c.check.kind === 'exact');
const judgedCase = DECIDER_CASES.find(c => c.check.kind === 'judged');
if (!exactCase || exactCase.check.kind !== 'exact' || !judgedCase) {
  throw new Error('dataset needs exact and judged cases');
}
const exactAnswer = exactCase.check.value;

function countingDb(db: D1Database): {
  db: D1Database;
  rowsRead: () => number;
  queries: () => string[];
  batchSizes: () => number[];
  reset: () => void;
} {
  let rowsRead = 0;
  const queries: string[] = [];
  const batchSizes: number[] = [];
  const rowCount = (result: unknown): number => {
    if (Array.isArray(result)) return result.length;
    const rows = (result as { results?: unknown } | null)?.results;
    return Array.isArray(rows) ? rows.length : 0;
  };
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = new Proxy(stmt, {
      get(target, property) {
        if (property === 'bind') {
          return (...values: unknown[]) => wrap(target.bind(...(values as never[])));
        }
        if (property === 'all') {
          return async () => {
            const result = await target.all();
            rowsRead += rowCount(result);
            return result;
          };
        }
        if (property === 'run') {
          return async () => {
            const result = await target.run();
            rowsRead += rowCount(result);
            return result;
          };
        }
        if (property === 'first') {
          return async (...values: unknown[]) => {
            const result = await target.first(values[0] as never);
            if (result !== null && result !== undefined) rowsRead += 1;
            return result;
          };
        }
        if (property === 'raw') {
          return async (options?: { columnNames?: boolean }) => {
            const result = await target.raw(options as never);
            rowsRead += Math.max(0, result.length - (options?.columnNames ? 1 : 0));
            return result;
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    originals.set(wrapped, stmt);
    return wrapped;
  };
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') {
        return (sql: string) => {
          queries.push(sql);
          return wrap(target.prepare(sql));
        };
      }
      if (property === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          batchSizes.push(statements.length);
          const results = await target.batch(
            statements.map(statement => originals.get(statement) ?? statement)
          );
          for (const result of Array.isArray(results) ? results : []) rowsRead += rowCount(result);
          return results;
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as D1Database;
  return {
    db: proxy,
    rowsRead: () => rowsRead,
    queries: () => [...queries],
    batchSizes: () => [...batchSizes],
    reset: () => {
      rowsRead = 0;
      queries.length = 0;
      batchSizes.length = 0;
    },
  };
}

async function clientEvalAuthorization(): Promise<string> {
  return ['Bearer', await stsBearer('POST', CUSTOM_ROUTER_EVAL_RESULT_PATH)].join(' ');
}

function upload(
  partial: Partial<InternalClientEvalResultRequest> = {}
): InternalClientEvalResultRequest {
  return {
    ...context,
    engineIdentity: ENGINE,
    entry: toCustomRouterEntryRef(localModel),
    variant: 'low',
    caseId: exactCase!.id,
    rep: 0,
    output: exactAnswer,
    costUsd: 0,
    durationMs: 1200,
    exitCode: 0,
    timedOut: false,
    billing: { userId: 'user-1', organizationId: ORG_ID },
    ...partial,
  };
}

describe('client eval (real SQLite)', () => {
  let sqlite: DatabaseSync;
  let db: D1Database;
  let judge: Mock<DeciderJudge>;
  let createJudge: Mock<ClientEvalDeps['createJudge']>;
  let writeUsage: Mock<ClientEvalDeps['writeUsage']>;
  let deps: ClientEvalDeps;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(async () => {
    vi.stubGlobal('fetch', stsOnlyFetch);
    await warmStsVerifier();
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    judge = vi.fn<DeciderJudge>(async () => ({ probability: 0.75, costUsd: 0.0021 }));
    createJudge = vi.fn<ClientEvalDeps['createJudge']>(async () => judge);
    writeUsage = vi.fn<ClientEvalDeps['writeUsage']>(async usage => ({
      kind: 'recorded',
      result: { usageId: usage.core.id } as never,
    }));
    deps = {
      source: { catalogEnv: { KILO_WEB_API_BASE_URL: 'https://app.test' } },
      createJudge,
      writeUsage,
      now: () => new Date('2026-10-16T12:00:00.000Z'),
    };
  });

  it('fetches an existing client profile without writing or resetting its state', async () => {
    const identity = {
      ownerType: context.ownerType,
      ownerId: context.ownerId,
      router: 'efficient' as const,
      entry: toCustomRouterEntryRef(localModel),
      variant: 'low',
      engineIdentity: ENGINE,
      repetitions: 3,
    };
    const created = await ensureClientProfile(db, identity, '2026-01-01T00:00:00.000Z');
    expect(created.status).toBe('pending');
    sqlite
      .prepare(
        `UPDATE client_profiles SET status = 'ready', updated_at = '2026-01-02T00:00:00.000Z' WHERE id = ?`
      )
      .run(created.id);

    let roundTrips = 0;
    const counted = sqliteD1(sqlite, () => {
      roundTrips++;
    });
    const changesBefore = sqlite.prepare('SELECT total_changes() AS changes').get();
    const existing = await ensureClientProfile(counted, identity, '2026-10-16T12:00:00.000Z');

    expect(existing).toEqual({
      ...created,
      status: 'ready',
      updated_at: '2026-01-02T00:00:00.000Z',
    });
    expect(roundTrips).toBe(1);
    expect(sqlite.prepare('SELECT total_changes() AS changes').get()).toEqual(changesBefore);
  });

  it('plans every variant, case and repetition until uploaded, then only what is missing', async () => {
    const fresh = await planClientEval(db, CONFIG, context, deps.source);
    expect(fresh).toMatchObject({
      baseRouter: 'efficient',
      engineIdentity: ENGINE,
      repetitions: 3,
    });
    expect(fresh.items).toHaveLength(2 * 3 * DECIDER_CASES.length);

    await gradeClientEvalResult(db, CONFIG, upload(), deps);
    await gradeClientEvalResult(db, CONFIG, upload({ rep: 1 }), deps);
    await gradeClientEvalResult(db, CONFIG, upload({ variant: 'high' }), deps);

    const resumed = await planClientEval(db, CONFIG, context, deps.source);
    expect(resumed.items).toHaveLength(fresh.items.length - 3);
    const planned = new Set(resumed.items.map(i => JSON.stringify([i.variant, i.caseId, i.rep])));
    expect(planned.has(JSON.stringify(['low', exactCase.id, 0]))).toBe(false);
    expect(planned.has(JSON.stringify(['low', exactCase.id, 1]))).toBe(false);
    expect(planned.has(JSON.stringify(['low', exactCase.id, 2]))).toBe(true);
    expect(planned.has(JSON.stringify(['high', exactCase.id, 0]))).toBe(false);
    expect(planned.has(JSON.stringify(['high', exactCase.id, 1]))).toBe(true);
    expect(resumed.staleEntries).toEqual([]);
  });

  it('omits linked variants from the plan and rejects their uploads without reading the catalog', async () => {
    sqlite
      .prepare(`INSERT INTO benchmark_profiles (router, model, variant, engine_identity,
      repetitions, status, run_id, requested_at, updated_at)
      VALUES ('efficient', 'vendor/platform', 'low', ?, 3, 'ready', 'platform-run', 'a', 'a')`)
      .run(ENGINE);
    const entries = [{ ...localModel, measuredAs: 'vendor/platform' }];
    deps.source.fetchImpl = async () => new Response('catalog unavailable', { status: 503 });
    const plan = await planClientEval(db, CONFIG, { ...context, entries }, deps.source);
    expect(new Set(plan.items.map(item => item.variant))).toEqual(new Set(['high']));
    await expect(
      gradeClientEvalResult(db, CONFIG, upload({ entries }), deps)
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(
      await gradeClientEvalResult(db, CONFIG, upload({ entries, variant: 'high' }), deps)
    ).toEqual({ score: 1 });
    expect(judge).not.toHaveBeenCalled();
    expect(writeUsage).not.toHaveBeenCalled();
  });

  it('keeps a removed-catalog linked variant out of client eval when platform history exists', async () => {
    sqlite
      .prepare(`INSERT INTO benchmark_profiles (router, model, variant, engine_identity,
      repetitions, status, run_id, requested_at, updated_at)
      VALUES ('efficient', 'vendor/platform', 'low', 'old', 1, 'ready', 'old-run', 'a', 'a')`)
      .run();
    const entries = [{ ...localModel, measuredAs: 'vendor/platform' }];
    deps.source.fetchImpl = async () => Response.json({ data: [] });
    const plan = await planClientEval(db, CONFIG, { ...context, entries }, deps.source);
    expect(new Set(plan.items.map(item => item.variant))).toEqual(new Set(['high']));
    await expect(
      gradeClientEvalResult(db, CONFIG, upload({ entries }), deps)
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('re-plans an older-engine measurement in full and reports it stale', async () => {
    await gradeClientEvalResult(db, CONFIG, upload(), deps);
    sqlite.exec(`UPDATE client_profiles SET engine_identity = 'efficient:v0:old'`);

    const plan = await planClientEval(db, CONFIG, context, deps.source);
    expect(plan.items).toHaveLength(2 * 3 * DECIDER_CASES.length);
    expect(plan.staleEntries).toEqual([
      { entry: { kind: 'client', provider: 'ollama', model: 'qwen3:32b' }, variant: 'low' },
    ]);
  });

  it('keeps client measurements scoped to their owner', async () => {
    await gradeClientEvalResult(db, CONFIG, upload(), deps);
    const other = await planClientEval(db, CONFIG, { ...context, ownerId: 'org-2' }, deps.source);
    expect(other.items).toHaveLength(2 * 3 * DECIDER_CASES.length);
  });

  it('grades mechanically, rolls up the profile, and returns the stored score on retry', async () => {
    const siblingCase = DECIDER_CASES.find(
      benchCase =>
        benchCase.id !== exactCase.id &&
        benchCase.taskType === exactCase.taskType &&
        benchCase.subtaskType === exactCase.subtaskType &&
        benchCase.check.kind === 'exact'
    );
    if (!siblingCase) throw new Error('dataset needs a sibling exact case on the same route');
    expect(await gradeClientEvalResult(db, CONFIG, upload(), deps)).toEqual({ score: 1 });
    expect(
      await gradeClientEvalResult(
        db,
        CONFIG,
        upload({
          caseId: siblingCase.id,
          output: 'wrong answer',
          durationMs: 3000,
          costUsd: 0.002,
        }),
        deps
      )
    ).toEqual({ score: 0 });
    expect(
      await gradeClientEvalResult(db, CONFIG, upload({ output: 'wrong answer' }), deps)
    ).toEqual({ score: 1 });

    const [profile] = await materializeOwnerClientProfiles(db, context, 'efficient');
    expect(profile).toMatchObject({
      status: 'ready',
      results: 2,
      accuracy: 0.5,
      avg_cost_usd: 0.001,
      engine_identity: ENGINE,
      repetitions: 3,
    });
    expect(profile?.route_summaries).toEqual([
      expect.objectContaining({
        model: localKey,
        variant: 'low',
        routeKey: `${exactCase.taskType}/${exactCase.subtaskType}`,
        accuracy: 0.5,
        cases: 2,
      }),
    ]);
    expect(judge).not.toHaveBeenCalled();
    expect(writeUsage).not.toHaveBeenCalled();
  });

  it('materializes dirty profiles from one case read without changing updated_at', async () => {
    const counted = countingDb(db);
    const cases = DECIDER_CASES.slice(0, 6);
    for (const [index, benchCase] of cases.entries()) {
      await gradeClientEvalResult(
        counted.db,
        CONFIG,
        upload({ caseId: benchCase.id, exitCode: 1, output: 'down', durationMs: 1000 + index }),
        deps
      );
    }
    expect(counted.rowsRead()).toBe(cases.length * 2);
    expect(
      sqlite.prepare('SELECT upload_seq, results, p50_latency_ms FROM client_profiles').get()
    ).toEqual({
      upload_seq: cases.length,
      results: 0,
      p50_latency_ms: null,
    });

    counted.reset();
    expect(await listOwnerClientProfiles(counted.db, context, 'efficient')).toEqual([
      expect.objectContaining({ results: 0, upload_seq: cases.length }),
    ]);
    expect(counted.rowsRead()).toBe(1);

    counted.reset();
    const [profile] = await materializeOwnerClientProfiles(counted.db, context, 'efficient');
    expect(profile).toMatchObject({
      status: 'pending',
      results: cases.length,
      errors: cases.length,
      updated_at: '2026-10-16T12:00:00.000Z',
    });
    expect(profile?.p50_latency_ms).not.toBeNull();
    expect(counted.rowsRead()).toBe(cases.length + 1);
    expect(counted.queries()).toHaveLength(3);
    expect(counted.batchSizes()).toEqual([1]);
    const updateSql = counted.queries().find(query => /^update "client_profiles"/i.test(query));
    if (!updateSql) throw new Error('rollup update was not prepared');
    expect(updateSql).not.toContain('json_each');
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${updateSql}`)
      .all()
      .map(row => String((row as { detail: unknown }).detail))
      .join('\n');
    expect(plan).toContain(
      'SEARCH client_case_results USING INDEX sqlite_autoindex_client_case_results_1 (profile_id=?)'
    );

    counted.reset();
    await materializeOwnerClientProfiles(counted.db, context, 'efficient');
    expect(counted.rowsRead()).toBe(1);
    expect(counted.queries()).toHaveLength(1);
    expect(counted.batchSizes()).toEqual([]);
  });

  it('reuses cached dirty rollups across read-only status and plan reads', async () => {
    const cases = DECIDER_CASES.slice(0, 3);
    for (const benchCase of cases) {
      await gradeClientEvalResult(
        db,
        CONFIG,
        upload({ caseId: benchCase.id, exitCode: 1, output: 'down' }),
        deps
      );
    }
    const counted = countingDb(db);
    const changesBefore = sqlite.prepare('SELECT total_changes() AS changes').get();
    const first = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(first).toEqual([expect.objectContaining({ status: 'pending', results: 3, errors: 3 })]);
    expect(counted.queries()).toHaveLength(2);
    expect(counted.rowsRead()).toBe(1 + cases.length);

    counted.reset();
    const second = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(second).toEqual(first);
    expect(counted.queries()).toHaveLength(1);
    expect(counted.rowsRead()).toBe(1);
    expect(counted.queries().every(query => !/^\s*(update|insert|delete)\b/i.test(query))).toBe(
      true
    );
    expect(sqlite.prepare('SELECT total_changes() AS changes').get()).toEqual(changesBefore);
  });

  it('invalidates cached dirty rollups on upload and delete', async () => {
    const [firstCase, secondCase] = DECIDER_CASES;
    if (!firstCase || !secondCase) throw new Error('dataset needs two cases');
    await gradeClientEvalResult(
      db,
      CONFIG,
      upload({ caseId: firstCase.id, exitCode: 1, output: 'down' }),
      deps
    );
    const counted = countingDb(db);
    const cached = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(cached[0]?.results).toBe(1);

    await gradeClientEvalResult(
      counted.db,
      CONFIG,
      upload({ caseId: secondCase.id, exitCode: 1, output: 'down' }),
      deps
    );
    counted.reset();
    const afterUpload = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(afterUpload[0]?.results).toBe(2);
    expect(counted.queries()).toHaveLength(2);
    expect(counted.rowsRead()).toBe(1 + 2);

    const profile = afterUpload[0];
    if (!profile) throw new Error('profile missing');
    const stored = sqlite
      .prepare('SELECT revision FROM client_case_results WHERE case_id = ?')
      .get(secondCase.id) as { revision: number } | undefined;
    if (!stored) throw new Error('stored case missing');
    await deleteClientCaseUpload(db, {
      profileId: profile.id,
      caseId: secondCase.id,
      rep: 0,
      revision: stored.revision,
    });
    counted.reset();
    const afterDelete = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(afterDelete[0]?.results).toBe(1);
    expect(counted.queries()).toHaveLength(2);
    expect(counted.rowsRead()).toBe(1 + 1);
  });

  it('misses the dirty rollup cache when profile metadata changes', async () => {
    await gradeClientEvalResult(db, CONFIG, upload({ exitCode: 1, output: 'down' }), deps);
    const counted = countingDb(db);
    const first = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(first[0]?.results).toBe(1);
    sqlite.exec(`UPDATE client_profiles SET updated_at = '2026-10-16T12:00:01.000Z'`);
    counted.reset();
    const second = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(second[0]).toMatchObject({ results: 1, updated_at: '2026-10-16T12:00:01.000Z' });
    expect(counted.queries()).toHaveLength(2);
    expect(counted.rowsRead()).toBe(1 + 1);
  });

  it('expires dirty rollup cache entries after the TTL', async () => {
    const base = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(base);
    try {
      await gradeClientEvalResult(db, CONFIG, upload({ exitCode: 1, output: 'down' }), deps);
      const counted = countingDb(db);
      await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
      counted.reset();
      now.mockReturnValue(base + 29_999);
      await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
      expect(counted.queries()).toHaveLength(1);
      expect(counted.rowsRead()).toBe(1);
      counted.reset();
      now.mockReturnValue(base + 30_000);
      await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
      expect(counted.queries()).toHaveLength(2);
      expect(counted.rowsRead()).toBe(1 + 1);
    } finally {
      now.mockRestore();
    }
  });

  it('bounds the dirty rollup cache with LRU eviction', async () => {
    const insertProfile = sqlite.prepare(
      `INSERT INTO client_profiles (
        id, owner_type, owner_id, router, entry_kind, provider, model, variant,
        engine_identity, repetitions, status, upload_seq, created_at, updated_at
      ) VALUES (?, 'org', ?, 'efficient', 'client', 'ollama', ?, 'low', ?, 1, 'pending', 1, ?, ?)`
    );
    const insertCase = sqlite.prepare(
      `INSERT INTO client_case_results (profile_id, case_id, rep, route_key, output,
        cost_usd, duration_ms, exit_code, timed_out, score, grader_cost_usd, uploaded_at, revision)
       VALUES (?, 'case-1', 0, 'implementation/code_generation', 'answer', 0, 900, 0, 0, 1, 0,
        '2026-10-10', 1)`
    );
    for (let index = 0; index < 257; index++) {
      const id = `cache-lru-${index}`;
      insertProfile.run(
        id,
        ORG_ID,
        `qwen3:${index}`,
        ENGINE,
        '2026-10-10T00:00:00.000Z',
        '2026-10-10T00:00:00.000Z'
      );
      insertCase.run(id);
    }
    const counted = countingDb(db);
    const first = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(first).toHaveLength(257);
    expect(counted.rowsRead()).toBe(257 + 257);
    counted.reset();
    const second = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(second).toHaveLength(257);
    expect(counted.queries()).toHaveLength(2);
    expect(counted.rowsRead()).toBe(257 + 1);
  });

  it('computes rollups fresh when materializing and invalidates their cache', async () => {
    const [firstCase, secondCase] = DECIDER_CASES;
    if (!firstCase || !secondCase) throw new Error('dataset needs two cases');
    await gradeClientEvalResult(
      db,
      CONFIG,
      upload({ caseId: firstCase.id, exitCode: 1, output: 'down' }),
      deps
    );
    const counted = countingDb(db);
    const cached = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(cached[0]?.results).toBe(1);
    sqlite
      .prepare(
        `INSERT INTO client_case_results (profile_id, case_id, rep, route_key, output,
          cost_usd, duration_ms, exit_code, timed_out, score, grader_cost_usd, uploaded_at, revision)
         VALUES (?, ?, 0, 'implementation/code_generation', 'down', 0, 1000, 1, 0, 0, 0,
          '2026-10-16T12:00:00.000Z', 2)`
      )
      .run(cached[0]?.id, secondCase.id);
    const [materialized] = await materializeOwnerClientProfiles(counted.db, context, 'efficient');
    expect(materialized?.results).toBe(2);
    sqlite
      .prepare('UPDATE client_profiles SET p50_latency_ms = NULL WHERE id = ?')
      .run(cached[0]?.id);
    counted.reset();
    const after = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(after[0]?.results).toBe(2);
    expect(counted.queries()).toHaveLength(2);
  });

  it('does not cache a rollup invalidated while its read was in flight', async () => {
    const [firstCase, secondCase] = DECIDER_CASES;
    if (!firstCase || !secondCase) throw new Error('dataset needs two cases');
    await gradeClientEvalResult(
      db,
      CONFIG,
      upload({ caseId: firstCase.id, exitCode: 1, output: 'down' }),
      deps
    );
    await gradeClientEvalResult(
      db,
      CONFIG,
      upload({ caseId: secondCase.id, exitCode: 1, output: 'down' }),
      deps
    );
    const [profile] = await listOwnerClientProfiles(db, context, 'efficient');
    if (!profile) throw new Error('profile missing');
    const stored = sqlite
      .prepare('SELECT revision FROM client_case_results WHERE case_id = ?')
      .get(secondCase.id) as { revision: number } | undefined;
    if (!stored) throw new Error('stored case missing');

    let releaseRead!: () => void;
    const readGate = new Promise<void>(resolve => {
      releaseRead = resolve;
    });
    let readPaused!: () => void;
    const paused = new Promise<void>(resolve => {
      readPaused = resolve;
    });
    let intercepted = false;
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(statement, {
        get(target, property) {
          if (property === 'bind') {
            return (...values: unknown[]) => wrap(target.bind(...(values as never[])));
          }
          if (property === 'all') {
            return async () => {
              const result = await target.all();
              readPaused();
              await readGate;
              return result;
            };
          }
          if (property === 'raw') {
            return async (options?: { columnNames?: boolean }) => {
              const result = await target.raw(options as never);
              readPaused();
              await readGate;
              return result;
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    const racing = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (query: string) => {
            const statement = target.prepare(query);
            if (
              !intercepted &&
              /from "client_case_results"/i.test(query) &&
              !/exists/i.test(query)
            ) {
              intercepted = true;
              return wrap(statement);
            }
            return statement;
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as D1Database;

    const inFlight = listOwnerClientProfilesWithRollups(racing, context, 'efficient');
    await paused;
    await deleteClientCaseUpload(db, {
      profileId: profile.id,
      caseId: secondCase.id,
      rep: 0,
      revision: stored.revision,
    });
    releaseRead();
    expect((await inFlight)[0]?.results).toBe(2);

    const counted = countingDb(db);
    const fresh = await listOwnerClientProfilesWithRollups(counted.db, context, 'efficient');
    expect(fresh[0]?.results).toBe(1);
    expect(counted.queries()).toHaveLength(2);
  });

  it('keeps a materialized zero-case profile clean after its only upload is deleted', async () => {
    const judged = { caseId: judgedCase.id };
    await gradeClientEvalResult(db, CONFIG, upload({ ...judged, exitCode: 1 }), deps);
    const [stored] = await listOwnerClientProfiles(db, context, 'efficient');
    if (!stored) throw new Error('profile missing');
    await materializeOwnerClientProfiles(db, context, 'efficient');
    expect(
      sqlite.prepare('SELECT upload_seq, results, p50_latency_ms FROM client_profiles').get()
    ).toEqual({ upload_seq: 1, results: 1, p50_latency_ms: 1200 });

    await deleteClientCaseUpload(db, {
      profileId: stored.id,
      caseId: judgedCase.id,
      rep: 0,
      revision: 1,
    });
    const counted = countingDb(db);
    const [profile] = await materializeOwnerClientProfiles(counted.db, context, 'efficient');
    expect(profile).toMatchObject({
      status: 'pending',
      results: 0,
      p50_latency_ms: null,
      upload_seq: 1,
    });
    expect(counted.rowsRead()).toBe(1);
    counted.reset();
    await materializeOwnerClientProfiles(counted.db, context, 'efficient');
    expect(counted.rowsRead()).toBe(1);
    expect(counted.queries()).toHaveLength(1);
    expect(counted.batchSizes()).toEqual([]);
  });

  it('materializes dirty profiles in bounded D1 batches', async () => {
    const insert = sqlite.prepare(
      `INSERT INTO client_profiles (
        id, owner_type, owner_id, router, entry_kind, provider, model, variant,
        engine_identity, repetitions, status, results, upload_seq, created_at, updated_at
      ) VALUES (?, 'org', ?, 'efficient', 'client', 'ollama', ?, 'low', ?, 3, 'pending', 1, 1, ?, ?)`
    );
    for (let index = 0; index < 45; index++) {
      insert.run(
        `dirty-${index}`,
        ORG_ID,
        `qwen3:${index}`,
        ENGINE,
        '2026-10-16T11:59:00.000Z',
        '2026-10-16T11:59:00.000Z'
      );
    }
    const counted = countingDb(db);
    const rows = await materializeOwnerClientProfiles(counted.db, context, 'efficient');
    expect(rows).toHaveLength(45);
    expect(counted.batchSizes()).toEqual([40, 5]);
    expect(
      sqlite.prepare('SELECT COUNT(*) AS n FROM client_profiles WHERE results = 0').get()
    ).toEqual({ n: 45 });

    counted.reset();
    await materializeOwnerClientProfiles(counted.db, context, 'efficient');
    expect(counted.rowsRead()).toBe(45);
    expect(counted.batchSizes()).toEqual([]);
  });

  it('reports an empty-output upload as an error in rollups and routing results', async () => {
    expect(
      await gradeClientEvalResult(db, CONFIG, upload({ exitCode: 0, output: '' }), deps)
    ).toEqual({ score: 0 });
    const [profile] = await materializeOwnerClientProfiles(db, context, 'efficient');
    expect(profile).toMatchObject({ status: 'pending', results: 1, errors: 1 });
    const results = await getClientRoutingCaseResults(db, profile ? [profile] : []);
    const result = results[0]?.results.find(r => r.caseId === exactCase.id && r.rep === 0);
    expect(result?.error).toBe('empty output');
  });

  it('reports a timed-out upload as a timeout error in rollups and routing results', async () => {
    expect(
      await gradeClientEvalResult(db, CONFIG, upload({ exitCode: 0, timedOut: true }), deps)
    ).toEqual({ score: 0 });
    const [profile] = await materializeOwnerClientProfiles(db, context, 'efficient');
    expect(profile).toMatchObject({ status: 'pending', results: 1, timeouts: 1 });
    const results = await getClientRoutingCaseResults(db, profile ? [profile] : []);
    const result = results[0]?.results.find(r => r.caseId === exactCase.id && r.rep === 0);
    expect(result?.error).toBe('timed out');
  });

  it('derives SQL and TypeScript success classification from one rule', async () => {
    const profile = await ensureClientProfile(
      db,
      {
        ownerType: context.ownerType,
        ownerId: context.ownerId,
        router: context.baseRouter,
        entry: toCustomRouterEntryRef(localModel),
        variant: 'low',
        engineIdentity: ENGINE,
        repetitions: 1,
      },
      '2026-10-16T12:00:00.000Z'
    );
    const rows = [
      { id: 'null-exit', exit_code: null, timed_out: 0, output: exactAnswer },
      { id: 'empty-output', exit_code: 0, timed_out: 0, output: '' },
      { id: 'nonzero-exit', exit_code: 1, timed_out: 0, output: exactAnswer },
      { id: 'timed-out', exit_code: 0, timed_out: 1, output: exactAnswer },
      { id: 'overflow-output', exit_code: 0, timed_out: 0, output: 'x'.repeat(200_000) },
      { id: 'success', exit_code: 0, timed_out: 0, output: exactAnswer },
    ];
    const insert = sqlite.prepare(
      `INSERT INTO client_case_results (
        profile_id, case_id, rep, route_key, output, cost_usd, duration_ms,
        exit_code, timed_out, score, grader_cost_usd, uploaded_at, revision
      ) VALUES (?, ?, 0, 'implementation/feature_development', ?, 0, 1000, ?, ?, 0, 0, '', 1)`
    );
    for (const row of rows) {
      insert.run(profile.id, row.id, row.output, row.exit_code, row.timed_out);
    }

    const sqlRuns = await drizzle(db)
      .select({
        case_id: clientCaseResults.case_id,
        ran: sql`${clientCaseRanSql}`.mapWith(Boolean),
      })
      .from(clientCaseResults)
      .orderBy(clientCaseResults.case_id);
    const expectedRuns = rows
      .map(row => ({
        case_id: row.id,
        ran: clientCaseRan({
          exit_code: row.exit_code,
          timed_out: row.timed_out,
          output: row.output,
        }),
      }))
      .sort((a, b) => a.case_id.localeCompare(b.case_id));
    expect(sqlRuns).toEqual(expectedRuns);
    expect(sqlRuns).toEqual([
      { case_id: 'empty-output', ran: false },
      { case_id: 'nonzero-exit', ran: false },
      { case_id: 'null-exit', ran: false },
      { case_id: 'overflow-output', ran: true },
      { case_id: 'success', ran: true },
      { case_id: 'timed-out', ran: false },
    ]);
    const generated = drizzle(db)
      .select({ case_id: clientCaseResults.case_id })
      .from(clientCaseResults)
      .where(clientCaseRanSql)
      .toSQL();
    expect(generated.sql).toMatch(/octet_length\([^)]*output[^)]*\)/i);
    expect(generated.sql).not.toMatch(/"?output"?\s*<>/i);
    expect(generated.params).not.toContain('');
    for (const expected of expectedRuns) {
      await expect(
        getClientCase(db, { profileId: profile.id, caseId: expected.case_id, rep: 0 })
      ).resolves.toMatchObject({ ran: expected.ran });
    }
  });

  it('scores a failed run zero without grading', async () => {
    expect(
      await gradeClientEvalResult(
        db,
        CONFIG,
        upload({ caseId: judgedCase.id, exitCode: 1, output: 'partial' }),
        deps
      )
    ).toEqual({ score: 0 });
    expect(judge).not.toHaveBeenCalled();
    const [profile] = await materializeOwnerClientProfiles(db, context, 'efficient');
    expect(profile).toMatchObject({ status: 'pending', errors: 1 });
  });

  it('bills judged grading to the paying owner as auto-routing/grader', async () => {
    expect(
      await gradeClientEvalResult(db, CONFIG, upload({ caseId: judgedCase.id }), deps)
    ).toEqual({ score: 0.75 });
    expect(writeUsage).toHaveBeenCalledOnce();
    const [usage] = writeUsage.mock.calls[0]!;
    expect(usage.core).toMatchObject({
      kilo_user_id: 'user-1',
      organization_id: ORG_ID,
      model: 'auto-routing/grader',
      cost: 2100,
    });
    expect(usage.metadata).not.toHaveProperty('upstream_id');
  });

  it('grades a judged case once when parallel uploads race for it', async () => {
    const judgedUpload = upload({ caseId: judgedCase.id });
    const grading = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    judge.mockImplementationOnce(async () => {
      grading.resolve();
      await held.promise;
      return { probability: 0.75, costUsd: 0.0021 };
    });

    const winner = gradeClientEvalResult(db, CONFIG, judgedUpload, deps);
    await grading.promise;
    await expect(gradeClientEvalResult(db, CONFIG, judgedUpload, deps)).rejects.toMatchObject({
      code: 'internal_error',
    });
    expect(createJudge).toHaveBeenCalledOnce();
    expect(judge).toHaveBeenCalledOnce();

    held.resolve();
    await expect(winner).resolves.toEqual({ score: 0.75 });
    expect(writeUsage).toHaveBeenCalledOnce();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_results').get()).toEqual({ n: 1 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_grading_claims').get()).toEqual({
      n: 0,
    });

    await expect(gradeClientEvalResult(db, CONFIG, judgedUpload, deps)).resolves.toEqual({
      score: 0.75,
    });
    expect(judge).toHaveBeenCalledOnce();
    expect(writeUsage).toHaveBeenCalledOnce();
  });

  it('lets a retry grade a judged case again after its grading fails', async () => {
    const judgedUpload = upload({ caseId: judgedCase.id });
    judge.mockRejectedValueOnce(new Error('judge down'));
    await expect(gradeClientEvalResult(db, CONFIG, judgedUpload, deps)).rejects.toMatchObject({
      code: 'internal_error',
    });
    expect(
      sqlite.prepare('SELECT attempts, lease_until FROM client_case_grading_claims').get()
    ).toEqual({ attempts: 1, lease_until: 0 });

    await expect(gradeClientEvalResult(db, CONFIG, judgedUpload, deps)).resolves.toEqual({
      score: 0.75,
    });
    expect(judge).toHaveBeenCalledTimes(2);
    expect(writeUsage).toHaveBeenCalledOnce();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_grading_claims').get()).toEqual({
      n: 0,
    });
  });

  it('bounds judged output before calling the platform judge', async () => {
    const output = `${'x'.repeat(40_000)}tail`;
    expect(
      await gradeClientEvalResult(db, CONFIG, upload({ caseId: judgedCase.id, output }), deps)
    ).toEqual({ score: 0.75 });
    expect(judge).toHaveBeenCalledOnce();
    const input = judge.mock.calls[0]![0];
    expect(input.output).toHaveLength(32_000);
    expect(input.output).toBe(output.slice(0, 32_000));
  });

  it('bounds judged grading attempts per case and resets after the attempt window', async () => {
    const judgedUpload = upload({ caseId: judgedCase.id });
    judge.mockRejectedValue(new Error('judge down'));
    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect(gradeClientEvalResult(db, CONFIG, judgedUpload, deps)).rejects.toMatchObject({
        code: 'internal_error',
      });
      expect(
        sqlite.prepare('SELECT attempts, lease_until FROM client_case_grading_claims').get()
      ).toEqual({ attempts: attempt, lease_until: 0 });
    }
    await expect(gradeClientEvalResult(db, CONFIG, judgedUpload, deps)).rejects.toMatchObject({
      code: 'quota_exceeded',
      retryAt: '2026-10-17T12:00:00.000Z',
    });
    expect(createJudge).toHaveBeenCalledTimes(3);
    expect(judge).toHaveBeenCalledTimes(3);

    judge.mockResolvedValue({ probability: 0.75, costUsd: 0.0021 });
    const retryDeps = {
      ...deps,
      now: () => new Date(Date.parse('2026-10-16T12:00:00.000Z') + 24 * 60 * 60 * 1000 + 1),
    };
    await expect(gradeClientEvalResult(db, CONFIG, judgedUpload, retryDeps)).resolves.toEqual({
      score: 0.75,
    });
    expect(judge).toHaveBeenCalledTimes(4);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_grading_claims').get()).toEqual({
      n: 0,
    });
  });

  it('takes over a grading claim whose holder stopped responding', async () => {
    await gradeClientEvalResult(db, CONFIG, upload(), deps);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_grading_claims').get()).toEqual({
      n: 0,
    });
    const [profile] = await listOwnerClientProfiles(db, context, 'efficient');
    if (!profile) throw new Error('profile missing');
    sqlite
      .prepare(`INSERT INTO client_case_grading_claims
        (profile_id, case_id, rep, token, lease_until, created_at)
        VALUES (?, ?, 0, 'abandoned', ?, '2026-10-16T11:59:00.000Z')`)
      .run(profile.id, judgedCase.id, Date.parse('2026-10-16T12:00:00.000Z') - 1);

    await expect(
      gradeClientEvalResult(db, CONFIG, upload({ caseId: judgedCase.id }), deps)
    ).resolves.toEqual({ score: 0.75 });
    expect(judge).toHaveBeenCalledOnce();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_grading_claims').get()).toEqual({
      n: 0,
    });
  });

  it('keeps a graded case when releasing its claim fails', async () => {
    const failingRelease = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (query: string) => {
            if (/^delete from "client_case_grading_claims"/i.test(query)) {
              throw new Error('delete failed');
            }
            return target.prepare(query);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      gradeClientEvalResult(failingRelease, CONFIG, upload({ caseId: judgedCase.id }), deps)
    ).resolves.toEqual({ score: 0.75 });
    expect(writeUsage).toHaveBeenCalledOnce();
    expect(
      sqlite.prepare('SELECT pending_grader_usage AS pending FROM client_case_results').get()
    ).toEqual({ pending: null });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_results').get()).toEqual({ n: 1 });
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('stores nothing when grader usage cannot be recorded', async () => {
    writeUsage.mockResolvedValueOnce({ kind: 'unavailable', reason: 'http_error' } as never);
    await expect(
      gradeClientEvalResult(db, CONFIG, upload({ caseId: judgedCase.id }), deps)
    ).rejects.toMatchObject({ code: 'internal_error' });
    const [profile] = await materializeOwnerClientProfiles(db, context, 'efficient');
    expect(profile?.results).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_results').get()).toEqual({ n: 0 });

    const regradedAt = new Date(Date.now() + 1000);
    expect(
      await gradeClientEvalResult(db, CONFIG, upload({ caseId: judgedCase.id }), {
        ...deps,
        now: () => regradedAt,
      })
    ).toEqual({ score: 0.75 });
    const [unrecorded, regraded] = writeUsage.mock.calls.map(([usage]) => usage.core);
    expect(regraded?.created_at).toBe(regradedAt.toISOString());
    expect(regraded?.id).not.toBe(unrecorded?.id);
  });

  it('logs the failure cause when grader usage cannot be recorded', async () => {
    const logs: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    try {
      writeUsage.mockRejectedValueOnce(new Error('upstream network failure'));
      await expect(
        gradeClientEvalResult(db, CONFIG, upload({ caseId: judgedCase.id }), deps)
      ).rejects.toMatchObject({ code: 'internal_error' });
      writeUsage.mockResolvedValueOnce({
        kind: 'unavailable',
        reason: 'http_error',
        status: 503,
      } as never);
      await expect(
        gradeClientEvalResult(db, CONFIG, upload({ caseId: judgedCase.id }), deps)
      ).rejects.toMatchObject({ code: 'internal_error' });

      expect(logs).toHaveLength(2);
      expect(JSON.parse(logs[0]!)).toMatchObject({
        event: 'client_eval_grader_usage_write_failed',
        error: 'upstream network failure',
      });
      expect(JSON.parse(logs[1]!)).toMatchObject({
        event: 'client_eval_grader_usage_write_failed',
        reason: 'http_error',
        status: 503,
      });
      expect(logs.join('\n')).not.toContain('user-1');
      expect(logs.join('\n')).not.toContain(ORG_ID);
    } finally {
      error.mockRestore();
    }
  });

  it('rejects uploads for an older engine, unknown variants, and out-of-range repetitions', async () => {
    await expect(
      gradeClientEvalResult(db, CONFIG, upload({ engineIdentity: 'efficient:v0:old' }), deps)
    ).rejects.toMatchObject({ code: 'stale_engine_identity' });
    await expect(
      gradeClientEvalResult(db, CONFIG, upload({ variant: 'max' }), deps)
    ).rejects.toBeInstanceOf(ClientEvalError);
    await expect(gradeClientEvalResult(db, CONFIG, upload({ rep: 3 }), deps)).rejects.toMatchObject(
      { code: 'invalid_request' }
    );
    expect(await listOwnerClientProfiles(db, context, 'efficient')).toEqual([]);
  });

  it('maps a stale engine upload to the contract error over HTTP', async () => {
    await saveBenchmarkConfig(db, CONFIG, 'test');
    const response = await app.request(
      `https://bench.example.com${CUSTOM_ROUTER_EVAL_RESULT_PATH}`,
      {
        method: 'POST',
        headers: {
          authorization: await clientEvalAuthorization(),
          'content-type': 'application/json',
        },
        body: JSON.stringify(upload({ engineIdentity: 'efficient:v0:old' })),
      },
      {
        ...STS_ENV,
        BENCH_DB: db,
        INTERNAL_API_SECRET_PROD: { get: async () => 'bench-token' },
        STS: stsBinding({ INTERNAL_API_SECRET: 'bench-token' }),
        KILO_WEB_API_BASE_URL: 'https://app.test',
      } as unknown as Env
    );
    expect(response.status).toBe(409);
    const body = CustomRouterErrorResponseSchema.parse(await response.json());
    expect(body.error.code).toBe('stale_engine_identity');
    expect(body.error.retryAt).toBeUndefined();
  });

  it('logs only the driver code when a client-eval query fails', async () => {
    const failed = new Error(
      'Failed query: select * from client_profiles where owner_id = ?\nparams: private-owner-id',
      { cause: new Error('D1_ERROR: no such table: SQLITE_ERROR') }
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await app.request(
        `https://bench.example.com${CUSTOM_ROUTER_EVAL_RESULT_PATH}`,
        {
          method: 'POST',
          headers: {
            authorization: await clientEvalAuthorization(),
            'content-type': 'application/json',
          },
          body: JSON.stringify(upload()),
        },
        {
          ...STS_ENV,
          BENCH_DB: {
            prepare: () => {
              throw failed;
            },
            batch: () => {
              throw failed;
            },
          },
          INTERNAL_API_SECRET_PROD: { get: async () => 'bench-token' },
          STS: stsBinding({ INTERNAL_API_SECRET: 'bench-token' }),
          KILO_WEB_API_BASE_URL: 'https://app.test',
        } as unknown as Env
      );
      expect(response.status).toBe(500);
      const logs = JSON.stringify(error.mock.calls);
      expect(logs).toContain('client_eval_failed');
      expect(logs).toContain('Database query failed');
      expect(logs).not.toContain('private-owner-id');
      expect(logs).not.toContain('client_profiles');
    } finally {
      error.mockRestore();
    }
  });

  it('returns retryAt with a quota-limited grading rejection over HTTP', async () => {
    await saveBenchmarkConfig(db, CONFIG, 'test');
    const createdAt = new Date().toISOString();
    const retryAt = new Date(Date.parse(createdAt) + 24 * 60 * 60 * 1000).toISOString();
    const profile = await ensureClientProfile(
      db,
      {
        ownerType: context.ownerType,
        ownerId: context.ownerId,
        router: 'efficient',
        entry: toCustomRouterEntryRef(localModel),
        variant: 'low',
        engineIdentity: ENGINE,
        repetitions: 3,
      },
      createdAt
    );
    sqlite
      .prepare(`INSERT INTO client_case_grading_claims
        (profile_id, case_id, rep, token, lease_until, attempts, created_at)
        VALUES (?, ?, 0, 'spent', 0, 3, ?)`)
      .run(profile.id, judgedCase.id, createdAt);
    const response = await app.request(
      `https://bench.example.com${CUSTOM_ROUTER_EVAL_RESULT_PATH}`,
      {
        method: 'POST',
        headers: {
          authorization: await clientEvalAuthorization(),
          'content-type': 'application/json',
        },
        body: JSON.stringify(upload({ caseId: judgedCase.id })),
      },
      {
        ...STS_ENV,
        BENCH_DB: db,
        INTERNAL_API_SECRET_PROD: { get: async () => 'bench-token' },
        STS: stsBinding({ INTERNAL_API_SECRET: 'bench-token' }),
        KILO_WEB_API_BASE_URL: 'https://app.test',
      } as unknown as Env
    );
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: 'quota_exceeded',
        message: `This case has reached its judged grading attempt limit; retry after ${retryAt}.`,
        retryAt,
      },
    });
    expect(judge).not.toHaveBeenCalled();
  });

  it('checks client-eval config availability without loading catalog model rows', async () => {
    await saveBenchmarkConfig(db, CONFIG, 'test');
    for (let index = 0; index < 20; index++) {
      sqlite
        .prepare(`INSERT INTO config_classifier_models (router, model) VALUES ('efficient', ?)`)
        .run(`classifier/extra-${index}`);
      sqlite
        .prepare(`INSERT INTO config_decider_models (router, model) VALUES ('efficient', ?)`)
        .run(`decider/extra-${index}`);
    }
    const counted = countingDb(db);
    const response = await app.request(
      `https://bench.example.com${CUSTOM_ROUTER_EVAL_RESULT_PATH}`,
      {
        method: 'POST',
        headers: {
          authorization: await clientEvalAuthorization(),
          'content-type': 'application/json',
        },
        body: JSON.stringify(upload({ engineIdentity: 'efficient:v0:old' })),
      },
      {
        ...STS_ENV,
        BENCH_DB: counted.db,
        INTERNAL_API_SECRET_PROD: { get: async () => 'bench-token' },
        STS: stsBinding({ INTERNAL_API_SECRET: 'bench-token' }),
        KILO_WEB_API_BASE_URL: 'https://app.test',
      } as unknown as Env
    );
    expect(response.status).toBe(409);
    const catalogQueries = counted
      .queries()
      .filter(query => /config_(?:classifier|decider)_models/.test(query));
    expect(catalogQueries).toHaveLength(1);
    for (const query of catalogQueries) {
      expect(query).toMatch(/EXISTS\s*\(/i);
    }
  });

  it('rejects eval calls without a bearer', async () => {
    const response = await app.request(
      'https://bench.example.com/v1/eval/plan',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      { ...STS_ENV, STS: stsBinding({ INTERNAL_API_SECRET: 'bench-token' }) } as unknown as Env
    );
    expect(response.status).toBe(401);
  });

  it.each([
    { exitCode: 1, output: 'down' },
    { exitCode: null, output: exactAnswer },
    { exitCode: 0, output: '' },
    { exitCode: 0, output: exactAnswer, timedOut: true },
  ])('re-plans an unsuccessful case and lets a new upload replace it: %j', async failedRun => {
    expect(await gradeClientEvalResult(db, CONFIG, upload(failedRun), deps)).toEqual({ score: 0 });
    const plan = await planClientEval(db, CONFIG, context, deps.source);
    expect(plan.items).toContainEqual(
      expect.objectContaining({ variant: 'low', caseId: exactCase.id, rep: 0 })
    );

    expect(await gradeClientEvalResult(db, CONFIG, upload(), deps)).toEqual({ score: 1 });
    const [profile] = await materializeOwnerClientProfiles(db, context, 'efficient');
    expect(profile).toMatchObject({ status: 'ready', results: 1, errors: 0, accuracy: 1 });
  });

  it('refreshes the profile rollup when a stored case is uploaded again', async () => {
    await gradeClientEvalResult(db, CONFIG, upload(), deps);
    sqlite.exec(`UPDATE client_profiles SET results = 0, accuracy = NULL, status = 'pending'`);
    expect(await gradeClientEvalResult(db, CONFIG, upload(), deps)).toEqual({ score: 1 });
    const [profile] = await materializeOwnerClientProfiles(db, context, 'efficient');
    expect(profile).toMatchObject({ status: 'ready', results: 1, accuracy: 1 });
  });

  it('grades the full output but stores a bounded copy', async () => {
    const output = `${'é'.repeat(300_000)}\n${exactAnswer}`;
    expect(await gradeClientEvalResult(db, CONFIG, upload({ output }), deps)).toEqual({ score: 1 });
    expect(sqlite.prepare('SELECT length(output) AS n FROM client_case_results').get()).toEqual({
      n: 200_000,
    });
  });

  it('stores nothing when building the usage record fails before the write', async () => {
    await expect(
      gradeClientEvalResult(
        db,
        CONFIG,
        upload({
          caseId: judgedCase.id,
          billing: { userId: 'user-1', organizationId: 'not-a-uuid' },
        }),
        deps
      )
    ).rejects.toMatchObject({ code: 'internal_error' });
    expect(writeUsage).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_results').get()).toEqual({ n: 0 });
  });

  it('lowers the rollup when a replacing upload is removed after billing fails', async () => {
    const judged = { caseId: judgedCase.id };
    await gradeClientEvalResult(db, CONFIG, upload({ ...judged, exitCode: 1 }), deps);
    expect((await materializeOwnerClientProfiles(db, context, 'efficient'))[0]?.results).toBe(1);
    writeUsage.mockRejectedValueOnce(new Error('network'));
    await expect(gradeClientEvalResult(db, CONFIG, upload(judged), deps)).rejects.toMatchObject({
      code: 'internal_error',
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_results').get()).toEqual({ n: 0 });
    expect((await materializeOwnerClientProfiles(db, context, 'efficient'))[0]).toMatchObject({
      results: 0,
      accuracy: null,
      status: 'pending',
    });
  });

  it('keeps a concurrent upload timestamp when lazy materialization races it', async () => {
    await gradeClientEvalResult(db, CONFIG, upload({ exitCode: 1, output: 'down' }), deps);
    let raced = false;
    const racing = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (query: string) => {
            if (!raced && /^update "client_profiles"/i.test(query)) {
              raced = true;
              sqlite.exec(
                `UPDATE client_profiles SET upload_seq = upload_seq + 1, updated_at = 'fresh', p50_latency_ms = NULL`
              );
            }
            return target.prepare(query);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await materializeOwnerClientProfiles(racing, context, 'efficient');
    expect(raced).toBe(true);
    expect(
      sqlite.prepare('SELECT upload_seq, results, updated_at FROM client_profiles').get()
    ).toEqual({ upload_seq: 2, results: 0, updated_at: 'fresh' });

    const [profile] = await materializeOwnerClientProfiles(db, context, 'efficient');
    expect(profile).toMatchObject({
      upload_seq: 2,
      updated_at: 'fresh',
      results: 1,
      status: 'pending',
    });
    expect(
      sqlite.prepare('SELECT upload_seq, results, updated_at FROM client_profiles').get()
    ).toEqual({ upload_seq: 2, results: 1, updated_at: 'fresh' });
  });

  it('drops a stale rollup when a concurrent upload replaces a case in the same millisecond', async () => {
    await gradeClientEvalResult(db, CONFIG, upload({ exitCode: 1, output: 'down' }), deps);
    const [profile] = await materializeOwnerClientProfiles(db, context, 'efficient');
    if (!profile) throw new Error('profile missing');
    const uploads = sqlite
      .prepare('SELECT uploaded_at FROM client_case_results ORDER BY case_id')
      .all();
    let raced = false;
    const racing = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (query: string) => {
            if (!raced && /^update "client_profiles"/i.test(query)) {
              raced = true;
              // A replacement that keeps the same wall clock, so only the upload
              // revision can tell the view apart from the stored uploads.
              sqlite.exec(`
                UPDATE client_case_results SET exit_code = 0, score = 1, revision = revision + 1;
                UPDATE client_profiles SET status = 'ready', updated_at = 'fresh';
              `);
            }
            return target.prepare(query);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const planned = 2 * DECIDER_CASES.length;

    await refreshClientProfileRollup(racing, profile, planned, '2099-01-02T00:00:00.000Z');
    expect(raced).toBe(true);
    expect(
      sqlite.prepare('SELECT uploaded_at FROM client_case_results ORDER BY case_id').all()
    ).toEqual(uploads);
    expect(sqlite.prepare('SELECT status, results, updated_at FROM client_profiles').get()).toEqual(
      { status: 'ready', results: 1, updated_at: 'fresh' }
    );

    await refreshClientProfileRollup(db, profile, planned, '2099-01-03T00:00:00.000Z');
    expect(
      sqlite.prepare('SELECT status, accuracy, updated_at FROM client_profiles').get()
    ).toEqual({ status: 'ready', accuracy: 1, updated_at: '2099-01-03T00:00:00.000Z' });
  });

  it('never reissues a revision after a case is deleted and uploaded again', async () => {
    const judged = { caseId: judgedCase.id };
    const revisions = () =>
      sqlite
        .prepare('SELECT revision FROM client_case_results')
        .all()
        .map(row => row.revision);
    await gradeClientEvalResult(db, CONFIG, upload({ ...judged, exitCode: 1 }), deps);
    expect(revisions()).toEqual([1]);
    writeUsage.mockRejectedValueOnce(new Error('network'));
    await expect(gradeClientEvalResult(db, CONFIG, upload(judged), deps)).rejects.toMatchObject({
      code: 'internal_error',
    });
    expect(revisions()).toEqual([]);

    await gradeClientEvalResult(db, CONFIG, upload({ ...judged, exitCode: 1 }), deps);
    expect(revisions()).toEqual([3]);
    const [profile] = await listOwnerClientProfiles(db, context, 'efficient');
    if (!profile) throw new Error('profile missing');
    await deleteClientCaseUpload(db, {
      profileId: profile.id,
      caseId: judgedCase.id,
      rep: 0,
      revision: 1,
    });
    expect(revisions()).toEqual([3]);
  });

  it('bills each payer under its own usage id', async () => {
    const judged = { caseId: judgedCase.id };
    writeUsage.mockResolvedValueOnce({ kind: 'unavailable', reason: 'not_recorded' });
    await expect(gradeClientEvalResult(db, CONFIG, upload(judged), deps)).rejects.toMatchObject({
      code: 'internal_error',
    });
    await gradeClientEvalResult(
      db,
      CONFIG,
      upload({ ...judged, billing: { userId: 'user-2', organizationId: ORG_ID } }),
      deps
    );
    const [first, second] = writeUsage.mock.calls.map(([usage]) => usage.core);
    expect(second).toMatchObject({ kilo_user_id: 'user-2' });
    expect(second?.id).not.toBe(first?.id);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_results').get()).toEqual({ n: 1 });
  });

  it('resends the stored grader usage on retry when removing an unbilled upload fails', async () => {
    const judged = { caseId: judgedCase.id };
    sqlite.exec(
      "CREATE TRIGGER keep_case_results BEFORE DELETE ON client_case_results BEGIN SELECT RAISE(ABORT, 'delete failed'); END"
    );
    writeUsage.mockResolvedValueOnce({ kind: 'unavailable', reason: 'http_error' });
    await expect(gradeClientEvalResult(db, CONFIG, upload(judged), deps)).rejects.toThrow();
    const stored = sqlite
      .prepare('SELECT pending_grader_usage AS pending FROM client_case_results')
      .get() as { pending: string };
    expect(JSON.parse(stored.pending)).toEqual(toUsageRecordWireBody(writeUsage.mock.calls[0][0]));
    expect(
      sqlite.prepare('SELECT attempts, lease_until FROM client_case_grading_claims').get()
    ).toEqual({ attempts: 1, lease_until: 0 });

    expect(await gradeClientEvalResult(db, CONFIG, upload(judged), deps)).toEqual({ score: 0.75 });
    expect(await gradeClientEvalResult(db, CONFIG, upload(judged), deps)).toEqual({ score: 0.75 });
    expect(writeUsage).toHaveBeenCalledTimes(2);
    const [first, resent] = writeUsage.mock.calls.map(([usage]) => usage);
    expect(resent).toEqual(first);
    expect(judge).toHaveBeenCalledOnce();
    expect(
      sqlite.prepare('SELECT pending_grader_usage AS pending FROM client_case_results').get()
    ).toEqual({ pending: null });
  });

  it('uses one D1 read for an existing profile and stored case on retry', async () => {
    expect(await gradeClientEvalResult(db, CONFIG, upload(), deps)).toEqual({ score: 1 });
    let roundTrips = 0;
    const counted = sqliteD1(sqlite, () => {
      roundTrips++;
    });
    const changesBefore = sqlite.prepare('SELECT total_changes() AS changes').get();

    expect(await gradeClientEvalResult(counted, CONFIG, upload(), deps)).toEqual({ score: 1 });
    expect(roundTrips).toBe(1);
    expect(sqlite.prepare('SELECT total_changes() AS changes').get()).toEqual(changesBefore);
  });

  it('batches final cleanup and uses one lookup for duplicate uploads and retries', async () => {
    let roundTrips = 0;
    const tracked = countingDb(
      sqliteD1(sqlite, () => {
        roundTrips++;
      })
    );

    expect(
      await gradeClientEvalResult(tracked.db, CONFIG, upload({ caseId: judgedCase.id }), deps)
    ).toEqual({ score: 0.75 });
    expect(roundTrips).toBe(7);
    expect(tracked.batchSizes()).toEqual([2, 2]);
    expect(
      sqlite.prepare('SELECT pending_grader_usage AS pending FROM client_case_results').get()
    ).toEqual({ pending: null });

    roundTrips = 0;
    tracked.reset();
    const changesBefore = sqlite.prepare('SELECT total_changes() AS changes').get();
    expect(
      await gradeClientEvalResult(tracked.db, CONFIG, upload({ caseId: judgedCase.id }), deps)
    ).toEqual({ score: 0.75 });
    expect(roundTrips).toBe(1);
    expect(tracked.batchSizes()).toEqual([]);
    expect(sqlite.prepare('SELECT total_changes() AS changes').get()).toEqual(changesBefore);
    expect(writeUsage).toHaveBeenCalledOnce();
    expect(judge).toHaveBeenCalledOnce();
  });

  it('batches failed-upload cleanup with the lease release and retries cleanly', async () => {
    let roundTrips = 0;
    const tracked = countingDb(
      sqliteD1(sqlite, () => {
        roundTrips++;
      })
    );
    writeUsage.mockResolvedValueOnce({ kind: 'unavailable', reason: 'http_error' });

    await expect(
      gradeClientEvalResult(tracked.db, CONFIG, upload({ caseId: judgedCase.id }), deps)
    ).rejects.toMatchObject({ code: 'internal_error' });
    expect(roundTrips).toBe(7);
    expect(tracked.batchSizes()).toEqual([2, 3]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_results').get()).toEqual({ n: 0 });
    expect(
      sqlite.prepare('SELECT attempts, lease_until FROM client_case_grading_claims').get()
    ).toEqual({ attempts: 1, lease_until: 0 });

    roundTrips = 0;
    tracked.reset();
    expect(
      await gradeClientEvalResult(tracked.db, CONFIG, upload({ caseId: judgedCase.id }), deps)
    ).toEqual({ score: 0.75 });
    expect(roundTrips).toBe(5);
    expect(tracked.batchSizes()).toEqual([2, 2]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_grading_claims').get()).toEqual({
      n: 0,
    });
  });

  it('overlaps the profile/case lookup with entry resolution', async () => {
    const entries = [{ ...localModel, measuredAs: 'vendor/platform' }];
    const releaseResolution = Promise.withResolvers<void>();
    const lookupStarted = Promise.withResolvers<void>();
    const releaseLookup = Promise.withResolvers<void>();
    let resolutionExecuting = false;

    const gateExecution = (
      stmt: D1PreparedStatement,
      onStart: () => void,
      release: Promise<void>
    ): D1PreparedStatement =>
      new Proxy(stmt, {
        get(stmtTarget, stmtProperty) {
          if (stmtProperty === 'bind') {
            return (...values: unknown[]) =>
              gateExecution(stmtTarget.bind(...(values as never[])), onStart, release);
          }
          if (stmtProperty === 'all') {
            return async () => {
              onStart();
              await release;
              return stmtTarget.all();
            };
          }
          if (stmtProperty === 'raw') {
            return async (...args: unknown[]) => {
              onStart();
              await release;
              return (stmtTarget.raw as (...a: unknown[]) => Promise<unknown>)(...args);
            };
          }
          const value = Reflect.get(stmtTarget, stmtProperty);
          return typeof value === 'function' ? value.bind(stmtTarget) : value;
        },
      });

    const overlapping = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (query: string) => {
            const statement = target.prepare(query);
            if (/left join "client_case_results"/i.test(query)) {
              return gateExecution(statement, () => lookupStarted.resolve(), releaseLookup.promise);
            }
            if (/from "benchmark_profiles"/i.test(query)) {
              return gateExecution(
                statement,
                () => {
                  resolutionExecuting = true;
                },
                releaseResolution.promise
              );
            }
            return statement;
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const pending = gradeClientEvalResult(
      overlapping,
      CONFIG,
      upload({ entries, variant: 'high' }),
      deps
    );
    try {
      // The lookup is still blocked, so resolution can only have started here if it
      // overlaps the lookup rather than awaiting it first.
      await lookupStarted.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(resolutionExecuting).toBe(true);
    } finally {
      releaseLookup.resolve();
      releaseResolution.resolve();
    }
    await expect(pending).resolves.toEqual({ score: 1 });
  });

  it('creates one profile when concurrent uploads miss the initial lookup', async () => {
    const lookupBarrier = Promise.withResolvers<void>();
    let lookupCalls = 0;
    const racing = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (query: string) => {
            const statement = target.prepare(query);
            if (!/left join "client_case_results"/i.test(query)) return statement;
            const wrap = (stmt: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(stmt, {
                get(stmtTarget, stmtProperty) {
                  if (stmtProperty === 'bind') {
                    return (...values: unknown[]) => wrap(stmtTarget.bind(...(values as never[])));
                  }
                  if (stmtProperty === 'all') {
                    return async () => {
                      lookupCalls++;
                      if (lookupCalls === 2) lookupBarrier.resolve();
                      await lookupBarrier.promise;
                      return stmtTarget.all();
                    };
                  }
                  if (stmtProperty === 'raw') {
                    return async (...args: unknown[]) => {
                      lookupCalls++;
                      if (lookupCalls === 2) lookupBarrier.resolve();
                      await lookupBarrier.promise;
                      return (stmtTarget.raw as (...a: unknown[]) => Promise<unknown>)(...args);
                    };
                  }
                  const value = Reflect.get(stmtTarget, stmtProperty);
                  return typeof value === 'function' ? value.bind(stmtTarget) : value;
                },
              });
            return wrap(statement);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const [first, second] = await Promise.all([
      gradeClientEvalResult(racing, CONFIG, upload({ rep: 0 }), deps),
      gradeClientEvalResult(racing, CONFIG, upload({ rep: 1 }), deps),
    ]);
    expect(first).toEqual({ score: 1 });
    expect(second).toEqual({ score: 1 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_profiles').get()).toEqual({ n: 1 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_results').get()).toEqual({ n: 2 });
  });

  it('re-reads the case after conflict-safe profile insertion', async () => {
    expect(await gradeClientEvalResult(db, CONFIG, upload(), deps)).toEqual({ score: 1 });
    const [profile] = await listOwnerClientProfiles(db, context, 'efficient');
    if (!profile) throw new Error('profile missing');
    let missed = false;
    const staleLookup = new Proxy(db, {
      get(target, property) {
        if (property === 'prepare') {
          return (query: string) => {
            const statement = target.prepare(query);
            if (!missed && /left join "client_case_results"/i.test(query)) {
              missed = true;
              const wrap = (stmt: D1PreparedStatement): D1PreparedStatement =>
                new Proxy(stmt, {
                  get(stmtTarget, stmtProperty) {
                    if (stmtProperty === 'bind') {
                      return (...values: unknown[]) =>
                        wrap(stmtTarget.bind(...(values as never[])));
                    }
                    if (stmtProperty === 'all') {
                      return async () => {
                        await stmtTarget.all();
                        return {
                          success: true,
                          results: [],
                          meta: { changes: 0, last_row_id: 0 },
                        };
                      };
                    }
                    if (stmtProperty === 'raw') {
                      return async (...args: unknown[]) => {
                        await (stmtTarget.raw as (...a: unknown[]) => Promise<unknown>)(...args);
                        return [];
                      };
                    }
                    const value = Reflect.get(stmtTarget, stmtProperty);
                    return typeof value === 'function' ? value.bind(stmtTarget) : value;
                  },
                });
              return wrap(statement);
            }
            return statement;
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    expect(await gradeClientEvalResult(staleLookup, CONFIG, upload(), deps)).toEqual({ score: 1 });
    expect(missed).toBe(true);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_profiles').get()).toEqual({ n: 1 });
    expect(sqlite.prepare('SELECT upload_seq FROM client_profiles').get()).toEqual({
      upload_seq: 1,
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_results').get()).toEqual({ n: 1 });
    expect(profile.id).toBeTruthy();
  });

  it('drops a result whose pending grader usage is unreadable so a retry grades it again', async () => {
    const judged = { caseId: judgedCase.id };
    await gradeClientEvalResult(db, CONFIG, upload(judged), deps);
    sqlite.exec(`UPDATE client_case_results SET pending_grader_usage = '{not json'`);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(gradeClientEvalResult(db, CONFIG, upload(judged), deps)).rejects.toMatchObject({
      code: 'internal_error',
    });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM client_case_results').get()).toEqual({ n: 0 });
    expect(await gradeClientEvalResult(db, CONFIG, upload(judged), deps)).toEqual({ score: 0.75 });
    expect(judge).toHaveBeenCalledTimes(2);
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });
});

describe('clientEvalCase', () => {
  async function platformPrompt(benchCase: DeciderCase): Promise<string> {
    let sent = '';
    const env = {
      BENCH_RUNNER: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async (request: Request) => {
            sent = z.object({ prompt: z.string() }).parse(await request.json()).prompt;
            return Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' });
          },
        }),
      },
    } as unknown as Env;
    await runDeciderCaseViaCli(env, {
      instanceName: 'benchmark-slot:0',
      model: 'vendor/model',
      benchCase,
      kiloToken: 'token',
      kiloApiUrl: 'https://api.test',
    });
    return sent;
  }

  it.each([
    ['an ordinary', exactCase, false],
    ['a long-context', DECIDER_CASES.find(c => c.longContext), true],
  ])(
    'serves the exact platform container prompt for %s case',
    async (_kind, benchCase, longContext) => {
      if (!benchCase) throw new Error('dataset needs the case');
      const served = clientEvalCase({ ...context, caseId: benchCase.id });
      expect(served).toEqual({
        caseId: benchCase.id,
        baseRouter: 'efficient',
        prompt: await platformPrompt(benchCase),
        timeoutMs: 180_000,
      });
      expect(served.prompt).toContain(benchCase.userPrompt);
      expect(served.prompt.includes('BEGIN WORKSPACE SNAPSHOT')).toBe(longContext);
    }
  );

  it('rejects case ids outside the base router dataset', () => {
    expect(() =>
      clientEvalCase({ ...context, baseRouter: 'frontier', caseId: exactCase.id })
    ).toThrow(ClientEvalError);
  });
});

describe('rollUpClientCases', () => {
  const profile = {
    id: 'p',
    owner_type: 'user' as const,
    owner_id: 'u',
    router: 'efficient' as const,
    entry_kind: 'client' as const,
    provider: 'lmstudio',
    model: 'm',
    variant: '',
    engine_identity: ENGINE,
    repetitions: 1,
    status: 'pending' as const,
    failure_reason: null,
    results: 0,
    accuracy: null,
    errors: 0,
    timeouts: 0,
    avg_cost_usd: null,
    p50_latency_ms: null,
    p95_latency_ms: null,
    route_summaries: [],
    upload_seq: 0,
    created_at: '',
    updated_at: '',
  };
  const failedCase = (caseId: string) => ({
    profile_id: 'p',
    case_id: caseId,
    rep: 0,
    route_key: 'implementation/feature_development',
    cost_usd: 0,
    duration_ms: 180_000,
    exit_code: null,
    timed_out: true,
    score: 0,
    grader_cost_usd: 0,
    uploaded_at: '',
    revision: 1,
    ran: false,
  });

  it('fails a profile only once every planned case failed', () => {
    expect(rollUpClientCases(profile, [failedCase('a')], 2)).toMatchObject({
      status: 'pending',
      timeouts: 1,
    });
    expect(rollUpClientCases(profile, [failedCase('a'), failedCase('b')], 2)).toMatchObject({
      status: 'failed',
      results: 2,
    });
    expect(
      rollUpClientCases(
        profile,
        [failedCase('a'), { ...failedCase('b'), timed_out: false, exit_code: 0, ran: true }],
        2
      )
    ).toMatchObject({ status: 'ready' });
    expect(
      rollUpClientCases(
        profile,
        [{ ...failedCase('a'), timed_out: false, exit_code: 0, ran: false }],
        2
      )
    ).toMatchObject({ status: 'pending', errors: 1 });
  });

  it('computes rounded accuracy, cost, and p50/p95 latencies', () => {
    const rows = Array.from({ length: 21 }, (_, i) => ({
      ...failedCase(`c${i}`),
      timed_out: false,
      exit_code: 0,
      ran: true,
      score: i < 7 ? 1 : 0,
      cost_usd: 0.00001234,
      duration_ms: (i + 1) * 100,
    }));
    expect(rollUpClientCases(profile, rows, 21)).toMatchObject({
      accuracy: 0.3333,
      avg_cost_usd: 0.00001234,
      p50_latency_ms: 1100,
      p95_latency_ms: 2000,
    });
  });
});
