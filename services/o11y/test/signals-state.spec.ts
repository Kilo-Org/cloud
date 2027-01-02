import { env, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

import type { AxiomClient, AxiomQuery, AxiomQueryResult } from '../src/signals/axiom';
import { refusalIdentity, refusalKey, routeAggregateKey } from '../src/signals/detectors';
import { MONITORED_JOBS, stuckJobFingerprint } from '../src/signals/invariants';
import { MAX_FINDINGS_PER_RUN, parseSignalConfig, runSignalRunner } from '../src/signals/runner';
import {
  getSignalStateDOStub,
  HISTORY_READ_CHUNK_SIZE,
  MAX_HISTORY_KEY_CHARS,
  MAX_HISTORY_KEYS,
  MAX_NEW_HISTORY_KEYS_PER_RUN,
  REFUSAL_KEY_RETENTION_MS,
  REFUSAL_KEY_WRITE_CHUNK_SIZE,
  SERVED_ROUTE_WRITE_CHUNK_SIZE,
  type SignalRunCommit,
  type SignalStateSnapshot,
} from '../src/signals/SignalStateDO';
import {
  BACKFILL_MAX_ATTEMPTS,
  evaluateSignals,
  nextDeployments,
  type SignalHistoryQuery,
} from '../src/signals/tick';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const T0 = Date.UTC(2026, 11, 22, 1, 0, 0);
const BROKEN_ROUTE = '/api/broken';

const SIGNAL_TABLES = [
  'signal_episodes',
  'signal_served_routes',
  'signal_refusal_keys',
  'signal_deployments',
  'signal_baseline',
  'signal_run_lease',
];

beforeEach(async () => {
  await runInDurableObject(getSignalStateDOStub(env), (_instance, state) => {
    for (const table of SIGNAL_TABLES) state.storage.sql.exec(`DELETE FROM ${table}`);
  });
});

function emptyCommit(runId: string, nowMs: number): SignalRunCommit {
  return {
    runId,
    nowMs,
    baseline: {
      startedAtMs: nowMs,
      backfilledFromMs: nowMs,
      backfillFailures: 0,
      lastInvariantCompletedHourMs: null,
    },
    episodes: [],
    servedSightings: [],
    refusalSightings: [],
    deployments: [],
  };
}

async function commitOnce(commit: (runId: string) => SignalRunCommit): Promise<string> {
  const stub = getSignalStateDOStub(env);
  const lease = await stub.beginSignalRun();
  if (lease.status !== 'acquired') throw new Error('expected the run lease');
  return stub.commitSignalRun(commit(lease.runId));
}

type QueryKind = 'select' | 'insert' | 'update' | 'delete';

/** Count Drizzle statement starts made through the instance's database inside one operation. */
function countQueries<T>(instance: object, run: () => T): { result: T; queries: QueryKind[] } {
  const target = instance as { db: Record<string | symbol, unknown> };
  const original = target.db;
  const queries: QueryKind[] = [];
  const tracked = new Set<string>(['select', 'insert', 'update', 'delete']);
  target.db = new Proxy(original, {
    get(db, prop) {
      const value = Reflect.get(db, prop, db);
      if (typeof value !== 'function') return value;
      const call = value as (...args: unknown[]) => unknown;
      if (typeof prop === 'string' && tracked.has(prop)) {
        return (...args: unknown[]) => {
          queries.push(prop as QueryKind);
          return call.apply(db, args);
        };
      }
      return (...args: unknown[]) => call.apply(db, args);
    },
  });
  try {
    return { result: run(), queries };
  } finally {
    target.db = original;
  }
}

/**
 * Answers the route-failure query with `routeFailures`, the backfill query with `backfill`, and
 * every other query with no rows. Rows go through the query's own schema, as real responses do.
 */
function fakeClient(args: {
  routeFailures?: Array<Record<string, unknown>>;
  actorLoops?: Array<Record<string, unknown>>;
  refusals?: Array<Record<string, unknown>>;
  backfillRows?: Array<Record<string, unknown>>;
  jobCompletions?: Array<Record<string, unknown>>;
  backfill?: 'ok' | 'unavailable';
}): AxiomClient {
  return async <Row>(query: AxiomQuery<Row>): Promise<AxiomQueryResult<Row>> => {
    if (query.apl.includes('okCount = countif(status < 300) by surface, method, route, status')) {
      if (args.backfill === 'unavailable') return { status: 'unavailable', reason: 'partial' };
      return {
        status: 'ok',
        rows: (args.backfillRows ?? []).map(row => query.rowSchema.parse(row)),
      };
    }
    if (query.apl.includes('scheduled_job.completed')) {
      const rows = args.jobCompletions ?? [];
      return { status: 'ok', rows: rows.map(row => query.rowSchema.parse(row)) };
    }
    const rows = query.apl.includes('failingActors')
      ? (args.routeFailures ?? [])
      : query.apl.includes('by project, surface, method, route, actorId')
        ? (args.actorLoops ?? [])
        : query.apl.includes('by project, surface, route, status')
          ? (args.refusals ?? [])
          : [];
    return { status: 'ok', rows: rows.map(row => query.rowSchema.parse(row)) };
  };
}

function snapshot(overrides: Partial<SignalStateSnapshot> = {}): SignalStateSnapshot {
  return {
    baseline: {
      startedAtMs: T0 - 30 * DAY,
      backfilledFromMs: T0 - 60 * DAY,
      backfillFailures: 0,
      lastInvariantCompletedHourMs: null,
    },
    episodes: [],
    servedRoutes: [],
    refusalKeys: [],
    deployments: [],
    ...overrides,
  };
}

const brokenRow = {
  project: 'kilocode-app',
  surface: 'api',
  method: 'POST',
  route: BROKEN_ROUTE,
  okCount: 0,
  failCount: 30,
  failingActors: 5,
};

describe('SignalStateDO history bounds', () => {
  const flood = (length: number) => ({
    servedSightings: Array.from({ length }, (_, index) => ({
      routeKey: `POST /api/trpc/flood.${index}`,
      atMs: T0,
      ok: true,
    })),
    refusalSightings: Array.from({ length }, (_, index) => ({
      refusalKey: `api|flood-${index}`,
      atMs: T0,
    })),
  });

  it('bounds the keys one run adds and drops oversized ones', async () => {
    const long = 'x'.repeat(MAX_HISTORY_KEY_CHARS + 1);
    await commitOnce(runId => {
      const { servedSightings, refusalSightings } = flood(MAX_NEW_HISTORY_KEYS_PER_RUN + 1);
      return {
        ...emptyCommit(runId, T0),
        servedSightings: [{ routeKey: long, atMs: T0, ok: true }, ...servedSightings],
        refusalSightings: [{ refusalKey: long, atMs: T0 }, ...refusalSightings],
      };
    });

    const state = await getSignalStateDOStub(env).loadSignalState();
    expect(state.servedRoutes).toHaveLength(MAX_NEW_HISTORY_KEYS_PER_RUN);
    expect(state.refusalKeys).toHaveLength(MAX_NEW_HISTORY_KEYS_PER_RUN);
    expect(state.servedRoutes.some(row => row.routeKey === long)).toBe(false);
    expect(state.refusalKeys.some(row => row.refusalKey === long)).toBe(false);
  });

  it('adds nothing past the total bound but keeps updating known keys', async () => {
    await runInDurableObject(getSignalStateDOStub(env), (_instance, state) => {
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO signal_served_routes (route_key, first_seen_at_ms, last_seen_at_ms)
         SELECT 'POST /known/' || i, ?, ? FROM n`,
        MAX_HISTORY_KEYS,
        T0 - DAY,
        T0 - DAY
      );
    });
    await commitOnce(runId => ({
      ...emptyCommit(runId, T0),
      servedSightings: [
        { routeKey: 'POST /known/1', atMs: T0, ok: true },
        { routeKey: 'POST /new', atMs: T0, ok: true },
      ],
    }));

    const { servedRoutes } = await getSignalStateDOStub(env).loadSignalState();
    expect(servedRoutes).toHaveLength(MAX_HISTORY_KEYS);
    expect(servedRoutes.some(row => row.routeKey === 'POST /new')).toBe(false);
    expect(servedRoutes.find(row => row.routeKey === 'POST /known/1')?.lastOkAtMs).toBe(T0);
  });
});

describe('SignalStateDO selective history reads', () => {
  it('keeps the full snapshot when requested and skips history tables when not', async () => {
    await runInDurableObject(getSignalStateDOStub(env), (instance, state) => {
      state.storage.sql.exec(
        'INSERT INTO signal_served_routes (route_key, first_seen_at_ms, last_seen_at_ms, last_ok_at_ms) VALUES (?, ?, ?, ?)',
        'GET /api/a',
        T0 - DAY,
        T0 - 2 * MINUTE,
        T0 - MINUTE
      );
      state.storage.sql.exec(
        'INSERT INTO signal_refusal_keys (refusal_key, first_seen_at_ms, last_seen_at_ms) VALUES (?, ?, ?)',
        'api|route:/api/a|status:403|code:',
        T0 - DAY,
        T0 - 2 * MINUTE
      );
      state.storage.sql.exec(
        'INSERT INTO signal_deployments (project, deployment_id, started_at_ms, prior_deployment_id) VALUES (?, ?, ?, ?)',
        'kilocode-app',
        'dpl_current',
        T0 - DAY,
        null
      );

      const withoutHistory = countQueries(instance, () =>
        instance.loadSignalState({ includeHistory: false })
      );
      expect(withoutHistory.queries).toEqual(['select', 'select', 'select']);
      expect(withoutHistory.result.servedRoutes).toEqual([]);
      expect(withoutHistory.result.refusalKeys).toEqual([]);
      expect(withoutHistory.result.deployments).toEqual([
        {
          project: 'kilocode-app',
          deploymentId: 'dpl_current',
          startedAtMs: T0 - DAY,
          priorDeploymentId: null,
        },
      ]);

      const full = countQueries(instance, () => instance.loadSignalState());
      expect(full.queries).toEqual(['select', 'select', 'select', 'select', 'select']);
      expect(full.result.servedRoutes).toEqual([
        { routeKey: 'GET /api/a', firstSeenAtMs: T0 - DAY, lastOkAtMs: T0 - MINUTE },
      ]);
      expect(full.result.refusalKeys).toEqual([
        { refusalKey: 'api|route:/api/a|status:403|code:', firstSeenAtMs: T0 - DAY },
      ]);
    });
  });

  it('fetches only requested history keys in bounded chunks and skips empty lookups', async () => {
    await runInDurableObject(getSignalStateDOStub(env), (instance, state) => {
      const seed = (
        table: 'served_routes' | 'refusal_keys',
        prefix: string,
        count: number,
        unrelated: boolean
      ) => {
        if (table === 'served_routes') {
          state.storage.sql.exec(
            `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
             INSERT INTO signal_served_routes (route_key, first_seen_at_ms, last_seen_at_ms, last_ok_at_ms)
             SELECT ? || i, ?, ?, ? FROM n`,
            count - 1,
            prefix,
            unrelated ? T0 - 2 * DAY : T0 - DAY,
            T0 - DAY,
            unrelated ? null : T0 - MINUTE
          );
          return;
        }
        state.storage.sql.exec(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
           INSERT INTO signal_refusal_keys (refusal_key, first_seen_at_ms, last_seen_at_ms)
           SELECT ? || i, ?, ? FROM n`,
          count - 1,
          prefix,
          unrelated ? T0 - 2 * DAY : T0 - DAY,
          T0 - DAY
        );
      };
      seed('served_routes', 'POST /unrelated/', 250, true);
      seed('served_routes', 'POST /known/', 120, false);
      seed('refusal_keys', 'api|unrelated-', 250, true);
      seed('refusal_keys', 'api|known-', 120, false);

      const knownRoutes = Array.from({ length: 120 }, (_, index) => `POST /known/${index}`);
      const requestedRoutes = [
        ...knownRoutes,
        ...Array.from({ length: 80 }, (_, index) => `POST /missing/${index}`),
        ...knownRoutes,
      ];
      const knownRefusals = Array.from({ length: 120 }, (_, index) => `api|known-${index}`);
      const requestedRefusals = [
        ...knownRefusals,
        ...Array.from({ length: 100 }, (_, index) => `api|missing-${index}`),
        ...knownRefusals.slice(0, 100),
      ];

      const loaded = countQueries(instance, () =>
        instance.loadSignalHistory({
          routeKeys: requestedRoutes,
          refusalKeys: requestedRefusals,
        })
      );
      const expectedSelects =
        Math.ceil((knownRoutes.length + 80) / HISTORY_READ_CHUNK_SIZE) +
        Math.ceil((knownRefusals.length + 100) / HISTORY_READ_CHUNK_SIZE);
      expect(loaded.queries).toEqual(Array.from({ length: expectedSelects }, () => 'select'));
      expect(loaded.result.servedRoutes).toHaveLength(120);
      expect(loaded.result.refusalKeys).toHaveLength(120);
      expect(loaded.result.servedRoutes.every(row => row.routeKey.startsWith('POST /known/'))).toBe(
        true
      );
      expect(loaded.result.refusalKeys.every(row => row.refusalKey.startsWith('api|known-'))).toBe(
        true
      );
      expect(loaded.result.servedRoutes).toContainEqual({
        routeKey: 'POST /known/7',
        firstSeenAtMs: T0 - DAY,
        lastOkAtMs: T0 - MINUTE,
      });
      expect(loaded.result.refusalKeys).toContainEqual({
        refusalKey: 'api|known-7',
        firstSeenAtMs: T0 - DAY,
      });

      const empty = countQueries(instance, () =>
        instance.loadSignalHistory({ routeKeys: [], refusalKeys: [] })
      );
      expect(empty.queries).toEqual([]);
      expect(empty.result).toEqual({ servedRoutes: [], refusalKeys: [] });

      const emptyRoutes = countQueries(instance, () =>
        instance.loadSignalHistory({ routeKeys: [], refusalKeys: ['api|known-0'] })
      );
      expect(emptyRoutes.queries).toEqual(['select']);
      expect(emptyRoutes.result.servedRoutes).toEqual([]);
      expect(emptyRoutes.result.refusalKeys).toHaveLength(1);
    });
  });
});

