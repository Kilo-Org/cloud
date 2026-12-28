import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BenchmarkConfig } from '@kilocode/auto-routing-contracts';
import { BenchmarkModelCatalogSchema } from './platform-models';
import {
  classifyPlatformPublishHold,
  continueDailyReconcile,
  dailyReconcileSubscriptions,
  loadSubscriptionSnapshot,
  mapSubscriptionStatuses,
  platformSubscriptionPublishHold,
  PLATFORM_SUBSCRIPTION_OWNER,
  readPlatformSubscriptionPublishHold,
  servingSubscriptionSnapshot,
  snapshotPairs,
  syncSubscriptionSnapshot,
  type PlatformSubscriptionOwner,
  type SubscriptionOwner,
  type SubscriptionSnapshot,
} from './subscriptions';

vi.mock('./run', () => ({ computeEngineIdentity: () => 'engine' }));
vi.mock('./config', () => ({ getBenchmarkConfig: vi.fn() }));
vi.mock('./executable-models', () => ({ fetchExecutableBenchmarkModelCatalog: vi.fn() }));
vi.mock('./db', () => ({
  exactPairKey: (model: string, variant: string | null) => `${model}:${variant ?? ''}`,
  listReadyCurrentProfilesForEntries: vi.fn(),
}));
import { getBenchmarkConfig } from './config';
import { fetchExecutableBenchmarkModelCatalog } from './executable-models';
import { listReadyCurrentProfilesForEntries } from './db';

