import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import {
  INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS,
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS,
} from '@kilocode/sts-contracts';

import type { AxiomClient, AxiomQuery, AxiomQueryResult } from './axiom';
import { routeAggregateKey } from './detectors';
import { createClosedEpisode } from './episode-machine';
import {
  ACTOR_IP_SOURCE,
  ACTOR_SURROGATE,
  BASELINE_LEAD_IN_TICKS,
  checkBaselineLeadIn,
  countDatasetRows,
  createDiskResponseCache,
  createPacedTransport,
  createReplayAxiomClient,
  createReplaySignalState,
  isWithinDir,
  onTickGrid,
  parseKiloReadResult,
  queryShape,
  REDACTION_PLACEHOLDERS,
  REPLAY_PROXY_MAX_ROWS,
  ReplayCutoffError,
  ReplayTransportError,
  replayCacheKey,
  replayWindowSettled,
  resolveRealAncestorPath,
  runReplayTick,
  type ReplaySignalState,
  type ReplayTransport,
  type ReplayTransportResult,
} from './replay-client';
import {
  HISTORY_REFRESH_MS,
  MAX_HISTORY_KEY_CHARS,
  MAX_HISTORY_KEYS,
  MAX_NEW_HISTORY_KEYS_PER_RUN,
  REFUSAL_KEY_RETENTION_MS,
  SERVED_ROUTE_RETENTION_MS,
} from './state-store';

/** Test-local stand-in for the proxy's IP redaction; keeps narrowed CI free of service imports. */
function redactSensitive(text: string): string {
  return text.replace(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g, '[ip]');
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 0, 1, 1, 0, 0);
const T0_ISO = '2026-01-01T01:00:00.000Z';

const RowSchema = z.object({ route: z.string(), n: z.number() });
const SUMMARIZE_APL = [
  `['vercel']`,
  `| where _time >= datetime(2026-01-01T00:00:00.000Z) and _time < datetime(${T0_ISO})`,
  '| summarize n = count() by route',
].join('\n');

function okResult(rows: unknown[][], columns = ['route', 'n']): ReplayTransportResult {
  return { columns, rows, truncated: false, isPartial: false };
}

const tempDirs: string[] = [];
async function tempCache() {
  const dir = await mkdtemp(join(tmpdir(), 'o11y-replay-cache-'));
  tempDirs.push(dir);
  return createDiskResponseCache(dir);
}
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('replay cutoff', () => {
  function capturingTransport(sent: string[]): ReplayTransport {
    return async request => {
      sent.push(request.apl);
      return okResult([['/api/x', 3]]);
    };
  }

  it('sends the cutoff filter directly after the dataset head for an absolute-time query', async () => {
    const sent: string[] = [];
    const client = createReplayAxiomClient({
      cutoffMs: () => T0,
      transport: capturingTransport(sent),
    });
    const result = await client({
      apl: SUMMARIZE_APL,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: RowSchema,
      maxRows: 100,
    });
    expect(result).toEqual({ status: 'ok', rows: [{ route: '/api/x', n: 3 }] });
    expect(sent).toEqual([
      [
        `['vercel']`,
        `| where _time < datetime(${T0_ISO})`,
        `| where _time >= datetime(2026-01-01T00:00:00.000Z) and _time < datetime(${T0_ISO})`,
        '| summarize n = count() by route',
        '| take 1001',
      ].join('\n'),
    ]);
  });

  it('rejects a query whose end is after the replay time', async () => {
    const sent: string[] = [];
    const client = createReplayAxiomClient({
      cutoffMs: () => T0,
      transport: capturingTransport(sent),
    });
    await expect(
      client({
        apl: SUMMARIZE_APL,
        startMs: T0 - HOUR,
        endMs: T0 + 1,
        rowSchema: RowSchema,
        maxRows: 100,
      })
    ).rejects.toBeInstanceOf(ReplayCutoffError);
    expect(sent).toEqual([]);
  });

  it('rejects a future datetime hidden in the query text', async () => {
    const sent: string[] = [];
    const client = createReplayAxiomClient({
      cutoffMs: () => T0,
      transport: capturingTransport(sent),
    });
    const apl = [
      `['vercel']`,
      '| where _time < datetime(2999-01-01T00:00:00.000Z)',
      '| summarize n = count() by route',
    ].join('\n');
    await expect(
      client({ apl, startMs: T0 - HOUR, endMs: T0, rowSchema: RowSchema, maxRows: 100 })
    ).rejects.toBeInstanceOf(ReplayCutoffError);
    expect(sent).toEqual([]);
  });

  it('rejects now() in the query text and sends nothing', async () => {
    const sent: string[] = [];
    const client = createReplayAxiomClient({
      cutoffMs: () => T0,
      transport: capturingTransport(sent),
    });
    const apl = `['vercel']\n| where _time < now()\n| summarize n = count() by route`;
    await expect(
      client({ apl, startMs: T0 - HOUR, endMs: T0, rowSchema: RowSchema, maxRows: 100 })
    ).rejects.toBeInstanceOf(ReplayCutoffError);
    expect(sent).toEqual([]);
  });

  it('rejects ago() in the query text and sends nothing', async () => {
    const sent: string[] = [];
    const client = createReplayAxiomClient({
      cutoffMs: () => T0,
      transport: capturingTransport(sent),
    });
    const apl = [
      `['vercel']`,
      `| where _time between (ago(10m) .. datetime(${T0_ISO}))`,
      '| summarize n = count() by route',
    ].join('\n');
    await expect(
      client({ apl, startMs: T0 - HOUR, endMs: T0, rowSchema: RowSchema, maxRows: 100 })
    ).rejects.toBeInstanceOf(ReplayCutoffError);
    expect(sent).toEqual([]);
  });
});