describe('SignalStateDO batched history commits', () => {
  it('reads and upserts history in bounded chunks while merging timestamps', async () => {
    const routeCount = 200;
    const refusalCount = 200;
    const knownRoutes = 120;
    const knownRefusals = 120;
    await runInDurableObject(getSignalStateDOStub(env), (instance, state) => {
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO signal_served_routes (route_key, first_seen_at_ms, last_seen_at_ms, last_ok_at_ms)
         SELECT 'POST /api/unrelated/' || i, ?, ?, ? FROM n`,
        249,
        T0 - 2 * DAY,
        T0 - 2 * DAY,
        null
      );
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO signal_served_routes (route_key, first_seen_at_ms, last_seen_at_ms, last_ok_at_ms)
         SELECT 'POST /api/known/' || i, ?, ?, ? FROM n`,
        knownRoutes - 1,
        T0 - 3 * DAY,
        T0 - 2 * 60 * MINUTE,
        null
      );
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO signal_refusal_keys (refusal_key, first_seen_at_ms, last_seen_at_ms)
         SELECT 'api|unrelated-' || i, ?, ? FROM n`,
        249,
        T0 - 2 * DAY,
        T0 - 2 * DAY
      );
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO signal_refusal_keys (refusal_key, first_seen_at_ms, last_seen_at_ms)
         SELECT 'api|known-' || i, ?, ? FROM n`,
        knownRefusals - 1,
        T0 - 3 * DAY,
        T0 - 2 * 60 * MINUTE
      );

      const servedSightings = [
        ...Array.from({ length: routeCount }, (_, index) => ({
          routeKey:
            index < knownRoutes
              ? `POST /api/known/${index}`
              : `POST /api/new/${index - knownRoutes}`,
          atMs: T0,
          ok: true,
        })),
        // Out-of-order duplicate: merged first-seen is the earlier timestamp.
        { routeKey: 'POST /api/new/0', atMs: T0 - 10 * MINUTE, ok: true },
        { routeKey: 'POST /api/known/0', atMs: T0 - 5 * MINUTE, ok: false },
      ];
      const refusalSightings = [
        ...Array.from({ length: refusalCount }, (_, index) => ({
          refusalKey:
            index < knownRefusals ? `api|known-${index}` : `api|new-${index - knownRefusals}`,
          atMs: T0,
        })),
        { refusalKey: 'api|new-0', atMs: T0 - 5 * MINUTE },
      ];

      const lease = instance.beginSignalRun();
      if (lease.status !== 'acquired') throw new Error('expected the run lease');
      const committed = countQueries(instance, () =>
        instance.commitSignalRun({
          ...emptyCommit(lease.runId, T0),
          servedSightings,
          refusalSightings,
        })
      );
      expect(committed.result).toBe('committed');
      expect(committed.queries.filter(query => query === 'select')).toHaveLength(
        1 +
          1 +
          Math.ceil(routeCount / HISTORY_READ_CHUNK_SIZE) +
          1 +
          Math.ceil(refusalCount / HISTORY_READ_CHUNK_SIZE)
      );
      expect(committed.queries.filter(query => query === 'insert')).toHaveLength(
        1 +
          Math.ceil(routeCount / SERVED_ROUTE_WRITE_CHUNK_SIZE) +
          Math.ceil(refusalCount / REFUSAL_KEY_WRITE_CHUNK_SIZE)
      );
      expect(committed.queries).not.toContain('update');
      expect(committed.queries.filter(query => query === 'delete')).toHaveLength(4);

      const full = instance.loadSignalState();
      expect(full.servedRoutes).toContainEqual({
        routeKey: 'POST /api/known/0',
        firstSeenAtMs: T0 - 3 * DAY,
        lastOkAtMs: T0,
      });
      expect(full.servedRoutes).toContainEqual({
        routeKey: 'POST /api/new/0',
        firstSeenAtMs: T0 - 10 * MINUTE,
        lastOkAtMs: T0,
      });
      expect(full.refusalKeys).toContainEqual({
        refusalKey: 'api|known-0',
        firstSeenAtMs: T0 - 3 * DAY,
      });
      expect(full.refusalKeys).toContainEqual({
        refusalKey: 'api|new-0',
        firstSeenAtMs: T0 - 5 * MINUTE,
      });
      expect(full.servedRoutes).toHaveLength(250 + routeCount);
      expect(full.refusalKeys).toHaveLength(250 + refusalCount);
    });
  });

  it('rolls back history, baseline and lease changes when a commit fails', async () => {
    await runInDurableObject(getSignalStateDOStub(env), instance => {
      const setupLease = instance.beginSignalRun();
      if (setupLease.status !== 'acquired') throw new Error('expected the run lease');
      expect(instance.commitSignalRun(emptyCommit(setupLease.runId, T0))).toBe('committed');

      const lease = instance.beginSignalRun();
      if (lease.status !== 'acquired') throw new Error('expected the run lease');
      expect(() =>
        instance.commitSignalRun({
          ...emptyCommit(lease.runId, T0 + MINUTE),
          baseline: {
            startedAtMs: T0 + MINUTE,
            backfilledFromMs: T0 + MINUTE,
            backfillFailures: 0,
            lastInvariantCompletedHourMs: null,
          },
          servedSightings: [{ routeKey: 'POST /api/rollback', atMs: T0 + MINUTE, ok: true }],
          refusalSightings: [{ refusalKey: 'api|rollback', atMs: T0 + MINUTE }],
          deployments: [
            {
              project: 'kilocode-app',
              deploymentId: null as unknown as string,
              startedAtMs: T0 + MINUTE,
              priorDeploymentId: null,
            },
          ],
        })
      ).toThrow();

      const afterFailure = instance.loadSignalState();
      expect(afterFailure.baseline?.startedAtMs).toBe(T0);
      expect(afterFailure.servedRoutes).toEqual([]);
      expect(afterFailure.refusalKeys).toEqual([]);
      expect(afterFailure.deployments).toEqual([]);
      expect(instance.beginSignalRun()).toMatchObject({
        status: 'busy',
        expiresAtMs: lease.expiresAtMs,
      });

      expect(instance.commitSignalRun(emptyCommit(lease.runId, T0 + 2 * MINUTE))).toBe('committed');
      expect(instance.loadSignalState().baseline?.startedAtMs).toBe(T0 + 2 * MINUTE);
    });
  });
});

