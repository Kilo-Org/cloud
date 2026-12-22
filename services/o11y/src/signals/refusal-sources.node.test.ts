import { describe, expect, it } from 'vitest';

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
import { guardReplayQuery } from './replay-client';
import {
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

const COMPLETE_BASELINE = {
  startedAtMs: T0 - 30 * DAY,
  backfilledFromMs: T0 - 60 * DAY,
  backfillFailures: 0,
};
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

function completeExtraBaselines(): Partial<Record<RefusalSourceId, typeof COMPLETE_BASELINE>> {
  return {
    kilo_audit: COMPLETE_BASELINE,
    vercel_events: COMPLETE_BASELINE,
    cloudflare_logpush: COMPLETE_BASELINE,
    cloudflare_workers_uts: COMPLETE_BASELINE,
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
const CLOUDFLARE_LOGPUSH_ROW = { script: 'uts-web', status: 502, failCount: 2 };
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
  reason: string
): string {
  return refusalIdentity(surface ?? 'api', refusalKey({ route: '/x', status: 403, event, reason }));
}

const ALL_SOURCE_PRIOR_KEYS = [
  priorIdentity('worker', 'sts.token_exchange.refused', 'fresh sign-in required'),
  priorIdentity('auth', 'uts.sign_in_resolve.denied', 'invalid nonce'),
  priorIdentity('gateway', 'byok_billing_mismatch', 'fresh sign-in required'),
  priorIdentity('worker', 'worker.http_error', 'uts-web_502'),
  priorIdentity('auth', 'uts.sign_in_resolve.refused', 'invalid nonce'),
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
  fetchImpl: typeof fetch;
  nowMs?: number;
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
    webhookConfig,
    {
      log: () => undefined,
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
      'new_refusal:event:sts.token_exchange.refused|reason:fresh_sign-in_required'
    );
    expect(sts).toMatchObject({ surface: 'worker', source: 'kilo_audit' });
    expect(sts?.evidence.failCount).toBe(2);

    const kiloUts = byMechanism.get(
      'new_refusal:event:uts.sign_in_resolve.denied|reason:invalid_nonce'
    );
    expect(kiloUts).toMatchObject({ surface: 'auth', source: 'kilo_audit' });

    const vercelEvent = byMechanism.get(
      'new_refusal:event:byok_billing_mismatch|reason:fresh_sign-in_required'
    );
    expect(vercelEvent).toMatchObject({ surface: 'gateway', source: 'vercel_events' });

    const logpush = byMechanism.get('new_refusal:event:worker.http_error|reason:uts-web_502');
    expect(logpush).toMatchObject({ surface: 'worker', source: 'cloudflare_logpush' });
    expect(logpush?.evidence.distinctActors).toBe(0);

    const workersUts = byMechanism.get(
      'new_refusal:event:uts.sign_in_resolve.refused|reason:invalid_nonce'
    );
    expect(workersUts).toMatchObject({ surface: 'auth', source: 'cloudflare_workers_uts' });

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
  });

  it('skips unselected sources without querying their datasets', async () => {
    const { client, calls } = fakeClient({ rows: { refusals: [] } });
    const evaluation = await evaluateSignals(client, snapshot(), T0, { sources: ['vercel'] });
    expect(evaluation.sourceStatus.vercel).toBe('ok');
    for (const source of [
      'kilo_audit',
      'vercel_events',
      'cloudflare_logpush',
      'cloudflare_workers_uts',
    ] as const) {
      expect(evaluation.sourceStatus[source]).toBe('skipped');
    }
    expect(
      calls.filter(kind =>
        ['kiloAudit', 'vercelEvents', 'cloudflareLogpush', 'cloudflareWorkersUts'].includes(kind)
      )
    ).toEqual([]);
  });
});

describe('per-source baseline isolation', () => {
  it('seeds a backfilling source chronic without blocking vercel or delaying its alert', async () => {
    const priorKiloKey = priorIdentity(
      'worker',
      'sts.token_exchange.refused',
      'fresh sign-in required'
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
        surface: 'auth',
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

describe('one-shot chronic delivery', () => {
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
