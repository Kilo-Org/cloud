import { createHash } from 'node:crypto';
import { INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS } from '@kilocode/sts-contracts';
import type { AdminActionAuditAction } from '@kilocode/db/schema-types';
import type {
  AdminAccessSurface,
  PrivilegedActionClass,
  PrivilegedTargetKind,
} from '@kilocode/web-shared/lib/admin/privileged-access';
import { isOperationStepUpClass } from '@kilocode/web-shared/lib/admin/step-up-policy';
import { supportEmergencyIssueTargetId } from '@kilocode/web-shared/lib/admin/support-access';

export type PrivilegedSurface = AdminAccessSurface | 'worker';

export const PRIVILEGED_GUARD_TIER = Symbol.for('kilocode.privilegedGuardTier');

export type PrivilegedGuardTier =
  | 'admin'
  | 'superadmin'
  | 'credit_manager'
  | 'session_viewer'
  | 'api_request_log_exporter'
  | 'internal_read_proxy_user';

type GuardTagged = { [PRIVILEGED_GUARD_TIER]?: PrivilegedGuardTier };

/** Tags a guard middleware so tests can derive which procedures it protects. */
export function markPrivilegedGuard<T>(guard: T, tier: PrivilegedGuardTier): T {
  (guard as GuardTagged)[PRIVILEGED_GUARD_TIER] = tier;
  return guard;
}

export function privilegedGuardTiers(middlewares: readonly unknown[]): PrivilegedGuardTier[] {
  return middlewares.flatMap(middleware => {
    const tier = (middleware as GuardTagged | null)?.[PRIVILEGED_GUARD_TIER];
    return tier === undefined ? [] : [tier];
  });
}

export type PrivilegedAccessKind = 'read' | 'write';

export type PrivilegedInventoryEntry = {
  id: string;
  surface: PrivilegedSurface;
  /** Exact path/procedure, or a prefix ending in `*`. */
  route: string;
  /** Action class for a read. Required when the surface serves reads. */
  read?: PrivilegedActionClass;
  /** Action class for a write. Required when the surface serves writes. */
  write?: PrivilegedActionClass;
  /** Used by surfaces without a read/write split (e.g. Worker admin gates). */
  actionClass?: PrivilegedActionClass;
  target: PrivilegedTargetKind;
};

type AdminAreaPolicy = {
  read: PrivilegedActionClass;
  write: PrivilegedActionClass;
  target: PrivilegedTargetKind;
};

const platform: AdminAreaPolicy = {
  read: 'platform_read',
  write: 'platform_write',
  target: 'none',
};

const support: AdminAreaPolicy = {
  read: 'support_read',
  write: 'support_write',
  target: 'organization',
};

const sensitiveWrite: AdminAreaPolicy = {
  read: 'platform_read',
  write: 'sensitive_write',
  target: 'user',
};

/**
 * One policy per mounted `admin.<area>` router. A new area with no policy makes
 * the inventory coverage test fail; a new procedure inside an existing area
 * inherits the area's read/write class.
 */
const adminAreaPolicies: Record<string, AdminAreaPolicy> = {
  actionAuditLogs: { read: 'support_read', write: 'support_write', target: 'none' },
  aiAttribution: platform,
  alerting: platform,
  apiRequestLog: { read: 'support_read', write: 'support_write', target: 'user' },
  autoFreeConfig: platform,
  blacklistDomains: { read: 'platform_read', write: 'sensitive_write', target: 'none' },
  botRequests: platform,
  bulkBlock: { read: 'platform_read', write: 'sensitive_write', target: 'user' },
  chatGptReservations: { read: 'platform_read', write: 'sensitive_write', target: 'none' },
  claudeBilling: { read: 'platform_read', write: 'sensitive_write', target: 'none' },
  bulkUserCredits: { read: 'platform_read', write: 'sensitive_write', target: 'user' },
  cloudAgentNext: support,
  cloudBillingSkus: platform,
  codeReviews: support,
  contributorChampions: { read: 'platform_read', write: 'sensitive_write', target: 'user' },
  creditCampaigns: { read: 'platform_read', write: 'sensitive_write', target: 'user' },
  customLlm: platform,
  customPricing: platform,
  disputes: sensitiveWrite,
  earlyFraudWarnings: sensitiveWrite,
  emailTesting: platform,
  enkryptCalls: platform,
  enrichmentData: { read: 'platform_read', write: 'platform_write', target: 'none' },
  extendClawTrial: platform,
  featureInterest: platform,
  gatewayConfig: platform,
  gatewayModelLists: platform,
  github: platform,
  impactReferrals: { read: 'platform_read', write: 'sensitive_write', target: 'user' },
  maintenance: { read: 'platform_read', write: 'sensitive_write', target: 'none' },
  internalBotUsers: { read: 'platform_read', write: 'sensitive_write', target: 'user' },
  serviceAccounts: { read: 'platform_read', write: 'sensitive_write', target: 'organization' },
  kiloclawCreditRenewals: { read: 'platform_read', write: 'sensitive_write', target: 'none' },
  kiloclawInstances: platform,
  kiloclawProviders: platform,
  kiloclawRegions: platform,
  kiloclawStripeRenewals: { read: 'platform_read', write: 'sensitive_write', target: 'none' },
  kiloclawVersions: platform,
  kiloPass: sensitiveWrite,
  modelEvalIngest: platform,
  modelStats: platform,
  ossSponsorship: { read: 'platform_read', write: 'sensitive_write', target: 'organization' },
  preferredProviderOrder: platform,
  byokOnlyProviders: platform,
  requestLoggingOptIns: platform,
  salesDemo: { read: 'platform_read', write: 'sensitive_write', target: 'user' },
  serviceFeeRollback: { read: 'platform_read', write: 'sensitive_write', target: 'none' },
  secrets: { read: 'platform_read', write: 'worker_admin', target: 'service' },
  readProxy: { read: 'platform_read', write: 'worker_admin', target: 'service' },
  securityAdvisorContent: support,
  sessionTraces: { read: 'support_read', write: 'support_write', target: 'user' },
  supportAccess: support,
  syncProviders: platform,
  usageBackfill: { read: 'platform_read', write: 'sensitive_write', target: 'none' },
  userDataExports: { read: 'support_read', write: 'support_write', target: 'user' },
  userDeletionQueue: { read: 'platform_read', write: 'sensitive_write', target: 'user' },
  users: sensitiveWrite,
  utsAccount: sensitiveWrite,
  utsRecovery: { read: 'platform_read', write: 'sensitive_write', target: 'user' },
  signingKeys: { read: 'platform_read', write: 'sensitive_write', target: 'none' },
  vercelModelIdOverrides: platform,
  webhookTriggers: platform,
};

const adminRootPolicies: Record<string, AdminAreaPolicy> = {
  getPermissions: { read: 'platform_read', write: 'platform_write', target: 'none' },
  lookupSafetyIdentifier: {
    read: 'platform_read',
    write: 'platform_read',
    target: 'none',
  },
};

function adminEntry(id: string, route: string, policy: AdminAreaPolicy): PrivilegedInventoryEntry {
  return {
    id,
    surface: 'trpc',
    route,
    read: policy.read,
    write: policy.write,
    target: policy.target,
  };
}

export const ADMIN_AREA_POLICIES = adminAreaPolicies;

/**
 * Admin procedures that resolve their own step-up inside the resolver, because
 * the guard middleware cannot see the organization the operation acts on. Each
 * one must call `supportStepUpPort.requireFresh` with a concrete organization.
 * The inventory coverage test asserts this list is exactly the set of
 * procedures whose source does that, and that each still has an entry.
 */
export const ADMIN_STEP_UP_SELF_GUARDED_ROUTES: readonly string[] = [
  'admin.supportAccess.request',
  'admin.supportAccess.approve',
  'admin.supportAccess.emergencyIssue',
];

export function resolvesOwnStepUp(path: string): boolean {
  return ADMIN_STEP_UP_SELF_GUARDED_ROUTES.includes(path);
}

