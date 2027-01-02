import { z } from 'zod';

/**
 * Public environment build contracts (plan "Build admission and execution"),
 * shared by the Worker's tRPC handlers, the /v1 surface and the standalone SDK.
 * They return status and metadata only: no snapshot handle, no secret, no
 * command text and no log of credentials ever crosses this boundary.
 */

export const ENVIRONMENT_BUILD_PUBLIC_STATES = [
  'queued',
  'preparing',
  'capturing',
  'publishing',
  'stopping',
  'succeeded',
  'failed',
  'canceled',
  'obsolete',
] as const;
export type EnvironmentBuildPublicState = (typeof ENVIRONMENT_BUILD_PUBLIC_STATES)[number];

export const ENVIRONMENT_BUILD_OUTCOMES = ['succeeded', 'failed', 'canceled', 'obsolete'] as const;
export type EnvironmentBuildOutcome = (typeof ENVIRONMENT_BUILD_OUTCOMES)[number];

export const ENVIRONMENT_BUILD_ACTIVE_STATES = [
  'queued',
  'preparing',
  'capturing',
  'publishing',
  'stopping',
] as const;
export type EnvironmentBuildActiveState = (typeof ENVIRONMENT_BUILD_ACTIVE_STATES)[number];

export const ENVIRONMENT_BUILD_TERMINAL_STATES = ENVIRONMENT_BUILD_OUTCOMES;

export function isEnvironmentBuildActive(state: EnvironmentBuildPublicState): boolean {
  return (ENVIRONMENT_BUILD_ACTIVE_STATES as readonly string[]).includes(state);
}

export function isEnvironmentBuildTerminal(
  state: EnvironmentBuildPublicState
): state is EnvironmentBuildOutcome {
  return (ENVIRONMENT_BUILD_TERMINAL_STATES as readonly string[]).includes(state);
}

/**
 * Presentation-neutral build stage codes shared by every client. The stage
 * precedence is canonical here: preparing steps, stopping outcomes and cleanup
 * retries, then each terminal state.
 */
export const ENVIRONMENT_BUILD_STAGE_CODES = [
  'queued',
  'preparing_clone',
  'preparing_setup',
  'preparing_cleanup',
  'preparing_other',
  'capturing',
  'publishing',
  'stopping_succeeded',
  'stopping_canceled',
  'stopping_cleanup_failing',
  'stopping',
  'succeeded',
  'failed',
  'canceled',
  'obsolete',
] as const;
export type EnvironmentBuildStageCode = (typeof ENVIRONMENT_BUILD_STAGE_CODES)[number];

export function classifyEnvironmentBuildStage(
  summary: Pick<EnvironmentBuildSummary, 'state' | 'step' | 'outcome' | 'cleanup'>
): EnvironmentBuildStageCode {
  switch (summary.state) {
    case 'queued':
      return 'queued';
    case 'preparing':
      if (summary.step === 'clone') return 'preparing_clone';
      if (summary.step === 'setup') return 'preparing_setup';
      if (summary.step === 'cleanup') return 'preparing_cleanup';
      return 'preparing_other';
    case 'capturing':
      return 'capturing';
    case 'publishing':
      return 'publishing';
    case 'stopping':
      if (summary.outcome === 'succeeded') return 'stopping_succeeded';
      if (summary.outcome === 'canceled') return 'stopping_canceled';
      return summary.cleanup === 'failing' ? 'stopping_cleanup_failing' : 'stopping';
    case 'succeeded':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'canceled';
    case 'obsolete':
      return 'obsolete';
  }
}

/** Steps a builder runner executes while preparing, capturing and cleaning up. */
export const ENVIRONMENT_BUILD_RUNNER_STEPS = ['clone', 'setup', 'cleanup'] as const;
export type EnvironmentBuildRunnerStep = (typeof ENVIRONMENT_BUILD_RUNNER_STEPS)[number];

/** Every step a build reports, including the terminal archive step. */
export const ENVIRONMENT_BUILD_STEPS = [...ENVIRONMENT_BUILD_RUNNER_STEPS, 'archive'] as const;
export type EnvironmentBuildStep = (typeof ENVIRONMENT_BUILD_STEPS)[number];

