import type { OrganizationAccess } from '@kilocode/web-shared/lib/admin/support-access';
import { createHash, randomUUID } from 'crypto';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  organizationTarget,
  recordKiloAdminElevation,
} from '@kilocode/web-shared/lib/admin/admin-access-log';
import { TRPCError } from '@trpc/server';
import { captureException } from '@sentry/nextjs';
import {
  getIntegrationForOwner,
  updateRepositoriesForIntegration,
} from '@/lib/integrations/db/platform-integrations';
import { fetchGitHubRepositories } from '@/lib/integrations/platforms/github/adapter';
import {
  shouldSyncProviderRepositories,
  type PlatformRepository,
} from '@/lib/integrations/core/types';
import {
  getSecurityAgentConfigWithStatus,
  saveSecurityAgentConfigWithRevision,
  setSecurityAgentEnabled,
} from '@/lib/security-agent/db/security-config';
import {
  lockWorkGrantIntegration,
  previewWorkGrantIntegration,
  workGrantEnrollment,
} from '@/lib/agent-config/db/unattended-work-grants';
import {
  listSecurityFindings,
  getSecurityFindingById,
  getSecurityFindingStatuses,
  getSecurityFindingsSummary,
  getLastSyncTime as getLastSyncTimeDb,
  getOrphanedRepositoriesWithFindingCounts,
  deleteFindingsByRepository as deleteFindingsByRepositoryDb,
} from '@/lib/security-agent/db/security-findings';
import { getDashboardStats } from '@/lib/security-agent/db/dashboard-stats';
import {
  getSecurityAgentCommandStatus,
  getSecurityAgentCommandStatuses,
  listActiveSecurityAgentCommands,
  markApplyAutoRemediationCommandAdmissionFailed,
  type SecurityAgentCommandStatusResponse,
} from '@/lib/security-agent/db/security-commands';
import {
  canStartAnalysis,
  releaseAnalysisStartReservation,
  tryReserveAnalysisRestartSlot,
  tryReserveAnalysisStartSlot,
} from '@/lib/security-agent/db/security-analysis';
import {
  decorateFindingWithRemediation,
  decorateFindingsWithRemediation,
  getRemediationAttemptHistory,
  type SecurityFindingWithRemediation,
} from '@/lib/security-agent/db/security-remediation';
import {
  SecurityAgentAuditReportFindingEventsInputSchema,
  SecurityAgentAuditReportInputSchema,
  SecurityAgentAuditReportQueryError,
  getSecurityAgentAuditReport,
  getSecurityAgentAuditReportFindingEvents,
  getSecurityAgentAuditReportSummary,
  normalizeSecurityAgentAuditReportPeriod,
  type SecurityAgentAuditReportFindingEventsInput,
  type SecurityAgentAuditReportInput,
  type SecurityAgentAuditReportOwner,
} from '@/lib/security-agent/db/security-audit-report';
import {
  hasSecurityReviewPermissions,
  getReauthorizeUrl,
} from '@/lib/security-agent/github/permissions';
import { checkDependabotAlertsAvailability } from '@/lib/security-agent/github/dependabot-api';
import { submitManualSecuritySync } from '@/lib/security-agent/services/manual-sync-client';
import { submitManualFindingDismissal } from '@/lib/security-agent/services/manual-dismiss-client';
import { submitManualAnalysisStart } from '@/lib/security-agent/services/manual-analysis-client';
import {
  submitApplyAutoRemediation,
  submitManualRemediationStart,
  submitRemediationCancellation,
} from '@/lib/security-agent/services/manual-remediation-client';
import {
  autoDismissEligibleFindings,
  countEligibleForAutoDismiss,
} from '@/lib/security-agent/services/auto-dismiss-service';
import type { SecurityReviewOwner } from '@/lib/security-agent/core/types';
import type { Owner as CanonicalOwner } from '@/lib/owner';
import {
  operation_ledgers,
  organizations,
  security_audit_log,
  type OperationLedgerRow,
  type SecurityFinding,
} from '@kilocode/db/schema';
import {
  buildSecurityFindingAuditHumanActor,
  REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS,
} from '@kilocode/worker-utils/security-finding-audit';
import {
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
  OPERATION_PERSISTENCE_FAILED_MESSAGE,
  OPERATION_REPLAY_FAILED_MESSAGE,
  OPERATION_SETTLE_FAILED_MESSAGE,
  SECURITY_AMBIGUOUS_MESSAGE,
  SECURITY_GITHUB_REPOSITORY_NOT_FOUND_CODE,
  SECURITY_OPERATION_IN_PROGRESS_MESSAGE,
  SECURITY_SYNC_PRECONDITION_CODES,
  type SecuritySyncPreconditionCode,
} from '@kilocode/app-shared/security-agent';
import { UpstreamApiError } from '@kilocode/web-shared/lib/trpc/transport';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  SaveSecurityConfigInputSchema,
  ListFindingsInputSchema,
  TriggerSyncInputSchema,
  DismissFindingInputSchema,
  GetFindingInputSchema,
  GetFindingStatusesInputSchema,
  SetEnabledInputSchema,
  StartAnalysisInputSchema,
  StartRemediationInputSchema,
  RetryRemediationInputSchema,
  CancelRemediationInputSchema,
  GetAnalysisInputSchema,
  GetCommandStatusInputSchema,
  GetCommandStatusesInputSchema,
  DeleteFindingsByRepoInputSchema,
  GetDashboardStatsInputSchema,
  GetRepositoriesInputSchema,
  TrackSecurityAgentUiInteractionInputSchema,
  type SaveSecurityConfigInput,
  type ListFindingsInput,
  type TriggerSyncInput,
  type DismissFindingInput,
  type GetFindingInput,
  type GetFindingStatusesInput,
  type SetEnabledInput,
  type StartAnalysisInput,
  type StartRemediationInput,
  type RetryRemediationInput,
  type CancelRemediationInput,
  type GetAnalysisInput,
  type GetCommandStatusInput,
  type GetCommandStatusesInput,
  type DeleteFindingsByRepoInput,
  type GetDashboardStatsInput,
  type GetRepositoriesInput,
  type TrackSecurityAgentUiInteractionInput,
} from '@/lib/security-agent/core/schemas';
import {
  DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
  DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
  DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
  DEFAULT_SECURITY_AGENT_CONFIG,
  parseSecurityAgentConfig,
  resolveSecurityAgentModels,
} from '@/lib/security-agent/core/constants';
import {
  trackSecurityAgentEnabled,
  trackSecurityAgentConfigSaved,
  trackSecurityAgentSync,
  trackSecurityAgentFindingDismissed,
  trackSecurityAgentUiInteraction,
  trackSecurityAgentRemediationAction,
} from '@/lib/security-agent/posthog-tracking';
import {
  canCallerReadStaffAuditActors,
  createSecurityAuditLog,
  logSecurityAudit,
  SecurityAuditLogAction,
} from '@/lib/security-agent/services/audit-log-service';
import {
  admitOperation,
  getOperation,
  isTerminalOperationStatus,
  markReconcilePending,
  recordOperationAcceptance,
  settleOperation,
  isSecurityLedgerIntent,
  type OutboxEventInput,
  type SecurityLedgerIntent,
} from '@kilocode/db/operation-ledger';

type Owner = CanonicalOwner & { userId: string };

type Integration = Awaited<ReturnType<typeof getIntegrationForOwner>> | null;

/**
 * TExtra represents additional input fields injected by the tRPC procedure middleware.
 * For personal routers this is `{}`, for org routers it is `{ organizationId: string }`.
 * This avoids `as` casts throughout the handlers and org router callbacks.
 */
type SecurityAgentDeps<TExtra = {}> = {
  resolveOwner: (ctx: TRPCContext, input: TExtra) => Owner;
  resolveSecurityOwner: (ctx: TRPCContext, input: TExtra) => SecurityReviewOwner;
  resolveResourceId: (ctx: TRPCContext, input: TExtra) => string;
  verifyFindingOwnership: (
    finding: Pick<SecurityFinding, 'owned_by_user_id' | 'owned_by_organization_id'>,
    ctx: TRPCContext,
    input: TExtra
  ) => boolean;
  getIntegration: (ctx: TRPCContext, input: TExtra) => Promise<Integration>;
  getStatusIntegration?: (ctx: TRPCContext, input: TExtra) => Promise<Integration>;
  trackingExtras: (ctx: TRPCContext, input: TExtra) => { organizationId?: string };
};

/**
 * What this router can read out of the owner's cached repository snapshot.
 *
 * `platform_integrations.repositories` is shared with other providers and is
 * typed `number | string` ids, while the Security Agent matches a repository
 * against `selected_repository_ids` by numeric id. The strict reader other
 * modules use throws on an id it cannot match, and every procedure in this
 * router that decorates a finding reads the snapshot, so one unreadable entry
 * answered 500 for the whole findings surface at that owner: the list, the
 * detail and the analysis panel. Read the snapshot once here, report what
 * could not be matched, and let a damaged entry cost only that repository's
 * id-scoped membership.
 */
type RepositorySnapshot = {
  /** Entries this router can match against a selected repository id. */
  repositories: PlatformRepository[];
  /** Every full name in the snapshot, whatever its id. Reading a name never
   * needs an id, so an unreadable id does not remove a repository here. */
  fullNames: string[];
  /** Entries whose id this router cannot match. */
  unreadableCount: number;
};