describe('SignalStateDO run lease', () => {
  it('rejects a commit from a run that does not hold the lease and writes nothing', async () => {
    const stub = getSignalStateDOStub(env);
    const lease = await stub.beginSignalRun();
    if (lease.status !== 'acquired') throw new Error('expected the run lease');
    expect(await stub.beginSignalRun()).toMatchObject({ status: 'busy' });

    expect(await stub.commitSignalRun(emptyCommit('another-run', T0))).toBe('stale');
    expect((await stub.loadSignalState()).baseline).toBeNull();

    expect(await stub.commitSignalRun(emptyCommit(lease.runId, T0))).toBe('committed');
    expect((await stub.loadSignalState()).baseline).not.toBeNull();
    expect(await stub.beginSignalRun()).toMatchObject({ status: 'acquired' });
  });
});

describe('SignalStateDO episode writes', () => {
  it('stores no episode row the next load would reject', async () => {
    const finding = {
      detectorId: 'repetition_loop' as const,
      signalClass: 'C' as const,
      fingerprint: 'sig_v1_0123456789abcdef',
      surface: 'api' as const,
      severity: 'ticket' as const,
      mechanism: 'repetition_loop:GET /api/x',
      failure: 'actors_retrying_without_success',
      evidence: { distinctActors: 3, okCount: 0, failCount: 90, windowMinutes: 10 },
    };
    const episode = {
      state: 'open' as const,
      openedAtMs: T0,
      consecutiveBelowCount: 0 as const,
      cycleTimestampsMs: [T0],
    };
    await commitOnce(runId => ({
      ...emptyCommit(runId, T0),
      episodes: [
        // An off-manifest flowId passes the wire contract but not the stored finding schema.
        {
          fingerprint: finding.fingerprint,
          episode,
          finding: { ...finding, flowId: 'not_a_registered_flow' },
          dispatchedOpen: true,
        } as unknown as SignalRunCommit['episodes'][number],
      ],
    }));
    const rows = await runInDurableObject(getSignalStateDOStub(env), (_instance, state) =>
      state.storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM signal_episodes').one()
    );
    expect(rows.n).toBe(0);
  });
});