const trpcEntries: PrivilegedInventoryEntry[] = [
  ...Object.entries(adminRootPolicies).map(([area, policy]) =>
    adminEntry(`trpc.admin.${area}`, `admin.${area}`, policy)
  ),
  ...Object.entries(adminAreaPolicies).map(([area, policy]) =>
    adminEntry(`trpc.admin.${area}`, `admin.${area}.*`, policy)
  ),
  {
    id: 'trpc.admin.chatGptReservations.lookup',
    surface: 'trpc',
    route: 'admin.chatGptReservations.lookup',
    write: 'platform_read',
    target: 'none',
  },
  {
    id: 'trpc.admin.claudeBilling.lookup',
    surface: 'trpc',
    route: 'admin.claudeBilling.lookup',
    write: 'platform_read',
    target: 'none',
  },
  {
    id: 'trpc.admin.utsAccount.checkAccount',
    surface: 'trpc',
    route: 'admin.utsAccount.checkAccount',
    write: 'platform_read',
    target: 'user',
  },
  {
    id: 'trpc.admin.secrets.approvalChallenge',
    surface: 'trpc',
    route: 'admin.secrets.approvalChallenge',
    write: 'platform_read',
    target: 'service',
  },
  {
    id: 'trpc.admin.secrets.approve',
    surface: 'trpc',
    route: 'admin.secrets.approve',
    write: 'platform_write',
    target: 'service',
  },
  {
    id: 'trpc.admin.secrets.reject',
    surface: 'trpc',
    route: 'admin.secrets.reject',
    write: 'platform_write',
    target: 'service',
  },
  {
    id: 'trpc.admin.secrets.devRead',
    surface: 'trpc',
    route: 'admin.secrets.devRead',
    write: 'platform_write',
    target: 'service',
  },
  {
    id: 'trpc.admin.secrets.devExport',
    surface: 'trpc',
    route: 'admin.secrets.devExport',
    write: 'platform_write',
    target: 'service',
  },
  {
    id: 'trpc.stepUp.getStatus',
    surface: 'trpc',
    route: 'stepUp.getStatus',
    read: 'platform_read',
    target: 'none',
  },
  adminEntry('trpc.organizations', 'organizations.*', support),
  {
    id: 'trpc.usageAnalytics',
    surface: 'trpc',
    route: 'usageAnalytics.*',
    read: 'support_read',
    target: 'organization',
  },
  adminEntry('trpc.organizations.admin', 'organizations.admin.*', support),
  adminEntry('trpc.organizations.sso', 'organizations.sso.*', support),
  {
    id: 'trpc.organizations.seatPurchases',
    surface: 'trpc',
    route: 'organizations.seatPurchases',
    read: 'support_read',
    target: 'organization',
  },
  {
    id: 'trpc.organizations.updatePlan',
    surface: 'trpc',
    route: 'organizations.updatePlan',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'trpc.organizations.updateSeatsRequired',
    surface: 'trpc',
    route: 'organizations.updateSeatsRequired',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'trpc.organizations.reviewAgent.triggerBitbucketCodeReview',
    surface: 'trpc',
    route: 'organizations.reviewAgent.triggerBitbucketCodeReview',
    write: 'support_write',
    target: 'organization',
  },
  adminEntry('trpc.codeIndexing.admin', 'codeIndexing.admin.*', {
    read: 'platform_read',
    write: 'support_write',
    target: 'user',
  }),
  {
    id: 'trpc.codingPlans.adminAvailabilityIntentCounts',
    surface: 'trpc',
    route: 'codingPlans.adminAvailabilityIntentCounts',
    read: 'platform_read',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminInsights',
    surface: 'trpc',
    route: 'codingPlans.adminInsights',
    read: 'platform_read',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminKeyInventory',
    surface: 'trpc',
    route: 'codingPlans.adminKeyInventory',
    read: 'platform_read',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminListSubscriptions',
    surface: 'trpc',
    route: 'codingPlans.adminListSubscriptions',
    read: 'platform_read',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminRevocationQueue',
    surface: 'trpc',
    route: 'codingPlans.adminRevocationQueue',
    read: 'platform_read',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminSubscriptionOverview',
    surface: 'trpc',
    route: 'codingPlans.adminSubscriptionOverview',
    read: 'platform_read',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminCancelSubscription',
    surface: 'trpc',
    route: 'codingPlans.adminCancelSubscription',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminExtendSubscriptionPeriod',
    surface: 'trpc',
    route: 'codingPlans.adminExtendSubscriptionPeriod',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminMarkRevocationComplete',
    surface: 'trpc',
    route: 'codingPlans.adminMarkRevocationComplete',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminMarkRevocationFailed',
    surface: 'trpc',
    route: 'codingPlans.adminMarkRevocationFailed',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminReassignSubscriptionCredential',
    surface: 'trpc',
    route: 'codingPlans.adminReassignSubscriptionCredential',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminReduceInventory',
    surface: 'trpc',
    route: 'codingPlans.adminReduceInventory',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminReplaceInventoryCredential',
    surface: 'trpc',
    route: 'codingPlans.adminReplaceInventoryCredential',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminReplaceRevocationCredential',
    surface: 'trpc',
    route: 'codingPlans.adminReplaceRevocationCredential',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminRequeueRevocation',
    surface: 'trpc',
    route: 'codingPlans.adminRequeueRevocation',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminTerminateSubscription',
    surface: 'trpc',
    route: 'codingPlans.adminTerminateSubscription',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.codingPlans.adminUploadKeys',
    surface: 'trpc',
    route: 'codingPlans.adminUploadKeys',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'trpc.debug.badInputError',
    surface: 'trpc',
    route: 'debug.badInputError',
    read: 'platform_read',
    target: 'none',
  },
  {
    id: 'trpc.debug.badInputObjectError',
    surface: 'trpc',
    route: 'debug.badInputObjectError',
    read: 'platform_read',
    target: 'none',
  },
  {
    id: 'trpc.debug.handledTrpcError',
    surface: 'trpc',
    route: 'debug.handledTrpcError',
    read: 'platform_read',
    target: 'none',
  },
  {
    id: 'trpc.debug.unhandledError',
    surface: 'trpc',
    route: 'debug.unhandledError',
    read: 'platform_read',
    target: 'none',
  },
  {
    id: 'trpc.test.adminHello',
    surface: 'trpc',
    route: 'test.adminHello',
    read: 'platform_read',
    target: 'none',
  },
  adminEntry('trpc.codeIndexing', 'codeIndexing.*', {
    read: 'support_read',
    write: 'support_write',
    target: 'user',
  }),
  adminEntry('trpc.githubApps', 'githubApps.*', {
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  }),
  {
    // Not admin-only: the staff admission only adds the baseline model name.
    id: 'trpc.autoRoutingAnalytics.getDailySavings',
    surface: 'trpc',
    route: 'autoRoutingAnalytics.getDailySavings',
    read: 'platform_read',
    target: 'none',
  },
  {
    // Not admin-only: the staff admission only adds the baseline model name.
    id: 'trpc.autoRoutingAnalytics.getSavingsBreakdown',
    surface: 'trpc',
    route: 'autoRoutingAnalytics.getSavingsBreakdown',
    read: 'platform_read',
    target: 'none',
  },
  {
    // Not admin-only: the staff admission only adds the baseline model name.
    id: 'trpc.autoRoutingAnalytics.getSavings',
    surface: 'trpc',
    route: 'autoRoutingAnalytics.getSavings',
    read: 'platform_read',
    target: 'none',
  },
  {
    id: 'trpc.organizations.securityAgent.getAuditReport',
    surface: 'trpc',
    route: 'organizations.securityAgent.getAuditReport',
    read: 'support_read',
    target: 'organization',
  },
  {
    id: 'trpc.organizations.securityAgent.getAuditReportSummary',
    surface: 'trpc',
    route: 'organizations.securityAgent.getAuditReportSummary',
    read: 'support_read',
    target: 'organization',
  },
  {
    id: 'trpc.organizations.securityAgent.listAuditReportFindingEvents',
    surface: 'trpc',
    route: 'organizations.securityAgent.listAuditReportFindingEvents',
    read: 'support_read',
    target: 'organization',
  },
];