async function loadRepositoriesForIntegration(
  owner: Owner,
  integration: NonNullable<Integration>
): Promise<PlatformRepository[]> {
  const snapshot = readRepositorySnapshot(owner, integration);
  let repos = snapshot.repositories;
  // A snapshot this router cannot fully read is rebuilt from the provider, so
  // the dropped repositories do not stay invisible in every repository
  // picker. Otherwise the shared snapshot policy decides: a synchronized
  // snapshot answers the list as-is, including an empty one, and only a
  // snapshot that was never synchronized is read from the provider.
  const cachedRepositories = integration.repositories ? snapshot.repositories : null;
  if (
    integration.platform_installation_id &&
    (snapshot.unreadableCount > 0 ||
      shouldSyncProviderRepositories({
        forceRefresh: false,
        cachedRepositories,
        repositoriesSyncedAt: integration.repositories_synced_at ?? null,
      }))
  ) {
    const readableCount = repos.length;
    try {
      const appType = integration.github_app_type || 'standard';
      const fetchedRepos = await fetchGitHubRepositories(
        integration.platform_installation_id,
        appType,
        integration.id
      );
      await updateRepositoriesForIntegration(integration.id, fetchedRepos);
      repos = fetchedRepos;
    } catch (error) {
      // A snapshot nothing could be read from has no answer of its own, so
      // it keeps the provider error. A partially read one still lists the
      // entries it could read, and the next read retries the refresh.
      if (readableCount === 0) {
        throw error;
      }
      console.error('Could not refresh the cached GitHub repositories', {
        ownerType: owner.type,
        ownerId: owner.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return repos;
}

function readRepositorySnapshot(owner: Owner, integration: Integration): RepositorySnapshot {
  const snapshot = integration?.repositories ?? null;
  if (!snapshot) {
    return { repositories: [], fullNames: [], unreadableCount: 0 };
  }
  const repositories = snapshot.filter(
    (repository): repository is PlatformRepository => typeof repository.id === 'number'
  );
  const unreadableCount = snapshot.length - repositories.length;
  if (unreadableCount > 0) {
    console.error('Security Agent could not match cached repository ids', {
      ownerType: owner.type,
      ownerId: owner.id,
      unreadableCount,
    });
  }
  return {
    repositories,
    fullNames: snapshot
      .map(repository => repository.full_name)
      .filter((name): name is string => !!name),
    unreadableCount,
  };
}

function getRepoFullNamesInScope(
  owner: Owner,
  integration: Integration,
  config: { repository_selection_mode?: 'all' | 'selected'; selected_repository_ids?: number[] }
): string[] {
  const { repositories } = readRepositorySnapshot(owner, integration);
  if (config.repository_selection_mode === 'all') {
    return repositories.map(repo => repo.full_name).filter((name): name is string => !!name);
  }
  const selectedIds = new Set(config.selected_repository_ids ?? []);
  return repositories
    .filter(repo => selectedIds.has(repo.id))
    .map(repo => repo.full_name)
    .filter((name): name is string => !!name);
}

async function resolveAuditReportOwner(
  ctx: TRPCContext,
  owner: Owner
): Promise<SecurityAgentAuditReportOwner> {
  if (owner.type === 'user') {
    return {
      type: 'user',
      id: ctx.user.id,
      displayName: ctx.user.google_user_name || ctx.user.google_user_email || 'Personal owner',
    };
  }

  const [organization] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, owner.id))
    .limit(1);

  if (!organization) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }

  return {
    type: 'organization',
    id: owner.id,
    displayName: organization.name,
  };
}

/**
 * An audit report request. An organization report carries the access its
 * procedure admitted; a personal report has none.
 */
type AuditReportContext = TRPCContext & { organizationAccess?: OrganizationAccess };

async function logPlatformAdminAuditReportAccess(params: {
  ctx: TRPCContext;
  organizationId: string;
  periodStart: string;
  periodEndExclusive: string;
}): Promise<void> {
  await createSecurityAuditLog({
    owner: { organizationId: params.organizationId },
    actor_id: params.ctx.user.id,
    actor_email: params.ctx.user.google_user_email,
    actor_name: params.ctx.user.google_user_name,
    action: SecurityAuditLogAction.AuditReportGenerated,
    resource_type: 'security_agent_audit_report',
    resource_id: `organization:${params.organizationId}`,
    metadata: {
      owner_type: 'organization',
      period_start: params.periodStart,
      period_end_exclusive: params.periodEndExclusive,
      report_version: 1,
    },
  });
}

function auditReportUnmaskActors(
  ctx: AuditReportContext,
  owner: SecurityAgentAuditReportOwner
): boolean {
  // Staff and unattributed actors show unmasked only on an organization report
  // the procedure admitted through the legacy staff path; every other caller,
  // a member or a support grant included, gets the masked report.
  return (
    owner.type === 'organization' &&
    ctx.organizationAccess !== undefined &&
    canCallerReadStaffAuditActors(ctx.organizationAccess)
  );
}

async function assembleAuditReportSummaryResponse<TExtra>(params: {
  ctx: AuditReportContext;
  input: SecurityAgentAuditReportInput & TExtra;
  deps: SecurityAgentDeps<TExtra>;
}): Promise<
  | { status: 'ok'; report: Awaited<ReturnType<typeof getSecurityAgentAuditReportSummary>> }
  | { status: 'query_failed'; message: 'Report query did not finish' }
> {
  const owner = await resolveAuditReportOwner(
    params.ctx,
    params.deps.resolveOwner(params.ctx, params.input)
  );
  const unmaskActors = auditReportUnmaskActors(params.ctx, owner);
  if (unmaskActors) {
    await recordKiloAdminElevation(params.ctx, {
      reason: 'security_agent_audit_report',
      target: organizationTarget(owner.id),
    });
  }
  try {
    const report = await getSecurityAgentAuditReportSummary({
      owner,
      input: params.input,
      isRequestingUserKiloAdmin: unmaskActors,
    });
    if (unmaskActors) {
      await logPlatformAdminAuditReportAccess({
        ctx: params.ctx,
        organizationId: owner.id,
        periodStart: report.period.start,
        periodEndExclusive: report.period.endExclusive,
      });
    }
    return { status: 'ok', report };
  } catch (error) {
    if (error instanceof SecurityAgentAuditReportQueryError) {
      return { status: 'query_failed', message: 'Report query did not finish' };
    }
    throw error;
  }
}

async function assembleAuditReportFindingEventsResponse<TExtra>(params: {
  ctx: AuditReportContext;
  input: SecurityAgentAuditReportFindingEventsInput & TExtra;
  deps: SecurityAgentDeps<TExtra>;
}): Promise<
  | { status: 'ok'; report: Awaited<ReturnType<typeof getSecurityAgentAuditReportFindingEvents>> }
  | { status: 'query_failed'; message: 'Report query did not finish' }
> {
  const owner = await resolveAuditReportOwner(
    params.ctx,
    params.deps.resolveOwner(params.ctx, params.input)
  );
  const unmaskActors = auditReportUnmaskActors(params.ctx, owner);
  if (unmaskActors) {
    await recordKiloAdminElevation(params.ctx, {
      reason: 'security_agent_audit_report',
      target: organizationTarget(owner.id),
    });
  }
  try {
    const page = await getSecurityAgentAuditReportFindingEvents({
      owner,
      input: params.input,
      isRequestingUserKiloAdmin: unmaskActors,
    });
    if (unmaskActors) {
      const period = normalizeSecurityAgentAuditReportPeriod(params.input);
      await logPlatformAdminAuditReportAccess({
        ctx: params.ctx,
        organizationId: owner.id,
        periodStart: period.start,
        periodEndExclusive: period.endExclusive,
      });
    }
    return { status: 'ok', report: page };
  } catch (error) {
    if (error instanceof SecurityAgentAuditReportQueryError) {
      return { status: 'query_failed', message: 'Report query did not finish' };
    }
    throw error;
  }
}

async function assembleAuditReportResponse<TExtra>(params: {
  ctx: AuditReportContext;
  input: SecurityAgentAuditReportInput & TExtra;
  deps: SecurityAgentDeps<TExtra>;
}): Promise<
  | { status: 'ok'; report: Awaited<ReturnType<typeof getSecurityAgentAuditReport>> }
  | { status: 'query_failed'; message: 'Report query did not finish' }
> {
  const owner = await resolveAuditReportOwner(
    params.ctx,
    params.deps.resolveOwner(params.ctx, params.input)
  );

  const unmaskActors = auditReportUnmaskActors(params.ctx, owner);

  if (unmaskActors) {
    // `isRequestingUserKiloAdmin` below unmasks Kilo-admin and unattributed
    // actors that a customer would see as "Kilo Admin"/"Masked user". Recorded
    // before the query so an over-budget or failed report still attributes the
    // attempt; the DB-backed security audit log is written on success only.
    await recordKiloAdminElevation(params.ctx, {
      reason: 'security_agent_audit_report',
      target: organizationTarget(owner.id),
    });
  }

  try {
    const report = await getSecurityAgentAuditReport({
      owner,
      input: params.input,
      isRequestingUserKiloAdmin: unmaskActors,
    });
    if (unmaskActors) {
      await logPlatformAdminAuditReportAccess({
        ctx: params.ctx,
        organizationId: owner.id,
        periodStart: report.period.start,
        periodEndExclusive: report.period.endExclusive,
      });
    }
    return { status: 'ok', report };
  } catch (error) {
    if (error instanceof SecurityAgentAuditReportQueryError) {
      return { status: 'query_failed', message: 'Report query did not finish' };
    }
    throw error;
  }
}

// Every manual sync and dismissal submission is admitted through the
// `security`-domain ledger BEFORE it reaches the security-sync Worker, so
// admission is not optional. A client `operationKey` is kept as sent, and a
// keyless client gets a server-minted key over the owner scope, the intent and
// the target (`resolveSubmissionKey`), so a repeated intent replays the
// settled result or conflicts instead of queueing a second command. The Worker
// dedupes the command itself by `operation_key`, so the Worker settles the
// ledger row from the terminal command state. The `getCommandStatus` handler
// retries that settle as a fallback, joined by the stored `provider_ref` (the
// Worker's `commandId`). A definitive pre-acceptance rejection (4xx, disabled
// routing, unconfigured service) settles the row `failed`; an ambiguous
// transport outcome (network/5xx/lost correlation ids) marks the row
// `reconcile_pending` so a same-key retry re-submits instead of re-executing
// blind.

/** The Worker's acceptance receipt and correlation ids. */
type AcceptedCommandIds = {
  accepted: true;
  commandId: string;
  /** Correlation ids are absent for intents without a queue run (analysis). */
  runId?: string;
  messageId?: string;
};

type SecurityCommandResult =
  | { kind: 'accepted'; accepted: AcceptedCommandIds }
  | { kind: 'replayed'; canonical: Record<string, unknown> };

/** `security_command_settled` outbox payload (DEC-05): no free text, no resource keys. */
function securitySettledOutboxEvent(params: {
  distinctId: string;
  intent: SecurityLedgerIntent;
  outcome: 'completed' | 'failed' | 'no_op' | 'ambiguous';
  startedAt: number;
}): OutboxEventInput {
  return {
    eventName: 'security_command_settled',
    distinctId: params.distinctId,
    properties: {
      source: 'web',
      surface: 'security',
      phase: 'terminal',
      intent: params.intent,
      outcome: params.outcome,
      duration_ms: Math.max(0, Date.now() - params.startedAt),
    },
  };
}

function securityOwnerScopeKey(owner: SecurityReviewOwner): string {
  return 'organizationId' in owner && owner.organizationId
    ? `org:${owner.organizationId}`
    : `user:${owner.userId}`;
}

/** Security ledger resource identity for a manual sync (owner scope + repo). */
function securitySyncLedgerResourceKey(owner: SecurityReviewOwner, repoFullName?: string): string {
  return `security:manual_sync:${securityOwnerScopeKey(owner)}:${repoFullName ?? '*'}`;
}

/**
 * Stable per-config-revision key for the enable-triggered sync: one stored
 * configuration revision admits at most one sync command. A later enable
 * transition or new scope produces a new revision, and therefore a new key.
 */
function enableSyncOperationKey(owner: SecurityReviewOwner, configRevision: number): string {
  const digest = createHash('sha256')
    .update(`security:enable_sync:${securityOwnerScopeKey(owner)}:${configRevision}`)
    .digest('hex');
  return `enable_sync:${digest}`;
}

/**
 * Window in which two submissions that arrive without a client operation key
 * are the same intent. It is longer than a manual sync normally takes, so a
 * repeat that arrives while the first command is queued or running settles as
 * a duplicate instead of queueing a second command.
 */
const SUBMISSION_DEDUPE_WINDOW_MS = 5 * 60_000;

/** Terminal outcomes that release a window: the intent did not happen. */
const RELEASED_SUBMISSION_STATUSES: ReadonlySet<string> = new Set([
  'failed',
  'interrupted',
  'superseded',
]);

/** Bounded chain depth for released windows, so a repeated failure still retries. */
const SUBMISSION_RELEASE_CHAIN_LIMIT = 4;

function submissionKeyDigest(value: string, length: number): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

type SubmissionScope = {
  owner: SecurityReviewOwner;
  intent: Extract<SecurityLedgerIntent, 'manual_sync' | 'dismiss_finding'>;
  resourceKey: string;
};

/** The dedupe identity of one target, intent and bucket. */
function submissionWindowKey(params: SubmissionScope, window: number): string {
  return `mt:${params.intent}:${submissionKeyDigest(
    [
      'security:submission',
      securityOwnerScopeKey(params.owner),
      params.intent,
      params.resourceKey,
      String(window),
    ].join(':'),
    48
  )}`;
}

/**
 * Outcome of resolving one bucket's identity: the bucket holds a live or settled
 * row (`live`), the bucket holds only released rows and the walk produced a
 * runnable re-derived key (`released`), or the bucket holds no row (`absent`).
 */
type ResolvedBucket = { state: 'live' | 'released' | 'absent'; key: string };

/**
 * Resolves one released generation of a bucket, or reports that its row is
 * absent or live. The key at the start of every iteration was just read, so the
 * returned key is always one that can be admitted: a repeat replays a settled
 * result or conflicts in flight, and a released generation steps to a re-derived
 * key. Past the chain cap the window has spent its retries, so a distinct
 * identity is minted and this submission still runs; the worker's per-owner
 * lease still keeps two runs apart.
 */
async function releaseChain(params: { ctx: TRPCContext; base: string }): Promise<ResolvedBucket> {
  let key = params.base;
  for (let step = 0; step <= SUBMISSION_RELEASE_CHAIN_LIMIT; step += 1) {
    const previous = await getOperation(db, {
      userId: params.ctx.user.id,
      domain: 'security',
      operationKey: key,
    });
    if (!previous) return { state: step === 0 ? 'absent' : 'released', key };
    if (!RELEASED_SUBMISSION_STATUSES.has(previous.status)) return { state: 'live', key };
    if (step === SUBMISSION_RELEASE_CHAIN_LIMIT) {
      // The window has spent its retries: mint a distinct identity so this
      // submission can still run.
      return { state: 'released', key: `${key}:x${submissionKeyDigest(randomUUID(), 8)}` };
    }
    // Re-derived from `base`, not from this step's key, so the identity does not
    // grow with the chain: every step is `base` + 18 characters, and the terminal
    // step adds 10 more, inside the Worker's `operationKey` bound of 128.
    key = `${params.base}:r${submissionKeyDigest(previous.id, 16)}`;
  }
  return { state: 'released', key };
}

/**
 * Operation key for a submission whose client sent none.
 *
 * It digests the owner scope, the intent, the ledger resource key of the target
 * and a dedupe window, so two submissions for one target inside a window share
 * an identity: the ledger replays a settled command or conflicts while it is in
 * flight. Another repository, finding or dismissal input is another target and
 * gets its own key.
 *
 * The current bucket answers whenever it holds any row, live or released: a
 * live row replays or conflicts, and a released row is walked to a runnable key
 * re-derived from it. The bucket before it is consulted only when the current
 * bucket holds nothing, so a submission that straddles a bucket boundary still
 * dedupes against the one that just ended. A retry after a released submission
 * is therefore never answered from the previous bucket's settled result: it
 * runs. Two submissions with no row in either bucket mint the current bucket's
 * key, so the window starts now.
 *
 * A bucket whose submission settled as failed, or that was interrupted or
 * superseded, is released: a settled failure cannot replay, so the key steps
 * along a bounded chain and the next attempt runs. Past the cap a distinct
 * identity is minted, and the worker's per-owner lease still keeps two runs
 * apart.
 */
async function resolveSubmissionKey(
  params: SubmissionScope & { ctx: TRPCContext }
): Promise<string> {
  const currentWindow = Math.floor(Date.now() / SUBMISSION_DEDUPE_WINDOW_MS);
  const candidates: [string, string] = [
    submissionWindowKey(params, currentWindow),
    submissionWindowKey(params, currentWindow - 1),
  ];

  const current = await releaseChain({ ctx: params.ctx, base: candidates[0] });
  if (current.state !== 'absent') return current.key;
  const previous = await releaseChain({ ctx: params.ctx, base: candidates[1] });
  return previous.state === 'absent' ? current.key : previous.key;
}

/** Trimmed, whitespace-collapsed comment, so cosmetic spacing is not a key-reuse mismatch. */
function normalizeDismissComment(comment?: string): string {
  return (comment ?? '').trim().replace(/\s+/g, ' ');
}

/** Security ledger resource identity for a finding dismissal. */
function securityDismissLedgerResourceKey(
  owner: SecurityReviewOwner,
  findingId: string,
  reason: string,
  comment?: string
): string {
  return `security:dismiss_finding:${securityOwnerScopeKey(owner)}:${findingId}:${reason}:${normalizeDismissComment(comment)}`;
}

/** Security ledger resource identity for a manual analysis start. */
function securityAnalysisLedgerResourceKey(owner: SecurityReviewOwner, findingId: string): string {
  return `security:start_analysis:${securityOwnerScopeKey(owner)}:${findingId}`;
}

/**
 * Runs a ledger write whose failure must never produce a success receipt:
 * `work` resolves false when nothing durable was written. Both cases surface
 * `message` as a typed server error, and a same-key retry re-records.
 */
async function requireLedgerWrite(message: string, work: () => Promise<boolean>): Promise<void> {
  try {
    if (!(await work())) {
      throw new Error('the ledger row was missing or in an unexpected state');
    }
  } catch (error) {
    console.error(
      `Security operation ledger write failed: ${error instanceof Error ? error.message : String(error)}`
    );
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message, cause: error });
  }
}

