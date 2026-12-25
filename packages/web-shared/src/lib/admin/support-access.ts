/**
 * Explicit support-organization access: vocabulary, the on/off switch, and the
 * exact allowlists a support grant can reach.
 *
 * Dependency-free on purpose. `apps/web`, `packages/web-shared`, and tests all
 * import it from any runtime boundary. Database resolution lives in
 * `support-access-resolver.ts` and grant lifecycle in `apps/web`.
 */

import type { OrganizationRole } from '@kilocode/app-shared/organizations';
import type { AdminAccessSurface } from '@kilocode/web-shared/lib/admin/privileged-access';

export type SupportActionClass = 'support_read' | 'support_write';
export type SupportSurface = AdminAccessSurface;

/**
 * Provisional policy values (coordinator decisions, pending product/security
 * sign-off). Named so the PR body and later policy changes reference one place.
 */
export const SUPPORT_WRITE_APPROVAL_POLICY = 'another_requester_permission_holder_or_superadmin';
export const SUPPORT_READ_APPROVAL_POLICY = 'none';
export const SUPPORT_READ_MAX_DURATION_SECONDS = 60 * 60;
export const SUPPORT_WRITE_MAX_DURATION_SECONDS = 15 * 60;
export const SUPPORT_WRITE_REQUEST_TTL_SECONDS = 30 * 60;

/** The longest window a grant of the given class may issue. */
export function supportMaxDurationSeconds(actionClass: SupportActionClass): number {
  return actionClass === 'support_read'
    ? SUPPORT_READ_MAX_DURATION_SECONDS
    : SUPPORT_WRITE_MAX_DURATION_SECONDS;
}

/**
 * The effective window a support grant writes: an omitted duration defaults to
 * the class maximum and a larger request clamps to it. Callers that accept
 * untrusted input validate positivity before calling.
 */
export function clampSupportDuration(
  actionClass: SupportActionClass,
  requested: number | undefined
): number {
  const maximum = supportMaxDurationSeconds(actionClass);
  return Math.min(requested ?? maximum, maximum);
}

/**
 * The target id an approval proof names: the organization, the grant it approves, and the
 * window it issues.
 */
export function supportApprovalTargetId(
  organizationId: string,
  approval: { grantId: string; durationSeconds: number }
): string {
  return `${organizationId}/grant/${approval.grantId}/${approval.durationSeconds}s`;
}

/**
 * The target id an emergency-issue proof names: the organization and the exact
 * effective window it issues (defaulted to and capped at the write maximum).
 * Middleware-derived and resolver-minted proofs both use this formatter.
 */
export function supportEmergencyIssueTargetId(
  organizationId: string,
  durationSeconds?: number
): string {
  const effective = clampSupportDuration('support_write', durationSeconds);
  return `${organizationId}/duration/${effective}s`;
}

export type SupportDecision =
  | 'member'
  | 'support_grant'
  | 'deny_no_grant'
  | 'deny_not_allowlisted'
  | 'deny_action_class'
  | 'deny_never_list'
  | 'deny_actor_permission';

export type SupportAccessReason =
  | 'support_grant_required'
  | 'support_grant_expired'
  | 'support_grant_revoked'
  | 'support_access_not_allowlisted'
  | 'support_access_action_class'
  | 'support_grant_lookup_failed';

const SUPPORT_ACCESS_REASONS: readonly SupportAccessReason[] = [
  'support_grant_required',
  'support_grant_expired',
  'support_grant_revoked',
  'support_access_not_allowlisted',
  'support_access_action_class',
  'support_grant_lookup_failed',
];

export function isSupportAccessReason(value: unknown): value is SupportAccessReason {
  return typeof value === 'string' && SUPPORT_ACCESS_REASONS.some(reason => reason === value);
}

export type SupportAccessDenialAction = 'request' | 'unavailable' | 'retry';

/** What a denied platform admin can do next on the denied surface. */
export function supportAccessDenialAction(
  reason: SupportAccessReason | null
): SupportAccessDenialAction {
  switch (reason) {
    case 'support_grant_required':
    case 'support_grant_expired':
    case 'support_grant_revoked':
      return 'request';
    case 'support_grant_lookup_failed':
      return 'retry';
    default:
      return 'unavailable';
  }
}

export type SupportContext = {
  kind: 'support';
  grantId: string;
  organizationId: string;
  actionClass: SupportActionClass;
  expiresAt: string;
  supportActionId: string;
  inventoryId: string | null;
  /**
   * The parent organization whose grant admitted this child organization
   * access, or null when the grant is on the target organization itself.
   */
  inheritedFromOrganizationId: string | null;
  inheritedFromOrganizationName: string | null;
};

export type MemberAccess = {
  kind: 'member';
  role: OrganizationRole;
};