const restEntries: PrivilegedInventoryEntry[] = [
  {
    id: 'rest.admin.users',
    surface: 'rest',
    route: '/admin/api/users*',
    read: 'support_read',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'rest.admin.enrichmentData',
    surface: 'rest',
    route: '/admin/api/enrichment-data*',
    write: 'platform_write',
    target: 'none',
  },
  {
    id: 'rest.admin.apiRequestLog',
    surface: 'rest',
    route: '/admin/api/api-request-log*',
    read: 'support_read',
    target: 'user',
  },
  {
    id: 'rest.admin.organizations',
    surface: 'rest',
    route: '/admin/api/organizations*',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.admin.abuse',
    surface: 'rest',
    route: '/admin/api/abuse*',
    read: 'platform_read',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'rest.admin.providerMetadata',
    surface: 'rest',
    route: '/admin/api/provider-metadata*',
    read: 'support_read',
    target: 'none',
  },
  {
    id: 'rest.admin.backfills',
    surface: 'rest',
    route: '/admin/api/backfills*',
    read: 'platform_read',
    write: 'sensitive_write',
    target: 'none',
  },
  {
    id: 'rest.admin.accountDeduplication',
    surface: 'rest',
    route: '/admin/api/account-deduplication*',
    read: 'platform_read',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'rest.admin.safetyIdentifiers',
    surface: 'rest',
    route: '/admin/api/safety-identifiers*',
    read: 'platform_read',
    write: 'sensitive_write',
    target: 'user',
  },
  {
    id: 'rest.admin.autoRouting',
    surface: 'rest',
    route: '/admin/api/auto-routing*',
    read: 'platform_read',
    write: 'platform_write',
    target: 'none',
  },
  {
    id: 'rest.admin.kiloclawAnalytics',
    surface: 'rest',
    route: '/admin/api/kiloclaw-analytics*',
    read: 'platform_read',
    target: 'none',
  },
  {
    id: 'rest.admin.kiloclawControllerTelemetry',
    surface: 'rest',
    route: '/admin/api/kiloclaw-controller-telemetry*',
    read: 'platform_read',
    target: 'none',
  },
  {
    id: 'rest.admin.slackBot',
    surface: 'rest',
    route: '/admin/api/slack-bot*',
    read: 'platform_read',
    target: 'none',
  },
  {
    id: 'rest.admin.creditCategories',
    surface: 'rest',
    route: '/admin/api/credit-categories*',
    read: 'platform_read',
    write: 'platform_write',
    target: 'none',
  },
  {
    id: 'rest.admin.revenue',
    surface: 'rest',
    route: '/admin/api/revenue*',
    read: 'platform_read',
    target: 'none',
  },
  {
    id: 'rest.admin.ossSponsorships',
    surface: 'rest',
    route: '/admin/api/oss-sponsorships*',
    read: 'platform_read',
    target: 'organization',
  },
  {
    id: 'rest.private.users',
    surface: 'rest',
    route: '/api/private/users*',
    read: 'support_read',
    target: 'user',
  },
  {
    id: 'rest.orgRoutes',
    surface: 'rest',
    route: '/api/organizations*',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.orgPages',
    surface: 'rest',
    route: '/organizations*',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
  // The three code-index routes that still serve the index. Each entry names
  // the personal branch, the only one that consults the staff guard with this
  // class (bound to the caller's own account). A request that names an
  // organization is classed at the organization admission instead, from its
  // method: `support_read` for the GET, `support_write` for the PUT and POST,
  // bound to that organization. No route is on a support allowlist or the
  // edge rule.
  {
    id: 'rest.codeIndexing.enabled',
    surface: 'rest',
    route: '/api/code-indexing/enabled',
    read: 'platform_read',
    target: 'user',
  },
  {
    id: 'rest.codeIndexing.upsertByFile',
    surface: 'rest',
    route: '/api/code-indexing/upsert-by-file',
    write: 'platform_write',
    target: 'user',
  },
  {
    id: 'rest.codeIndexing.delete',
    surface: 'rest',
    route: '/api/code-indexing/delete',
    write: 'platform_write',
    target: 'user',
  },
  {
    id: 'rest.cliSessionBlobUpload',
    surface: 'rest',
    route: '/api/upload-cli-session-blob-v2',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.integrations',
    surface: 'rest',
    route: '/api/integrations*',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.cloudAgent',
    surface: 'rest',
    route: '/api/cloud-agent*',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.autoRouting',
    surface: 'rest',
    route: '/api/auto-routing*',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.claw',
    surface: 'rest',
    route: '/api/claw*',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.kiloclaw',
    surface: 'rest',
    route: '/api/kiloclaw*',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.internal',
    surface: 'rest',
    route: '/api/internal*',
    read: 'support_read',
    write: 'support_write',
    target: 'none',
  },
  {
    id: 'rest.appShell.handoffStart',
    surface: 'rest',
    route: '/app-shell/handoff/start',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.cloudAgentFork.reviewFixSession',
    surface: 'rest',
    route: '/cloud-agent-fork/review/[reviewId]',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.payments.topup',
    surface: 'rest',
    route: '/payments/topup*',
    write: 'support_write',
    target: 'user',
  },
  {
    id: 'rest.organizationTokens',
    surface: 'rest',
    route: '/api/organizations/[id]/user-tokens',
    write: 'support_write',
    target: 'organization',
  },
  {
    id: 'rest.stepUp',
    surface: 'rest',
    route: '/api/auth/step-up',
    write: 'sensitive_write',
    target: 'none',
  },
  {
    id: 'rest.passkeyEnrollment',
    surface: 'rest',
    route: '/api/auth/passkey/register*',
    write: 'sensitive_write',
    target: 'user',
  },
];

const serverComponentEntries: PrivilegedInventoryEntry[] = [
  {
    id: 'serverComponent.admin',
    surface: 'server-component',
    route: '/admin*',
    read: 'platform_read',
    write: 'sensitive_write',
    target: 'none',
  },
  {
    id: 'serverComponent.organizations',
    surface: 'server-component',
    route: '/organizations*',
    read: 'support_read',
    write: 'support_write',
    target: 'organization',
  },
];

export const privilegedInventory: readonly PrivilegedInventoryEntry[] = [
  ...trpcEntries,
  ...restEntries,
  ...serverComponentEntries,
];

/**
 * Why a server file references the staff role. Only `guard`, `grant` and
 * `prefilter` affect authorization; the other uses carry no authority.
 */
export type StaffRoleUse =
  /** The shared admission or a specialized guard decides from the current row. */
  | 'guard'
  /** Widens what the caller may read or do; a staff guard call must be awaited beside it. */
  | 'grant'
  /** A negated check that only refuses; any grant behind it is guarded separately. */
  | 'prefilter'
  /** A display or capability flag; the server enforces the action itself elsewhere. */
  | 'ui_hint'
  /** Attribution in an audit row, log line or refusal detail. */
  | 'audit_metadata'
  /** Describes the target account of an already guarded admin action. */
  | 'target_metadata'
  /** Copies the role into or out of the session claim, which carries no authority alone. */
  | 'claim';

/** Calls that admit staff authority for a mixed caller; each refuses by throwing or returning a refusal. */
export type StaffGuardCall =
  | 'requireStaffAuthority'
  | 'requireStaffAuthorityForRequest'
  | 'requireOrganizationStaffAuthority';

/**
 * One reviewed reference to the staff role. `snippet` is the reference's
 * smallest enclosing declarator, property, statement, call, conditional, JSX
 * attribute, destructuring pattern or `if` condition, with whitespace and
 * trailing commas removed (see `referenceSnippet` in the inventory test), so a
 * formatter change keeps it and an edited, added or moved reference fails the
 * test until it is reviewed again. A `grant` names the guard that must be
 * awaited in its enclosing block. With `via`, the read sits in a predicate
 * chain: every call of a listed predicate must have that guard awaited in its
 * block or delegate to a same-file function that awaits it. With `through`,
 * the read's `if` condition (or, outside one, its block) awaits the named
 * function, which the file imports from `through.file`; that function must
 * await the guard itself or through same-file functions it awaits or returns.
 */
export type StaffRoleRead =
  | { snippet: string; use: Exclude<StaffRoleUse, 'grant'> }
  | {
      snippet: string;
      use: 'grant';
      guard: StaffGuardCall;
      via?: readonly string[];
      through?: { call: string; file: string };
    };

/**
 * Every server file that references the staff role (`is_admin`, a camel-case
 * alias such as `isAdmin` or `isGlobalAdmin`, by member, bracket or
 * destructuring) outside type positions. `file` is repository-relative.
 */
export type InternalElevationSite = {
  id: string;
  file: string;
  actionClass: PrivilegedActionClass;
  surface: PrivilegedSurface;
  reads: readonly StaffRoleRead[];
};

export const internalElevationSites: readonly InternalElevationSite[] = [
  {
    id: 'internal.app.organizations.compute',
    file: 'apps/web/src/app/(app)/organizations/[id]/cloud/compute/page.tsx',
    actionClass: 'support_read',
    surface: 'server-component',
    reads: [{ snippet: '{organization,role,isGlobalAdmin}', use: 'ui_hint' }],
  },
  {
    id: 'internal.app.organizations.welcome',
    file: 'apps/web/src/app/(app)/organizations/[id]/welcome/layout.tsx',
    actionClass: 'support_read',
    surface: 'server-component',
    reads: [{ snippet: 'isKiloAdmin:user.is_admin', use: 'ui_hint' }],
  },
  {
    id: 'internal.app.admin.creditCategories',
    file: 'apps/web/src/app/admin/api/credit-categories/[key]/route.ts',
    actionClass: 'platform_write',
    surface: 'rest',
    reads: [
      { snippet: 'is_admin:kilocode_users.is_admin', use: 'target_metadata' },
      { snippet: 'is_admin:user.is_admin', use: 'target_metadata' },
    ],
  },
  {
    id: 'internal.app.auth.passkeyRegister',
    file: 'apps/web/src/app/api/auth/passkey/register/route.ts',
    actionClass: 'sensitive_write',
    surface: 'rest',
    reads: [{ snippet: 'if(!user?.is_admin)', use: 'audit_metadata' }],
  },
  {
    id: 'internal.components.adminUserStatusBadge',
    file: 'apps/web/src/components/admin/UserStatusBadge.tsx',
    actionClass: 'platform_read',
    surface: 'server-component',
    reads: [{ snippet: 'if(user.is_admin)', use: 'target_metadata' }],
  },
  {
    id: 'internal.components.organizationByPageLayout',
    file: 'apps/web/src/components/organizations/OrganizationByPageLayout.tsx',
    actionClass: 'support_read',
    surface: 'server-component',
    reads: [{ snippet: 'isGlobalAdmin:user.is_admin&&!isSupport', use: 'ui_hint' }],
  },
  {
    id: 'internal.components.renderOrgAuthFailure',
    file: 'apps/web/src/components/organizations/render-org-auth-failure.tsx',
    actionClass: 'support_read',
    surface: 'server-component',
    reads: [
      {
        snippet:
          'if(denial!==undefined&&denial.isPlatformAdmin&&(denial.status===403||denial.status===503))',

        use: 'ui_hint',
      },
    ],
  },
  {
    id: 'internal.abuse.blockBlacklistedDomains',
    file: 'apps/web/src/lib/abuse/block-blacklisted-domains.ts',
    actionClass: 'sensitive_write',
    surface: 'rest',
    reads: [{ snippet: 'return sql`${kilocode_users.is_admin}=false`;', use: 'target_metadata' }],
  },
  {
    id: 'internal.abuse.bulkBlock',
    file: 'apps/web/src/lib/abuse/bulkBlock.ts',
    actionClass: 'sensitive_write',
    surface: 'trpc',
    reads: [{ snippet: 'eq(kilocode_users.is_admin,false)', use: 'target_metadata' }],
  },
  {
    id: 'internal.botUsers.accountEligibility',
    file: 'apps/web/src/lib/bot-users/eligibility.ts',
    actionClass: 'sensitive_write',
    surface: 'rest',
    reads: [{ snippet: 'if(user.is_admin!==false)', use: 'target_metadata' }],
  },
  {
    id: 'internal.botUsers.ensureInternalBot',
    file: 'apps/web/src/routers/admin/internal-bot-users-router.ts',
    actionClass: 'sensitive_write',
    surface: 'trpc',
    reads: [
      { snippet: 'isAdmin:kilocode_users.is_admin', use: 'target_metadata' },
      { snippet: 'if(!user.isBot||user.isAdmin||user.isSuperAdmin)', use: 'target_metadata' },
    ],
  },
  {
    id: 'internal.admin.actionAudit',
    file: 'packages/web-shared/src/lib/admin/admin-action-audit.ts',
    actionClass: 'platform_read',
    surface: 'rest',
    reads: [{ snippet: 'if(!ctx.user.is_admin)', use: 'audit_metadata' }],
  },
  {
    id: 'internal.admin.permissions',
    file: 'apps/web/src/lib/admin/admin-permissions.ts',
    actionClass: 'platform_read',
    surface: 'trpc',
    reads: [
      { snippet: 'return user.is_admin&&user.is_super_admin;', use: 'guard' },
      { snippet: 'return user.is_admin&&user.can_view_sessions;', use: 'guard' },
      { snippet: 'return user.is_admin&&user.can_export_api_request_logs;', use: 'guard' },
      { snippet: 'return user.is_admin&&user.can_use_internal_read_proxy;', use: 'guard' },
      {
        snippet: 'currentUserHasPermission(kiloUserId,user=>user.is_admin,options)',
        use: 'guard',
      },
    ],
  },
  {
    id: 'internal.admin.creditManagement',
    file: 'apps/web/src/lib/admin/credit-management.ts',
    actionClass: 'platform_read',
    surface: 'trpc',
    reads: [{ snippet: 'return user.is_admin&&user.can_manage_credits;', use: 'guard' }],
  },
  {
    id: 'internal.admin.githubInstallationUninstall',
    file: 'apps/web/src/lib/admin/github-installation-uninstall.ts',
    actionClass: 'support_write',
    surface: 'trpc',
    reads: [
      { snippet: 'isAdmin:kilocode_users.is_admin', use: 'guard' },
      { snippet: 'if(!admin||!admin.isAdmin||isBlockedAccount(admin))', use: 'prefilter' },
    ],
  },
  {
    id: 'internal.lib.admin.requirePrivilegedActor',
    file: 'apps/web/src/lib/admin/require-privileged-actor.ts',
    actionClass: 'platform_read',
    surface: 'trpc',
    reads: [
      { snippet: 'allowed:user=>user.is_admin', use: 'guard' },
      { snippet: 'isAdmin:currentUser.is_admin', use: 'guard' },
    ],
  },
  {
    id: 'internal.admin.supportAccessService',
    file: 'apps/web/src/lib/admin/support-access-service.ts',
    actionClass: 'support_write',
    surface: 'trpc',
    reads: [
      { snippet: 'if(!actor||isBlockedAccount(actor)||!actor.is_admin)', use: 'prefilter' },
      {
        snippet: 'if(!approver||isBlockedAccount(approver)||!approver.is_admin)',
        use: 'prefilter',
      },
    ],
  },
  {
    id: 'internal.lib.auth.sessionStepUp',
    file: 'apps/web/src/lib/auth/session-step-up.ts',
    actionClass: 'sensitive_write',
    surface: 'rest',
    reads: [
      { snippet: 'is_admin:kilocode_users.is_admin', use: 'guard' },
      {
        snippet:
          'if(!currentUser||isBlockedAccount(currentUser)||!currentUser.is_admin||!isWebSessionCurrent(webSessionPepper,currentUser))',
        use: 'prefilter',
      },
    ],
  },
  {
    id: 'internal.lib.auth.signInMethodChange',
    file: 'apps/web/src/lib/auth/sign-in-method-change.ts',
    actionClass: 'sensitive_write',
    surface: 'trpc',
    reads: [{ snippet: 'if(user.is_admin)', use: 'audit_metadata' }],
  },
  {
    id: 'internal.codeIndexing.util',
    file: 'apps/web/src/lib/code-indexing/util.ts',
    actionClass: 'platform_read',
    surface: 'trpc',
    reads: [
      {
        snippet: 'return!isManuallyEnabledForUser(user.id)&&user.is_admin;',
        use: 'grant',
        guard: 'requireStaffAuthority',
        via: ['isStaffPersonalIndexingCandidate', 'personalIndexingNeedsStaffAuthority'],
      },
    ],
  },
  {
    // A member below the editor roles may write an organization router only
    // as staff: this check refuses everyone else, and the write then asks
    // `ensureOrganizationAccess` for the billing roles, whose staff branch
    // admits through `requireStaffAuthorityForRequest` with the request's own
    // pathname and method.
    id: 'internal.autoRouting.customRouters',
    file: 'apps/web/src/lib/auto-routing-custom-routers.ts',
    actionClass: 'support_write',
    surface: 'rest',
    reads: [{ snippet: 'if(!context.user.is_admin||!context.organization)', use: 'prefilter' }],
  },
  {
    id: 'internal.bitbucket.workspaceAccessTokenAuthorization',
    file: 'apps/web/src/lib/integrations/platforms/bitbucket/workspace-access-token-organization-authorization.ts',
    actionClass: 'support_write',
    surface: 'rest',
    reads: [
      { snippet: 'isAdmin:kilocode_users.is_admin', use: 'guard' },
      { snippet: 'if(!actor.isAdmin)', use: 'prefilter' },
    ],
  },
  {
    id: 'internal.organizations.organizationAuth',
    file: 'apps/web/src/lib/organizations/organization-auth.ts',
    actionClass: 'support_read',
    surface: 'rest',
    reads: [
      { snippet: 'if(!user.is_admin||options.membershipOnly)', use: 'prefilter' },
      { snippet: 'isPlatformAdmin:user.is_admin', use: 'ui_hint' },
      { snippet: 'isPlatformAdmin:user.is_admin', use: 'ui_hint' },
    ],
  },
  {
    id: 'internal.securityAgent.sharedHandlers',
    file: 'apps/web/src/lib/security-agent/router/shared-handlers.ts',
    actionClass: 'support_read',
    surface: 'trpc',
    reads: [
      { snippet: 'isAdmin:ctx.user.is_admin', use: 'audit_metadata' },
      { snippet: 'isAdmin:ctx.user.is_admin', use: 'audit_metadata' },
    ],
  },
  {
    id: 'internal.user.deletionLegacyBackfill',
    file: 'apps/web/src/lib/user/deletion-queue/deletion-legacy-backfill.ts',
    actionClass: 'sensitive_write',
    surface: 'rest',
    reads: [
      { snippet: 'is_admin:kilocode_users.is_admin', use: 'guard' },
      {
        snippet: 'if(!admin||(!admin.is_admin&&!admin.is_super_admin)||isBlockedAccount(admin))',
        use: 'prefilter',
      },
    ],
  },
  {
    id: 'internal.routers.adminKiloclawInstances',
    file: 'apps/web/src/routers/admin-kiloclaw-instances-router.ts',
    actionClass: 'platform_write',
    surface: 'trpc',
    reads: [
      { snippet: 'pin_pinned_by_is_admin:pinnedByUsers.is_admin', use: 'target_metadata' },
      { snippet: 'pin_pinned_by_is_admin:pinnedByUsers.is_admin', use: 'target_metadata' },
      { snippet: 'pin_pinned_by_is_admin:pinnedByUsers.is_admin', use: 'target_metadata' },
    ],
  },
  {
    id: 'internal.routers.admin',
    file: 'apps/web/src/routers/admin-router.ts',
    actionClass: 'platform_write',
    surface: 'trpc',
    reads: [
      { snippet: 'is_admin:kilocode_users.is_admin', use: 'target_metadata' },
      { snippet: 'is_admin:user.is_admin', use: 'target_metadata' },
      {
        snippet: 'if(!target.is_admin||!target.is_super_admin||isBlockedAccount(target))',
        use: 'target_metadata',
      },
      { snippet: 'eq(kilocode_users.is_admin,true)', use: 'target_metadata' },
      { snippet: 'isAdmin:user.is_admin', use: 'target_metadata' },
      { snippet: 'eq(kilocode_users.is_admin,true)', use: 'target_metadata' },
      { snippet: 'eq(kilocode_users.is_admin,false)', use: 'target_metadata' },
      { snippet: 'if(!input.isAdmin&&actorId===targetId)', use: 'target_metadata' },
      {
        snippet: 'if(!input.isAdmin&&target.is_super_admin&&!serializeSuperadminRemoval)',
        use: 'target_metadata',
      },
      { snippet: 'if(target.is_admin===input.isAdmin)', use: 'target_metadata' },
      { snippet: 'if(target.is_admin===input.isAdmin)', use: 'target_metadata' },
      { snippet: 'if(input.isAdmin)', use: 'target_metadata' },
      {
        snippet:
          'input.isAdmin?{is_admin:true,web_session_pepper:crypto.randomUUID(),api_token_pepper:crypto.randomUUID()}:{is_admin:false,is_super_admin:false,can_view_sessions:false,can_manage_credits:false,can_export_api_request_logs:false,can_use_internal_read_proxy:false,web_session_pepper:crypto.randomUUID(),api_token_pepper:crypto.randomUUID()}',
        use: 'target_metadata',
      },
      { snippet: 'if(!input.isAdmin)', use: 'target_metadata' },
      {
        snippet: "input.isAdmin?'Granted platform admin access.':'Revoked platform admin access.'",
        use: 'target_metadata',
      },
      {
        snippet: "input.isAdmin?'Granted platform admin access':'Revoked platform admin access'",
        use: 'target_metadata',
      },
      { snippet: 'isAdmin:input.isAdmin', use: 'target_metadata' },
      { snippet: 'isAdmin:input.isAdmin', use: 'target_metadata' },
      { snippet: 'if(!target.is_admin)', use: 'target_metadata' },
    ],
  },
  {
    // Daily savings, the savings breakdown and period savings show the baseline
    // model name only to admitted staff; everyone else gets the same figures without it.
    id: 'internal.routers.autoRoutingAnalytics',
    file: 'apps/web/src/routers/auto-routing-analytics-router.ts',
    actionClass: 'platform_read',
    surface: 'trpc',
    reads: [{ snippet: 'if(!ctx.user.is_admin)', use: 'grant', guard: 'requireStaffAuthority' }],
  },
  {
    // Staff admissions depend on the procedure path and audit state; this
    // read only declines to share a pending membership check, never grants.
    id: 'internal.routers.sidebarPrefetchAccess',
    file: 'apps/web/src/routers/sidebar-prefetch-access.ts',
    actionClass: 'support_read',
    surface: 'trpc',
    reads: [{ snippet: 'return!ctx.user.is_admin;', use: 'prefilter' }],
  },
  {
    id: 'internal.routers.codeIndexing',
    file: 'apps/web/src/routers/code-indexing/code-indexing-router.ts',
    actionClass: 'support_read',
    surface: 'trpc',
    reads: [{ snippet: 'if(!ctx.user.is_admin)', use: 'prefilter' }],
  },
  {
    id: 'internal.routers.organizationCodeReviews',
    file: 'apps/web/src/routers/organizations/organization-code-reviews-router.ts',
    actionClass: 'support_read',
    surface: 'trpc',
    reads: [{ snippet: 'canTriggerManualReview:ctx.user.is_admin', use: 'ui_hint' }],
  },
  {
    id: 'internal.routers.user',
    file: 'apps/web/src/routers/user-router.ts',
    actionClass: 'platform_read',
    surface: 'trpc',
    reads: [{ snippet: 'isAdmin:ctx.user.is_admin', use: 'ui_hint' }],
  },
  {
    id: 'internal.admin.accessLog',
    file: 'packages/web-shared/src/lib/admin/admin-access-log.ts',
    actionClass: 'platform_read',
    surface: 'trpc',
    reads: [{ snippet: 'user.is_admin?adminTierFor(user):null', use: 'audit_metadata' }],
  },
  {
    id: 'internal.admin.guard',
    file: 'packages/web-shared/src/lib/admin/admin-guard.ts',
    actionClass: 'platform_read',
    surface: 'trpc',
    reads: [
      { snippet: 'if(!request.user.is_admin)', use: 'prefilter' },
      {
        snippet:
          'if(!current||current.id!==request.user.id||isBlockedAccount(current)||!current.is_admin)',
        use: 'prefilter',
      },
    ],
  },
  {
    id: 'internal.admin.supportAccessResolver',
    file: 'packages/web-shared/src/lib/admin/support-access-resolver.ts',
    actionClass: 'support_read',
    surface: 'trpc',
    reads: [{ snippet: 'eq(kilocode_users.is_admin,true)', use: 'guard' }],
  },
  {
    id: 'internal.webShared.trpcInit',
    file: 'packages/web-shared/src/lib/trpc/init.ts',
    actionClass: 'platform_read',
    surface: 'trpc',
    reads: [
      {
        snippet:
          'ctx.user?.is_admin?{trpcPath:path,trpcType:type,stepUpClaims:new Set<string>()}:{trpcPath:path,trpcType:type}',
        use: 'guard',
      },
    ],
  },
  {
    id: 'internal.webShared.userServer',
    file: 'packages/web-shared/src/lib/user/server.ts',
    actionClass: 'platform_read',
    surface: 'rest',
    reads: [{ snippet: 'if(opts.adminOnly&&!user.is_admin)', use: 'prefilter' }],
  },
  {
    // Invite acceptance decides from the inviter's current row: staff without a
    // membership may still grant any role through an invitation they sent.
    id: 'internal.webShared.organizationsInviteAuthority',
    file: 'packages/web-shared/src/lib/organizations/organizations.ts',
    actionClass: 'support_write',
    surface: 'trpc',
    reads: [{ snippet: 'isKiloAdmin:kilocode_users.is_admin', use: 'guard' }],
  },
  {
    id: 'internal.webShared.organizationsUtils',
    file: 'packages/web-shared/src/routers/organizations/utils.ts',
    actionClass: 'support_write',
    surface: 'trpc',
    reads: [
      { snippet: 'if(!ctx.user.is_admin)', use: 'prefilter' },
      {
        snippet: 'if(!ctx.user.is_admin)',
        use: 'grant',
        guard: 'requireOrganizationStaffAuthority',
      },
    ],
  },
  {
    id: 'internal.workerUtils.securityFindingAudit',
    file: 'packages/worker-utils/src/security-finding-audit.ts',
    actionClass: 'support_read',
    surface: 'worker',
    reads: [
      {
        snippet:
          'params.isAdmin?SecurityAuditLogActorType.KiloAdmin:SecurityAuditLogActorType.CustomerUser',
        use: 'audit_metadata',
      },
    ],
  },
  {
    // The MCP Worker's admin opt-in reads the role from apps/web `user.getMe`
    // over the grant's bearer. It only refuses; the web admin guard refuses
    // every bearer at the final call, so the claim grants nothing there.
    id: 'internal.kiloMcp.pairing',
    file: 'services/kilo-mcp/src/oauth/kilo-pairing.ts',
    actionClass: 'platform_read',
    surface: 'worker',
    reads: [{ snippet: 'return(data as{isAdmin?:unknown}|null)?.isAdmin===true;', use: 'claim' }],
  },
];

/** Admin console GET handlers that write, and so must be audited like a write. */
export const ADMIN_REST_WRITING_GET_ROUTES: readonly string[] = [
  '/admin/api/api-request-log/download',
  '/admin/api/provider-metadata/download',
  '/admin/api/slack-bot/stats',
];

export type OrganizationElevationAudit =
  | { kind: 'recorded'; actions: readonly [AdminActionAuditAction, ...AdminActionAuditAction[]] }
  | { kind: 'skipped'; reason: string };

/**
 * Route handlers that can write to an organization through the admin bypass of
 * getAuthorizedOrgContext / ensureOrganizationAccess, directly or through a
 * helper, with how a Kilo admin's elevated write is audited: the actions the
 * handler records through runElevatedOrganizationWrite, or why it records
 * nothing. Every GET handler behind such a guard is listed too, since a GET
 * can write (an OAuth callback); one that only reads is skipped with that
 * reason. A handler whose guard admits only real members (credential issue,
 * OAuth connections, payments, workspace exports and session tickets) has no
 * bypass, so it has no elevated write to record; route discovery cannot tell
 * it from a bypassing guard, so it is listed as skipped with that reason.
 * `route` is the App Router path, as in the REST inventory.
 */
export type OrganizationElevationWriteSite = {
  route: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  audit: OrganizationElevationAudit;
};

const MEMBERSHIP_ONLY =
  'membership-only guard (ensureMemberOrganizationAccess) with no admin bypass';

const MEMBERSHIP_ONLY_ORG_CONTEXT =
  'membership-only guard (getAuthorizedOrgContext with membershipOnly) with no admin bypass';

const READ_ONLY_GET = 'reads organization data only; writes nothing';

export const organizationElevationWriteSites: readonly OrganizationElevationWriteSite[] = [
  {
    route: '/api/organizations/[id]/guardrails/mcp-connections',
    method: 'POST',
    audit: { kind: 'recorded', actions: ['organization.mcp_connections.report'] },
  },
  {
    route: '/api/auto-routing/mode',
    method: 'PUT',
    audit: { kind: 'recorded', actions: ['organization.auto_routing_mode.set'] },
  },
  {
    route: '/api/auto-routing/custom-routers',
    method: 'POST',
    audit: { kind: 'recorded', actions: ['organization.custom_router.create'] },
  },
  {
    route: '/api/auto-routing/custom-routers/[scope]/[slug]',
    method: 'PATCH',
    audit: { kind: 'recorded', actions: ['organization.custom_router.update'] },
  },
  {
    route: '/api/auto-routing/custom-routers/[scope]/[slug]',
    method: 'DELETE',
    audit: { kind: 'recorded', actions: ['organization.custom_router.delete'] },
  },
  {
    route: '/api/auto-routing/custom-routers/[scope]/[slug]/client-entries',
    method: 'POST',
    audit: { kind: 'recorded', actions: ['organization.custom_router.client_entry.register'] },
  },
  {
    route: '/api/auto-routing/custom-routers/[scope]/[slug]/client-entries',
    method: 'DELETE',
    audit: { kind: 'recorded', actions: ['organization.custom_router.client_entry.remove'] },
  },
  {
    route: '/api/organizations/[id]/user-tokens',
    method: 'POST',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY_ORG_CONTEXT },
  },
  {
    route: '/api/upload-cli-session-blob-v2',
    method: 'POST',
    audit: {
      kind: 'skipped',
      reason:
        'session ownership requires cli_sessions.kilo_user_id to equal the caller; the organization guard validates live membership and SSO only',
    },
  },
  {
    route: '/payments/topup',
    method: 'POST',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY_ORG_CONTEXT },
  },
  {
    route: '/api/integrations/github/callback',
    method: 'GET',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/api/integrations/github/connection/callback',
    method: 'GET',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/api/integrations/google/connect',
    method: 'GET',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/api/integrations/google/callback',
    method: 'GET',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/api/integrations/google/disconnect',
    method: 'POST',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/api/integrations/[platform]/connect',
    method: 'GET',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/api/integrations/[platform]/connect',
    method: 'POST',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/api/integrations/[platform]/callback',
    method: 'GET',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/app-shell/connect/[platform]',
    method: 'GET',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/app-shell/connect/[platform]',
    method: 'POST',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/app-shell/handoff/start',
    method: 'GET',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/api/claw/openclaw-export',
    method: 'POST',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/api/kiloclaw/google-credentials',
    method: 'GET',
    audit: { kind: 'skipped', reason: READ_ONLY_GET },
  },
  {
    route: '/api/kiloclaw/google-credentials',
    method: 'POST',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/api/internal/glanceable-agents-snapshot',
    method: 'POST',
    audit: { kind: 'skipped', reason: MEMBERSHIP_ONLY },
  },
  {
    route: '/cloud-agent-fork/review/[reviewId]',
    method: 'GET',
    audit: { kind: 'skipped', reason: 'redirects to the confirmation page; writes nothing' },
  },
  {
    route: '/cloud-agent-fork/review/[reviewId]',
    method: 'POST',
    audit: {
      kind: 'skipped',
      reason:
        'prepares a cloud agent session under the caller; writes no elevated organization record',
    },
  },
  {
    route: '/organizations/[id]/integrations/linear/reinstall',
    method: 'GET',
    audit: { kind: 'skipped', reason: 'redirects to the connect flow; writes nothing' },
  },
  {
    route: '/organizations/[id]/integrations/slack/reinstall',
    method: 'GET',
    audit: { kind: 'skipped', reason: 'redirects to the connect flow; writes nothing' },
  },
  {
    route: '/api/auto-routing/mode',
    method: 'GET',
    audit: { kind: 'skipped', reason: READ_ONLY_GET },
  },
  {
    route: '/api/code-indexing/enabled',
    method: 'GET',
    audit: { kind: 'skipped', reason: READ_ONLY_GET },
  },
  {
    route: '/api/integrations/google/disconnect',
    method: 'GET',
    audit: { kind: 'skipped', reason: 'redirects with method_not_allowed; writes nothing' },
  },
  {
    route: '/api/organizations/[id]/browser-policy',
    method: 'GET',
    audit: { kind: 'skipped', reason: READ_ONLY_GET },
  },
  {
    route: '/api/organizations/[id]/defaults',
    method: 'GET',
    audit: { kind: 'skipped', reason: READ_ONLY_GET },
  },
  {
    route: '/api/organizations/[id]/guardrails',
    method: 'GET',
    audit: { kind: 'skipped', reason: READ_ONLY_GET },
  },
  {
    route: '/api/organizations/[id]/modes',
    method: 'GET',
    audit: { kind: 'skipped', reason: READ_ONLY_GET },
  },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesRoute(pattern: string, route: string): boolean {
  if (pattern.includes('[')) {
    const expression = escapeRegExp(pattern).replace(/\\\[[^\]]+\\\]/g, '[^/]+');
    return new RegExp(`^${expression}$`).test(route);
  }
  if (!pattern.endsWith('*')) return route === pattern;
  const prefix = pattern.slice(0, -1);
  if (prefix.startsWith('/')) {
    return route === prefix || route.startsWith(`${prefix}/`);
  }
  return route.startsWith(prefix);
}

