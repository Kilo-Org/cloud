import { describe, expect, it } from 'vitest';

import { STS_DENIED_PROBE_APL_EXCLUSION } from '@kilocode/sts-contracts';

import type { AxiomClient, AxiomQuery, AxiomQueryFailure, AxiomQueryResult } from './axiom';
import {
  detectNewRefusalReason,
  evaluateNewRefusalReason,
  refusalIdentity,
  refusalKey,
  type RefusalAggregate,
  type SignalFinding,
} from './detectors';
import { FLAP_WINDOW_MS } from './episode-machine';
import { parseSignalConfig, runSignalRunner, type StoredSignalEpisode } from './runner';
import {
  createReplaySignalState,
  guardReplayQuery,
  mergeReplaySourceStatus,
  runReplayTick,
} from './replay-client';
import {
  EXTRA_REFUSAL_SOURCE_IDS,
  REFUSAL_KEY_RETENTION_MS,
  REFUSAL_SOURCE_IDS,
  type RefusalSourceId,
  type SignalStateSnapshot,
} from './state-types';
import {
  cloudflareLogpushRefusalApl,
  cloudflareWorkersUtsRefusalApl,
  kiloAuditRefusalApl,
  vercelEventRefusalApl,
} from './telemetry';
import { evaluateSignals, isBaselineComplete } from './tick';