describe('bucket splitting over the proxy row cap', () => {
  it('splits a truncated aggregate by a hash of the group key and merges every bucket', async () => {
    const sent: string[] = [];
    const all = Array.from({ length: 8 }, (_, i) => [`/api/r${i}`, i]);
    const transport: ReplayTransport = async request => {
      sent.push(request.apl);
      const bucket = /% 4\) == (\d+)/.exec(request.apl);
      if (bucket === null)
        return { columns: ['route', 'n'], rows: [], truncated: true, isPartial: false };
      return okResult(all.filter((_, i) => i % 4 === Number(bucket[1])));
    };
    const client = createReplayAxiomClient({ cutoffMs: () => T0, transport });
    const result = await client({
      apl: SUMMARIZE_APL,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: RowSchema,
      maxRows: 100,
    });
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect([...result.rows].sort((a, b) => a.n - b.n)).toEqual(
        all.map(([route, n]) => ({ route, n }))
      );
    }
    expect(sent.some(apl => apl.includes('abs(hash(strcat(tostring(route))) % 4) == 0'))).toBe(
      true
    );
    expect(sent.some(apl => apl.includes('abs(hash(strcat(tostring(route))) % 4) == 3'))).toBe(
      true
    );
  });

  it('reports a result truncated at every split as unavailable, never complete', async () => {
    let calls = 0;
    const transport: ReplayTransport = async () => {
      calls += 1;
      return { columns: ['route', 'n'], rows: [], truncated: true, isPartial: false };
    };
    const client = createReplayAxiomClient({ cutoffMs: () => T0, transport });
    const result = await client({
      apl: SUMMARIZE_APL,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: RowSchema,
      maxRows: 100,
    });
    expect(result).toEqual({ status: 'unavailable', reason: 'row_limit_exceeded' });
    expect(calls).toBe(1 + 4 + 16 + 64 + 256);
  });

  it('does not split a query with no parseable group keys', async () => {
    let calls = 0;
    const transport: ReplayTransport = async () => {
      calls += 1;
      return { columns: ['route', 'n'], rows: [], truncated: true, isPartial: false };
    };
    const client = createReplayAxiomClient({ cutoffMs: () => T0, transport });
    const result = await client({
      apl: `['vercel']\n| summarize n = count()`,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: RowSchema,
      maxRows: 100,
    });
    expect(result).toEqual({ status: 'unavailable', reason: 'row_limit_exceeded' });
    expect(calls).toBe(1);
  });

  it('maps a partial upstream result to unavailable and does not cache it', async () => {
    let calls = 0;
    const transport: ReplayTransport = async () => {
      calls += 1;
      return { columns: ['route', 'n'], rows: [], truncated: false, isPartial: true };
    };
    const client = createReplayAxiomClient({
      cutoffMs: () => T0,
      transport,
      cache: await tempCache(),
    });
    const query = {
      apl: SUMMARIZE_APL,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: RowSchema,
      maxRows: 100,
    };
    expect(await client(query)).toEqual({ status: 'unavailable', reason: 'partial' });
    expect(await client(query)).toEqual({ status: 'unavailable', reason: 'partial' });
    expect(calls).toBe(2);
  });
});

describe('response cache', () => {
  it('serves the same window from disk on the second run with identical output', async () => {
    let calls = 0;
    const transport: ReplayTransport = async () => {
      calls += 1;
      return okResult([
        ['/api/a', 1],
        ['/api/b', 2],
      ]);
    };
    const cache = await tempCache();
    const query = {
      apl: SUMMARIZE_APL,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: RowSchema,
      maxRows: 100,
    };
    const first = await createReplayAxiomClient({ cutoffMs: () => T0, transport, cache })(query);
    const second = await createReplayAxiomClient({ cutoffMs: () => T0, transport, cache })(query);
    expect(second).toEqual(first);
    expect(calls).toBe(1);
  });
});

