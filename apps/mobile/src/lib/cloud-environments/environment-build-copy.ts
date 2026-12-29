// The localized vocabulary of an environment snapshot build, for the
// new-session picker and its detail sheet. Stage, failure and action decisions
// come from the shared runtime-neutral descriptor; these tables only map its
// exhaustive codes to localized copy.
import {
  classifyEnvironmentBuildAction,
  classifyEnvironmentBuildFailure,
  classifyEnvironmentBuildStage,
  type EnvironmentBuildFailureCode,
  type EnvironmentBuildStageCode,
  isEnvironmentBuildActive,
} from '@kilocode/cloud-agent-sdk/environment-build-status';
import { parseTimestamp } from '@kilocode/app-shared/utils';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type TFunction } from 'i18next';

import { formatClockTime, formatDurationIncludingZero, formatPrefixedMoney } from '@/lib/format';
import { type SessionComputeRate } from '@/lib/session-compute-total';

export type EnvironmentBuildStatusRow =
  inferRouterOutputs<MobileRouter>['cloudEnvironments']['buildStatus'];
export type EnvironmentBuildSummaryRow = NonNullable<EnvironmentBuildStatusRow['latestBuild']>;

export function isBuildActive(
  summary: EnvironmentBuildSummaryRow | null | undefined
): summary is EnvironmentBuildSummaryRow {
  return summary !== null && summary !== undefined && isEnvironmentBuildActive(summary.state);
}

const STAGE_KEYS = {
  queued: 'common.queued',
  preparing_clone: 'agentChat.environment.buildCloning',
  preparing_setup: 'agentChat.environment.buildSetup',
  preparing_cleanup: 'agentChat.environment.buildCleanup',
  preparing_other: 'agentChat.environment.buildPreparing',
  capturing: 'agentChat.environment.buildCapturing',
  publishing: 'agentChat.environment.buildPublishing',
  stopping_succeeded: 'agentChat.environment.buildFinishing',
  stopping_canceled: 'common.cancelled',
  stopping_cleanup_failing: 'agentChat.environment.buildStoppingRetrying',
  stopping: 'agentChat.environment.buildStopping',
  succeeded: 'agentChat.environment.buildSucceeded',
  failed: 'common.failed',
  canceled: 'common.cancelled',
  obsolete: 'agentChat.environment.buildSuperseded',
} satisfies Record<EnvironmentBuildStageCode, string>;

/** The one line that names what a build is doing now, or how it ended. */
export function buildStageLabel(summary: EnvironmentBuildSummaryRow, t: TFunction): string {
  return t(STAGE_KEYS[classifyEnvironmentBuildStage(summary)]);
}

const FAILURE_KEYS = {
  clone_failed: 'agentChat.environment.failureClone',
  setup_failed: 'agentChat.environment.failureSetup',
  setup_timeout: 'agentChat.environment.failureTimeout',
  cleanup_failed: 'agentChat.environment.failureCleanup',
  capture_failed: 'agentChat.environment.failureCapture',
  capture_uncertain: 'agentChat.environment.failureCaptureUncertain',
  deadline: 'agentChat.environment.failureDeadline',
  builder_lost: 'agentChat.environment.failureBuilderLost',
  builder_start_failed: 'agentChat.environment.failureBuilderStart',
  input_unavailable: 'agentChat.environment.failureGeneric',
  repository_unauthorized: 'agentChat.environment.failureUnauthorized',
  actor_unauthorized: 'agentChat.environment.failureActorUnauthorized',
  account_blocked: 'agentChat.environment.failureGeneric',
  billing_blocked: 'agentChat.environment.failureBilling',
  billing_unavailable: 'agentChat.environment.failureBillingUnavailable',
  container_limit_reached: 'agentChat.preparation.errorContainerLimitReached',
  configuration_changed: 'agentChat.environment.failureConfiguration',
  runtime_changed: 'agentChat.environment.failureRuntime',
  snapshots_disabled: 'agentChat.environment.buildsUnavailable',
  environment_deleted: 'agentChat.environment.failureGeneric',
  canceled: 'common.cancelled',
  not_found: 'agentChat.environment.failureGeneric',
  unsupported_provider: 'agentChat.environment.buildsUnavailable',
  unsupported: 'agentChat.environment.buildsUnavailable',
  sandbox_v1_not_enabled: 'agentChat.environment.buildsUnavailable',
  byoc_not_enrolled: 'agentChat.environment.buildsUnavailable',
  byoc_or_paid_compute_required: 'agentChat.environment.buildsUnavailable',
  provider_retired: 'agentChat.environment.buildsUnavailable',
  organization_access_revoked: 'agentChat.environment.failureActorUnauthorized',
  network_secrets_require_cloudflare: 'agentChat.environment.failureGeneric',
  network_secret_configuration_invalid: 'agentChat.environment.failureGeneric',
  runtime: 'agentChat.environment.failureRuntime',
  unknown: 'agentChat.environment.failureGeneric',
} satisfies Record<EnvironmentBuildFailureCode, string>;

export function buildFailureText(reason: string | null, t: TFunction): string | null {
  const code = classifyEnvironmentBuildFailure(reason);
  return code === null ? null : t(FAILURE_KEYS[code]);
}

/**
 * The build line the picker row and the detail sheet's summary show: what the
 * build is doing, how the last one ended, or how the published snapshot
 * stands.
 */