const T0 = Date.UTC(2026, 11, 22, 1, 0, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const COMPLETE_SOURCE_BASELINE = {
  startedAtMs: T0 - 30 * DAY,
  backfilledFromMs: T0 - 60 * DAY,
  backfillFailures: 0,
};
const COMPLETE_BASELINE = { ...COMPLETE_SOURCE_BASELINE, lastInvariantCompletedHourMs: null };
const INCOMPLETE_BASELINE = {
  startedAtMs: T0,
  backfilledFromMs: T0,
  backfillFailures: 0,
};

type QueryKind =
  | 'routeFailures'
  | 'actorLoops'
  | 'refusals'
  | 'keySightings'
  | 'deployments'
  | 'kiloAudit'
  | 'vercelEvents'
  | 'cloudflareLogpush'
  | 'cloudflareWorkersUts'
  | 'other';

type QueryRows = readonly Record<string, unknown>[];
type QueryHandler = QueryRows | ((query: AxiomQuery<unknown>) => QueryRows);

function queryKind(apl: string): QueryKind {
  if (apl.includes('failingActors')) return 'routeFailures';
  if (apl.includes('by project, surface, method, route, actorId')) return 'actorLoops';
  if (apl.includes('by project, surface, route, status')) return 'refusals';
  if (apl.includes('by surface, method, route, status')) return 'keySightings';
  if (apl.includes('firstSeenMs') || apl.includes('recentRequests')) return 'deployments';
  if (apl.includes("['kilo-audit']")) return 'kiloAudit';
  if (apl.includes('parse_json(message)')) return 'vercelEvents';
  if (apl.includes("['cloudflare-logpush']")) return 'cloudflareLogpush';
  if (apl.includes("['cloudflare-workers-uts']")) return 'cloudflareWorkersUts';
  return 'other';
}

function fakeClient(args: {
  rows?: Partial<Record<QueryKind, QueryHandler>>;
  unavailable?: Partial<Record<QueryKind, { reason: AxiomQueryFailure; httpStatus?: number }>>;
}): { client: AxiomClient; calls: QueryKind[] } {
  const calls: QueryKind[] = [];
  const client: AxiomClient = async <Row>(query: AxiomQuery<Row>) => {
    const kind = queryKind(query.apl);
    calls.push(kind);
    const unavailable = args.unavailable?.[kind];
    if (unavailable !== undefined) {
      return {
        status: 'unavailable',
        reason: unavailable.reason,
        ...(unavailable.httpStatus === undefined ? {} : { httpStatus: unavailable.httpStatus }),
      } as AxiomQueryResult<Row>;
    }
    const handler = args.rows?.[kind];
    const raw =
      handler === undefined
        ? []
        : typeof handler === 'function'
          ? handler(query as unknown as AxiomQuery<unknown>)
          : handler;
    return {
      status: 'ok',
      rows: raw.map(row => query.rowSchema.parse(row)),
    };
  };
  return { client, calls };
}

function completeExtraBaselines(): Partial<
  Record<RefusalSourceId, typeof COMPLETE_SOURCE_BASELINE>
> {
  return {
    kilo_audit: COMPLETE_SOURCE_BASELINE,
    vercel_events: COMPLETE_SOURCE_BASELINE,
    cloudflare_logpush: COMPLETE_SOURCE_BASELINE,
    cloudflare_workers_uts: COMPLETE_SOURCE_BASELINE,
  };
}

function snapshot(overrides: Partial<SignalStateSnapshot> = {}): SignalStateSnapshot {
  return {
    baseline: COMPLETE_BASELINE,
    sourceBaselines: completeExtraBaselines(),
    episodes: [],
    servedRoutes: [],
    refusalKeys: [],
    deployments: [],
    ...overrides,
  };
}

const KILO_AUDIT_STS_ROW = {
  src: 'service:sts:exchange',
  event: 'sts.token_exchange.refused',
  reason: 'fresh sign-in required',
  failCount: 2,
  distinctActors: 1,
};
const KILO_AUDIT_UTS_ROW = {
  src: 'service:uts:sign_in',
  event: 'uts.sign_in_resolve.denied',
  reason: 'invalid nonce',
  failCount: 2,
  distinctActors: 0,
};
const VERCEL_EVENT_ROW = {
  project: 'kilocode-ai-gateway',
  event: 'byok_billing_mismatch',
  reason: 'fresh sign-in required',
  failCount: 2,
};
const CLOUDFLARE_LOGPUSH_ROW = { script: 'o11y', status: 502, failCount: 2 };
const CLOUDFLARE_WORKERS_UTS_ROW = {
  event: 'uts.sign_in_resolve.refused',
  reason: 'invalid nonce',
  failCount: 2,
};

function allSourceRows(): Partial<Record<QueryKind, QueryRows>> {
  return {
    kiloAudit: [KILO_AUDIT_STS_ROW, KILO_AUDIT_UTS_ROW],
    vercelEvents: [VERCEL_EVENT_ROW],
    cloudflareLogpush: [CLOUDFLARE_LOGPUSH_ROW],
    cloudflareWorkersUts: [CLOUDFLARE_WORKERS_UTS_ROW],
  };
}

function priorIdentity(
  surface: RefusalAggregate['surface'],
  event: string,
  reason: string,
  source?: RefusalSourceId
): string {
  return refusalIdentity(
    surface ?? 'api',
    refusalKey({ route: '/x', status: 403, event, reason }),
    source
  );
}

const ALL_SOURCE_PRIOR_KEYS = [
  priorIdentity('worker', 'sts.token_exchange.refused', 'fresh sign-in required', 'kilo_audit'),
  priorIdentity('worker', 'uts.sign_in_resolve.denied', 'invalid nonce', 'kilo_audit'),
  priorIdentity('gateway', 'byok_billing_mismatch', 'fresh sign-in required', 'vercel_events'),
  priorIdentity('worker', 'worker.http_error.o11y', 'http_502', 'cloudflare_logpush'),
  priorIdentity('worker', 'uts.sign_in_resolve.refused', 'invalid nonce', 'cloudflare_workers_uts'),
];

function recordingFetch() {
  const requests: Array<{ body: Record<string, unknown> }> = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    requests.push({ body: body as Record<string, unknown> });
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  return { requests, fetchImpl };
}

const webhookConfig = parseSignalConfig({
  O11Y_SIGNALS_ENABLED: 'true',
  SIGNALS_DISPATCH_MODE: 'webhook',
  SIGNALS_WEBHOOK_URL: 'https://example.invalid/intake/o11y',
});

function findingFromAggregate(
  aggregate: Partial<RefusalAggregate> & Pick<RefusalAggregate, 'route' | 'status'>,
  source?: RefusalSourceId
): SignalFinding {
  const [finding] = evaluateNewRefusalReason(
    [
      {
        failCount: 2,
        distinctActors: 1,
        peakWindowActors: 1,
        ...(source === undefined ? {} : { source }),
        ...aggregate,
      },
    ],
    { priorRefusalKeys: new Set(), windowMinutes: 60 }
  );
  if (finding === undefined) throw new Error('expected a finding');
  return finding;
}

async function runRunner(args: {
  findings: readonly SignalFinding[];
  episodes: ReadonlyMap<string, StoredSignalEpisode>;
  observed?: readonly string[];
  baselineSources?: readonly RefusalSourceId[];
  unavailableSources?: readonly RefusalSourceId[];
  config?: typeof webhookConfig;
  fetchImpl: typeof fetch;
  nowMs?: number;
  log?: (line: string) => void;
}) {
  const summary = await runSignalRunner(
    {
      findings: args.findings,
      observedDetectors: new Set(
        (args.observed ?? ['new_refusal_reason']) as Array<'new_refusal_reason'>
      ),
      baselineDetectors: new Set(),
      ...(args.baselineSources === undefined
        ? {}
        : { baselineSources: new Set(args.baselineSources) }),
      ...(args.unavailableSources === undefined
        ? {}
        : { unavailableSources: new Set(args.unavailableSources) }),
      episodes: args.episodes,
    },
    args.config ?? webhookConfig,
    {
      log: args.log ?? (() => undefined),
      fetchImpl: args.fetchImpl,
      nowMs: args.nowMs ?? T0,
      intakeToken: 'intake-token',
    }
  );
  const episodes = new Map(args.episodes);
  for (const [fingerprint, episode] of summary.changed) episodes.set(fingerprint, episode);
  return { summary, episodes };
}

describe('structured refusal sources', () => {
  it('maps and normalizes all four sources with their surfaces', async () => {
    const { client } = fakeClient({ rows: allSourceRows() });
    const evaluation = await evaluateSignals(client, snapshot(), T0);
    const refusals = evaluation.findings.filter(
      finding => finding.detectorId === 'new_refusal_reason'
    );
    expect(refusals).toHaveLength(5);

    const byMechanism = new Map(refusals.map(finding => [finding.mechanism, finding]));
    const sts = byMechanism.get(
      'new_refusal:kilo_audit:event:sts.token_exchange.refused|reason:fresh_sign-in_required'
    );
    expect(sts).toMatchObject({ surface: 'worker', source: 'kilo_audit' });
    expect(sts?.evidence.failCount).toBe(2);

    const kiloUts = byMechanism.get(
      'new_refusal:kilo_audit:event:uts.sign_in_resolve.denied|reason:invalid_nonce'
    );
    expect(kiloUts).toMatchObject({ surface: 'worker', source: 'kilo_audit' });

    const vercelEvent = byMechanism.get(
      'new_refusal:vercel_events:event:byok_billing_mismatch|reason:fresh_sign-in_required'
    );
    expect(vercelEvent).toMatchObject({ surface: 'gateway', source: 'vercel_events' });

    const logpush = byMechanism.get(
      'new_refusal:cloudflare_logpush:event:worker.http_error.o11y|reason:http_502'
    );
    expect(logpush).toMatchObject({ surface: 'worker', source: 'cloudflare_logpush' });
    expect(logpush?.evidence.distinctActors).toBe(0);
    expect(logpush?.mechanism).not.toContain('reason:other');

    const workersUts = byMechanism.get(
      'new_refusal:cloudflare_workers_uts:event:uts.sign_in_resolve.refused|reason:invalid_nonce'
    );
    expect(workersUts).toMatchObject({ surface: 'worker', source: 'cloudflare_workers_uts' });

    for (const source of REFUSAL_SOURCE_IDS) {
      expect(evaluation.sourceStatus[source]).toBe('ok');
    }
  });

  it('stays silent when every structured refusal reason is present in the prior 14d', async () => {
    const { client } = fakeClient({ rows: allSourceRows() });
    const evaluation = await evaluateSignals(
      client,
      snapshot({
        refusalKeys: ALL_SOURCE_PRIOR_KEYS.map(refusalKey => ({
          refusalKey,
          firstSeenAtMs: T0 - 2 * DAY,
        })),
      }),
      T0
    );
    expect(
      evaluation.findings.filter(finding => finding.detectorId === 'new_refusal_reason')
    ).toEqual([]);
  });

  it('fires structured refusals at two events with one or zero actors', () => {
    const rows = Array.from({ length: 2 }, (_, i) => ({
      route: '/cloudflare-workers-uts',
      method: 'POST',
      status: 403,
      actorId: 'only-actor',
      timestampMs: T0 + i,
      event: 'uts.sign_in_resolve.refused',
      reason: 'fresh sign-in required',
    }));
    const findings = detectNewRefusalReason(rows, {
      priorRefusalKeys: new Set(),
      windowMinutes: 60,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.mechanism).toContain('reason:fresh_sign-in_required');

    const actorless = evaluateNewRefusalReason(
      [
        {
          route: '/vercel-events',
          status: 403,
          event: 'byok_billing_mismatch',
          reason: 'invalid nonce',
          source: 'vercel_events',
          surface: 'gateway',
          failCount: 2,
          distinctActors: 0,
          peakWindowActors: 0,
        },
      ],
      { priorRefusalKeys: new Set(), windowMinutes: 60 }
    );
    expect(actorless).toHaveLength(1);

    expect(
      detectNewRefusalReason(rows.slice(0, 1), {
        priorRefusalKeys: new Set(),
        windowMinutes: 60,
      })
    ).toEqual([]);
  });

  it('gives the same refusal key from two sources distinct fingerprints and independent episodes', async () => {
    const findings = evaluateNewRefusalReason(
      [
        {
          route: '/kilo-audit',
          status: 403,
          event: 'shared.refused',
          reason: 'missing',
          source: 'kilo_audit',
          surface: 'worker',
          failCount: 2,
          distinctActors: 1,
          peakWindowActors: 1,
        },
        {
          route: '/cloudflare-workers-uts',
          status: 403,
          event: 'shared.refused',
          reason: 'missing',
          source: 'cloudflare_workers_uts',
          surface: 'worker',
          failCount: 3,
          distinctActors: 0,
          peakWindowActors: 0,
        },
      ],
      { priorRefusalKeys: new Set(), windowMinutes: 60 }
    );
    expect(findings).toHaveLength(2);
    expect(findings.map(finding => finding.source).sort()).toEqual([
      'cloudflare_workers_uts',
      'kilo_audit',
    ]);
    expect(findings.map(finding => finding.evidence.failCount).sort()).toEqual([2, 3]);
    const kilo = findings.find(finding => finding.source === 'kilo_audit');
    const workersUts = findings.find(finding => finding.source === 'cloudflare_workers_uts');
    if (kilo === undefined || workersUts === undefined) throw new Error('expected both findings');
    expect(kilo.fingerprint).not.toBe(workersUts.fingerprint);
    expect(kilo.mechanism).toBe('new_refusal:kilo_audit:event:shared.refused|reason:missing');
    expect(workersUts.mechanism).toBe(
      'new_refusal:cloudflare_workers_uts:event:shared.refused|reason:missing'
    );

    const { requests, fetchImpl } = recordingFetch();
    const opened = await runRunner({
      findings,
      episodes: new Map(),
      fetchImpl,
    });
    expect(opened.summary.dispatched).toBe(2);
    expect(requests.map(request => request.body.fingerprint).sort()).toEqual(
      [kilo.fingerprint, workersUts.fingerprint].sort()
    );
    expect(opened.episodes.get(kilo.fingerprint)?.episode.state).toBe('open');
    expect(opened.episodes.get(workersUts.fingerprint)?.episode.state).toBe('open');

    // Only kilo_audit keeps firing: cloudflare_workers_uts resolves on its own.
    let episodes = opened.episodes;
    for (let runIndex = 1; runIndex <= 3; runIndex++) {
      const run = await runRunner({
        findings: [kilo],
        episodes,
        fetchImpl,
        nowMs: T0 + runIndex * 5 * MINUTE,
      });
      episodes = run.episodes;
      expect(run.summary.dispatched).toBe(runIndex === 3 ? 1 : 0);
    }
    expect(episodes.get(kilo.fingerprint)).toMatchObject({
      episode: { state: 'open' },
      dispatchedOpen: true,
    });
    expect(episodes.get(workersUts.fingerprint)?.episode.state).toBe('closed');
  });

  it('keeps the HTTP-status floor at three distinct actors', () => {
    const rows = Array.from({ length: 2 }, (_, i) => ({
      route: '/github/link',
      method: 'POST',
      status: 403,
      actorId: `actor-${i}`,
      timestampMs: T0 + i,
    }));
    expect(
      detectNewRefusalReason(rows, { priorRefusalKeys: new Set(), windowMinutes: 60 })
    ).toEqual([]);
  });

  it('treats a reason from the source backfill slice as prior on the completion tick', async () => {
    const startedAtMs = T0 - DAY;
    const historyTargetMs = startedAtMs - REFUSAL_KEY_RETENTION_MS;
    const backfilledFromMs = historyTargetMs + 90 * MINUTE;
    const row = {
      event: 'sts.token_exchange.refused',
      reason: 'fresh sign-in required',
      failCount: 2,
      distinctActors: 1,
    };
    const { client } = fakeClient({
      rows: {
        kiloAudit: [{ src: 'service:sts:exchange', ...row }],
      },
    });
    const evaluation = await evaluateSignals(
      client,
      snapshot({
        sourceBaselines: {
          ...completeExtraBaselines(),
          kilo_audit: { startedAtMs, backfilledFromMs, backfillFailures: 0 },
        },
      }),
      T0
    );
    expect(evaluation.findings).toEqual([]);
    expect(evaluation.sourceBaselines.kilo_audit).toEqual({
      startedAtMs,
      backfilledFromMs: historyTargetMs,
      backfillFailures: 0,
    });
    expect(isBaselineComplete(evaluation.sourceBaselines.kilo_audit!, T0)).toBe(true);
  });
});

describe('refusal source queries', () => {
  it('bounds each query right after the dataset head and passes the replay cutoff guard', () => {
    const window = { startMs: T0 - HOUR, endMs: T0 };
    for (const apl of [
      kiloAuditRefusalApl(window),
      vercelEventRefusalApl(window),
      cloudflareLogpushRefusalApl(window),
      cloudflareWorkersUtsRefusalApl(window),
    ]) {
      const lines = apl.split('\n');
      expect(lines[0]).toMatch(/^\[/);
      expect(lines[1]).toContain('| where _time >= datetime(');
      expect(lines[1]).toContain('and _time < datetime(');
      expect(apl).not.toMatch(/\|\s*(?:WHERE|EXTEND|SUMMARIZE|TAKE)\b/);
      expect(guardReplayQuery(apl, window.startMs, window.endMs, T0)).toContain(
        '_time < datetime('
      );
    }
    expect(vercelEventRefusalApl(window)).not.toContain('parsed.error');
    expect(cloudflareWorkersUtsRefusalApl(window)).not.toContain('parsed.error');
  });

  it('excludes the STS denied probe and deduplicates weighted audit events', () => {
    const apl = kiloAuditRefusalApl({ startMs: T0 - HOUR, endMs: T0 });
    expect(apl).toContain(STS_DENIED_PROBE_APL_EXCLUSION);
    expect(apl).toContain("column_ifexists('data.attributes.reason', '')");
    expect(apl).toContain("column_ifexists('data.attributes.count', 1)");
    expect(apl).toContain('by id, src, event, reason');
    expect(apl).toContain('weight = max(weight)');
    expect(apl).toContain('take_any(actorId)');
    expect(apl).toContain('tolong(sum(weight))');
  });

  it('falls back from an empty parsed reason to parsed code', () => {
    const window = { startMs: T0 - HOUR, endMs: T0 };
    for (const apl of [vercelEventRefusalApl(window), cloudflareWorkersUtsRefusalApl(window)]) {
      expect(apl).toContain(
        'iff(isnotempty(tostring(parsed.reason)), tostring(parsed.reason), tostring(parsed.code))'
      );
      expect(apl).not.toContain('coalesce(');
      expect(apl).not.toContain('parsed.error');
    }
  });

  it('skips unselected sources without querying their datasets', async () => {
    const { client, calls } = fakeClient({ rows: { refusals: [] } });
    const evaluation = await evaluateSignals(client, snapshot(), T0, { sources: ['vercel'] });
    expect(evaluation.sourceStatus.vercel).toBe('ok');
    expect(Object.keys(evaluation.sourceStatus).sort()).toEqual([...REFUSAL_SOURCE_IDS].sort());
    for (const source of EXTRA_REFUSAL_SOURCE_IDS) {
      expect(evaluation.sourceStatus[source]).toBe('skipped');
      expect(evaluation.unavailableSources.has(source)).toBe(true);
    }
    expect(
      calls.filter(kind =>
        ['kiloAudit', 'vercelEvents', 'cloudflareLogpush', 'cloudflareWorkersUts'].includes(kind)
      )
    ).toEqual([]);
  });

  it('marks a replay tick incomplete on an extra-source backfill error', async () => {
    const state = createReplaySignalState();
    state.commit({
      nowMs: T0 - DAY,
      baseline: COMPLETE_BASELINE,
      sourceBaselines: {
        ...completeExtraBaselines(),
        kilo_audit: {
          startedAtMs: T0 - 30 * DAY,
          backfilledFromMs: T0 - 2 * DAY,
          backfillFailures: 0,
        },
      },
      episodes: [],
      servedSightings: [],
      refusalSightings: [],
      deployments: [],
    });
    const base = fakeClient({}).client;
    const client: AxiomClient = async <Row>(query: AxiomQuery<Row>) => {
      if (queryKind(query.apl) === 'kiloAudit' && query.endMs - query.startMs > HOUR) {
        return { status: 'unavailable', reason: 'http_error', httpStatus: 503 };
      }
      return base(query);
    };
    const tick = await runReplayTick({ client, state, nowMs: T0 });
    expect(tick.baselineComplete).toBe(false);
    expect(tick.complete).toBe(false);
  });

  it('aggregates sourceStatus across replay ticks by worst status', () => {
    expect(
      mergeReplaySourceStatus(
        { vercel: 'ok', kilo_audit: 'ok' },
        { vercel: 'ok', kilo_audit: 'unavailable' }
      )
    ).toEqual({ vercel: 'ok', kilo_audit: 'unavailable' });
    expect(mergeReplaySourceStatus({ vercel: 'unavailable' }, { vercel: 'ok' })).toEqual({
      vercel: 'unavailable',
    });
    expect(mergeReplaySourceStatus({ vercel: 'ok' }, { vercel: 'error' })).toEqual({
      vercel: 'error',
    });
    expect(mergeReplaySourceStatus({ vercel: 'error' }, { vercel: 'unavailable' })).toEqual({
      vercel: 'error',
    });
    expect(mergeReplaySourceStatus({}, { cloudflare_workers_uts: 'skipped' })).toEqual({
      cloudflare_workers_uts: 'skipped',
    });
  });

  it('marks a replay tick baselineIncomplete while an extra source baseline is incomplete', async () => {
    const incomplete = createReplaySignalState();
    incomplete.commit({
      nowMs: T0 - DAY,
      baseline: COMPLETE_BASELINE,
      episodes: [],
      servedSightings: [],
      refusalSightings: [],
      deployments: [],
    });
    const complete = createReplaySignalState();
    complete.commit({
      nowMs: T0 - DAY,
      baseline: COMPLETE_BASELINE,
      sourceBaselines: completeExtraBaselines(),
      episodes: [],
      servedSightings: [],
      refusalSightings: [],
      deployments: [],
    });
    const { client } = fakeClient({});
    expect((await runReplayTick({ client, state: incomplete, nowMs: T0 })).baselineComplete).toBe(
      false
    );
    expect((await runReplayTick({ client, state: complete, nowMs: T0 })).baselineComplete).toBe(
      true
    );
  });
});

describe('per-source baseline isolation', () => {
  it('seeds a backfilling source chronic without blocking vercel or delaying its alert', async () => {
    const priorKiloKey = priorIdentity(
      'worker',
      'sts.token_exchange.refused',
      'fresh sign-in required',
      'kilo_audit'
    );
    const { client } = fakeClient({
      rows: {
        refusals: [
          {
            project: 'kilocode-app',
            surface: 'api',
            route: '/api/profile',
            status: 403,
            failCount: 50,
            distinctActors: 5,
          },
        ],
        kiloAudit: [
          { ...KILO_AUDIT_STS_ROW },
          {
            src: 'service:sts:exchange',
            event: 'sts.token_exchange.refused',
            reason: 'invalid nonce',
            failCount: 2,
            distinctActors: 1,
          },
        ],
      },
    });
    const state = snapshot({
      sourceBaselines: {
        kilo_audit: INCOMPLETE_BASELINE,
        vercel_events: INCOMPLETE_BASELINE,
        cloudflare_logpush: INCOMPLETE_BASELINE,
        cloudflare_workers_uts: INCOMPLETE_BASELINE,
      },
      refusalKeys: [{ refusalKey: priorKiloKey, firstSeenAtMs: T0 - 2 * DAY }],
    });
    const evaluation = await evaluateSignals(client, state, T0);
    const refusals = evaluation.findings.filter(
      finding => finding.detectorId === 'new_refusal_reason'
    );
    expect(refusals.map(finding => finding.source).sort()).toEqual(['kilo_audit', 'vercel']);
    expect(evaluation.incompleteSources.has('kilo_audit')).toBe(true);
    expect(evaluation.incompleteSources.has('vercel')).toBe(false);
    expect(evaluation.sourceBaselines.kilo_audit).toEqual({
      startedAtMs: T0,
      backfilledFromMs: T0 - 90 * MINUTE,
      backfillFailures: 0,
    });
    expect(evaluation.sourceBaselines.vercel_events?.backfilledFromMs).toBe(T0 - 90 * MINUTE);

    const { requests, fetchImpl } = recordingFetch();
    const run = await runRunner({
      findings: evaluation.findings,
      episodes: new Map(),
      observed: [...evaluation.observedDetectors],
      baselineSources: [...evaluation.incompleteSources],
      fetchImpl,
    });
    const vercelFinding = refusals.find(finding => finding.source === 'vercel');
    const kiloFinding = refusals.find(finding => finding.source === 'kilo_audit');
    expect(vercelFinding).toBeDefined();
    expect(kiloFinding).toBeDefined();
    expect(requests.map(request => request.body.fingerprint)).toEqual([vercelFinding?.fingerprint]);
    expect(run.summary.dispatched).toBe(1);
    expect(run.episodes.get(kiloFinding!.fingerprint)).toMatchObject({
      episode: { state: 'chronic' },
      dispatchedOpen: false,
    });
  });
});

describe('refusal source access gating', () => {
  it('fails closed for an HTTP 403 source without closing its episodes or blocking others', async () => {
    const unavailableFinding = findingFromAggregate(
      {
        route: '/cloudflare-workers-uts',
        status: 403,
        event: 'uts.sign_in_resolve.refused',
        reason: 'blocked',
        surface: 'worker',
        failCount: 2,
        distinctActors: 0,
        peakWindowActors: 0,
      },
      'cloudflare_workers_uts'
    );
    const okSourceFinding = findingFromAggregate(
      {
        route: '/vercel-events',
        status: 403,
        event: 'byok_billing_mismatch',
        reason: 'invalid nonce',
        surface: 'gateway',
        failCount: 2,
        distinctActors: 0,
        peakWindowActors: 0,
      },
      'vercel_events'
    );
    const openEpisode: StoredSignalEpisode = {
      episode: {
        state: 'open',
        openedAtMs: T0 - HOUR,
        consecutiveBelowCount: 0,
        cycleTimestampsMs: [T0 - HOUR],
      },
      finding: unavailableFinding,
      dispatchedOpen: true,
    };
    const okSourceEpisode: StoredSignalEpisode = {
      episode: {
        state: 'open',
        openedAtMs: T0 - HOUR,
        consecutiveBelowCount: 0,
        cycleTimestampsMs: [T0 - HOUR],
      },
      finding: okSourceFinding,
      dispatchedOpen: true,
    };
    const unavailableBaseline = {
      startedAtMs: T0,
      backfilledFromMs: T0,
      backfillFailures: 0,
    };
    const { client, calls } = fakeClient({
      rows: {
        refusals: [
          {
            project: 'kilocode-app',
            surface: 'api',
            route: '/api/profile',
            status: 403,
            failCount: 50,
            distinctActors: 5,
          },
        ],
      },
      unavailable: {
        cloudflareWorkersUts: { reason: 'http_error', httpStatus: 403 },
      },
    });
    const evaluation = await evaluateSignals(
      client,
      snapshot({
        sourceBaselines: {
          ...completeExtraBaselines(),
          cloudflare_workers_uts: unavailableBaseline,
        },
        episodes: [
          {
            fingerprint: unavailableFinding.fingerprint,
            ...openEpisode,
          },
          {
            fingerprint: okSourceFinding.fingerprint,
            ...okSourceEpisode,
          },
        ],
      }),
      T0
    );
    expect(evaluation.sourceStatus.cloudflare_workers_uts).toBe('unavailable');
    expect(evaluation.sourceStatus.vercel).toBe('ok');
    expect(evaluation.unavailableSources.has('cloudflare_workers_uts')).toBe(true);
    expect(evaluation.sourceBaselines.cloudflare_workers_uts).toEqual(unavailableBaseline);
    expect(calls.filter(kind => kind === 'cloudflareWorkersUts')).toHaveLength(1);
    expect(
      evaluation.findings.some(
        finding => finding.source === 'vercel' && finding.detectorId === 'new_refusal_reason'
      )
    ).toBe(true);

    let episodes = new Map<string, StoredSignalEpisode>([
      [unavailableFinding.fingerprint, openEpisode],
      [okSourceFinding.fingerprint, okSourceEpisode],
    ]);
    const { requests, fetchImpl } = recordingFetch();
    for (let runIndex = 0; runIndex < 3; runIndex++) {
      const run = await runRunner({
        findings: evaluation.findings,
        episodes,
        observed: [...evaluation.observedDetectors],
        unavailableSources: [...evaluation.unavailableSources],
        fetchImpl,
        nowMs: T0 + runIndex * 5 * MINUTE,
      });
      episodes = run.episodes;
    }
    expect(episodes.get(unavailableFinding.fingerprint)).toEqual(openEpisode);
    expect(episodes.get(okSourceFinding.fingerprint)?.episode.state).toBe('closed');
    expect(
      requests.some(request => request.body.fingerprint === unavailableFinding.fingerprint)
    ).toBe(false);
    expect(
      requests.some(
        request =>
          request.body.fingerprint === okSourceFinding.fingerprint &&
          (request.body.episode as { state?: string } | undefined)?.state === 'closed'
      )
    ).toBe(true);
  });
});

describe('refusal source access gating', () => {
  it('keeps a legacy new_refusal_reason episode alive during a vercel outage while kilo_audit succeeds', async () => {
    const legacyFinding = findingFromAggregate({
      route: '/api/legacy',
      status: 403,
      event: 'legacy.refused',
      reason: 'blocked',
      surface: 'api',
      failCount: 2,
      distinctActors: 1,
      peakWindowActors: 1,
    });
    expect(legacyFinding.source).toBeUndefined();
    const legacyOpen: StoredSignalEpisode = {
      episode: {
        state: 'open',
        openedAtMs: T0 - HOUR,
        consecutiveBelowCount: 0,
        cycleTimestampsMs: [T0 - HOUR],
      },
      finding: legacyFinding,
      dispatchedOpen: true,
    };
    const { client } = fakeClient({
      unavailable: { refusals: { reason: 'http_error', httpStatus: 503 } },
    });
    const evaluation = await evaluateSignals(
      client,
      snapshot({
        episodes: [{ fingerprint: legacyFinding.fingerprint, ...legacyOpen }],
      }),
      T0
    );
    expect(evaluation.sourceStatus.vercel).toBe('unavailable');
    expect(evaluation.sourceStatus.kilo_audit).toBe('ok');
    expect(evaluation.unavailableSources.has('vercel')).toBe(true);
    expect(evaluation.observedDetectors.has('new_refusal_reason')).toBe(true);

    let episodes = new Map([[legacyFinding.fingerprint, legacyOpen]]);
    const { requests, fetchImpl } = recordingFetch();
    for (let runIndex = 0; runIndex < 3; runIndex++) {
      const run = await runRunner({
        findings: evaluation.findings,
        episodes,
        observed: [...evaluation.observedDetectors],
        unavailableSources: [...evaluation.unavailableSources],
        fetchImpl,
        nowMs: T0 + runIndex * 5 * MINUTE,
      });
      episodes = run.episodes;
    }
    expect(episodes.get(legacyFinding.fingerprint)).toEqual(legacyOpen);
    expect(requests).toHaveLength(0);
  });
});

describe('one-shot chronic delivery', () => {
  it('does not one-shot a baseline-seeded chronic refusal once 14d backfill makes it prior', async () => {
    const route = '/api/auth/native';
    const row = {
      project: 'kilocode-app',
      surface: 'api',
      route,
      status: 403,
      failCount: 50,
      distinctActors: 5,
    };
    const [finding] = evaluateNewRefusalReason(
      [
        {
          route,
          status: 403,
          source: 'vercel',
          surface: 'api',
          failCount: 50,
          distinctActors: 5,
          peakWindowActors: 5,
        },
      ],
      { priorRefusalKeys: new Set(), windowMinutes: 60 }
    );
    if (finding === undefined) throw new Error('expected a finding');
    const chronic: StoredSignalEpisode = {
      episode: {
        state: 'chronic',
        openedAtMs: T0 - DAY,
        consecutiveBelowCount: 0,
        cycleTimestampsMs: [T0 - DAY],
      },
      finding,
      dispatchedOpen: false,
    };
    const { client } = fakeClient({ rows: { refusals: [row] } });
    const evaluation = await evaluateSignals(
      client,
      snapshot({
        refusalKeys: [
          {
            refusalKey: refusalIdentity('api', refusalKey({ route, status: 403 })),
            firstSeenAtMs: T0 - 2 * DAY,
          },
        ],
        episodes: [{ fingerprint: finding.fingerprint, ...chronic }],
      }),
      T0
    );
    expect(
      evaluation.findings.filter(candidate => candidate.detectorId === 'new_refusal_reason')
    ).toEqual([]);

    const { requests, fetchImpl } = recordingFetch();
    const run = await runRunner({
      findings: evaluation.findings,
      episodes: new Map([[finding.fingerprint, chronic]]),
      observed: [...evaluation.observedDetectors],
      fetchImpl,
    });
    expect(run.summary.dispatched).toBe(0);
    expect(requests).toHaveLength(0);
  });
  it('notifies a baseline-seeded chronic episode once after its source baseline completes', async () => {
    const finding = findingFromAggregate(
      {
        route: '/api/profile',
        status: 403,
        event: 'sign_in_settled',
        reason: 'missing',
        surface: 'api',
        failCount: 50,
        distinctActors: 5,
        peakWindowActors: 5,
      },
      'vercel'
    );
    const { requests, fetchImpl } = recordingFetch();
    const seeded = await runRunner({
      findings: [finding],
      episodes: new Map(),
      baselineSources: ['vercel'],
      fetchImpl,
    });
    expect(seeded.summary.dispatched).toBe(0);
    expect(requests).toHaveLength(0);
    expect(seeded.episodes.get(finding.fingerprint)).toMatchObject({
      episode: { state: 'chronic' },
      dispatchedOpen: false,
    });

    const notified = await runRunner({
      findings: [finding],
      episodes: seeded.episodes,
      fetchImpl,
      nowMs: T0 + 5 * MINUTE,
    });
    expect(notified.summary.dispatched).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      fingerprint: finding.fingerprint,
      episode: { state: 'chronic' },
    });
    expect(notified.episodes.get(finding.fingerprint)?.dispatchedOpen).toBe(true);

    const silent = await runRunner({
      findings: [finding],
      episodes: notified.episodes,
      fetchImpl,
      nowMs: T0 + 10 * MINUTE,
    });
    expect(silent.summary.dispatched).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it('keeps a refusal first seen during baseline active past its window until baseline completion', async () => {
    const refusalRow = {
      project: 'kilocode-app',
      surface: 'api',
      route: '/api/auth/native',
      status: 403,
      failCount: 50,
      distinctActors: 5,
    };
    const state = createReplaySignalState();
    state.commit({
      nowMs: T0,
      baseline: {
        startedAtMs: T0,
        backfilledFromMs: T0 - REFUSAL_KEY_RETENTION_MS,
        backfillFailures: 0,
        lastInvariantCompletedHourMs: null,
      },
      episodes: [],
      servedSightings: [],
      refusalSightings: [],
      deployments: [],
    });
    const { client } = fakeClient({ rows: { refusals: [refusalRow] } });

    const first = await runReplayTick({ client, state, nowMs: T0 });
    expect(first.payloads).toEqual([]);
    expect(state.snapshot().episodes).toHaveLength(1);
    expect(state.snapshot().episodes[0]).toMatchObject({
      episode: { state: 'chronic', openedAtMs: T0 },
      baselineSeeded: true,
      dispatchedOpen: false,
    });
    expect(state.snapshot().refusalKeys).toEqual([
      {
        refusalKey: refusalIdentity('api', refusalKey({ route: refusalRow.route, status: 403 })),
        firstSeenAtMs: T0,
      },
    ]);

    // Past the 60-minute refusal window but still inside the 24h baseline: the episode must
    // stay active instead of aging the refusal into the prior set and closing silently.
    for (const offset of [65, 70, 75]) {
      const tick = await runReplayTick({ client, state, nowMs: T0 + offset * MINUTE });
      expect(tick.payloads).toEqual([]);
      expect(state.snapshot().episodes[0]).toMatchObject({
        episode: { state: 'chronic' },
        baselineSeeded: true,
        dispatchedOpen: false,
      });
    }

    const completed = await runReplayTick({ client, state, nowMs: T0 + DAY });
    expect(completed.payloads).toHaveLength(1);
    expect(completed.payloads[0]).toMatchObject({
      detectorId: 'new_refusal_reason',
      episode: { state: 'chronic' },
    });
    expect(state.snapshot().episodes[0]).toMatchObject({
      episode: { state: 'chronic' },
      dispatchedOpen: true,
    });
    expect(state.snapshot().episodes[0]?.baselineSeeded).toBeUndefined();

    const later = await runReplayTick({ client, state, nowMs: T0 + DAY + 5 * MINUTE });
    expect(later.payloads).toEqual([]);
  });

  it('never re-notifies a two-cycle flapping episode promoted to chronic', async () => {
    const finding = findingFromAggregate(
      {
        route: '/api/profile',
        status: 403,
        event: 'sign_in_settled',
        reason: 'missing',
        surface: 'api',
        failCount: 50,
        distinctActors: 5,
        peakWindowActors: 5,
      },
      'vercel'
    );
    const openEpisode: StoredSignalEpisode = {
      episode: {
        state: 'open',
        openedAtMs: T0 - 25 * HOUR,
        consecutiveBelowCount: 0,
        cycleTimestampsMs: [T0 - 30 * HOUR, T0 - 25 * HOUR],
      },
      finding,
      dispatchedOpen: false,
    };
    const { requests, fetchImpl } = recordingFetch();
    const run = await runRunner({
      findings: [finding],
      episodes: new Map([[finding.fingerprint, openEpisode]]),
      fetchImpl,
    });
    expect(run.summary.dispatched).toBe(0);
    expect(requests).toHaveLength(0);
    const promoted = run.episodes.get(finding.fingerprint);
    expect(promoted?.episode.state).toBe('chronic');
    expect(promoted?.episode.cycleTimestampsMs).toHaveLength(2);
  });

  it('does not mark chronic dispatched in shadow mode and opens once after switching to webhook', async () => {
    const finding = findingFromAggregate(
      {
        route: '/api/profile',
        status: 403,
        event: 'sign_in_settled',
        reason: 'missing',
        surface: 'api',
        failCount: 50,
        distinctActors: 5,
        peakWindowActors: 5,
      },
      'vercel'
    );
    const shadowConfig = parseSignalConfig({ O11Y_SIGNALS_ENABLED: 'true' });
    const lines: string[] = [];
    const { requests, fetchImpl } = recordingFetch();
    const seeded = await runRunner({
      findings: [finding],
      episodes: new Map(),
      baselineSources: ['vercel'],
      config: shadowConfig,
      fetchImpl,
      log: line => lines.push(line),
    });
    expect(seeded.episodes.get(finding.fingerprint)?.episode.state).toBe('chronic');

    const shadow = await runRunner({
      findings: [finding],
      episodes: seeded.episodes,
      config: shadowConfig,
      fetchImpl,
      nowMs: T0 + 5 * MINUTE,
      log: line => lines.push(line),
    });
    expect(shadow.summary.dispatched).toBe(0);
    expect(requests).toHaveLength(0);
    expect(shadow.episodes.get(finding.fingerprint)?.dispatchedOpen).toBe(false);
    expect(lines.some(line => line.includes('o11y.signal.shadow'))).toBe(false);

    const webhook = await runRunner({
      findings: [finding],
      episodes: shadow.episodes,
      fetchImpl,
      nowMs: T0 + 10 * MINUTE,
    });
    expect(webhook.summary.dispatched).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      fingerprint: finding.fingerprint,
      episode: { state: 'chronic' },
    });
    expect(webhook.episodes.get(finding.fingerprint)?.dispatchedOpen).toBe(true);
  });

  it('keeps a flap-promoted chronic episode silent', async () => {
    const finding = findingFromAggregate(
      {
        route: '/api/profile',
        status: 403,
        event: 'sign_in_settled',
        reason: 'missing',
        surface: 'api',
        failCount: 50,
        distinctActors: 5,
        peakWindowActors: 5,
      },
      'vercel'
    );
    const closedEpisode: StoredSignalEpisode = {
      episode: {
        state: 'closed',
        consecutiveBelowCount: 0,
        cycleTimestampsMs: [T0 - 2 * HOUR, T0 - HOUR],
      },
      finding,
      dispatchedOpen: false,
    };
    expect(FLAP_WINDOW_MS).toBeGreaterThan(2 * HOUR);
    const { requests, fetchImpl } = recordingFetch();
    const run = await runRunner({
      findings: [finding],
      episodes: new Map([[finding.fingerprint, closedEpisode]]),
      fetchImpl,
    });
    expect(run.summary.dispatched).toBe(0);
    expect(requests).toHaveLength(0);
    expect(run.episodes.get(finding.fingerprint)?.episode.state).toBe('chronic');
  });
});

describe('release comparison reads', () => {
  const releaseDeployments = [
    {
      project: 'kilocode-app',
      deploymentId: 'dpl_app_new',
      startedAtMs: T0 - 5 * MINUTE,
      priorDeploymentId: 'dpl_app_old',
    },
    {
      project: 'kilocode-ai-gateway',
      deploymentId: 'dpl_gw_new',
      startedAtMs: T0 - 5 * MINUTE,
      priorDeploymentId: 'dpl_gw_old',
    },
  ];

  function releaseRows(
    deploymentId: string,
    priorDeploymentId: string,
    route: string
  ): Record<string, unknown>[] {
    return [
      {
        deploymentId,
        surface: 'api',
        method: 'POST',
        route,
        okCount: 0,
        failCount: 25,
        distinctActors: 10,
      },
      {
        deploymentId: priorDeploymentId,
        surface: 'api',
        method: 'POST',
        route,
        okCount: 100,
        failCount: 0,
        distinctActors: 1,
      },
    ];
  }

  it('issues release reads concurrently and keeps deployment finding order', async () => {
    const started: Array<{ apl: string; startMs: number; endMs: number }> = [];
    let resolveAllStarted = () => {};
    const allStarted = new Promise<void>(resolve => {
      resolveAllStarted = () => resolve(undefined);
    });
    let resolveGatewayDone = () => {};
    const gatewayDone = new Promise<void>(resolve => {
      resolveGatewayDone = () => resolve(undefined);
    });
    const base = fakeClient({}).client;
    const client: AxiomClient = async <Row>(
      query: AxiomQuery<Row>
    ): Promise<AxiomQueryResult<Row>> => {
      if (!query.apl.includes('deploymentId in')) return base(query);
      started.push({ apl: query.apl, startMs: query.startMs, endMs: query.endMs });
      if (started.length === 2) resolveAllStarted();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('release comparison queries were not issued concurrently')),
          500
        );
        void allStarted.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const gateway = query.apl.includes("where project == 'kilocode-ai-gateway'");
      const rows = releaseRows(
        gateway ? 'dpl_gw_new' : 'dpl_app_new',
        gateway ? 'dpl_gw_old' : 'dpl_app_old',
        gateway ? '/gateway-release' : '/app-release'
      );
      if (gateway) resolveGatewayDone();
      else await gatewayDone;
      return { status: 'ok', rows: rows.map(row => query.rowSchema.parse(row)) };
    };

    const evaluation = await evaluateSignals(
      client,
      snapshot({ deployments: releaseDeployments }),
      T0
    );

    expect(started).toHaveLength(2);
    expect(started[0]?.apl).toContain('dpl_app_new');
    expect(started[0]?.apl).toContain('dpl_app_old');
    expect(started[0]?.apl).toContain('kilocode-app');
    expect(started[1]?.apl).toContain('dpl_gw_new');
    expect(started[1]?.apl).toContain('dpl_gw_old');
    expect(started[1]?.apl).toContain('kilocode-ai-gateway');
    expect(started.every(query => query.endMs === T0)).toBe(true);
    expect(started[0]?.startMs).toBe(started[1]?.startMs);
    expect(evaluation.detectorStatus.release_delta).toBe('ok');
    expect(evaluation.observedDetectors.has('release_delta')).toBe(true);
    expect(
      evaluation.findings
        .filter(finding => finding.detectorId === 'release_delta')
        .map(finding => finding.evidence.route)
    ).toEqual(['/app-release', '/gateway-release']);
  });

  it('records a failed release read without observing the detector', async () => {
    const base = fakeClient({}).client;
    const client: AxiomClient = async <Row>(
      query: AxiomQuery<Row>
    ): Promise<AxiomQueryResult<Row>> => {
      if (!query.apl.includes('deploymentId in')) return base(query);
      if (query.apl.includes("where project == 'kilocode-ai-gateway'")) {
        return { status: 'unavailable', reason: 'partial' };
      }
      return {
        status: 'ok',
        rows: releaseRows('dpl_app_new', 'dpl_app_old', '/app-release').map(row =>
          query.rowSchema.parse(row)
        ),
      };
    };

    const evaluation = await evaluateSignals(
      client,
      snapshot({ deployments: releaseDeployments }),
      T0
    );

    expect(evaluation.detectorStatus.release_delta).toBe('unavailable:partial');
    expect(evaluation.observedDetectors.has('release_delta')).toBe(false);
    expect(
      evaluation.findings
        .filter(finding => finding.detectorId === 'release_delta')
        .map(finding => finding.evidence.route)
    ).toEqual(['/app-release']);
  });
});