describe('in-memory state mirrors the production store', () => {
  const baseline = {
    startedAtMs: T0,
    backfilledFromMs: T0,
    backfillFailures: 0,
    lastInvariantCompletedHourMs: null,
  };
  function commit(state: ReplaySignalState, nowMs: number, extra: object = {}) {
    state.commit({
      nowMs,
      baseline,
      episodes: [],
      servedSightings: [],
      refusalSightings: [],
      deployments: [],
      ...extra,
    });
  }

  it('applies the history-refresh merge and retention pruning like SignalStateDO', () => {
    const state = createReplaySignalState();
    commit(state, T0, {
      servedSightings: [
        { routeKey: 'GET /api/a', atMs: T0, ok: true },
        { routeKey: 'GET /api/old', atMs: T0 - 5 * DAY, ok: true },
      ],
      refusalSightings: [{ refusalKey: 'api:GET /api/a:403', atMs: T0 }],
    });
    // Thirty minutes later is inside the one-hour refresh interval: timestamps do not move.
    commit(state, T0 + 30 * MINUTE, {
      servedSightings: [{ routeKey: 'GET /api/a', atMs: T0 + 30 * MINUTE, ok: true }],
      refusalSightings: [{ refusalKey: 'api:GET /api/a:403', atMs: T0 + 30 * MINUTE }],
    });
    expect(state.snapshot().servedRoutes).toContainEqual({
      routeKey: 'GET /api/a',
      firstSeenAtMs: T0,
      lastOkAtMs: T0,
    });
    // Two hours later the stored success is stale and refreshes.
    commit(state, T0 + 2 * HOUR, {
      servedSightings: [{ routeKey: 'GET /api/a', atMs: T0 + 2 * HOUR, ok: true }],
    });
    expect(state.snapshot().servedRoutes).toContainEqual({
      routeKey: 'GET /api/a',
      firstSeenAtMs: T0,
      lastOkAtMs: T0 + 2 * HOUR,
    });
    expect(state.snapshot().refusalKeys).toEqual([
      { refusalKey: 'api:GET /api/a:403', firstSeenAtMs: T0 },
    ]);
    // The route last seen 5 days before T0 falls past the 7-day retention by T0 + 3 days.
    commit(state, T0 + 3 * DAY);
    expect(state.snapshot().servedRoutes.map(record => record.routeKey)).toEqual(['GET /api/a']);
  });

  it('stores no episode the production schema would reject, and prunes closed ones past the flap window', () => {
    const state = createReplaySignalState();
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
    commit(state, T0, {
      episodes: [
        {
          fingerprint: finding.fingerprint,
          episode: createClosedEpisode(),
          finding,
          dispatchedOpen: false,
        },
        {
          fingerprint: 'sig_v1_fedcba9876543210',
          episode: createClosedEpisode(),
          finding: { ...finding, fingerprint: 'not-a-fingerprint' },
          dispatchedOpen: false,
        },
      ],
    });
    expect(state.snapshot().episodes.map(episode => episode.fingerprint)).toEqual([
      'sig_v1_0123456789abcdef',
    ]);
    commit(state, T0 + 25 * HOUR);
    expect(state.snapshot().episodes).toEqual([]);
  });

  it('bounds history keys per run and drops oversized keys', () => {
    const state = createReplaySignalState();
    const long = 'x'.repeat(MAX_HISTORY_KEY_CHARS + 1);
    const flood = Array.from({ length: MAX_NEW_HISTORY_KEYS_PER_RUN + 1 }, (_, index) => index);
    commit(state, T0, {
      servedSightings: [
        { routeKey: long, atMs: T0, ok: true },
        ...flood.map(index => ({
          routeKey: `POST /api/trpc/flood.${index}`,
          atMs: T0,
          ok: true,
        })),
      ],
      refusalSightings: [
        { refusalKey: long, atMs: T0 },
        ...flood.map(index => ({ refusalKey: `api|flood-${index}`, atMs: T0 })),
      ],
    });

    const snapshot = state.snapshot();
    expect(snapshot.servedRoutes).toHaveLength(MAX_NEW_HISTORY_KEYS_PER_RUN);
    expect(snapshot.refusalKeys).toHaveLength(MAX_NEW_HISTORY_KEYS_PER_RUN);
    expect(snapshot.servedRoutes.some(row => row.routeKey === long)).toBe(false);
    expect(snapshot.refusalKeys.some(row => row.refusalKey === long)).toBe(false);
  });

  it('adds nothing past the total bound but keeps updating known keys', () => {
    const state = createReplaySignalState();
    for (let offset = 0; offset < MAX_HISTORY_KEYS; offset += MAX_NEW_HISTORY_KEYS_PER_RUN) {
      commit(state, T0 - DAY, {
        servedSightings: Array.from({ length: MAX_NEW_HISTORY_KEYS_PER_RUN }, (_, index) => ({
          routeKey: `POST /known/${offset + index}`,
          atMs: T0 - DAY,
          ok: true,
        })),
      });
    }
    expect(state.snapshot().servedRoutes).toHaveLength(MAX_HISTORY_KEYS);

    commit(state, T0, {
      servedSightings: [
        { routeKey: 'POST /known/0', atMs: T0, ok: true },
        { routeKey: 'POST /new', atMs: T0, ok: true },
      ],
    });

    const { servedRoutes } = state.snapshot();
    expect(servedRoutes).toHaveLength(MAX_HISTORY_KEYS);
    expect(servedRoutes.some(row => row.routeKey === 'POST /new')).toBe(false);
    expect(servedRoutes.find(row => row.routeKey === 'POST /known/0')?.lastOkAtMs).toBe(T0);
  });

  it('prunes routes and refusal keys on the production retention cutoffs', () => {
    const state = createReplaySignalState();
    const routeCutoff = T0 - SERVED_ROUTE_RETENTION_MS - HISTORY_REFRESH_MS;
    const refusalCutoff = T0 - REFUSAL_KEY_RETENTION_MS - HISTORY_REFRESH_MS;
    commit(state, T0, {
      servedSightings: [
        { routeKey: 'GET /api/at-cutoff', atMs: routeCutoff, ok: true },
        { routeKey: 'GET /api/past-cutoff', atMs: routeCutoff - 1, ok: true },
      ],
      refusalSightings: [
        { refusalKey: 'api|at-cutoff', atMs: refusalCutoff },
        { refusalKey: 'api|past-cutoff', atMs: refusalCutoff - 1 },
      ],
    });

    const snapshot = state.snapshot();
    expect(snapshot.servedRoutes.map(row => row.routeKey)).toEqual(['GET /api/at-cutoff']);
    expect(snapshot.refusalKeys.map(row => row.refusalKey)).toEqual(['api|at-cutoff']);
  });
});

const brokenRow = {
  project: 'kilocode-app',
  surface: 'api',
  method: 'POST',
  route: '/api/broken',
  okCount: 0,
  failCount: 30,
  failingActors: 5,
};

/** A state whose baseline is complete and where `brokenRow`'s route worked a day ago. */
function baselineCompleteState(): ReplaySignalState {
  const state = createReplaySignalState();
  const sourceBaseline = {
    startedAtMs: T0 - 30 * DAY,
    backfilledFromMs: T0 - 60 * DAY,
    backfillFailures: 0,
  };
  const baseline = { ...sourceBaseline, lastInvariantCompletedHourMs: null };
  state.commit({
    nowMs: T0 - DAY,
    baseline,
    sourceBaselines: {
      kilo_audit: sourceBaseline,
      vercel_events: sourceBaseline,
      cloudflare_logpush: sourceBaseline,
      cloudflare_workers_uts: sourceBaseline,
    },
    episodes: [],
    servedSightings: [
      { routeKey: routeAggregateKey(brokenRow), atMs: T0 - 2 * DAY, ok: false },
      { routeKey: routeAggregateKey(brokenRow), atMs: T0 - DAY, ok: true },
    ],
    refusalSightings: [],
    deployments: [],
  });
  return state;
}

