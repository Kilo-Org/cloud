/**
 * The scheduled signal tick: read state, read telemetry, evaluate the four
 * telemetry detectors (plus, once an hour completes, the stuck-job
 * invariant), run episodes through the runner, persist the result.
 *
 * Fails closed at every step and never throws into the cron: a missing Axiom
 * token or an unreadable query leaves that detector's episodes untouched
 * (no `below`, so nothing closes on missing data); a missing intake token
 * fails each POST, which keeps the prior state for the next run to retry.
 *
 * Baseline: o11y starts with no history, so for the first day, and until a
 * 90-minute-per-run backfill has replayed 14 days of route and refusal keys,
 * every finding seeds a silent `chronic` episode instead of notifying. A
 * failure that already persists at go-live never files an incident while it
 * lasts; zero-success and new-refusal never judge "new" against a partial
 * history.
 */
import type { DetectorId } from '@kilocode/app-shared/observability';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

import { readO11ySecret } from '../secrets';
import { createAxiomClient, type AxiomClient, type AxiomQueryResult } from './axiom';
import {
  evaluateNewRefusalReason,
  evaluateReleaseDeltaRoutes,
  evaluateRepetitionLoop,
  evaluateZeroSuccess,
  MAX_FINDINGS_PER_DETECTOR,
  newRefusalFingerprint,
  refusalIdentity,
  refusalKey,
  RELEASE_DELTA_WINDOW_MINUTES,
  routeAggregateKey,
  type RefusalAggregate,
  type SignalFinding,
} from './detectors';
import { invariantHourStartMs, isInvariantCheckDue, runInvariantChecks } from './invariant-runner';
import {
  isFailureStatus,
  isNotFoundOrMethodNotAllowed,
  isTrpcRoute,
  normalizeRoute,
  servedKey,
} from './noise-filters';
import { parseSignalConfig, runSignalRunner, type StoredSignalEpisode } from './runner';
// State shapes come from `./state-types`, and the Durable Object stub is loaded dynamically in
// `runScheduledSignals`, so this module has no top-level `cloudflare:` import: the offline
// replay (`scripts/replay-signals.ts`) loads `evaluateSignals` under Node. The Worker entry
// still imports `SignalStateDO` directly, so its registration does not depend on this.
import {
  EXTRA_REFUSAL_SOURCE_IDS,
  HISTORY_REFRESH_MS,
  PRIMARY_REFUSAL_SOURCE_ID,
  REFUSAL_KEY_RETENTION_MS,
  REFUSAL_SOURCE_IDS,
  SERVED_ROUTE_RETENTION_MS,
  type DeploymentRecord,
  type ExtraRefusalSourceId,
  type RefusalBaselineRecord,
  type RefusalKeyRecord,
  type RefusalKeySighting,
  type RefusalSourceId,
  type ServedRouteRecord,
  type ServedRouteSighting,
  type SignalBaselineRecord,
  type SignalStateSnapshot,
} from './state-types';
import {
  EXTRA_REFUSAL_SOURCE_READERS,
  NEW_REFUSAL_WINDOW_MINUTES,
  readActorLoops,
  readDeployments,
  readKeySightings,
  readRefusals,
  readReleaseRoutes,
  readRouteFailures,
  RELEASE_PRIOR_WINDOW_MINUTES,
  REPETITION_WINDOW_MINUTES,
  SIGNAL_PROJECTS,
  windowEndingAt,
  ZERO_SUCCESS_WINDOW_MINUTES,
  DEPLOYMENT_WINDOW_MINUTES,
  type DeploymentObservation,
  type TelemetryWindow,
} from './telemetry';

const MINUTE_MS = 60 * 1000;
/** Signals run on every fifth cron minute; three clean runs close an episode in 15 minutes. */
export const SIGNAL_RUN_INTERVAL_MINUTES = 5;
/** The shortest baseline: one full day, the flap window, of silent observation. */
export const BASELINE_MIN_MS = 24 * 60 * MINUTE_MS;
/** History each run backfills until it reaches the 14-day refusal lookback. */
export const BACKFILL_SLICE_MS = 90 * MINUTE_MS;
/** Consecutive failed reads after which a backfill slice is skipped as a logged gap. */
export const BACKFILL_MAX_ATTEMPTS = 3;
/**
 * A route counts as shipped by the serving deployment only when it was first seen this soon
 * after the deployment started; a never-served route that appears later is not new code.
 */
export const FIRST_SEEN_IN_DEPLOYMENT_MS = RELEASE_DELTA_WINDOW_MINUTES * MINUTE_MS;
/** Every detector the tick runs; the offline replay shares this list instead of copying it. */
export const DETECTORS: readonly DetectorId[] = [
  'zero_success',
  'repetition_loop',
  'new_refusal_reason',
  'release_delta',
  'invariant',
];

export function isSignalRunMinute(scheduledTimeMs: number): boolean {
  return new Date(scheduledTimeMs).getUTCMinutes() % SIGNAL_RUN_INTERVAL_MINUTES === 0;
}