function matchScore(pattern: string): number {
  return pattern.endsWith('*') ? pattern.length - 1 : Number.MAX_SAFE_INTEGER;
}

export function findPrivilegedInventoryEntry(params: {
  surface: PrivilegedSurface;
  route: string;
  access?: PrivilegedAccessKind;
}): PrivilegedInventoryEntry | undefined {
  const candidates = privilegedInventory.filter(
    entry =>
      entry.surface === params.surface &&
      matchesRoute(entry.route, params.route) &&
      (params.access === undefined || entry[params.access] !== undefined)
  );
  return candidates.sort((a, b) => matchScore(b.route) - matchScore(a.route))[0];
}

export function actionClassForEntry(
  entry: PrivilegedInventoryEntry | undefined,
  access: PrivilegedAccessKind
): PrivilegedActionClass {
  return (
    entry?.[access] ??
    entry?.actionClass ??
    (access === 'read' ? 'platform_read' : 'platform_write')
  );
}

/**
 * The target kind the inventory expects for this entry. A generic guard reads
 * no row, so it binds the kind the route policy names and leaves the id null.
 */
export function targetKindForEntry(
  entry: PrivilegedInventoryEntry | undefined
): PrivilegedTargetKind {
  return entry?.target ?? 'none';
}

/**
 * The one input field the resolver of each account-area admin procedure reads
 * to name the account it acts on. Every procedure in the area takes `userId`
 * except the two listed here, so the binding always names the value the
 * resolver acts on and no other key in the body can name a target.
 */