describe('replay tick', () => {
  function tickClient(routeFailures: Array<Record<string, unknown>>): AxiomClient {
    return async <Row>(query: AxiomQuery<Row>): Promise<AxiomQueryResult<Row>> => {
      const rows = query.apl.includes('failingActors') ? routeFailures : [];
      return { status: 'ok', rows: rows.map(row => query.rowSchema.parse(row)) };
    };
  }

  it('emits the open payload once and the close after three clean ticks', async () => {
    const state = baselineCompleteState();
    const broken = tickClient([brokenRow]);
    const clean = tickClient([]);

    const open = await runReplayTick({ client: broken, state, nowMs: T0 });
    expect(open.complete).toBe(true);
    expect(open.payloads).toHaveLength(1);
    expect(open.payloads[0]).toMatchObject({ detectorId: 'zero_success', observedAtMs: T0 });
    expect(open.payloads[0]?.episode.state).toBe('open');

    const again = await runReplayTick({ client: broken, state, nowMs: T0 + 15 * MINUTE });
    expect(again.payloads).toEqual([]);

    for (const offset of [30, 45]) {
      const below = await runReplayTick({ client: clean, state, nowMs: T0 + offset * MINUTE });
      expect(below.payloads).toEqual([]);
    }
    const closed = await runReplayTick({ client: clean, state, nowMs: T0 + 60 * MINUTE });
    expect(closed.payloads).toHaveLength(1);
    expect(closed.payloads[0]?.episode.state).toBe('closed');
    expect(closed.payloads[0]?.fingerprint).toBe(open.payloads[0]?.fingerprint);
  });

  it('emits zero_success when the vercel baseline is complete even if an extra source is incomplete', async () => {
    const state = createReplaySignalState();
    const baseline = {
      startedAtMs: T0 - 30 * DAY,
      backfilledFromMs: T0 - 60 * DAY,
      backfillFailures: 0,
      lastInvariantCompletedHourMs: null,
    };
    state.commit({
      nowMs: T0 - DAY,
      baseline,
      episodes: [],
      servedSightings: [
        { routeKey: routeAggregateKey(brokenRow), atMs: T0 - 2 * DAY, ok: false },
        { routeKey: routeAggregateKey(brokenRow), atMs: T0 - DAY, ok: true },
      ],
      refusalSightings: [],
      deployments: [],
    });
    const tick = await runReplayTick({
      client: tickClient([brokenRow]),
      state,
      nowMs: T0,
    });
    // The extra sources start collecting their own baselines now, widening baselineComplete.
    expect(tick.baselineComplete).toBe(false);
    expect(tick.payloads).toHaveLength(1);
    expect(tick.payloads[0]).toMatchObject({
      detectorId: 'zero_success',
      episode: { state: 'open' },
    });
  });

  it('marks a tick with truncated reads incomplete and emits nothing for it', async () => {
    const transport: ReplayTransport = async () => ({
      columns: ['route', 'n'],
      rows: [],
      truncated: true,
      isPartial: false,
    });
    const client = createReplayAxiomClient({ cutoffMs: () => T0, transport });
    const state = baselineCompleteState();
    const tick = await runReplayTick({ client, state, nowMs: T0 });
    expect(tick.complete).toBe(false);
    expect(tick.detectorStatus.zero_success).toBe('unavailable:row_limit_exceeded');
    expect(tick.payloads).toEqual([]);
  });

  it('replays the same window twice to identical payloads, the second time from cache', async () => {
    let calls = 0;
    const transport: ReplayTransport = async request => {
      calls += 1;
      if (request.apl.includes('failingActors')) {
        return okResult(
          [[brokenRow.project, brokenRow.surface, brokenRow.method, brokenRow.route, 0, 30, 5]],
          ['project', 'surface', 'method', 'route', 'okCount', 'failCount', 'failingActors']
        );
      }
      if (request.apl.includes('recentRequests')) {
        return okResult([], ['project', 'deploymentId', 'recentRequests', 'firstSeenMs']);
      }
      if (request.apl.includes('actorId')) {
        return okResult(
          [],
          ['project', 'surface', 'method', 'route', 'actorId', 'okCount', 'failCount']
        );
      }
      return okResult([], ['project', 'surface', 'route', 'status', 'failCount', 'distinctActors']);
    };
    const cache = await tempCache();
    const client = createReplayAxiomClient({ cutoffMs: () => T0, transport, cache });

    const first = await runReplayTick({
      client,
      state: baselineCompleteState(),
      nowMs: T0,
    });
    const callsAfterFirst = calls;
    expect(first.payloads).toHaveLength(1);
    const second = await runReplayTick({
      client,
      state: baselineCompleteState(),
      nowMs: T0,
    });
    expect(second.payloads).toEqual(first.payloads);
    expect(second.complete).toBe(true);
    expect(calls).toBe(callsAfterFirst);
  });
});

describe('read-proxy contract parity', () => {
  it('uses the shared row cap, span cap, and redaction placeholders', () => {
    expect(REPLAY_PROXY_MAX_ROWS).toBe(INTERNAL_READ_PROXY_MAX_RESULT_ROWS);
    expect(INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS).toBe(7 * DAY);
    expect(Object.keys(REDACTION_PLACEHOLDERS).sort()).toEqual(
      Object.values(INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS).sort()
    );
    expect(INTERNAL_READ_PROXY_REDACTION_PLACEHOLDERS).toEqual({
      ip: '[ip]',
      secret: '[secret]',
      email: '[email]',
      truncated: '[truncated]',
    });
  });
});

