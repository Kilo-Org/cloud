import { env, runInDurableObject } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

import type { AxiomClient, AxiomQuery, AxiomQueryResult } from '../src/signals/axiom';
import { routeAggregateKey } from '../src/signals/detectors';
import { MONITORED_JOBS, stuckJobFingerprint } from '../src/signals/invariants';
import { MAX_FINDINGS_PER_RUN, parseSignalConfig, runSignalRunner } from '../src/signals/runner';
import {
  getSignalStateDOStub,
  MAX_HISTORY_KEY_CHARS,
  MAX_HISTORY_KEYS,
  MAX_NEW_HISTORY_KEYS_PER_RUN,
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

/**
 * Answers the route-failure query with `routeFailures`, the backfill query with `backfill`, and
 * every other query with no rows. Rows go through the query's own schema, as real responses do.
 */
function fakeClient(args: {
  routeFailures?: Array<Record<string, unknown>>;
  jobCompletions?: Array<Record<string, unknown>>;
  backfill?: 'ok' | 'unavailable';
}): AxiomClient {
  return async <Row>(query: AxiomQuery<Row>): Promise<AxiomQueryResult<Row>> => {
    if (query.apl.includes('okCount = countif(status < 300) by surface, method, route, status')) {
      if (args.backfill === 'unavailable') return { status: 'unavailable', reason: 'partial' };
      return { status: 'ok', rows: [] };
    }
    if (query.apl.includes('scheduled_job.completed')) {
      const rows = args.jobCompletions ?? [];
      return { status: 'ok', rows: rows.map(row => query.rowSchema.parse(row)) };
    }
    const rows = query.apl.includes('failingActors') ? (args.routeFailures ?? []) : [];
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