export function isBaselineComplete(baseline: RefusalBaselineRecord, nowMs: number): boolean {
  return (
    nowMs - baseline.startedAtMs >= BASELINE_MIN_MS &&
    baseline.backfilledFromMs <= baseline.startedAtMs - REFUSAL_KEY_RETENTION_MS
  );
}

/**
 * The deployment serving each project now is the one with the most requests
 * over the last run interval. A change records the new deployment's first busy
 * minute in the 15-minute deployment window as its start (so a takeover just
 * after the previous tick keeps its real start) and the outgoing deployment as
 * its prior. The deployment found on the very first run has an unknown start,
 * so release-delta waits for the next deploy.
 */
export function nextDeployments(
  prior: readonly DeploymentRecord[],
  observations: readonly DeploymentObservation[],
  nowMs: number
): DeploymentRecord[] {
  const changed: DeploymentRecord[] = [];
  for (const project of SIGNAL_PROJECTS) {
    let serving: DeploymentObservation | undefined;
    for (const observation of observations) {
      if (observation.project !== project || observation.deploymentId === '') continue;
      if (observation.recentRequests === 0) continue;
      if (serving === undefined || observation.recentRequests > serving.recentRequests) {
        serving = observation;
      }
    }
    if (serving === undefined) continue;
    const stored = prior.find(record => record.project === project);
    if (stored?.deploymentId === serving.deploymentId) continue;
    changed.push({
      project,
      deploymentId: serving.deploymentId,
      startedAtMs: stored === undefined ? null : (serving.firstSeenMs ?? nowMs),
      priorDeploymentId: stored?.deploymentId ?? null,
    });
  }
  return changed;
}

/**
 * A refusal history sighting, keyed by `refusalIdentity`. A live sighting carries the fingerprint
 * of the new-refusal finding it would feed; a backfilled one, from a past window, carries none.
 */
export type EvaluatedRefusalSighting = RefusalKeySighting & { fingerprint?: string };

export type SignalEvaluation = {
  findings: SignalFinding[];
  observedDetectors: Set<DetectorId>;
  /** Per query: `ok` or `unavailable:<reason>`, for the run log. */
  detectorStatus: Record<string, string>;
  /** Per-source refusal baselines for the additional sources; `vercel` is `baseline`. */
  sourceBaselines: Partial<Record<RefusalSourceId, RefusalBaselineRecord>>;
  /** Per refusal source: `ok`, `unavailable` or `skipped`. */
  sourceStatus: Record<RefusalSourceId, string>;
  /** Refusal sources whose live read failed this run. */
  unavailableSources: Set<RefusalSourceId>;
  /** Refusal sources whose baseline is still collecting this run. */
  incompleteSources: Set<RefusalSourceId>;
  servedSightings: ServedRouteSighting[];
  refusalSightings: EvaluatedRefusalSighting[];
  deployments: DeploymentRecord[];
  baseline: SignalBaselineRecord;
  /** A backfill slice skipped after `BACKFILL_MAX_ATTEMPTS` failed reads. */
  backfillGap?: { startMs: number; endMs: number; reason: string };
  /** Per-source backfill slices skipped after repeated failed reads. */
  sourceBackfillGaps?: Array<{
    source: RefusalSourceId;
    startMs: number;
    endMs: number;
    reason: string;
  }>;
  /** New-refusal findings hit the per-detector cap: some refusals were never evaluated. */
  refusalsCapped?: boolean;
};

export type SignalHistoryQuery = {
  routeKeys: string[];
  refusalKeys: string[];
};

export type SignalHistory = {
  servedRoutes: ServedRouteRecord[];
  refusalKeys: RefusalKeyRecord[];
};

export type EvaluateSignalsOptions = {
  /** Refusal sources to query; defaults to every source. */
  sources?: readonly RefusalSourceId[];
  /** Run the hourly stuck-job invariant check when the current hour has not completed one. */
  invariantsEnabled?: boolean;
  /**
   * Load only the history keys telemetry needs. When provided, the snapshot's history arrays are
   * ignored and only these records are consulted; an empty key list issues no query.
   */
  loadHistory?: (query: SignalHistoryQuery) => Promise<SignalHistory>;
};

function initialRefusalBaseline(nowMs: number): RefusalBaselineRecord {
  return { startedAtMs: nowMs, backfilledFromMs: nowMs, backfillFailures: 0 };
}

function initialBaseline(nowMs: number): SignalBaselineRecord {
  return { ...initialRefusalBaseline(nowMs), lastInvariantCompletedHourMs: null };
}

function nextBackfillWindow(baseline: RefusalBaselineRecord): TelemetryWindow | null {
  const historyTargetMs = baseline.startedAtMs - REFUSAL_KEY_RETENTION_MS;
  return baseline.backfilledFromMs > historyTargetMs
    ? {
        startMs: Math.max(historyTargetMs, baseline.backfilledFromMs - BACKFILL_SLICE_MS),
        endMs: baseline.backfilledFromMs,
      }
    : null;
}

function statusOf(result: AxiomQueryResult<unknown>): string {
  return result.status === 'ok' ? 'ok' : `unavailable:${result.reason}`;
}