const config = {
  router: 'efficient',
  minAccuracy: 0.7,
  accuracyNoiseBand: 0.05,
  productionTokenProfile: null,
  switchHorizonTurns: null,
  deciderModels: [{ id: '~vendor/latest' }],
} as unknown as BenchmarkConfig;
const platformOwner = PLATFORM_SUBSCRIPTION_OWNER;
const legacyOwner: SubscriptionOwner = { ownerType: 'user', ownerId: 'legacy-owner' };
const legacyOrgOwner: SubscriptionOwner = { ownerType: 'org', ownerId: 'legacy-org' };
const pool = [{ model: '~vendor/latest' }];
function catalog(target: string) {
  return BenchmarkModelCatalogSchema.parse({
    data: [{ id: '~vendor/latest', alias_target: target }, { id: target }],
  });
}
let sqlite: DatabaseSync;
let env: Env;
let afterOwnerRowRead: (() => Promise<void>) | undefined;
let afterOwnerSnapshotWrite: (() => Promise<void>) | undefined;
let beforeOwnerSnapshotWrite: (() => Promise<void>) | undefined;
let ownerRowReads: string[];
let ownerEnumerations: number;
let batchLock: Promise<void>;
let writes: { sql: string; changes: number }[];
function d1(db: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const bound = (params: unknown[]) => ({
        async first() {
          if (
            sql.includes('snapshot FROM benchmark_subscriptions') &&
            sql.includes('WHERE router = ? AND owner_type = ? AND owner_id = ?') &&
            params[1] !== 'platform'
          ) {
            ownerRowReads.push(String(params[2]));
          }
          const row = db.prepare(sql).get(...(params as never[])) ?? null;
          if (
            sql.includes('snapshot FROM benchmark_subscriptions') &&
            sql.includes('WHERE router = ? AND owner_type = ? AND owner_id = ?') &&
            afterOwnerRowRead
          ) {
            const callback = afterOwnerRowRead;
            afterOwnerRowRead = undefined;
            await callback();
          }
          return row;
        },
        async all() {
          if (sql.includes("owner_type != 'platform'")) ownerEnumerations += 1;
          const results = db.prepare(sql).all(...(params as never[]));
          return { results };
        },
        async run() {
          if (sql.startsWith('UPDATE benchmark_subscriptions') && beforeOwnerSnapshotWrite) {
            const callback = beforeOwnerSnapshotWrite;
            beforeOwnerSnapshotWrite = undefined;
            await callback();
          }
          const changes = Number(db.prepare(sql).run(...(params as never[])).changes);
          writes.push({ sql, changes });
          if (sql.startsWith('UPDATE benchmark_subscriptions') && afterOwnerSnapshotWrite) {
            const callback = afterOwnerSnapshotWrite;
            afterOwnerSnapshotWrite = undefined;
            await callback();
          }
          return { meta: { changes } };
        },
        bind(...values: unknown[]) {
          return bound(values);
        },
      });
      return bound([]);
    },
    async batch(statements: D1PreparedStatement[]) {
      const previous = batchLock;
      let release!: () => void;
      batchLock = new Promise<void>(resolve => {
        release = resolve;
      });
      await previous;
      db.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally {
        release();
      }
    },
  } as unknown as D1Database;
}
function ready(model: string) {
  sqlite
    .prepare("UPDATE benchmark_profiles SET status = 'ready', run_id = ? WHERE model = ?")
    .run(`run-${model}`, model);
}
function seedDeciderModels(models: readonly string[], router = 'efficient') {
  sqlite.prepare('DELETE FROM config_decider_models WHERE router = ?').run(router);
  for (const model of models)
    sqlite
      .prepare('INSERT INTO config_decider_models (router, model) VALUES (?, ?)')
      .run(router, model);
}
function persistLegacy(
  owner: SubscriptionOwner,
  entries: SubscriptionSnapshot,
  previousEntries: SubscriptionSnapshot = [],
  revision = crypto.randomUUID(),
  updatedAt = '2026-06-01T00:00:00.000Z'
) {
  sqlite
    .prepare(
      `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
       VALUES ('efficient', ?, ?, ?, ?, ?)`
    )
    .run(
      owner.ownerType,
      owner.ownerId,
      revision,
      JSON.stringify({ entries, previousEntries }),
      updatedAt
    );
}
function insertReadyProfile(model: string, variant = '') {
  sqlite
    .prepare(
      `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions, status, run_id, requested_at, updated_at, platform_requested, user_requested)
       VALUES ('efficient', ?, ?, 'engine', 999, 'ready', ?, '2026-01-01', '2026-01-01', 0, 0)`
    )
    .run(model, variant, `run-${model}`);
}
beforeEach(() => {
  vi.clearAllMocks();
  afterOwnerRowRead = undefined;
  afterOwnerSnapshotWrite = undefined;
  beforeOwnerSnapshotWrite = undefined;
  ownerRowReads = [];
  ownerEnumerations = 0;
  batchLock = Promise.resolve();
  writes = [];
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE benchmark_subscriptions (router TEXT, owner_type TEXT, owner_id TEXT, revision TEXT, snapshot TEXT, updated_at TEXT, PRIMARY KEY(router, owner_type, owner_id));
    CREATE TABLE benchmark_daily_alias_sync (router TEXT PRIMARY KEY, day TEXT, attempts INTEGER, platform_status TEXT, platform_error TEXT, owner_cursor_type TEXT, owner_cursor_id TEXT, owner_pages INTEGER, owner_done INTEGER, updated_at TEXT);
    CREATE TABLE config_decider_models (router TEXT, model TEXT);
    CREATE TABLE benchmark_cutover (id INTEGER PRIMARY KEY, cutover_at TEXT NOT NULL);
    CREATE TABLE benchmark_profiles (router TEXT, model TEXT, variant TEXT, engine_identity TEXT, repetitions INTEGER, status TEXT, run_id TEXT, requested_at TEXT, updated_at TEXT, platform_requested INTEGER, user_requested INTEGER, PRIMARY KEY(router, model, variant, engine_identity, repetitions));
    CREATE TABLE benchmark_case_runs (engine_identity TEXT, model TEXT, variant TEXT, rep INTEGER, case_id TEXT, status TEXT, generation INTEGER, executor_run_id TEXT, executor_token TEXT, platform_covered INTEGER DEFAULT 0, result_usable INTEGER DEFAULT 0, cost_microdollars INTEGER, settlement_id TEXT, failure_reason TEXT, created_at TEXT, updated_at TEXT, started_at TEXT, settled_at TEXT, PRIMARY KEY(engine_identity, model, variant, rep, case_id));
    CREATE TABLE benchmark_case_payers (engine_identity TEXT, model TEXT, variant TEXT, rep INTEGER, case_id TEXT, payer_kind TEXT, payer_id TEXT, owner_type TEXT, owner_id TEXT, status TEXT, charged_microdollars INTEGER DEFAULT 0, settlement_id TEXT, release_id TEXT, created_at TEXT, updated_at TEXT, generation INTEGER DEFAULT 0, PRIMARY KEY(engine_identity, model, variant, rep, case_id, payer_kind, payer_id));
    CREATE TABLE paid_benchmark_request_cases (request_id TEXT, engine_identity TEXT, model TEXT, variant TEXT, rep INTEGER, case_id TEXT, status TEXT, covered_by_kilo INTEGER, reserved_microdollars INTEGER, charged_microdollars INTEGER, reason TEXT, updated_at TEXT, PRIMARY KEY(request_id, engine_identity, model, variant, rep, case_id));
    CREATE TABLE paid_benchmark_requests (id TEXT PRIMARY KEY, status TEXT, owner_type TEXT, owner_id TEXT);
    CREATE TABLE paid_benchmark_billing_outbox (seq INTEGER PRIMARY KEY, id TEXT, kind TEXT, request_id TEXT, amount_microdollars INTEGER, status TEXT);
  `);
  env = { BENCH_DB: d1(sqlite) } as Env;
  vi.mocked(getBenchmarkConfig).mockResolvedValue(config);
  vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/M'));
  vi.mocked(listReadyCurrentProfilesForEntries).mockImplementation(async (_db, _current, entries) =>
    entries.flatMap(entry => {
      const row = sqlite
        .prepare(
          "SELECT model, variant, run_id FROM benchmark_profiles WHERE model = ? AND variant = ? AND status = 'ready'"
        )
        .get(entry.model, entry.variant ?? '');
      return row ? [row as { model: string; variant: string; run_id: string }] : [];
    })
  );
});
afterEach(() => sqlite.close());

async function initialReady() {
  seedDeciderModels(pool.map(entry => entry.model));
  await syncSubscriptionSnapshot(env, config, platformOwner, pool);
  ready('vendor/M');
  return servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner);
}

describe('saved daily benchmark subscriptions', () => {
  it('normalizes stored snapshot pairs through the canonical benchmark pair schema', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
         VALUES ('efficient', 'platform', '', 'rev', ?, '2026-06-01T00:00:00.000Z')`
      )
      .run(
        JSON.stringify({
          entries: [
            {
              model: '~vendor/latest',
              pairs: [{ model: ' vendor/M ', variant: ' high ' }],
              servingPairs: [{ model: ' vendor/M ', variant: null }],
              resolutionError: null,
            },
          ],
          previousEntries: [],
        })
      );
    const snapshot = await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner);
    expect(snapshot[0].pairs).toEqual([{ model: 'vendor/M', variant: 'high' }]);
    expect(snapshot[0].servingPairs).toEqual([{ model: 'vendor/M', variant: null }]);
  });

  it('reads stored snapshot pairs that name a virtual auto model', async () => {
    sqlite
      .prepare(
        `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
         VALUES ('efficient', 'platform', '', 'rev', ?, '2026-06-01T00:00:00.000Z')`
      )
      .run(
        JSON.stringify({
          entries: [
            {
              model: 'kilo-auto/efficient',
              pairs: [{ model: 'kilo-auto/efficient', variant: null }],
              servingPairs: [{ model: 'kilo-auto/efficient', variant: 'high' }],
              resolutionError: null,
            },
          ],
          previousEntries: [],
        })
      );
    const snapshot = await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner);
    expect(snapshot).toEqual([
      {
        model: 'kilo-auto/efficient',
        pairs: [{ model: 'kilo-auto/efficient', variant: null }],
        servingPairs: [{ model: 'kilo-auto/efficient', variant: 'high' }],
        resolutionError: null,
      },
    ]);
  });

  it('does not create an empty subscription for the platform without a pool', async () => {
    expect(await syncSubscriptionSnapshot(env, config, platformOwner, [])).toEqual([]);
    expect(sqlite.prepare('SELECT * FROM benchmark_subscriptions').all()).toEqual([]);
    expect(fetchExecutableBenchmarkModelCatalog).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('rejects owner-scoped and non-canonical platform subscription writes at runtime', async () => {
    seedDeciderModels(pool.map(entry => entry.model));
    const nonCanonicalPlatformOwner = {
      ownerType: 'platform',
      ownerId: 'other',
    } as unknown as PlatformSubscriptionOwner;
    for (const owner of [
      legacyOwner as unknown as PlatformSubscriptionOwner,
      nonCanonicalPlatformOwner,
    ]) {
      await expect(syncSubscriptionSnapshot(env, config, owner, pool)).rejects.toThrow(
        /platform-owned/
      );
    }
    await expect(
      servingSubscriptionSnapshot(env.BENCH_DB, config, nonCanonicalPlatformOwner)
    ).rejects.toThrow(/platform-owned/);
    expect(sqlite.prepare('SELECT * FROM benchmark_subscriptions').all()).toEqual([]);
    expect(sqlite.prepare('SELECT * FROM benchmark_profiles').all()).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('updates the snapshot without admitting registry rows when admit is false', async () => {
    seedDeciderModels(pool.map(entry => entry.model));
    const snapshot = await syncSubscriptionSnapshot(env, config, platformOwner, pool, {
      admit: false,
    });
    expect(snapshot).not.toEqual([]);
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner)).toEqual(
      snapshot
    );
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM benchmark_profiles').get()).toEqual({
      count: 0,
    });
  });

  it('does not rewrite unchanged serving snapshots or already-admitted profiles', async () => {
    await initialReady();
    writes = [];
    await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner);
    expect(writes).toEqual([]);
    await syncSubscriptionSnapshot(env, config, platformOwner, pool);
    expect(writes.every(write => write.changes === 0)).toBe(true);
    expect(writes.some(write => write.sql.includes('UPDATE benchmark_subscriptions'))).toBe(false);
  });

  it.each(['~vendor/latest', 'vendor/M'])(
    'serves the initially ready subset for %s and adds later-ready variants',
    async model => {
      seedDeciderModels([model]);
      vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(
        BenchmarkModelCatalogSchema.parse({
          data: [
            { id: '~vendor/latest', alias_target: 'vendor/M' },
            {
              id: 'vendor/M',
              opencode: {
                variants: {
                  low: { reasoning: { effort: 'low' } },
                  high: { reasoning: { effort: 'high' } },
                },
              },
            },
          ],
        })
      );
      await syncSubscriptionSnapshot(env, config, platformOwner, [{ model }]);
      sqlite
        .prepare(
          "UPDATE benchmark_profiles SET status = 'ready', run_id = 'run-low' WHERE variant = 'low'"
        )
        .run();
      sqlite
        .prepare("UPDATE benchmark_profiles SET status = 'failed' WHERE variant = 'high'")
        .run();
      expect(
        snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
      ).toEqual([{ model: 'vendor/M', variant: 'low' }]);
      ready('vendor/M');
      expect(
        snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
      ).toEqual([
        { model: 'vendor/M', variant: 'low' },
        { model: 'vendor/M', variant: 'high' },
      ]);
    }
  );

  it('repairs unresolved first subscriptions only on explicit re-registration', async () => {
    seedDeciderModels(pool.map(entry => entry.model));
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(
      BenchmarkModelCatalogSchema.parse({ data: [] })
    );
    const unresolved = await syncSubscriptionSnapshot(env, config, platformOwner, pool);
    expect(unresolved[0].pairs).toEqual([]);
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));
    expect(await syncSubscriptionSnapshot(env, config, platformOwner, pool)).toEqual(unresolved);
    expect(fetchExecutableBenchmarkModelCatalog).toHaveBeenCalledTimes(1);
    const repaired = await syncSubscriptionSnapshot(env, config, platformOwner, pool, {
      retryUnresolved: true,
    });
    expect(snapshotPairs(repaired)).toEqual([{ model: 'vendor/N', variant: null }]);
    expect(repaired[0].resolutionError).toBeNull();
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/M'));
    expect(
      snapshotPairs(
        await syncSubscriptionSnapshot(env, config, platformOwner, pool, { retryUnresolved: true })
      )
    ).toEqual([{ model: 'vendor/N', variant: null }]);
  });

  it('keeps the saved concrete target on ordinary reads and full-pool synchronization', async () => {
    await initialReady();
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));
    const snapshot = await syncSubscriptionSnapshot(env, config, platformOwner, pool);
    expect(snapshotPairs(snapshot)).toEqual([{ model: 'vendor/M', variant: null }]);
    expect(
      snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
    ).toEqual([{ model: 'vendor/M', variant: null }]);
    expect(fetchExecutableBenchmarkModelCatalog).toHaveBeenCalledTimes(1);
    expect(
      mapSubscriptionStatuses(snapshot, [
        { entry: { model: 'vendor/M', variant: null }, status: 'ready', failureReason: null },
      ])
    ).toEqual([
      { entry: { model: '~vendor/latest', variant: null }, status: 'ready', failureReason: null },
    ]);
  });

  it('does not remeasure unchanged daily targets or charge a request ledger', async () => {
    await initialReady();
    await dailyReconcileSubscriptions(env, 'efficient');
    expect(sqlite.prepare('SELECT model, status, run_id FROM benchmark_profiles').all()).toEqual([
      { model: 'vendor/M', status: 'ready', run_id: 'run-vendor/M' },
    ]);
  });

  it('reuses the exact ready target on a daily retarget without duplicating registry rows', async () => {
    await initialReady();
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));
    await dailyReconcileSubscriptions(env, 'efficient');
    ready('vendor/N');
    expect(
      snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
    ).toEqual([{ model: 'vendor/N', variant: null }]);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM benchmark_profiles').get()).toEqual({
      count: 2,
    });
    expect(
      sqlite.prepare("SELECT status, run_id FROM benchmark_profiles WHERE model = 'vendor/N'").get()
    ).toEqual({ status: 'ready', run_id: 'run-vendor/N' });
  });

  it('retains the previous serving target until every replacement pair is ready, including failures', async () => {
    await initialReady();
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));
    await dailyReconcileSubscriptions(env, 'efficient');
    expect(
      snapshotPairs(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner))
    ).toEqual([{ model: 'vendor/N', variant: null }]);
    expect(
      snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
    ).toEqual([{ model: 'vendor/M', variant: null }]);
    sqlite
      .prepare("UPDATE benchmark_profiles SET status = 'failed' WHERE model = 'vendor/N'")
      .run();
    expect(
      snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
    ).toEqual([{ model: 'vendor/M', variant: null }]);
    ready('vendor/N');
    expect(
      snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
    ).toEqual([{ model: 'vendor/N', variant: null }]);
  });

  it('preserves the previous table target on resolution failure', async () => {
    await initialReady();
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(
      BenchmarkModelCatalogSchema.parse({ data: [] })
    );
    await dailyReconcileSubscriptions(env, 'efficient');
    const snapshot = await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner);
    expect(snapshot[0].resolutionError).toMatch(/unavailable/);
    expect(snapshotPairs(snapshot, true)).toEqual([{ model: 'vendor/M', variant: null }]);
  });

  it('does not follow removed aliases and resolves a re-added subscription fresh', async () => {
    await initialReady();
    seedDeciderModels([]);
    await syncSubscriptionSnapshot(env, config, platformOwner, []);
    seedDeciderModels(pool.map(entry => entry.model));
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));
    await dailyReconcileSubscriptions(env, 'efficient');
    const snapshot = await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner);
    expect(snapshotPairs(snapshot)).toEqual([{ model: 'vendor/N', variant: null }]);
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM benchmark_profiles WHERE model = 'vendor/N'")
        .get()
    ).toEqual({ count: 1 });
    const readded = await syncSubscriptionSnapshot(env, config, platformOwner, pool);
    expect(snapshotPairs(readded)).toEqual([{ model: 'vendor/N', variant: null }]);
    expect(snapshotPairs(readded, true)).toEqual([]);
  });

  it('uses a prior pool snapshot only on an explicit compensating restore', async () => {
    await initialReady();
    seedDeciderModels([]);
    await syncSubscriptionSnapshot(env, config, platformOwner, []);
    seedDeciderModels(pool.map(entry => entry.model));
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));
    const restored = await syncSubscriptionSnapshot(env, config, platformOwner, pool, {
      restorePrevious: true,
    });
    expect(snapshotPairs(restored, true)).toEqual([{ model: 'vendor/M', variant: null }]);
    expect(fetchExecutableBenchmarkModelCatalog).toHaveBeenCalledTimes(1);
  });

  it('logs a stable platform sync failure without touching legacy owner rows', async () => {
    await initialReady();
    seedDeciderModels([]);
    const legacySnapshot: SubscriptionSnapshot = [
      {
        model: '~vendor/legacy',
        pairs: [{ model: 'legacy/target', variant: null }],
        servingPairs: [{ model: 'legacy/target', variant: null }],
        resolutionError: null,
      },
    ];
    persistLegacy(legacyOwner, legacySnapshot, [], 'legacy-rev', '2026-01-01');
    sqlite
      .prepare("UPDATE benchmark_subscriptions SET snapshot = ? WHERE owner_type = 'platform'")
      .run('{"entries":"invalid"}');
    ownerRowReads = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));
    const result = await dailyReconcileSubscriptions(env, 'efficient');
    expect(result.platform.status).toBe('pending');
    expect(result.platform.attempts).toBe(1);
    expect(result.owners).toEqual({ status: 'ok', reconciled: 0, pages: 0 });
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'benchmark_subscription_daily_failed',
        category: 'platform_sync',
        router: 'efficient',
      })
    );
    expect(ownerRowReads).toEqual([]);
    expect(
      sqlite
        .prepare(
          "SELECT snapshot, revision, updated_at FROM benchmark_subscriptions WHERE owner_type = 'user'"
        )
        .get()
    ).toEqual({
      snapshot: JSON.stringify({ entries: legacySnapshot, previousEntries: [] }),
      revision: 'legacy-rev',
      updated_at: '2026-01-01',
    });
    warn.mockRestore();
  });

  it('bounds daily CAS retries and logs only a stable failure category', async () => {
    await initialReady();
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));
    let attempts = 0;
    const conflict = async () => {
      attempts++;
      sqlite
        .prepare("UPDATE benchmark_subscriptions SET revision = ? WHERE owner_type = 'platform'")
        .run(`concurrent-${attempts}`);
      beforeOwnerSnapshotWrite = conflict;
    };
    beforeOwnerSnapshotWrite = conflict;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await dailyReconcileSubscriptions(env, 'efficient');
    expect(attempts).toBe(4);
    expect(result.platform).toEqual({
      status: 'pending',
      attempts: 1,
      error: 'Benchmark subscriptions changed concurrently; retry the request.',
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({
        event: 'benchmark_subscription_daily_failed',
        category: 'platform_sync',
        router: 'efficient',
      })
    );
    expect(
      snapshotPairs(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner))
    ).toEqual([{ model: 'vendor/M', variant: null }]);
    warn.mockRestore();
  });

  it('fences an unchanged snapshot read against concurrent removal', async () => {
    await initialReady();
    afterOwnerRowRead = async () => {
      sqlite
        .prepare(
          "UPDATE benchmark_subscriptions SET snapshot = ?, revision = ? WHERE owner_type = 'platform'"
        )
        .run(JSON.stringify({ entries: [], previousEntries: [] }), 'concurrent-removal');
    };
    await expect(servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner)).rejects.toThrow(
      'changed during table assembly'
    );
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner)).toEqual([]);
  });

  it('waits for all variants of the replacement before serving any of them', async () => {
    await initialReady();
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(
      BenchmarkModelCatalogSchema.parse({
        data: [
          { id: '~vendor/latest', alias_target: 'vendor/N' },
          {
            id: 'vendor/N',
            opencode: {
              variants: {
                low: { reasoning: { effort: 'low' } },
                high: { reasoning: { effort: 'high' } },
              },
            },
          },
        ],
      })
    );
    await dailyReconcileSubscriptions(env, 'efficient');
    sqlite
      .prepare(
        "UPDATE benchmark_profiles SET status = 'ready', run_id = 'run-N-low' WHERE model = 'vendor/N' AND variant = 'low'"
      )
      .run();
    expect(
      snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
    ).toEqual([{ model: 'vendor/M', variant: null }]);
    ready('vendor/N');
    expect(
      snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
    ).toEqual([
      { model: 'vendor/N', variant: 'low' },
      { model: 'vendor/N', variant: 'high' },
    ]);
  });

  it('retries a failed daily resolution on a later tick the same day', async () => {
    await initialReady();
    const previous = await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner);
    vi.mocked(fetchExecutableBenchmarkModelCatalog)
      .mockRejectedValueOnce(new Error('Catalog unavailable'))
      .mockResolvedValue(catalog('vendor/N'));
    const failed = await dailyReconcileSubscriptions(env, 'efficient');
    expect(failed.platform).toEqual({
      status: 'pending',
      attempts: 1,
      error: 'Catalog unavailable',
    });
    expect(failed.owners).toEqual({ status: 'ok', reconciled: 0, pages: 0 });
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner)).toEqual(
      previous
    );
    expect(
      snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
    ).toEqual([{ model: 'vendor/M', variant: null }]);

    const retried = await continueDailyReconcile(env, 'efficient');
    expect(retried?.platform.status).toBe('ok');
    expect(retried?.owners).toEqual({ status: 'ok', reconciled: 0, pages: 0 });
    expect(
      snapshotPairs(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner))
    ).toEqual([{ model: 'vendor/N', variant: null }]);
    expect(await continueDailyReconcile(env, 'efficient')).toBeNull();
  });

  it('stops retrying a daily resolution that failed all day', async () => {
    await initialReady();
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockRejectedValue(
      new Error('Catalog unavailable')
    );
    const now = new Date('2026-11-20T05:00:00.000Z');
    let result = await dailyReconcileSubscriptions(env, 'efficient', { now });
    for (let tick = 0; tick < 40 && result.platform.status === 'pending'; tick++) {
      const next = await continueDailyReconcile(env, 'efficient', { now });
      if (!next) break;
      result = next;
    }
    expect(result.platform.status).toBe('failed');
    expect(result.owners).toEqual({ status: 'ok', reconciled: 0, pages: 0 });
    expect(
      sqlite.prepare('SELECT attempts, owner_done FROM benchmark_daily_alias_sync').get()
    ).toEqual({ attempts: 30, owner_done: 1 });
    expect(await continueDailyReconcile(env, 'efficient', { now })).toBeNull();
  });

  it('does not reconcile a new day before its daily run', async () => {
    await initialReady();
    await dailyReconcileSubscriptions(env, 'efficient', {
      now: new Date('2026-11-19T05:00:00.000Z'),
    });
    expect(
      await continueDailyReconcile(env, 'efficient', { now: new Date('2026-11-20T00:10:00.000Z') })
    ).toBeNull();
  });

  it('re-resolves the frontier platform snapshot as well as the efficient one', async () => {
    const frontierConfig = { ...config, router: 'frontier' as const };
    vi.mocked(getBenchmarkConfig).mockImplementation(async (_db, router) =>
      router === 'frontier' ? frontierConfig : config
    );
    seedDeciderModels(
      pool.map(entry => entry.model),
      'frontier'
    );
    await syncSubscriptionSnapshot(env, frontierConfig, platformOwner, pool);
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));
    const result = await dailyReconcileSubscriptions(env, 'frontier');
    expect(result.platform.status).toBe('ok');
    expect(result.owners).toEqual({ status: 'ok', reconciled: 0, pages: 0 });
    expect(
      snapshotPairs(await loadSubscriptionSnapshot(env.BENCH_DB, 'frontier', platformOwner))
    ).toEqual([{ model: 'vendor/N', variant: null }]);
  });

  it('reconciles only the platform snapshot and leaves legacy owner rows untouched', async () => {
    seedDeciderModels(pool.map(entry => entry.model));
    const legacySnapshot: SubscriptionSnapshot = [
      {
        model: '~vendor/legacy',
        pairs: [{ model: 'legacy/target', variant: null }],
        servingPairs: [{ model: 'legacy/target', variant: null }],
        resolutionError: null,
      },
    ];
    persistLegacy(legacyOwner, legacySnapshot, [], 'user-rev', '2026-01-02');
    persistLegacy(legacyOrgOwner, legacySnapshot, [], 'org-rev', '2026-01-03');
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));

    const result = await dailyReconcileSubscriptions(env, 'efficient');
    expect(result.platform.status).toBe('ok');
    expect(result.owners).toEqual({ status: 'ok', reconciled: 0, pages: 0 });
    expect(ownerEnumerations).toBe(0);
    expect(ownerRowReads).toEqual([]);
    expect(
      sqlite
        .prepare(
          "SELECT snapshot, revision, updated_at FROM benchmark_subscriptions WHERE owner_type = 'user'"
        )
        .get()
    ).toEqual({
      snapshot: JSON.stringify({ entries: legacySnapshot, previousEntries: [] }),
      revision: 'user-rev',
      updated_at: '2026-01-02',
    });
    expect(
      sqlite
        .prepare(
          "SELECT snapshot, revision, updated_at FROM benchmark_subscriptions WHERE owner_type = 'org'"
        )
        .get()
    ).toEqual({
      snapshot: JSON.stringify({ entries: legacySnapshot, previousEntries: [] }),
      revision: 'org-rev',
      updated_at: '2026-01-03',
    });
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM benchmark_profiles WHERE model = 'legacy/target'")
        .get()
    ).toEqual({ count: 0 });
    expect(
      snapshotPairs(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner))
    ).toEqual([{ model: 'vendor/N', variant: null }]);
    expect(sqlite.prepare('SELECT owner_done FROM benchmark_daily_alias_sync').get()).toEqual({
      owner_done: 1,
    });
  });

  it('settles once the platform step is done even with an in-flight legacy owner cursor', async () => {
    await initialReady();
    const now = new Date('2026-11-20T05:00:00.000Z');
    const first = await dailyReconcileSubscriptions(env, 'efficient', { now });
    expect(first.platform.status).toBe('ok');
    expect(first.owners).toEqual({ status: 'ok', reconciled: 0, pages: 0 });
    expect(
      sqlite.prepare('SELECT attempts, owner_done FROM benchmark_daily_alias_sync').get()
    ).toEqual({ attempts: 0, owner_done: 1 });
    // A row left by an earlier deployment may still carry an unfinished owner cursor.
    sqlite
      .prepare(
        "UPDATE benchmark_daily_alias_sync SET owner_done = 0, owner_pages = 0, owner_cursor_type = 'user', owner_cursor_id = 'legacy'"
      )
      .run();
    writes = [];
    expect(await continueDailyReconcile(env, 'efficient', { now })).toBeNull();
    expect(
      sqlite.prepare('SELECT attempts, owner_done FROM benchmark_daily_alias_sync').get()
    ).toEqual({ attempts: 0, owner_done: 1 });
    expect(writes).toEqual([
      expect.objectContaining({
        sql: expect.stringContaining('UPDATE benchmark_daily_alias_sync'),
      }),
    ]);
    writes = [];
    expect(await continueDailyReconcile(env, 'efficient', { now })).toBeNull();
    expect(writes).toEqual([]);

    // A settled failed row left by an earlier deployment also settles owner_done once.
    sqlite
      .prepare(
        "UPDATE benchmark_daily_alias_sync SET attempts = 30, platform_status = 'failed', platform_error = 'Catalog unavailable', owner_done = 0"
      )
      .run();
    expect(await continueDailyReconcile(env, 'efficient', { now })).toBeNull();
    expect(
      sqlite
        .prepare(
          'SELECT attempts, platform_status, platform_error, owner_done FROM benchmark_daily_alias_sync'
        )
        .get()
    ).toEqual({
      attempts: 30,
      platform_status: 'failed',
      platform_error: 'Catalog unavailable',
      owner_done: 1,
    });
  });

  it('reads legacy owner serving pairs in memory without writing the legacy row', async () => {
    const legacySnapshot: SubscriptionSnapshot = [
      {
        model: '~vendor/latest',
        pairs: [{ model: 'vendor/M', variant: null }],
        servingPairs: [],
        resolutionError: null,
      },
    ];
    persistLegacy(legacyOwner, legacySnapshot, [], 'legacy-serving-rev', '2026-06-01');
    insertReadyProfile('vendor/M');
    writes = [];

    const served = await servingSubscriptionSnapshot(env.BENCH_DB, config, legacyOwner);
    expect(snapshotPairs(served, true)).toEqual([{ model: 'vendor/M', variant: null }]);
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', legacyOwner)).toEqual(
      legacySnapshot
    );
    expect(writes).toEqual([]);
    expect(
      sqlite
        .prepare("SELECT snapshot, revision FROM benchmark_subscriptions WHERE owner_type = 'user'")
        .get()
    ).toEqual({
      snapshot: JSON.stringify({ entries: legacySnapshot, previousEntries: [] }),
      revision: 'legacy-serving-rev',
    });
  });

  it('keeps serving a target that lost readiness instead of dropping the alias', async () => {
    await initialReady();
    sqlite
      .prepare(
        "UPDATE benchmark_profiles SET status = 'failed', run_id = NULL WHERE model = 'vendor/M'"
      )
      .run();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(
      snapshotPairs(await servingSubscriptionSnapshot(env.BENCH_DB, config, platformOwner), true)
    ).toEqual([{ model: 'vendor/M', variant: null }]);
    expect(warn.mock.calls.map(([message]) => JSON.parse(String(message)).event)).toContain(
      'benchmark_alias_serving_held'
    );
    warn.mockRestore();
  });

  it.each(['vendor/M', 'vendor/N'])(
    'fences platform config changes when resolution returns %s',
    async target => {
      const platformConfig = { ...config, deciderModels: [{ id: '~vendor/latest' }] };
      sqlite
        .prepare("INSERT INTO config_decider_models VALUES ('efficient', '~vendor/latest')")
        .run();
      await syncSubscriptionSnapshot(env, platformConfig, platformOwner, pool);
      const previous = await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner);
      vi.mocked(fetchExecutableBenchmarkModelCatalog).mockImplementation(async () => {
        sqlite.prepare("UPDATE config_decider_models SET model = 'vendor/N'").run();
        return catalog(target);
      });
      await expect(
        syncSubscriptionSnapshot(env, platformConfig, platformOwner, pool, {
          daily: true,
        })
      ).rejects.toThrow(/changed concurrently/);
      expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner)).toEqual(
        previous
      );
      expect(
        sqlite
          .prepare("SELECT COUNT(*) AS count FROM benchmark_profiles WHERE model = 'vendor/N'")
          .get()
      ).toEqual({ count: 0 });
    }
  );

  it('does not admit a daily replacement after its subscription was removed following the snapshot CAS', async () => {
    await initialReady();
    vi.mocked(fetchExecutableBenchmarkModelCatalog).mockResolvedValue(catalog('vendor/N'));
    afterOwnerSnapshotWrite = async () => {
      seedDeciderModels([]);
      await syncSubscriptionSnapshot(env, config, platformOwner, []);
    };
    await dailyReconcileSubscriptions(env, 'efficient');
    expect(await loadSubscriptionSnapshot(env.BENCH_DB, 'efficient', platformOwner)).toEqual([]);
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM benchmark_profiles WHERE model = 'vendor/N'")
        .get()
    ).toEqual({ count: 0 });
  });
});