describe('SignalStateDO history retention', () => {
  it('keeps a refusal key until its retention plus the refresh lag has passed', async () => {
    await commitOnce(runId => ({
      ...emptyCommit(runId, T0),
      refusalSightings: [{ refusalKey: 'route:/api/x|status:403|code:', atMs: T0 }],
    }));
    // Half an hour past 14 days: the stored sighting may lag the real latest one by an hour.
    await commitOnce(runId => emptyCommit(runId, T0 + REFUSAL_KEY_RETENTION_MS + 30 * MINUTE));
    expect((await getSignalStateDOStub(env).loadSignalState()).refusalKeys).toHaveLength(1);
    await commitOnce(runId => emptyCommit(runId, T0 + REFUSAL_KEY_RETENTION_MS + 61 * MINUTE));
    expect((await getSignalStateDOStub(env).loadSignalState()).refusalKeys).toHaveLength(0);
  });
});

describe('SignalStateDO per-source baselines', () => {
  it('stores additional source baselines in existing signal_baseline rows 2-5', async () => {
    const sourceBaselines = {
      kilo_audit: {
        startedAtMs: T0 - 2 * DAY,
        backfilledFromMs: T0 - 3 * DAY,
        backfillFailures: 1,
      },
      vercel_events: {
        startedAtMs: T0 - 2 * DAY,
        backfilledFromMs: T0 - 3 * DAY,
        backfillFailures: 0,
      },
      cloudflare_logpush: {
        startedAtMs: T0 - 2 * DAY,
        backfilledFromMs: T0 - 3 * DAY,
        backfillFailures: 2,
      },
      cloudflare_workers_uts: {
        startedAtMs: T0 - 2 * DAY,
        backfilledFromMs: T0 - 3 * DAY,
        backfillFailures: 0,
      },
    };
    await commitOnce(runId => ({
      ...emptyCommit(runId, T0),
      sourceBaselines,
    }));
    const loaded = await getSignalStateDOStub(env).loadSignalState();
    expect(loaded.sourceBaselines).toEqual(sourceBaselines);
    const rows = await runInDurableObject(getSignalStateDOStub(env), (_instance, state) =>
      state.storage.sql.exec<{ id: number }>('SELECT id FROM signal_baseline ORDER BY id').toArray()
    );
    expect(rows.map(row => row.id)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('signal tick evaluation', () => {
  it('takes a new deployment start from its first busy minute, not the detection tick', () => {
    const [changed] = nextDeployments(
      [
        {
          project: 'kilocode-app',
          deploymentId: 'dpl_old',
          startedAtMs: T0 - DAY,
          priorDeploymentId: null,
        },
      ],
      [
        {
          project: 'kilocode-app',
          deploymentId: 'dpl_new',
          recentRequests: 900,
          firstSeenMs: T0 - 9 * MINUTE,
        },
        {
          project: 'kilocode-app',
          deploymentId: 'dpl_old',
          recentRequests: 40,
          firstSeenMs: T0 - 15 * MINUTE,
        },
      ],
      T0
    );
    expect(changed).toEqual({
      project: 'kilocode-app',
      deploymentId: 'dpl_new',
      startedAtMs: T0 - 9 * MINUTE,
      priorDeploymentId: 'dpl_old',
    });
  });

  it('does not call a route without history shipped-broken long after its deployment started', async () => {
    const deployment = {
      project: 'kilocode-app',
      deploymentId: 'dpl_current',
      priorDeploymentId: 'dpl_prior',
    };
    const client = fakeClient({ routeFailures: [brokenRow] });
    const late = await evaluateSignals(
      client,
      snapshot({ deployments: [{ ...deployment, startedAtMs: T0 - 3 * DAY }] }),
      T0
    );
    expect(late.findings).toEqual([]);

    const fresh = await evaluateSignals(
      client,
      snapshot({ deployments: [{ ...deployment, startedAtMs: T0 - 10 * MINUTE }] }),
      T0
    );
    expect(fresh.findings.map(finding => finding.failure)).toEqual(['new_surface_shipped_broken']);

    // A route first seen in the deployment's opening hour stays shipped-broken while it fails.
    const persisting = await evaluateSignals(
      client,
      snapshot({
        deployments: [{ ...deployment, startedAtMs: T0 - 3 * DAY }],
        servedRoutes: [
          {
            routeKey: routeAggregateKey(brokenRow),
            firstSeenAtMs: T0 - 3 * DAY + 20 * MINUTE,
            lastOkAtMs: null,
          },
        ],
      }),
      T0
    );
    expect(persisting.findings.map(finding => finding.failure)).toEqual([
      'new_surface_shipped_broken',
    ]);
  });

  it('skips a backfill slice as a logged gap after repeated failures', async () => {
    const client = fakeClient({ backfill: 'unavailable' });
    const baseline = {
      startedAtMs: T0 - DAY,
      backfilledFromMs: T0 - 2 * DAY,
      backfillFailures: 0,
      lastInvariantCompletedHourMs: null,
    };

    const first = await evaluateSignals(client, snapshot({ baseline }), T0);
    expect(first.baseline).toEqual({ ...baseline, backfillFailures: 1 });
    expect(first.backfillGap).toBeUndefined();

    const last = await evaluateSignals(
      client,
      snapshot({ baseline: { ...baseline, backfillFailures: BACKFILL_MAX_ATTEMPTS - 1 } }),
      T0
    );
    expect(last.baseline).toEqual({
      ...baseline,
      backfilledFromMs: T0 - 2 * DAY - 90 * MINUTE,
      backfillFailures: 0,
    });
    expect(last.backfillGap).toEqual({
      startMs: T0 - 2 * DAY - 90 * MINUTE,
      endMs: T0 - 2 * DAY,
      reason: 'partial',
    });
  });

  it('keeps unserved tRPC procedure floods out of findings, caps and history', async () => {
    const floodRoutes = Array.from({ length: 60 }, (_, index) => {
      const first = String.fromCharCode(97 + Math.floor(index / 26));
      const second = String.fromCharCode(97 + (index % 26));
      return `/api/trpc/flood.${first}${second}`;
    });
    const routeFailures = floodRoutes.map(route => ({
      project: 'kilocode-app',
      surface: 'api',
      method: 'POST',
      route,
      okCount: 0,
      failCount: 10,
      failingActors: 5,
    }));
    const actorLoops = floodRoutes.flatMap(route =>
      ['a', 'b', 'c'].map(actorId => ({
        project: 'kilocode-app',
        surface: 'api',
        method: 'POST',
        route,
        actorId,
        okCount: 0,
        failCount: 40,
      }))
    );
    const refusals = floodRoutes.map(route => ({
      project: 'kilocode-app',
      surface: 'api',
      route,
      status: 403,
      failCount: 10,
      distinctActors: 4,
    }));

    const evaluation = await evaluateSignals(
      fakeClient({ routeFailures, actorLoops, refusals }),
      snapshot({
        deployments: [
          {
            project: 'kilocode-app',
            deploymentId: 'dpl_current',
            startedAtMs: T0 - 10 * MINUTE,
            priorDeploymentId: 'dpl_prior',
          },
        ],
      }),
      T0
    );

    expect(evaluation.findings).toEqual([]);
    expect(evaluation.refusalsCapped).toBe(false);
    expect(evaluation.observedDetectors.has('zero_success')).toBe(true);
    expect(evaluation.observedDetectors.has('repetition_loop')).toBe(true);
    expect(evaluation.observedDetectors.has('new_refusal_reason')).toBe(true);
    expect(evaluation.servedSightings).toEqual([]);
    expect(evaluation.refusalSightings).toEqual([]);
  });

  it('continues evaluating tRPC procedures that returned 2xx in the prior 7 days', async () => {
    const route = '/api/trpc/user.get';
    const servedRoutes = [
      {
        routeKey: `POST ${route}`,
        firstSeenAtMs: T0 - 5 * DAY,
        lastOkAtMs: T0 - DAY,
      },
    ];
    const evaluation = await evaluateSignals(
      fakeClient({
        routeFailures: [
          {
            project: 'kilocode-app',
            surface: 'api',
            method: 'POST',
            route,
            okCount: 0,
            failCount: 30,
            failingActors: 5,
          },
        ],
        actorLoops: ['a', 'b', 'c'].map(actorId => ({
          project: 'kilocode-app',
          surface: 'api',
          method: 'POST',
          route,
          actorId,
          okCount: 0,
          failCount: 40,
        })),
        refusals: [
          {
            project: 'kilocode-app',
            surface: 'api',
            route,
            status: 403,
            failCount: 10,
            distinctActors: 4,
          },
        ],
      }),
      snapshot({ servedRoutes }),
      T0
    );

    expect(evaluation.findings.map(finding => finding.detectorId).sort()).toEqual([
      'new_refusal_reason',
      'repetition_loop',
      'zero_success',
    ]);
    expect(evaluation.servedSightings).toContainEqual({
      routeKey: `POST ${route}`,
      atMs: T0,
      ok: false,
    });
    expect(evaluation.refusalSightings.some(sighting => sighting.fingerprint !== undefined)).toBe(
      true
    );
  });

  it('keeps unserved tRPC backfill rows out of served and refusal history', async () => {
    const unserved = '/api/trpc/unserved.foo';
    const served = '/api/trpc/served.foo';
    const baseline = {
      startedAtMs: T0 - 30 * DAY,
      backfilledFromMs: T0 - 2 * DAY,
      backfillFailures: 0,
      lastInvariantCompletedHourMs: null,
    };
    const evaluation = await evaluateSignals(
      fakeClient({
        backfillRows: [
          {
            surface: 'api',
            method: 'POST',
            route: unserved,
            status: 403,
            okCount: 0,
          },
          {
            surface: 'api',
            method: 'POST',
            route: served,
            status: 200,
            okCount: 10,
          },
          {
            surface: 'api',
            method: 'POST',
            route: served,
            status: 403,
            okCount: 0,
          },
        ],
      }),
      snapshot({ baseline }),
      T0
    );

    expect(evaluation.servedSightings.map(sighting => sighting.routeKey)).not.toContain(
      `POST ${unserved}`
    );
    expect(evaluation.refusalSightings.map(sighting => sighting.refusalKey)).not.toContain(
      refusalIdentity('api', refusalKey({ route: unserved, status: 403 }))
    );
    expect(evaluation.servedSightings).toContainEqual({
      routeKey: `POST ${served}`,
      atMs: baseline.backfilledFromMs,
      ok: true,
    });
    expect(evaluation.refusalSightings.map(sighting => sighting.refusalKey)).toContain(
      refusalIdentity('api', refusalKey({ route: served, status: 403 }))
    );
  });

  it('loads prior 2xx history for tRPC routes that appear only in backfill', async () => {
    const route = '/api/trpc/backfill.get';
    const baseline = {
      startedAtMs: T0 - 30 * DAY,
      backfilledFromMs: T0 - 2 * DAY,
      backfillFailures: 0,
      lastInvariantCompletedHourMs: null,
    };
    const historyQueries: SignalHistoryQuery[] = [];
    const evaluation = await evaluateSignals(
      fakeClient({
        backfillRows: [
          {
            surface: 'api',
            method: 'POST',
            route,
            status: 403,
            okCount: 0,
          },
        ],
      }),
      snapshot({ baseline }),
      T0,
      {
        loadHistory: async query => {
          historyQueries.push(query);
          if (query.routeKeys.length === 0) return { servedRoutes: [], refusalKeys: [] };
          return {
            servedRoutes: query.routeKeys.includes(`POST ${route}`)
              ? [{ routeKey: `POST ${route}`, firstSeenAtMs: T0 - 5 * DAY, lastOkAtMs: T0 - DAY }]
              : [],
            refusalKeys: [],
          };
        },
      }
    );

    expect(historyQueries[0]?.routeKeys).toEqual(
      expect.arrayContaining([`GET ${route}`, `POST ${route}`])
    );
    expect(evaluation.refusalSightings.map(sighting => sighting.refusalKey)).toContain(
      refusalIdentity('api', refusalKey({ route, status: 403 }))
    );
  });

  it('keeps invariant findings ahead of telemetry bursts past the per-run cap', async () => {
    // Emit 50 zero-success findings per project (100 telemetry findings total,
    // saturating MAX_FINDINGS_PER_RUN) alongside one stuck monitored job.
    const projects = ['kilocode-app', 'kilocode-ai-gateway'] as const;
    const routeFailures = projects.flatMap(project =>
      Array.from({ length: 50 }, (_, index) => ({
        project,
        surface: 'api',
        method: 'POST',
        // Alphabetic suffix so route normalization keeps every route distinct.
        route: `/api/broken-${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + (index % 26))}`,
        okCount: 0,
        failCount: 10,
        failingActors: 5,
      }))
    );
    const servedRoutes = routeFailures.map(row => ({
      routeKey: routeAggregateKey(row),
      firstSeenAtMs: T0 - 5 * DAY,
      lastOkAtMs: T0 - DAY,
    }));
    const stuckJob = 'web.expire_credits';
    const jobCompletions = MONITORED_JOBS.filter(job => job.jobName !== stuckJob).map(job => ({
      jobName: job.jobName,
      lastCompletedMs: T0 - MINUTE,
    }));

    const evaluation = await evaluateSignals(
      fakeClient({ routeFailures, jobCompletions }),
      snapshot({ servedRoutes }),
      T0,
      { invariantsEnabled: true }
    );

    expect(evaluation.findings.length).toBeGreaterThan(MAX_FINDINGS_PER_RUN);
    const stuckFingerprint = stuckJobFingerprint(stuckJob);
    expect(evaluation.findings[0]?.fingerprint).toBe(stuckFingerprint);

    const summary = await runSignalRunner(
      {
        findings: evaluation.findings,
        observedDetectors: evaluation.observedDetectors,
        baselineDetectors: new Set(),
        episodes: new Map(),
      },
      parseSignalConfig({ O11Y_SIGNALS_ENABLED: 'true', SIGNALS_DISPATCH_MODE: 'shadow' }),
      { log: () => undefined, nowMs: T0 }
    );
    expect(summary.evaluated).toBe(MAX_FINDINGS_PER_RUN);
    expect(summary.changed.get(stuckFingerprint)?.episode.state).toBe('open');
  });
});