const ACCOUNT_AREA_ID_FIELD = 'userId';

/**
 * Per-procedure overrides for any admin-tier procedure, not only `admin.*`:
 * the validated input field the resolver reads to find the record it acts
 * on, or `null` for a procedure that names no single record. A procedure
 * absent from this map and outside the account area names no target either.
 *
 * The organization mutations below reach the shared organization admission
 * with the same `organizationId` after the admin guard. Binding the guard's
 * operation proof to that organization lets the later staff check reuse it;
 * an unbound proof never covers a check that names an organization, so it
 * would demand a second proof.
 */
export const TARGET_ID_FIELD_BY_ADMIN_PROCEDURE: Record<string, string | null> = {
  'admin.users.addNote': 'kilo_user_id',
  'admin.users.deleteNote': 'note_id',
  'admin.utsAccount.importAccount': 'userId',
  'admin.utsAccount.retireUtsOnlyAccount': 'userId',
  'admin.utsRecovery.clear': 'userId',
  'admin.signingKeys.revoke': 'kid',
  'admin.chatGptReservations.release': 'reservationId',
  'admin.claudeBilling.unlink': 'userProfileId',

  'admin.internalBotUsers.create': 'organizationId',
  'admin.internalBotUsers.provisionCiBots': null,
  'admin.internalBotUsers.ensureInternalBot': 'bot',
  'admin.internalBotUsers.remove': 'userId',
  'admin.serviceAccounts.create': 'organizationId',
  'admin.serviceAccounts.update': 'organizationId',
  'admin.serviceAccounts.setStatus': 'organizationId',
  'admin.serviceAccounts.delete': 'organizationId',
  'admin.salesDemo.reset': 'organizationId',
  'admin.readProxy.revokeToken': 'tokenId',
  'admin.readProxy.revokeAllForUser': 'targetUserId',
  'admin.secrets.executeWrite': 'requestId',
  'admin.secrets.executeDelete': 'requestId',
  'admin.ossSponsorship.addExistingOrgToOss': 'organizationId',
  'admin.supportAccess.request': 'organizationId',
  // `emergencyIssue` binds a derived target (organization + effective
  // duration) below, so it names no single input field here.
  'codingPlans.adminReplaceInventoryCredential': 'inventoryKeyId',
  'codingPlans.adminReplaceRevocationCredential': 'inventoryKeyId',
  'organizations.reviewAgent.triggerBitbucketCodeReview': 'organizationId',
  'organizations.sso.addSsoDomain': 'organizationId',
  'organizations.sso.createConfig': 'organizationId',
  'organizations.sso.deleteConfig': 'organizationId',
  'organizations.sso.generateAdminPortalLink': 'organizationId',
  'organizations.sso.removeSsoDomain': 'organizationId',
  'organizations.updatePlan': 'organizationId',
  'organizations.updateSeatsRequired': 'organizationId',
};