describe('countDatasetRows', () => {
  it('chunks to the proxy 7-day span and sums', async () => {
    let calls = 0;
    const client: AxiomClient = async query => {
      calls += 1;
      return { status: 'ok', rows: [query.rowSchema.parse({ rowCount: 5 })] };
    };
    await expect(countDatasetRows(client, 'vercel', T0, T0 + 8 * DAY)).resolves.toBe(10);
    expect(calls).toBe(2);
  });

  it('throws instead of reporting an unavailable count as zero', async () => {
    const client: AxiomClient = async () => ({ status: 'unavailable', reason: 'partial' });
    await expect(countDatasetRows(client, 'vercel', T0, T0 + HOUR)).rejects.toThrow(/unavailable/);
  });

  it('rejects a dataset name that could break out of the APL string', async () => {
    const client: AxiomClient = async () => ({ status: 'ok', rows: [] });
    await expect(countDatasetRows(client, "x'] | take 1 //", T0, T0 + HOUR)).rejects.toThrow(
      /invalid dataset/
    );
  });
});

describe('replay cutoff: second sources and todatetime', () => {
  const cases: Array<[string, string]> = [
    [
      'union',
      `['vercel'] | union (['vercel'] | where _time >= datetime(2026-01-01T00:00:00.000Z)) | summarize n = count() by route`,
    ],
    ['join', `['vercel'] | join kind=inner (['vercel']) on route | summarize n = count() by route`],
    ['lookup', `['vercel'] | lookup (['vercel']) on route | summarize n = count() by route`],
    [
      'union behind a block comment',
      `['vercel'] | /* c */ union (['vercel']) | summarize n = count() by route`,
    ],
    [
      'union behind a line comment',
      `['vercel'] | // c\nunion (['vercel']) | summarize n = count() by route`,
    ],
    [
      'union behind a comment and a verbatim string',
      `['vercel'] | where u != @'\\' | /* c */ union (['vercel']) | summarize n = count() by route`,
    ],
    [
      'todatetime',
      `['vercel'] | where _time < todatetime('2999-01-01T00:00:00.000Z') | summarize n = count() by route`,
    ],
  ];
  it.each(cases)('rejects %s past the cutoff and sends nothing', async (_name, apl) => {
    const sent: string[] = [];
    const client = createReplayAxiomClient({
      cutoffMs: () => T0,
      transport: async request => {
        sent.push(request.apl);
        return okResult([]);
      },
    });
    await expect(
      client({ apl, startMs: T0 - HOUR, endMs: T0, rowSchema: RowSchema, maxRows: 100 })
    ).rejects.toBeInstanceOf(ReplayCutoffError);
    expect(sent).toEqual([]);
  });
});

describe('actor identity through proxy redaction', () => {
  // TEST-NET-2 documentation addresses, as the raw `actorId` values Axiom would return.
  const RAW_ACTORS = ['198.51.100.1', '198.51.100.2', '198.51.100.3'];
  const surrogateOf = (index: number) => `${'a'.repeat(63)}${index}`;

  it('the proxy redaction collapses raw IPs and leaves a hash surrogate intact', () => {
    expect(RAW_ACTORS.map(actor => redactSensitive(actor))).toEqual(['[ip]', '[ip]', '[ip]']);
    expect(redactSensitive(surrogateOf(1))).toBe(surrogateOf(1));
  });

  /** Axiom plus the proxy: string cells pass the proxy's real redaction before returning. */
  function proxyTransport(sent: string[]): ReplayTransport {
    const viaProxy = (columns: string[], rows: unknown[][]): ReplayTransportResult => ({
      columns,
      rows: rows.map(row =>
        row.map(cell => (typeof cell === 'string' ? redactSensitive(cell) : cell))
      ),
      truncated: false,
      isPartial: false,
    });
    return async request => {
      sent.push(request.apl);
      if (request.apl.includes('failingActors')) {
        return viaProxy(
          ['project', 'surface', 'method', 'route', 'okCount', 'failCount', 'failingActors'],
          []
        );
      }
      if (request.apl.includes('recentRequests')) {
        return viaProxy(['project', 'deploymentId', 'recentRequests', 'firstSeenMs'], []);
      }
      if (request.apl.includes('by project, surface, method, route, actorId')) {
        const surrogated = request.apl.includes(ACTOR_SURROGATE);
        return viaProxy(
          ['project', 'surface', 'method', 'route', 'actorId', 'okCount', 'failCount'],
          RAW_ACTORS.map((actor, index) => [
            'kilocode-app',
            'api',
            'POST',
            '/api/loop',
            surrogated ? surrogateOf(index) : actor,
            0,
            40,
          ])
        );
      }
      return viaProxy(['project', 'surface', 'route', 'status', 'failCount', 'distinctActors'], []);
    };
  }

  it('fires repetition_loop: sent APL surrogates the actor, three actors stay distinct', async () => {
    const sent: string[] = [];
    const client = createReplayAxiomClient({
      cutoffMs: () => T0,
      transport: proxyTransport(sent),
    });
    const tick = await runReplayTick({
      client,
      state: baselineCompleteState(),
      nowMs: T0,
    });
    expect(tick.complete).toBe(true);
    expect(tick.payloads).toHaveLength(1);
    expect(tick.payloads[0]).toMatchObject({ detectorId: 'repetition_loop' });
    expect(tick.payloads[0]?.evidence.distinctActors).toBe(3);
    const actorQueries = sent.filter(apl =>
      apl.includes('by project, surface, method, route, actorId')
    );
    expect(actorQueries.length).toBeGreaterThan(0);
    for (const apl of actorQueries) {
      expect(apl).toContain(ACTOR_SURROGATE);
      expect(apl).not.toContain(ACTOR_IP_SOURCE);
    }
  });

  it('keeps the actor of a request without an IP empty, so it never counts as an actor', () => {
    expect(ACTOR_SURROGATE).toBe(
      "actorId = iff(isempty(tostring(['request.ip'])), '', hash_sha256(tostring(['request.ip'])))"
    );
  });

  it('accepts a URL inside a string literal, which is not a comment', async () => {
    const sent: string[] = [];
    const client = createReplayAxiomClient({
      cutoffMs: () => T0,
      transport: async request => {
        sent.push(request.apl);
        return okResult([]);
      },
    });
    await client({
      apl: `['vercel'] | where url != 'https://example.test' | summarize n = count() by route`,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: RowSchema,
      maxRows: 100,
    });
    expect(sent).toHaveLength(1);
  });

  it('fails a read closed when an actorId still arrives as a redaction placeholder', async () => {
    const ActorSchema = z.object({ route: z.string(), actorId: z.string() });
    const client = createReplayAxiomClient({
      cutoffMs: () => T0,
      transport: async () =>
        okResult([['/api/loop', redactSensitive(RAW_ACTORS[0] ?? '')]], ['route', 'actorId']),
    });
    const result = await client({
      apl: `['vercel']\n| summarize n = count() by route, actorId`,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: ActorSchema,
      maxRows: 100,
    });
    expect(result).toEqual({ status: 'unavailable', reason: 'invalid_response' });
  });
});

