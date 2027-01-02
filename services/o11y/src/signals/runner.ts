/**
 * Signal runner: the I/O core between detector findings and the KWF intake.
 *
 * Each run feeds every finding to its episode as an `above` observation and
 * every other active episode of a detector whose telemetry was read as
 * `below`; episodes of detectors without data this run see nothing, so a
 * telemetry gap can neither open nor close an incident. A fresh episode
 * (`notify`) POSTs once; an episode whose open POST landed POSTs once more
 * when it closes. Either transition is committed only after a 2xx, so a
 * failed, unauthorized or deferred POST keeps the prior state and the next run
 * replays it. Shadow mode logs the payloads instead and sends nothing.
 *
 * Every payload passes `SignalEpisodeWebhookPayloadSchema` before it can
 * leave the process; a mismatch is logged and skipped, never sent, never
 * thrown into the cron path.
 */
import { z } from 'zod';

import {
  EpisodeStateSchema,
  SignalEpisodeWebhookPayloadSchema,
  type DetectorId,
  type EpisodeState,
  type SignalEpisodeWebhookPayload,
} from '@kilocode/app-shared/observability';
import { fetchWithTimeout } from '@kilocode/worker-utils';

import { SignalFindingSchema, type SignalFinding } from './detectors';
import {
  chronicNotificationOwed,
  createClosedEpisode,
  seedBaselineEpisode,
  transitionSignalEpisode,
} from './episode-machine';
import { PRIMARY_REFUSAL_SOURCE_ID, type RefusalSourceId } from './state-types';

export const SIGNALS_ENV = {
  enabled: 'O11Y_SIGNALS_ENABLED',
  dispatchMode: 'SIGNALS_DISPATCH_MODE',
  webhookUrl: 'SIGNALS_WEBHOOK_URL',
} as const;

export const MAX_FINDINGS_PER_RUN = 100;
export const MAX_WEBHOOK_CONCURRENCY = 4;
export const WEBHOOK_TIMEOUT_MS = 5000;
/** Overall webhook dispatch budget for one run; later POSTs defer to the next run. */
export const WEBHOOK_RUN_BUDGET_MS = 25_000;
/**
 * Slack kept between a POST's own timeout and the run lease's expiry, for clock drift between
 * the Worker and the Durable Object and for the commit that follows the POSTs.
 */
export const LEASE_SAFETY_MARGIN_MS = 30_000;

export const SignalRunnerConfigSchema = z
  .object({
    enabled: z.boolean(),
    dispatchMode: z.enum(['shadow', 'webhook']),
    webhookUrl: z.string().url().optional(),
    maxFindingsPerRun: z.number().int().min(1).max(MAX_FINDINGS_PER_RUN),
  })
  .strict();
export type SignalRunnerConfig = z.infer<typeof SignalRunnerConfigSchema>;

/**
 * Parse runner config from environment values. Anything unrecognized fails
 * closed: disabled unless exactly `true`, shadow unless exactly `webhook`.
 */
export function parseSignalConfig(env: Record<string, string | undefined>): SignalRunnerConfig {
  const enabled = env[SIGNALS_ENV.enabled] === 'true';
  const dispatchMode = env[SIGNALS_ENV.dispatchMode] === 'webhook' ? 'webhook' : 'shadow';
  const webhookUrl = env[SIGNALS_ENV.webhookUrl];
  return SignalRunnerConfigSchema.parse({
    enabled,
    dispatchMode,
    // The webhook URL is parsed (and must be a valid URL) only when signals
    // are enabled in webhook mode, so a blank or malformed value can never
    // break shadow or disabled config parsing.
    ...(!enabled || dispatchMode !== 'webhook' || webhookUrl === undefined || webhookUrl === ''
      ? {}
      : { webhookUrl }),
    maxFindingsPerRun: MAX_FINDINGS_PER_RUN,
  });
}

export { SignalFindingSchema };
export const StoredSignalEpisodeSchema = z
  .object({
    episode: EpisodeStateSchema,
    finding: SignalFindingSchema,
    dispatchedOpen: z.boolean(),
    baselineSeeded: z.boolean().optional(),
  })
  .strict();
export type StoredSignalEpisode = z.infer<typeof StoredSignalEpisodeSchema>;

