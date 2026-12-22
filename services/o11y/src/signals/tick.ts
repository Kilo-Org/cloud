/**
 * The scheduled signal tick: read state, read telemetry, evaluate the four
 * detectors, run episodes through the runner, persist the result.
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

import { readO11ySecret } from '../secrets';
import { createAxiomClient, type AxiomClient, type AxiomQueryResult } from './axiom';
import {
  evaluateNewRefusalReason,
  evaluateReleaseDeltaRoutes,
  evaluateRepetitionLoop,
  evaluateZeroSuccess,
  refusalKey,
  RELEASE_DELTA_WINDOW_MINUTES,
  routeAggregateKey,
  type SignalFinding,
} from './detectors';
import { isFailureStatus, isNotFoundOrMethodNotAllowed } from './noise-filters';
import { parseSignalConfig, runSignalRunner, type StoredSignalEpisode } from './runner';
import {
  getSignalStateDOStub,
  REFUSAL_KEY_RETENTION_MS,
  SERVED_ROUTE_RETENTION_MS,
  type DeploymentRecord,
  type RefusalKeySighting,
  type ServedRouteSighting,
  type SignalBaselineRecord,
  type SignalStateSnapshot,
} from './SignalStateDO';
import {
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
} from './telemetry';

const MINUTE_MS = 60 * 1000;
/** Signals run on every fifth cron minute; three clean runs close an episode in 15 minutes. */
export const SIGNAL_RUN_INTERVAL_MINUTES = 5;
/** The shortest baseline: one full day, the flap window, of silent observation. */
export const BASELINE_MIN_MS = 24 * 60 * MINUTE_MS;
/** History each run backfills until it reaches the 14-day refusal lookback. */
export const BACKFILL_SLICE_MS = 90 * MINUTE_MS;
const DETECTORS: readonly DetectorId[] = [
  'zero_success',
  'repetition_loop',
  'new_refusal_reason',
  'release_delta',
];

export function isSignalRunMinute(scheduledTimeMs: number): boolean {
  return new Date(scheduledTimeMs).getUTCMinutes() % SIGNAL_RUN_INTERVAL_MINUTES === 0;
}

export function isBaselineComplete(baseline: SignalBaselineRecord, nowMs: number): boolean {
  return (
    nowMs - baseline.startedAtMs >= BASELINE_MIN_MS &&
    baseline.backfilledFromMs <= baseline.startedAtMs - REFUSAL_KEY_RETENTION_MS
  );
}

/**
 * The deployment serving each project now is the one with the most requests
 * in the last few minutes. A change records the new deployment's first
 * request as its start and the outgoing one as its prior; the deployment found
 * on the very first run has an unknown start, so release-delta waits for the
 * next deploy.
 */
export function nextDeployments(
  prior: readonly DeploymentRecord[],
  observations: readonly DeploymentObservation[]
): DeploymentRecord[] {
  const changed: DeploymentRecord[] = [];
  for (const project of SIGNAL_PROJECTS) {
    let serving: DeploymentObservation | undefined;
    for (const observation of observations) {
      if (observation.project !== project || observation.deploymentId === '') continue;
      if (serving === undefined || observation.requests > serving.requests) serving = observation;
    }
    if (serving === undefined) continue;
    const stored = prior.find(record => record.project === project);
    if (stored?.deploymentId === serving.deploymentId) continue;
    changed.push({
      project,
      deploymentId: serving.deploymentId,
      startedAtMs: stored === undefined ? null : serving.firstSeenMs,
      priorDeploymentId: stored?.deploymentId ?? null,
    });
  }
  return changed;
}

export type SignalEvaluation = {
  findings: SignalFinding[];
  observedDetectors: Set<DetectorId>;
  /** Per query: `ok` or `unavailable:<reason>`, for the run log. */
  detectorStatus: Record<string, string>;
  servedSightings: ServedRouteSighting[];
  refusalSightings: RefusalKeySighting[];
  deployments: DeploymentRecord[];
  baseline: SignalBaselineRecord;
};

function statusOf(result: AxiomQueryResult<unknown>): string {
  return result.status === 'ok' ? 'ok' : `unavailable:${result.reason}`;
}