/**
 * Today's unconditional `is_admin` shortcut, preserved while support access is
 * OFF. ON never produces this kind.
 */
export type LegacyAdminAccess = {
  kind: 'legacy_admin';
  role: 'owner';
};

export type OrganizationAccess = MemberAccess | SupportContext | LegacyAdminAccess;

export function assertMemberAccess(access: OrganizationAccess): MemberAccess {
  if (access.kind !== 'member') {
    throw new Error('A member organization access context is required');
  }
  return access;
}

export function assertSupportAccess(access: OrganizationAccess): SupportContext {
  if (access.kind !== 'support') {
    throw new Error('A support organization access context is required');
  }
  return access;
}

/** Least-privilege role a support grant may stand in for. Never `owner`. */
export function supportStandInRole(
  entry: SupportAllowEntry
): 'admin' | 'billing_manager' | 'member' {
  switch (entry.standsInFor) {
    case 'manage':
      return 'admin';
    case 'billing':
      return 'billing_manager';
    case 'member':
      return 'member';
  }
}

export type SupportStandIn = 'member' | 'manage' | 'billing';
export type SupportStepUp = 'none' | 'fresh';

export type SupportAllowEntry = {
  surface: SupportSurface;
  /** Exact procedure path, REST route pattern, or named render surface. */
  key: string;
  actionClass: SupportActionClass;
  standsInFor: SupportStandIn;
  stepUp: SupportStepUp;
};

type ReadEntry = readonly [key: string, standsInFor?: SupportStandIn];
type WriteEntry = readonly [key: string, standsInFor?: SupportStandIn];

function readEntries(entries: readonly ReadEntry[]): SupportAllowEntry[] {
  return entries.map(([key, standsInFor]) => ({
    surface: key.startsWith('/') ? 'rest' : 'trpc',
    key,
    actionClass: 'support_read',
    standsInFor: standsInFor ?? 'member',
    stepUp: 'none',
  }));
}

function writeEntries(entries: readonly WriteEntry[]): SupportAllowEntry[] {
  return entries.map(([key, standsInFor]) => ({
    surface: 'trpc',
    key,
    actionClass: 'support_write',
    standsInFor: standsInFor ?? 'manage',
    stepUp: 'fresh',
  }));
}

const ORGANIZATION_READS: readonly ReadEntry[] = [
  ['organizations.withMembers'],
  ['organizations.trialStatus'],
  ['organizations.usageStats'],
  ['usageAnalytics.getCoverage'],
  ['usageAnalytics.getSummary', 'billing'],
  ['usageAnalytics.getTimeseries', 'billing'],
  ['usageAnalytics.getBreakdown', 'billing'],
  ['usageAnalytics.getTable', 'billing'],
  ['usageAnalytics.getDashboard', 'billing'],
  ['usageAnalytics.getBenchmarkCharges', 'billing'],
  ['usageAnalytics.resolveOrgUsers', 'billing'],
  ['organizations.creditTransactions', 'billing'],
  ['organizations.creditTransactionsPage', 'billing'],
  ['organizations.getCreditBlocks'],
  ['organizations.getExpiringCredits'],
  ['organizations.seats'],
  ['organizations.subscription.get', 'billing'],
  ['organizations.subscription.getLatestSeatPurchaseStatus'],
  ['organizations.subscription.getBillingHistory', 'billing'],
  ['organizations.settings.listAvailableModels'],
  ['organizations.settings.getProvidersAndModelsSummary'],
  ['organizations.auditLogs.list', 'billing'],
  ['organizations.auditLogs.getActionTypes', 'billing'],
  ['organizations.auditLogs.getSummary', 'billing'],
  ['organizations.groups.list'],
  ['organizations.groups.get', 'billing'],
  ['organizations.groups.getPolicySettings', 'billing'],
  ['organizations.guardrails.get', 'manage'],
  ['organizations.mcpGuardrails.list', 'manage'],
  ['organizations.modes.list'],
  ['organizations.modes.getById'],
  ['organizations.sso.getConfig', 'manage'],
  ['organizations.usageDetails.getFeatureAdoption'],
  ['organizations.usageDetails.getRecommendations'],
  ['organizations.usageDetails.getAIAdoptionTimeseries'],
  ['organizations.reviewAgent.getCouncilEntitlement'],
  ['organizations.reviewAgent.getBitbucketReadiness'],
  ['organizations.reviewAgent.getGitHubStatus'],
  ['organizations.reviewAgent.listGitHubRepositories'],
  ['organizations.reviewAgent.getGitLabStatus'],
  ['organizations.reviewAgent.listGitLabRepositories'],
  ['organizations.reviewAgent.getReviewConfig'],
  ['organizations.securityAgent.getPermissionStatus'],
  ['organizations.securityAgent.getConfig'],
  ['organizations.securityAgent.getRepositories'],
  ['organizations.securityAgent.listFindings'],
  ['organizations.securityAgent.getFinding'],
  ['organizations.securityAgent.getFindingStatuses'],
  ['organizations.securityAgent.getStats'],
  ['organizations.securityAgent.getDashboardStats'],
  ['organizations.securityAgent.getLastSyncTime'],
  ['organizations.securityAgent.getAnalysis'],
  ['organizations.securityAgent.getCommandStatus'],
  ['organizations.securityAgent.getCommandStatuses'],
  ['organizations.securityAgent.listActiveCommands'],
  ['organizations.securityAgent.getOrphanedRepositories'],
  ['organizations.securityAgent.getAutoDismissEligible'],
  ['organizations.securityAgent.getAuditReport', 'billing'],
  ['githubApps.listOrganizationInstallations'],
  ['codeIndexing.search'],
  ['codeIndexing.getManifest'],
  ['codeIndexing.getOrganizationStats'],
  ['codeIndexing.getProjectFiles'],
];