/**
 * Read every detector's telemetry and evaluate it against the stored history.
 * The stuck-job invariant is opt-in so replay runs leave `invariant`
 * unobserved: it runs only when the caller enables it and the current hour
 * has not completed a check yet.
 */
type ExtraRefusalSourceResult = {
  source: ExtraRefusalSourceId;
  status: 'ok' | 'unavailable' | 'skipped';
  liveRows: RefusalAggregate[];
  backfillRows: RefusalAggregate[];
  backfillWindow: TelemetryWindow | null;
  nextBaseline?: RefusalBaselineRecord;
  backfillStatus?: string;
  backfillGap?: {
    source: RefusalSourceId;
    startMs: number;
    endMs: number;
    reason: string;
  };
};

/**
 * Read one additional refusal source, isolated from every other source: a
 * missing dataset grant (HTTP 400/403) or any failed read marks only this
 * source unavailable and leaves its baseline untouched.
 */
async function readExtraRefusalSource(args: {
  source: ExtraRefusalSourceId;
  client: AxiomClient;
  window: TelemetryWindow;
  baseline: RefusalBaselineRecord;
  enabled: boolean;
}): Promise<ExtraRefusalSourceResult> {
  const empty = {
    source: args.source,
    liveRows: [],
    backfillRows: [],
    backfillWindow: null,
  };
  if (!args.enabled) return { ...empty, status: 'skipped' };
  const backfillWindow = nextBackfillWindow(args.baseline);
  const reader = EXTRA_REFUSAL_SOURCE_READERS[args.source];
  try {
    const live = await reader(args.client, args.window);
    if (live.status !== 'ok') {
      return { ...empty, status: 'unavailable', backfillWindow };
    }
    if (backfillWindow === null) {
      return {
        source: args.source,
        status: 'ok',
        liveRows: live.rows,
        backfillRows: [],
        backfillWindow: null,
        nextBaseline: args.baseline,
      };
    }
    const backfill = await reader(args.client, backfillWindow);
    if (backfill.status !== 'ok') {
      if (backfill.httpStatus === 400 || backfill.httpStatus === 403) {
        return {
          ...empty,
          status: 'unavailable',
          backfillWindow,
          backfillStatus: statusOf(backfill),
        };
      }
      const failures = args.baseline.backfillFailures + 1;
      if (failures >= BACKFILL_MAX_ATTEMPTS) {
        return {
          source: args.source,
          status: 'ok',
          liveRows: live.rows,
          backfillRows: [],
          backfillWindow,
          nextBaseline: {
            ...args.baseline,
            backfilledFromMs: backfillWindow.startMs,
            backfillFailures: 0,
          },
          backfillStatus: statusOf(backfill),
          backfillGap: {
            source: args.source,
            ...backfillWindow,
            reason: backfill.reason,
          },
        };
      }
      return {
        source: args.source,
        status: 'ok',
        liveRows: live.rows,
        backfillRows: [],
        backfillWindow,
        nextBaseline: { ...args.baseline, backfillFailures: failures },
        backfillStatus: statusOf(backfill),
      };
    }
    return {
      source: args.source,
      status: 'ok',
      liveRows: live.rows,
      backfillRows: backfill.rows,
      backfillWindow,
      nextBaseline: {
        ...args.baseline,
        backfilledFromMs: backfillWindow.startMs,
        backfillFailures: 0,
      },
      backfillStatus: 'ok',
    };
  } catch {
    return { ...empty, status: 'unavailable', backfillWindow };
  }
}

