/**
 * Shadow-mode runner (Phase 1.2): the thin I/O adapter around the pure core.
 *
 * Shadow is the default and the fail-safe: findings are emitted as
 * structured `o11y.signal.shadow` logs only. Webhook dispatch requires an
 * explicit `SIGNALS_DISPATCH_MODE = "webhook"` plus a URL, and every payload
 * must pass `SignalEpisodeWebhookPayloadSchema` before it can leave the
 * process — a schema mismatch is logged and skipped, never sent, never
 * thrown into the cron path.
 */
import { z } from 'zod';

import {
  SignalEpisodeWebhookPayloadSchema,
  type EpisodeState,
  type SignalEpisodeWebhookPayload,
} from '@kilocode/app-shared/observability';

import { createClosedEpisode, transitionSignalEpisode } from './episode-machine';
import type { SignalFinding } from './detectors';

export const SIGNALS_ENV = {
  enabled: 'O11Y_SIGNALS_ENABLED',
  dispatchMode: 'SIGNALS_DISPATCH_MODE',
  webhookUrl: 'SIGNALS_WEBHOOK_URL',
} as const;

export const MAX_FINDINGS_PER_RUN = 100;
export const WEBHOOK_TIMEOUT_MS = 5000;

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

export type ShadowRunnerDeps = {
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  nowMs: number;
  /** Prior episode states by fingerprint; absent means closed. Read-only input. */
  episodeStates?: ReadonlyMap<string, EpisodeState>;
};

export type ShadowRunSummary = {
  evaluated: number;
  emitted: number;
  dispatched: number;
  schemaErrors: number;
  dispatchErrors: number;
  /** Next episode states by fingerprint, for the caller to persist. */
  episodeStates: Map<string, EpisodeState>;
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

function logJson(deps: ShadowRunnerDeps, record: Record<string, unknown>): void {
  try {
    deps.log(JSON.stringify(record));
  } catch {
    // A failed log line must never fail the scheduled run.
  }
}

/**
 * Run findings through episode transitions and emit/dispatch them.
 * Never throws: schema and dispatch failures are counted and logged.
 */
export async function runShadowRunner(
  findings: readonly SignalFinding[],
  config: SignalRunnerConfig,
  deps: ShadowRunnerDeps
): Promise<ShadowRunSummary> {
  const summary: ShadowRunSummary = {
    evaluated: 0,
    emitted: 0,
    dispatched: 0,
    schemaErrors: 0,
    dispatchErrors: 0,
    episodeStates: new Map(deps.episodeStates ?? []),
  };
  if (!config.enabled) return summary;

  const bounded = findings.slice(0, config.maxFindingsPerRun);
  summary.evaluated = bounded.length;

  for (const finding of bounded) {
    const prior = summary.episodeStates.get(finding.fingerprint) ?? createClosedEpisode();
    const transition = transitionSignalEpisode(prior, { kind: 'above', atMs: deps.nowMs });

    // Build and validate the payload against the candidate state BEFORE
    // committing it: a schema failure must not consume the transition's
    // one-time `notify`, so the next valid finding replays the same opening.
    let payload: SignalEpisodeWebhookPayload;
    try {
      payload = buildWebhookPayload({
        finding,
        episode: transition.state,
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
      continue;
    }
    summary.episodeStates.set(finding.fingerprint, transition.state);

    if (config.dispatchMode === 'shadow') {
      summary.emitted += 1;
      logJson(deps, {
        event: 'o11y.signal.shadow',
        notify: transition.notify,
        transition: transition.transition,
        payload,
      });
      continue;
    }

    if (!transition.notify) {
      logJson(deps, {
        event: 'o11y.signal.webhook.skipped',
        fingerprint: finding.fingerprint,
        detectorId: finding.detectorId,
        reason: 'not_notify',
        transition: transition.transition,
      });
      continue;
    }

    if (config.webhookUrl === undefined || deps.fetchImpl === undefined) {
      summary.dispatchErrors += 1;
      logJson(deps, {
        event: 'o11y.signal.dispatch_error',
        fingerprint: finding.fingerprint,
        reason: 'webhook_not_configured',
      });
      continue;
    }
    try {
      const response = await deps.fetchImpl(config.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
      if (response.ok) summary.dispatched += 1;
      else {
        summary.dispatchErrors += 1;
        logJson(deps, {
          event: 'o11y.signal.dispatch_error',
          fingerprint: finding.fingerprint,
          reason: 'webhook_http_error',
          status: response.status,
        });
      }
    } catch {
      // Includes the AbortSignal.timeout firing: recorded, never rethrown.
      summary.dispatchErrors += 1;
      logJson(deps, {
        event: 'o11y.signal.dispatch_error',
        fingerprint: finding.fingerprint,
        reason: 'webhook_fetch_failed',
      });
    }
  }
  return summary;
}

/**
 * Scheduled entry point. The detector polling adapter (Axiom reads) lands in
 * a later phase; until then an enabled run records that it ran with no data
 * source and evaluates nothing. Disabled by default, and non-throwing so the
 * existing alerting cron behavior is unchanged.
 */
export async function runScheduledSignalShadow(
  env: Record<string, string | undefined>
): Promise<void> {
  try {
    const config = parseSignalConfig(env);
    if (!config.enabled) return;
    console.log(
      JSON.stringify({
        event: 'o11y.signal.shadow.skipped',
        reason: 'no_data_source_configured',
        dispatchMode: config.dispatchMode,
      })
    );
  } catch {
    // Shadow signals must never break the primary alerting cron.
  }
}
