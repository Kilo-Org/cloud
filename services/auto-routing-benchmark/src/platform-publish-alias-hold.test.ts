import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TAXONOMY_ROUTE_KEYS, type AutoRouter } from '@kilocode/auto-routing-contracts';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { getLatestRoutingTable, hasRunStartedAfter, replaceConfig } from './db';
import { computeEngineIdentity, publishPlatformRoutingTable } from './run';
import { invalidateBenchmarkModelCatalogCache } from './platform-models';

const ROUTE = TAXONOMY_ROUTE_KEYS[0];
const ALIAS = '~vendor/astra-latest';
const LIVE = 'vendor/astra-old';
const NEXT = 'vendor/astra-new';

let targets: Record<string, string> = {};
const catalogFetch = vi.fn<typeof fetch>();
function defaultCatalogResponse() {
  return Response.json({
    data: [
      ...Object.entries(targets).map(([id, slug]) => ({ id, alias_target: slug })),
      ...['astra-old', 'astra-new'].map(name => ({
        id: `vendor/${name}`,
        pricing: { prompt: '0.000001', completion: '0.000002' },
      })),
    ],
  });
}

type TrackedStatement = D1PreparedStatement & { __sql?: string };

function trackReadyProfileBatchLookups(db: D1Database) {
  let count = 0;
  const instrument = (sql: string, statement: D1PreparedStatement): D1PreparedStatement => {
    const tracked = statement as TrackedStatement;
    Object.defineProperty(tracked, '__sql', { value: sql, configurable: true });
    const bind = statement.bind.bind(statement);
    tracked.bind = ((...values: Parameters<D1PreparedStatement['bind']>) =>
      instrument(sql, bind(...values))) as D1PreparedStatement['bind'];
    return tracked;
  };
  const wrapped = {
    prepare(sql: string) {
      return instrument(sql, db.prepare(sql));
    },
    async batch(statements: D1PreparedStatement[]) {
      if (
        statements.some(statement => {
          const sql = (statement as TrackedStatement).__sql ?? '';
          return sql.includes('benchmark_profiles') && sql.includes('run_id');
        })
      )
        count++;
      return db.batch(statements);
    },
    exec(sql: string) {
      return db.exec(sql);
    },
  } as D1Database;
  return { db: wrapped, count: () => count };
}