describe('baseline lead-in', () => {
  it('refuses lead-ins that cannot finish the baseline, accepts a full day at 5 minutes', () => {
    expect(BASELINE_LEAD_IN_TICKS).toBe(224);
    expect(checkBaselineLeadIn({ startMs: T0, emitFromMs: T0, stepMs: 5 * MINUTE }).ok).toBe(false);
    expect(
      checkBaselineLeadIn({ startMs: T0, emitFromMs: T0 + 12 * HOUR, stepMs: 5 * MINUTE }).ok
    ).toBe(false);
    // 56 hours at 30 minutes: enough elapsed days of backfill span, too few slices.
    expect(
      checkBaselineLeadIn({ startMs: T0, emitFromMs: T0 + 56 * HOUR, stepMs: 30 * MINUTE }).ok
    ).toBe(false);
    expect(checkBaselineLeadIn({ startMs: T0, emitFromMs: T0 + DAY, stepMs: 5 * MINUTE }).ok).toBe(
      true
    );
  });

  it('a cold tick reports baselineComplete=false, so the script cannot count it as quiet', async () => {
    const empty: AxiomClient = async () => ({ status: 'ok', rows: [] });
    const tick = await runReplayTick({
      client: empty,
      state: createReplaySignalState(),
      nowMs: T0,
    });
    expect(tick.complete).toBe(true);
    expect(tick.baselineComplete).toBe(false);
    expect(tick.payloads).toEqual([]);
  });
});

describe('tick grid', () => {
  it('accepts only bounds on production ticks', () => {
    expect(onTickGrid(T0, T0 + 5 * MINUTE, T0 + DAY)).toBe(true);
    expect(onTickGrid(T0 + 2 * MINUTE, T0 + DAY)).toBe(false);
    expect(onTickGrid(T0, T0 + DAY + 3 * MINUTE)).toBe(false);
  });
});

describe('settled replay window', () => {
  it('requires the end at least 30 minutes before now', () => {
    const now = T0 + 100 * DAY;
    expect(replayWindowSettled(now - 29 * MINUTE, now)).toBe(false);
    expect(replayWindowSettled(now - 30 * MINUTE, now)).toBe(true);
    expect(replayWindowSettled(now + HOUR, now)).toBe(false);
  });
});

describe('paced transport', () => {
  it('paces request starts and retries rate limits honoring retry-after', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const starts: number[] = [];
    let attempts = 0;
    const inner: ReplayTransport = async () => {
      starts.push(now);
      attempts += 1;
      if (attempts === 1) {
        const error = new ReplayTransportError('kilo-read apl status rate_limited');
        error.retryAfterSeconds = 3;
        throw error;
      }
      if (attempts === 2)
        throw new ReplayTransportError('kilo-read apl failed: Request failed (429): rate_limited');
      return okResult([['/api/x', 1]]);
    };
    const paced = createPacedTransport(inner, {
      minIntervalMs: 1_000,
      sleep: async ms => {
        sleeps.push(ms);
        now += ms;
      },
      nowMs: () => now,
    });
    const client = createReplayAxiomClient({ cutoffMs: () => T0, transport: paced.transport });
    const result = await client({
      apl: SUMMARIZE_APL,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: RowSchema,
      maxRows: 100,
    });
    expect(result).toEqual({ status: 'ok', rows: [{ route: '/api/x', n: 1 }] });
    expect(attempts).toBe(3);
    expect(paced.callCount()).toBe(3);
    expect(sleeps).toContain(3_000);
    expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBeGreaterThanOrEqual(1_000);
    expect((starts[2] ?? 0) - (starts[1] ?? 0)).toBeGreaterThanOrEqual(1_000);
  });

  it('does not retry a non-rate-limit failure', async () => {
    let attempts = 0;
    const paced = createPacedTransport(
      async () => {
        attempts += 1;
        throw new Error('boom');
      },
      { minIntervalMs: 0, sleep: async () => undefined, nowMs: () => 0 }
    );
    const client = createReplayAxiomClient({ cutoffMs: () => T0, transport: paced.transport });
    const result = await client({
      apl: SUMMARIZE_APL,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: RowSchema,
      maxRows: 100,
    });
    expect(result).toEqual({ status: 'unavailable', reason: 'fetch_failed' });
    expect(attempts).toBe(1);
  });
});

