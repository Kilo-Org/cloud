import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TAXONOMY_ROUTE_KEYS,
  type AutoRouter,
  type RoutingTable,
} from '@kilocode/auto-routing-contracts';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import { getLatestRoutingTable, replaceConfig, saveRoutingTable } from './db';
import { invalidateBenchmarkModelCatalogCache } from './platform-models';
import { routingTableVersionKvKey } from './routing-table-response';
import { computeEngineIdentity, publishPlatformRoutingTable } from './run';

const MODEL = 'vendor/model';
const ROUTER: AutoRouter = 'frontier';
const CUTOVER_AT = '2026-11-20T00:00:00.000Z';

const catalogFetch = vi.fn<typeof fetch>(async () =>
  Response.json({
    data: [{ id: MODEL, pricing: { prompt: '0.000001', completion: '0.000002' } }],
  })
);

/**
 * Runs `afterRead` after the first read of the published routing table completes.
 * The caller's in-memory publication has been loaded by then, so the write models a
 * concurrent publish that lands while it is still in use.
 */
function onFirstRoutingTableRead(base: D1Database, afterRead: () => Promise<void>): D1Database {
  let fired = false;
  const maybeRun = async (sqlText: string) => {
    if (fired || !/\bfrom\s+"?routing_tables"?\b/i.test(sqlText)) return;
    fired = true;
    await afterRead();
  };
  const underlying = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const sqlTexts = new WeakMap<D1PreparedStatement, string>();
  const wrapStatement = (statement: D1PreparedStatement, sqlText: string): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get(target, property, receiver) {
        if (property === 'bind') {
          return (...values: unknown[]) =>
            wrapStatement(
              (target.bind as (...args: unknown[]) => D1PreparedStatement)(...values),
              sqlText
            );
        }
        if (property === 'raw' || property === 'all' || property === 'first') {
          const method = (target[property] as (...args: unknown[]) => Promise<unknown>).bind(
            target
          );
          return async (...args: unknown[]) => {
            const result = await method(...args);
            await maybeRun(sqlText);
            return result;
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    underlying.set(wrapped, statement);
    sqlTexts.set(wrapped, sqlText);
    return wrapped;
  };
  return {
    prepare(sqlText: string) {
      return wrapStatement(base.prepare(sqlText), sqlText);
    },
    async batch(statements: D1PreparedStatement[]) {
      const results = await base.batch(
        statements.map(statement => underlying.get(statement) ?? statement)
      );
      for (const statement of statements) {
        const sqlText = sqlTexts.get(statement);
        if (sqlText !== undefined) await maybeRun(sqlText);
      }
      return results;
    },
    exec(sqlText: string) {
      return base.exec(sqlText);
    },
  } as D1Database;
}

describe('publishPlatformRoutingTable — pointer follows a concurrent publication', () => {
  let sqlite: DatabaseSync;
  let baseDb: D1Database;
  let env: Env;
  let kvWrites: { key: string; value: string }[];

  beforeEach(async () => {
    invalidateBenchmarkModelCatalogCache();
    catalogFetch.mockClear();
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    sqlite.prepare('INSERT INTO benchmark_cutover (id, cutover_at) VALUES (1, ?)').run(CUTOVER_AT);
    baseDb = sqliteD1(sqlite);
    kvWrites = [];
    env = {
      BENCH_DB: baseDb,
      AUTO_ROUTING_CONFIG: {
        put: vi.fn(async (key: string, value: string) => {
          kvWrites.push({ key, value });
        }),
        delete: vi.fn(async () => {}),
      },
      KILO_WEB_API_BASE_URL: 'https://app.test',
    } as unknown as Env;

    await replaceConfig(
      baseDb,
      {
        min_accuracy: 0.7,
        benchmark_user_id: null,
        benchmark_org_id: null,
        updated_at: CUTOVER_AT,
        updated_by: null,
      },
      ['classifier/a'],
      [{ model: MODEL, variant: null, reasoning_effort: null }],
      ROUTER
    );
    sqlite
      .prepare(
        `INSERT INTO benchmark_subscriptions (router, owner_type, owner_id, revision, snapshot, updated_at)
         VALUES (?, 'platform', '', 'rev-1', ?, ?)`
      )
      .run(
        ROUTER,
        JSON.stringify({
          entries: [
            {
              model: MODEL,
              pairs: [{ model: MODEL, variant: null }],
              servingPairs: [{ model: MODEL, variant: null }],
              resolutionError: null,
            },
          ],
          previousEntries: [],
        }),
        CUTOVER_AT
      );
    sqlite
      .prepare(
        `INSERT INTO benchmark_profiles (router, model, variant, engine_identity, repetitions, status,
          run_id, requested_at, updated_at, completed_at, platform_requested, user_requested)
         VALUES (?, ?, '', ?, 1, 'ready', 'run-1', ?, ?, ?, 1, 0)`
      )
      .run(
        ROUTER,
        MODEL,
        computeEngineIdentity('decider', ROUTER),
        CUTOVER_AT,
        CUTOVER_AT,
        CUTOVER_AT
      );
    const summary = sqlite.prepare(
      `INSERT INTO model_summaries (run_id, model, variant, route_key, accuracy, avg_cost_usd,
        avg_latency_ms, p50_latency_ms, cases, errors, p95_latency_ms, timeouts)
       VALUES ('run-1', ?, '', ?, 0.9, 0.001, 800, 800, 30, 0, 900, 0)`
    );
    for (const routeKey of TAXONOMY_ROUTE_KEYS) summary.run(MODEL, routeKey);

    await publishPlatformRoutingTable(env, catalogFetch, ROUTER);
    kvWrites = [];
  });

  const pointerPuts = () =>
    kvWrites
      .filter(write => write.key === routingTableVersionKvKey(ROUTER))
      .map(write => write.value);

  async function publishWithConcurrentNewerPublication(
    options: Parameters<typeof publishPlatformRoutingTable>[3]
  ) {
    const initial = await getLatestRoutingTable(baseDb, ROUTER);
    if (!initial) throw new Error('expected a published routing table');
    const staleToken = `${initial.table.version} ${initial.publishedAt}`;
    const newerPublishedAt = new Date(Date.parse(initial.publishedAt) + 60_000).toISOString();
    const newerTable: RoutingTable = {
      ...initial.table,
      version: `${initial.table.version}-concurrent`,
      generatedAt: newerPublishedAt,
    };
    const newerToken = `${newerTable.version} ${newerPublishedAt}`;
    let saved = false;
    env.BENCH_DB = onFirstRoutingTableRead(baseDb, async () => {
      saved = true;
      await saveRoutingTable(baseDb, newerTable, newerPublishedAt, ROUTER, initial.desiredPairs);
    });

    const result = await publishPlatformRoutingTable(env, catalogFetch, ROUTER, options);
    expect(saved).toBe(true);
    return { initial, result, staleToken, newerToken };
  }

  it('points at the current publication when flushing an unchanged table', async () => {
    const { initial, result, staleToken, newerToken } = await publishWithConcurrentNewerPublication(
      {
        flushUnchangedTable: true,
      }
    );

    expect(result).toEqual({ version: initial.table.version });
    expect(pointerPuts()).toEqual([newerToken]);
    expect(pointerPuts()).not.toContain(staleToken);
  });

  it('points at the current publication when a rebuilt table matches the stored version', async () => {
    const { initial, result, staleToken, newerToken } = await publishWithConcurrentNewerPublication(
      {
        policyChanged: true,
      }
    );

    expect(result).toEqual({ version: initial.table.version });
    expect(pointerPuts()).toEqual([newerToken]);
    expect(pointerPuts()).not.toContain(staleToken);
  });
});