const REST_READS: readonly ReadEntry[] = [
  ['/api/organizations/[id]/defaults'],
  ['/api/organizations/[id]/modes'],
  ['/api/organizations/[id]/guardrails'],
  ['/api/organizations/[id]/browser-policy'],
];

const SERVER_COMPONENT_READS: readonly ReadEntry[] = [
  ['/organizations/[id]'],
  ['/organizations/[id]/usage-details'],
];

const ORGANIZATION_WRITES: readonly WriteEntry[] = [
  ['organizations.settings.updateAllowLists', 'manage'],
  ['organizations.settings.updateDefaultModel', 'manage'],
  ['organizations.settings.updateBrowserControl', 'manage'],
  ['organizations.settings.configureOrganizationDefaultBehavior', 'manage'],
  ['organizations.reviewAgent.patchReviewConfig', 'manage'],
  ['organizations.reviewAgent.toggleReviewAgent', 'manage'],
  ['organizations.reviewAgent.triggerBitbucketCodeReview', 'manage'],
  ['organizations.securityAgent.saveConfig', 'billing'],
  ['organizations.securityAgent.setEnabled', 'billing'],
  ['organizations.members.resendInvite', 'manage'],
];

export const SUPPORT_READ_ALLOWLIST: readonly SupportAllowEntry[] = [
  ...readEntries(ORGANIZATION_READS),
  ...readEntries(REST_READS),
  ...SERVER_COMPONENT_READS.map(([key]) => ({
    surface: 'server-component' as const,
    key,
    actionClass: 'support_read' as const,
    standsInFor: 'member' as const,
    stepUp: 'none' as const,
  })),
];

export const SUPPORT_WRITE_ALLOWLIST: readonly SupportAllowEntry[] =
  writeEntries(ORGANIZATION_WRITES);

/**
 * Surfaces that never accept a support grant, whatever its action class. Kept
 * disjoint from both allowlists by test. Credential issuers, payments, OAuth
 * connects, and destructive org/account operations belong here.
 */
export const SUPPORT_NEVER_KEYS: readonly string[] = [
  '/api/organizations/[id]/user-tokens',
  '/api/auth/resource-token',
  '/api/claw/openclaw-export',
  '/data-exports',
  '/payments/topup',
  '/payments/topup/success',
  'organizations.autoTopUp.toggle',
  'organizations.autoTopUp.changePaymentMethod',
  'organizations.autoTopUp.updateAmount',
  'organizations.autoTopUp.updateThreshold',
  'organizations.autoTopUp.removePaymentMethod',
  'organizations.subscription.cancel',
  'organizations.subscription.updateSeatCount',
  'organizations.subscription.changeBillingCycle',
  'organizations.subscription.getCustomerPortalUrl',
  'organizations.subscription.getSubscriptionStripeUrl',
  'organizations.billingDetails.get',
  'organizations.billingDetails.updateCustomer',
  'organizations.billingDetails.addTaxId',
  'organizations.billingDetails.deleteTaxId',
  'organizations.kiloPass.createCheckout',
  'organizations.kiloPass.cancel',
  'organizations.admin.delete',
  'organizations.bitbucket.connect',
  'organizations.bitbucket.replaceToken',
  'organizations.sso.createConfig',
  'organizations.sso.addSsoDomain',
  'organizations.sso.removeSsoDomain',
  'organizations.sso.deleteConfig',
  'organizations.members.invite',
  'organizations.members.update',
  'organizations.members.remove',
  'organizations.members.setChildMemberships',
  'githubApps.cancelPendingInstallation',
  'gitlab.connectWithPAT',
  'dolthub.getInstallationCredentials',
  'organizations.reviewAgent.rotateGitLabWebhookSecret',
  'byok.create',
  'byok.update',
  'byok.delete',
  'organizations.cloudAgentNext.createWorktreeChat',
  'organizations.kiloclaw.createAgent',
  'organizations.kiloclaw.destroy',
  'organizations.kiloclaw.deleteAgent',
];