/**
 * The canonical known failure reasons. Clients map every one of these codes,
 * plus the runtime and unknown fallbacks, so a new reason cannot silently drift
 * to different copy on one platform.
 */
export const ENVIRONMENT_BUILD_FAILURE_REASONS = [
  'clone_failed',
  'setup_failed',
  'setup_timeout',
  'cleanup_failed',
  'capture_failed',
  'capture_uncertain',
  'deadline',
  'builder_lost',
  'builder_start_failed',
  'input_unavailable',
  'repository_unauthorized',
  'actor_unauthorized',
  'account_blocked',
  'billing_blocked',
  'billing_unavailable',
  'container_limit_reached',
  'configuration_changed',
  'runtime_changed',
  'snapshots_disabled',
  'environment_deleted',
  'canceled',
  'not_found',
  'unsupported_provider',
  'unsupported',
  'sandbox_v1_not_enabled',
  'byoc_not_enrolled',
  'byoc_or_paid_compute_required',
  'provider_retired',
  'organization_access_revoked',
  'network_secrets_require_cloudflare',
  'network_secret_configuration_invalid',
] as const;
export type EnvironmentBuildFailureReason = (typeof ENVIRONMENT_BUILD_FAILURE_REASONS)[number];

/** Failure reasons a builder reports; each is part of the canonical vocabulary. */
export const ENVIRONMENT_BUILD_RUNNER_FAILURES = [
  'input_unavailable',
  'clone_failed',
  'setup_failed',
  'setup_timeout',
  'cleanup_failed',
  'canceled',
] as const satisfies readonly EnvironmentBuildFailureReason[];
export type EnvironmentBuildRunnerFailure = (typeof ENVIRONMENT_BUILD_RUNNER_FAILURES)[number];
export const ENVIRONMENT_BUILD_FAILURE_CODES = [
  ...ENVIRONMENT_BUILD_FAILURE_REASONS,
  'runtime',
  'unknown',
] as const;
export type EnvironmentBuildFailureCode = (typeof ENVIRONMENT_BUILD_FAILURE_CODES)[number];

const KNOWN_FAILURE_REASONS = new Set<string>(ENVIRONMENT_BUILD_FAILURE_REASONS);

export function classifyEnvironmentBuildFailure(
  reason: string | null
): EnvironmentBuildFailureCode | null {
  if (reason === null) return null;
  if (KNOWN_FAILURE_REASONS.has(reason)) return reason as EnvironmentBuildFailureReason;
  if (reason.startsWith('runtime_')) return 'runtime';
  return 'unknown';
}

export type EnvironmentBuildActionDescriptor =
  | { kind: 'not_manager' }
  | { kind: 'loading' }
  | { kind: 'unsupported'; unsupportedReason: string | null }
  | { kind: 'stopping' }
  | { kind: 'cancel'; buildId: string }
  | { kind: 'build' }
  | { kind: 'refresh' };

export function classifyEnvironmentBuildAction(
  status:
    | Pick<EnvironmentBuildStatus, 'supported' | 'unsupportedReason' | 'activeBuild' | 'published'>
    | undefined,
  options: { canManage: boolean }
): EnvironmentBuildActionDescriptor {
  if (!options.canManage) return { kind: 'not_manager' };
  if (status === undefined) return { kind: 'loading' };
  if (!status.supported) {
    return { kind: 'unsupported', unsupportedReason: status.unsupportedReason };
  }
  const active = status.activeBuild;
  if (active !== null) {
    if (active.state === 'stopping') return { kind: 'stopping' };
    return { kind: 'cancel', buildId: active.buildId };
  }
  return { kind: status.published === null ? 'build' : 'refresh' };
}

