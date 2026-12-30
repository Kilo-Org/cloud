import {
  apiRequestLogExporterProcedure,
  sessionViewerProcedure,
  superadminProcedure,
} from '@/lib/trpc/admin-procedures';
import { after } from 'next/server';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { adminUtsAccountRouter } from './admin/uts-account-router';
import { adminUtsRecoveryRouter } from './admin/uts-recovery-router';
import { adminUtsSigningKeysRouter } from './admin/uts-signing-keys-router';
import {
  enqueueUserAuthority,
  primaryEmailAuthorityEvent,
  revokeInternalReadProxyForSubjects,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  userCanAccessKFactory,
  userCanExportApiRequestLogs,
  userCanUseInternalReadProxy,
  userCanViewSessions,
  userIsSuperadmin,
} from '@/lib/admin/admin-permissions';
import { revokeOpenSupportGrants } from '@/lib/admin/support-access-revocation';
import { userCanManageCredits } from '@/lib/admin/credit-management';
import { isEligibleForPlatformAdmin } from '@/lib/admin/platform-admin';
import { escapeLikePattern } from '@/lib/sql-like';
import { CORPORATE_EMAIL_DOMAINS } from '@kilocode/web-shared/lib/auth/constants';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { adminSessionViewAuditRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import {
  insertKiloClawSubscriptionChangeLog,
  unblockedAccountSql,
  type KiloClawSubscription,
} from '@kilocode/db';
import {
  user_admin_notes,
  kilocode_users,
  stytch_fingerprints,
  enrichment_data,
  user_auth_provider,
  modelStats,
  cliSessions,
  cli_sessions_v2,
  cloud_agent_worktrees,
  credit_transactions,
  kiloclaw_subscriptions,
  kiloclaw_subscription_change_log,
  kiloclaw_email_log,
  kiloclaw_instances,
  organizations,
  modelsByProvider,
  ai_gateway_sync_providers_state,
  ai_gateway_metadata_cache,
} from '@kilocode/db/schema';
import {
  isGoneOrDeletingBlockedReason,
  isRetiredInternalBotBlockedReason,
} from '@kilocode/db/user-soft-delete';
import { isNewSession } from '@/lib/cloud-agent/session-type';
import {
  manifestContainsSessionValue,
  readWorktreeSessionManifest,
} from '@/lib/cloud-agent/worktree-session-manifest';
import {
  CLI_SESSION_VERSION_BY_RUNTIME_HARNESS,
  KILO_SESSION_ID_PREFIX,
  LOWERCASE_UUID_PATTERN,
  RETIRED_CLOUD_AGENT_SESSION_PREFIXES,
  WORKSPACE_SESSION_ID_PREFIX,
} from '@kilocode/session-ingest-contracts';
import { readSessionTranscriptForDisplay } from '@/lib/session-transcript';
import { describeTranscriptFailure } from '@/lib/transcript-read-failure';
import { isSyncStale, parseIsoTimestamp } from '@/lib/providers/sync-state';
import { syncAndStoreProviders } from '@/lib/providers/openrouter/sync-providers';
import { syncAndStoreDirectByokProviders } from '@/lib/providers/direct-byok/sync-direct-byok';
import {
  findStaleMetadataCacheSources,
  refreshMetadataCache,
} from '@/lib/providers/metadata-cache/refresh-metadata-cache';
import { adminKiloclawInstancesRouter } from '@/routers/admin-kiloclaw-instances-router';
import { adminKiloclawVersionsRouter } from '@/routers/admin-kiloclaw-versions-router';
import { adminKiloclawRegionsRouter } from '@/routers/admin-kiloclaw-regions-router';
import { adminKiloclawProvidersRouter } from '@/routers/admin-kiloclaw-providers-router';
import { adminKiloclawStripeRenewalsRouter } from '@/routers/admin-kiloclaw-stripe-renewals-router';
import { adminKiloclawCreditRenewalsRouter } from '@/routers/admin-kiloclaw-credit-renewals-router';
import { adminFeatureInterestRouter } from '@/routers/admin-feature-interest-router';
import { adminCodeReviewsRouter } from '@/routers/admin-code-reviews-router';
import { adminCloudAgentNextRouter } from '@/routers/admin-cloud-agent-next-router';
import {
  getSessionContainerInfo,
  getSessionContainerMetricsForInfo,
} from '@/routers/admin/session-container-telemetry';
import { ContainerMetricsAnalyticsError } from '@/lib/cloudflare/container-metrics-analytics';
import { adminAIAttributionRouter } from '@/routers/admin-ai-attribution-router';
import { ossSponsorshipRouter } from '@/routers/admin/oss-sponsorship-router';
import { contributorChampionsRouter } from '@/routers/admin/contributor-champions-router';
import { salesDemoRouter } from '@/routers/admin/sales-demo-router';
import { bulkUserCreditsRouter } from '@/routers/admin/bulk-user-credits-router';
import { creditCampaignsRouter } from '@/routers/admin/credit-campaigns-router';
import { pullAnthropicUserProfileStatus } from '@/lib/admin/anthropic-user-profile-status';
import { adminInternalBotUsersRouter } from '@/routers/admin/internal-bot-users-router';
import { adminServiceAccountsRouter } from '@/routers/admin/service-accounts-router';
import { cloudBillingSkusRouter } from '@/routers/admin/cloud-billing-skus-router';
import { emailTestingRouter } from '@/routers/admin/email-testing-router';
import { extendClawTrialRouter } from '@/routers/admin/extend-claw-trial-router';
import { adminCustomLlmRouter } from '@/routers/admin/custom-llm-router';
import { adminGatewayConfigRouter } from '@/routers/admin/gateway-config-router';
import { adminUsageBackfillRouter } from '@/routers/admin/usage-backfill-router';
import { adminEnkryptCallsRouter } from '@/routers/admin/enkrypt-calls-router';
import { adminAutoFreeConfigRouter } from '@/routers/admin/auto-free-config-router';
import { adminGatewayModelListsRouter } from '@/routers/admin/gateway-model-lists-router';
import { adminVercelModelIdOverridesRouter } from '@/routers/admin/vercel-model-id-overrides-router';
import { adminPreferredProviderOrderRouter } from '@/routers/admin/preferred-provider-order-router';
import { adminByokOnlyProvidersRouter } from '@/routers/admin/byok-only-providers-router';
import { adminCustomPricingRouter } from '@/routers/admin/custom-pricing-router';
import { adminBlacklistDomainsRouter } from '@/routers/admin/blacklist-domains-router';
import { adminChatGptReservationsRouter } from '@/routers/admin/chatgpt-reservations-router';
import { adminClaudeBillingRouter } from '@/routers/admin/claude-billing-router';
import { adminRequestLoggingOptInsRouter } from '@/routers/admin/request-logging-opt-ins-router';
import { adminBulkBlockRouter } from '@/routers/admin/bulk-block-router';
import { adminKiloPassRouter } from '@/routers/admin/kilo-pass-router';
import { adminServiceFeeRollbackRouter } from '@/routers/admin/service-fee-rollback-router';
import { adminImpactReferralsRouter } from '@/routers/admin/impact-referrals-router';
import { adminStripeDisputesRouter } from '@/routers/admin/stripe-disputes-router';
import { adminStripeEarlyFraudWarningsRouter } from '@/routers/admin/stripe-early-fraud-warnings-router';
import { adminMaintenanceRouter } from '@/routers/admin/maintenance-router';
import { adminActionAuditLogsRouter } from '@/routers/admin/admin-action-audit-logs-router';
import { adminShellSecurityContentRouter } from '@/routers/admin/shell-security-content-router';
import { adminWebhookTriggersRouter } from '@/routers/admin-webhook-triggers-router';
import { adminSecretsRouter } from '@/routers/admin-secrets-router';
import { adminReadProxyRouter } from '@/routers/admin-read-proxy-router';
import {
  deliverReadProxyRevocationRow,
  type ReadProxyRevocationRow,
} from '@/lib/internal-read-proxy/revocation-outbox';
import { adminAlertingRouter } from '@/routers/admin-alerting-router';
import { adminBotRequestsRouter } from '@/routers/admin-bot-requests-router';
import { adminModelEvalIngestRouter } from '@/routers/admin-model-eval-ingest-router';
import { adminUserDataExportsRouter } from '@/routers/admin/user-data-exports-router';
import { adminSupportAccessRouter } from '@/routers/admin/admin-support-access-router';
import { adminUserDeletionQueueRouter } from '@/routers/admin/user-deletion-queue-router';
import { STYTCH_FINGERPRINT_TYPES } from '@/types/admin';
import { workerInstanceId } from '@/lib/kiloclaw/instance-registry';
import { clearTrialInactivityStopAfterStart } from '@/lib/kiloclaw/instance-lifecycle';
import * as z from 'zod';
import {
  eq,
  and,
  ne,
  or,
  ilike,
  like,
  desc,
  asc,
  sql,
  isNull,
  inArray,
  min,
  max,
  getTableColumns,
} from 'drizzle-orm';
import type { InferColumnsDataTypes } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  findUsersByIds,
  getCrossAccountEmailConflicts,
  inferRowlessAuthProviders,
} from '@/lib/user';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { invalidateAccountDeduplicationCache } from '@/lib/admin/account-deduplication';
import { revokeUserSessions } from '@/lib/user/session-revocation';
import { blockUser, isReservedDeletionBlockReason } from '@/lib/user/block';
import {
  isRetryableRecoveryError,
  RecoveryMailboxOwnedElsewhereError,
  resetAccountToMagicLink,
  SuperadminRecoveryForbiddenError,
  type MagicLinkRecoveryResult,
} from '@/lib/user/account-recovery';
import { scheduleSecurityNotice, supportSecurityNoticeRequest } from '@/lib/security-notices';
import { getBlobContent } from '@/lib/r2/cli-sessions';
import { getLowerDomainFromEmail, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { lockPrimaryMailbox, primaryMailboxMatch } from '@kilocode/web-shared/lib/mailbox-claim';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { toNonNullish } from '@/lib/utils';
import { TRPCError } from '@trpc/server';
import { assertNoError, successResult } from '@kilocode/web-shared/lib/maybe-result';
import { maybeIssueKiloPassBonusFromUsageThreshold } from '@kilocode/web-shared/lib/kilo-pass/usage-triggered-bonus';
import { getKiloPassStateForUser } from '@kilocode/web-shared/lib/kilo-pass/state';
import {
  hasWebSessionSignOutAttempt,
  readWebSessionPepper,
  revokeWebSessions,
} from '@kilocode/web-shared/lib/web-session-revocation';
import {
  endUtsBrowserSessionsOf,
  requiresUtsSignOutConfirmation,
} from '@/lib/auth/uts-sign-out-everywhere';
import { utsBrowserSessionServingEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { newPepperRotation } from '@kilocode/web-shared/lib/auth/pepper-rotation';
import {
  kilo_pass_audit_log,
  kilo_pass_issuances,
  kilo_pass_issuance_items,
  type User,
} from '@kilocode/db/schema';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassIssuanceItemKind,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { readAdminKiloPassUsageMicrodollars } from '@/lib/kilo-pass/admin-period-usage';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { invalidateAndRevalidateModelStats } from '@/lib/model-stats/invalidate-model-stats';
import { recomputeUserBalances } from '@/lib/user/recompute-balances';
import { getStripeInvoices } from '@/lib/stripe';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { cancelAndRefundKiloPassForUser } from '@/lib/kilo-pass/cancel-and-refund';
import { KILOCLAW_EARLYBIRD_EXPIRY_DATE } from '@/lib/kiloclaw/constants';
import {
  CurrentPersonalSubscriptionResolutionError,
  getCurrentPersonalKiloClawSubscriptionForUser,
  getEffectiveKiloClawSubscription,
  getKiloClawEarlybirdStateForUser,
  getKiloClawSubscriptionAccessReason,
} from '@/lib/kiloclaw/access-state';
import { createKiloClawAdminAuditLog } from '@/lib/kiloclaw/admin-audit-log';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
  recordAdminAction,
  recordCoalescedAdminAction,
  redactEmailAddressesInAuditText,
  setAdminAuditFailureAction,
  setAdminAuditTarget,
  userActionTarget,
  type AdminActionContext,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';
import {
  getKilocodeRepoOpenPullRequestCounts,
  getKilocodeRepoOpenPullRequestsSummary,
  getKilocodeRepoRecentlyClosedExternalPRs,
  getKilocodeRepoRecentlyMergedExternalPRs,
  ALL_REPO_IDS,
  type RepoId,
} from '@/lib/github/open-pull-request-counts';
import { GitHubOrganizationInstallationLookupInputSchema } from '@/lib/admin/github-installation-lookup-input';
import { safetyIdentifierInput } from '@/lib/admin/safety-identifier-input';
import { lookupSafetyIdentifier } from '@/lib/admin/safety-identifier-lookup';
import { sanitizedExceptionName } from '@kilocode/worker-utils/scheduled-job-observability';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { lookupGitHubOrganizationInstallation } from '@/lib/admin/github-installation-lookup';
import { GitHubInstallationUninstallInputSchema } from '@/lib/admin/github-installation-uninstall-input';
import { uninstallGitHubOrganizationInstallation } from '@/lib/admin/github-installation-uninstall';

const SyncResponseSchema = z.object({
  success: z.boolean(),
  message: z.string().optional(),
  duration: z.string().optional(),
  newModels: z.number().optional(),
  updatedModels: z.number().optional(),
  totalProcessed: z.number().optional(),
  newModelIds: z.array(z.string()).optional(),
  timestamp: z.string().optional(),
});

const AdminGitHubReposSchema = z.array(z.enum(ALL_REPO_IDS as [RepoId, ...RepoId[]]));

type SyncResponse = z.infer<typeof SyncResponseSchema>;

function adminSubscriptionActor(ctxUser: {
  id: string;
  google_user_email: string;
  google_user_name: string | null;
}) {
  return {
    actorType: 'user',
    actorId: ctxUser.id,
  } as const;
}

const MAX_LISTED_STALE_METADATA_SOURCES = 50;
const TRANSFERRED_KILOCLAW_SUBSCRIPTION_ERROR =
  'Transferred KiloClaw subscriptions are historical and cannot be modified. Edit the current subscription instead.';

function assertKiloClawSubscriptionIsMutable(
  subscription: Pick<KiloClawSubscription, 'transferred_to_subscription_id'>
) {
  if (subscription.transferred_to_subscription_id) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: TRANSFERRED_KILOCLAW_SUBSCRIPTION_ERROR,
    });
  }
}

type KiloClawCancelReconciliationStatus =
  | 'updated'
  | 'already_desired'
  | 'local_row_changed_after_stripe';

type KiloClawCancelAuditMetadata = {
  subscriptionId: string;
  mode: 'period_end' | 'immediate';
  previousStatus: string;
  stripeMutationAttempted: boolean;
  stripeSubscriptionId: string | null;
  scheduleReleased: boolean;
  scheduleIdToRelease: string | null;
  reconciliationStatus: KiloClawCancelReconciliationStatus;
  localStateAtReconcile?: Partial<KiloClawSubscription> | null;
};

async function findKiloClawSubscriptionForUpdate(params: {
  tx: DrizzleTransaction;
  userId: string;
  subscriptionId: string;
}) {
  const [subscription] = await params.tx
    .select()
    .from(kiloclaw_subscriptions)
    .where(
      and(
        eq(kiloclaw_subscriptions.id, params.subscriptionId),
        eq(kiloclaw_subscriptions.user_id, params.userId)
      )
    )
    .for('update')
    .limit(1);

  return subscription ?? null;
}

async function lockKiloClawSubscription(params: {
  tx: DrizzleTransaction;
  userId: string;
  subscriptionId: string;
  notFoundCode: 'BAD_REQUEST' | 'NOT_FOUND';
  notFoundMessage: string;
}) {
  const subscription = await findKiloClawSubscriptionForUpdate(params);

  if (!subscription) {
    throw new TRPCError({
      code: params.notFoundCode,
      message: params.notFoundMessage,
    });
  }

  return subscription;
}

async function lockMutableKiloClawSubscription(
  params: Parameters<typeof lockKiloClawSubscription>[0]
) {
  const subscription = await lockKiloClawSubscription(params);
  assertKiloClawSubscriptionIsMutable(subscription);
  return subscription;
}

