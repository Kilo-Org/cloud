import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';
import { stsBinding } from './test-support/sts-bundle';
import {
  BENCHMARK_CONTAINER_BUDGET,
  BenchmarkSchedulerConfigResponseSchema,
  BenchmarkSchedulerSettingSchema,
  type BenchmarkSchedulerOverrides,
} from '@kilocode/auto-routing-contracts';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { app } from './index';
import { STS_ENV, stsBearer, stsOnlyFetch, warmStsVerifier } from './test-support/sts-request-auth';
import { dispatchScheduler } from './run';
import {
  SCHEDULER_SETTINGS_CACHE_MAX_ENTRIES,
  SCHEDULER_SETTINGS_CACHE_TTL_MS,
  getCachedSchedulerOverrides,
  getSchedulerOverrides,
  invalidateSchedulerOverridesCache,
  resolveSchedulerConfig,
  saveSchedulerOverrides,
  scheduleRunChunks,
} from './scheduler';

const NO_OVERRIDES: BenchmarkSchedulerOverrides = { slots: null, modelConcurrency: null };

/** The scheduler-config response as the previous web release parses it. */
const PreviousWebSchedulerConfigResponseSchema = z.object({
  settings: z.record(
    z.enum(['slots', 'modelConcurrency', 'providerConcurrency', 'unknownProviderConcurrency']),
    BenchmarkSchedulerSettingSchema
  ),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
});

describe('resolveSchedulerConfig', () => {
  it('prefers the admin override, then BENCHMARK_SCHEDULER_CONFIG, then the default', () => {
    const { config, settings } = resolveSchedulerConfig(
      '{"modelConcurrency":4,"providerConcurrency":20,"modelLimits":{"slow/model":1}}',
      { ...NO_OVERRIDES, modelConcurrency: 30 }
    );
    expect(settings).toEqual({
      slots: { effective: 250, source: 'default', override: null, fallback: 250 },
      modelConcurrency: { effective: 30, source: 'admin', override: 30, fallback: 4 },
    });
    expect(config).toEqual({
      slots: 250,
      modelConcurrency: 30,
      modelLimits: { 'slow/model': 1 },
      shares: {
        'efficient/platform': 2,
        'frontier/platform': 2,
        'efficient/user': 1,
        'frontier/user': 1,
      },
    });
  });

  it('defaults the per-model cap to 12', () => {
    expect(resolveSchedulerConfig(undefined, NO_OVERRIDES).settings.modelConcurrency).toEqual({
      effective: 12,
      source: 'default',
      override: null,
      fallback: 12,
    });
  });
});