export const environmentBuildSummarySchema = z
  .object({
    buildId: z.string().uuid(),
    revision: z.number().int().positive(),
    trigger: z.enum(['manual', 'session']),
    state: z.enum(ENVIRONMENT_BUILD_PUBLIC_STATES),
    /** The terminal state a stopping build enters once cleanup is confirmed. */
    outcome: z.enum(ENVIRONMENT_BUILD_OUTCOMES).nullable(),
    step: z.enum(ENVIRONMENT_BUILD_STEPS).nullable(),
    failureReason: z.string().nullable(),
    failureDetail: z.string().nullable(),
    sourceCommit: z.string().nullable(),
    sourceBranch: z.string().nullable(),
    setupDurationMs: z.number().int().nonnegative().nullable(),
    createdAt: z.number().int(),
    finishedAt: z.number().int().nullable(),
    cleanup: z.enum(['not_started', 'pending', 'confirmed', 'failing']),
    logTruncated: z.boolean(),
  })
  .strict();
export type EnvironmentBuildSummary = z.infer<typeof environmentBuildSummarySchema>;

export const environmentSnapshotSummarySchema = z
  .object({
    buildId: z.string().uuid(),
    revision: z.number().int().positive(),
    /** A V2 snapshot leaves the singleton commit and branch null. */
    sourceCommit: z.string().nullable(),
    sourceBranch: z.string().nullable(),
    /** The commit each repository of a V2 snapshot was built at; absent for V1. */
    repositories: z
      .array(z.object({ repoFullName: z.string(), commit: z.string() }).strict())
      .optional(),
    capturedAt: z.number().int(),
    size: z.number().nonnegative().nullable(),
    setupDurationMs: z.number().int().nonnegative(),
    /**
     * `revision`: a newer configuration exists; `age`: older than the refresh age;
     * `image`: built for another sandbox image or runtime ABI. A snapshot from an
     * earlier image stays usable; one for another runtime ABI does not.
     */
    stale: z.enum(['revision', 'age', 'image']).nullable(),
    expiresAt: z.number().int(),
  })
  .strict();
export type EnvironmentSnapshotSummary = z.infer<typeof environmentSnapshotSummarySchema>;

export const environmentBuildStatusSchema = z
  .object({
    environmentId: z.string().uuid(),
    /** False when the environment's provider cannot build snapshots. */
    supported: z.boolean(),
    unsupportedReason: z.string().nullable(),
    configurationRevision: z.number().int().positive(),
    activeBuild: environmentBuildSummarySchema.nullable(),
    latestBuild: environmentBuildSummarySchema.nullable(),
    published: environmentSnapshotSummarySchema.nullable(),
    automaticBackoff: z
      .object({
        revision: z.number().int().positive(),
        failures: z.number().int().nonnegative(),
        nextAttemptAt: z.number().int(),
      })
      .strict()
      .nullable(),
    /** A fresh session start that takes longer than this times out. */
    sessionPreparationBudgetMs: z.number().int().positive(),
  })
  .strict();
export type EnvironmentBuildStatus = z.infer<typeof environmentBuildStatusSchema>;

export const environmentBuildLogsSchema = z
  .object({
    buildId: z.string().uuid(),
    lines: z.array(z.object({ seq: z.number().int(), text: z.string() }).strict()),
    /** Pass back to read the following lines. */
    nextCursor: z.number().int().nonnegative(),
    truncated: z.boolean(),
    /** The build is terminal: no more lines will arrive. */
    complete: z.boolean(),
  })
  .strict();
export type EnvironmentBuildLogs = z.infer<typeof environmentBuildLogsSchema>;

export const environmentBuildAcceptedSchema = z
  .object({
    status: z.literal('accepted'),
    buildId: z.uuid(),
    /** False when the same request id or revision returned an existing build. */
    created: z.boolean(),
  })
  .strict();
export type EnvironmentBuildAccepted = z.infer<typeof environmentBuildAcceptedSchema>;

export const environmentBuildCancelResultSchema = z
  .object({ status: z.enum(['canceling', 'canceled', 'not_active']) })
  .strict();
export type EnvironmentBuildCancelResult = z.infer<typeof environmentBuildCancelResultSchema>;

export const ENVIRONMENT_BUILD_STATUS_BATCH_MAX = 100;

export function chunkEnvironmentIds(environmentIds: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < environmentIds.length; index += ENVIRONMENT_BUILD_STATUS_BATCH_MAX) {
    chunks.push(environmentIds.slice(index, index + ENVIRONMENT_BUILD_STATUS_BATCH_MAX));
  }
  return chunks;
}
