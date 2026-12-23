import { env, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

import type { AxiomClient, AxiomQuery, AxiomQueryResult } from '../src/signals/axiom';
import { routeAggregateKey } from '../src/signals/detectors';
import {
  getSignalStateDOStub,
  REFUSAL_KEY_RETENTION_MS,
  type SignalRunCommit,
  type SignalStateSnapshot,
} from '../src/signals/SignalStateDO';
import { BACKFILL_MAX_ATTEMPTS, evaluateSignals, nextDeployments } from '../src/signals/tick';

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
    baseline: { startedAtMs: nowMs, backfilledFromMs: nowMs, backfillFailures: 0 },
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

/**
 * Answers the route-failure query with `routeFailures`, the backfill query with `backfill`, and
 * every other query with no rows. Rows go through the query's own schema, as real responses do.
 */
function fakeClient(args: {
  routeFailures?: Array<Record<string, unknown>>;
  backfill?: 'ok' | 'unavailable';
}): AxiomClient {
  return async <Row>(query: AxiomQuery<Row>): Promise<AxiomQueryResult<Row>> => {
    if (query.apl.includes('okCount = countif(status < 300) by surface, method, route, status')) {
      if (args.backfill === 'unavailable') return { status: 'unavailable', reason: 'partial' };
      return { status: 'ok', rows: [] };
    }
    const rows = query.apl.includes('failingActors') ? (args.routeFailures ?? []) : [];
    return { status: 'ok', rows: rows.map(row => query.rowSchema.parse(row)) };
  };
}

function snapshot(overrides: Partial<SignalStateSnapshot> = {}): SignalStateSnapshot {
  return {
    baseline: { startedAtMs: T0 - 30 * DAY, backfilledFromMs: T0 - 60 * DAY, backfillFailures: 0 },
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
    const baseline = { startedAtMs: T0 - DAY, backfilledFromMs: T0 - 2 * DAY, backfillFailures: 0 };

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
});