/** The replay receipt for a settled row; only `completed`/`no_op` may replay. */
function replaySettledSecurityRow(row: OperationLedgerRow): Record<string, unknown> {
  if (row.status === 'completed' || row.status === 'no_op') {
    return row.canonical_result ?? {};
  }
  // A settled `failed` row cannot be recovered under the same key: surface a
  // non-retryable typed rejection so the client starts a fresh intent.
  throw new TRPCError({
    code: 'BAD_REQUEST',
    message: OPERATION_REPLAY_FAILED_MESSAGE,
  });
}

/** The handler response for a replayed duplicate, built from the stored result. */
function replayedSecurityResponse(canonical: Record<string, unknown>) {
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  return {
    success: true as const,
    accepted: true as const,
    commandId: text(canonical.commandId),
    runId: text(canonical.runId),
    messageId: text(canonical.messageId),
    replayed: true as const,
  };
}

/**
 * Runs the Worker submission under an already-admitted row:
 * - acceptance records the provider reference durably, then returns accepted;
 * - a definitive pre-acceptance rejection settles the row `failed` and marks
 *   the thrown error with `PRE_ACCEPTANCE_REJECTION` so callers can recover
 *   admission-time state;
 * - an ambiguous transport outcome (BAD_GATEWAY) marks the row
 *   `reconcile_pending` and surfaces a retryable CONFLICT.
 */
const PRE_ACCEPTANCE_REJECTION = Symbol('security.pre-acceptance-rejection');

type PreAcceptanceTaggableError = Error & { [PRE_ACCEPTANCE_REJECTION]?: true };
async function executeSecurityCommandSubmit(args: {
  row: OperationLedgerRow;
  intent: SecurityLedgerIntent;
  distinctId: string;
  startedAt: number;
  submit: () => Promise<AcceptedCommandIds>;
}): Promise<AcceptedCommandIds> {
  const outboxEvent = (outcome: 'failed' | 'ambiguous') =>
    securitySettledOutboxEvent({
      distinctId: args.distinctId,
      intent: args.intent,
      outcome,
      startedAt: args.startedAt,
    });

  let accepted: AcceptedCommandIds;
  try {
    accepted = await args.submit();
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'BAD_GATEWAY') {
      // An ambiguous outcome promises same-key reconciliation, so it is
      // surfaced only once `reconcile_pending` is durable.
      await requireLedgerWrite(
        OPERATION_PERSISTENCE_FAILED_MESSAGE,
        async () =>
          (
            await markReconcilePending(db, {
              rowId: args.row.id,
              outboxEvent: outboxEvent('ambiguous'),
            })
          )?.status === 'reconcile_pending'
      );
      throw new TRPCError({
        code: 'CONFLICT',
        message: SECURITY_AMBIGUOUS_MESSAGE,
      });
    }
    // Best effort: the caller already receives the typed rejection, so a
    // failed settle must not mask it. A later same-key retry re-records.
    try {
      await settleOperation(db, {
        rowId: args.row.id,
        status: 'failed',
        outcomeCode: 'pre_acceptance_rejected',
        outboxEvent: outboxEvent('failed'),
      });
    } catch (settleError) {
      console.error('Failed to settle the security operation ledger row', settleError);
    }
    const taggable = error as PreAcceptanceTaggableError;
    if (taggable instanceof Error && Object.isExtensible(taggable)) {
      taggable[PRE_ACCEPTANCE_REJECTION] = true;
    }
    throw error;
  }
  // The Worker accepted, so an unrecorded provider reference must never yield a
  // success receipt: surface a retryable error and let a same-key retry
  // re-submit. `provider_ref` holds the `commandId`, which is what the terminal
  // command state is later joined back to this row by.
  await requireLedgerWrite(
    OPERATION_SETTLE_FAILED_MESSAGE,
    async () =>
      (await recordOperationAcceptance(db, {
        rowId: args.row.id,
        providerRef: accepted.commandId,
        canonicalResult: {
          commandId: accepted.commandId,
          ...(accepted.runId !== undefined ? { runId: accepted.runId } : {}),
          ...(accepted.messageId !== undefined ? { messageId: accepted.messageId } : {}),
        },
      })) !== null
  );
  return accepted;
}

/**
 * Admits a `security`-domain ledger row and routes the admission:
 * `admitted` runs the Worker submission; `takeover`/`duplicate_reconcile_pending`
 * re-submit (the Worker owns the sync state, so reconciliation is a re-enqueue
 * under the same key); `duplicate_settled` replays the canonical result;
 * in-flight admissions conflict. Cross-intent key reuse is rejected before any
 * outcome is honored, as is a row admitted in another organization scope
 * (`organization_mismatch`).
 */
async function runSecurityLedgerSubmit(args: {
  ctx: TRPCContext;
  owner: SecurityReviewOwner;
  intent: SecurityLedgerIntent;
  operationKey: string;
  resourceKey: string;
  submit: () => Promise<AcceptedCommandIds>;
}): Promise<SecurityCommandResult> {
  const distinctId = args.ctx.user.google_user_email || args.ctx.user.id;
  const startedAt = Date.now();
  const admission = await admitOperation(db, {
    userId: args.ctx.user.id,
    orgId:
      'organizationId' in args.owner && args.owner.organizationId
        ? args.owner.organizationId
        : null,
    domain: 'security',
    intent: args.intent,
    operationKey: args.operationKey,
    resourceKey: args.resourceKey,
    taxonomy: 'reconcile-first',
    // While an `admitted` row holds this lease, same-key retries conflict.
    leaseSeconds: 120,
  });

  // A row stored in another organization scope belongs to a different
  // operation, so it is refused before any outcome is honored.
  if (admission.admission === 'organization_mismatch') {
    throw new TRPCError({ code: 'CONFLICT', message: OPERATION_KEY_REUSE_MISMATCH_MESSAGE });
  }

  if (admission.row.intent !== args.intent || admission.row.resource_key !== args.resourceKey) {
    throw new TRPCError({ code: 'CONFLICT', message: OPERATION_KEY_REUSE_MISMATCH_MESSAGE });
  }

  switch (admission.admission) {
    case 'admitted':
    case 'takeover':
    case 'duplicate_reconcile_pending':
      return {
        kind: 'accepted',
        accepted: await executeSecurityCommandSubmit({
          row: admission.row,
          intent: args.intent,
          distinctId,
          startedAt,
          submit: args.submit,
        }),
      };
    case 'duplicate_settled':
      return { kind: 'replayed', canonical: replaySettledSecurityRow(admission.row) };
    case 'duplicate_in_flight':
    case 'duplicate_reconcile_in_progress':
      throw new TRPCError({
        code: 'CONFLICT',
        message: SECURITY_OPERATION_IN_PROGRESS_MESSAGE,
      });
  }
}