describe('platform publish hold eligibility', () => {
  const movedSnapshot: SubscriptionSnapshot = [
    {
      model: '~vendor/latest',
      pairs: [
        { model: 'vendor/N', variant: 'low' },
        { model: 'vendor/N', variant: 'medium' },
      ],
      servingPairs: [{ model: 'vendor/M', variant: null }],
      resolutionError: null,
    },
  ];

  it('lets the drain proceed when every unready replacement pair is in its claimable batch', () => {
    expect(
      platformSubscriptionPublishHold(
        movedSnapshot,
        [{ model: 'vendor/N', variant: 'low' }],
        [{ model: 'vendor/N', variant: 'medium' }]
      )
    ).toBeNull();
  });

  it('reports an unready replacement pair that the drain cannot claim', () => {
    expect(
      platformSubscriptionPublishHold(
        movedSnapshot,
        [{ model: 'vendor/N', variant: 'low' }],
        [{ model: 'vendor/other', variant: null }]
      )
    ).toEqual({
      model: '~vendor/latest',
      reason: 'replacement_pending',
      pendingPairs: [{ model: 'vendor/N', variant: 'medium' }],
    });
  });

  it('ignores an unmoved alias and reports a resolution failure with a serving target', () => {
    expect(
      platformSubscriptionPublishHold(
        [
          {
            model: '~vendor/latest',
            pairs: [{ model: 'vendor/M', variant: null }],
            servingPairs: [{ model: 'vendor/M', variant: null }],
            resolutionError: null,
          },
        ],
        [],
        []
      )
    ).toBeNull();
    expect(
      platformSubscriptionPublishHold(
        [
          {
            model: '~vendor/latest',
            pairs: [{ model: 'vendor/M', variant: null }],
            servingPairs: [{ model: 'vendor/M', variant: null }],
            resolutionError: 'Model is unavailable in the executable benchmark catalog.',
          },
        ],
        [],
        []
      )
    ).toEqual({ model: '~vendor/latest', reason: 'resolution_error', pendingPairs: [] });
  });

  it('treats an empty-string resolution error as a resolution_error hold', () => {
    const entry = {
      model: '~vendor/latest',
      pairs: [{ model: 'vendor/N', variant: null }],
      servingPairs: [{ model: 'vendor/M', variant: null }],
      resolutionError: '',
    };
    expect(classifyPlatformPublishHold(entry)).toEqual({
      model: '~vendor/latest',
      reason: 'resolution_error',
      error: '',
    });
    expect(platformSubscriptionPublishHold([entry], [], [])).toEqual({
      model: '~vendor/latest',
      reason: 'resolution_error',
      pendingPairs: [],
    });
  });

  it('reads the hold from the stored platform snapshot', async () => {
    await initialReady();
    expect(await readPlatformSubscriptionPublishHold(env.BENCH_DB, config, [])).toBeNull();
    sqlite
      .prepare("UPDATE benchmark_subscriptions SET snapshot = ? WHERE owner_type = 'platform'")
      .run(
        JSON.stringify({
          entries: [
            {
              model: '~vendor/latest',
              pairs: [{ model: 'vendor/N', variant: null }],
              servingPairs: [{ model: 'vendor/M', variant: null }],
              resolutionError: null,
            },
          ],
          previousEntries: [],
        })
      );
    expect(await readPlatformSubscriptionPublishHold(env.BENCH_DB, config, [])).toEqual({
      model: '~vendor/latest',
      reason: 'replacement_pending',
      pendingPairs: [{ model: 'vendor/N', variant: null }],
    });
    expect(
      await readPlatformSubscriptionPublishHold(env.BENCH_DB, config, [
        { model: 'vendor/N', variant: null },
      ])
    ).toBeNull();
  });
});