/** The input field that procedure's resolver reads, or null when it has none. */
export function targetIdFieldForAdminProcedure(path: string): string | null {
  if (Object.hasOwn(TARGET_ID_FIELD_BY_ADMIN_PROCEDURE, path)) {
    return TARGET_ID_FIELD_BY_ADMIN_PROCEDURE[path] ?? null;
  }
  return path.startsWith('admin.users.') ? ACCOUNT_AREA_ID_FIELD : null;
}

/**
 * Admin procedures whose operation is named by the scope the input grants, not by one record
 * id. The binding id renders that scope canonically, so a proof confirmed for one scope never
 * covers a request for another. A minted read-proxy token is named by its service (`db` when the
 * input omits it, as the resolver's schema defaults), for R2 by the buckets it may read, and by
 * its lifetime (7 days when omitted), so a proof for a 1-day token never mints a 30-day one.
 */
type DerivedTarget = { kind: PrivilegedTargetKind; id: (input: unknown) => string | null };

const DERIVED_TARGET_BY_ADMIN_PROCEDURE: Record<string, DerivedTarget> = {
  'admin.readProxy.mintToken': { kind: 'service', id: readProxyMintScope },
  'admin.bulkUserCredits.grantBulkCredits': { kind: 'none', id: bulkCreditsDigest },
  'admin.supportAccess.emergencyIssue': { kind: 'organization', id: emergencyIssueScope },
  'admin.secrets.executeWrite': { kind: 'none', id: secretWriteDigest },
  'admin.users.setAdminPermissions': { kind: 'user', id: adminPermissionsDigest },
  'admin.users.setPlatformAdminAccess': { kind: 'user', id: platformAdminAccessDigest },
  'admin.users.setKFactoryAccess': { kind: 'user', id: kfactoryAccessDigest },
  'admin.internalBotUsers.provisionCiBots': { kind: 'none', id: provisionCiBotsDigest },
};