/** Command status → ledger terminal status; a non-terminal command has none. */
const SECURITY_COMMAND_TERMINAL_STATUS = {
  succeeded: 'completed',
  failed: 'failed',
  no_op: 'no_op',
} as const;

/**
 * Retries settlement for a terminal command when the Worker did not complete
 * it. The row is joined by `provider_ref` (the Worker
 * `commandId`) recorded at acceptance and scoped to the admitting user, so a
 * poll never settles another user's row. The settle is a compare-and-set, so
 * later polls are no-ops and the event is emitted exactly once. A settle
 * failure must not fail the status read: the next poll retries it.
 */
async function settleSecurityLedgerForTerminalCommand(params: {
  ctx: TRPCContext;
  command: SecurityAgentCommandStatusResponse;
}): Promise<void> {
  const status =
    SECURITY_COMMAND_TERMINAL_STATUS[
      params.command.status as keyof typeof SECURITY_COMMAND_TERMINAL_STATUS
    ];
  if (!status) return;

  try {
    const [row] = await db
      .select({
        id: operation_ledgers.id,
        intent: operation_ledgers.intent,
        status: operation_ledgers.status,
        admitted_at: operation_ledgers.admitted_at,
      })
      .from(operation_ledgers)
      .where(
        and(
          eq(operation_ledgers.domain, 'security'),
          eq(operation_ledgers.kilo_user_id, params.ctx.user.id),
          eq(operation_ledgers.provider_ref, params.command.id)
        )
      )
      .limit(1);
    if (!row || isTerminalOperationStatus(row.status)) return;
    if (!isSecurityLedgerIntent(row.intent)) return;

    await settleOperation(db, {
      rowId: row.id,
      status,
      outcomeCode: params.command.resultCode,
      outboxEvent: securitySettledOutboxEvent({
        distinctId: params.ctx.user.google_user_email || params.ctx.user.id,
        intent: row.intent,
        outcome: status,
        startedAt: new Date(row.admitted_at).getTime(),
      }),
    });
  } catch (error) {
    console.error('Failed to settle the security operation ledger row from the command state', {
      command_id: params.command.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// The list response nulls `raw_data`, the raw Dependabot alert JSON. It is the
// only heavy field no list UI reads. The detail procedure `getFinding` still
// returns it. The web detail dialog is fed from the list
// and reads `analysis` and `remediationSummary` (including `latestAttempt`),
// so both stay fully intact. The list SQL projects only `raw_data.updated_at`
// for remediation freshness checks, and the response nulls `raw_data` after
// decoration.

function toFindingListItem(
  finding: Omit<SecurityFindingWithRemediation, 'raw_data'> & { raw_data: unknown }
): SecurityFindingWithRemediation {
  return { ...finding, raw_data: null };
}

// The remediation panel renders the ordered remediation audit events for one
// finding. The list decorator stays lean (P2-GH-45a); this detail-only query
// reads the audit log directly. Only the remediation members of
// REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS are timeline events — finding
// lifecycle events are not.

// The remediation members of REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS are the
// timeline events. Filtered from the worker-utils constant (not the
// audit-log-service enum, which tests mock with a partial object) so the six
// remediation action strings stay real.
const REMEDIATION_TIMELINE_ACTIONS = REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS.filter(action =>
  action.startsWith('security.remediation.')
);

type RemediationTimelineEvent = {
  action: string;
  occurredAt: string;
};

const REMEDIATION_TIMELINE_LIMIT = 100;

async function getRemediationTimeline(findingId: string): Promise<RemediationTimelineEvent[]> {
  const effectiveAt = sql<string>`COALESCE(${security_audit_log.occurred_at}, ${security_audit_log.created_at})`;
  // Read the bounded newest window, then restore chronological order for the
  // timeline consumer.
  const rows = await db
    .select({
      action: security_audit_log.action,
      occurredAt: effectiveAt,
    })
    .from(security_audit_log)
    .where(
      and(
        eq(security_audit_log.finding_id, findingId),
        inArray(security_audit_log.action, [...REMEDIATION_TIMELINE_ACTIONS])
      )
    )
    .orderBy(desc(effectiveAt), desc(security_audit_log.created_at), desc(security_audit_log.id))
    .limit(REMEDIATION_TIMELINE_LIMIT);

  return rows.reverse().map(row => ({
    action: row.action,
    occurredAt: new Date(row.occurredAt).toISOString(),
  }));
}

/**
 * A Security Agent precondition rejection: a manual sync, or enabling the agent
 * with no repository in scope. The English message stays the web surface's
 * copy; `upstreamCode` is the stable marker the mobile ledger maps onto
 * translated catalog copy, so the device never parses server prose.
 */
function securityAgentPreconditionError(
  precondition: SecuritySyncPreconditionCode,
  message: string
): TRPCError {
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message,
    cause: new UpstreamApiError(precondition),
  });
}

function assertSecurityWorkGrantIntegration(
  owner: Owner,
  integration: Awaited<ReturnType<typeof previewWorkGrantIntegration>>,
  config: Parameters<typeof getRepoFullNamesInScope>[2]
): string {
  if (
    !integration ||
    !hasSecurityReviewPermissions(integration) ||
    getRepoFullNamesInScope(owner, integration, config).length === 0
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Select an accessible repository before enabling automatic analysis.',
    });
  }
  return integration.id;
}

function securityWorkGrant(ctx: TRPCContext, owner: Owner) {
  const enroll = workGrantEnrollment(
    ctx,
    'security-auto-analysis',
    owner.type === 'org' ? owner.id : undefined
  );
  if (!enroll) return undefined;
  return {
    enroll,
    preflight: async (
      connection: DrizzleConnection,
      config: Parameters<typeof getRepoFullNamesInScope>[2]
    ) => {
      const selected = await getIntegrationForOwner(owner, 'github', undefined, connection);
      const integration =
        selected &&
        (await previewWorkGrantIntegration(
          connection,
          selected.id,
          owner,
          'github',
          'security-auto-analysis'
        ));
      assertSecurityWorkGrantIntegration(owner, integration, config);
    },
    integration: async (
      tx: DrizzleTransaction,
      config: Parameters<typeof getRepoFullNamesInScope>[2]
    ) => {
      const selected = await getIntegrationForOwner(owner, 'github', undefined, tx);
      const integration =
        selected &&
        (await lockWorkGrantIntegration(
          tx,
          selected.id,
          owner,
          'github',
          'security-auto-analysis'
        ));
      return assertSecurityWorkGrantIntegration(owner, integration, config);
    },
  };
}