describe('scheduler settings (admin API, dispatch, real SQLite)', () => {
  let directory: string;
  let sqlite: DatabaseSync;
  let db: D1Database;
  let sqlStatements: string[];
  const queueSend = vi.fn();
  let envConfig: string;

  const env = () =>
    ({
      ...STS_ENV,
      INTERNAL_API_SECRET_PROD: { get: async () => 'bench-token' },
      STS: stsBinding({ INTERNAL_API_SECRET: 'bench-token' }),
      BENCH_DB: db,
      BENCH_QUEUE: { send: queueSend },
      BENCHMARK_SCHEDULER_CONFIG: envConfig,
    }) as unknown as Env;

  const request = async (init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (headers.get('authorization') === 'Bearer bench-token') {
      headers.set(
        'authorization',
        `Bearer ${await stsBearer(init.method ?? 'GET', '/admin/scheduler-config')}`
      );
    }
    return app.request(
      'https://bench.example.com/admin/scheduler-config',
      { ...init, headers },
      env()
    );
  };

  const put = (body: unknown) =>
    request({
      method: 'PUT',
      headers: {
        authorization: 'Bearer bench-token',
        'content-type': 'application/json',
        'x-updated-by': 'admin@example.com',
      },
      body: JSON.stringify(body),
    });

  const get = async () => {
    const response = await request({ headers: { authorization: 'Bearer bench-token' } });
    expect(response.status).toBe(200);
    return BenchmarkSchedulerConfigResponseSchema.parse(await response.json());
  };

  const queuedModels = () =>
    sqlite
      .prepare("SELECT model FROM scheduler_chunks WHERE status = 'queued'")
      .all()
      .map(row => row.model);

  async function scheduleOneModel(chunks: number) {
    sqlite
      .prepare(`
      INSERT INTO benchmark_runs (
        id, router, kind, purpose, status, started_at,
        min_accuracy, switch_cost_factor, max_concurrency, repetitions, engine_identity,
        admission_marker
      ) VALUES ('run', 'efficient', 'decider', 'platform', 'running', ?, 0.7, 3, 4, 1,
        'settings-test', ?)
    `)
      // A claimable run must carry the post-cutover admission marker; without it the lane
      // heads are fenced and nothing is claimed.
      .run(new Date().toISOString(), crypto.randomUUID());
    await scheduleRunChunks(db, {
      runId: 'run',
      entries: [{ model: 'deep/model', variant: '' }],
      repetitions: 1,
      caseIds: Array.from({ length: chunks }, (_, index) => `case-${index}`),
      chunkSize: 1,
    });
  }

  beforeEach(async () => {
    vi.stubGlobal('fetch', stsOnlyFetch);
    await warmStsVerifier();
    directory = mkdtempSync(join(tmpdir(), 'benchmark-scheduler-settings-'));
    sqlite = new DatabaseSync(join(directory, 'scheduler.sqlite'));
    applyBenchmarkMigrations(sqlite);
    const baseDb = sqliteD1(sqlite);
    sqlStatements = [];
    db = {
      prepare(sql: string) {
        sqlStatements.push(sql);
        return baseDb.prepare(sql);
      },
      batch(statements: D1PreparedStatement[]) {
        return baseDb.batch(statements);
      },
      exec(sql: string) {
        return baseDb.exec(sql);
      },
    } as D1Database;
    invalidateSchedulerOverridesCache();
    envConfig = '{}';
    queueSend.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    sqlite.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    rmSync(directory, { recursive: true, force: true });
  });

  const settingsSelects = () =>
    sqlStatements.filter(sql => /^\s*SELECT[\s\S]*FROM\s+scheduler_settings/i.test(sql)).length;

  function bindToDb(): D1Database {
    return {
      prepare: (sql: string) => db.prepare(sql),
      batch: (statements: D1PreparedStatement[]) => db.batch(statements),
      exec: (sql: string) => db.exec(sql),
    } as D1Database;
  }

  it('stores an admin override that survives reads and clears back to the env value', async () => {
    envConfig = '{"modelConcurrency":4}';
    expect((await get()).settings.modelConcurrency).toEqual({
      effective: 4,
      source: 'env',
      override: null,
      fallback: 4,
    });

    const saved = await put({ modelConcurrency: 12, slots: 100 });
    expect(saved.status).toBe(200);
    const afterSave = await get();
    expect(afterSave.settings.modelConcurrency).toEqual({
      effective: 12,
      source: 'admin',
      override: 12,
      fallback: 4,
    });
    expect(afterSave.settings.slots).toMatchObject({ effective: 100, source: 'admin' });
    expect(afterSave.updatedBy).toBe('admin@example.com');
    expect(afterSave.updatedAt).not.toBeNull();

    expect((await put({})).status).toBe(200);
    const cleared = await get();
    expect(cleared.settings.modelConcurrency).toMatchObject({ effective: 4, source: 'env' });
    expect(cleared.settings.slots).toMatchObject({ effective: 250, source: 'default' });
  });

  it.each([
    ['below 1', { modelConcurrency: 0 }],
    ['non-integer', { modelConcurrency: 1.5 }],
    ['above the container budget', { slots: BENCHMARK_CONTAINER_BUDGET + 1 }],
    ['a numeric string', { slots: '3' }],
    ['an unknown setting', { modelConcurency: 12 }],
    ['an invalid retired provider limit', { providerConcurrency: 0 }],
  ])('rejects %s without changing the stored overrides', async (_label, body) => {
    expect((await put({ modelConcurrency: 8 })).status).toBe(200);
    const response = await put(body);
    expect(response.status).toBe(400);
    expect((await getSchedulerOverrides(db)).overrides).toEqual({
      ...NO_OVERRIDES,
      modelConcurrency: 8,
    });
  });

  it('saves a previous web release body with the retired provider limits, ignoring them', async () => {
    const saved = await put({
      slots: 200,
      modelConcurrency: 24,
      providerConcurrency: 48,
      unknownProviderConcurrency: null,
    });
    expect(saved.status).toBe(200);
    expect((await getSchedulerOverrides(db)).overrides).toEqual({
      slots: 200,
      modelConcurrency: 24,
    });

    const retired = {
      effective: BENCHMARK_CONTAINER_BUDGET,
      source: 'default',
      override: null,
      fallback: BENCHMARK_CONTAINER_BUDGET,
    };
    const read = await request({ headers: { authorization: 'Bearer bench-token' } });
    for (const response of [saved, read]) {
      const previousWeb = PreviousWebSchedulerConfigResponseSchema.parse(await response.json());
      expect(previousWeb.settings).toEqual({
        slots: { effective: 200, source: 'admin', override: 200, fallback: 250 },
        modelConcurrency: { effective: 24, source: 'admin', override: 24, fallback: 12 },
        providerConcurrency: retired,
        unknownProviderConcurrency: retired,
      });
    }
    expect(Object.keys((await get()).settings)).toEqual(['slots', 'modelConcurrency']);
  });

  it('claims up to 12 chunks of one model per dispatch under the default cap', async () => {
    await scheduleOneModel(20);
    await dispatchScheduler(env());
    expect(queuedModels()).toEqual(Array(12).fill('deep/model'));
    expect(queueSend).toHaveBeenCalledTimes(12);
  });

  it('applies a raised admin model cap on the next dispatch without an env change', async () => {
    envConfig = '{"modelConcurrency":4}';
    await scheduleOneModel(20);
    await dispatchScheduler(env());
    expect(queuedModels()).toHaveLength(4);

    expect((await put({ modelConcurrency: 12 })).status).toBe(200);
    await dispatchScheduler(env());
    expect(queuedModels()).toEqual(Array(12).fill('deep/model'));
  });

  it('reuses a cached scheduler settings read across dispatches and refreshes after the TTL', async () => {
    await scheduleOneModel(1);
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    sqlStatements = [];

    await dispatchScheduler(env());
    await dispatchScheduler(env());
    expect(settingsSelects()).toBe(1);

    nowSpy.mockReturnValue(baseNow + SCHEDULER_SETTINGS_CACHE_TTL_MS + 1);
    await dispatchScheduler(env());
    expect(settingsSelects()).toBe(2);
  });

  it('invalidates cached settings on a local save so the next dispatch is fresh', async () => {
    await saveSchedulerOverrides(db, { slots: 100, modelConcurrency: 2 }, 'admin');
    expect((await getCachedSchedulerOverrides(db)).overrides).toEqual({
      slots: 100,
      modelConcurrency: 2,
    });

    await saveSchedulerOverrides(db, { slots: 200, modelConcurrency: 4 }, 'admin');
    expect((await getCachedSchedulerOverrides(db)).overrides).toEqual({
      slots: 200,
      modelConcurrency: 4,
    });
  });

  it('keeps the admin settings read live while dispatches use the cache', async () => {
    await saveSchedulerOverrides(db, { slots: 100, modelConcurrency: 2 }, 'admin');
    await getCachedSchedulerOverrides(db);
    sqlite.prepare('UPDATE scheduler_settings SET slots = 150 WHERE id = 1').run();
    const read = await get();
    expect(read.settings.slots).toMatchObject({ effective: 150, source: 'admin' });
  });

  it('expires cached settings after the TTL and keeps bindings isolated', async () => {
    await saveSchedulerOverrides(db, { slots: 100, modelConcurrency: 2 }, 'admin');
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    sqlStatements = [];

    expect((await getCachedSchedulerOverrides(db)).overrides.slots).toBe(100);
    expect(settingsSelects()).toBe(1);
    sqlite.prepare('UPDATE scheduler_settings SET slots = 140 WHERE id = 1').run();
    expect((await getCachedSchedulerOverrides(db)).overrides.slots).toBe(100);
    expect(settingsSelects()).toBe(1);

    const otherBinding = bindToDb();
    expect((await getCachedSchedulerOverrides(otherBinding)).overrides.slots).toBe(140);
    expect(settingsSelects()).toBe(2);

    nowSpy.mockReturnValue(now + SCHEDULER_SETTINGS_CACHE_TTL_MS + 1);
    expect((await getCachedSchedulerOverrides(db)).overrides.slots).toBe(140);
    expect(settingsSelects()).toBe(3);
  });

  it('bounds the settings cache with eviction', async () => {
    await saveSchedulerOverrides(db, { slots: 100, modelConcurrency: 2 }, 'admin');
    const bindings = Array.from({ length: SCHEDULER_SETTINGS_CACHE_MAX_ENTRIES + 1 }, () =>
      bindToDb()
    );
    sqlStatements = [];
    for (const binding of bindings) await getCachedSchedulerOverrides(binding);
    const readsBefore = settingsSelects();
    await getCachedSchedulerOverrides(bindings[0]!);
    expect(settingsSelects()).toBe(readsBefore + 1);
  });

  it('does not cache failed settings reads', async () => {
    let fail = true;
    const failingBinding = {
      prepare(sql: string) {
        if (fail && /FROM\s+scheduler_settings/i.test(sql)) {
          fail = false;
          return {
            first: async () => {
              throw new Error('settings read failed');
            },
          } as unknown as D1PreparedStatement;
        }
        return db.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => db.batch(statements),
      exec: (sql: string) => db.exec(sql),
    } as D1Database;
    sqlStatements = [];

    await expect(getCachedSchedulerOverrides(failingBinding)).rejects.toThrow(
      'settings read failed'
    );
    expect((await getCachedSchedulerOverrides(failingBinding)).overrides).toEqual(NO_OVERRIDES);
    expect((await getCachedSchedulerOverrides(failingBinding)).overrides).toEqual(NO_OVERRIDES);
    expect(settingsSelects()).toBe(1);
  });

  it('prevents an in-flight settings read from restoring invalidated data', async () => {
    const deferred = Promise.withResolvers<{
      slots: number | null;
      model_concurrency: number | null;
      updated_at: string;
      updated_by: string | null;
    }>();
    let firstRead = true;
    const racingBinding = {
      prepare(sql: string) {
        if (firstRead && /FROM\s+scheduler_settings/i.test(sql)) {
          firstRead = false;
          return {
            first: () => deferred.promise,
          } as unknown as D1PreparedStatement;
        }
        return db.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => db.batch(statements),
      exec: (sql: string) => db.exec(sql),
    } as D1Database;

    const pending = getCachedSchedulerOverrides(racingBinding);
    await Promise.resolve();
    invalidateSchedulerOverridesCache(racingBinding);
    deferred.resolve({
      slots: 10,
      model_concurrency: 2,
      updated_at: '2026-01-01T00:00:00.000Z',
      updated_by: 'old',
    });
    expect((await pending).overrides).toEqual({ slots: 10, modelConcurrency: 2 });

    const fresh = await getCachedSchedulerOverrides(racingBinding);
    expect(fresh.overrides).toEqual(NO_OVERRIDES);
  });
});