function recordOf(input: unknown): Record<string, unknown> | null {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;
}

function payloadDigest(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * The input in canonical form for a payload digest: object keys sorted at
 * every depth and `undefined` values dropped, so a proof confirmed for one
 * payload never covers a reordered or altered one. FormData entries become
 * sorted `[name, value]` pairs, with a file named by its metadata.
 */
function canonicalPayloadForDigest(value: unknown): unknown {
  if (typeof FormData !== 'undefined' && value instanceof FormData) {
    const entries = [...value.entries()].map(([name, entry]) => [
      name,
      typeof entry === 'string' ? entry : `<file:${entry.name}:${entry.size}:${entry.type}>`,
    ]);
    entries.sort((a, b) => `${a[0]}\0${a[1]}`.localeCompare(`${b[0]}\0${b[1]}`));
    return entries;
  }
  if (Array.isArray(value)) return value.map(canonicalPayloadForDigest);
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const canonical: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) canonical[key] = canonicalPayloadForDigest(record[key]);
    }
    return canonical;
  }
  return value;
}

/**
 * The digest target of the fallback binding below: a digest of the exact
 * non-empty input, or null when the input names nothing (absent, null, an
 * empty object, array or FormData), so an empty-input procedure keeps the
 * unbound proof it had.
 */
function payloadInputDigest(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (typeof FormData !== 'undefined' && input instanceof FormData) {
    if ([...input.entries()].length === 0) return null;
  } else if (Array.isArray(input)) {
    if (input.length === 0) return null;
  } else if (typeof input === 'object') {
    if (Object.keys(input).length === 0) return null;
  }
  return payloadDigest(canonicalPayloadForDigest(input));
}

/**
 * The target a secret-write proof names: the change request and a digest of
 * the exact value and duplicate acknowledgement the passkey confirmed, so a
 * proof minted for one value never writes another. Only the digest is
 * stored, never the secret itself.
 */
function secretWriteDigest(input: unknown): string | null {
  const record = recordOf(input);
  if (record === null) return null;
  const { requestId, value, acknowledgeDuplicateOfShared } = record;
  if (typeof requestId !== 'string' || requestId.length === 0) return null;
  if (typeof value !== 'string' || typeof acknowledgeDuplicateOfShared !== 'boolean') return null;
  return `${requestId}/value/${payloadDigest({ value, acknowledgeDuplicateOfShared })}`;
}

const ADMIN_PERMISSION_KEYS = [
  'isSuperadmin',
  'canViewSessions',
  'canManageCredits',
  'canExportApiRequestLogs',
  'canUseInternalReadProxy',
  'canAccessFactory',
] as const;

/**
 * The target a permissions proof names: the account and a digest of the
 * exact permission changes confirmed, in a fixed key order, so a proof for
 * one grant set never applies another.
 */
function adminPermissionsDigest(input: unknown): string | null {
  const record = recordOf(input);
  if (record === null) return null;
  const { userId } = record;
  if (typeof userId !== 'string' || userId.length === 0) return null;
  const permissions = recordOf(record.permissions);
  if (permissions === null) return null;
  const canonical: Record<string, boolean> = {};
  for (const key of ADMIN_PERMISSION_KEYS) {
    const value = permissions[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') return null;
    canonical[key] = value;
  }
  if (Object.keys(canonical).length === 0) return null;
  return `${userId}/permissions/${payloadDigest(canonical)}`;
}

const PLATFORM_ADMIN_INPUT_FIELD = 'isAdmin';

/** The target a platform-admin grant/revoke proof names: the account and the direction. */
function platformAdminAccessDigest(input: unknown): string | null {
  const record = recordOf(input);
  if (record === null) return null;
  const userId = record.userId;
  const targetGrant = record[PLATFORM_ADMIN_INPUT_FIELD];
  if (typeof userId !== 'string' || userId.length === 0) return null;
  if (typeof targetGrant !== 'boolean') return null;
  return `${userId}/isAdmin/${payloadDigest({ [PLATFORM_ADMIN_INPUT_FIELD]: targetGrant })}`;
}

const KFACTORY_ACCESS_INPUT_FIELD = 'canAccessFactory';

/** The target a KFactory grant/revoke proof names: the account and the direction. */
function kfactoryAccessDigest(input: unknown): string | null {
  const record = recordOf(input);
  if (record === null) return null;
  const userId = record.userId;
  const targetGrant = record[KFACTORY_ACCESS_INPUT_FIELD];
  if (typeof userId !== 'string' || userId.length === 0) return null;
  if (typeof targetGrant !== 'boolean') return null;
  return `${userId}/canAccessFactory/${payloadDigest({ [KFACTORY_ACCESS_INPUT_FIELD]: targetGrant })}`;
}

/**
 * The target a CI-bot provisioning proof names: a digest of the requested
 * per-bot limits (sorted by bot) and the overwrite flag the passkey
 * confirmed, so a proof for one limit set never provisions another.
 */
function provisionCiBotsDigest(input: unknown): string | null {
  const record = recordOf(input);
  if (record === null) return null;
  const { limits, overwriteLimits } = record;
  if (overwriteLimits !== undefined && typeof overwriteLimits !== 'boolean') return null;
  const canonicalLimits: { bot: string; dailyLimitUsd: number }[] = [];
  if (limits !== undefined) {
    if (!Array.isArray(limits)) return null;
    for (const entry of limits) {
      const limit = recordOf(entry);
      if (limit === null) return null;
      const { bot, dailyLimitUsd } = limit;
      if (typeof bot !== 'string' || bot.length === 0) return null;
      if (typeof dailyLimitUsd !== 'number' || !Number.isFinite(dailyLimitUsd)) return null;
      canonicalLimits.push({ bot, dailyLimitUsd });
    }
    canonicalLimits.sort((a, b) => a.bot.localeCompare(b.bot));
  }
  return payloadDigest({ limits: canonicalLimits, overwriteLimits: overwriteLimits === true });
}

/**
 * The target an emergency-issue proof names: the organization and the exact
 * effective window the grant writes, formatted by the same shared helper the
 * resolver's step-up port uses, so middleware-bound and resolver-bound proofs
 * agree.
 */
function emergencyIssueScope(input: unknown): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const organizationId = record.organizationId;
  if (typeof organizationId !== 'string' || organizationId.length === 0) return null;
  const requested = record.durationSeconds;
  if (
    requested !== undefined &&
    (typeof requested !== 'number' || !Number.isInteger(requested) || requested <= 0)
  ) {
    return null;
  }
  return supportEmergencyIssueTargetId(organizationId, requested);
}