export type SignalRunInput = {
  findings: readonly SignalFinding[];
  /**
   * Detectors whose telemetry this run read completely and whose findings no cap cut short; only
   * their silent episodes observe `below`.
   */
  observedDetectors: ReadonlySet<DetectorId>;
  /** Detectors still collecting their baseline: findings seed silent chronic episodes. */
  baselineDetectors: ReadonlySet<DetectorId>;
  /** Refusal sources still collecting their per-source baseline: their findings stay silent. */
  baselineSources?: ReadonlySet<RefusalSourceId>;
  /** Refusal sources whose telemetry read failed this run: their episodes observe nothing. */
  unavailableSources?: ReadonlySet<RefusalSourceId>;
  /** Prior episodes by fingerprint; absent means closed. */
  episodes: ReadonlyMap<string, StoredSignalEpisode>;
};

export type SignalRunnerDeps = {
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  nowMs: number;
  /** Monotonic clock for the dispatch run budget. Defaults to `Date.now`. */
  monotonicNowMs?: () => number;
  /** Bearer token the KWF intake requires; absent means every POST fails closed this run. */
  intakeToken?: string;
  /**
   * When the run lease expires (wall clock). No POST starts unless it can finish, with
   * `LEASE_SAFETY_MARGIN_MS` to spare, before then: once another run can take the lease, this
   * run must not send from its stale snapshot.
   */
  leaseExpiresAtMs?: number;
  /** Wall clock for the lease fence. Defaults to `Date.now`. */
  wallClockMs?: () => number;
};

export type SignalRunSummary = {
  evaluated: number;
  emitted: number;
  dispatched: number;
  schemaErrors: number;
  dispatchErrors: number;
  /** POSTs not attempted because the run budget ran out; retried next run. */
  deferred: number;
  /** Episodes this run changed, by fingerprint, for the caller to persist. */
  changed: Map<string, StoredSignalEpisode>;
};

export function buildWebhookPayload(args: {
  finding: SignalFinding;
  episode: EpisodeState;
  observedAtMs: number;
  dispatchMode: 'shadow' | 'webhook';
}): SignalEpisodeWebhookPayload {
  return SignalEpisodeWebhookPayloadSchema.parse({
    version: 'v1',
    kind: 'o11y.signal.episode',
    fingerprint: args.finding.fingerprint,
    surface: args.finding.surface,
    signalClass: args.finding.signalClass,
    detectorId: args.finding.detectorId,
    severity: args.finding.severity,
    mechanism: args.finding.mechanism,
    failure: args.finding.failure,
    ...(args.finding.flowId === undefined ? {} : { flowId: args.finding.flowId }),
    episode: args.episode,
    evidence: args.finding.evidence,
    observedAtMs: args.observedAtMs,
    dispatchMode: args.dispatchMode,
  });
}

type SeverityTier = 'page' | 'ticket' | 'info';

function severityTier(severity: string): SeverityTier {
  switch (severity) {
    case 'page':
      return 'page';
    case 'ticket':
      return 'ticket';
    default:
      return 'info';
  }
}

/**
 * Select up to `limit` findings without letting an earlier burst starve other detectors. Findings
 * are considered by severity tier first (page, then ticket, then info), and within each tier slots
 * are shared round-robin across detectors in first-seen detector order while preserving input
 * order within each detector's queue. Repeated findings are never deduplicated.
 */
function selectBoundedFindings(
  findings: readonly SignalFinding[],
  limit: number
): { bounded: SignalFinding[]; dropped: SignalFinding[] } {
  const byTier = new Map<SeverityTier, Map<DetectorId, SignalFinding[]>>();
  for (const finding of findings) {
    const tier = severityTier(finding.severity);
    let detectors = byTier.get(tier);
    if (detectors === undefined) {
      detectors = new Map();
      byTier.set(tier, detectors);
    }
    let queue = detectors.get(finding.detectorId);
    if (queue === undefined) {
      queue = [];
      detectors.set(finding.detectorId, queue);
    }
    queue.push(finding);
  }

  const bounded: SignalFinding[] = [];
  const dropped: SignalFinding[] = [];
  for (const tier of ['page', 'ticket', 'info'] as const) {
    const detectors = byTier.get(tier);
    if (detectors === undefined) continue;
    const queues = [...detectors.values()];
    while (bounded.length < limit) {
      let tookAny = false;
      for (const queue of queues) {
        const next = queue.shift();
        if (next === undefined) continue;
        bounded.push(next);
        tookAny = true;
        if (bounded.length >= limit) break;
      }
      if (!tookAny) break;
    }
    for (const queue of queues) dropped.push(...queue);
  }
  return { bounded, dropped };
}