export function createSecurityAgentHandlers<TExtra = {}>(deps: SecurityAgentDeps<TExtra>) {
  // tRPC passes `undefined` for no-input procedures.  For the personal router
  // TExtra = {}, so the fallback `{}` is structurally correct.  For the org
  // router the middleware always injects `{ organizationId }`.  The cast is
  // the single unavoidable type-unsafe bridge between tRPC's `unknown` input
  // and our generic callbacks.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const toExtra = (input: unknown): TExtra => (input ?? {}) as any;

  return {
    trackUiInteraction: {
      inputSchema: TrackSecurityAgentUiInteractionInputSchema,
      handler: async ({
        ctx,
        input,
      }: {
        ctx: TRPCContext;
        input: TrackSecurityAgentUiInteractionInput & TExtra;
      }) => {
        trackSecurityAgentUiInteraction({
          distinctId: ctx.user.id,
          userId: ctx.user.id,
          organizationId: deps.trackingExtras(ctx, input).organizationId,
          interaction: input.interaction,
        });

        return { success: true };
      },
    },

    getPermissionStatus: async ({ ctx, input }: { ctx: TRPCContext; input: unknown }) => {
      const extra = toExtra(input);
      const integration = await (deps.getStatusIntegration ?? deps.getIntegration)(ctx, extra);

      if (!integration || integration.integration_status !== 'active') {
        return {
          hasIntegration: false,
          hasPermissions: false,
          integrationId: null,
          reauthorizeUrl: null,
          authInvalidAt: integration?.auth_invalid_at ?? null,
          authInvalidReason: integration?.auth_invalid_reason ?? null,
        };
      }

      const hasPermissions = hasSecurityReviewPermissions(integration);
      // UI reauthorization state is intentionally time-invariant: once GitHub returns
      // auth-invalid, keep prompting until a sync or install-refresh path clears the flag.
      const hasEffectivePermissions = hasPermissions && !integration.auth_invalid_at;

      return {
        hasIntegration: true,
        integrationId: integration.id,
        hasPermissions: hasEffectivePermissions,
        reauthorizeUrl: hasEffectivePermissions
          ? null
          : integration.platform_installation_id
            ? getReauthorizeUrl(
                integration.platform_installation_id,
                integration.github_app_type || 'standard'
              )
            : null,
        authInvalidAt: integration.auth_invalid_at,
        authInvalidReason: integration.auth_invalid_reason,
      };
    },

    getConfig: async ({ ctx, input }: { ctx: TRPCContext; input: unknown }) => {
      const extra = toExtra(input);
      const owner = deps.resolveOwner(ctx, extra);
      const result = await getSecurityAgentConfigWithStatus(owner);
      const config = result
        ? parseSecurityAgentConfig(result.config)
        : DEFAULT_SECURITY_AGENT_CONFIG;
      const resolvedModels = resolveSecurityAgentModels(result?.storedConfig ?? {});
      const triageModelSlug = resolvedModels.triageModel;
      const analysisModelSlug = resolvedModels.analysisModel;
      const remediationModelSlug = resolvedModels.remediationModel;

      const base = {
        isEnabled: result?.isEnabled ?? false,
        slaCriticalDays: config.sla_critical_days,
        slaHighDays: config.sla_high_days,
        slaMediumDays: config.sla_medium_days,
        slaLowDays: config.sla_low_days,
        slaEnabled: config.sla_enabled,
        autoSyncEnabled: config.auto_sync_enabled,
        repositorySelectionMode: config.repository_selection_mode,
        selectedRepositoryIds: config.selected_repository_ids ?? [],
        modelSlug: config.model_slug || analysisModelSlug,
        triageModelSlug,
        analysisModelSlug,
        analysisMode: config.analysis_mode,
        autoDismissEnabled: config.auto_dismiss_enabled,
        autoDismissConfidenceThreshold: config.auto_dismiss_confidence_threshold,
        autoAnalysisEnabled: config.auto_analysis_enabled,
        autoAnalysisMinSeverity: config.auto_analysis_min_severity,
        autoAnalysisIncludeExisting: config.auto_analysis_include_existing,
        autoRemediationEnabled: config.auto_remediation_enabled,
        autoRemediationMinSeverity: config.auto_remediation_min_severity,
        autoRemediationIncludeExisting: config.auto_remediation_include_existing,
        autoRemediationRequireApproval: config.auto_remediation_require_approval,
        autoRemediationEnabledAt: config.auto_remediation_enabled_at,
        remediationModelSlug,
        slaNotificationsEnabled: config.sla_notifications_enabled,
        slaNotificationMinSeverity: config.sla_notification_min_severity,
        slaNotificationWarningDays: config.sla_notification_warning_days,
        newFindingNotificationsEnabled: config.new_finding_notifications_enabled,
        newFindingNotificationMinSeverity: config.new_finding_notification_min_severity,
      };

      return result
        ? { hasConfig: true, configRevision: result.configRevision, ...base }
        : { hasConfig: false, configRevision: null, ...base };
    },

    saveConfig: {
      inputSchema: SaveSecurityConfigInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: SaveSecurityConfigInput & TExtra;
      }) => {
        const input = rawInput;
        const owner = deps.resolveOwner(ctx, input);
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        const resourceId = deps.resolveResourceId(ctx, input);

        const existingConfig = await getSecurityAgentConfigWithStatus(owner);
        const existingModels = existingConfig
          ? resolveSecurityAgentModels(existingConfig.storedConfig)
          : undefined;
        const existingTriageModelSlug =
          existingModels?.triageModel ?? DEFAULT_SECURITY_AGENT_TRIAGE_MODEL;
        const existingAnalysisModelSlug =
          existingModels?.analysisModel ?? DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL;
        const beforeState = existingConfig
          ? {
              autoSyncEnabled: existingConfig.config.auto_sync_enabled,
              analysisMode: existingConfig.config.analysis_mode,
              autoDismissEnabled: existingConfig.config.auto_dismiss_enabled,
              autoDismissConfidenceThreshold:
                existingConfig.config.auto_dismiss_confidence_threshold,
              autoAnalysisEnabled: existingConfig.config.auto_analysis_enabled,
              autoAnalysisMinSeverity: existingConfig.config.auto_analysis_min_severity,
              autoAnalysisIncludeExisting: existingConfig.config.auto_analysis_include_existing,
              autoRemediationEnabled: existingConfig.config.auto_remediation_enabled,
              autoRemediationMinSeverity: existingConfig.config.auto_remediation_min_severity,
              autoRemediationIncludeExisting:
                existingConfig.config.auto_remediation_include_existing,
              autoRemediationEnabledAt: existingConfig.config.auto_remediation_enabled_at,
              remediationModelSlug:
                existingConfig.config.remediation_model_slug ??
                DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
              modelSlug: existingConfig.config.model_slug,
              triageModelSlug: existingTriageModelSlug,
              analysisModelSlug: existingAnalysisModelSlug,
              repositorySelectionMode: existingConfig.config.repository_selection_mode,
              selectedRepositoryIds: existingConfig.config.selected_repository_ids,
              slaCriticalDays: existingConfig.config.sla_critical_days,
              slaHighDays: existingConfig.config.sla_high_days,
              slaMediumDays: existingConfig.config.sla_medium_days,
              slaLowDays: existingConfig.config.sla_low_days,
              slaEnabled: existingConfig.config.sla_enabled,
              slaNotificationsEnabled: existingConfig.config.sla_notifications_enabled,
              slaNotificationMinSeverity: existingConfig.config.sla_notification_min_severity,
              slaNotificationWarningDays: existingConfig.config.sla_notification_warning_days,
              newFindingNotificationsEnabled:
                existingConfig.config.new_finding_notifications_enabled,
              newFindingNotificationMinSeverity:
                existingConfig.config.new_finding_notification_min_severity,
            }
          : undefined;

        const triageModelSlug =
          input.triageModelSlug ??
          (input.modelSlug ? input.modelSlug : undefined) ??
          existingTriageModelSlug;
        const analysisModelSlug =
          input.analysisModelSlug ??
          (input.modelSlug ? input.modelSlug : undefined) ??
          existingAnalysisModelSlug;
        const modelSlug =
          input.modelSlug ??
          existingConfig?.storedConfig.model_slug ??
          analysisModelSlug ??
          triageModelSlug;
        const remediationModelSlug =
          input.remediationModelSlug ??
          existingConfig?.storedConfig.remediation_model_slug ??
          DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL;

        const wasAutoAnalysisOn = existingConfig?.config.auto_analysis_enabled ?? false;
        const isAutoAnalysisOn =
          input.autoAnalysisEnabled ?? existingConfig?.config.auto_analysis_enabled ?? false;
        const wasIncludeExisting = existingConfig?.config.auto_analysis_include_existing ?? false;
        const isNowIncludeExisting = input.autoAnalysisIncludeExisting ?? wasIncludeExisting;

        const includeExistingJustTurnedOn = isNowIncludeExisting && !wasIncludeExisting;
        const autoAnalysisReEnabled =
          isAutoAnalysisOn && !wasAutoAnalysisOn && isNowIncludeExisting;

        const shouldEnqueueAnalysis =
          isAutoAnalysisOn && (includeExistingJustTurnedOn || autoAnalysisReEnabled);

        const wasAutoRemediationOn = existingConfig?.config.auto_remediation_enabled ?? false;
        const isAutoRemediationOn =
          input.autoRemediationEnabled ?? existingConfig?.config.auto_remediation_enabled ?? false;
        const wasRemediationIncludeExisting =
          existingConfig?.config.auto_remediation_include_existing ?? false;
        const isNowRemediationIncludeExisting =
          input.autoRemediationIncludeExisting ?? wasRemediationIncludeExisting;
        const remediationIncludeExistingJustTurnedOn =
          isNowRemediationIncludeExisting && !wasRemediationIncludeExisting;
        const autoRemediationReEnabled =
          isAutoRemediationOn && !wasAutoRemediationOn && isNowRemediationIncludeExisting;
        const remediationThresholdChanged =
          isAutoRemediationOn &&
          isNowRemediationIncludeExisting &&
          !!input.autoRemediationMinSeverity &&
          input.autoRemediationMinSeverity !== existingConfig?.config.auto_remediation_min_severity;
        const wasApprovalRequired =
          existingConfig?.config.auto_remediation_require_approval ??
          DEFAULT_SECURITY_AGENT_CONFIG.auto_remediation_require_approval;
        const isNowApprovalRequired = input.autoRemediationRequireApproval ?? wasApprovalRequired;
        const approvalJustTurnedOff = !isNowApprovalRequired && wasApprovalRequired;

        const shouldEnqueueRemediation =
          isAutoRemediationOn &&
          (remediationIncludeExistingJustTurnedOn ||
            autoRemediationReEnabled ||
            remediationThresholdChanged ||
            approvalJustTurnedOff);

        // Compare-and-set save: the config write, the include-existing analysis
        // enqueue, and the include-existing remediation command all commit in one
        // transaction. A stale revision or an enqueue failure rolls back. The
        // save carries no enable flag, so a settings save leaves the stored
        // enabled state exactly as it is.
        const saveOutcome = await saveSecurityAgentConfigWithRevision({
          owner,
          config: {
            sla_critical_days: input.slaCriticalDays,
            sla_high_days: input.slaHighDays,
            sla_medium_days: input.slaMediumDays,
            sla_low_days: input.slaLowDays,
            sla_enabled: input.slaEnabled,
            auto_sync_enabled: input.autoSyncEnabled,
            repository_selection_mode: input.repositorySelectionMode,
            selected_repository_ids: input.selectedRepositoryIds,
            model_slug: modelSlug,
            triage_model_slug: triageModelSlug,
            analysis_model_slug: analysisModelSlug,
            analysis_mode: input.analysisMode,
            auto_dismiss_enabled: input.autoDismissEnabled,
            auto_dismiss_confidence_threshold: input.autoDismissConfidenceThreshold,
            auto_analysis_enabled: input.autoAnalysisEnabled,
            auto_analysis_min_severity: input.autoAnalysisMinSeverity,
            auto_analysis_include_existing: input.autoAnalysisIncludeExisting,
            auto_remediation_enabled: input.autoRemediationEnabled,
            auto_remediation_min_severity: input.autoRemediationMinSeverity,
            auto_remediation_include_existing: input.autoRemediationIncludeExisting,
            auto_remediation_require_approval: input.autoRemediationRequireApproval,
            remediation_model_slug: remediationModelSlug,
            sla_notifications_enabled: input.slaNotificationsEnabled,
            sla_notification_min_severity: input.slaNotificationMinSeverity,
            sla_notification_warning_days: input.slaNotificationWarningDays,
            new_finding_notifications_enabled: input.newFindingNotificationsEnabled,
            new_finding_notification_min_severity: input.newFindingNotificationMinSeverity,
          },
          createdBy: ctx.user.id,
          expectedRevision: input.expectedRevision,
          workGrant: securityWorkGrant(ctx, owner),
          enqueueAnalysis: shouldEnqueueAnalysis
            ? {
                owner: securityOwner,
                minSeverity:
                  input.autoAnalysisMinSeverity ??
                  existingConfig?.config.auto_analysis_min_severity ??
                  DEFAULT_SECURITY_AGENT_CONFIG.auto_analysis_min_severity,
              }
            : undefined,
          enqueueRemediation: shouldEnqueueRemediation ? { owner: securityOwner } : undefined,
        });

        const existingFindingsQueuedCount = saveOutcome.existingFindingsQueuedCount;
        const existingRemediationCommandId = saveOutcome.existingRemediationCommandId;

        // The remediation command row is committed; submit it to the Worker. A
        // submission failure marks the command failed but does not roll back the
        // already-committed config.
        if (existingRemediationCommandId) {
          try {
            await submitApplyAutoRemediation({
              commandId: existingRemediationCommandId,
              owner: securityOwner,
              actorUserId: ctx.user.id,
            });
          } catch (error) {
            console.error('Failed to submit existing findings for remediation', error);
            // The marking write is best effort: the config and the command row
            // are already committed, so its failure must not replace the save's
            // success receipt.
            try {
              await markApplyAutoRemediationCommandAdmissionFailed(
                existingRemediationCommandId,
                'Settings saved, but existing exploitable findings could not be queued.'
              );
            } catch (markError) {
              console.error('Failed to mark the remediation command admission as failed', {
                command_id: existingRemediationCommandId,
                error: markError instanceof Error ? markError.message : String(markError),
              });
              captureException(markError, {
                tags: { operation: 'security_agent.mark_remediation_admission_failed' },
                extra: { command_id: existingRemediationCommandId },
              });
            }
          }
        }

        trackSecurityAgentConfigSaved({
          distinctId: ctx.user.id,
          userId: ctx.user.id,
          ...deps.trackingExtras(ctx, input),
          autoSyncEnabled: input.autoSyncEnabled,
          analysisMode: input.analysisMode,
          autoDismissEnabled: input.autoDismissEnabled,
          autoDismissConfidenceThreshold: input.autoDismissConfidenceThreshold,
          modelSlug,
          triageModelSlug,
          analysisModelSlug,
          remediationModelSlug,
          autoRemediationEnabled: input.autoRemediationEnabled,
          autoRemediationMinSeverity: input.autoRemediationMinSeverity,
          autoRemediationIncludeExisting: input.autoRemediationIncludeExisting,
          slaEnabled: input.slaEnabled,
          slaNotificationsEnabled: input.slaNotificationsEnabled,
          slaNotificationMinSeverity: input.slaNotificationMinSeverity,
          slaNotificationWarningDays: input.slaNotificationWarningDays,
          newFindingNotificationsEnabled: input.newFindingNotificationsEnabled,
          newFindingNotificationMinSeverity: input.newFindingNotificationMinSeverity,
          repositorySelectionMode: input.repositorySelectionMode,
          selectedRepoCount: input.selectedRepositoryIds?.length,
        });

        logSecurityAudit({
          owner: securityOwner,
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          action: SecurityAuditLogAction.ConfigUpdated,
          resource_type: 'agent_config',
          resource_id: resourceId,
          before_state: beforeState,
          after_state: {
            autoSyncEnabled: input.autoSyncEnabled,
            analysisMode: input.analysisMode,
            autoDismissEnabled: input.autoDismissEnabled,
            autoDismissConfidenceThreshold: input.autoDismissConfidenceThreshold,
            autoAnalysisEnabled: input.autoAnalysisEnabled,
            autoAnalysisMinSeverity: input.autoAnalysisMinSeverity,
            autoAnalysisIncludeExisting: input.autoAnalysisIncludeExisting,
            autoRemediationEnabled: input.autoRemediationEnabled,
            autoRemediationMinSeverity: input.autoRemediationMinSeverity,
            autoRemediationIncludeExisting: input.autoRemediationIncludeExisting,
            modelSlug,
            triageModelSlug,
            analysisModelSlug,
            remediationModelSlug,
            repositorySelectionMode: input.repositorySelectionMode,
            selectedRepositoryIds: input.selectedRepositoryIds,
            slaCriticalDays: input.slaCriticalDays,
            slaHighDays: input.slaHighDays,
            slaMediumDays: input.slaMediumDays,
            slaLowDays: input.slaLowDays,
            slaEnabled: input.slaEnabled,
            slaNotificationsEnabled: input.slaNotificationsEnabled,
            slaNotificationMinSeverity: input.slaNotificationMinSeverity,
            slaNotificationWarningDays: input.slaNotificationWarningDays,
            newFindingNotificationsEnabled: input.newFindingNotificationsEnabled,
            newFindingNotificationMinSeverity: input.newFindingNotificationMinSeverity,
          },
        });

        return {
          success: true,
          existingFindingsQueuedCount,
          existingRemediationCommandId,
        };
      },
    },

    setEnabled: {
      inputSchema: SetEnabledInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: SetEnabledInput & TExtra;
      }) => {
        const input = rawInput;
        const owner = deps.resolveOwner(ctx, input);
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        const resourceId = deps.resolveResourceId(ctx, input);

        const integration = await deps.getIntegration(ctx, input);

        if (input.isEnabled) {
          if (!integration || !hasSecurityReviewPermissions(integration)) {
            // Same stable code as the manual-sync refusal below, so a device maps
            // it onto catalog copy instead of showing this English sentence.
            throw securityAgentPreconditionError(
              SECURITY_SYNC_PRECONDITION_CODES.missingPermission,
              'GitHub App does not have vulnerability_alerts permission'
            );
          }
        }

        const existingConfig = await getSecurityAgentConfigWithStatus(owner);
        const selectionMode =
          input.repositorySelectionMode ??
          existingConfig?.config.repository_selection_mode ??
          DEFAULT_SECURITY_AGENT_CONFIG.repository_selection_mode;
        const selectedIds =
          input.selectedRepositoryIds ?? existingConfig?.config.selected_repository_ids ?? [];

        // Canonical selection and effective-repository keys, so ordering and
        // duplicate ids never look like a scope change.
        const requestedSelectionKey = `${selectionMode}:${[...new Set(selectedIds)]
          .sort((a, b) => a - b)
          .join(',')}`;
        const storedSelectionKey = existingConfig
          ? `${existingConfig.config.repository_selection_mode}:${[
              ...new Set(existingConfig.config.selected_repository_ids),
            ]
              .sort((a, b) => a - b)
              .join(',')}`
          : null;

        const repositoriesToSync = getRepoFullNamesInScope(owner, integration, {
          repository_selection_mode: selectionMode,
          selected_repository_ids: selectedIds,
        });
        const storedRepositories = existingConfig
          ? getRepoFullNamesInScope(owner, integration, existingConfig.config)
          : null;
        const repositoriesToSyncChanged =
          storedRepositories === null ||
          [...new Set(storedRepositories)].sort().join('\n') !==
            [...new Set(repositoriesToSync)].sort().join('\n');

        // Refuse enabling with an empty effective repo set: no repository would
        // be synced or analyzed, so an enabled state would be misleading. The
        // sync path's no-repositories code marks it, so a device tells the user
        // to pick repositories instead of showing this English sentence.
        if (input.isEnabled) {
          if (repositoriesToSync.length === 0) {
            throw securityAgentPreconditionError(
              SECURITY_SYNC_PRECONDITION_CODES.noRepositories,
              'Select at least one repository before enabling Security Agent.'
            );
          }
        }

        const enableTransition = input.isEnabled && !existingConfig?.isEnabled;
        const scopeConfigChanged = storedSelectionKey !== requestedSelectionKey;
        const workGrant = existingConfig?.config.auto_analysis_enabled
          ? securityWorkGrant(ctx, owner)
          : undefined;

        if (input.isEnabled && !enableTransition && !scopeConfigChanged && !workGrant) {
          return { success: true };
        }

        let initialSync:
          | { accepted: true; commandId: string; runId?: string; messageId?: string }
          | undefined;
        let initialSyncAdmissionFailed = false;

        if (input.isEnabled) {
          // The enable flag is written in the same CAS transaction as the
          // selection above it: enabling is this guarded transition, never a
          // settings save.
          const { newRevision } = await saveSecurityAgentConfigWithRevision({
            owner,
            config: {
              repository_selection_mode: selectionMode,
              selected_repository_ids: selectedIds,
            },
            isEnabled: true,
            createdBy: ctx.user.id,
            expectedRevision: existingConfig?.configRevision ?? null,
            workGrant,
          });

          if (
            (enableTransition || repositoriesToSyncChanged) &&
            integration?.platform_installation_id &&
            repositoriesToSync.length > 0
          ) {
            const operationKey = enableSyncOperationKey(securityOwner, newRevision);
            try {
              const result = await runSecurityLedgerSubmit({
                ctx,
                owner: securityOwner,
                intent: 'manual_sync',
                operationKey,
                resourceKey: securitySyncLedgerResourceKey(securityOwner),
                submit: () =>
                  submitManualSecuritySync({
                    owner: securityOwner,
                    actor: {
                      id: ctx.user.id,
                      email: ctx.user.google_user_email,
                      name: ctx.user.google_user_name,
                    },
                    origin: 'enable_initial_sync',
                    operationKey,
                  }),
              });
              initialSync = result.kind === 'accepted' ? result.accepted : undefined;
            } catch (error) {
              initialSyncAdmissionFailed = true;
              console.error('Security Agent enabled but initial sync admission failed', error);
            }
          }
        } else {
          await setSecurityAgentEnabled(owner, false);
        }

        trackSecurityAgentEnabled({
          distinctId: ctx.user.id,
          userId: ctx.user.id,
          ...deps.trackingExtras(ctx, input),
          isEnabled: input.isEnabled,
          repositorySelectionMode: selectionMode,
          selectedRepoCount: integration ? repositoriesToSync.length : selectedIds.length,
        });

        logSecurityAudit({
          owner: securityOwner,
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          action: input.isEnabled
            ? SecurityAuditLogAction.ConfigEnabled
            : SecurityAuditLogAction.ConfigDisabled,
          resource_type: 'agent_config',
          resource_id: resourceId,
          after_state: { isEnabled: input.isEnabled, repositorySelectionMode: selectionMode },
        });

        return input.isEnabled
          ? { success: true, initialSync, initialSyncAdmissionFailed }
          : { success: true };
      },
    },

    getRepositories: {
      inputSchema: GetRepositoriesInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input?: GetRepositoriesInput & TExtra;
      }) => {
        const input = rawInput ?? ({} as GetRepositoriesInput & TExtra);
        const owner = deps.resolveOwner(ctx, input);
        const integration = await deps.getIntegration(ctx, input);

        if (!integration || integration.integration_status !== 'active') {
          return [];
        }

        const repos = await loadRepositoriesForIntegration(owner, integration);

        const repositoryDetails = repos.map(repo => ({
          id: repo.id,
          fullName: repo.full_name,
          name: repo.name,
          private: repo.private,
        }));
        const installationId = integration.platform_installation_id;
        if (
          input.includeDependabotAlerts === false ||
          !installationId ||
          !hasSecurityReviewPermissions(integration)
        ) {
          return repositoryDetails.map(repository => ({
            ...repository,
            dependabotAlerts: 'unknown' as const,
          }));
        }

        const appType = integration.github_app_type || 'standard';
        let availability: Awaited<ReturnType<typeof checkDependabotAlertsAvailability>>;
        try {
          availability = await checkDependabotAlertsAvailability(
            installationId,
            appType,
            repositoryDetails,
            integration.id
          );
        } catch (error) {
          console.error('Failed to check Dependabot alerts availability', {
            error: error instanceof Error ? error.message : String(error),
          });
          return repositoryDetails.map(repository => ({
            ...repository,
            dependabotAlerts: 'unknown' as const,
          }));
        }
        const availabilityById = new Map(availability.map(result => [result.id, result.status]));

        return repositoryDetails.map(repository => ({
          ...repository,
          dependabotAlerts: availabilityById.get(repository.id) ?? ('unknown' as const),
        }));
      },
    },

    getRepositoryCount: async ({ ctx, input }: { ctx: TRPCContext; input: unknown }) => {
      const extra = toExtra(input);
      const owner = deps.resolveOwner(ctx, extra);
      const integration = await deps.getIntegration(ctx, extra);

      if (!integration || integration.integration_status !== 'active') {
        return { count: 0, hasRepositories: false };
      }

      const repositories = await loadRepositoriesForIntegration(owner, integration);
      return { count: repositories.length, hasRepositories: repositories.length > 0 };
    },

    listFindings: {
      inputSchema: ListFindingsInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: ListFindingsInput & TExtra;
      }) => {
        const input = rawInput;
        const owner = deps.resolveOwner(ctx, input);
        const securityOwner = deps.resolveSecurityOwner(ctx, input);

        const [findingsResult, concurrencyCheck, configWithStatus, integration] = await Promise.all(
          [
            listSecurityFindings({
              owner: securityOwner,
              repoFullName: input.repoFullName,
              status: input.status,
              severity: input.severity,
              outcomeFilter: input.outcomeFilter,
              overdue: input.overdue,
              sortBy: input.sortBy,
              limit: input.limit,
              offset: input.offset,
            }),
            canStartAnalysis(securityOwner),
            getSecurityAgentConfigWithStatus(owner),
            deps.getIntegration(ctx, input),
          ]
        );

        const { findings, totalCount } = findingsResult;

        const foreignFindingIds = findings
          .filter(finding => !deps.verifyFindingOwnership(finding, ctx, input))
          .map(finding => finding.id);
        if (foreignFindingIds.length > 0) {
          console.error('Security finding list returned rows outside the requested owner scope', {
            ownerType: owner.type,
            ownerId: owner.id,
            foreignFindingIds,
          });
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Unable to list security findings',
          });
        }

        const config = configWithStatus?.config ?? DEFAULT_SECURITY_AGENT_CONFIG;
        const decoratedFindings = await decorateFindingsWithRemediation({
          findings,
          config,
          isAgentEnabled: configWithStatus?.isEnabled ?? false,
          repoFullNamesInScope: getRepoFullNamesInScope(owner, integration, config),
        });

        return {
          findings: decoratedFindings.map(toFindingListItem),
          totalCount,
          runningCount: concurrencyCheck.currentCount,
          concurrencyLimit: concurrencyCheck.limit,
          canStartAnalysis: concurrencyCheck.allowed,
          activeAnalysisFindingIds: concurrencyCheck.activeAnalysisFindingIds ?? [],
        };
      },
    },

    getAnalysisCapacity: async ({ ctx, input }: { ctx: TRPCContext; input: unknown }) => {
      const extra = toExtra(input);
      const securityOwner = deps.resolveSecurityOwner(ctx, extra);
      const concurrencyCheck = await canStartAnalysis(securityOwner);
      return {
        runningCount: concurrencyCheck.currentCount,
        concurrencyLimit: concurrencyCheck.limit,
        canStartAnalysis: concurrencyCheck.allowed,
        activeAnalysisFindingIds: concurrencyCheck.activeAnalysisFindingIds ?? [],
      };
    },

    getFinding: {
      inputSchema: GetFindingInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: GetFindingInput & TExtra;
      }) => {
        const input = rawInput;
        const owner = deps.resolveOwner(ctx, input);
        const finding = await getSecurityFindingById(input.id);

        if (!finding) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        if (!deps.verifyFindingOwnership(finding, ctx, input)) {
          throw new TRPCError({
            // The same answer as for an absent finding, so an id cannot be probed.
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        const [configWithStatus, integration] = await Promise.all([
          getSecurityAgentConfigWithStatus(owner),
          deps.getIntegration(ctx, input),
        ]);
        const config = configWithStatus?.config ?? DEFAULT_SECURITY_AGENT_CONFIG;
        return decorateFindingWithRemediation({
          finding,
          config,
          isAgentEnabled: configWithStatus?.isEnabled ?? false,
          repoFullNamesInScope: getRepoFullNamesInScope(owner, integration, config),
        });
      },
    },

    getFindingStatuses: {
      inputSchema: GetFindingStatusesInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: GetFindingStatusesInput & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        return getSecurityFindingStatuses({
          owner: securityOwner,
          findingIds: input.findingIds,
        });
      },
    },

    getStats: async ({ ctx, input }: { ctx: TRPCContext; input: unknown }) => {
      const extra = toExtra(input);
      const securityOwner = deps.resolveSecurityOwner(ctx, extra);
      return await getSecurityFindingsSummary({ owner: securityOwner });
    },

    getLastSyncTime: {
      inputSchema: ListFindingsInputSchema.pick({ repoFullName: true }),
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: Pick<ListFindingsInput, 'repoFullName'> & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        const lastSyncTime = await getLastSyncTimeDb({
          owner: securityOwner,
          repoFullName: input.repoFullName,
        });
        return { lastSyncTime };
      },
    },

    triggerSync: {
      inputSchema: TriggerSyncInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: TriggerSyncInput & TExtra;
      }) => {
        const input = rawInput;
        const owner = deps.resolveOwner(ctx, input);
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        const resourceId = deps.resolveResourceId(ctx, input);

        const integration = await deps.getIntegration(ctx, input);
        if (!integration || integration.integration_status !== 'active') {
          throw securityAgentPreconditionError(
            SECURITY_SYNC_PRECONDITION_CODES.integrationInactive,
            'GitHub integration not found or inactive'
          );
        }

        if (!hasSecurityReviewPermissions(integration)) {
          throw securityAgentPreconditionError(
            SECURITY_SYNC_PRECONDITION_CODES.missingPermission,
            'GitHub App does not have vulnerability_alerts permission'
          );
        }

        const installationId = integration.platform_installation_id;
        if (!installationId) {
          // Same reader-visible state as an inactive integration: the Kilo
          // GitHub App is not usable for this owner until it is reconnected.
          throw securityAgentPreconditionError(
            SECURITY_SYNC_PRECONDITION_CODES.integrationInactive,
            'GitHub installation ID not found'
          );
        }

        const allRepos = readRepositorySnapshot(owner, integration).repositories;

        let syncScope:
          | { syncType: 'single_repo'; repoCount: number; repoFullName: string }
          | { syncType: 'all_repos'; repoCount: number };
        if (input.repoFullName) {
          const hasRepo = allRepos.some(r => r.full_name === input.repoFullName);
          if (!hasRepo) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Repository not found in your GitHub integration',
              cause: new UpstreamApiError(SECURITY_GITHUB_REPOSITORY_NOT_FOUND_CODE),
            });
          }
          syncScope = {
            syncType: 'single_repo',
            repoCount: 1,
            repoFullName: input.repoFullName,
          };
        } else {
          const config = await getSecurityAgentConfigWithStatus(owner);
          const selectionMode =
            config?.config.repository_selection_mode ??
            DEFAULT_SECURITY_AGENT_CONFIG.repository_selection_mode;
          const selectedIds = config?.config.selected_repository_ids ?? [];

          const repositoriesToSync: string[] =
            selectionMode === 'all'
              ? allRepos.map(r => r.full_name).filter((name): name is string => !!name)
              : allRepos
                  .filter(r => selectedIds.includes(r.id))
                  .map(r => r.full_name)
                  .filter((name): name is string => !!name);

          if (repositoriesToSync.length === 0) {
            throw securityAgentPreconditionError(
              SECURITY_SYNC_PRECONDITION_CODES.noRepositories,
              'No repositories configured for security reviews'
            );
          }
          syncScope = { syncType: 'all_repos', repoCount: repositoriesToSync.length };
        }

        const resourceKey = securitySyncLedgerResourceKey(securityOwner, input.repoFullName);
        const operationKey =
          input.operationKey ??
          (await resolveSubmissionKey({
            ctx,
            owner: securityOwner,
            intent: 'manual_sync',
            resourceKey,
          }));

        const submitParams = {
          owner: securityOwner,
          actor: {
            id: ctx.user.id,
            email: ctx.user.google_user_email,
            name: ctx.user.google_user_name,
          },
          origin: 'dashboard_refresh' as const,
          repoFullName: input.repoFullName,
          operationKey,
        };

        // Every submission is admitted (P1-A-08e): a client key is used as
        // sent, and a keyless client gets a server-minted key, so a repeated
        // intent replays or conflicts instead of queueing another command.
        const result: SecurityCommandResult = await runSecurityLedgerSubmit({
          ctx,
          owner: securityOwner,
          intent: 'manual_sync',
          operationKey,
          resourceKey,
          submit: () => submitManualSecuritySync(submitParams),
        });
        if (result.kind === 'replayed') {
          return replayedSecurityResponse(result.canonical);
        }

        trackSecurityAgentSync({
          distinctId: ctx.user.id,
          userId: ctx.user.id,
          ...deps.trackingExtras(ctx, input),
          syncType: syncScope.syncType,
          repoCount: syncScope.repoCount,
          synced: 0,
          errors: 0,
        });

        logSecurityAudit({
          owner: securityOwner,
          actor_id: ctx.user.id,
          actor_email: ctx.user.google_user_email,
          actor_name: ctx.user.google_user_name,
          action: SecurityAuditLogAction.SyncTriggered,
          resource_type: 'agent_config',
          resource_id: resourceId,
          metadata: {
            syncType: syncScope.syncType,
            ...(input.repoFullName ? { repoFullName: input.repoFullName } : {}),
            repoCount: syncScope.repoCount,
            runId: result.accepted.runId,
            messageId: result.accepted.messageId,
            status: 'accepted',
          },
        });

        return {
          success: true,
          ...result.accepted,
        };
      },
    },

    dismissFinding: {
      inputSchema: DismissFindingInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: DismissFindingInput & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);

        const finding = await getSecurityFindingById(input.findingId);
        if (!finding) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        if (!deps.verifyFindingOwnership(finding, ctx, input)) {
          throw new TRPCError({
            // The same answer as for an absent finding, so an id cannot be probed.
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        const integration = await deps.getIntegration(ctx, input);
        if (!integration || integration.integration_status !== 'active') {
          throw securityAgentPreconditionError(
            SECURITY_SYNC_PRECONDITION_CODES.integrationInactive,
            'GitHub integration not found or inactive'
          );
        }

        const installationId = integration.platform_installation_id;
        if (!installationId) {
          throw securityAgentPreconditionError(
            SECURITY_SYNC_PRECONDITION_CODES.integrationInactive,
            'GitHub installation ID not found'
          );
        }

        const resourceKey = securityDismissLedgerResourceKey(
          securityOwner,
          input.findingId,
          input.reason,
          input.comment
        );
        const operationKey =
          input.operationKey ??
          (await resolveSubmissionKey({
            ctx,
            owner: securityOwner,
            intent: 'dismiss_finding',
            resourceKey,
          }));

        const submitParams = {
          owner: securityOwner,
          actor: { id: ctx.user.id, email: ctx.user.google_user_email },
          findingId: input.findingId,
          installationId,
          reason: input.reason,
          comment: input.comment,
          operationKey,
        };

        // Every submission is admitted (P1-A-08e): a client key is used as
        // sent, and a keyless client gets a server-minted key, so a repeated
        // intent replays or conflicts instead of queueing another command.
        const result: SecurityCommandResult = await runSecurityLedgerSubmit({
          ctx,
          owner: securityOwner,
          intent: 'dismiss_finding',
          operationKey,
          resourceKey,
          submit: () => submitManualFindingDismissal(submitParams),
        });
        if (result.kind === 'replayed') {
          return replayedSecurityResponse(result.canonical);
        }

        trackSecurityAgentFindingDismissed({
          distinctId: ctx.user.id,
          userId: ctx.user.id,
          ...deps.trackingExtras(ctx, input),
          findingId: input.findingId,
          reason: input.reason,
          source: finding.source,
          severity: finding.severity,
        });

        return { success: true, ...result.accepted };
      },
    },

    startAnalysis: {
      inputSchema: StartAnalysisInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: StartAnalysisInput & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);

        const finding = await getSecurityFindingById(input.findingId);

        if (!finding) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        if (!deps.verifyFindingOwnership(finding, ctx, input)) {
          throw new TRPCError({
            // The same answer as for an absent finding, so an id cannot be probed.
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        if (input.restartActive && finding.analysis_status !== 'running') {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Only a running Sandbox Analysis can be restarted',
          });
        }

        // Admission reserves the owner slot and the per-finding lease in one
        // transaction, so concurrent starts cannot all pass a stale count. A
        // restart keeps the finding's own running slot and only validates the
        // owner cap under the same lock.
        const reservation = input.restartActive
          ? await tryReserveAnalysisRestartSlot(securityOwner, input.findingId)
          : await tryReserveAnalysisStartSlot(securityOwner, input.findingId);

        if (!reservation.reserved) {
          if (reservation.reason === 'cap') {
            throw new TRPCError({
              code: 'TOO_MANY_REQUESTS',
              message: `Maximum concurrent analyses reached (${reservation.currentCount}/${reservation.limit}). Please wait for existing analyses to complete.`,
            });
          }
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Analysis already in progress',
          });
        }

        // Analysis has no client `operationKey`, so each start attempt gets a
        // fresh UUID key. The ledger row is admitted before submission and the
        // Worker `commandId` is recorded as the provider reference, which the
        // web observation settle later joins on to emit
        // `security_command_settled` with the `start_analysis` intent.
        let result: SecurityCommandResult;
        try {
          result = await runSecurityLedgerSubmit({
            ctx,
            owner: securityOwner,
            intent: 'start_analysis',
            operationKey: crypto.randomUUID(),
            resourceKey: securityAnalysisLedgerResourceKey(securityOwner, input.findingId),
            submit: async () => {
              const { commandId } = await submitManualAnalysisStart({
                findingId: input.findingId,
                owner: securityOwner,
                actorUserId: ctx.user.id,
                requestedModels: {
                  model: input.model,
                  triageModel: input.triageModel,
                  analysisModel: input.analysisModel,
                },
                forceSandbox: input.forceSandbox,
                retrySandboxOnly: input.retrySandboxOnly,
                restartActive: input.restartActive,
              });
              return { accepted: true, commandId };
            },
          });
        } catch (error) {
          // Release only for a definitive pre-acceptance rejection, tagged by
          // the ledger submit after settling the row. Ambiguous outcomes and
          // post-acceptance ledger-write failures keep the reservation while
          // the ledger reconciles or the Worker owns the lifecycle.
          const taggable = error as PreAcceptanceTaggableError;
          if (!input.restartActive && taggable[PRE_ACCEPTANCE_REJECTION] === true) {
            await releaseAnalysisStartReservation(input.findingId);
          }
          throw error;
        }

        if (result.kind === 'replayed') {
          const commandId =
            typeof result.canonical.commandId === 'string' ? result.canonical.commandId : undefined;
          return { success: true, queued: true, commandId };
        }
        return { success: true, queued: true, commandId: result.accepted.commandId };
      },
    },

    startRemediation: {
      inputSchema: StartRemediationInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: StartRemediationInput & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        const finding = await getSecurityFindingById(input.findingId);

        if (!finding) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        if (!deps.verifyFindingOwnership(finding, ctx, input)) {
          throw new TRPCError({
            // The same answer as for an absent finding, so an id cannot be probed.
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        const queued = await submitManualRemediationStart({
          findingId: input.findingId,
          owner: securityOwner,
          actorUserId: ctx.user.id,
        });
        if (!queued.queued) return { success: false, ...queued };

        // The Worker admits the remediation ledger row before the queue
        // hand-off, so the terminal settle can never precede the admit.

        trackSecurityAgentRemediationAction({
          distinctId: ctx.user.id,
          userId: ctx.user.id,
          organizationId: deps.trackingExtras(ctx, input).organizationId,
          action: 'start',
        });

        return { success: true, ...queued };
      },
    },

    retryRemediation: {
      inputSchema: RetryRemediationInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: RetryRemediationInput & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        const finding = await getSecurityFindingById(input.findingId);

        if (!finding) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        if (!deps.verifyFindingOwnership(finding, ctx, input)) {
          throw new TRPCError({
            // The same answer as for an absent finding, so an id cannot be probed.
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        const queued = await submitManualRemediationStart({
          findingId: input.findingId,
          owner: securityOwner,
          actorUserId: ctx.user.id,
          retry: true,
        });
        if (!queued.queued) return { success: false, ...queued };

        // The Worker admits the remediation ledger row before the queue
        // hand-off, so the terminal settle can never precede the admit.

        trackSecurityAgentRemediationAction({
          distinctId: ctx.user.id,
          userId: ctx.user.id,
          organizationId: deps.trackingExtras(ctx, input).organizationId,
          action: 'retry',
        });

        return { success: true, ...queued };
      },
    },

    cancelRemediation: {
      inputSchema: CancelRemediationInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: CancelRemediationInput & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        const result = await submitRemediationCancellation({
          attemptId: input.attemptId,
          owner: securityOwner,
          actorUserId: ctx.user.id,
        });

        trackSecurityAgentRemediationAction({
          distinctId: ctx.user.id,
          userId: ctx.user.id,
          organizationId: deps.trackingExtras(ctx, input).organizationId,
          action: 'cancel',
        });

        return result;
      },
    },

    getAnalysis: {
      inputSchema: GetAnalysisInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: GetAnalysisInput & TExtra;
      }) => {
        const input = rawInput;
        const finding = await getSecurityFindingById(input.findingId);

        if (!finding) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        if (!deps.verifyFindingOwnership(finding, ctx, input)) {
          throw new TRPCError({
            // The same answer as for an absent finding, so an id cannot be probed.
            code: 'NOT_FOUND',
            message: 'Security finding not found',
          });
        }

        const owner = deps.resolveOwner(ctx, input);
        const [configWithStatus, integration, remediationAttemptHistory, remediationTimeline] =
          await Promise.all([
            getSecurityAgentConfigWithStatus(owner),
            deps.getIntegration(ctx, input),
            getRemediationAttemptHistory(input.findingId),
            getRemediationTimeline(input.findingId),
          ]);
        const config = configWithStatus?.config ?? DEFAULT_SECURITY_AGENT_CONFIG;
        const decoratedFinding = await decorateFindingWithRemediation({
          finding,
          config,
          isAgentEnabled: configWithStatus?.isEnabled ?? false,
          repoFullNamesInScope: getRepoFullNamesInScope(owner, integration, config),
        });

        return {
          findingState: {
            status: finding.status,
            ignoredReason: finding.ignored_reason,
            ignoredBy: finding.ignored_by,
            fixedAt: finding.fixed_at,
            updatedAt: finding.updated_at,
          },
          status: finding.analysis_status,
          startedAt: finding.analysis_started_at,
          completedAt: finding.analysis_completed_at,
          error: finding.analysis_error,
          analysis: finding.analysis,
          sessionId: finding.session_id,
          cliSessionId: finding.cli_session_id,
          remediationSummary: decoratedFinding.remediationSummary ?? null,
          remediationCapability: decoratedFinding.remediationCapability,
          remediationAttempts: remediationAttemptHistory.attempts,
          remediationAttemptsHasMore: remediationAttemptHistory.hasMore,
          remediationTimeline,
        };
      },
    },

    getCommandStatus: {
      inputSchema: GetCommandStatusInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: GetCommandStatusInput & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        const command = await getSecurityAgentCommandStatus(securityOwner, input.commandId);
        if (!command) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Security Agent command not found' });
        }
        await settleSecurityLedgerForTerminalCommand({ ctx, command });
        return command;
      },
    },

    // Compatibility: getCommandStatus (single) kept for older mobile clients; remove when all shipped clients call getCommandStatuses.
    getCommandStatuses: {
      inputSchema: GetCommandStatusesInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: GetCommandStatusesInput & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        const commands = await getSecurityAgentCommandStatuses(securityOwner, input.commandIds);
        for (const command of commands) {
          await settleSecurityLedgerForTerminalCommand({ ctx, command });
        }
        return commands;
      },
    },

    listActiveCommands: async ({ ctx, input }: { ctx: TRPCContext; input: unknown }) => {
      const extra = toExtra(input);
      return listActiveSecurityAgentCommands(deps.resolveSecurityOwner(ctx, extra));
    },

    getOrphanedRepositories: async ({ ctx, input }: { ctx: TRPCContext; input: unknown }) => {
      const extra = toExtra(input);
      const securityOwner = deps.resolveSecurityOwner(ctx, extra);
      const owner = deps.resolveOwner(ctx, extra);

      const integration = await deps.getIntegration(ctx, extra);

      // Orphan detection compares names, never ids: a repository whose cached
      // id could not be matched is still connected, and calling its findings
      // orphaned would offer them for deletion.
      const accessibleRepoFullNames: string[] =
        integration && integration.integration_status === 'active'
          ? readRepositorySnapshot(owner, integration).fullNames
          : [];

      const orphanedRepos = await getOrphanedRepositoriesWithFindingCounts({
        owner: securityOwner,
        accessibleRepoFullNames,
      });

      return orphanedRepos;
    },

    deleteFindingsByRepository: {
      inputSchema: DeleteFindingsByRepoInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: DeleteFindingsByRepoInput & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);

        const result = await deleteFindingsByRepositoryDb({
          owner: securityOwner,
          repoFullName: input.repoFullName,
          actor: buildSecurityFindingAuditHumanActor({
            id: ctx.user.id,
            email: ctx.user.google_user_email,
            name: ctx.user.google_user_name,
            isAdmin: ctx.user.is_admin,
          }),
        });

        return {
          success: true,
          deletedCount: result.deletedCount,
        };
      },
    },

    getAutoDismissEligible: async ({ ctx, input }: { ctx: TRPCContext; input: unknown }) => {
      const extra = toExtra(input);
      const securityOwner = deps.resolveSecurityOwner(ctx, extra);
      const result = await countEligibleForAutoDismiss(securityOwner, ctx.user.id);

      return {
        eligible: result.eligible,
        byConfidence: result.byConfidence,
      };
    },

    autoDismissEligible: async ({ ctx, input }: { ctx: TRPCContext; input: unknown }) => {
      const extra = toExtra(input);
      const securityOwner = deps.resolveSecurityOwner(ctx, extra);
      const result = await autoDismissEligibleFindings(
        securityOwner,
        buildSecurityFindingAuditHumanActor({
          id: ctx.user.id,
          email: ctx.user.google_user_email,
          name: ctx.user.google_user_name,
          isAdmin: ctx.user.is_admin,
        })
      );

      return {
        dismissed: result.dismissed,
        skipped: result.skipped,
        errors: result.errors,
      };
    },

    getAuditReport: {
      inputSchema: SecurityAgentAuditReportInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: AuditReportContext;
        input: SecurityAgentAuditReportInput & TExtra;
      }) => {
        return assembleAuditReportResponse({
          ctx,
          input: rawInput,
          deps,
        });
      },
    },

    getAuditReportSummary: {
      inputSchema: SecurityAgentAuditReportInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: AuditReportContext;
        input: SecurityAgentAuditReportInput & TExtra;
      }) => {
        return assembleAuditReportSummaryResponse({
          ctx,
          input: rawInput,
          deps,
        });
      },
    },

    getAuditReportFindingEvents: {
      inputSchema: SecurityAgentAuditReportFindingEventsInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: AuditReportContext;
        input: SecurityAgentAuditReportFindingEventsInput & TExtra;
      }) => {
        return assembleAuditReportFindingEventsResponse({
          ctx,
          input: rawInput,
          deps,
        });
      },
    },

    getDashboardStats: {
      inputSchema: GetDashboardStatsInputSchema,
      handler: async ({
        ctx,
        input: rawInput,
      }: {
        ctx: TRPCContext;
        input: GetDashboardStatsInput & TExtra;
      }) => {
        const input = rawInput;
        const securityOwner = deps.resolveSecurityOwner(ctx, input);
        const owner = deps.resolveOwner(ctx, input);

        const config = await getSecurityAgentConfigWithStatus(owner);
        const slaConfig = {
          slaCriticalDays:
            config?.config.sla_critical_days ?? DEFAULT_SECURITY_AGENT_CONFIG.sla_critical_days,
          slaHighDays: config?.config.sla_high_days ?? DEFAULT_SECURITY_AGENT_CONFIG.sla_high_days,
          slaMediumDays:
            config?.config.sla_medium_days ?? DEFAULT_SECURITY_AGENT_CONFIG.sla_medium_days,
          slaLowDays: config?.config.sla_low_days ?? DEFAULT_SECURITY_AGENT_CONFIG.sla_low_days,
        };

        return getDashboardStats({
          owner: securityOwner,
          repoFullName: input.repoFullName,
          slaEnabled: config?.config.sla_enabled ?? DEFAULT_SECURITY_AGENT_CONFIG.sla_enabled,
          slaConfig,
        });
      },
    },
  };
}
