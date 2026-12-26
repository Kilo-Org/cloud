import {
  classifyEnvironmentBuildAction,
  classifyEnvironmentBuildFailure,
  classifyEnvironmentBuildStage,
  isEnvironmentBuildActive,
  type EnvironmentBuildFailureCode,
  type EnvironmentBuildRequestResult,
  type EnvironmentBuildStageCode,
  type EnvironmentBuildStatus,
  type EnvironmentBuildSummary,
} from '@cloud-agent-shared/environment-build-status';

/**
 * Presentation rules for environment snapshot builds, kept free of React so
 * they are unit-tested. Copy follows the plan's environment settings notices.
 */

export type { EnvironmentBuildRequestResult, EnvironmentBuildStatus, EnvironmentBuildSummary };

export function isBuildActive(summary: EnvironmentBuildSummary | null | undefined): boolean {
  return summary !== null && summary !== undefined && isEnvironmentBuildActive(summary.state);
}

const STAGE_TEXT: Record<EnvironmentBuildStageCode, string> = {
  queued: 'Queued',
  preparing_clone: 'Cloning the default branch',
  preparing_setup: 'Running setup commands',
  preparing_cleanup: 'Removing credentials',
  preparing_other: 'Starting the builder',
  capturing: 'Capturing the snapshot',
  publishing: 'Publishing the snapshot',
  stopping_succeeded: 'Published; stopping the builder',
  stopping_canceled: 'Canceling',
  stopping_cleanup_failing: 'Stopping the builder (retrying)',
  stopping: 'Stopping the builder',
  succeeded: 'Succeeded',
  failed: 'Failed',
  canceled: 'Canceled',
  obsolete: 'Superseded',
};

/** The one line that names what a build is doing now, or how it ended. */
export function buildStageLabel(summary: EnvironmentBuildSummary): string {
  return STAGE_TEXT[classifyEnvironmentBuildStage(summary)];
}

const FAILURE_TEXT: Record<EnvironmentBuildFailureCode, string> = {
  clone_failed: 'The repository could not be cloned.',
  setup_failed: 'A setup command failed. See the build log.',
  setup_timeout: 'A setup command timed out. See the build log.',
  cleanup_failed: 'Credentials could not be removed, so no snapshot was taken.',
  capture_failed: 'The snapshot could not be captured.',
  capture_uncertain: 'The snapshot result was lost; the build was not published.',
  deadline: 'The build did not finish within 30 minutes.',
  builder_lost: 'The builder stopped reporting.',
  builder_start_failed: 'The builder could not start.',
  input_unavailable: 'The builder could not read its inputs.',
  repository_unauthorized: 'Repository access is no longer authorized.',
  actor_unauthorized: 'The person who started the build no longer has access.',
  account_blocked: 'This account is blocked.',
  billing_blocked: 'Builds need available credits.',
  billing_unavailable: 'Billing could not admit the build. Try again.',
  container_limit_reached: 'The concurrent container limit is reached.',
  configuration_changed: 'The configuration changed during the build.',
  runtime_changed: 'The runtime changed before the build could run.',
  snapshots_disabled: 'Snapshot builds are unavailable for this environment.',
  environment_deleted: 'The environment was deleted.',
  canceled: 'The build was canceled.',
  not_found: 'The environment was not found.',
  unsupported_provider: 'Snapshot builds are unavailable for this account.',
  unsupported: 'The environment build target is no longer supported.',
  sandbox_v1_not_enabled: 'Environment builds are not enabled for this account.',
  byoc_not_enrolled: 'Environment builds require an enrolled Bring Your Own Cloud connection.',
  byoc_or_paid_compute_required:
    'Environment builds require a ready Bring Your Own Cloud connection or paid managed compute.',
  provider_retired: 'This compute provider is no longer supported.',
  organization_access_revoked: 'Organization access was revoked.',
  network_secrets_require_cloudflare: 'Network secrets require a Cloudflare snapshot builder.',
  network_secret_configuration_invalid:
    'Network secret configuration is invalid. Check the allowed domains before rebuilding.',
  runtime: 'The selected runtime release could not be installed.',
  unknown: 'The build failed.',
};

export function failureText(reason: string | null): string | null {
  const code = classifyEnvironmentBuildFailure(reason);
  return code === null ? null : FAILURE_TEXT[code];
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

export function formatAge(timestamp: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

/** A fresh session start would time out when setup alone exceeds its budget. */
export function setupBudgetWarning(status: EnvironmentBuildStatus): string | null {
  const duration = status.published?.setupDurationMs ?? status.latestBuild?.setupDurationMs ?? null;
  if (duration === null || duration <= status.sessionPreparationBudgetMs) return null;
  return `Fresh setup took ${formatDuration(duration)}, longer than the ${formatDuration(
    status.sessionPreparationBudgetMs
  )} a session start allows. Sessions without the snapshot would time out.`;
}

export function stalenessText(status: EnvironmentBuildStatus): string | null {
  switch (status.published?.stale) {
    case 'revision':
      return 'Environment settings have changed. Refresh the snapshot to include them.';
    case 'age':
      return 'The snapshot is older than four days; the next session starts a refresh.';
    case 'image':
      return 'The snapshot was built for an earlier sandbox image. Sessions keep using it until a refresh publishes, unless the runtime changed.';
    default:
      return null;
  }
}

/** Automatic builds paused for a revision; a manual build still runs. */
export function backoffText(
  backoff: NonNullable<EnvironmentBuildStatus['automaticBackoff']>
): string {
  const attempts =
    backoff.failures === 1 ? '1 failed attempt' : `${backoff.failures} failed attempts`;
  const at = new Date(backoff.nextAttemptAt).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
  return `Automatic builds paused after ${attempts}. Next attempt: ${at}. You can still build manually.`;
}

export type BuildAction =
  | { kind: 'build' | 'refresh'; disabledReason: string | null }
  | { kind: 'cancel'; buildId: string }
  | { kind: 'none'; reason: string };

/**
 * The one control the build detail and the environment menu show. A build needs
 * saved configuration and a supported provider; a running build can be canceled;
 * a build that is cleaning up blocks a new one.
 */
export function buildAction(
  status: EnvironmentBuildStatus | undefined,
  options: { canManage: boolean; hasUnsavedChanges: boolean }
): BuildAction {
  const action = classifyEnvironmentBuildAction(status, options);
  switch (action.kind) {
    case 'not_manager':
      return { kind: 'none', reason: 'Only managers can build snapshots.' };
    case 'loading':
      return { kind: 'none', reason: 'Loading build status.' };
    case 'unsupported':
      return {
        kind: 'none',
        reason: action.unsupportedReason ?? 'Snapshot builds are unavailable.',
      };
    case 'stopping':
      return { kind: 'none', reason: 'Wait for the builder to stop before building again.' };
    case 'cancel':
      return { kind: 'cancel', buildId: action.buildId };
    case 'build':
    case 'refresh':
      return {
        kind: action.kind,
        disabledReason: options.hasUnsavedChanges ? 'Save your changes before building.' : null,
      };
  }
}
