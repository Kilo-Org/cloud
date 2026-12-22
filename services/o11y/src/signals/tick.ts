/**
 * The scheduled signal tick: read state, read telemetry, evaluate the four
 * telemetry detectors (plus, on the hour, the database invariants), run
 * episodes through the runner, persist the result.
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
  type SignalFinding,
} from './detectors';
import {
  createPostgresInvariantSource,
  isInvariantRunMinute,
  runInvariants,
  type InvariantPostgresSource,
} from './invariant-runner';
import { isFailureStatus, isNotFoundOrMethodNotAllowed } from './noise-filters';
import { parseSignalConfig, runSignalRunner, type StoredSignalEpisode } from './runner';
import {
  getSignalStateDOStub,
  HISTORY_REFRESH_MS,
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
/** Consecutive failed reads after which a backfill slice is skipped as a logged gap. */
export const BACKFILL_MAX_ATTEMPTS = 3;
/**
 * A route counts as shipped by the serving deployment only when it was first seen this soon
 * after the deployment started; a never-served route that appears later is not new code.
 */
export const FIRST_SEEN_IN_DEPLOYMENT_MS = RELEASE_DELTA_WINDOW_MINUTES * MINUTE_MS;
const DETECTORS: readonly DetectorId[] = [
  'zero_success',
  'repetition_loop',
  'new_refusal_reason',
  'release_delta',
  'invariant',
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
  /** Fingerprints one failed invariant check produced no verdict for: never fed `below`. */
  unobservedFingerprints: Set<string>;
  /** Per query: `ok` or `unavailable:<reason>`, for the run log. */
  detectorStatus: Record<string, string>;
  servedSightings: ServedRouteSighting[];
  refusalSightings: EvaluatedRefusalSighting[];
  deployments: DeploymentRecord[];
  baseline: SignalBaselineRecord;
  /** A backfill slice skipped after `BACKFILL_MAX_ATTEMPTS` failed reads. */
  backfillGap?: { startMs: number; endMs: number; reason: string };
  /** New-refusal findings hit the per-detector cap: some refusals were never evaluated. */
  refusalsCapped?: boolean;
};

function statusOf(result: AxiomQueryResult<unknown>): string {
  return result.status === 'ok' ? 'ok' : `unavailable:${result.reason}`;
}

/**
 * Read every detector's telemetry and evaluate it against the stored history.
 * Invariant checks are separate deps so replay runs leave `invariant`
 * unobserved: they run only when the caller supplies deps and the run falls
 * on the hourly boundary.
 */
export async function evaluateSignals(
  client: AxiomClient,
  state: SignalStateSnapshot,
  nowMs: number,
  invariantDeps?: { postgres?: InvariantPostgresSource }
): Promise<SignalEvaluation> {
  const baseline = state.baseline ?? {
    startedAtMs: nowMs,
    backfilledFromMs: nowMs,
    backfillFailures: 0,
  };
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
    unobservedFingerprints: new Set(),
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

  if (routeFailures.status === 'ok') {
    const served = new Map(state.servedRoutes.map(record => [record.routeKey, record]));
    // A stored success can lag the latest one by the history refresh interval.
    const workedCutoffMs = nowMs - SERVED_ROUTE_RETENTION_MS - HISTORY_REFRESH_MS;
    const workedPrior7d = new Set(
      state.servedRoutes
        .filter(record => record.lastOkAtMs !== null && record.lastOkAtMs >= workedCutoffMs)
        .map(record => record.routeKey)
    );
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
                  rows.map(routeAggregateKey).filter(key => {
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
      evaluation.servedSightings.push({
        routeKey: routeAggregateKey(row),
        atMs: nowMs,
        ok: row.okCount > 0,
      });
    }
    evaluation.observedDetectors.add('zero_success');
  }

  if (actorLoops.status === 'ok') {
    addFindings(
      'repetition_loop',
      evaluateRepetitionLoop(actorLoops.rows, { windowMinutes: REPETITION_WINDOW_MINUTES })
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
    const activeFingerprints = new Set(
      state.episodes
        .filter(
          record =>
            record.finding.detectorId === 'new_refusal_reason' && record.episode.state !== 'closed'
        )
        .map(record => record.fingerprint)
    );
    addFindings(
      'new_refusal_reason',
      evaluateNewRefusalReason(refusals.rows, {
        windowMinutes: NEW_REFUSAL_WINDOW_MINUTES,
        priorRefusalKeys,
        activeFingerprints,
      })
    );
    for (const row of refusals.rows) {
      const key = refusalKey(row);
      // The same surface default `evaluateNewRefusalReason` applies.
      const surface = row.surface ?? 'api';
      evaluation.refusalSightings.push({
        refusalKey: refusalIdentity(surface, key),
        atMs: nowMs,
        fingerprint: newRefusalFingerprint(surface, key),
      });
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
    for (const row of backfill.rows) {
      if (atMs >= nowMs - SERVED_ROUTE_RETENTION_MS) {
        evaluation.servedSightings.push({
          routeKey: routeAggregateKey(row),
          atMs,
          ok: row.okCount > 0,
        });
      }
      if (isFailureStatus(row.status) && !isNotFoundOrMethodNotAllowed(row.status)) {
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
  if (invariantDeps !== undefined && isInvariantRunMinute(nowMs)) {
    const invariants = await runInvariants({
      postgres: invariantDeps.postgres,
      axiomClient: client,
      nowMs,
    });
    addFindings('invariant', invariants.findings);
    for (const [invariantId, status] of Object.entries(invariants.statuses)) {
      evaluation.detectorStatus[`invariant:${invariantId}`] = status;
    }
    for (const fingerprint of invariants.unobservedFingerprints) {
      evaluation.unobservedFingerprints.add(fingerprint);
    }
    evaluation.observedDetectors.add('invariant');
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
    // Hourly runs open one replica connection for the invariant checks and
    // close it with the evaluation; other runs never touch the binding. A
    // binding that cannot even be read leaves the Postgres checks
    // unavailable instead of failing the whole tick.
    let invariantPostgres: InvariantPostgresSource | undefined;
    if (isInvariantRunMinute(nowMs)) {
      try {
        if (env.DB_REPLICA !== undefined) {
          invariantPostgres = createPostgresInvariantSource(env.DB_REPLICA.connectionString);
        }
      } catch (error) {
        log(
          JSON.stringify({
            event: 'o11y.signal.invariant_source_error',
            errorClass: error instanceof Error ? error.name : typeof error,
          })
        );
      }
    }
    try {
      const state = await stub.loadSignalState();
      const evaluation = await evaluateSignals(
        createAxiomClient(fetchImpl, axiomToken),
        state,
        nowMs,
        isInvariantRunMinute(nowMs) ? { postgres: invariantPostgres } : undefined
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
          unobservedFingerprints: evaluation.unobservedFingerprints,
          baselineDetectors: new Set(baselineComplete ? [] : DETECTORS),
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
      log(
        JSON.stringify({
          event: commit === 'committed' ? 'o11y.signal.run' : 'o11y.signal.commit_rejected',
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
    } finally {
      await invariantPostgres?.close();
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