/**
 * Canonical digest of the exact validated bulk-credit fields: the normalized
 * recipient set, the amount, and the expiry. A proof confirmed for one digest
 * covers no other recipients, amount, or expiration.
 */
function bulkCreditsDigest(input: unknown): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const emails = record.emails;
  const amountUsd = record.amountUsd;
  if (!Array.isArray(emails) || typeof amountUsd !== 'number' || !Number.isFinite(amountUsd)) {
    return null;
  }
  if (emails.some(email => typeof email !== 'string')) return null;
  const expirationDate = typeof record.expirationDate === 'string' ? record.expirationDate : null;
  const recipients = [...new Set(emails.map(email => (email as string).toLowerCase()))].sort();
  return createHash('sha256')
    .update(JSON.stringify({ emails: recipients, amountUsd, expirationDate }))
    .digest('hex');
}

/**
 * `db;ttl=<days>d`, `r2:<sorted distinct buckets>;ttl=<days>d`, or
 * `r2:grants/<sha256>;ttl=<days>d` for prefix-scoped grants; null when the input names no valid
 * scope or mixes `allowedBuckets` with `allowedGrants`.
 */
function readProxyMintScope(input: unknown): string | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const service = 'service' in input && input.service !== undefined ? input.service : 'db';
  const buckets = 'allowedBuckets' in input ? input.allowedBuckets : undefined;
  const grants = 'allowedGrants' in input ? input.allowedGrants : undefined;
  const ttlDays =
    'ttlDays' in input && input.ttlDays !== undefined
      ? input.ttlDays
      : INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS;
  if (typeof service !== 'string' || service.length === 0) return null;
  if (typeof ttlDays !== 'number' || !Number.isInteger(ttlDays) || ttlDays <= 0) return null;
  if (buckets !== undefined && grants !== undefined) return null;
  const lifetime = `;ttl=${ttlDays}d`;
  if (buckets === undefined && grants === undefined) {
    return service === 'r2' ? null : `${service}${lifetime}`;
  }
  if (buckets !== undefined) {
    if (!Array.isArray(buckets) || buckets.length === 0) return null;
    const names: string[] = [];
    for (const bucket of buckets) {
      if (typeof bucket !== 'string' || bucket.length === 0) return null;
      if (!names.includes(bucket)) names.push(bucket);
    }
    return `${service}:${names.sort().join(',')}${lifetime}`;
  }
  if (!Array.isArray(grants) || grants.length === 0) return null;
  const canonical: { bucket: string; prefixes: string[] }[] = [];
  const seenBuckets = new Set<string>();
  for (const grant of grants) {
    if (typeof grant !== 'object' || grant === null || Array.isArray(grant)) return null;
    const record = grant as { bucket?: unknown; prefixes?: unknown };
    const bucket = record.bucket;
    const prefixes = record.prefixes;
    if (typeof bucket !== 'string' || bucket.length === 0 || seenBuckets.has(bucket)) return null;
    if (!Array.isArray(prefixes) || prefixes.length === 0) return null;
    const names: string[] = [];
    for (const prefix of prefixes) {
      if (typeof prefix !== 'string') return null;
      if (!names.includes(prefix)) names.push(prefix);
    }
    seenBuckets.add(bucket);
    canonical.push({ bucket, prefixes: names.sort() });
  }
  canonical.sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0));
  const digest = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  return `${service}:grants/${digest}${lifetime}`;
}

/**
 * The scope binding of a derived-scope procedure, or null when the procedure binds one input
 * field instead ({@link targetIdFieldForAdminProcedure}).
 *
 * Total fallback: a fieldless operation-class write (`sensitive_write`,
 * `support_write`, or `worker_admin` with no declared `targetIdField` and no
 * explicit derived target) binds a digest of its exact payload under kind
 * `none`, closing the gap where it would otherwise produce `{ kind, id: null }`
 * and leave its confirmation proof unbound to the payload it acts on. An empty
 * input still names no target. A procedure that declares a target-ID field
 * intentionally continues to bind that entity target in the guard instead of
 * this fallback.
 */
export function derivedTargetForAdminProcedure(path: string): DerivedTarget | null {
  if (Object.hasOwn(DERIVED_TARGET_BY_ADMIN_PROCEDURE, path)) {
    return DERIVED_TARGET_BY_ADMIN_PROCEDURE[path] ?? null;
  }
  if (targetIdFieldForAdminProcedure(path) !== null) return null;
  const actionClass = actionClassForEntry(
    findPrivilegedInventoryEntry({ surface: 'trpc', route: path, access: 'write' }),
    'write'
  );
  if (!isOperationStepUpClass(actionClass)) return null;
  return { kind: 'none', id: payloadInputDigest };
}

/**
 * The target kind each declared input field names. The binding records the
 * kind of the value it holds, so a field that names an organization is not
 * reported as an account. A note id names a record inside an account, not an
 * account, so it binds under `none`: the proof names that note and no entity.
 */
const TARGET_KIND_BY_INPUT_FIELD: Record<string, PrivilegedTargetKind> = {
  userId: 'user',
  targetUserId: 'user',
  kilo_user_id: 'user',
  organizationId: 'organization',
  note_id: 'none',
  inventoryKeyId: 'none',
  requestId: 'none',
  tokenId: 'none',
  bot: 'none',
  kid: 'none',
  reservationId: 'none',
  userProfileId: 'none',
};

/**
 * The target kind an input field names. Throws for a field with no declared
 * kind: that is a wiring error, and guessing a kind would mislabel the proof.
 */
export function targetKindForInputField(field: string): PrivilegedTargetKind {
  const kind = Object.hasOwn(TARGET_KIND_BY_INPUT_FIELD, field)
    ? TARGET_KIND_BY_INPUT_FIELD[field]
    : undefined;
  if (kind === undefined) throw new Error(`No target kind is declared for input field ${field}`);
  return kind;
}

function readInputField(input: object, field: string): unknown {
  if (typeof FormData !== 'undefined' && input instanceof FormData) return input.get(field);
  return (input as Record<string, unknown>)[field];
}

/**
 * The target id the request input names. The admin guard binds an operation
 * proof to it, so the confirmation names the record the request acts on. It
 * reads only `field`, the one the procedure's resolver reads. Returns null when
 * `field` is null, the input names no such field, is not a plain object or
 * `FormData`, or names it as anything but a non-empty string. Never throws.
 */
export function targetIdFromInput(field: string | null, input: unknown): string | null {
  if (field === null) return null;
  const isFormData = typeof FormData !== 'undefined' && input instanceof FormData;
  if (!isFormData && (typeof input !== 'object' || input === null || Array.isArray(input))) {
    return null;
  }
  const value = readInputField(input, field);
  // The client schema that echoes a binding back bounds the id at 200
  // characters, so an id outside that bound names no target here.
  return typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null;
}

export function actionClassForAdminProcedure(
  path: string,
  type: string
): {
  actionClass: PrivilegedActionClass;
  inventoryId: string | null;
  targetKind: PrivilegedTargetKind;
} {
  const access: PrivilegedAccessKind = type === 'mutation' ? 'write' : 'read';
  const entry = findPrivilegedInventoryEntry({ surface: 'trpc', route: path, access });
  return {
    actionClass: actionClassForEntry(entry, access),
    inventoryId: entry?.id ?? null,
    targetKind: targetKindForEntry(entry),
  };
}

export function actionClassForRoute(params: {
  surface: Exclude<PrivilegedSurface, 'trpc' | 'worker'>;
  route: string;
  method: string | null;
}): {
  actionClass: PrivilegedActionClass;
  inventoryId: string | null;
  targetKind: PrivilegedTargetKind;
} {
  const access: PrivilegedAccessKind =
    params.method === 'GET' || params.method === 'HEAD' ? 'read' : 'write';
  const entry = findPrivilegedInventoryEntry({
    surface: params.surface,
    route: params.route,
    access,
  });
  return {
    // An unmatched privileged REST write fails closed to the operation
    // policy (a single-use, target-bound proof) instead of the session
    // policy: a route spelling that misses the inventory must never
    // downgrade the proof a listed spelling of the same route requires.
    actionClass:
      entry === undefined && access === 'write'
        ? 'sensitive_write'
        : actionClassForEntry(entry, access),
    inventoryId: entry?.id ?? null,
    targetKind: targetKindForEntry(entry),
  };
}