export async function evaluateSignals(
  client: AxiomClient,
  state: SignalStateSnapshot,
  nowMs: number,
  options: EvaluateSignalsOptions = {}
): Promise<SignalEvaluation> {
  const enabledSources = new Set<RefusalSourceId>(options.sources ?? REFUSAL_SOURCE_IDS);
  const invariantsEnabled = options.invariantsEnabled === true;
  const baseline = state.baseline ?? initialBaseline(nowMs);
  const backfillWindow = nextBackfillWindow(baseline);
  const refusalWindow = windowEndingAt(nowMs, NEW_REFUSAL_WINDOW_MINUTES);

  const [routeFailures, actorLoops, refusals, deploymentRows, backfill, ...extraResults] =
    await Promise.all([
      readRouteFailures(client, windowEndingAt(nowMs, ZERO_SUCCESS_WINDOW_MINUTES)),
      readActorLoops(client, windowEndingAt(nowMs, REPETITION_WINDOW_MINUTES)),
      readRefusals(client, refusalWindow),
      readDeployments(client, windowEndingAt(nowMs, DEPLOYMENT_WINDOW_MINUTES)),
      backfillWindow === null ? null : readKeySightings(client, backfillWindow),
      ...EXTRA_REFUSAL_SOURCE_IDS.map(source =>
        readExtraRefusalSource({
          source,
          client,
          window: refusalWindow,
          baseline: state.sourceBaselines?.[source] ?? initialRefusalBaseline(nowMs),
          enabled: enabledSources.has(source),
        })
      ),
    ]);

  const sourceStatus = Object.fromEntries(
    REFUSAL_SOURCE_IDS.map(source => [source, 'skipped'])
  ) as Record<RefusalSourceId, string>;
  const evaluation: SignalEvaluation = {
    findings: [],
    observedDetectors: new Set(),
    detectorStatus: {
      zero_success: statusOf(routeFailures),
      repetition_loop: statusOf(actorLoops),
      new_refusal_reason: 'ok',
      deployments: statusOf(deploymentRows),
      ...(backfill === null ? {} : { backfill: statusOf(backfill) }),
    },
    sourceBaselines: { ...(state.sourceBaselines ?? {}) },
    sourceStatus,
    unavailableSources: new Set(),
    incompleteSources: new Set(),
    servedSightings: [],
    refusalSightings: [],
    deployments:
      deploymentRows.status === 'ok'
        ? nextDeployments(state.deployments, deploymentRows.rows, nowMs)
        : [],
    baseline,
  };
  const deployments = new Map(state.deployments.map(record => [record.project, record]));
  for (const record of evaluation.deployments) deployments.set(record.project, record);
  // A result at the per-detector cap may have dropped findings that are still over threshold, so
  // that detector observes no `below` this run: a dropped finding must never close its episode.
  const capped = new Set<DetectorId>();
  const addFindings = (detectorId: DetectorId, findings: readonly SignalFinding[]) => {
    evaluation.findings.push(...findings);
    if (findings.length >= MAX_FINDINGS_PER_DETECTOR) capped.add(detectorId);
  };

  const primaryStatus = !enabledSources.has(PRIMARY_REFUSAL_SOURCE_ID)
    ? 'skipped'
    : refusals.status === 'ok'
      ? 'ok'
      : 'unavailable';
  const rawPrimaryRows: RefusalAggregate[] =
    primaryStatus === 'ok' && refusals.status === 'ok' ? refusals.rows : [];
  const routeHistoryKeys = new Set<string>();
  if (routeFailures.status === 'ok') {
    for (const row of routeFailures.rows) routeHistoryKeys.add(routeAggregateKey(row));
  }
  if (actorLoops.status === 'ok') {
    for (const row of actorLoops.rows) {
      const route = normalizeRoute(row.route);
      if (isTrpcRoute(route)) routeHistoryKeys.add(servedKey(row.method, route));
    }
  }
  for (const row of rawPrimaryRows) {
    const route = normalizeRoute(row.route);
    if (!isTrpcRoute(route)) continue;
    routeHistoryKeys.add(servedKey('GET', route));
    routeHistoryKeys.add(servedKey('POST', route));
  }
  if (backfill?.status === 'ok') {
    for (const row of backfill.rows) {
      const route = normalizeRoute(row.route);
      if (!isTrpcRoute(route)) continue;
      routeHistoryKeys.add(servedKey('GET', route));
      routeHistoryKeys.add(servedKey('POST', route));
    }
  }
  let servedRoutes: ServedRouteRecord[] = state.servedRoutes;
  let refusalRecords = state.refusalKeys;
  if (options.loadHistory !== undefined) {
    servedRoutes = [];
    refusalRecords = [];
    if (routeHistoryKeys.size > 0) {
      const loaded = await options.loadHistory({
        routeKeys: [...routeHistoryKeys],
        refusalKeys: [],
      });
      servedRoutes = loaded.servedRoutes;
    }
  }
  const served = new Map(servedRoutes.map(record => [record.routeKey, record]));
  // A stored success can lag the latest one by the history refresh interval.
  const workedCutoffMs = nowMs - SERVED_ROUTE_RETENTION_MS - HISTORY_REFRESH_MS;
  const workedPrior7d = new Set(
    servedRoutes
      .filter(record => record.lastOkAtMs !== null && record.lastOkAtMs >= workedCutoffMs)
      .map(record => record.routeKey)
  );
  const workedPrior7dRoutes = new Set<string>();
  for (const routeKey of workedPrior7d) {
    const spaceIndex = routeKey.indexOf(' ');
    if (spaceIndex !== -1) workedPrior7dRoutes.add(routeKey.slice(spaceIndex + 1));
  }
  const liveRows: RefusalAggregate[] = rawPrimaryRows.filter(row => {
    const route = normalizeRoute(row.route);
    return !isTrpcRoute(route) || workedPrior7dRoutes.has(route);
  });
  for (const result of extraResults) {
    if (result.status === 'ok') liveRows.push(...result.liveRows);
  }
  const refusalHistoryKeys =
    liveRows.length === 0
      ? []
      : [
          ...new Set(
            liveRows.map(row => {
              const surface = row.surface ?? 'api';
              return refusalIdentity(surface, refusalKey(row), row.source);
            })
          ),
        ];
  if (options.loadHistory !== undefined && refusalHistoryKeys.length > 0) {
    const loaded = await options.loadHistory({
      routeKeys: [],
      refusalKeys: refusalHistoryKeys,
    });
    refusalRecords = loaded.refusalKeys;
  }

  if (routeFailures.status === 'ok') {
    for (const project of SIGNAL_PROJECTS) {
      const rows = routeFailures.rows.filter(row => row.project === project);
      const deployment = deployments.get(project);
      const startedAtMs = deployment?.startedAtMs ?? null;
      addFindings(
        'zero_success',
        evaluateZeroSuccess(rows, {
          windowMinutes: ZERO_SUCCESS_WINDOW_MINUTES,
          workedPrior7d,
          ...(startedAtMs === null
            ? {}
            : {
                // First seen (a route without history is first seen now) inside the
                // deployment's opening window: later arrivals are not this deployment's code.
                firstSeenInDeployment: new Set(
                  rows
                    .filter(row => !isTrpcRoute(normalizeRoute(row.route)))
                    .map(routeAggregateKey)
                    .filter(key => {
                      const firstSeenAtMs = served.get(key)?.firstSeenAtMs ?? nowMs;
                      return (
                        firstSeenAtMs >= startedAtMs &&
                        firstSeenAtMs <= startedAtMs + FIRST_SEEN_IN_DEPLOYMENT_MS
                      );
                    })
                ),
              }),
          ...(deployment === undefined ? {} : { currentDeploymentId: deployment.deploymentId }),
        })
      );
    }
    for (const row of routeFailures.rows) {
      if (
        isTrpcRoute(normalizeRoute(row.route)) &&
        row.okCount === 0 &&
        !workedPrior7d.has(routeAggregateKey(row))
      ) {
        continue;
      }
      evaluation.servedSightings.push({
        routeKey: routeAggregateKey(row),
        atMs: nowMs,
        ok: row.okCount > 0,
      });
    }
    evaluation.observedDetectors.add('zero_success');
  }

  // Historical backfill runs before live evaluation so a key seen in this
  // run's historical slice is already prior, never falsely new on launch day.
  if (backfillWindow !== null && backfill !== null && backfill.status !== 'ok') {
    // A slice that keeps failing is skipped as a logged gap, so one bad historical window can
    // never hold the baseline (and every notification) back.
    const failures = baseline.backfillFailures + 1;
    if (failures >= BACKFILL_MAX_ATTEMPTS) {
      evaluation.backfillGap = { ...backfillWindow, reason: backfill.reason };
      evaluation.baseline = {
        ...baseline,
        backfilledFromMs: backfillWindow.startMs,
        backfillFailures: 0,
      };
    } else {
      evaluation.baseline = { ...baseline, backfillFailures: failures };
    }
  }
  if (backfillWindow !== null && backfill?.status === 'ok') {
    const atMs = backfillWindow.endMs;
    const backfillOkTrpcRoutes = new Set<string>();
    for (const row of backfill.rows) {
      if (row.okCount <= 0) continue;
      const route = normalizeRoute(row.route);
      if (isTrpcRoute(route)) backfillOkTrpcRoutes.add(route);
    }
    for (const row of backfill.rows) {
      const route = normalizeRoute(row.route);
      const trpc = isTrpcRoute(route);
      if (atMs >= nowMs - SERVED_ROUTE_RETENTION_MS && !(trpc && row.okCount === 0)) {
        evaluation.servedSightings.push({
          routeKey: routeAggregateKey(row),
          atMs,
          ok: row.okCount > 0,
        });
      }
      if (
        isFailureStatus(row.status) &&
        !isNotFoundOrMethodNotAllowed(row.status) &&
        (!trpc || backfillOkTrpcRoutes.has(route) || workedPrior7dRoutes.has(route))
      ) {
        evaluation.refusalSightings.push({
          refusalKey: refusalIdentity(row.surface, refusalKey(row)),
          atMs,
        });
      }
    }
    evaluation.baseline = {
      ...baseline,
      backfilledFromMs: backfillWindow.startMs,
      backfillFailures: 0,
    };
  }

  sourceStatus[PRIMARY_REFUSAL_SOURCE_ID] = primaryStatus;
  if (primaryStatus !== 'ok') evaluation.unavailableSources.add(PRIMARY_REFUSAL_SOURCE_ID);
  for (const result of extraResults) {
    sourceStatus[result.source] = result.status;
    if (result.status !== 'ok') {
      // Unavailable and skipped/disabled sources never observe `below`, so skipped runs
      // cannot close stored episodes.
      evaluation.unavailableSources.add(result.source);
      continue;
    }
    evaluation.sourceBaselines[result.source] =
      result.nextBaseline ?? initialRefusalBaseline(nowMs);
    if (result.backfillGap !== undefined) {
      evaluation.sourceBackfillGaps = [
        ...(evaluation.sourceBackfillGaps ?? []),
        result.backfillGap,
      ];
    }
    if (result.backfillWindow !== null) {
      const atMs = result.backfillWindow.endMs;
      for (const row of result.backfillRows) {
        if (!isFailureStatus(row.status) || isNotFoundOrMethodNotAllowed(row.status)) continue;
        const surface = row.surface ?? 'api';
        evaluation.refusalSightings.push({
          refusalKey: refusalIdentity(surface, refusalKey(row), result.source),
          atMs,
        });
      }
    }
  }

  const enabledRefusalSources = REFUSAL_SOURCE_IDS.filter(source => enabledSources.has(source));
  evaluation.detectorStatus.new_refusal_reason = enabledRefusalSources.every(
    source => sourceStatus[source] === 'ok'
  )
    ? 'ok'
    : 'unavailable';
  if (primaryStatus === 'ok' && !isBaselineComplete(evaluation.baseline, nowMs)) {
    evaluation.incompleteSources.add(PRIMARY_REFUSAL_SOURCE_ID);
  }
  for (const source of EXTRA_REFUSAL_SOURCE_IDS) {
    if (sourceStatus[source] !== 'ok') continue;
    const sourceBaseline = evaluation.sourceBaselines[source];
    if (sourceBaseline === undefined || !isBaselineComplete(sourceBaseline, nowMs)) {
      evaluation.incompleteSources.add(source);
    }
  }

  if (actorLoops.status === 'ok') {
    const loopRows = actorLoops.rows.filter(row => {
      const route = normalizeRoute(row.route);
      return !isTrpcRoute(route) || workedPrior7d.has(servedKey(row.method, route));
    });
    addFindings(
      'repetition_loop',
      evaluateRepetitionLoop(loopRows, { windowMinutes: REPETITION_WINDOW_MINUTES })
    );
    evaluation.observedDetectors.add('repetition_loop');
  }

  const anyLiveSourceOk = enabledRefusalSources.some(source => sourceStatus[source] === 'ok');
  if (anyLiveSourceOk) {
    const windowStartMs = nowMs - NEW_REFUSAL_WINDOW_MINUTES * MINUTE_MS;
    // A key first seen inside the current window is still new: history that
    // includes earlier runs of this same window must not mark it as prior.
    const priorRefusalKeys = new Set(
      refusalRecords
        .filter(record => record.firstSeenAtMs < windowStartMs)
        .map(record => record.refusalKey)
    );
    for (const sighting of evaluation.refusalSightings) {
      if (sighting.fingerprint === undefined && sighting.atMs < windowStartMs) {
        priorRefusalKeys.add(sighting.refusalKey);
      }
    }
    // A chronic episode whose open was never dispatched stays active only while it is not a
    // pre-existing steady-state refusal: a key first seen more than a refusal window before the
    // episode opened was already in the 14d history (for example discovered by backfill), so it
    // stays suppressed. A refusal first seen during the baseline stays active past its 60-minute
    // window until the baseline completes and its one-shot open is delivered.
    const refusalFirstSeenByKey = new Map<string, number>();
    const rememberFirstSeen = (refusalKeyId: string, atMs: number) => {
      const prior = refusalFirstSeenByKey.get(refusalKeyId);
      if (prior === undefined || atMs < prior) refusalFirstSeenByKey.set(refusalKeyId, atMs);
    };
    for (const record of refusalRecords) {
      rememberFirstSeen(record.refusalKey, record.firstSeenAtMs);
    }
    for (const sighting of evaluation.refusalSightings) {
      if (sighting.fingerprint === undefined) {
        rememberFirstSeen(sighting.refusalKey, sighting.atMs);
      }
    }
    const refusalIdentityByFingerprint = new Map<string, string>();
    for (const row of liveRows) {
      const surface = row.surface ?? 'api';
      const key = refusalKey(row);
      refusalIdentityByFingerprint.set(
        newRefusalFingerprint(surface, key, row.source),
        refusalIdentity(surface, key, row.source)
      );
    }
    const activeFingerprints = new Set(
      state.episodes
        .filter(record => {
          if (record.finding.detectorId !== 'new_refusal_reason') return false;
          if (record.episode.state === 'closed') return false;
          if (record.episode.state !== 'chronic' || record.dispatchedOpen) return true;
          const refusalKeyId = refusalIdentityByFingerprint.get(record.fingerprint);
          const firstSeenAtMs =
            refusalKeyId === undefined ? undefined : refusalFirstSeenByKey.get(refusalKeyId);
          return (
            firstSeenAtMs === undefined ||
            firstSeenAtMs >= record.episode.openedAtMs - NEW_REFUSAL_WINDOW_MINUTES * MINUTE_MS
          );
        })
        .map(record => record.fingerprint)
    );
    addFindings(
      'new_refusal_reason',
      evaluateNewRefusalReason(liveRows, {
        windowMinutes: NEW_REFUSAL_WINDOW_MINUTES,
        priorRefusalKeys,
        activeFingerprints,
      })
    );
    for (const row of liveRows) {
      const key = refusalKey(row);
      // The same surface default `evaluateNewRefusalReason` applies.
      const surface = row.surface ?? 'api';
      evaluation.refusalSightings.push({
        refusalKey: refusalIdentity(surface, key, row.source),
        atMs: nowMs,
        fingerprint: newRefusalFingerprint(surface, key, row.source),
      });
    }
    evaluation.observedDetectors.add('new_refusal_reason');
  }

  if (deploymentRows.status === 'ok') {
    const dueDeployments: Array<{
      project: (typeof SIGNAL_PROJECTS)[number];
      deploymentId: string;
      priorDeploymentId: string;
      startedAtMs: number;
      minutesSinceDeploy: number;
    }> = [];
    for (const deployment of deployments.values()) {
      const { startedAtMs, priorDeploymentId, deploymentId } = deployment;
      if (startedAtMs === null || priorDeploymentId === null) continue;
      const minutesSinceDeploy = (nowMs - startedAtMs) / MINUTE_MS;
      if (minutesSinceDeploy < 0 || minutesSinceDeploy > RELEASE_DELTA_WINDOW_MINUTES) continue;
      const project = SIGNAL_PROJECTS.find(candidate => candidate === deployment.project);
      if (project === undefined) continue;
      dueDeployments.push({
        project,
        deploymentId,
        priorDeploymentId,
        startedAtMs,
        minutesSinceDeploy,
      });
    }
    const releaseResults = await Promise.all(
      dueDeployments.map(deployment =>
        readReleaseRoutes(client, {
          window: {
            startMs: deployment.startedAtMs - RELEASE_PRIOR_WINDOW_MINUTES * MINUTE_MS,
            endMs: nowMs,
          },
          project: deployment.project,
          deploymentIds: [deployment.deploymentId, deployment.priorDeploymentId],
        })
      )
    );
    let releaseStatus = 'ok';
    for (const [index, deployment] of dueDeployments.entries()) {
      const result = releaseResults[index];
      const { deploymentId, priorDeploymentId, minutesSinceDeploy } = deployment;
      if (result.status !== 'ok') {
        releaseStatus = statusOf(result);
        continue;
      }
      addFindings(
        'release_delta',
        evaluateReleaseDeltaRoutes(
          result.rows.filter(row => row.deploymentId === deploymentId),
          result.rows.filter(row => row.deploymentId === priorDeploymentId),
          {
            windowMinutes: Math.max(1, Math.ceil(minutesSinceDeploy)),
            minutesSinceDeploy,
            currentDeploymentId: deploymentId,
          }
        )
      );
    }
    evaluation.detectorStatus.release_delta = releaseStatus;
    if (releaseStatus === 'ok') evaluation.observedDetectors.add('release_delta');
  }

  if (invariantsEnabled && isInvariantCheckDue(baseline.lastInvariantCompletedHourMs, nowMs)) {
    const invariants = await runInvariantChecks(client, nowMs);
    evaluation.detectorStatus.invariant = invariants.status;
    if (invariants.completed) {
      // Prepend so the per-run cap never slices off the bounded hourly
      // invariant findings behind a burst of telemetry findings while
      // still marking this hour complete.
      evaluation.findings.unshift(...invariants.findings);
      if (invariants.findings.length >= MAX_FINDINGS_PER_DETECTOR) capped.add('invariant');
      evaluation.observedDetectors.add('invariant');
      // Only a completed check marks the hour done; an unavailable one
      // retries on the next tick of the same hour.
      evaluation.baseline = {
        ...evaluation.baseline,
        lastInvariantCompletedHourMs: invariantHourStartMs(nowMs),
      };
    }
  }
  for (const detectorId of capped) {
    evaluation.observedDetectors.delete(detectorId);
    evaluation.detectorStatus[detectorId] = 'capped';
  }
  evaluation.refusalsCapped = capped.has('new_refusal_reason');
  return evaluation;
}