function localKiloClawSubscriptionStateForAudit(subscription: KiloClawSubscription | null) {
  if (!subscription) return null;
  return {
    id: subscription.id,
    status: subscription.status,
    plan: subscription.plan,
    cancel_at_period_end: subscription.cancel_at_period_end,
    transferred_to_subscription_id: subscription.transferred_to_subscription_id,
    stripe_subscription_id: subscription.stripe_subscription_id,
    stripe_schedule_id: subscription.stripe_schedule_id,
    scheduled_plan: subscription.scheduled_plan,
    scheduled_by: subscription.scheduled_by,
    current_period_end: subscription.current_period_end,
    credit_renewal_at: subscription.credit_renewal_at,
    trial_ends_at: subscription.trial_ends_at,
  };
}

function isKiloClawCancelDesiredState(params: {
  subscription: KiloClawSubscription;
  mode: 'period_end' | 'immediate';
}) {
  if (params.mode === 'period_end') {
    return (
      params.subscription.cancel_at_period_end &&
      !params.subscription.stripe_schedule_id &&
      !params.subscription.scheduled_plan &&
      !params.subscription.scheduled_by
    );
  }

  return (
    params.subscription.status === 'canceled' &&
    !params.subscription.cancel_at_period_end &&
    !params.subscription.pending_conversion &&
    !params.subscription.stripe_schedule_id &&
    !params.subscription.scheduled_plan &&
    !params.subscription.scheduled_by
  );
}

function parseJsonSafe(text: string): unknown {
  return JSON.parse(text) as unknown;
}

function isManualProviderSyncEnabled(): boolean {
  return process.env.VERCEL_ENV !== 'production';
}

const AddNoteSchema = z.object({
  kilo_user_id: z.string(),
  noteContent: z.string().min(1, 'Note content cannot be empty').trim(),
});

const DeleteNoteSchema = z.object({
  note_id: z.string(),
});

const UUID_REGEX = new RegExp(`^${LOWERCASE_UUID_PATTERN}$`, 'i');
const CLOUD_AGENT_SESSION_PREFIXES = [
  WORKSPACE_SESSION_ID_PREFIX,
  ...RETIRED_CLOUD_AGENT_SESSION_PREFIXES,
] as const;
const sessionIdSchema = z
  .string()
  .min(1)
  .refine(s => UUID_REGEX.test(s) || s.startsWith(KILO_SESSION_ID_PREFIX), {
    message: `Must be a UUID or ${KILO_SESSION_ID_PREFIX}-prefixed session ID`,
  });

const ResetAPIKeySchema = z.object({
  userId: z.string(),
});

const SignOutBrowserSessionsSchema = z.object({
  userId: z.string(),
  attemptId: z.uuid().optional(),
});

const CheckKiloPassSchema = z.object({
  userId: z.string(),
});

const PullAnthropicUserProfileStatusSchema = z.object({
  userId: z.string(),
});

const ResetToMagicLinkLoginSchema = z.object({
  userId: z.string(),
});

const ReleaseEmailAddressSchema = z.object({
  userId: z.string().min(1),
  expectedEmail: z.string().min(1),
});

const RELEASED_EMAIL_DOMAIN = 'released.invalid';
const conflictingUser = alias(kilocode_users, 'conflicting_user');

const UpdateUserBlockStatusSchema = z.object({
  userId: z.string(),
  blocked_reason: z.string().trim().min(1).nullable(),
});

const SetPersonalAccountDisabledSchema = z.object({
  userId: z.string(),
  value: z.boolean(),
});

const SearchPlatformAdminCandidatesSchema = z.object({
  query: z.string().trim().min(1).max(200),
});

const SetPlatformAdminAccessSchema = z.object({
  userId: z.string().min(1),
  isAdmin: z.boolean(),
});

const SearchKFactoryCandidatesSchema = z.object({
  query: z.string().trim().min(1).max(200),
});

const SetKFactoryAccessSchema = z.object({
  userId: z.string().min(1),
  canAccessFactory: z.boolean(),
});

const SetAdminPermissionsSchema = z.object({
  userId: z.string().min(1),
  permissions: z
    .object({
      isSuperadmin: z.boolean().optional(),
      canViewSessions: z.boolean().optional(),
      canManageCredits: z.boolean().optional(),
      canExportApiRequestLogs: z.boolean().optional(),
      canUseInternalReadProxy: z.boolean().optional(),
      canAccessFactory: z.boolean().optional(),
    })
    .refine(
      permissions => Object.values(permissions).some(value => value !== undefined),
      'At least one permission must be provided'
    ),
});

// Narrow column projection shared by the platform-admin roster and
// candidate-search results. Both `.select(...)` call sites below reuse this
// same object (rather than repeating the column list) so their result shapes
// cannot drift from each other; `PlatformAdminUser` is derived from it so the
// type can't drift from either query either.
const platformAdminUserColumns = {
  id: kilocode_users.id,
  google_user_email: kilocode_users.google_user_email,
  google_user_name: kilocode_users.google_user_name,
  google_user_image_url: kilocode_users.google_user_image_url,
  hosted_domain: kilocode_users.hosted_domain,
  blocked_reason: kilocode_users.blocked_reason,
  blocked_at: kilocode_users.blocked_at,
  is_super_admin: kilocode_users.is_super_admin,
  can_view_sessions: kilocode_users.can_view_sessions,
  can_manage_credits: kilocode_users.can_manage_credits,
  can_export_api_request_logs: kilocode_users.can_export_api_request_logs,
  can_use_internal_read_proxy: kilocode_users.can_use_internal_read_proxy,
  can_access_factory: kilocode_users.can_access_factory,
  is_admin: kilocode_users.is_admin,
};

type PlatformAdminUser = InferColumnsDataTypes<typeof platformAdminUserColumns>;

const SUPERADMIN_MEMBERSHIP_LOCK_KEY = 'platform-superadmin-membership';

function toPlatformAdminUser(user: typeof kilocode_users.$inferSelect): PlatformAdminUser {
  return {
    id: user.id,
    google_user_email: user.google_user_email,
    google_user_name: user.google_user_name,
    google_user_image_url: user.google_user_image_url,
    hosted_domain: user.hosted_domain,
    blocked_reason: user.blocked_reason,
    blocked_at: user.blocked_at,
    is_super_admin: user.is_super_admin,
    can_view_sessions: user.can_view_sessions,
    can_manage_credits: user.can_manage_credits,
    can_export_api_request_logs: user.can_export_api_request_logs,
    can_use_internal_read_proxy: user.can_use_internal_read_proxy,
    can_access_factory: user.can_access_factory,
    is_admin: user.is_admin,
  };
}