describe('parseKiloReadResult', () => {
  const valid = {
    status: 'ok',
    columns: [
      { name: 'route', type: 'string' },
      { name: 'n', type: 'long' },
    ],
    rows: [['/api/a', 2]],
    rowCount: 1,
    truncated: false,
    isPartial: false,
    isEstimate: false,
    durationMs: 3,
  };

  it('maps a contract-valid body', () => {
    expect(parseKiloReadResult(JSON.stringify(valid))).toEqual({
      columns: ['route', 'n'],
      rows: [['/api/a', 2]],
      truncated: false,
      isPartial: false,
    });
  });

  it('throws when completeness fields are missing, instead of reading quiet', () => {
    expect(() => parseKiloReadResult(JSON.stringify({ status: 'ok' }))).toThrow(
      ReplayTransportError
    );
  });

  it('throws on a row-count or row-width mismatch', () => {
    expect(() => parseKiloReadResult(JSON.stringify({ ...valid, rowCount: 2 }))).toThrow(
      ReplayTransportError
    );
    expect(() => parseKiloReadResult(JSON.stringify({ ...valid, rows: [['/api/a']] }))).toThrow(
      ReplayTransportError
    );
  });

  it('throws a rate-limited status with its retry-after attached', () => {
    let caught: unknown;
    try {
      parseKiloReadResult(JSON.stringify({ status: 'rate_limited', retryAfterSeconds: 9 }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReplayTransportError);
    expect(caught).toMatchObject({ retryAfterSeconds: 9 });
    expect(() => parseKiloReadResult('not json')).toThrow(ReplayTransportError);
  });
});

describe('cache file permissions', () => {
  const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

  it('holds the cache dir at 0700 and new entries at 0600, and touches nothing else inside', async () => {
    const root = await mkdtemp(join(tmpdir(), 'o11y-replay-modes-'));
    tempDirs.push(root);
    const cacheDir = join(root, 'cache');
    await mkdir(cacheDir);
    await chmod(cacheDir, 0o755);
    const key = replayCacheKey('apl', 1, 2);
    const existing = join(cacheDir, `${key}.json`);
    await writeFile(existing, JSON.stringify(okResult([['/api/a', 1]])), { mode: 0o644 });
    await chmod(existing, 0o644);
    // The operator's own subdirectory and executable file sharing the directory.
    const subdir = join(cacheDir, 'out');
    await mkdir(subdir);
    await chmod(subdir, 0o755);
    const script = join(cacheDir, 'tool.sh');
    await writeFile(script, '#!/bin/sh\n', { mode: 0o755 });
    await chmod(script, 0o755);
    expect(await modeOf(cacheDir)).toBe(0o755);

    const cache = createDiskResponseCache(cacheDir);
    // The pre-existing entry stays readable (cache format unchanged); the 0700
    // directory protects it, so its own mode is left alone.
    expect(await cache.get(key)).toEqual(okResult([['/api/a', 1]]));
    expect(await modeOf(cacheDir)).toBe(0o700);
    expect(await modeOf(existing)).toBe(0o644);
    expect(await modeOf(subdir)).toBe(0o755);
    expect(await modeOf(script)).toBe(0o755);

    const freshKey = replayCacheKey('other', 1, 2);
    await cache.set(freshKey, okResult([]));
    expect(await modeOf(join(cacheDir, `${freshKey}.json`))).toBe(0o600);
    expect(await modeOf(subdir)).toBe(0o755);
    expect(await modeOf(script)).toBe(0o755);
  });
});

describe('paced transport concurrency', () => {
  function fakeClock() {
    let now = 0;
    return {
      nowMs: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
    };
  }

  it('paces starts and allows at most 4 queries in flight', async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    const gate = Promise.withResolvers<void>();
    const inner: ReplayTransport = async () => {
      starts.push(clock.nowMs());
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await gate.promise;
      concurrent -= 1;
      return okResult([]);
    };
    const paced = createPacedTransport(inner, {
      minIntervalMs: 1_000,
      maxInFlight: 4,
      sleep: clock.sleep,
      nowMs: clock.nowMs,
    });
    const request = { apl: 'q', startMs: 0, endMs: 1, maxRows: 1 };
    const running = Promise.all(Array.from({ length: 8 }, () => paced.transport(request)));
    // Four start and block on the gate; the in-flight cap holds the rest back.
    await vi.waitFor(() => expect(starts).toHaveLength(4));
    expect(maxConcurrent).toBe(4);
    gate.resolve();
    await running;
    expect(paced.callCount()).toBe(8);
    expect(maxConcurrent).toBeLessThanOrEqual(4);
    const sorted = [...starts].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) {
      expect((sorted[i] ?? 0) - (sorted[i - 1] ?? 0)).toBeGreaterThanOrEqual(1_000);
    }
  });

  it('pauses new starts while a rate-limited attempt backs off', async () => {
    const clock = fakeClock();
    const starts: number[] = [];
    let attempts = 0;
    const inner: ReplayTransport = async () => {
      starts.push(clock.nowMs());
      attempts += 1;
      if (attempts === 1) {
        const error = new ReplayTransportError('kilo-read apl status rate_limited');
        error.retryAfterSeconds = 3;
        throw error;
      }
      return okResult([]);
    };
    const paced = createPacedTransport(inner, {
      minIntervalMs: 1_000,
      maxInFlight: 4,
      sleep: clock.sleep,
      nowMs: clock.nowMs,
    });
    const request = { apl: 'q', startMs: 0, endMs: 1, maxRows: 1 };
    await Promise.all([
      paced.transport(request),
      paced.transport(request),
      paced.transport(request),
    ]);
    expect(attempts).toBe(4);
    expect(starts[0]).toBe(0);
    for (const start of starts.slice(1)) expect(start).toBeGreaterThanOrEqual(3_000);
  });
});