/**
 * Refusal sightings to record. A new refusal whose finding has no active stored episode after
 * this run (its open POST failed, was deferred, or was rejected) is left out of the history, so it stays
 * new and its open is retried every run, however long the intake is down. Recording it would let
 * the key age into the prior set after one refusal window and silence it for 14 days. A run whose
 * new-refusal findings hit the cap records no live sighting at all: a refusal cut by the cap has
 * no finding to check. Backfilled sightings, from past windows, are always kept.
 */
export function deliverableRefusalSightings(
  evaluation: SignalEvaluation,
  stored: ReadonlyMap<string, StoredSignalEpisode>,
  changed: ReadonlyMap<string, StoredSignalEpisode>
): RefusalKeySighting[] {
  const undelivered = new Set(
    evaluation.findings
      .filter(finding => {
        if (finding.detectorId !== 'new_refusal_reason') return false;
        const episode = changed.get(finding.fingerprint) ?? stored.get(finding.fingerprint);
        return episode === undefined || episode.episode.state === 'closed';
      })
      .map(finding => finding.fingerprint)
  );
  const sightings: RefusalKeySighting[] = [];
  for (const { refusalKey: key, atMs, fingerprint } of evaluation.refusalSightings) {
    if (
      fingerprint !== undefined &&
      (evaluation.refusalsCapped === true || undelivered.has(fingerprint))
    ) {
      continue;
    }
    sightings.push({ refusalKey: key, atMs });
  }
  return sightings;
}