function logJson(deps: SignalRunnerDeps, record: Record<string, unknown>): void {
  try {
    deps.log(JSON.stringify(record));
  } catch {
    // A failed log line must never fail the scheduled run.
  }
}

type DispatchOutcome = 'dispatched' | 'failed' | 'deferred';

/**
 * Run findings and silent episodes through their transitions and emit or
 * dispatch the result. Never throws: schema and dispatch failures are counted
 * and logged.
 */
export async function runSignalRunner(
  input: SignalRunInput,
  config: SignalRunnerConfig,
  deps: SignalRunnerDeps
): Promise<SignalRunSummary> {
  const summary: SignalRunSummary = {
    evaluated: 0,
    emitted: 0,
    dispatched: 0,
    schemaErrors: 0,
    dispatchErrors: 0,
    deferred: 0,
    changed: new Map(),
  };
  if (!config.enabled) return summary;

  const monotonicNowMs = deps.monotonicNowMs ?? Date.now;
  const runStartedMs = monotonicNowMs();
  const current = (fingerprint: string) =>
    summary.changed.get(fingerprint) ?? input.episodes.get(fingerprint);

  /**
   * The wire payload for `finding` in `episode`, or null after counting and logging a schema
   * error. Every state is validated this way before it is persisted or sent: against the wire
   * contract and against the stored shape (`SignalFindingSchema`, stricter on `flowId` and on
   * unknown keys), so a finding never reaches storage that the next load would drop with its
   * history.
   */
  function payloadFor(
    finding: SignalFinding,
    episode: EpisodeState
  ): SignalEpisodeWebhookPayload | null {
    try {
      SignalFindingSchema.parse(finding);
      return buildWebhookPayload({
        finding,
        episode,
        observedAtMs: deps.nowMs,
        dispatchMode: config.dispatchMode,
      });
    } catch {
      summary.schemaErrors += 1;
      logJson(deps, {
        event: 'o11y.signal.schema_error',
        fingerprint: finding.fingerprint,
        detectorId: finding.detectorId,
      });
      return null;
    }
  }

  /** Validate, then POST (or log in shadow mode). Shadow and 2xx both count as delivered. */
  async function deliver(
    finding: SignalFinding,
    episode: EpisodeState,
    transition: string
  ): Promise<DispatchOutcome | 'schema_error'> {
    const payload = payloadFor(finding, episode);
    if (payload === null) return 'schema_error';
    if (config.dispatchMode === 'shadow') {
      summary.emitted += 1;
      logJson(deps, { event: 'o11y.signal.shadow', transition, payload });
      return 'dispatched';
    }
    const dispatchError = (reason: string, extra: Record<string, unknown> = {}) => {
      summary.dispatchErrors += 1;
      logJson(deps, {
        event: 'o11y.signal.dispatch_error',
        fingerprint: finding.fingerprint,
        detectorId: finding.detectorId,
        transition,
        reason,
        ...extra,
      });
      return 'failed' as const;
    };
    if (config.webhookUrl === undefined || deps.fetchImpl === undefined) {
      return dispatchError('webhook_not_configured');
    }
    if (deps.intakeToken === undefined) return dispatchError('intake_token_unavailable');
    const remainingBudgetMs = WEBHOOK_RUN_BUDGET_MS - (monotonicNowMs() - runStartedMs);
    if (remainingBudgetMs <= 0) {
      summary.deferred += 1;
      logJson(deps, {
        event: 'o11y.signal.webhook.skipped',
        fingerprint: finding.fingerprint,
        detectorId: finding.detectorId,
        reason: 'budget_exhausted',
        transition,
      });
      return 'deferred';
    }
    if (deps.leaseExpiresAtMs !== undefined) {
      const leaseLeftMs = deps.leaseExpiresAtMs - (deps.wallClockMs ?? Date.now)();
      if (leaseLeftMs < WEBHOOK_TIMEOUT_MS + LEASE_SAFETY_MARGIN_MS) {
        summary.deferred += 1;
        logJson(deps, {
          event: 'o11y.signal.webhook.skipped',
          fingerprint: finding.fingerprint,
          detectorId: finding.detectorId,
          reason: 'lease_expiring',
          transition,
        });
        return 'deferred';
      }
    }
    // A 2xx whose commit is then lost or rejected replays next run with a later observedAtMs.
    // The KWF intake makes that harmless: it keys every delivery by (source, detector,
    // fingerprint), coalesces repeats into one pending observation (`mergePendingObservations`
    // in kilo-workflow src/incident-intake.ts), and correlates them to the one incident indexed
    // under that key (`bySignalKey` in src/incident-intake-correlate.ts), so a repeated open or
    // close of the same episode state adds a signal reference, never a second incident.
    try {
      const response = await fetchWithTimeout(
        deps.fetchImpl,
        config.webhookUrl,
        {
          method: 'POST',
          // A redirect would replay the bearer token to another origin; any 3xx is a failure.
          redirect: 'manual',
          headers: {
            authorization: `Bearer ${deps.intakeToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(payload),
        },
        Math.min(WEBHOOK_TIMEOUT_MS, remainingBudgetMs)
      );
      const { ok, status } = response;
      // The status is all we need; cancel the body so its read cannot stall
      // the run (and so fetchWithTimeout clears its timer at once).
      await response.body?.cancel().catch(() => undefined);
      if (!ok) return dispatchError('webhook_http_error', { status });
      summary.dispatched += 1;
      return 'dispatched';
    } catch {
      // Includes the fetch timeout firing: recorded, never rethrown.
      return dispatchError('webhook_fetch_failed');
    }
  }

  // Every finding was over threshold, including those the per-run cap defers: none of them may
  // count as `below`, and a detector that lost findings to the cap skips its below pass this run.
  const seen = new Set(input.findings.map(finding => finding.fingerprint));
  const { bounded, dropped } = selectBoundedFindings(input.findings, config.maxFindingsPerRun);
  const cutDetectors = new Set(dropped.map(finding => finding.detectorId));
  summary.evaluated = bounded.length;

  type WorkItem = { fingerprint: string; run: () => Promise<void> | void };
  const findingWork: WorkItem[] = [];
  const silentWork: WorkItem[] = [];

  for (const finding of bounded) {
    findingWork.push({
      fingerprint: finding.fingerprint,
      run: async () => {
        const prior = current(finding.fingerprint);
        const priorEpisode = prior?.episode ?? createClosedEpisode();
        const dispatchedOpen = prior?.dispatchedOpen ?? false;
        const baselineSeeded = prior?.baselineSeeded === true;
        const baselineGated =
          input.baselineDetectors.has(finding.detectorId) ||
          (finding.source !== undefined && input.baselineSources?.has(finding.source) === true);

        if (baselineGated) {
          const episode = seedBaselineEpisode(priorEpisode, deps.nowMs);
          if (payloadFor(finding, episode) === null) return;
          summary.changed.set(finding.fingerprint, {
            episode,
            finding,
            dispatchedOpen,
            baselineSeeded: true,
          });
          logJson(deps, {
            event: 'o11y.signal.baseline',
            fingerprint: finding.fingerprint,
            detectorId: finding.detectorId,
          });
          return;
        }

        const transition = transitionSignalEpisode(priorEpisode, {
          kind: 'above',
          atMs: deps.nowMs,
        });
        if (transition.notify) {
          // A notify transition is committed only after delivery; every other
          // outcome leaves the prior state, so the next run notifies again.
          const outcome = await deliver(finding, transition.state, transition.transition);
          if (outcome === 'dispatched') {
            summary.changed.set(finding.fingerprint, {
              episode: transition.state,
              finding,
              dispatchedOpen: config.dispatchMode === 'webhook',
            });
          }
          return;
        }
        if (
          config.dispatchMode === 'webhook' &&
          chronicNotificationOwed(transition.state, dispatchedOpen, baselineSeeded)
        ) {
          // One-shot delivery for a chronic episode seeded while its baseline was
          // collecting: 2xx marks it dispatched and clears baselineSeeded so later
          // chronic ticks stay silent. Shadow mode never marks it dispatched, so
          // switching to webhook still opens once.
          const outcome = await deliver(finding, transition.state, 'chronic->chronic');
          if (outcome === 'dispatched') {
            summary.changed.set(finding.fingerprint, {
              episode: transition.state,
              finding,
              dispatchedOpen: config.dispatchMode === 'webhook',
            });
          }
          return;
        }
        // Non-notify progress (open->open, resolving->open, ...) persists with
        // the latest evidence; it owes no POST.
        if (payloadFor(finding, transition.state) === null) return;
        summary.changed.set(finding.fingerprint, {
          episode: transition.state,
          finding,
          dispatchedOpen,
          ...(baselineSeeded ? { baselineSeeded: true } : {}),
        });
      },
    });
  }

  for (const [fingerprint, prior] of input.episodes) {
    if (seen.has(fingerprint)) continue;
    const { detectorId } = prior.finding;
    if (!input.observedDetectors.has(detectorId) || cutDetectors.has(detectorId)) continue;
    const findingSource =
      prior.finding.source ??
      (prior.finding.detectorId === 'new_refusal_reason' ? PRIMARY_REFUSAL_SOURCE_ID : undefined);
    if (findingSource !== undefined && input.unavailableSources?.has(findingSource) === true) {
      continue;
    }
    silentWork.push({
      fingerprint,
      run: async () => {
        const transition = transitionSignalEpisode(prior.episode, {
          kind: 'below',
          atMs: deps.nowMs,
        });
        if (!transition.stateChanged) return;
        const closes = transition.state.state === 'closed' && prior.episode.state !== 'closed';
        const { baselineSeeded: priorBaselineSeeded, ...priorWithoutSeeded } = prior;
        if (!closes || !prior.dispatchedOpen) {
          // Resolving clears any baseline seed; still-active baseline episodes keep it.
          summary.changed.set(fingerprint, {
            ...priorWithoutSeeded,
            episode: transition.state,
            ...(!closes && priorBaselineSeeded === true ? { baselineSeeded: true } : {}),
          });
          return;
        }
        const outcome = await deliver(prior.finding, transition.state, transition.transition);
        if (outcome === 'dispatched') {
          summary.changed.set(fingerprint, {
            ...priorWithoutSeeded,
            episode: transition.state,
            dispatchedOpen: false,
          });
        }
      },
    });
  }

  // Dispatch independent work through a bounded, work-conserving pool. Findings take priority
  // over silent-episode closes, and repeated findings of one fingerprint run strictly in input
  // order so each sees the state left by the preceding attempt.
  let activeCount = 0;
  let pumping = false;
  const activeFingerprints = new Set<string>();
  let firstError: unknown;
  let failed = false;
  let resolveAll: () => void = () => undefined;
  const allDone = new Promise<void>(resolve => {
    resolveAll = resolve;
  });

  function recordFailure(error: unknown): void {
    if (failed) return;
    failed = true;
    firstError = error;
  }

  function takeNextWork(): WorkItem | undefined {
    for (const queue of [findingWork, silentWork]) {
      const index = queue.findIndex(item => !activeFingerprints.has(item.fingerprint));
      if (index !== -1) return queue.splice(index, 1)[0];
    }
    return undefined;
  }

  function maybeFinish(): void {
    if (activeCount === 0 && (failed || (findingWork.length === 0 && silentWork.length === 0))) {
      resolveAll();
    }
  }

  function pump(): void {
    if (pumping) return;
    pumping = true;
    try {
      while (!failed && activeCount < MAX_WEBHOOK_CONCURRENCY) {
        const item = takeNextWork();
        if (item === undefined) break;
        activeFingerprints.add(item.fingerprint);
        activeCount += 1;
        let work: Promise<unknown>;
        try {
          work = Promise.resolve(item.run());
        } catch (error) {
          recordFailure(error);
          work = Promise.reject(error);
        }
        // Contain rejections so they never escape as unhandled rejections while the pool drains.
        // An unexpected failure still rejects the whole run after in-flight work settles, so the
        // caller skips committing a partial summary.
        const finish = (failure?: { error: unknown }) => {
          if (failure !== undefined) recordFailure(failure.error);
          activeFingerprints.delete(item.fingerprint);
          activeCount -= 1;
          pump();
          maybeFinish();
        };
        void work.then(
          () => finish(),
          error => finish({ error })
        );
      }
    } finally {
      pumping = false;
    }
    maybeFinish();
  }

  pump();
  await allDone;
  if (failed) throw firstError;
  return summary;
}