async function lockSuperadminMembership(tx: DrizzleTransaction) {
  await tx.execute(
    sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${SUPERADMIN_MEMBERSHIP_LOCK_KEY}, 0))`
  );
}

async function assertNotLastUnblockedSuperadmin(
  tx: DrizzleTransaction,
  target: typeof kilocode_users.$inferSelect
) {
  if (!target.is_admin || !target.is_super_admin || isBlockedAccount(target)) return;

  const [result] = await tx
    .select({ value: sql<number>`count(*)::int` })
    .from(kilocode_users)
    .where(
      and(
        eq(kilocode_users.is_admin, true),
        eq(kilocode_users.is_super_admin, true),
        unblockedAccountSql()
      )
    );

  if (!result || result.value <= 1) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'The final unblocked superadmin cannot be revoked.',
    });
  }
}

const GetStytchFingerprintsSchema = z.object({
  kilo_user_id: z.string(),
  fingerprint_type: z.enum(STYTCH_FINGERPRINT_TYPES).default('visitor_fingerprint'),
});

const UpsertEnrichmentDataSchema = z.object({
  user_id: z.string(),
  github_enrichment_data: z.record(z.string(), z.unknown()).nullable().optional(),
  linkedin_enrichment_data: z.record(z.string(), z.unknown()).nullable().optional(),
  clay_enrichment_data: z.record(z.string(), z.unknown()).nullable().optional(),
});

const ModelStatsListSchema = z.object({
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(100).default(100),
  sortBy: z.enum(['name', 'openrouterId', 'createdAt', 'isActive']).default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
  search: z.string().optional(),
  isActive: z.enum(['true', 'false', '']).optional(),
});

const CreateModelSchema = z.object({
  openrouterId: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().optional(),
  aaSlug: z.string().optional(),
  isActive: z.boolean().default(true),
});

const UpdateModelSchema = z.object({
  id: z.string(),
  aaSlug: z.string().nullable().optional(),
  isActive: z.boolean().optional(),
  isFeatured: z.boolean().optional(),
  isStealth: z.boolean().optional(),
});

const GetUserInvoicesSchema = z.object({
  stripe_customer_id: z.string(),
});

const CancelAndRefundKiloPassSchema = z.object({
  userId: z.string(),
  reason: z.string().trim().min(1, 'Reason is required').max(500),
});

const GetKiloClawStateSchema = z.object({
  userId: z.string(),
});

const GetKiloClawSubscriptionChangeLogsSchema = z.object({
  userId: z.string(),
  subscriptionId: z.string(),
  limit: z.number().int().min(1).max(100).default(50),
});

const UpdateKiloClawTrialEndAtSchema = z.object({
  userId: z.string(),
  subscriptionId: z.string(),
  trial_ends_at: z.string().datetime(),
});

const CancelKiloClawSubscriptionSchema = z.object({
  userId: z.string(),
  subscriptionId: z.string(),
  mode: z.enum(['period_end', 'immediate']),
});

function adminRoleSnapshot(user: User) {
  return {
    isAdmin: user.is_admin,
    isSuperadmin: user.is_super_admin,
    canViewSessions: user.can_view_sessions,
    canManageCredits: user.can_manage_credits,
    canExportApiRequestLogs: user.can_export_api_request_logs,
    canUseInternalReadProxy: user.can_use_internal_read_proxy,
    canAccessFactory: user.can_access_factory,
  };
}

// A reason is operator-typed text that every platform admin can read in the
// audit table. NUL, C0 controls and lone surrogates break a text round trip and
// have no place in it; an email address is redacted before the value is stored.
const sessionViewReasonSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine(
    value =>
      value.isWellFormed() &&
      !Array.from(value).some(character => {
        const code = character.codePointAt(0) ?? 0;
        return code < 0x20 || code === 0x7f;
      }),
    'A reason must be well-formed text without control characters'
  )
  .optional();

// A session page refetches its content, so one admin reading one stored
// session can otherwise write hundreds of rows a minute. A reasonless view
// checks a short Redis window; a repeat inside it is the same access event and
// is not recorded again. The key names the stored session, so opening a second
// session always records, and a view that carries a `reason` is never
// coalesced: the admin stated a new justification.
const SESSION_VIEW_AUDIT_WINDOW_MS = 60_000;

// Viewing a session's conversation exposes customer content, so each content
// view is recorded against the session owner. It records before the transcript
// read on purpose: the attempt is the audited fact, and a failed or slow fetch
// must not erase it. `reason` is optional because current UI callers send only
// the session id; a caller that has a justification (a support ticket, say)
// attaches it here.
async function recordSessionContentView(
  ctx: AdminActionContext,
  action: 'cloud_agent_session.messages.view' | 'cloud_agent_session.api_history.view',
  {
    sessionId,
    ownerKiloUserId,
    reason: rawReason,
  }: { sessionId: string; ownerKiloUserId: string; reason?: string }
) {
  const reason = rawReason === undefined ? undefined : redactEmailAddressesInAuditText(rawReason);
  const entry = {
    action,
    target: userActionTarget(ownerKiloUserId),
    message:
      action === 'cloud_agent_session.messages.view'
        ? 'Viewed session messages'
        : 'Viewed session API conversation history',
    metadata: { sessionId, ...(reason === undefined ? {} : { reason }) },
  };
  if (reason !== undefined) {
    await recordAdminAction(ctx, entry);
    return;
  }
  await recordCoalescedAdminAction(ctx, entry, {
    windowKey: adminSessionViewAuditRedisKey({ adminUserId: ctx.user.id, action, sessionId }),
    windowMs: SESSION_VIEW_AUDIT_WINDOW_MS,
  });
}

export const adminRouter = createTRPCRouter({
  getPermissions: adminProcedure.query(({ ctx }) => {
    return {
      isSuperadmin: userIsSuperadmin(ctx.user),
      canViewSessions: userCanViewSessions(ctx.user),
      canManageCredits: userCanManageCredits(ctx.user),
      canExportApiRequestLogs: userCanExportApiRequestLogs(ctx.user),
      canUseInternalReadProxy: userCanUseInternalReadProxy(ctx.user),
      canAccessFactory: userCanAccessKFactory(ctx.user),
    };
  }),
  lookupSafetyIdentifier: adminProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason: 'Mutation-typed read to keep IPs and safety identifiers out of request URLs',
      },
    })
    .input(safetyIdentifierInput)
    .mutation(async ({ input }) => {
      try {
        return await lookupSafetyIdentifier(input);
      } catch (error) {
        console.error('Safety identifier lookup failed', {
          exception_name: sanitizedExceptionName(error),
          database_error_code: getPostgresErrorCode(error),
        });
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Safety identifier lookup failed',
        });
      }
    }),
  utsAccount: adminUtsAccountRouter,
  utsRecovery: adminUtsRecoveryRouter,
  signingKeys: adminUtsSigningKeysRouter,
  impactReferrals: adminImpactReferralsRouter,
  webhookTriggers: adminWebhookTriggersRouter,
  secrets: adminSecretsRouter,
  readProxy: adminReadProxyRouter,
  github: createTRPCRouter({
    lookupOrganizationInstallation: adminProcedure
      .meta({
        adminAudit: {
          kind: 'exempt',
          reason: 'mutation-typed read: looks up a GitHub App installation without changing it',
        },
      })
      .input(GitHubOrganizationInstallationLookupInputSchema)
      .mutation(async ({ input }) => {
        try {
          return await lookupGitHubOrganizationInstallation(input.organization);
        } catch {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'GitHub installation lookup failed',
          });
        }
      }),
    uninstallOrganizationInstallation: adminProcedure
      .meta({ adminAudit: { kind: 'declarative', action: 'github.installation.uninstall' } })
      .input(GitHubInstallationUninstallInputSchema)
      .mutation(async ({ ctx, input }) => {
        setAdminAuditTarget({
          type: input.owner.type === 'organization' ? 'organization' : 'user',
          id: input.owner.id,
        });
        addAdminAuditMetadata({
          integrationId: input.integrationId,
          installationId: input.installationId,
          appType: input.appType,
        });
        return uninstallGitHubOrganizationInstallation({
          input,
          actor: {
            id: ctx.user.id,
            email: ctx.user.google_user_email,
            name: ctx.user.google_user_name,
          },
        });
      }),
    getKilocodeOpenPullRequestCounts: adminProcedure.query(async () => {
      return getKilocodeRepoOpenPullRequestCounts({ ttlMs: 2 * 60_000 });
    }),

    getKilocodeOpenPullRequestsSummary: adminProcedure
      .input(
        z
          .object({
            includeDrafts: z.boolean().optional(),
            repos: AdminGitHubReposSchema.optional(),
          })
          .optional()
      )
      .query(async ({ input }) => {
        const repos = input?.repos ?? [...ALL_REPO_IDS];
        return getKilocodeRepoOpenPullRequestsSummary({
          ttlMs: 2 * 60_000,
          includeDrafts: input?.includeDrafts ?? false,
          repos,
        });
      }),

    getKilocodeRecentlyMergedExternalPRs: adminProcedure.query(async () => {
      return getKilocodeRepoRecentlyMergedExternalPRs({ ttlMs: 2 * 60_000, maxResults: 50 });
    }),

    getKilocodeRecentlyClosedExternalPRs: adminProcedure
      .input(
        z
          .object({
            repos: AdminGitHubReposSchema.optional(),
          })
          .optional()
      )
      .query(async ({ input }) => {
        const repos = input?.repos ?? [...ALL_REPO_IDS];
        return getKilocodeRepoRecentlyClosedExternalPRs({
          ttlMs: 2 * 60_000,
          maxResults: 50,
          repos,
        });
      }),
  }),

  users: createTRPCRouter({
    addNote: adminProcedure
      .meta({
        adminAudit: {
          kind: 'declarative',
          action: 'user.note.add',
          target: inputFieldTarget('user', 'kilo_user_id'),
        },
      })
      .input(AddNoteSchema)
      .mutation(async ({ input, ctx }) => {
        const insertResult = await db
          .insert(user_admin_notes)
          .values({
            kilo_user_id: input.kilo_user_id,
            note_content: input.noteContent,
            admin_kilo_user_id: ctx.user.id,
          })
          .returning();

        return {
          ...insertResult[0],
          admin_kilo_user: {
            id: ctx.user.id,
            google_user_name: ctx.user.google_user_name,
            google_user_email: ctx.user.google_user_email,
          },
        };
      }),

    deleteNote: adminProcedure
      .meta({ adminAudit: { kind: 'declarative', action: 'user.note.delete' } })
      .input(DeleteNoteSchema)
      .mutation(async ({ input }) => {
        addAdminAuditMetadata({ noteId: input.note_id });
        const deleted = await db
          .delete(user_admin_notes)
          .where(eq(user_admin_notes.id, input.note_id))
          .returning({ kiloUserId: user_admin_notes.kilo_user_id });
        if (deleted[0]) setAdminAuditTarget(userActionTarget(deleted[0].kiloUserId));
        return { success: deleted.length > 0 };
      }),

    resetAPIKey: adminProcedure
      .meta({ adminAudit: { kind: 'handler', actions: ['user.api_key.reset'] } })
      .input(ResetAPIKeySchema)
      .mutation(async ({ input, ctx }) => {
        setAdminAuditTarget(userActionTarget(input.userId));
        const rotation = newPepperRotation();
        // The pepper rotation evicts local device sessions in the same
        // transaction: a refresh credential minted under the old pepper must
        // not survive the reset on this service.
        let revokedDeviceSessionIds: string[] = [];
        const runReset = async (tx: DrizzleTransaction) => {
          const [existing] = await tx
            .select({
              id: kilocode_users.id,
              is_super_admin: kilocode_users.is_super_admin,
            })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, input.userId))
            .for('update')
            .limit(1);
          if (existing?.is_super_admin && !ctx.user.is_super_admin) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Only a superadmin can reset API keys for a superadmin account',
            });
          }
          const [updated] = await tx
            .update(kilocode_users)
            .set({ api_token_pepper: rotation.pepper })
            .where(eq(kilocode_users.id, input.userId))
            .returning({
              id: kilocode_users.id,
              google_user_email: kilocode_users.google_user_email,
            });
          if (updated) {
            revokedDeviceSessionIds = await revokeUserSessions(tx, input.userId, {
              stepUp: 'staff_api_reset',
              deviceSession: 'staff_pepper_rotation',
            });
            // In the disabled-authority branch, enqueueing only advances the
            // read-proxy generation for this event kind.
            await enqueueUserAuthority(tx, input.userId, {
              kind: 'revoke-api-credentials',
              body: { actor: `admin:${ctx.user.id}`, reason: 'staff_api_reset' },
            });
          }
          return updated;
        };
        const target = webAuthorityEnabled()
          ? await withWebAuthorityWriter(runReset)
          : await db.transaction(runReset);
        for (const sessionId of revokedDeviceSessionIds) invalidateDeviceSession(sessionId);
        if (revokedDeviceSessionIds.length > 0) {
          await scheduleDeviceSessionRealtimeClose({ kiloUserId: input.userId });
        }

        // The owner learns that support reset the token, never from where.
        if (target) {
          await scheduleSecurityNotice(
            target,
            { type: 'api_key_reset', rotationId: rotation.rotationId },
            supportSecurityNoticeRequest()
          );
        }

        await recordAdminAction(ctx, {
          action: 'user.api_key.reset',
          target: userActionTarget(input.userId),
          message: 'Reset API key (all API tokens invalidated)',
        });

        return successResult();
      }),

    signOutBrowserSessions: adminProcedure
      .meta({ adminAudit: { kind: 'handler', actions: ['user.browser_sessions.revoke'] } })
      .input(SignOutBrowserSessionsSchema)
      .mutation(async ({ input, ctx }) => {
        setAdminAuditTarget(userActionTarget(input.userId));
        const [targetUser] = await db
          .select({ is_super_admin: kilocode_users.is_super_admin })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, input.userId))
          .limit(1);
        if (targetUser?.is_super_admin && !ctx.user.is_super_admin) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only a superadmin can sign out browser sessions for a superadmin account',
          });
        }
        // One `attemptId` per staff confirmation names the exact batch that confirmation
        // committed, so its retry republishes that batch while a separate sign-out names a new
        // one and ends any session that appeared in between. That key also makes the local
        // rotation idempotent: the retry must not rotate the pepper again and end a session
        // created after the first response was lost. Without it (an older client), the primary
        // pepper keys the operation, exactly as the web and mobile sign-outs do: while UTS is
        // unconfirmed the pepper has not rotated, so every retry names the batch the first
        // attempt committed and UTS republishes it. The `staff:` prefix keeps this batch distinct
        // from a mobile or web sign-out on the same pepper, and the admin keeps a staff sign-out
        // of the same pepper from colliding with another admin's.
        const attemptKey =
          input.attemptId === undefined
            ? undefined
            : `staff:${ctx.user.id}:attempt:${input.attemptId}`;
        if (
          attemptKey === undefined ||
          !(await hasWebSessionSignOutAttempt(input.userId, attemptKey))
        ) {
          // UTS ends the account's browser sessions before the pepper rotates and before the
          // completion is audited: an unconfirmed end leaves both untouched so staff can retry.
          // Keep the outbound UTS HTTP call outside `revokeWebSessions` (which acquires the global
          // `web-uts-authority-sender` advisory lock); for ordinary admins, hold only the target
          // user's row lock `FOR UPDATE` while checking `is_super_admin` and calling UTS so a
          // concurrent promotion to superadmin cannot have its UTS sessions revoked.
          if (requiresUtsSignOutConfirmation()) {
            const environment = utsBrowserSessionServingEnvironment();
            const endUtsForTarget = async (pepper: string | null) => {
              const endedSession = attemptKey ?? `staff:${ctx.user.id}:pepper:${pepper ?? 'none'}`;
              if (
                environment === null ||
                !(await endUtsBrowserSessionsOf(environment, input.userId, endedSession, {
                  actor: `admin:${ctx.user.id}`,
                  reason: 'staff_signout',
                }))
              ) {
                throw new TRPCError({
                  code: 'SERVICE_UNAVAILABLE',
                  message:
                    'Could not confirm browser sign-out with the token service. Please try again.',
                });
              }
            };
            if (ctx.user.is_super_admin) {
              const pepper =
                attemptKey === undefined ? await readWebSessionPepper(input.userId) : null;
              await endUtsForTarget(pepper);
            } else {
              await db.transaction(async tx => {
                const [lockedTarget] = await tx
                  .select({
                    is_super_admin: kilocode_users.is_super_admin,
                    web_session_pepper: kilocode_users.web_session_pepper,
                  })
                  .from(kilocode_users)
                  .where(eq(kilocode_users.id, input.userId))
                  .for('update')
                  .limit(1);
                if (lockedTarget?.is_super_admin) {
                  throw new TRPCError({
                    code: 'FORBIDDEN',
                    message:
                      'Only a superadmin can sign out browser sessions for a superadmin account',
                  });
                }
                if (
                  attemptKey !== undefined &&
                  (await hasWebSessionSignOutAttempt(input.userId, attemptKey, tx))
                ) {
                  return;
                }
                await endUtsForTarget(lockedTarget?.web_session_pepper ?? null);
              });
            }
          }
          // The recipient comes from the revoking update itself, so no read
          // after the rotation can fail the action or skip the audit write. A
          // retried attempt resolves null: it already rotated and noticed. Keep
          // a fast SQL-only superadmin re-check under row lock inside the
          // revocation transaction as well so local pepper rotation cannot race
          // with a promotion either.
          const revocation = await revokeWebSessions(input.userId, undefined, {
            ...(attemptKey === undefined ? {} : { attemptKey }),
            beforeRevoke: async tx => {
              if (ctx.user.is_super_admin) return;
              const [lockedTarget] = await tx
                .select({ is_super_admin: kilocode_users.is_super_admin })
                .from(kilocode_users)
                .where(eq(kilocode_users.id, input.userId))
                .for('update')
                .limit(1);
              if (lockedTarget?.is_super_admin) {
                throw new TRPCError({
                  code: 'FORBIDDEN',
                  message:
                    'Only a superadmin can sign out browser sessions for a superadmin account',
                });
              }
            },
          });
          if (revocation) {
            await scheduleSecurityNotice(
              revocation.user,
              { type: 'browser_sessions_revoked', rotationId: revocation.rotationId },
              supportSecurityNoticeRequest()
            );
          }
        }

        await recordAdminAction(ctx, {
          action: 'user.browser_sessions.revoke',
          target: userActionTarget(input.userId),
          message: 'Signed out all browser sessions',
        });

        return successResult();
      }),

    pullAnthropicUserProfileStatus: adminProcedure
      .input(PullAnthropicUserProfileStatusSchema)
      .query(async ({ input }) => {
        const user = await db.query.kilocode_users.findFirst({
          columns: { anthropic_user_profile_id: true },
          where: eq(kilocode_users.id, input.userId),
        });
        if (!user) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
        }
        return pullAnthropicUserProfileStatus(user.anthropic_user_profile_id);
      }),

    checkKiloPass: adminProcedure
      .meta({
        adminAudit: {
          kind: 'declarative',
          action: 'kilo_pass.bonus.check',
          target: inputFieldTarget('user', 'userId'),
        },
      })
      .input(CheckKiloPassSchema)
      .mutation(async ({ input }) => {
        const before = await db.query.kilocode_users.findFirst({
          columns: {
            microdollars_used: true,
            kilo_pass_threshold: true,
          },
          where: eq(kilocode_users.id, input.userId),
        });

        if (!before) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
        }

        await maybeIssueKiloPassBonusFromUsageThreshold({
          kiloUserId: input.userId,
          nowIso: new Date().toISOString(),
        });

        const after = await db.query.kilocode_users.findFirst({
          columns: {
            microdollars_used: true,
            kilo_pass_threshold: true,
          },
          where: eq(kilocode_users.id, input.userId),
        });

        return { before, after };
      }),

    resetToMagicLinkLogin: adminProcedure
      .meta({ adminAudit: { kind: 'handler', actions: ['user.login.reset_to_magic_link'] } })
      .input(ResetToMagicLinkLoginSchema)
      .mutation(async ({ input, ctx }) => {
        setAdminAuditTarget(userActionTarget(input.userId));
        const user = await findUserById(input.userId);
        if (!user) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
        }
        if (user.is_super_admin && !ctx.user.is_super_admin) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Only a superadmin can reset login credentials for a superadmin account',
          });
        }

        const domain = getLowerDomainFromEmail(user.google_user_email);
        if (domain) {
          const ssoAuthority = await resolveSsoAuthorityForDomain(domain);
          if (ssoAuthority.status !== 'not_required') {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message:
                'Cannot reset to magic link login for SSO users. The user must authenticate through their organization SSO provider.',
            });
          }
        }

        let recovery: MagicLinkRecoveryResult | null;
        try {
          recovery = await resetAccountToMagicLink(input.userId, {
            allowSuperadmin: Boolean(ctx.user.is_super_admin),
          });
        } catch (error) {
          if (error instanceof SuperadminRecoveryForbiddenError) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Only a superadmin can reset login credentials for a superadmin account',
              cause: error,
            });
          }
          if (error instanceof RecoveryMailboxOwnedElsewhereError) {
            throw new TRPCError({
              code: 'CONFLICT',
              message:
                "Account recovery did not run: another account already signs in with this user's email address. Resolve the duplicate before resetting.",
              cause: error,
            });
          }
          // The reset runs in one transaction, so a failed revocation also
          // keeps the provider rows: never report a recovery that left the
          // prior holder signed in. A transient failure is a CONFLICT, which
          // Sentry's `beforeSend` drops as a 4xx; any other failure stays a
          // 500 and the tRPC Sentry middleware reports it once.
          if (isRetryableRecoveryError(error)) {
            throw new TRPCError({
              code: 'CONFLICT',
              message:
                'Account recovery did not complete and the previous sessions were not revoked. Retry the reset.',
              cause: error,
            });
          }
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message:
              'Account recovery failed and the previous sessions were not revoked. Investigate the error before retrying.',
            cause: error,
          });
        }
        if (!recovery) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
        }

        // One notice for the whole reset, scheduled before the audit write so
        // an audit failure cannot drop it.
        await scheduleSecurityNotice(
          user,
          { type: 'sign_in_reset_by_support', rotationId: recovery.rotationId },
          supportSecurityNoticeRequest()
        );

        await recordAdminAction(ctx, {
          action: 'user.login.reset_to_magic_link',
          target: userActionTarget(input.userId),
          message:
            'Reset login to magic link (removed linked auth providers and passkeys, revoked browser, API and device sessions)',
          metadata: {
            removedProviders: recovery.removedProviders,
            removedPasskeyCount: recovery.removedPasskeyCount,
            revokedDeviceSessionCount: recovery.revokedDeviceSessionCount,
          },
        });

        return successResult();
      }),

    releaseEmailAddress: adminProcedure
      .meta({ adminAudit: { kind: 'handler', actions: ['user.email.release'] } })
      .input(ReleaseEmailAddressSchema)
      .mutation(async ({ input, ctx }) => {
        setAdminAuditTarget(userActionTarget(input.userId));
        if (input.userId === ctx.user.id) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Administrators cannot release their own email address',
          });
        }

        await withWebAuthorityWriter(async tx => {
          await lockPrimaryMailbox(tx, normalizeEmail(input.expectedEmail));

          const [user] = await tx
            .select({
              id: kilocode_users.id,
              googleUserEmail: kilocode_users.google_user_email,
              emailDomain: kilocode_users.email_domain,
              hostedDomain: kilocode_users.hosted_domain,
              blockedReason: kilocode_users.blocked_reason,
              isSuperAdmin: kilocode_users.is_super_admin,
            })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, input.userId))
            .for('update')
            .limit(1);

          if (!user) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
          }
          if (user.isSuperAdmin && !ctx.user.is_super_admin) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Only a superadmin can release the email address of a superadmin account',
            });
          }
          if (user.googleUserEmail !== input.expectedEmail) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Email address changed. Reload the user before releasing it.',
            });
          }
          if (isGoneOrDeletingBlockedReason(user.blockedReason)) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Cannot release an email address for a deleted or deleting user',
            });
          }
          if (
            user.emailDomain === RELEASED_EMAIL_DOMAIN ||
            user.googleUserEmail.toLowerCase().endsWith(`@${RELEASED_EMAIL_DOMAIN}`)
          ) {
            throw new TRPCError({ code: 'CONFLICT', message: 'Email address is already released' });
          }

          const [linkedProvider] = await tx
            .select({ provider: user_auth_provider.provider })
            .from(user_auth_provider)
            .where(eq(user_auth_provider.kilo_user_id, user.id))
            .limit(1);
          if (linkedProvider) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Cannot release an email address from an account with a linked provider',
            });
          }
          const inferredProviders = inferRowlessAuthProviders({
            id: user.id,
            hosted_domain: user.hostedDomain,
          });
          if (inferredProviders.length !== 1 || inferredProviders[0] !== 'email') {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Cannot release an account without inferred email authentication',
            });
          }

          const domain = getLowerDomainFromEmail(user.googleUserEmail);
          if (!domain) {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Cannot release an account without an email-based identity',
            });
          }
          const ssoAuthority = await resolveSsoAuthorityForDomain(domain, tx);
          if (ssoAuthority.status !== 'not_required') {
            throw new TRPCError({
              code: 'FORBIDDEN',
              message: 'Cannot release an email address managed by organization SSO',
            });
          }

          const conflicts = await getCrossAccountEmailConflicts(
            [user.googleUserEmail],
            user.id,
            tx
          );
          if (!conflicts.get(user.googleUserEmail)) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Email address does not conflict with another account',
            });
          }

          const [released] = await tx
            .update(kilocode_users)
            .set({
              google_user_email: `${crypto.randomUUID()}@${RELEASED_EMAIL_DOMAIN}`,
              normalized_email: null,
              email_domain: RELEASED_EMAIL_DOMAIN,
              updated_at: new Date().toISOString(),
            })
            .where(
              and(
                eq(kilocode_users.id, user.id),
                eq(kilocode_users.google_user_email, input.expectedEmail),
                sql`NOT EXISTS (
                  SELECT 1 FROM ${user_auth_provider}
                  WHERE ${user_auth_provider.kilo_user_id} = ${kilocode_users.id}
                )`,
                sql`EXISTS (
                  SELECT 1 FROM ${user_auth_provider} AS conflicting_provider
                  WHERE lower(conflicting_provider.email) = lower(${user.googleUserEmail})
                    AND conflicting_provider.kilo_user_id <> ${user.id}
                  UNION ALL
                  SELECT 1 FROM ${kilocode_users} AS conflicting_user
                  WHERE conflicting_user.id <> ${user.id}
                    AND ${primaryMailboxMatch(user.googleUserEmail, conflictingUser)}
                )`
              )
            )
            .returning({ id: kilocode_users.id, email: kilocode_users.google_user_email });

          if (!released) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Account changed while releasing the email address. Reload and try again.',
            });
          }
          await enqueueUserAuthority(
            tx,
            released.id,
            primaryEmailAuthorityEvent(released.email, `admin:${ctx.user.id}`)
          );
        });
        invalidateAccountDeduplicationCache();

        await recordAdminAction(ctx, {
          action: 'user.email.release',
          target: userActionTarget(input.userId),
          message: 'Released email address to a placeholder so another account can use it',
        });

        return successResult();
      }),

    updateBlockStatus: adminProcedure
      .meta({ adminAudit: { kind: 'handler', actions: ['user.block', 'user.unblock'] } })
      .input(UpdateUserBlockStatusSchema)
      .mutation(async ({ input, ctx }) => {
        const isBlocking = Boolean(input.blocked_reason);
        setAdminAuditTarget(userActionTarget(input.userId));
        setAdminAuditFailureAction(isBlocking ? 'user.block' : 'user.unblock');
        addAdminAuditMetadata({ blocking: isBlocking });
        let didTransition = false;

        const previousBlock = await withWebAuthorityWriter(async tx => {
          const [current] = await tx
            .select({
              blocked_reason: kilocode_users.blocked_reason,
              blocked_at: kilocode_users.blocked_at,
              blocked_by_kilo_user_id: kilocode_users.blocked_by_kilo_user_id,
              is_super_admin: kilocode_users.is_super_admin,
            })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, input.userId))
            .for('update')
            .limit(1);

          if (input.blocked_reason) {
            if (isReservedDeletionBlockReason(input.blocked_reason)) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Block reason prefix is reserved for account deletion',
              });
            }
            if (isRetiredInternalBotBlockedReason(input.blocked_reason.trim())) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Block reason prefix is reserved for internal bot retirement',
              });
            }
            if (input.blocked_reason.trim() === 'service-account-deleted') {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Block reason is reserved for service account deletion',
              });
            }
            if (current?.is_super_admin) {
              throw new TRPCError({
                code: 'FORBIDDEN',
                message: 'Cannot block a superadmin account',
              });
            }
          } else {
            const wasBlocked = Boolean(current && isBlockedAccount(current));
            didTransition = wasBlocked;
            if (isGoneOrDeletingBlockedReason(current?.blocked_reason ?? null)) {
              throw new TRPCError({
                code: 'FORBIDDEN',
                message: 'Cannot unblock a user that is being deleted or already deleted',
              });
            }
            if (isRetiredInternalBotBlockedReason(current?.blocked_reason ?? null)) {
              throw new TRPCError({
                code: 'FORBIDDEN',
                message: 'Cannot unblock a retired internal bot user',
              });
            }
            if (current?.blocked_reason === 'service-account-deleted') {
              throw new TRPCError({
                code: 'FORBIDDEN',
                message: 'Cannot unblock a deleted service account',
              });
            }
            await tx
              .update(kilocode_users)
              .set({
                blocked_reason: null,
                blocked_at: null,
                blocked_by_kilo_user_id: null,
              })
              .where(eq(kilocode_users.id, input.userId));
            if (wasBlocked) {
              await enqueueUserAuthority(tx, input.userId, {
                kind: 'unblock',
                body: { actor: `admin:${ctx.user.id}`, reason: 'access_unblock' },
              });
            }
          }

          return current;
        });

        if (input.blocked_reason) {
          didTransition = await blockUser({
            kiloUserId: input.userId,
            reason: input.blocked_reason,
            blockedByKiloUserId: ctx.user.id,
          });
        } else if (didTransition) {
          invalidateOpenAiChatGptConnectorCache(input.userId);
          invalidateAccountDeduplicationCache();
        }

        if (isBlocking) {
          await recordAdminAction(ctx, {
            action: 'user.block',
            target: userActionTarget(input.userId),
            message: 'Blocked user',
            metadata: { changed: didTransition },
          });
        } else {
          // Unblocking clears the block columns on the user row, so the audit
          // row is the only record of who lifted it.
          await recordAdminAction(ctx, {
            action: 'user.unblock',
            target: userActionTarget(input.userId),
            message: 'Unblocked user',
            metadata: {
              changed: didTransition,
              previousBlockedReason: previousBlock?.blocked_reason ?? null,
              previousBlockedAt: previousBlock?.blocked_at ?? null,
              previousBlockedByKiloUserId: previousBlock?.blocked_by_kilo_user_id ?? null,
            },
          });
        }

        return successResult();
      }),

    setPersonalAccountDisabled: adminProcedure
      .meta({ adminAudit: { kind: 'handler', actions: ['user.personal_account.set_disabled'] } })
      .input(SetPersonalAccountDisabledSchema)
      .mutation(async ({ input, ctx }) => {
        setAdminAuditTarget(userActionTarget(input.userId));
        const result = await db
          .update(kilocode_users)
          .set({ personal_account_disabled: input.value })
          .where(eq(kilocode_users.id, input.userId));

        if ((result.rowCount ?? 0) === 0) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
        }

        await recordAdminAction(ctx, {
          action: 'user.personal_account.set_disabled',
          target: userActionTarget(input.userId),
          message: input.value ? 'Disabled personal account' : 'Enabled personal account',
          metadata: { disabled: input.value },
        });

        return successResult();
      }),

    getStytchFingerprints: adminProcedure
      .input(GetStytchFingerprintsSchema)
      .query(async ({ input, ctx }) => {
        const userId = input.kilo_user_id;
        const fingerprintType = input.fingerprint_type;

        await recordAdminAction(ctx, {
          action: 'user.stytch_fingerprints.view',
          target: userActionTarget(userId),
          message: 'Viewed user Stytch fingerprints',
          metadata: { fingerprintType },
        });

        const fingerprintsQuery = db
          .select({
            id: stytch_fingerprints.id,
            visitor_fingerprint: stytch_fingerprints.visitor_fingerprint,
            browser_fingerprint: stytch_fingerprints.browser_fingerprint,
            network_fingerprint: stytch_fingerprints.network_fingerprint,
            hardware_fingerprint: stytch_fingerprints.hardware_fingerprint,
            kilo_user_id: stytch_fingerprints.kilo_user_id,
            verdict_action: stytch_fingerprints.verdict_action,
            kilo_free_tier_allowed: stytch_fingerprints.kilo_free_tier_allowed,
            created_at: stytch_fingerprints.created_at,
            reasons: stytch_fingerprints.reasons,
          })
          .from(stytch_fingerprints);

        const userFingerprints = await fingerprintsQuery.where(
          eq(stytch_fingerprints.kilo_user_id, userId)
        );

        const uniqueFingerprints = [
          ...new Set(userFingerprints.map(fp => fp[fingerprintType]).filter(fp => fp != 'UNKNOWN')),
        ];

        const relatedFingerprints =
          uniqueFingerprints.length > 0
            ? await fingerprintsQuery
                .where(
                  and(
                    ne(stytch_fingerprints.kilo_user_id, userId),
                    or(
                      ...uniqueFingerprints.map(fp => eq(stytch_fingerprints[fingerprintType], fp))
                    )
                  )
                )
                .limit(100)
            : [];

        const usersById = await findUsersByIds(relatedFingerprints.map(fp => fp.kilo_user_id));

        const relatedUsers = relatedFingerprints.map(fp => {
          const user = toNonNullish(usersById.get(fp.kilo_user_id));
          return {
            ...fp,
            google_user_email: user.google_user_email,
            google_user_name: user.google_user_name,
            google_user_image_url: user.google_user_image_url,
            has_validation_stytch: user.has_validation_stytch,
            user_created_at: user.created_at,
          };
        });

        return {
          fingerprints: userFingerprints,
          relatedUsers,
          fingerprintType,
        };
      }),

    getKiloPassState: adminProcedure
      .input(z.object({ userId: z.string() }))
      .query(async ({ input }) => {
        const user = await db.query.kilocode_users.findFirst({
          columns: {
            microdollars_used: true,
            total_microdollars_acquired: true,
            kilo_pass_threshold: true,
          },
          where: eq(kilocode_users.id, input.userId),
        });

        if (!user) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
        }

        const subscription = await getKiloPassStateForUser(db, input.userId);
        if (!subscription) {
          return {
            subscription: null,
            issuances: [],
            currentPeriodUsageUsd: null,
            thresholds: null,
          };
        }

        const [issuanceRows, topUpRows] = await Promise.all([
          db
            .select({
              issuanceId: kilo_pass_issuances.id,
              issueMonth: kilo_pass_issuances.issue_month,
              issuanceCreatedAt: kilo_pass_issuances.created_at,
              itemKind: kilo_pass_issuance_items.kind,
              itemAmountUsd: kilo_pass_issuance_items.amount_usd,
              itemCreatedAt: kilo_pass_issuance_items.created_at,
              bonusPercentApplied: kilo_pass_issuance_items.bonus_percent_applied,
            })
            .from(kilo_pass_issuances)
            .innerJoin(
              kilo_pass_issuance_items,
              eq(kilo_pass_issuance_items.kilo_pass_issuance_id, kilo_pass_issuances.id)
            )
            .where(eq(kilo_pass_issuances.kilo_pass_subscription_id, subscription.subscriptionId))
            .orderBy(
              desc(kilo_pass_issuances.issue_month),
              asc(kilo_pass_issuance_items.created_at)
            ),
          db
            .select({
              issuanceId: kilo_pass_audit_log.related_monthly_issuance_id,
              totalMicrodollars: sql<number>`coalesce(sum(${credit_transactions.amount_microdollars}), 0)::float`,
            })
            .from(kilo_pass_audit_log)
            .innerJoin(
              credit_transactions,
              eq(kilo_pass_audit_log.related_credit_transaction_id, credit_transactions.id)
            )
            .where(
              and(
                eq(kilo_pass_audit_log.kilo_pass_subscription_id, subscription.subscriptionId),
                eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.BaseCreditsIssued),
                eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.Success),
                sql`starts_with(${credit_transactions.stripe_payment_id}, 'kilo-pass-base-upgrade-topup:')`
              )
            )
            .groupBy(kilo_pass_audit_log.related_monthly_issuance_id),
        ]);

        const topUpCentsByIssuanceId = new Map<string, number>();
        for (const row of topUpRows) {
          if (row.issuanceId) {
            topUpCentsByIssuanceId.set(row.issuanceId, Math.round(row.totalMicrodollars / 10_000));
          }
        }

        const latestBaseIssuance = issuanceRows.find(
          r => r.itemKind === KiloPassIssuanceItemKind.Base
        );

        let currentPeriodUsageUsd: number | null = null;
        if (latestBaseIssuance) {
          const raw = await db.transaction(
            tx =>
              readAdminKiloPassUsageMicrodollars(
                tx,
                input.userId,
                latestBaseIssuance.itemCreatedAt
              ),
            { isolationLevel: 'repeatable read', accessMode: 'read only' }
          );
          currentPeriodUsageUsd = isNaN(raw) ? 0 : Math.round(fromMicrodollars(raw) * 100) / 100;
        }

        const effectiveThreshold =
          user.kilo_pass_threshold != null
            ? Math.max(0, user.kilo_pass_threshold - 1_000_000)
            : null;

        return {
          subscription: {
            ...subscription,
          },
          issuances: issuanceRows.map(r => {
            const topUpCents =
              r.itemKind === KiloPassIssuanceItemKind.Base
                ? (topUpCentsByIssuanceId.get(r.issuanceId) ?? 0)
                : 0;
            return {
              issueMonth: r.issueMonth,
              issuanceCreatedAt: r.issuanceCreatedAt,
              itemKind: r.itemKind,
              itemAmountUsd: (Math.round(r.itemAmountUsd * 100) + topUpCents) / 100,
              itemCreatedAt: r.itemCreatedAt,
              bonusPercentApplied: r.bonusPercentApplied,
            };
          }),
          currentPeriodUsageUsd,
          thresholds: {
            kiloPassThreshold_mUsd: user.kilo_pass_threshold,
            effectiveThreshold_mUsd: effectiveThreshold,
            microdollarsUsed: user.microdollars_used,
            totalMicrodollarsAcquired: user.total_microdollars_acquired,
            bonusUnlocked: user.kilo_pass_threshold === null,
          },
        };
      }),

    getKiloClawState: adminProcedure.input(GetKiloClawStateSchema).query(async ({ input }) => {
      const user = await db.query.kilocode_users.findFirst({
        columns: { id: true, kiloclaw_early_access: true },
        where: eq(kilocode_users.id, input.userId),
      });

      if (!user) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }

      const now = new Date();
      const [allSubscriptions, earlybirdState, activeInstance, allInstances] = await Promise.all([
        db
          .select()
          .from(kiloclaw_subscriptions)
          .where(eq(kiloclaw_subscriptions.user_id, input.userId))
          .orderBy(desc(kiloclaw_subscriptions.created_at)),
        getKiloClawEarlybirdStateForUser(input.userId, now),
        db.query.kiloclaw_instances.findFirst({
          columns: { id: true },
          where: and(
            eq(kiloclaw_instances.user_id, input.userId),
            isNull(kiloclaw_instances.destroyed_at)
          ),
        }),
        db
          .select({
            id: kiloclaw_instances.id,
            name: kiloclaw_instances.name,
            sandbox_id: kiloclaw_instances.sandbox_id,
            destroyed_at: kiloclaw_instances.destroyed_at,
            organization_id: kiloclaw_instances.organization_id,
            organization_name: organizations.name,
          })
          .from(kiloclaw_instances)
          .leftJoin(organizations, eq(organizations.id, kiloclaw_instances.organization_id))
          .where(eq(kiloclaw_instances.user_id, input.userId)),
      ]);

      let billingStateError: string | null = null;
      let effectiveSub: KiloClawSubscription | null = null;
      let accessReason = null as ReturnType<typeof getKiloClawSubscriptionAccessReason>;
      try {
        const currentPersonalSubscriptionState =
          await getCurrentPersonalKiloClawSubscriptionForUser(input.userId, now);
        effectiveSub = currentPersonalSubscriptionState.subscription;
        accessReason = currentPersonalSubscriptionState.accessReason;
      } catch (error) {
        if (!(error instanceof CurrentPersonalSubscriptionResolutionError)) {
          throw error;
        }
        billingStateError = error.message;
      }

      if (!effectiveSub || !accessReason) {
        const detachedAccessSubscriptions = allSubscriptions.filter(subscription => {
          if (subscription.instance_id !== null) return false;
          const detachedAccessReason = getKiloClawSubscriptionAccessReason(subscription, now);
          return detachedAccessReason !== null;
        });
        if (detachedAccessSubscriptions.length > 1) {
          billingStateError = 'Multiple detached access-granting KiloClaw subscription rows exist.';
        } else {
          const detachedAccessSubscription = getEffectiveKiloClawSubscription(
            detachedAccessSubscriptions,
            now
          );
          const detachedAccessReason = getKiloClawSubscriptionAccessReason(
            detachedAccessSubscription,
            now
          );
          if (detachedAccessReason) {
            effectiveSub = detachedAccessSubscription;
            accessReason = detachedAccessReason;
          }
        }
      }
      const earlybirdDaysRemaining = earlybirdState.expiresAt
        ? Math.ceil((new Date(earlybirdState.expiresAt).getTime() - Date.now()) / 86_400_000)
        : 0;
      const hasAccess = earlybirdState.hasAccess || accessReason !== null;
      const effectiveAccessReason = earlybirdState.hasAccess ? 'earlybird' : accessReason;

      const instancesById = new Map(allInstances.map(inst => [inst.id, inst]));

      const subscriptions = allSubscriptions.map(sub => ({
        ...sub,
        instance: sub.instance_id ? (instancesById.get(sub.instance_id) ?? null) : null,
      }));

      return {
        subscription: effectiveSub,
        effectiveSubscriptionId: effectiveSub?.id ?? null,
        subscriptions,
        hasAccess,
        accessReason: effectiveAccessReason,
        earlybird: earlybirdState.purchased
          ? {
              purchased: true,
              expiresAt: earlybirdState.expiresAt ?? KILOCLAW_EARLYBIRD_EXPIRY_DATE,
              daysRemaining: earlybirdDaysRemaining,
            }
          : null,
        activeInstanceId: activeInstance?.id ?? null,
        kiloclawEarlyAccess: user.kiloclaw_early_access ?? false,
        billingStateError,
        needsSupportReview: billingStateError !== null,
      };
    }),

    getKiloClawSubscriptionChangeLogs: adminProcedure
      .input(GetKiloClawSubscriptionChangeLogsSchema)
      .query(async ({ input }) => {
        const subscription = await db.query.kiloclaw_subscriptions.findFirst({
          columns: { id: true },
          where: and(
            eq(kiloclaw_subscriptions.id, input.subscriptionId),
            eq(kiloclaw_subscriptions.user_id, input.userId)
          ),
        });

        if (!subscription) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Subscription not found or does not belong to this user',
          });
        }

        const changeLogs = await db
          .select()
          .from(kiloclaw_subscription_change_log)
          .where(eq(kiloclaw_subscription_change_log.subscription_id, input.subscriptionId))
          .orderBy(
            desc(kiloclaw_subscription_change_log.created_at),
            desc(kiloclaw_subscription_change_log.id)
          )
          .limit(input.limit);

        return { changeLogs };
      }),

    updateKiloClawTrialEndAt: adminProcedure
      .meta({
        adminAudit: {
          kind: 'declarative',
          action: 'kiloclaw.subscription.update_trial_end',
          target: inputFieldTarget('user', 'userId'),
        },
      })
      .input(UpdateKiloClawTrialEndAtSchema)
      .mutation(async ({ input, ctx }) => {
        addAdminAuditMetadata({ subscriptionId: input.subscriptionId });
        const user = await db.query.kilocode_users.findFirst({
          columns: { id: true },
          where: eq(kilocode_users.id, input.userId),
        });

        if (!user) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
        }

        let isReset = false;

        await db.transaction(async tx => {
          const subscription = await lockMutableKiloClawSubscription({
            tx,
            userId: input.userId,
            subscriptionId: input.subscriptionId,
            notFoundCode: 'BAD_REQUEST',
            notFoundMessage: 'No KiloClaw subscription found for this user',
          });

          if (subscription.status !== 'trialing' && subscription.status !== 'canceled') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message:
                'Only trialing or canceled KiloClaw subscriptions can have their trial end date edited',
            });
          }

          isReset = subscription.status === 'canceled';
          const previousTrialEndsAt = subscription.trial_ends_at;
          if (isReset) {
            const [updatedSubscription] = await tx
              .update(kiloclaw_subscriptions)
              .set({
                status: 'trialing',
                plan: 'trial',
                trial_started_at: new Date().toISOString(),
                trial_ends_at: input.trial_ends_at,
                stripe_subscription_id: null,
                stripe_schedule_id: null,
                scheduled_plan: null,
                scheduled_by: null,
                cancel_at_period_end: false,
                current_period_start: null,
                current_period_end: null,
                commit_ends_at: null,
                past_due_since: null,
                suspended_at: null,
                destruction_deadline: null,
              })
              .where(
                and(
                  eq(kiloclaw_subscriptions.id, subscription.id),
                  isNull(kiloclaw_subscriptions.transferred_to_subscription_id)
                )
              )
              .returning();

            if (!updatedSubscription) {
              throw new TRPCError({
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to reset KiloClaw subscription trial',
              });
            }

            await insertKiloClawSubscriptionChangeLog(tx, {
              subscriptionId: subscription.id,
              actor: adminSubscriptionActor(ctx.user),
              action: 'reactivated',
              reason: 'admin_reset_trial',
              before: subscription,
              after: updatedSubscription,
            });

            // Clear email logs so notifications can fire again for the new trial.
            // Unlike autoResumeIfSuspended (which preserves trial warnings as one-time events),
            // an admin reset creates a genuinely new trial, so trial warnings should repeat.
            const emailTypesToClearOnTrialReset = [
              'claw_trial_1d',
              'claw_trial_5d',
              'claw_suspended_trial',
              'claw_suspended_subscription',
              'claw_suspended_payment',
              'claw_destruction_warning',
              'claw_instance_destroyed',
            ];
            await tx
              .delete(kiloclaw_email_log)
              .where(
                and(
                  eq(kiloclaw_email_log.user_id, input.userId),
                  subscription.instance_id
                    ? eq(kiloclaw_email_log.instance_id, subscription.instance_id)
                    : isNull(kiloclaw_email_log.instance_id),
                  inArray(kiloclaw_email_log.email_type, emailTypesToClearOnTrialReset)
                )
              );
          } else {
            const [updatedSubscription] = await tx
              .update(kiloclaw_subscriptions)
              .set({ trial_ends_at: input.trial_ends_at })
              .where(
                and(
                  eq(kiloclaw_subscriptions.id, subscription.id),
                  isNull(kiloclaw_subscriptions.transferred_to_subscription_id)
                )
              )
              .returning();

            if (!updatedSubscription) {
              throw new TRPCError({
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to update KiloClaw trial end date',
              });
            }

            await insertKiloClawSubscriptionChangeLog(tx, {
              subscriptionId: subscription.id,
              actor: adminSubscriptionActor(ctx.user),
              action: 'admin_override',
              reason: 'admin_update_trial_end',
              before: subscription,
              after: updatedSubscription,
            });
          }

          await createKiloClawAdminAuditLog({
            action: isReset
              ? 'kiloclaw.subscription.reset_trial'
              : 'kiloclaw.subscription.update_trial_end',
            actor_id: ctx.user.id,
            actor_email: ctx.user.google_user_email,
            actor_name: ctx.user.google_user_name,
            target_user_id: input.userId,
            message: isReset
              ? `KiloClaw subscription reset from canceled to trialing, trial ends ${input.trial_ends_at}`
              : `KiloClaw trial end updated from ${previousTrialEndsAt ?? 'unset'} to ${input.trial_ends_at}`,
            metadata: {
              isReset,
              previousStatus: subscription.status,
              previousTrialEndsAt,
              newTrialEndsAt: input.trial_ends_at,
            },
            tx,
          });
        });

        // For resets, attempt to start the instance (best effort, outside transaction)
        if (isReset) {
          const [activeInstance] = await db
            .select({
              id: kiloclaw_instances.id,
              sandbox_id: kiloclaw_instances.sandbox_id,
            })
            .from(kiloclaw_instances)
            .where(
              and(
                eq(kiloclaw_instances.user_id, input.userId),
                isNull(kiloclaw_instances.organization_id),
                isNull(kiloclaw_instances.destroyed_at)
              )
            )
            .limit(1);

          if (activeInstance) {
            try {
              const client = new KiloClawInternalClient();
              const startResult = await client.start(
                input.userId,
                workerInstanceId(activeInstance),
                {
                  skipCooldown: true,
                  reason: 'admin_request',
                }
              );
              if (startResult.currentStatus === 'running') {
                await clearTrialInactivityStopAfterStart({
                  kiloUserId: input.userId,
                  instanceId: activeInstance.id,
                });
              }
            } catch {
              // Best effort — instance will be startable by the user from the dashboard
            }
          }
        }

        return successResult();
      }),

    cancelKiloClawSubscription: adminProcedure
      .meta({
        adminAudit: {
          kind: 'declarative',
          action: 'kiloclaw.subscription.admin_cancel',
          target: inputFieldTarget('user', 'userId'),
        },
      })
      .input(CancelKiloClawSubscriptionSchema)
      .mutation(async ({ input, ctx }) => {
        addAdminAuditMetadata({ subscriptionId: input.subscriptionId, mode: input.mode });
        const subscription = await db.transaction(tx =>
          lockMutableKiloClawSubscription({
            tx,
            userId: input.userId,
            subscriptionId: input.subscriptionId,
            notFoundCode: 'NOT_FOUND',
            notFoundMessage: 'Subscription not found or does not belong to this user',
          })
        );

        const previousStatus = subscription.status;
        let scheduleReleased = false;
        let scheduleIdToRelease: string | null = null;

        if (input.mode === 'period_end') {
          if (subscription.status !== 'active') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Only active subscriptions can be canceled at period end',
            });
          }
          if (subscription.cancel_at_period_end) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Subscription is already set to cancel at period end',
            });
          }

          if (subscription.stripe_subscription_id) {
            const stripeClient = await getStripeClient();
            const liveSub = await stripeClient.subscriptions.retrieve(
              subscription.stripe_subscription_id
            );
            const scheduleRef = liveSub.schedule;
            scheduleIdToRelease =
              subscription.stripe_schedule_id ??
              (scheduleRef
                ? typeof scheduleRef === 'string'
                  ? scheduleRef
                  : scheduleRef.id
                : null);

            if (scheduleIdToRelease) {
              try {
                await stripeClient.subscriptionSchedules.release(scheduleIdToRelease);
                scheduleReleased = true;
              } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                const alreadyInactive =
                  msg.includes('not active') ||
                  msg.includes('released') ||
                  msg.includes('canceled') ||
                  msg.includes('completed');
                if (!alreadyInactive) {
                  throw new TRPCError({
                    code: 'INTERNAL_SERVER_ERROR',
                    message:
                      'Unable to cancel: failed to release pending plan schedule. Please try again.',
                  });
                }
                scheduleReleased = true;
              }
            }

            await stripeClient.subscriptions.update(subscription.stripe_subscription_id, {
              cancel_at_period_end: true,
            });
          }
        } else {
          if (
            subscription.status !== 'active' &&
            subscription.status !== 'past_due' &&
            subscription.status !== 'trialing'
          ) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message:
                'Only active, past-due, or trialing subscriptions can be immediately canceled',
            });
          }

          const stripeClient = await getStripeClient();
          scheduleIdToRelease = subscription.stripe_schedule_id;
          if (scheduleIdToRelease) {
            try {
              await stripeClient.subscriptionSchedules.release(scheduleIdToRelease);
              scheduleReleased = true;
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              const alreadyInactive =
                msg.includes('not active') ||
                msg.includes('released') ||
                msg.includes('canceled') ||
                msg.includes('completed');
              if (!alreadyInactive) {
                throw new TRPCError({
                  code: 'INTERNAL_SERVER_ERROR',
                  message:
                    'Unable to cancel: failed to release pending plan schedule. Please try again.',
                });
              }
              scheduleReleased = true;
            }
          }

          if (subscription.stripe_subscription_id) {
            await stripeClient.subscriptions.cancel(subscription.stripe_subscription_id, {
              prorate: false,
              invoice_now: false,
            });
          }
        }

        const stripeMutationAttempted = Boolean(subscription.stripe_subscription_id);
        const now = new Date().toISOString();
        const reconciliationResult = await db.transaction(async tx => {
          const localSubscription = await findKiloClawSubscriptionForUpdate({
            tx,
            userId: input.userId,
            subscriptionId: input.subscriptionId,
          });
          const localStateAtReconcile = localKiloClawSubscriptionStateForAudit(localSubscription);
          const baseMetadata = {
            subscriptionId: subscription.id,
            mode: input.mode,
            previousStatus,
            stripeMutationAttempted,
            stripeSubscriptionId: subscription.stripe_subscription_id,
            scheduleReleased,
            scheduleIdToRelease,
            localStateAtReconcile,
          } satisfies Omit<KiloClawCancelAuditMetadata, 'reconciliationStatus'>;

          if (!localSubscription || localSubscription.transferred_to_subscription_id) {
            const metadata = {
              ...baseMetadata,
              reconciliationStatus: 'local_row_changed_after_stripe',
            } satisfies KiloClawCancelAuditMetadata;
            await createKiloClawAdminAuditLog({
              action: 'kiloclaw.subscription.admin_cancel',
              actor_id: ctx.user.id,
              actor_email: ctx.user.google_user_email,
              actor_name: ctx.user.google_user_name,
              target_user_id: input.userId,
              message: `Stripe cancel succeeded for KiloClaw subscription ${subscription.id}, but local row changed before reconciliation`,
              metadata,
              tx,
            });
            return { status: 'local_row_changed_after_stripe' as const };
          }

          if (input.mode === 'period_end' && localSubscription.status !== 'active') {
            const metadata = {
              ...baseMetadata,
              reconciliationStatus: 'local_row_changed_after_stripe',
            } satisfies KiloClawCancelAuditMetadata;
            await createKiloClawAdminAuditLog({
              action: 'kiloclaw.subscription.admin_cancel',
              actor_id: ctx.user.id,
              actor_email: ctx.user.google_user_email,
              actor_name: ctx.user.google_user_name,
              target_user_id: input.userId,
              message: `Stripe period-end cancel succeeded for KiloClaw subscription ${subscription.id}, but local row was no longer active during reconciliation`,
              metadata,
              tx,
            });
            return { status: 'local_row_changed_after_stripe' as const };
          }

          if (isKiloClawCancelDesiredState({ subscription: localSubscription, mode: input.mode })) {
            const metadata = {
              ...baseMetadata,
              reconciliationStatus: 'already_desired',
            } satisfies KiloClawCancelAuditMetadata;
            await createKiloClawAdminAuditLog({
              action: 'kiloclaw.subscription.admin_cancel',
              actor_id: ctx.user.id,
              actor_email: ctx.user.google_user_email,
              actor_name: ctx.user.google_user_name,
              target_user_id: input.userId,
              message: `Admin cancel reconciliation found KiloClaw subscription ${subscription.id} already in desired state`,
              metadata,
              tx,
            });
            return { status: 'already_desired' as const };
          }

          const [updatedSubscription] = await tx
            .update(kiloclaw_subscriptions)
            .set(
              input.mode === 'period_end'
                ? {
                    cancel_at_period_end: true,
                    stripe_schedule_id: null,
                    scheduled_plan: null,
                    scheduled_by: null,
                  }
                : {
                    status: 'canceled',
                    cancel_at_period_end: false,
                    pending_conversion: false,
                    stripe_schedule_id: null,
                    scheduled_plan: null,
                    scheduled_by: null,
                    current_period_end: now,
                    credit_renewal_at: now,
                    ...(localSubscription.status === 'trialing' ? { trial_ends_at: now } : {}),
                  }
            )
            .where(
              and(
                eq(kiloclaw_subscriptions.id, localSubscription.id),
                isNull(kiloclaw_subscriptions.transferred_to_subscription_id)
              )
            )
            .returning();

          if (!updatedSubscription) {
            const metadata = {
              ...baseMetadata,
              reconciliationStatus: 'local_row_changed_after_stripe',
            } satisfies KiloClawCancelAuditMetadata;
            await createKiloClawAdminAuditLog({
              action: 'kiloclaw.subscription.admin_cancel',
              actor_id: ctx.user.id,
              actor_email: ctx.user.google_user_email,
              actor_name: ctx.user.google_user_name,
              target_user_id: input.userId,
              message: `Stripe cancel succeeded for KiloClaw subscription ${subscription.id}, but local update failed during reconciliation`,
              metadata,
              tx,
            });
            return { status: 'local_row_changed_after_stripe' as const };
          }

          await insertKiloClawSubscriptionChangeLog(tx, {
            subscriptionId: subscription.id,
            actor: adminSubscriptionActor(ctx.user),
            action: 'canceled',
            reason:
              input.mode === 'period_end' ? 'admin_cancel_at_period_end' : 'admin_cancel_immediate',
            before: localSubscription,
            after: updatedSubscription,
          });

          const metadata = {
            ...baseMetadata,
            reconciliationStatus: 'updated',
          } satisfies KiloClawCancelAuditMetadata;
          await createKiloClawAdminAuditLog({
            action: 'kiloclaw.subscription.admin_cancel',
            actor_id: ctx.user.id,
            actor_email: ctx.user.google_user_email,
            actor_name: ctx.user.google_user_name,
            target_user_id: input.userId,
            message: `Admin ${input.mode === 'immediate' ? 'immediately canceled' : 'set cancel-at-period-end on'} KiloClaw subscription ${subscription.id} (status was ${previousStatus}, stripe_sub=${subscription.stripe_subscription_id ?? 'none'})`,
            metadata,
            tx,
          });
          return { status: 'updated' as const };
        });

        if (reconciliationResult.status === 'local_row_changed_after_stripe') {
          throw new TRPCError({
            code: 'CONFLICT',
            message:
              'Stripe cancellation was applied, but the local KiloClaw subscription changed before reconciliation. Review the admin audit log and current subscription row before retrying.',
          });
        }

        return successResult();
      }),

    getInvoices: adminProcedure.input(GetUserInvoicesSchema).query(async ({ input, ctx }) => {
      const invoices = await getStripeInvoices(input.stripe_customer_id);
      const [owner] = await db
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.stripe_customer_id, input.stripe_customer_id))
        .limit(1);
      // The invoices are Stripe's view of the customer; the row names the Kilo
      // user that owns the customer when one is linked, and only how many
      // invoices were returned. Never a customer id or invoice detail.
      await recordAdminAction(ctx, {
        action: 'user.invoices.view',
        target: owner ? userActionTarget(owner.id) : null,
        message: 'Viewed user Stripe invoices',
        metadata: { invoiceCount: invoices.length },
      });
      return { invoices };
    }),

    recomputeBalances: adminProcedure
      .meta({
        adminAudit: {
          kind: 'declarative',
          action: 'user.balance.recompute',
          target: inputFieldTarget('user', 'userId'),
        },
      })
      .input(z.object({ userId: z.string(), dryRun: z.boolean().default(true) }))
      .mutation(async ({ input }) => {
        addAdminAuditMetadata({ dryRun: input.dryRun });
        return assertNoError(await recomputeUserBalances(input));
      }),

    DEV_ONLY_messUpBalance: adminProcedure
      .meta({
        adminAudit: {
          kind: 'exempt',
          reason: 'development-only operator, refused outside NODE_ENV=development',
        },
      })
      .input(z.object({ userId: z.string() }))
      .mutation(async ({ input }) => {
        if (process.env.NODE_ENV !== 'development') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'This endpoint is only available in development mode',
          });
        }

        // SQL expression for random jitter ±$1 (evaluated per-row)
        const jitterSql = sql`(random() - 0.5) * 2000000`;

        await db
          .update(kilocode_users)
          .set({
            microdollars_used: sql`${kilocode_users.microdollars_used} + ${jitterSql}`,
            total_microdollars_acquired: sql`${kilocode_users.total_microdollars_acquired} + ${jitterSql}`,
          })
          .where(eq(kilocode_users.id, input.userId));

        await db
          .update(credit_transactions)
          .set({
            original_baseline_microdollars_used: sql`${credit_transactions.original_baseline_microdollars_used} + ${jitterSql}`,
            expiration_baseline_microdollars_used: sql`CASE WHEN ${credit_transactions.expiration_baseline_microdollars_used} IS NOT NULL THEN ${credit_transactions.expiration_baseline_microdollars_used} + ${jitterSql} ELSE NULL END`,
          })
          .where(
            and(
              eq(credit_transactions.kilo_user_id, input.userId),
              isNull(credit_transactions.organization_id)
            )
          );

        return { success: true };
      }),

    cancelAndRefundKiloPass: superadminProcedure
      .meta({ adminAudit: { kind: 'handler', actions: ['kilo_pass.cancel_refund'] } })
      .input(CancelAndRefundKiloPassSchema)
      .mutation(async ({ input, ctx }) => {
        setAdminAuditTarget(userActionTarget(input.userId));
        const userExists = await db.query.kilocode_users.findFirst({
          columns: { id: true },
          where: eq(kilocode_users.id, input.userId),
        });
        if (!userExists) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
        }

        // The helper writes the reason to the target user records (block reason,
        // admin note and credit transaction description); the audit rows repeat it.
        const reason = redactEmailAddressesInAuditText(input.reason);
        if (isReservedDeletionBlockReason(reason)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Block reason prefix is reserved for account deletion',
          });
        }
        // The helper creates the Stripe refund before its local transaction, so a
        // throw can leave a refund behind; the scope's failure row attributes it.
        addAdminAuditMetadata({ reason });

        const result = await cancelAndRefundKiloPassForUser({
          db,
          stripe: await getStripeClient(),
          userId: input.userId,
          reason,
          adminKiloUserId: ctx.user.id,
        });

        if (result.status === 'skipped') {
          if (result.reason.kind === 'no_subscription') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'No Kilo Pass subscription found for this user',
            });
          }
          if (result.reason.kind === 'store_managed_subscription') {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message:
                'Refund must be initiated via the App Store. The customer needs to contact Apple Support.',
            });
          }
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Kilo Pass subscription is already canceled',
          });
        }

        await recordAdminAction(ctx, {
          action: 'kilo_pass.cancel_refund',
          target: userActionTarget(input.userId),
          // `cancelled_and_refunded` is reported whenever a refund was requested,
          // even when no paid invoice or payment intent existed, so the wording
          // keys off the amount Stripe actually refunded.
          message:
            result.refundedAmountCents != null
              ? 'Cancelled Kilo Pass and refunded the latest payment'
              : 'Cancelled Kilo Pass with no refundable payment',
          metadata: {
            refundedAmountCents: result.refundedAmountCents,
            balanceResetAmountUsd: result.balanceResetAmountUsd,
            alreadyBlocked: result.alreadyBlocked,
            blockOutcome: result.blockOutcome,
            reason,
          },
        });

        return {
          success: true,
          refundedAmountCents: result.refundedAmountCents,
          balanceResetAmountUsd: result.balanceResetAmountUsd,
          alreadyBlocked: result.alreadyBlocked,
          blockOutcome: result.blockOutcome,
        };
      }),

    listPlatformAdmins: adminProcedure.query(async ({ ctx }) => {
      const admins = await db
        .select(platformAdminUserColumns)
        .from(kilocode_users)
        .where(eq(kilocode_users.is_admin, true))
        .orderBy(asc(kilocode_users.google_user_email));

      return {
        currentUserId: ctx.user.id,
        canManageAdmins: userIsSuperadmin(ctx.user),
        admins,
      };
    }),

    // Server-filtered so results only ever contain non-admin users matching an
    // exact platform-admin email and hosted-domain pair. Filtering here is a UX
    // convenience, not a security
    // boundary: setPlatformAdminAccess independently re-validates eligibility
    // against freshly locked rows before granting.
    searchPlatformAdminCandidates: superadminProcedure
      .input(SearchPlatformAdminCandidatesSchema)
      .query(async ({ input }) => {
        const escaped = input.query.replace(/[%_\\]/g, '\\$&');

        const candidates = await db
          .select(platformAdminUserColumns)
          .from(kilocode_users)
          .where(
            and(
              eq(kilocode_users.is_admin, false),
              // Case-sensitive suffix match — `like` (not `ilike`) so search
              // eligibility cannot disagree with isEligibleForPlatformAdmin.
              or(
                ...CORPORATE_EMAIL_DOMAINS.map(domain =>
                  and(
                    eq(kilocode_users.hosted_domain, domain),
                    like(kilocode_users.google_user_email, `%@${domain}`)
                  )
                )
              ),
              or(
                ilike(kilocode_users.google_user_email, `%${escaped}%`),
                ilike(kilocode_users.google_user_name, `%${escaped}%`),
                eq(kilocode_users.id, input.query)
              )
            )
          )
          // Deterministic ordering so the truncated top-20 is stable across
          // repeated identical searches regardless of DB plan/physical order.
          .orderBy(asc(kilocode_users.google_user_email), asc(kilocode_users.id))
          .limit(20);

        return candidates;
      }),

    searchKFactoryCandidates: superadminProcedure
      .input(SearchKFactoryCandidatesSchema)
      .query(async ({ input }) => {
        const escaped = input.query.replace(/[%_\\]/g, '\\$&');
        return db
          .select(platformAdminUserColumns)
          .from(kilocode_users)
          .where(
            or(
              ilike(kilocode_users.google_user_email, `%${escaped}%`),
              ilike(kilocode_users.google_user_name, `%${escaped}%`),
              eq(kilocode_users.id, input.query)
            )
          )
          .orderBy(asc(kilocode_users.google_user_email), asc(kilocode_users.id))
          .limit(20);
      }),

    setKFactoryAccess: superadminProcedure
      .meta({ adminAudit: { kind: 'handler', actions: ['admin.kfactory_access.set'] } })
      .input(SetKFactoryAccessSchema)
      .mutation(async ({ input, ctx }) => {
        setAdminAuditTarget(userActionTarget(input.userId));
        const actorId = ctx.user.id;
        const targetId = input.userId;
        const outcome = await withWebAuthorityWriter(async tx => {
          const lockIds = [...new Set([actorId, targetId])].sort();
          const lockedRows = await tx
            .select()
            .from(kilocode_users)
            .where(inArray(kilocode_users.id, lockIds))
            .orderBy(asc(kilocode_users.id))
            .for('update');

          const actor = lockedRows.find(row => row.id === actorId);
          const target = lockedRows.find(row => row.id === targetId);

          if (!actor || isBlockedAccount(actor) || !userIsSuperadmin(actor)) {
            throw new TRPCError({ code: 'FORBIDDEN', message: 'Superadmin access required' });
          }
          if (!target) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Target user not found' });
          }

          const previous = {
            canAccessFactory: target.can_access_factory,
          };
          if (target.can_access_factory === input.canAccessFactory) {
            return {
              changed: false as const,
              user: toPlatformAdminUser(target),
              previous,
              revokedDeviceSessionIds: [] as string[],
            };
          }

          await enqueueUserAuthority(
            tx,
            target.id,
            {
              kind: 'end-browser-sessions',
              body: { actor: `admin:${actor.id}`, reason: 'staff_signout' },
            },
            {
              kind: 'revoke-api-credentials',
              body: { actor: `admin:${actor.id}`, reason: 'staff_api_reset' },
            }
          );

          const [updatedTarget] = await tx
            .update(kilocode_users)
            .set({
              can_access_factory: input.canAccessFactory,
              web_session_pepper: crypto.randomUUID(),
              api_token_pepper: crypto.randomUUID(),
            })
            .where(eq(kilocode_users.id, target.id))
            .returning();

          if (!updatedTarget) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to update target user',
            });
          }

          const revokedDeviceSessionIds = await revokeUserSessions(tx, target.id, {
            stepUp: 'permission_change',
            deviceSession: 'staff_pepper_rotation',
          });

          await tx.insert(user_admin_notes).values({
            kilo_user_id: target.id,
            admin_kilo_user_id: actor.id,
            note_content: input.canAccessFactory
              ? 'Granted KFactory access.'
              : 'Revoked KFactory access.',
          });

          return {
            changed: true as const,
            user: toPlatformAdminUser(updatedTarget),
            previous,
            revokedDeviceSessionIds,
          };
        });

        if (outcome.changed && outcome.revokedDeviceSessionIds.length > 0) {
          for (const sessionId of outcome.revokedDeviceSessionIds) {
            invalidateDeviceSession(sessionId);
          }
          await scheduleDeviceSessionRealtimeClose({ kiloUserId: targetId });
        }

        await recordAdminAction(ctx, {
          action: 'admin.kfactory_access.set',
          target: userActionTarget(targetId),
          message: !outcome.changed
            ? 'KFactory access already as requested'
            : input.canAccessFactory
              ? 'Granted KFactory access'
              : 'Revoked KFactory access',
          metadata: outcome.changed
            ? { canAccessFactory: input.canAccessFactory, previous: outcome.previous }
            : { canAccessFactory: input.canAccessFactory, changed: false },
        });

        return { changed: outcome.changed, user: outcome.user };
      }),

    setPlatformAdminAccess: superadminProcedure
      .meta({ adminAudit: { kind: 'handler', actions: ['admin.platform_access.set'] } })
      .input(SetPlatformAdminAccessSchema)
      .mutation(async ({ input, ctx }) => {
        setAdminAuditTarget(userActionTarget(input.userId));
        const actorId = ctx.user.id;
        const targetId = input.userId;

        if (!input.isAdmin && actorId === targetId) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'You cannot revoke your own platform admin access.',
          });
        }

        const updateAccess = async (serializeSuperadminRemoval: boolean) =>
          withWebAuthorityWriter(async tx => {
            if (serializeSuperadminRemoval) {
              await lockSuperadminMembership(tx);
            }

            // Deterministic lock ordering (by ID) avoids deadlocks when two
            // admins concurrently act on each other in opposite directions.
            const lockIds = [...new Set([actorId, targetId])].sort();
            const lockedRows = await tx
              .select()
              .from(kilocode_users)
              .where(inArray(kilocode_users.id, lockIds))
              .orderBy(asc(kilocode_users.id))
              .for('update');

            const actor = lockedRows.find(row => row.id === actorId);
            const target = lockedRows.find(row => row.id === targetId);

            if (!actor || isBlockedAccount(actor) || !userIsSuperadmin(actor)) {
              throw new TRPCError({ code: 'FORBIDDEN', message: 'Superadmin access required' });
            }

            if (!target) {
              throw new TRPCError({ code: 'NOT_FOUND', message: 'Target user not found' });
            }

            // An ordinary-admin revoke needs no global lock. If the locked row
            // shows that this operation would reduce superadmin membership,
            // release the row locks and retry under the membership lock.
            if (!input.isAdmin && target.is_super_admin && !serializeSuperadminRemoval) {
              return { retryWithMembershipLock: true as const };
            }

            // No-op: the target already has the requested state. Return early
            // without rotating the session pepper or inserting a duplicate note.
            if (target.is_admin === input.isAdmin) {
              return {
                retryWithMembershipLock: false as const,
                result: { changed: false as const, user: toPlatformAdminUser(target) },
              };
            }

            if (input.isAdmin) {
              if (!isEligibleForPlatformAdmin(target.google_user_email, target.hosted_domain)) {
                throw new TRPCError({
                  code: 'FORBIDDEN',
                  message: 'Target user is not eligible for platform admin access.',
                });
              }
            } else {
              await assertNotLastUnblockedSuperadmin(tx, target);
            }

            const [updatedTarget] = await tx
              .update(kilocode_users)
              .set(
                input.isAdmin
                  ? {
                      is_admin: true,
                      web_session_pepper: crypto.randomUUID(),
                      api_token_pepper: crypto.randomUUID(),
                    }
                  : {
                      is_admin: false,
                      is_super_admin: false,
                      can_view_sessions: false,
                      can_manage_credits: false,
                      can_export_api_request_logs: false,
                      can_use_internal_read_proxy: false,
                      web_session_pepper: crypto.randomUUID(),
                      api_token_pepper: crypto.randomUUID(),
                    }
              )
              .where(eq(kilocode_users.id, target.id))
              .returning();

            if (!updatedTarget) {
              throw new TRPCError({
                code: 'INTERNAL_SERVER_ERROR',
                message: 'Failed to update target user',
              });
            }

            let revokedReadProxyRow: ReadProxyRevocationRow | undefined;
            if (!input.isAdmin) {
              await revokeOpenSupportGrants(tx, {
                actorKiloUserId: target.id,
                reason: 'platform admin access revoked',
                performedByKiloUserId: actor.id,
              });
              const revoked = await revokeInternalReadProxyForSubjects(
                tx,
                [target.id],
                'admin_demoted',
                {
                  unconditional: true,
                }
              );
              const inserted = revoked[0];
              if (inserted) {
                revokedReadProxyRow = {
                  id: inserted.operationId,
                  user_id: inserted.userId,
                  target_generation: inserted.generation,
                  reason: 'admin_demoted',
                };
              }
            }
            // The session pepper and API pepper rotated above, so every step-up
            // proof bound to the old credentials is no longer usable, and the
            // local device sessions minted under them are evicted with it.
            const revokedDeviceSessionIds = await revokeUserSessions(tx, target.id, {
              stepUp: 'role_change',
              deviceSession: 'staff_pepper_rotation',
            });
            await enqueueUserAuthority(
              tx,
              target.id,
              {
                kind: 'end-browser-sessions',
                body: { actor: `admin:${actor.id}`, reason: 'staff_signout' },
              },
              {
                kind: 'revoke-api-credentials',
                body: { actor: `admin:${actor.id}`, reason: 'staff_api_reset' },
              }
            );

            await tx.insert(user_admin_notes).values({
              kilo_user_id: target.id,
              admin_kilo_user_id: actor.id,
              note_content: input.isAdmin
                ? 'Granted platform admin access.'
                : 'Revoked platform admin access.',
            });

            return {
              retryWithMembershipLock: false as const,
              result: { changed: true as const, user: toPlatformAdminUser(updatedTarget) },
              previous: adminRoleSnapshot(target),
              revokedReadProxyRow,
              revokedDeviceSessionIds,
            };
          });

        let attempt = await updateAccess(false);
        if (attempt.retryWithMembershipLock) {
          attempt = await updateAccess(true);
        }
        if (attempt.retryWithMembershipLock) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to serialize superadmin revocation',
          });
        }
        const revokedRow =
          'revokedReadProxyRow' in attempt ? attempt.revokedReadProxyRow : undefined;
        const attemptRevokedSessions =
          'revokedDeviceSessionIds' in attempt ? (attempt.revokedDeviceSessionIds ?? []) : [];
        if (attempt.result.changed && attemptRevokedSessions.length > 0) {
          for (const sessionId of attemptRevokedSessions) {
            invalidateDeviceSession(sessionId);
          }
          await scheduleDeviceSessionRealtimeClose({ kiloUserId: targetId });
        }
        if (attempt.result.changed && revokedRow) {
          try {
            after(async () => {
              await deliverReadProxyRevocationRow(revokedRow, {
                deadlineMs: Date.now() + 8_000,
              }).catch(() => undefined);
            });
          } catch {
            // Outside a Next.js request scope (e.g. direct tRPC caller in tests); recurring cron drains outbox.
          }
        }
        // user_admin_notes can be deleted by any admin, so the audit row is the
        // durable record of role changes.
        await recordAdminAction(ctx, {
          action: 'admin.platform_access.set',
          target: userActionTarget(targetId),
          message: !attempt.result.changed
            ? 'Platform admin access already as requested'
            : input.isAdmin
              ? 'Granted platform admin access'
              : 'Revoked platform admin access',
          metadata:
            'previous' in attempt
              ? { isAdmin: input.isAdmin, previous: attempt.previous }
              : { isAdmin: input.isAdmin, changed: false },
        });
        return attempt.result;
      }),

    setAdminPermissions: superadminProcedure
      .meta({ adminAudit: { kind: 'handler', actions: ['admin.permissions.set'] } })
      .input(SetAdminPermissionsSchema)
      .mutation(async ({ input, ctx }) => {
        setAdminAuditTarget(userActionTarget(input.userId));
        const actorId = ctx.user.id;
        const targetId = input.userId;

        if (actorId === targetId && input.permissions.isSuperadmin !== undefined) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Another superadmin must change your superadmin access.',
          });
        }

        const outcome = await withWebAuthorityWriter(async tx => {
          if (input.permissions.isSuperadmin !== undefined) {
            await lockSuperadminMembership(tx);
          }

          const lockIds = [...new Set([actorId, targetId])].sort();
          const lockedRows = await tx
            .select()
            .from(kilocode_users)
            .where(inArray(kilocode_users.id, lockIds))
            .orderBy(asc(kilocode_users.id))
            .for('update');

          const actor = lockedRows.find(row => row.id === actorId);
          const target = lockedRows.find(row => row.id === targetId);

          if (!actor || isBlockedAccount(actor) || !userIsSuperadmin(actor)) {
            throw new TRPCError({ code: 'FORBIDDEN', message: 'Superadmin access required' });
          }
          if (!target) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Target user not found' });
          }
          if (!target.is_admin) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Target user must be a platform admin.',
            });
          }

          const changes = {
            ...(input.permissions.isSuperadmin !== undefined &&
              input.permissions.isSuperadmin !== target.is_super_admin && {
                is_super_admin: input.permissions.isSuperadmin,
              }),
            ...(input.permissions.canViewSessions !== undefined &&
              input.permissions.canViewSessions !== target.can_view_sessions && {
                can_view_sessions: input.permissions.canViewSessions,
              }),
            ...(input.permissions.canManageCredits !== undefined &&
              input.permissions.canManageCredits !== target.can_manage_credits && {
                can_manage_credits: input.permissions.canManageCredits,
              }),
            ...(input.permissions.canExportApiRequestLogs !== undefined &&
              input.permissions.canExportApiRequestLogs !== target.can_export_api_request_logs && {
                can_export_api_request_logs: input.permissions.canExportApiRequestLogs,
              }),
            ...(input.permissions.canUseInternalReadProxy !== undefined &&
              input.permissions.canUseInternalReadProxy !== target.can_use_internal_read_proxy && {
                can_use_internal_read_proxy: input.permissions.canUseInternalReadProxy,
              }),
            ...(input.permissions.canAccessFactory !== undefined &&
              input.permissions.canAccessFactory !== target.can_access_factory && {
                can_access_factory: input.permissions.canAccessFactory,
              }),
          };

          if (Object.keys(changes).length === 0) {
            return {
              result: { changed: false as const, user: toPlatformAdminUser(target) },
              audit: null,
              revokedReadProxyRow: undefined,
            };
          }

          if (changes.is_super_admin === false) {
            await assertNotLastUnblockedSuperadmin(tx, target);
          }

          // The direct revocation and the authority enqueue run BEFORE the
          // user update flips `can_use_internal_read_proxy`: the enqueue's
          // read-proxy bump judges the pre-change entitlement, so granting
          // proxy access enqueues no revocation (and bumps no generation),
          // while revoking still bumps exactly once via the direct call
          // (the enqueue's own bump then dedupes on this transaction).
          let revokedReadProxyRow: ReadProxyRevocationRow | undefined;
          if (changes.can_use_internal_read_proxy === false) {
            const revoked = await revokeInternalReadProxyForSubjects(
              tx,
              [target.id],
              'permission_revoked',
              {
                unconditional: true,
              }
            );
            const inserted = revoked[0];
            if (inserted) {
              revokedReadProxyRow = {
                id: inserted.operationId,
                user_id: inserted.userId,
                target_generation: inserted.generation,
                reason: 'permission_revoked',
              };
            }
          }
          await enqueueUserAuthority(
            tx,
            target.id,
            {
              kind: 'end-browser-sessions',
              body: { actor: `admin:${ctx.user.id}`, reason: 'staff_signout' },
            },
            {
              kind: 'revoke-api-credentials',
              body: { actor: `admin:${ctx.user.id}`, reason: 'staff_api_reset' },
            }
          );

          const [updatedTarget] = await tx
            .update(kilocode_users)
            .set({
              ...changes,
              web_session_pepper: crypto.randomUUID(),
              api_token_pepper: crypto.randomUUID(),
            })
            .where(eq(kilocode_users.id, target.id))
            .returning();

          if (!updatedTarget) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to update target user',
            });
          }

          // An emergency grant is self-issued super-admin authority, so it ends with the role.
          if (changes.is_super_admin === false) {
            await revokeOpenSupportGrants(tx, {
              actorKiloUserId: target.id,
              reason: 'superadmin access revoked',
              performedByKiloUserId: actor.id,
              grantKind: 'emergency',
            });
          }
          const revokedDeviceSessionIds = await revokeUserSessions(tx, target.id, {
            stepUp: 'permission_change',
            deviceSession: 'staff_pepper_rotation',
          });
          const notes = [
            changes.is_super_admin !== undefined &&
              (changes.is_super_admin
                ? 'Granted superadmin access.'
                : 'Revoked superadmin access.'),
            changes.can_view_sessions !== undefined &&
              (changes.can_view_sessions
                ? 'Granted session viewer access.'
                : 'Revoked session viewer access.'),
            changes.can_manage_credits !== undefined &&
              (changes.can_manage_credits
                ? 'Granted credit manager access.'
                : 'Revoked credit manager access.'),
            changes.can_export_api_request_logs !== undefined &&
              (changes.can_export_api_request_logs
                ? 'Granted API request log export access.'
                : 'Revoked API request log export access.'),
            changes.can_use_internal_read_proxy !== undefined &&
              (changes.can_use_internal_read_proxy
                ? 'Granted internal read proxy access.'
                : 'Revoked internal read proxy access.'),
            changes.can_access_factory !== undefined &&
              (changes.can_access_factory
                ? 'Granted KFactory access.'
                : 'Revoked KFactory access.'),
          ].filter((note): note is string => typeof note === 'string');

          await tx.insert(user_admin_notes).values(
            notes.map(note_content => ({
              kilo_user_id: target.id,
              admin_kilo_user_id: actor.id,
              note_content,
            }))
          );

          return {
            result: { changed: true as const, user: toPlatformAdminUser(updatedTarget) },
            audit: { notes, changes, previous: adminRoleSnapshot(target) },
            revokedReadProxyRow,
            revokedDeviceSessionIds,
          };
        });
        const outcomeRevokedSessions =
          'revokedDeviceSessionIds' in outcome ? (outcome.revokedDeviceSessionIds ?? []) : [];
        if (outcome.result.changed && outcomeRevokedSessions.length > 0) {
          for (const sessionId of outcomeRevokedSessions) {
            invalidateDeviceSession(sessionId);
          }
          await scheduleDeviceSessionRealtimeClose({ kiloUserId: targetId });
        }
        const revokedRow = outcome.revokedReadProxyRow;
        if (
          outcome.result.changed &&
          outcome.audit?.changes.can_use_internal_read_proxy === false &&
          revokedRow
        ) {
          try {
            after(async () => {
              await deliverReadProxyRevocationRow(revokedRow, {
                deadlineMs: Date.now() + 8_000,
              }).catch(() => undefined);
            });
          } catch {
            // Outside a Next.js request scope (e.g. direct tRPC caller in tests); recurring cron drains outbox.
          }
        }
        await recordAdminAction(ctx, {
          action: 'admin.permissions.set',
          target: userActionTarget(targetId),
          message: outcome.audit ? outcome.audit.notes.join(' ') : 'Admin permissions unchanged',
          metadata: outcome.audit
            ? { changes: outcome.audit.changes, previous: outcome.audit.previous }
            : { changed: false },
        });
        return outcome.result;
      }),
  }),

  enrichmentData: createTRPCRouter({
    upsert: adminProcedure
      .meta({
        adminAudit: {
          kind: 'declarative',
          action: 'user.enrichment_data.upsert',
          target: inputFieldTarget('user', 'user_id'),
        },
      })
      .input(UpsertEnrichmentDataSchema)
      .mutation(async ({ input }) => {
        const { user_id, github_enrichment_data, linkedin_enrichment_data, clay_enrichment_data } =
          input;

        const user = await db.query.kilocode_users.findFirst({
          where: eq(kilocode_users.id, user_id),
        });

        if (!user) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'User not found',
          });
        }

        const existingData = await db.query.enrichment_data.findFirst({
          where: eq(enrichment_data.user_id, user_id),
        });

        const updateData: {
          github_enrichment_data?: unknown;
          linkedin_enrichment_data?: unknown;
          clay_enrichment_data?: unknown;
        } = {};

        if (github_enrichment_data !== undefined) {
          updateData.github_enrichment_data = github_enrichment_data;
        }
        if (linkedin_enrichment_data !== undefined) {
          updateData.linkedin_enrichment_data = linkedin_enrichment_data;
        }
        if (clay_enrichment_data !== undefined) {
          updateData.clay_enrichment_data = clay_enrichment_data;
        }

        let result;

        if (existingData) {
          const updated = await db
            .update(enrichment_data)
            .set(updateData)
            .where(eq(enrichment_data.user_id, user_id))
            .returning();

          result = updated[0];
        } else {
          const inserted = await db
            .insert(enrichment_data)
            .values({
              user_id,
              github_enrichment_data: github_enrichment_data ?? null,
              linkedin_enrichment_data: linkedin_enrichment_data ?? null,
              clay_enrichment_data: clay_enrichment_data ?? null,
            })
            .returning();

          result = inserted[0];
        }

        return successResult({ data: result });
      }),
  }),

  modelStats: createTRPCRouter({
    list: adminProcedure.input(ModelStatsListSchema).query(async ({ input }) => {
      const { page, limit, sortBy, sortOrder, search, isActive } = input;
      const offset = (page - 1) * limit;

      const conditions = [];

      if (search) {
        const escapedSearch = escapeLikePattern(search);
        conditions.push(
          or(
            ilike(modelStats.name, `%${escapedSearch}%`),
            ilike(modelStats.openrouterId, `%${escapedSearch}%`),
            ilike(modelStats.slug, `%${escapedSearch}%`)
          )
        );
      }

      if (isActive === 'true') {
        conditions.push(eq(modelStats.isActive, true));
      } else if (isActive === 'false') {
        conditions.push(eq(modelStats.isActive, false));
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const sortByMap = {
        name: modelStats.name,
        openrouterId: modelStats.openrouterId,
        createdAt: modelStats.createdAt,
        isActive: modelStats.isActive,
      };

      const orderByColumn = sortByMap[sortBy];
      const orderFn = sortOrder === 'asc' ? asc : desc;

      const results = await db
        .select({
          id: modelStats.id,
          isActive: modelStats.isActive,
          isFeatured: modelStats.isFeatured,
          isStealth: modelStats.isStealth,
          openrouterId: modelStats.openrouterId,
          slug: modelStats.slug,
          aaSlug: modelStats.aaSlug,
          name: modelStats.name,
          description: modelStats.description,
          modelCreator: modelStats.modelCreator,
          creatorSlug: modelStats.creatorSlug,
          releaseDate: modelStats.releaseDate,
          priceInput: modelStats.priceInput,
          priceOutput: modelStats.priceOutput,
          codingIndex: modelStats.codingIndex,
          speedTokensPerSec: modelStats.speedTokensPerSec,
          contextLength: modelStats.contextLength,
          maxOutputTokens: modelStats.maxOutputTokens,
          inputModalities: modelStats.inputModalities,
          openrouterData: modelStats.openrouterData,
          benchmarks: modelStats.benchmarks,
          chartData: modelStats.chartData,
          createdAt: modelStats.createdAt,
          updatedAt: modelStats.updatedAt,
          total: sql<number>`count(*) OVER()::int`.as('total'),
          mostRecentUpdate: sql<string>`MAX(${modelStats.updatedAt}) OVER()`.as(
            'most_recent_update'
          ),
        })
        .from(modelStats)
        .where(whereClause)
        .orderBy(orderFn(orderByColumn))
        .limit(limit)
        .offset(offset);

      const total = results[0]?.total || 0;
      const lastUpdated = results[0]?.mostRecentUpdate || null;

      return {
        models: results.map(({ total: _, mostRecentUpdate: __, ...model }) => model),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
        lastUpdated,
      };
    }),

    create: adminProcedure
      .meta({ adminAudit: { kind: 'declarative', action: 'model_stats.create' } })
      .input(CreateModelSchema)
      .mutation(async ({ input }) => {
        const [newModel] = await db
          .insert(modelStats)
          .values({
            openrouterId: input.openrouterId,
            name: input.name,
            slug: input.slug || null,
            aaSlug: input.aaSlug || null,
            isActive: input.isActive,
            openrouterData: sql`'{}'::jsonb`,
          })
          .returning();

        if (newModel) setAdminAuditTarget({ type: 'model', id: newModel.id });
        invalidateAndRevalidateModelStats();

        return newModel;
      }),

    update: adminProcedure
      .meta({
        adminAudit: {
          kind: 'declarative',
          action: 'model_stats.update',
          target: inputFieldTarget('model', 'id'),
        },
      })
      .input(UpdateModelSchema)
      .mutation(async ({ input }) => {
        const { id, ...data } = input;

        const [updatedModel] = await db
          .update(modelStats)
          .set(data)
          .where(eq(modelStats.id, id))
          .returning();

        if (!updatedModel) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Model not found',
          });
        }

        invalidateAndRevalidateModelStats();

        return updatedModel;
      }),

    triggerSync: adminProcedure
      .meta({ adminAudit: { kind: 'declarative', action: 'model_stats.sync.trigger' } })
      .mutation(async (): Promise<SyncResponse> => {
        const cronUrl = `${APP_URL}/api/cron/sync-model-stats`;
        const response = await fetch(cronUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${await readServerSecret('CRON_SECRET')}`,
          },
        });

        if (!response.ok) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to trigger stats update',
          });
        }

        const text = await response.text();
        const parsed = parseJsonSafe(text);
        return SyncResponseSchema.parse(parsed);
      }),

    bustCache: adminProcedure
      .meta({ adminAudit: { kind: 'declarative', action: 'model_stats.cache.bust' } })
      .mutation(() => {
        invalidateAndRevalidateModelStats();
        return { success: true, message: 'Cache busted successfully' };
      }),
  }),

  syncProviders: createTRPCRouter({
    getManualSyncEnabled: adminProcedure.query(() => isManualProviderSyncEnabled()),
    triggerSync: adminProcedure
      .meta({ adminAudit: { kind: 'declarative', action: 'providers.sync.trigger' } })
      .mutation(async () => {
        if (!isManualProviderSyncEnabled()) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Manual provider sync is disabled in production; the cron handles syncing.',
          });
        }
        const result = await syncAndStoreProviders();
        return result;
      }),
    triggerDirectByokSync: adminProcedure
      .meta({ adminAudit: { kind: 'declarative', action: 'providers.direct_byok_sync.trigger' } })
      .mutation(async () => {
        if (!isManualProviderSyncEnabled()) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Manual provider sync is disabled in production; the cron handles syncing.',
          });
        }
        return syncAndStoreDirectByokProviders();
      }),
    triggerMetadataCacheRefresh: adminProcedure
      .meta({ adminAudit: { kind: 'declarative', action: 'providers.metadata_cache.refresh' } })
      .mutation(async () => {
        if (!isManualProviderSyncEnabled()) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Manual provider sync is disabled in production; the cron handles syncing.',
          });
        }
        return refreshMetadataCache();
      }),
    getLastSync: adminProcedure.query(async () => {
      const now = new Date();
      const [[latest], [syncState], [metadataCache], staleMetadataSources] = await Promise.all([
        db
          .select({ data: modelsByProvider.data })
          .from(modelsByProvider)
          .orderBy(desc(modelsByProvider.id))
          .limit(1),
        db
          .select({
            lastCompletedAt: ai_gateway_sync_providers_state.last_completed_at,
            directByokLastCompletedAt:
              ai_gateway_sync_providers_state.direct_byok_last_completed_at,
          })
          .from(ai_gateway_sync_providers_state)
          .where(eq(ai_gateway_sync_providers_state.id, 1))
          .limit(1),
        db
          .select({
            newestUpdatedAt: max(ai_gateway_metadata_cache.updated_at),
            oldestUpdatedAt: min(ai_gateway_metadata_cache.updated_at),
          })
          .from(ai_gateway_metadata_cache),
        findStaleMetadataCacheSources(now, MAX_LISTED_STALE_METADATA_SOURCES),
      ]);
      const completedAt = parseIsoTimestamp(syncState?.lastCompletedAt ?? null);
      const directByokCompletedAt = parseIsoTimestamp(syncState?.directByokLastCompletedAt ?? null);
      const metadataCacheNewestUpdatedAt = parseIsoTimestamp(
        metadataCache?.newestUpdatedAt ?? null
      );
      const metadataCacheOldestUpdatedAt = parseIsoTimestamp(
        metadataCache?.oldestUpdatedAt ?? null
      );
      return {
        completed_at: completedAt?.toISOString() ?? null,
        completed_stale: isSyncStale(completedAt, now),
        direct_byok_completed_at: directByokCompletedAt?.toISOString() ?? null,
        direct_byok_completed_stale: isSyncStale(directByokCompletedAt, now),
        metadata_cache_newest_updated_at: metadataCacheNewestUpdatedAt?.toISOString() ?? null,
        metadata_cache_newest_updated_stale: isSyncStale(metadataCacheNewestUpdatedAt, now),
        metadata_cache_oldest_updated_at: metadataCacheOldestUpdatedAt?.toISOString() ?? null,
        metadata_cache_stale_source_count: staleMetadataSources.count,
        metadata_cache_stale_oldest_updated_at:
          staleMetadataSources.oldestUpdatedAt?.toISOString() ?? null,
        metadata_cache_stale_sources: staleMetadataSources.sources.map(source => ({
          url: source.url,
          updated_at: source.updatedAt?.toISOString() ?? null,
        })),
        total_providers: latest?.data.total_providers ?? null,
        total_models: latest?.data.total_models ?? null,
      };
    }),
  }),

  apiRequestLog: createTRPCRouter({
    checkAccess: apiRequestLogExporterProcedure.query(() => ({ ok: true as const })),
  }),

  alerting: adminAlertingRouter,

  featureInterest: adminFeatureInterestRouter,

  codeReviews: adminCodeReviewsRouter,

  cloudAgentNext: adminCloudAgentNextRouter,

  sessionTraces: createTRPCRouter({
    resolveCloudAgentSession: sessionViewerProcedure
      .input(
        z.object({
          cloud_agent_session_id: z
            .string()
            .refine(
              s => CLOUD_AGENT_SESSION_PREFIXES.some(prefix => s.startsWith(prefix)),
              'Invalid cloud agent session ID'
            ),
        })
      )
      .query(async ({ input }) => {
        // Check v2 first so a legacy v1 row cannot shadow a v2 cloud agent session.
        const [v2] = await db
          .select({ session_id: cli_sessions_v2.session_id })
          .from(cli_sessions_v2)
          .where(eq(cli_sessions_v2.cloud_agent_session_id, input.cloud_agent_session_id))
          .limit(1);

        if (v2) {
          return { session_id: v2.session_id };
        }

        // Then check legacy v1
        const [v1] = await db
          .select({ session_id: cliSessions.session_id })
          .from(cliSessions)
          .where(eq(cliSessions.cloud_agent_session_id, input.cloud_agent_session_id))
          .limit(1);

        if (v1) {
          return { session_id: v1.session_id };
        }

        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No CLI session found for this cloud agent session ID',
        });
      }),

    get: sessionViewerProcedure
      .input(z.object({ session_id: sessionIdSchema }))
      .query(async ({ input }) => {
        if (isNewSession(input.session_id)) {
          // V2 session — query cli_sessions_v2. The generated briefing and live summary quote
          // the conversation, whose reads are audited content views, so metadata leaves them out.
          const {
            briefing_excerpt: _briefingExcerpt,
            live_summary: _liveSummary,
            ...metadataColumns
          } = getTableColumns(cli_sessions_v2);
          const [session] = await db
            .select(metadataColumns)
            .from(cli_sessions_v2)
            .where(eq(cli_sessions_v2.session_id, input.session_id))
            .limit(1);

          if (!session) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Session not found',
            });
          }

          const user = await findUserById(session.kilo_user_id);

          return {
            ...session,
            // Fields that don't exist in v2 — null them out so the UI can handle both shapes
            last_mode: null,
            last_model: null,
            user: user
              ? {
                  id: user.id,
                  email: user.google_user_email,
                  name: user.google_user_name,
                  image: user.google_user_image_url,
                }
              : null,
          };
        }

        // V1 session — original logic
        const [session] = await db
          .select()
          .from(cliSessions)
          .where(eq(cliSessions.session_id, input.session_id))
          .limit(1);

        if (!session) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Session not found',
          });
        }

        const user = await findUserById(session.kilo_user_id);

        return {
          ...session,
          // V1 doesn't have git_branch or per-session cost — null them out for a consistent shape
          git_branch: null,
          total_cost_microdollars: null,
          user: user
            ? {
                id: user.id,
                email: user.google_user_email,
                name: user.google_user_name,
                image: user.google_user_image_url,
              }
            : null,
        };
      }),

    getContainerInfo: sessionViewerProcedure
      .input(z.object({ session_id: sessionIdSchema }))
      .query(({ input }) => getSessionContainerInfo(input.session_id)),

    getContainerMetrics: sessionViewerProcedure
      .input(z.object({ session_id: sessionIdSchema }))
      .query(async ({ input }) => {
        try {
          const info = await getSessionContainerInfo(input.session_id);
          const metrics = info
            ? await getSessionContainerMetricsForInfo(info)
            : { available: false as const, reason: 'not_cloud_agent_session' as const };
          return { info, metrics };
        } catch (error) {
          if (error instanceof ContainerMetricsAnalyticsError) {
            const preconditionCodes = new Set([
              'missing_config',
              'dataset_unavailable',
              'fields_unavailable',
              'request_limit_exceeded',
            ]);
            throw new TRPCError({
              code: preconditionCodes.has(error.code) ? 'PRECONDITION_FAILED' : 'BAD_GATEWAY',
              message: error.message,
            });
          }
          throw error;
        }
      }),

    getMessages: sessionViewerProcedure
      .input(z.object({ session_id: sessionIdSchema, reason: sessionViewReasonSchema }))
      .query(async ({ input, ctx }) => {
        if (isNewSession(input.session_id)) {
          // The workspace manifest is the authority on a hosted chat's owner and tenant; the
          // manifest-first read keeps the retired row from choosing the transcript's tenant and
          // source while both exist. The retired row is only the transition fallback.
          const [placement] = await db
            .select({
              userId: cloud_agent_worktrees.kilo_user_id,
              organizationId: cloud_agent_worktrees.organization_id,
              sessionManifest: cloud_agent_worktrees.session_manifest,
            })
            .from(cloud_agent_worktrees)
            .where(
              and(
                isNull(cloud_agent_worktrees.deletion_started_at),
                isNull(cloud_agent_worktrees.deletion_completed_at),
                manifestContainsSessionValue('sessionId', input.session_id)
              )
            )
            .limit(1);
          const placementEntry =
            placement === undefined
              ? undefined
              : readWorktreeSessionManifest(placement.sessionManifest).find(
                  candidate => candidate.sessionId === input.session_id
                );
          let session:
            | {
                sessionId: string;
                userId: string;
                organizationId: string | null;
                version: number;
                cloudAgentSessionId: string | null;
              }
            | undefined;
          if (placement !== undefined && placementEntry !== undefined) {
            session = {
              sessionId: input.session_id,
              userId: placement.userId,
              organizationId: placement.organizationId,
              version: CLI_SESSION_VERSION_BY_RUNTIME_HARNESS.kilo2,
              cloudAgentSessionId: placementEntry.cloudAgentSessionId,
            };
          } else {
            const [legacy] = await db
              .select({
                sessionId: cli_sessions_v2.session_id,
                userId: cli_sessions_v2.kilo_user_id,
                organizationId: cli_sessions_v2.organization_id,
                version: cli_sessions_v2.version,
                cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
              })
              .from(cli_sessions_v2)
              .where(eq(cli_sessions_v2.session_id, input.session_id))
              .limit(1);
            session = legacy;
          }

          if (!session) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Session not found',
            });
          }

          await recordSessionContentView(ctx, 'cloud_agent_session.messages.view', {
            sessionId: session.sessionId,
            ownerKiloUserId: session.userId,
            reason: input.reason,
          });

          const read = await readSessionTranscriptForDisplay(session);

          for (const failure of read.failures) {
            if (failure.source === 'transcript') {
              console.error('[SessionTraces] Failed to fetch v2 session snapshot', {
                sessionId: input.session_id,
                error: failure.error,
              });
            } else if (failure.source === 'cloud-agent') {
              console.error('[SessionTraces] Failed to fetch Cloud Agent session history', {
                sessionId: input.session_id,
                error: failure.error,
              });
            } else {
              console.error('[SessionTraces] Failed to fetch v2 session history', {
                event: 'admin_session_trace_ingest_history_failed',
                sessionId: input.session_id,
                error: failure.error,
              });
            }
          }

          if (read.messages.length > 0) {
            return {
              messages: read.messages,
              ...(read.incompleteMessageCount > 0
                ? { incompleteMessageCount: read.incompleteMessageCount }
                : {}),
              format: 'v2' as const,
            };
          }

          if (read.incompleteMessageCount > 0) {
            return {
              messages: [],
              incompleteMessageCount: read.incompleteMessageCount,
              format: 'v2' as const,
            };
          }

          if (read.failures.length > 0) {
            throw new TRPCError({
              code: 'BAD_GATEWAY',
              message: `Failed to load the session transcript: ${describeTranscriptFailure(
                read.failures[0]?.error
              )}`,
            });
          }

          return {
            messages: [],
            format: 'v2' as const,
          };
        }

        // V1 session — original logic
        const [session] = await db
          .select({
            // The uuid column returns its canonical spelling, so an uppercase
            // request never splits the coalescing key or the audit metadata.
            sessionId: cliSessions.session_id,
            ui_messages_blob_url: cliSessions.ui_messages_blob_url,
            kilo_user_id: cliSessions.kilo_user_id,
          })
          .from(cliSessions)
          .where(eq(cliSessions.session_id, input.session_id))
          .limit(1);

        if (!session) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Session not found',
          });
        }

        await recordSessionContentView(ctx, 'cloud_agent_session.messages.view', {
          sessionId: session.sessionId,
          ownerKiloUserId: session.kilo_user_id,
          reason: input.reason,
        });

        if (!session.ui_messages_blob_url) {
          return { messages: [], format: 'v1' as const };
        }

        try {
          const messages = await getBlobContent(session.ui_messages_blob_url);
          return { messages: (messages as unknown[]) ?? [], format: 'v1' as const };
        } catch {
          return { messages: [], format: 'v1' as const };
        }
      }),

    getApiConversationHistory: sessionViewerProcedure
      .input(z.object({ session_id: sessionIdSchema, reason: sessionViewReasonSchema }))
      .query(async ({ input, ctx }) => {
        if (isNewSession(input.session_id)) {
          // V2 sessions have no separate raw API conversation history
          return { history: null };
        }

        // V1 session — original logic
        const [session] = await db
          .select({
            sessionId: cliSessions.session_id,
            api_conversation_history_blob_url: cliSessions.api_conversation_history_blob_url,
            kilo_user_id: cliSessions.kilo_user_id,
          })
          .from(cliSessions)
          .where(eq(cliSessions.session_id, input.session_id))
          .limit(1);

        if (!session) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Session not found',
          });
        }

        if (!session.api_conversation_history_blob_url) {
          return { history: null };
        }

        await recordSessionContentView(ctx, 'cloud_agent_session.api_history.view', {
          sessionId: session.sessionId,
          ownerKiloUserId: session.kilo_user_id,
          reason: input.reason,
        });

        try {
          const history = await getBlobContent(session.api_conversation_history_blob_url);
          return { history: history ?? null };
        } catch {
          return { history: null };
        }
      }),
  }),
  kiloclawInstances: adminKiloclawInstancesRouter,
  kiloclawVersions: adminKiloclawVersionsRouter,
  kiloclawRegions: adminKiloclawRegionsRouter,
  kiloclawProviders: adminKiloclawProvidersRouter,
  kiloclawStripeRenewals: adminKiloclawStripeRenewalsRouter,
  kiloclawCreditRenewals: adminKiloclawCreditRenewalsRouter,
  aiAttribution: adminAIAttributionRouter,
  ossSponsorship: ossSponsorshipRouter,
  contributorChampions: contributorChampionsRouter,
  salesDemo: salesDemoRouter,
  bulkUserCredits: bulkUserCreditsRouter,
  creditCampaigns: creditCampaignsRouter,
  internalBotUsers: adminInternalBotUsersRouter,
  serviceAccounts: adminServiceAccountsRouter,
  cloudBillingSkus: cloudBillingSkusRouter,
  emailTesting: emailTestingRouter,
  botRequests: adminBotRequestsRouter,
  extendClawTrial: extendClawTrialRouter,
  customLlm: adminCustomLlmRouter,
  gatewayConfig: adminGatewayConfigRouter,
  usageBackfill: adminUsageBackfillRouter,
  autoFreeConfig: adminAutoFreeConfigRouter,
  gatewayModelLists: adminGatewayModelListsRouter,
  enkryptCalls: adminEnkryptCallsRouter,
  vercelModelIdOverrides: adminVercelModelIdOverridesRouter,
  preferredProviderOrder: adminPreferredProviderOrderRouter,
  byokOnlyProviders: adminByokOnlyProvidersRouter,
  customPricing: adminCustomPricingRouter,
  blacklistDomains: adminBlacklistDomainsRouter,
  chatGptReservations: adminChatGptReservationsRouter,
  claudeBilling: adminClaudeBillingRouter,

  requestLoggingOptIns: adminRequestLoggingOptInsRouter,
  bulkBlock: adminBulkBlockRouter,
  kiloPass: adminKiloPassRouter,
  serviceFeeRollback: adminServiceFeeRollbackRouter,
  disputes: adminStripeDisputesRouter,
  earlyFraudWarnings: adminStripeEarlyFraudWarningsRouter,
  actionAuditLogs: adminActionAuditLogsRouter,
  maintenance: adminMaintenanceRouter,
  // Key kept as `securityAdvisorContent` for tRPC client compatibility —
  // admin UI consumers reference `trpc.admin.securityAdvisorContent.*`.
  // Backing router renamed to `adminShellSecurityContentRouter` as part of
  // the shell-security rebrand; the key/symbol asymmetry is intentional.
  securityAdvisorContent: adminShellSecurityContentRouter,
  modelEvalIngest: adminModelEvalIngestRouter,
  userDataExports: adminUserDataExportsRouter,
  userDeletionQueue: adminUserDeletionQueueRouter,
  supportAccess: adminSupportAccessRouter,
});