const ALLOWLIST_BY_KEY = new Map(
  [...SUPPORT_READ_ALLOWLIST, ...SUPPORT_WRITE_ALLOWLIST].map(entry => [
    `${entry.surface}:${entry.key}:${entry.actionClass}`,
    entry,
  ])
);

/**
 * Exact-key lookup. REST patterns may contain a bracketed segment such as
 * `[id]`, which matches one concrete segment; there are no wildcards.
 */
export function findSupportAllowEntry(params: {
  surface: SupportSurface;
  key: string;
  actionClass: SupportActionClass;
}): SupportAllowEntry | undefined {
  const direct = ALLOWLIST_BY_KEY.get(`${params.surface}:${params.key}:${params.actionClass}`);
  if (direct) return direct;
  for (const entry of [...SUPPORT_READ_ALLOWLIST, ...SUPPORT_WRITE_ALLOWLIST]) {
    if (entry.surface !== params.surface || entry.actionClass !== params.actionClass) continue;
    if (restPatternMatches(entry.key, params.key)) return entry;
  }
  return undefined;
}

function restPatternMatches(pattern: string, route: string): boolean {
  if (!pattern.includes('[')) return pattern === route;
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const expression = escaped.replace(/\\\[[^\]]+\\\]/g, '[^/]+');
  return new RegExp(`^${expression}$`).test(route);
}

export function isSupportNeverKey(key: string): boolean {
  return SUPPORT_NEVER_KEYS.includes(key);
}

export function supportEntrySatisfiesRoles(
  entry: SupportAllowEntry,
  roles: readonly string[] | undefined
): boolean {
  if (!roles || roles.length === 0) return true;
  // The stand-in is one concrete role; it must itself be allowed. A manage
  // stand-in is `admin`, so it never satisfies an owner-only set.
  return roles.includes(supportStandInRole(entry));
}

/**
 * Narrow step-up port. The implementation lives in `support-step-up.ts` and
 * delegates to PR2's session-bound guard.
 */
export type SupportStepUpCredential =
  | 'session'
  | 'uts_session'
  | 'human_bearer'
  | 'delegated_workload'
  | 'service_assertion';

export type SupportStepUpPort = {
  requireFresh(params: {
    userId: string;
    action:
      | 'support_read_request'
      | 'support_write_request'
      | 'support_approval'
      | 'support_emergency_issue'
      | 'support_write_use';
    /** The class the proof is minted for. A write is bound to one operation. */
    actionClass: SupportActionClass;
    /** The organization the action acts on. A write proof is bound to it. */
    organizationId: string;
    /**
     * What a `support_approval` proof is bound to beside the organization: the grant it
     * approves and the window it issues, so a proof confirmed for one grant or duration
     * covers no other. Required for `support_approval`.
     */
    approval?: { grantId: string; durationSeconds: number };
    /**
     * The effective duration an emergency issue will write. Omitted defaults to
     * and larger values clamp to the write maximum, so a proof confirmed for
     * one duration issues no other.
     */
    durationSeconds?: number;
    credential?: SupportStepUpCredential;
    webSessionId?: string | null;
    utsPasskeyVerifiedAt?: Date | null;
    route?: string | null;
    method?: string | null;
    surface?: SupportSurface;
  }): Promise<void>;
};

export const SUPPORT_REASON_MIN_LENGTH = 10;
export const SUPPORT_REASON_MAX_LENGTH = 2000;

const EMAIL_SHAPED = /[\w.+-]+@[\w-]+\.[\w.-]+/;

export type SupportReasonValidationResult =
  | { valid: true; trimmed: string }
  | { valid: false; trimmed: string; error: 'too_short' | 'too_long' | 'email' };

/**
 * Single source of truth for support-access reason rules: trimmed 10–2000
 * characters and no email addresses.
 */
export function validateSupportReason(reason: string): SupportReasonValidationResult {
  const trimmed = reason.trim();
  if (trimmed.length < SUPPORT_REASON_MIN_LENGTH) {
    return { valid: false, trimmed, error: 'too_short' };
  }
  if (trimmed.length > SUPPORT_REASON_MAX_LENGTH) {
    return { valid: false, trimmed, error: 'too_long' };
  }
  if (EMAIL_SHAPED.test(trimmed)) {
    return { valid: false, trimmed, error: 'email' };
  }
  return { valid: true, trimmed };
}