/** Read every detector's telemetry and evaluate it against the stored history. */
export async function evaluateSignals(
  client: AxiomClient,
  state: SignalStateSnapshot,
  nowMs: number
): Promise<SignalEvaluation> {
  const baseline = state.baseline ?? { startedAtMs: nowMs, backfilledFromMs: nowMs };
  const historyTargetMs = baseline.startedAtMs - REFUSAL_KEY_RETENTION_MS;
  const backfillWindow =
    baseline.backfilledFromMs > historyTargetMs
      ? {
          startMs: Math.max(historyTargetMs, baseline.backfilledFromMs - BACKFILL_SLICE_MS),
          endMs: baseline.backfilledFromMs,
        }
      : null;

  const [routeFailures, actorLoops, refusals, deploymentRows, backfill] = await Promise.all([
    readRouteFailures(client, windowEndingAt(nowMs, ZERO_SUCCESS_WINDOW_MINUTES)),
    readActorLoops(client, windowEndingAt(nowMs, REPETITION_WINDOW_MINUTES)),
    readRefusals(client, windowEndingAt(nowMs, NEW_REFUSAL_WINDOW_MINUTES)),
    readDeployments(client, windowEndingAt(nowMs, DEPLOYMENT_WINDOW_MINUTES)),
    backfillWindow === null ? null : readKeySightings(client, backfillWindow),
  ]);

  const evaluation: SignalEvaluation = {
    findings: [],
    observedDetectors: new Set(),
    detectorStatus: {
      zero_success: statusOf(routeFailures),
      repetition_loop: statusOf(actorLoops),
      new_refusal_reason: statusOf(refusals),
      deployments: statusOf(deploymentRows),
      ...(backfill === null ? {} : { backfill: statusOf(backfill) }),
    },
    servedSightings: [],
    refusalSightings: [],
    deployments:
      deploymentRows.status === 'ok' ? nextDeployments(state.deployments, deploymentRows.rows) : [],
    baseline,
  };
  const deployments = new Map(state.deployments.map(record => [record.project, record]));
  for (const record of evaluation.deployments) deployments.set(record.project, record);

  if (routeFailures.status === 'ok') {
    const served = new Map(state.servedRoutes.map(record => [record.routeKey, record]));
    const workedPrior7d = new Set(
      state.servedRoutes
        .filter(
          record =>
            record.lastOkAtMs !== null && record.lastOkAtMs >= nowMs - SERVED_ROUTE_RETENTION_MS
        )
        .map(record => record.routeKey)
    );
    for (const project of SIGNAL_PROJECTS) {
      const rows = routeFailures.rows.filter(row => row.project === project);
      const deployment = deployments.get(project);
      const startedAtMs = deployment?.startedAtMs ?? null;
      evaluation.findings.push(
        ...evaluateZeroSuccess(rows, {
          windowMinutes: ZERO_SUCCESS_WINDOW_MINUTES,
          workedPrior7d,
          ...(startedAtMs === null
            ? {}
            : {
                firstSeenInDeployment: new Set(
                  rows
                    .map(routeAggregateKey)
                    .filter(key => (served.get(key)?.firstSeenAtMs ?? nowMs) >= startedAtMs)
                ),
              }),
          ...(deployment === undefined ? {} : { currentDeploymentId: deployment.deploymentId }),
        })
      );
    }
    for (const row of routeFailures.rows) {
      evaluation.servedSightings.push({
        routeKey: routeAggregateKey(row),
        atMs: nowMs,
        ok: row.okCount > 0,
      });
    }
    evaluation.observedDetectors.add('zero_success');
  }

  if (actorLoops.status === 'ok') {
    evaluation.findings.push(
      ...evaluateRepetitionLoop(actorLoops.rows, { windowMinutes: REPETITION_WINDOW_MINUTES })
    );
    evaluation.observedDetectors.add('repetition_loop');
  }

  if (refusals.status === 'ok') {
    const windowStartMs = nowMs - NEW_REFUSAL_WINDOW_MINUTES * MINUTE_MS;
    // A key first seen inside the current window is still new: history that
    // includes earlier runs of this same window must not mark it as prior.
    const priorRefusalKeys = new Set(
      state.refusalKeys
        .filter(record => record.firstSeenAtMs < windowStartMs)
        .map(record => record.refusalKey)
    );
    evaluation.findings.push(
      ...evaluateNewRefusalReason(refusals.rows, {
        windowMinutes: NEW_REFUSAL_WINDOW_MINUTES,
        priorRefusalKeys,
      })
    );
    for (const row of refusals.rows) {
      evaluation.refusalSightings.push({ refusalKey: refusalKey(row), atMs: nowMs });
    }
    evaluation.observedDetectors.add('new_refusal_reason');
  }

  if (deploymentRows.status === 'ok') {
    let releaseStatus = 'ok';
    for (const deployment of deployments.values()) {
      const { startedAtMs, priorDeploymentId, deploymentId } = deployment;
      if (startedAtMs === null || priorDeploymentId === null) continue;
      const minutesSinceDeploy = (nowMs - startedAtMs) / MINUTE_MS;
      if (minutesSinceDeploy < 0 || minutesSinceDeploy > RELEASE_DELTA_WINDOW_MINUTES) continue;
      const project = SIGNAL_PROJECTS.find(candidate => candidate === deployment.project);
      if (project === undefined) continue;
      const result = await readReleaseRoutes(client, {
        window: { startMs: startedAtMs - RELEASE_PRIOR_WINDOW_MINUTES * MINUTE_MS, endMs: nowMs },
        project,
        deploymentIds: [deploymentId, priorDeploymentId],
      });
      if (result.status !== 'ok') {
        releaseStatus = statusOf(result);
        continue;
      }
      evaluation.findings.push(
        ...evaluateReleaseDeltaRoutes(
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

  if (backfillWindow !== null && backfill?.status === 'ok') {
    const atMs = backfillWindow.endMs;
    for (const row of backfill.rows) {
      if (atMs >= nowMs - SERVED_ROUTE_RETENTION_MS) {
        evaluation.servedSightings.push({
          routeKey: routeAggregateKey(row),
          atMs,
          ok: row.okCount > 0,
        });
      }
      if (isFailureStatus(row.status) && !isNotFoundOrMethodNotAllowed(row.status)) {
        evaluation.refusalSightings.push({ refusalKey: refusalKey(row), atMs });
      }
    }
    evaluation.baseline = { ...baseline, backfilledFromMs: backfillWindow.startMs };
  }
  return evaluation;
}

export type ScheduledSignalDeps = {
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
};

/**
 * Scheduled entry point. Disabled unless `O11Y_SIGNALS_ENABLED` is exactly
 * `true`, runs on every fifth minute, and never throws, so it cannot affect
 * the alerting cron it shares.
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
      axiomToken = await readO11ySecret(env, 'O11Y_AXIOM_QUERY_TOKEN');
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

    const stub = getSignalStateDOStub(env);
    const state = await stub.loadSignalState();
    const evaluation = await evaluateSignals(
      createAxiomClient(fetchImpl, axiomToken),
      state,
      nowMs
    );

    let intakeToken: string | undefined;
    if (config.dispatchMode === 'webhook') {
      try {
        intakeToken = await readO11ySecret(env, 'KWF_O11Y_INTAKE_TOKEN');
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
        baselineDetectors: new Set(baselineComplete ? [] : DETECTORS),
        episodes,
      },
      config,
      {
        log,
        fetchImpl,
        nowMs,
        ...(intakeToken === undefined ? {} : { intakeToken }),
      }
    );

    await stub.commitSignalRun({
      nowMs,
      baseline: evaluation.baseline,
      episodes: [...summary.changed].map(([fingerprint, episode]) => ({ fingerprint, ...episode })),
      servedSightings: evaluation.servedSightings,
      refusalSightings: evaluation.refusalSightings,
      deployments: evaluation.deployments,
    });
    log(
      JSON.stringify({
        event: 'o11y.signal.run',
        dispatchMode: config.dispatchMode,
        baselineComplete,
        detectors: evaluation.detectorStatus,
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
  } catch (error) {
    log(
      JSON.stringify({
        event: 'o11y.signal.run_failed',
        errorClass: error instanceof Error ? error.name : typeof error,
      })
    );
  }
}