export type ScheduledSignalDeps = {
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** The invocation's context, so a background STS bundle revalidation outlives the read. */
  ctx?: SecretsExecutionContext;
};

/**
 * Scheduled entry point. Disabled unless `O11Y_SIGNALS_ENABLED` is exactly
 * `true`, runs on every fifth minute, and never throws, so it cannot affect
 * the alerting cron it shares. It holds the Durable Object's run lease from
 * before it reads state until its commit: an overlapping tick stops at once,
 * so two runs can never POST the same transition or overwrite each other.
 */
export async function runScheduledSignals(
  env: Env,
  scheduledTimeMs: number,
  deps: ScheduledSignalDeps = {}
): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  try {
    const config = parseSignalConfig({
      O11Y_SIGNALS_ENABLED: env.O11Y_SIGNALS_ENABLED,
      SIGNALS_DISPATCH_MODE: env.SIGNALS_DISPATCH_MODE,
      SIGNALS_WEBHOOK_URL: env.SIGNALS_WEBHOOK_URL,
    });
    if (!config.enabled || !isSignalRunMinute(scheduledTimeMs)) return;
    const fetchImpl = deps.fetchImpl ?? fetch;
    const nowMs = scheduledTimeMs;

    let axiomToken: string;
    try {
      axiomToken = await readO11ySecret(env, 'O11Y_AXIOM_QUERY_TOKEN', deps.ctx);
    } catch (error) {
      log(
        JSON.stringify({
          event: 'o11y.signal.source_error',
          reason: 'axiom_token_unavailable',
          errorClass: error instanceof Error ? error.name : typeof error,
        })
      );
      return;
    }

    // Dynamic on purpose: `./SignalStateDO` imports `cloudflare:workers`, which does not exist
    // under Node, where the offline replay loads `evaluateSignals` from this module.
    const { getSignalStateDOStub } = await import('./SignalStateDO');
    const stub = getSignalStateDOStub(env);
    const lease = await stub.beginSignalRun();
    if (lease.status === 'busy') {
      log(
        JSON.stringify({
          event: 'o11y.signal.run_skipped',
          reason: 'run_lease_held',
          leaseExpiresAtMs: lease.expiresAtMs,
        })
      );
      return;
    }
    let committed = false;
    try {
      const state = await stub.loadSignalState({ includeHistory: false });
      const evaluation = await evaluateSignals(
        createAxiomClient(fetchImpl, axiomToken),
        state,
        nowMs,
        { invariantsEnabled: true, loadHistory: keys => stub.loadSignalHistory(keys) }
      );

      let intakeToken: string | undefined;
      if (config.dispatchMode === 'webhook') {
        try {
          intakeToken = await readO11ySecret(env, 'KWF_O11Y_INTAKE_TOKEN', deps.ctx);
        } catch (error) {
          log(
            JSON.stringify({
              event: 'o11y.signal.intake_token_unavailable',
              errorClass: error instanceof Error ? error.name : typeof error,
            })
          );
        }
      }

      const baselineComplete = isBaselineComplete(evaluation.baseline, nowMs);
      const episodes = new Map<string, StoredSignalEpisode>(
        state.episodes.map(({ fingerprint, ...episode }) => [fingerprint, episode])
      );
      const summary = await runSignalRunner(
        {
          findings: evaluation.findings,
          observedDetectors: evaluation.observedDetectors,
          baselineDetectors: new Set(
            baselineComplete ? [] : DETECTORS.filter(detector => detector !== 'new_refusal_reason')
          ),
          baselineSources: evaluation.incompleteSources,
          unavailableSources: evaluation.unavailableSources,
          episodes,
        },
        config,
        {
          log,
          fetchImpl,
          nowMs,
          leaseExpiresAtMs: lease.expiresAtMs,
          ...(intakeToken === undefined ? {} : { intakeToken }),
        }
      );

      const commit = await stub.commitSignalRun({
        runId: lease.runId,
        nowMs,
        baseline: evaluation.baseline,
        sourceBaselines: evaluation.sourceBaselines,
        episodes: [...summary.changed].map(([fingerprint, episode]) => ({
          fingerprint,
          ...episode,
        })),
        servedSightings: evaluation.servedSightings,
        refusalSightings: deliverableRefusalSightings(evaluation, episodes, summary.changed),
        deployments: evaluation.deployments,
      });
      committed = true;
      if (evaluation.backfillGap !== undefined) {
        log(JSON.stringify({ event: 'o11y.signal.backfill_gap', ...evaluation.backfillGap }));
      }
      for (const gap of evaluation.sourceBackfillGaps ?? []) {
        log(JSON.stringify({ event: 'o11y.signal.source_backfill_gap', ...gap }));
      }
      log(
        JSON.stringify({
          event: commit === 'committed' ? 'o11y.signal.run' : 'o11y.signal.commit_rejected',
          dispatchMode: config.dispatchMode,
          baselineComplete,
          detectors: evaluation.detectorStatus,
          sources: evaluation.sourceStatus,
          findings: evaluation.findings.length,
          evaluated: summary.evaluated,
          emitted: summary.emitted,
          dispatched: summary.dispatched,
          dispatchErrors: summary.dispatchErrors,
          schemaErrors: summary.schemaErrors,
          deferred: summary.deferred,
          episodesChanged: summary.changed.size,
        })
      );
    } finally {
      if (!committed) await stub.releaseSignalRun(lease.runId).catch(() => undefined);
    }
  } catch (error) {
    log(
      JSON.stringify({
        event: 'o11y.signal.run_failed',
        errorClass: error instanceof Error ? error.name : typeof error,
      })
    );
  }
}