describe('publishPlatformRoutingTable — an alias move holds the live table, then switches', () => {
  let sqlite: DatabaseSync;
  let env: Env;
  let router: AutoRouter;
  let engine: string;

  beforeEach(() => {
    targets = { [ALIAS]: LIVE };
    invalidateBenchmarkModelCatalogCache();
    catalogFetch.mockReset();
    catalogFetch.mockImplementation(async () => defaultCatalogResponse());
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    // The paid cutover is durable state: a worker that cannot read the marker refuses to publish,
    // so the fixture records the deploy instant the same way the deploy does.
    sqlite
      .prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)')
      .run('2026-11-20T00:00:00.000Z');
    env = {
      BENCH_DB: sqliteD1(sqlite),
      AUTO_ROUTING_CONFIG: { delete: vi.fn(), put: vi.fn(), get: vi.fn() },
      KILO_WEB_API_BASE_URL: 'https://app.test',
    } as unknown as Env;
    router = 'frontier';
    engine = computeEngineIdentity('decider', router);
  });

  function seedSubscription(target: string, serving: string) {
    sqlite
      .prepare(
        `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
         VALUES (?, 'platform', '', 'rev-1', ?, '2026-11-20T00:00:00.000Z')`
      )
      .run(
        router,
        JSON.stringify({
          entries: [
            {
              model: ALIAS,
              pairs: [{ model: target, variant: null }],
              servingPairs: [{ model: serving, variant: null }],
              resolutionError: null,
            },
          ],
          previousEntries: [],
        })
      );
  }

  function seedSummaries(model: string, runId: string, accuracy: number) {
    const summary = sqlite.prepare(
      `INSERT INTO model_summaries (run_id, model, variant, route_key, accuracy, avg_cost_usd,
        avg_latency_ms, p50_latency_ms, cases, errors, p95_latency_ms, timeouts)
       VALUES (?, ?, '', ?, ?, 0.001, 800, 800, 30, 0, 900, 0)`
    );
    for (const routeKey of TAXONOMY_ROUTE_KEYS) summary.run(runId, model, routeKey, accuracy);
  }

  function seedReady(model: string, runId: string, accuracy: number) {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions, status,
          run_id, requested_at, updated_at, completed_at, platform_requested, user_requested)
         VALUES (?, ?, '', ?, 1, 'ready', ?, '2026-11-20', '2026-11-20', '2026-11-20', 1, 0)`
      )
      .run(router, model, engine, runId);
    seedSummaries(model, runId, accuracy);
  }

  /** The new target's row as a run measuring it leaves it: admitted, not ready. */
  function seedPending(model: string) {
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions, status,
          run_id, requested_at, updated_at, platform_requested, user_requested)
         VALUES (?, ?, '', ?, 1, 'pending', NULL, '2026-11-20', '2026-11-20', 1, 0)`
      )
      .run(router, model, engine);
  }

  async function configure() {
    await replaceConfig(
      env.BENCH_DB,
      {
        min_accuracy: 0.7,
        benchmark_user_id: null,
        benchmark_org_id: null,
        updated_at: '2026-11-20',
        updated_by: null,
      },
      ['classifier/a'],
      [{ model: ALIAS, variant: null, reasoning_effort: null }],
      router
    );
  }

  async function bootstrapLiveTable() {
    await configure();
    seedSubscription(LIVE, LIVE);
    seedReady(LIVE, 'run-astra-old', 0.9);
    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).not.toBeNull();
    const live = await getLatestRoutingTable(env.BENCH_DB, router);
    expect((live?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([LIVE]);
    return live?.table.version;
  }

  /** The daily run re-resolved the alias; the previous target still serves. */
  async function moveAlias() {
    targets = { [ALIAS]: NEXT };
    sqlite
      .prepare(
        "UPDATE benchmark_subscriptions SET snapshot = ?, revision = 'rev-2' WHERE router = ?"
      )
      .run(
        JSON.stringify({
          entries: [
            {
              model: ALIAS,
              pairs: [{ model: NEXT, variant: null }],
              servingPairs: [{ model: LIVE, variant: null }],
              resolutionError: null,
            },
          ],
          previousEntries: [],
        }),
        router
      );
    seedPending(NEXT);
  }

  it('logs the hold instead of returning null silently while the replacement is unready', async () => {
    const liveVersion = await bootstrapLiveTable();
    await moveAlias();

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const published = await publishPlatformRoutingTable(env, catalogFetch, router);
    const held = log.mock.calls
      .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
      .filter(entry => entry.event === 'routing_table_publish_skipped_serving_target_pending');
    log.mockRestore();

    expect(published).toBeNull();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      router,
      held: [
        {
          model: ALIAS,
          reason: 'replacement_pending',
          held: [{ model: LIVE, variant: null }],
        },
      ],
    });
    const live = await getLatestRoutingTable(env.BENCH_DB, router);
    expect(live?.table.version).toBe(liveVersion);
    expect((live?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([LIVE]);
  });

  it('keeps the previous target serving until the new one is ready, then switches to it only', async () => {
    await bootstrapLiveTable();
    await moveAlias();

    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).toBeNull();

    sqlite
      .prepare(
        "UPDATE benchmark_profiles SET status = 'ready', run_id = ?, completed_at = '2026-11-20' WHERE router = ? AND model = ?"
      )
      .run('run-astra-new', router, NEXT);
    seedSummaries(NEXT, 'run-astra-new', 0.95);

    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).not.toBeNull();
    const live = await getLatestRoutingTable(env.BENCH_DB, router);
    expect((live?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([NEXT]);
    const snapshot = JSON.parse(
      String(
        sqlite
          .prepare(
            "SELECT snapshot FROM benchmark_subscriptions WHERE router = ? AND owner_type = 'platform'"
          )
          .get(router)?.snapshot
      )
    ) as { entries: { servingPairs: { model: string }[] }[] };
    expect(snapshot.entries[0]?.servingPairs).toEqual([{ model: NEXT, variant: null }]);
  });

  it('classifies an empty-string resolution error as resolution_error when holding publish', async () => {
    const liveVersion = await bootstrapLiveTable();
    sqlite
      .prepare(
        "UPDATE benchmark_subscriptions SET snapshot = ?, revision = 'rev-2' WHERE router = ? AND owner_type = 'platform'"
      )
      .run(
        JSON.stringify({
          entries: [
            {
              model: ALIAS,
              pairs: [{ model: NEXT, variant: null }],
              servingPairs: [{ model: LIVE, variant: null }],
              resolutionError: '',
            },
          ],
          previousEntries: [],
        }),
        router
      );

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const published = await publishPlatformRoutingTable(env, catalogFetch, router);
    const held = log.mock.calls
      .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
      .filter(entry => entry.event === 'routing_table_publish_skipped_serving_target_pending');
    log.mockRestore();

    expect(published).toBeNull();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      router,
      held: [{ model: ALIAS, reason: 'resolution_error', error: '' }],
    });
    const live = await getLatestRoutingTable(env.BENCH_DB, router);
    expect(live?.table.version).toBe(liveVersion);
    expect((live?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([LIVE]);
  });

  it('keeps the predecessor serving when the moved target fails to measure', async () => {
    const liveVersion = await bootstrapLiveTable();
    await moveAlias();
    sqlite
      .prepare("UPDATE benchmark_profiles SET status = 'failed' WHERE router = ? AND model = ?")
      .run(router, NEXT);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const published = await publishPlatformRoutingTable(env, catalogFetch, router);
    const events = log.mock.calls.map(([message]) => JSON.parse(String(message)));
    log.mockRestore();

    // The alias still points at the failed target while its predecessor serves: the
    // table keeps the predecessor rather than dropping the alias.
    expect(published).toBeNull();
    expect(events.map(entry => entry.event)).toContain(
      'routing_table_publish_skipped_serving_target_pending'
    );
    const live = await getLatestRoutingTable(env.BENCH_DB, router);
    expect(live?.table.version).toBe(liveVersion);
    expect((live?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([LIVE]);
  });

  it('drops a permanently unavailable target without a serving predecessor', async () => {
    // A second, healthy alias keeps the table publishable, so the drop path is reached
    // instead of the empty-table guard.
    const steadyAlias = '~vendor/steady-latest';
    const steady = 'vendor/steady';
    await replaceConfig(
      env.BENCH_DB,
      {
        min_accuracy: 0.7,
        benchmark_user_id: null,
        benchmark_org_id: null,
        updated_at: '2026-11-20',
        updated_by: null,
      },
      ['classifier/a'],
      [
        { model: ALIAS, variant: null, reasoning_effort: null },
        { model: steadyAlias, variant: null, reasoning_effort: null },
      ],
      router
    );
    const subscribe = () =>
      sqlite
        .prepare(
          `INSERT OR REPLACE INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
           VALUES (?, 'platform', '', 'rev-1', ?, '2026-11-20T00:00:00.000Z')`
        )
        .run(
          router,
          JSON.stringify({
            entries: [
              {
                model: ALIAS,
                pairs: [{ model: NEXT, variant: null }],
                servingPairs: [{ model: NEXT, variant: null }],
                resolutionError: null,
              },
              {
                model: steadyAlias,
                pairs: [{ model: steady, variant: null }],
                servingPairs: [{ model: steady, variant: null }],
                resolutionError: null,
              },
            ],
            previousEntries: [],
          })
        );
    const insertProfile = sqlite.prepare(
      `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions, status,
        run_id, requested_at, updated_at, completed_at, platform_requested, user_requested,
        failure_class, failure_reason)
       VALUES (?, ?, '', ?, 1, ?, ?, '2026-11-20', '2026-11-20', '2026-11-20', 1, 0, ?, ?)`
    );
    subscribe();
    insertProfile.run(router, NEXT, engine, 'ready', 'run-next', null, null);
    insertProfile.run(router, steady, engine, 'ready', 'run-steady', null, null);
    seedSummaries(NEXT, 'run-next', 0.9);
    seedSummaries(steady, 'run-steady', 0.9);
    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).not.toBeNull();

    // What an exhausted failure budget or a terminal class leaves behind (#12035). The failure
    // transition stamps `completed_at`, which is the evidence a post-cutover drop is fenced on.
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET status = 'unavailable', failure_class = 'catalog_absent',
          completed_at = '2026-11-20T01:00:00.000Z' WHERE router = ? AND model = ?`
      )
      .run(router, NEXT);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const published = await publishPlatformRoutingTable(env, catalogFetch, router);
    const events = log.mock.calls.map(([message]) => JSON.parse(String(message)));
    log.mockRestore();

    // `listCurrentPlatformProfileStatuses` reports the permanent row as `failed`, so the
    // publish treats it as settled: no predecessor to keep, and the rest still publishes.
    const reported = events.find(
      entry => entry.event === 'routing_table_publish_dropped_failed_pairs'
    );
    expect(reported?.dropped).toEqual([{ model: NEXT, variant: null, status: 'failed' }]);
    expect(
      events.some(entry => entry.event === 'routing_table_publish_skipped_serving_pair_unready')
    ).toBe(false);
    expect(published).not.toBeNull();
    const live = await getLatestRoutingTable(env.BENCH_DB, router);
    expect((live?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([steady]);
  });

  it('keeps the predecessor of a permanently unavailable target', async () => {
    const liveVersion = await bootstrapLiveTable();
    await moveAlias();
    sqlite
      .prepare(
        "UPDATE benchmark_profiles SET status = 'unavailable', failure_class = 'model_not_found' WHERE router = ? AND model = ?"
      )
      .run(router, NEXT);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const published = await publishPlatformRoutingTable(env, catalogFetch, router);
    const events = log.mock.calls.map(([message]) => JSON.parse(String(message)));
    log.mockRestore();

    // The alias still names the unavailable target while its predecessor serves.
    expect(published).toBeNull();
    expect(events.map(entry => entry.event)).toContain(
      'routing_table_publish_skipped_serving_target_pending'
    );
    const live = await getLatestRoutingTable(env.BENCH_DB, router);
    expect(live?.table.version).toBe(liveVersion);
    expect((live?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([LIVE]);
  });

  it('keeps a pre-cutover failed pair in the artifact across the first and second tick', async () => {
    const PLAIN = 'vendor/astra-plain';
    const STEADY = 'vendor/astra-steady';
    catalogFetch.mockImplementation(async () =>
      Response.json({
        data: [PLAIN, STEADY].map(id => ({
          id,
          pricing: { prompt: '0.000001', completion: '0.000002' },
        })),
      })
    );
    await replaceConfig(
      env.BENCH_DB,
      {
        min_accuracy: 0.7,
        benchmark_user_id: null,
        benchmark_org_id: null,
        updated_at: '2026-11-20',
        updated_by: null,
      },
      ['classifier/a'],
      [PLAIN, STEADY].map(model => ({ model, variant: null, reasoning_effort: null })),
      router
    );
    sqlite
      .prepare(
        `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
         VALUES (?, 'platform', '', 'rev-1', ?, '2026-11-20T00:00:00.000Z')`
      )
      .run(
        router,
        JSON.stringify({
          entries: [PLAIN, STEADY].map(model => ({
            model,
            pairs: [{ model, variant: null }],
            servingPairs: [{ model, variant: null }],
            resolutionError: null,
          })),
          previousEntries: [],
        })
      );
    seedReady(PLAIN, 'run-astra-plain', 0.9);
    seedReady(STEADY, 'run-astra-steady', 0.9);
    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).not.toBeNull();
    const liveVersion = (await getLatestRoutingTable(env.BENCH_DB, router))?.table.version;

    // The pair failed BEFORE the durable cutover instant (a copied legacy row), and later its
    // retry timer moves on while the artefact is already serving without it.
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET status = 'unavailable', failure_class = 'catalog_absent',
          completed_at = '2026-11-19T00:00:00.000Z', retry_after = '2026-12-01T00:00:00.000Z'
         WHERE router = ? AND model = ?`
      )
      .run(router, PLAIN);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // First tick: the legacy artifact is untouched.
    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).toBeNull();
    expect((await getLatestRoutingTable(env.BENCH_DB, router))?.table.version).toBe(liveVersion);
    // Second tick, after `desiredPairs` bootstrapped: still untouched, and no drop is claimed.
    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).toBeNull();
    const events = log.mock.calls.map(([message]) => JSON.parse(String(message)));
    log.mockRestore();
    expect(events.some(entry => entry.event === 'routing_table_publish_dropped_failed_pairs')).toBe(
      false
    );
    const live = await getLatestRoutingTable(env.BENCH_DB, router);
    expect(live?.table.version).toBe(liveVersion);
    expect((live?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([
      PLAIN,
      STEADY,
    ]);
  });

  it('leaves an unchanged legacy artifact alone when a permanently failed pair was never served', async () => {
    const liveVersion = await bootstrapLiveTable();
    // A pair the artifact never contained settles into a permanent failure. It is not a served
    // pair, so it cannot license a rewrite of the live table on the next publish pass.
    await configure();
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions, status,
          run_id, requested_at, updated_at, completed_at, platform_requested, user_requested,
          failure_class, failure_reason)
         VALUES (?, 'vendor/astra-retired', '', ?, 1, 'unavailable', NULL, '2026-11-20',
           '2026-11-20', '2026-11-20', 1, 0, 'catalog_absent', 'gone')`
      )
      .run(router, engine);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const published = await publishPlatformRoutingTable(env, catalogFetch, router);
    const events = log.mock.calls.map(([message]) => JSON.parse(String(message)));
    log.mockRestore();

    expect(published).toBeNull();
    expect(events.some(entry => entry.event === 'routing_table_publish_dropped_failed_pairs')).toBe(
      false
    );
    const live = await getLatestRoutingTable(env.BENCH_DB, router);
    expect(live?.table.version).toBe(liveVersion);
    expect((live?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([LIVE]);
  });

  it('does not rewrite the artifact twice after a settled pair already left it', async () => {
    const PLAIN = 'vendor/astra-plain';
    const STEADY = 'vendor/astra-steady';
    catalogFetch.mockImplementation(async () =>
      Response.json({
        data: [PLAIN, STEADY].map(id => ({
          id,
          pricing: { prompt: '0.000001', completion: '0.000002' },
        })),
      })
    );
    await replaceConfig(
      env.BENCH_DB,
      {
        min_accuracy: 0.7,
        benchmark_user_id: null,
        benchmark_org_id: null,
        updated_at: '2026-11-20',
        updated_by: null,
      },
      ['classifier/a'],
      [
        { model: PLAIN, variant: null, reasoning_effort: null },
        { model: STEADY, variant: null, reasoning_effort: null },
      ],
      router
    );
    sqlite
      .prepare(
        `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
         VALUES (?, 'platform', '', 'rev-1', ?, '2026-11-20T00:00:00.000Z')`
      )
      .run(
        router,
        JSON.stringify({
          entries: [PLAIN, STEADY].map(model => ({
            model,
            pairs: [{ model, variant: null }],
            servingPairs: [{ model, variant: null }],
            resolutionError: null,
          })),
          previousEntries: [],
        })
      );
    seedReady(PLAIN, 'run-astra-plain', 0.9);
    seedReady(STEADY, 'run-astra-steady', 0.9);
    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).not.toBeNull();

    // The failure settles AFTER the cutover marker, which is what makes the drop publishable.
    sqlite
      .prepare(
        `UPDATE benchmark_profiles SET status = 'unavailable', failure_class = 'catalog_absent',
          completed_at = '2026-11-20T01:00:00.000Z' WHERE router = ? AND model = ?`
      )
      .run(router, PLAIN);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dropped = await publishPlatformRoutingTable(env, catalogFetch, router);
    const afterDrop = await getLatestRoutingTable(env.BENCH_DB, router);
    log.mockClear();

    // The pair already left the live table, so the next pass is a no-op even though the registry
    // still carries its permanent failure.
    const second = await publishPlatformRoutingTable(env, catalogFetch, router);
    const afterSecond = await getLatestRoutingTable(env.BENCH_DB, router);
    log.mockRestore();
    expect(dropped).not.toBeNull();
    expect(second).toBeNull();
    expect(afterSecond?.table.version).toBe(afterDrop?.table.version);
    expect((afterDrop?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([
      STEADY,
    ]);
  });

  it('names the reason when the platform row has no configuration', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({ event: 'routing_table_publish_skipped_unconfigured', router })
    );
    warn.mockRestore();
  });

  it('publish-parallel overlaps the catalog fetch with the serving subscription read', async () => {
    await configure();
    seedSubscription(LIVE, LIVE);
    seedReady(LIVE, 'run-astra-old', 0.9);
    const events: string[] = [];
    catalogFetch.mockImplementation(async () => {
      events.push('catalog:start');
      await Promise.resolve();
      events.push('catalog:end');
      return defaultCatalogResponse();
    });
    const base = env.BENCH_DB;
    const wrapped = {
      prepare(sql: string) {
        if (sql.includes('benchmark_subscriptions')) events.push('snapshot:start');
        return base.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => base.batch(statements),
      exec: (sql: string) => base.exec(sql),
    } as D1Database;
    env.BENCH_DB = wrapped;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(publishPlatformRoutingTable(env, catalogFetch, router)).resolves.not.toBeNull();
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
    expect(events).toContain('snapshot:start');
    expect(events.indexOf('catalog:start')).toBeLessThan(events.indexOf('snapshot:start'));
    expect(events.indexOf('snapshot:start')).toBeLessThan(events.indexOf('catalog:end'));
  });

  it('publish-parallel deduplicates run ids and chunks freshness reads within D1 binding limits', async () => {
    const base = sqliteD1(sqlite);
    const bindCounts: number[] = [];
    let batches = 0;
    const tracked = {
      prepare(sql: string) {
        const statement = base.prepare(sql);
        return new Proxy(statement, {
          get(target, property) {
            if (property === 'bind') {
              return (...values: unknown[]) => {
                bindCounts.push(values.length);
                return target.bind(...values);
              };
            }
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
      batch(statements: D1PreparedStatement[]) {
        batches += 1;
        return base.batch(statements);
      },
      exec(sql: string) {
        return base.exec(sql);
      },
    } as D1Database;

    const repeated = Array.from({ length: 20 }, () => ['run-a', 'run-b', 'run-c']).flat();
    expect(await hasRunStartedAfter(tracked, repeated, '2026-11-20T00:00:00.000Z')).toBe(false);
    expect(batches).toBe(1);
    expect(bindCounts).toEqual([4]);

    bindCounts.length = 0;
    batches = 0;
    const many = Array.from({ length: 120 }, (_, index) => `run-${index}`);
    expect(await hasRunStartedAfter(tracked, many, '2026-11-20T00:00:00.000Z')).toBe(false);
    expect(batches).toBe(1);
    expect(bindCounts).toEqual([91, 31]);
    expect(Math.max(...bindCounts)).toBeLessThanOrEqual(100);
  });

  it('names the reason when the serving set has no ready entry', async () => {
    await configure();
    seedSubscription(LIVE, LIVE);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({ event: 'routing_table_publish_skipped_no_ready_entries' })
    );
    warn.mockRestore();
  });

  it('performs only one ready-profile batch lookup when desired pairs are covered by targets', async () => {
    await bootstrapLiveTable();
    await moveAlias();
    sqlite
      .prepare(
        "UPDATE benchmark_profiles SET status = 'ready', run_id = ?, completed_at = '2026-11-20' WHERE router = ? AND model = ?"
      )
      .run('run-astra-new', router, NEXT);
    seedSummaries(NEXT, 'run-astra-new', 0.95);

    const tracker = trackReadyProfileBatchLookups(env.BENCH_DB);
    env.BENCH_DB = tracker.db;

    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).not.toBeNull();
    expect(tracker.count()).toBe(1);
  });

  it('fetches serving pairs absent from targets for a held non-alias entry', async () => {
    const PLAIN = 'vendor/astra-plain';
    const LEGACY = 'vendor/astra-legacy';
    await replaceConfig(
      env.BENCH_DB,
      {
        min_accuracy: 0.7,
        benchmark_user_id: null,
        benchmark_org_id: null,
        updated_at: '2026-11-20',
        updated_by: null,
      },
      ['classifier/a'],
      [{ model: PLAIN, variant: null, reasoning_effort: null }],
      router
    );
    catalogFetch.mockImplementation(async () =>
      Response.json({
        data: [PLAIN, LEGACY].map(id => ({
          id,
          pricing: { prompt: '0.000001', completion: '0.000002' },
        })),
      })
    );
    sqlite
      .prepare(
        `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
         VALUES (?, 'platform', '', 'rev-1', ?, '2026-11-20T00:00:00.000Z')`
      )
      .run(
        router,
        JSON.stringify({
          entries: [
            {
              model: PLAIN,
              pairs: [{ model: NEXT, variant: null }],
              servingPairs: [{ model: LEGACY, variant: null }],
              resolutionError: null,
            },
          ],
          previousEntries: [],
        })
      );
    seedPending(NEXT);
    seedReady(LEGACY, 'run-astra-legacy', 0.9);

    const tracker = trackReadyProfileBatchLookups(env.BENCH_DB);
    env.BENCH_DB = tracker.db;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await publishPlatformRoutingTable(env, catalogFetch, router)).not.toBeNull();
    warn.mockRestore();

    expect(tracker.count()).toBe(2);
    const live = await getLatestRoutingTable(env.BENCH_DB, router);
    expect((live?.table.routes[ROUTE] ?? []).map(candidate => candidate.model)).toEqual([LEGACY]);
  });
});