export function buildSummaryLabel(
  status: EnvironmentBuildStatusRow | undefined,
  t: TFunction
): string {
  if (status === undefined) {
    return t('common.loading');
  }
  if (!status.supported) {
    return t('agentChat.environment.buildUnavailableShort');
  }
  if (status.activeBuild !== null) {
    return buildStageLabel(status.activeBuild, t);
  }
  const latest = status.latestBuild;
  if (latest !== null && latest.state !== 'succeeded') {
    return buildStageLabel(latest, t);
  }
  if (status.published !== null) {
    // Only `revision` means the settings changed; `age` and `image` each name
    // their own cause, as the web's staleness copy does.
    const stale = status.published.stale;
    if (stale === 'age') {
      return t('agentChat.environment.buildStaleAge');
    }
    if (stale === 'image') {
      return t('agentChat.environment.buildStaleImage');
    }
    if (stale === 'revision') {
      return t('agentChat.environment.buildStale');
    }
    return t('agentChat.environment.buildSucceeded');
  }
  return t('agentChat.environment.buildNotBuilt');
}

/**
 * The single build control the detail sheet shows. A build needs a supported
 * provider and a saved configuration; a running build can be canceled; a build
 * that is cleaning up blocks a new one. `canManage` is the web's own gate: an
 * organization member without a managing role never sees the control.
 */
export type EnvironmentBuildAction =
  | { kind: 'build' | 'refresh' }
  | { kind: 'cancel'; buildId: string }
  | { kind: 'none'; message: string };

export function environmentBuildAction(
  status: EnvironmentBuildStatusRow | undefined,
  options: { canManage: boolean },
  t: TFunction
): EnvironmentBuildAction {
  const action = classifyEnvironmentBuildAction(status, options);
  if (action.kind === 'not_manager') {
    return { kind: 'none', message: t('agentChat.environment.onlyManagersCanBuild') };
  }
  if (action.kind === 'loading') {
    return { kind: 'none', message: t('common.loading') };
  }
  if (action.kind === 'unsupported') {
    return { kind: 'none', message: t('agentChat.environment.buildsUnavailable') };
  }
  if (action.kind === 'stopping') {
    return { kind: 'none', message: t('agentChat.environment.waitForBuilder') };
  }
  if (action.kind === 'cancel') {
    return { kind: 'cancel', buildId: action.buildId };
  }
  return { kind: action.kind };
}

/**
 * The repositories and short commits a published snapshot was built from.
 * Multi-repository snapshots list each repository; older single-repository
 * snapshots fall back to their branch and commit.
 */
export function publishedSnapshotSources(
  published: NonNullable<EnvironmentBuildStatusRow['published']>
): string[] {
  if (published.repositories !== undefined) {
    return published.repositories.map(repository =>
      repository.commit.length === 0
        ? repository.repoFullName
        : `${repository.repoFullName} · ${repository.commit.slice(0, 8)}`
    );
  }
  const parts: string[] = [];
  if (published.sourceBranch !== null) {
    parts.push(published.sourceBranch);
  }
  if (published.sourceCommit !== null) {
    parts.push(published.sourceCommit.slice(0, 8));
  }
  return parts.length === 0 ? [] : [parts.join(' · ')];
}

/**
 * A fresh session start would time out when setup alone exceeds its budget.
 * The published snapshot's setup duration is what a session would run; a
 * failed or canceled latest build's duration is the next-best evidence.
 */
export function buildSetupBudgetWarning(
  status: EnvironmentBuildStatusRow,
  t: TFunction,
  locale: string
): string | null {
  const duration = status.published?.setupDurationMs ?? status.latestBuild?.setupDurationMs ?? null;
  const budget = status.sessionPreparationBudgetMs;
  if (duration === null || !Number.isFinite(budget) || duration <= budget) {
    return null;
  }
  return t('agentChat.environment.buildSetupBudget', {
    duration: formatDurationIncludingZero(duration / 1000, locale),
    budget: formatDurationIncludingZero(status.sessionPreparationBudgetMs / 1000, locale),
  });
}

/** Automatic builds paused after failures; a manual build still runs. */
export function buildBackoffWarning(
  backoff: NonNullable<EnvironmentBuildStatusRow['automaticBackoff']>,
  t: TFunction,
  locale: string
): string {
  return t('agentChat.environment.buildBackoff', {
    count: backoff.failures,
    at: formatClockTime(parseTimestamp(backoff.nextAttemptAt), locale),
  });
}

function usableHourlyUsd(rate: SessionComputeRate | undefined): number | null {
  if (
    rate === undefined ||
    !rate.available ||
    rate.hourlyUsd === null ||
    !Number.isFinite(rate.hourlyUsd) ||
    rate.hourlyUsd <= 0
  ) {
    return null;
  }
  return rate.hourlyUsd;
}

/**
 * The Kilo-hosted build price note: standard-3 runs without setup commands,
 * standard-4 runs with them. Omitted when either rate is unavailable.
 */
export function buildComputePriceNote(
  rates: readonly SessionComputeRate[] | undefined,
  t: TFunction,
  locale: string
): string | null {
  const standard = usableHourlyUsd(rates?.find(rate => rate.instance === 'standard-3'));
  const setup = usableHourlyUsd(rates?.find(rate => rate.instance === 'standard-4'));
  if (standard === null || setup === null) {
    return null;
  }
  const hourly = (hourlyUsd: number) =>
    t('cloudAgent.compute.perHour', { rate: formatPrefixedMoney(hourlyUsd, locale) });
  return t('agentChat.environment.buildComputePrice', {
    standard: hourly(standard),
    setup: hourly(setup),
  });
}