describe('bucket count memory', () => {
  // 600 rows: too many for the step-down (which needs at most 500 at one bucket),
  // so the remembered 4 holds across ticks in the first test.
  const all = Array.from({ length: 600 }, (_, i) => [`/api/r${i}`, i]);
  function splittingTransport(sent: string[]): ReplayTransport {
    return async request => {
      sent.push(request.apl);
      const bucket = /% 4\) == (\d+)/.exec(request.apl);
      if (bucket === null) {
        return { columns: ['route', 'n'], rows: [], truncated: true, isPartial: false };
      }
      return okResult(all.filter((_, i) => i % 4 === Number(bucket[1])));
    };
  }
  const laterApl = [
    `['vercel']`,
    `| where _time >= datetime(2026-01-01T02:00:00.000Z) and _time < datetime(2026-01-01T03:00:00.000Z)`,
    '| summarize n = count() by route',
  ].join('\n');

  it('blanks literals out of the shape, so one shape covers every tick window', () => {
    expect(queryShape(laterApl)).toBe(queryShape(SUMMARIZE_APL));
  });

  it('starts at the remembered bucket count and returns the same rows as a cold run', async () => {
    let cutoff = T0;
    const sent: string[] = [];
    const client = createReplayAxiomClient({
      cutoffMs: () => cutoff,
      transport: splittingTransport(sent),
    });
    const cold = await client({
      apl: SUMMARIZE_APL,
      startMs: T0 - HOUR,
      endMs: T0,
      rowSchema: RowSchema,
      maxRows: 1_000,
    });
    expect(cold.status).toBe('ok');
    expect(sent).toHaveLength(5);

    sent.length = 0;
    cutoff = T0 + 2 * HOUR;
    const warm = await client({
      apl: laterApl,
      startMs: T0 + HOUR,
      endMs: T0 + 2 * HOUR,
      rowSchema: RowSchema,
      maxRows: 1_000,
    });
    expect(warm).toEqual(cold);
    expect(sent).toHaveLength(4);
    expect(sent.every(apl => apl.includes('% 4) =='))).toBe(true);

    const freshSent: string[] = [];
    const fresh = createReplayAxiomClient({
      cutoffMs: () => T0 + 2 * HOUR,
      transport: splittingTransport(freshSent),
    });
    const coldAgain = await fresh({
      apl: laterApl,
      startMs: T0 + HOUR,
      endMs: T0 + 2 * HOUR,
      rowSchema: RowSchema,
      maxRows: 1_000,
    });
    expect(coldAgain).toEqual(cold);
    expect(freshSent).toHaveLength(5);
  });

  it('steps back down after one large tick so small ticks cost one request, rows unchanged', async () => {
    const small = Array.from({ length: 8 }, (_, i) => [`/api/r${i}`, i]);
    let large = true;
    const sent: string[] = [];
    const transport: ReplayTransport = async request => {
      sent.push(request.apl);
      const bucket = /% 4\) == (\d+)/.exec(request.apl);
      if (bucket === null) {
        return large
          ? { columns: ['route', 'n'], rows: [], truncated: true, isPartial: false }
          : okResult(small);
      }
      return okResult(small.filter((_, i) => i % 4 === Number(bucket[1])));
    };
    let cutoff = T0;
    const client = createReplayAxiomClient({ cutoffMs: () => cutoff, transport });
    const query = (apl: string, startMs: number, endMs: number) => ({
      apl,
      startMs,
      endMs,
      rowSchema: RowSchema,
      maxRows: 100,
    });
    const sortedRows = (result: AxiomQueryResult<{ route: string; n: number }>) =>
      result.status === 'ok' ? [...result.rows].sort((a, b) => a.n - b.n) : result;

    const largeRun = await client(query(SUMMARIZE_APL, T0 - HOUR, T0));
    expect(largeRun.status).toBe('ok');
    expect(sent).toHaveLength(5);

    // The large read returned 8 rows, which fit one bucket with room to spare, so
    // the next tick of this shape starts at a single request.
    sent.length = 0;
    large = false;
    cutoff = T0 + 2 * HOUR;
    const smallRun = await client(query(laterApl, T0 + HOUR, cutoff));
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('% 4)');
    expect(sortedRows(smallRun)).toEqual(sortedRows(largeRun));

    const fresh = createReplayAxiomClient({
      cutoffMs: () => cutoff,
      transport: async () => okResult(small),
    });
    expect(await fresh(query(laterApl, T0 + HOUR, cutoff))).toEqual(smallRun);

    // A large tick after the step-down escalates again within the same query.
    sent.length = 0;
    large = true;
    cutoff = T0 + 4 * HOUR;
    const again = await client(query(SUMMARIZE_APL, T0 + 3 * HOUR, cutoff));
    expect(sent).toHaveLength(5);
    expect(sortedRows(again)).toEqual(sortedRows(largeRun));
  });
});

describe('real ancestor path resolution', () => {
  it('sees through a symlink into the repo', async () => {
    const root = await mkdtemp(join(tmpdir(), 'o11y-replay-paths-'));
    tempDirs.push(root);
    const repo = join(root, 'repo');
    await mkdir(join(repo, 'sub'), { recursive: true });
    const link = join(root, 'link');
    await symlink(repo, link, 'dir');

    const realRepo = resolveRealAncestorPath(repo);
    expect(realRepo).toBe(await realpath(repo));
    const throughLink = resolveRealAncestorPath(join(link, 'sub', 'new-cache'));
    expect(throughLink).toBe(join(realRepo, 'sub', 'new-cache'));
    expect(isWithinDir(throughLink, realRepo)).toBe(true);
    expect(isWithinDir(resolveRealAncestorPath(join(root, 'elsewhere')), realRepo)).toBe(false);
  });

  it('refuses a dangling symlink into the repo instead of judging its parent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'o11y-replay-paths-'));
    tempDirs.push(root);
    const repo = join(root, 'repo');
    await mkdir(repo, { recursive: true });
    // The target does not exist yet: following the link would create it inside the repo.
    const dangling = join(root, 'out.jsonl');
    await symlink(join(repo, 'not-created.jsonl'), dangling);
    expect(() => resolveRealAncestorPath(dangling)).toThrow(/dangling symlink/);
    expect(() => resolveRealAncestorPath(join(dangling, 'sub'))).toThrow(/dangling symlink/);
  });
});
