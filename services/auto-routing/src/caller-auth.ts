import {
  AUTO_ROUTING_ORGANIZATION_HEADER,
  CUSTOM_ROUTER_ERROR_HTTP_STATUS,
  type CustomRouterErrorCode,
  type CustomRouterErrorResponse,
} from '@kilocode/auto-routing-contracts';
import {
  getWorkerDb,
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organization_user_limits,
  organization_user_usage,
  organizations,
  type OrganizationRole,
  type WorkerDb,
} from '@kilocode/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  extractBearerToken,
  formatError,
  verifyKiloTokenForResource,
  type KiloTokenPayload,
} from '@kilocode/worker-utils';
import {
  accountBalanceMicrodollars,
  createEmailDomainBlacklistCache,
  organizationMemberBalance,
  memberSpendSettings,
  requestOrganizationId,
} from '@kilocode/worker-utils/account-access';
import { KILO_GATEWAY_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { isKiloUserCredentialPepperCurrent } from '@kilocode/worker-utils/kilo-token-pepper';
import {
  organizationMembershipJoinCondition,
  parentOrganizationMembershipJoinCondition,
  parentOrganizationsTable,
  parentOrganizationMembershipsTable,
  resolveEffectiveOrganizationRole,
} from '@kilocode/worker-utils/organization-membership';
import {
  admitsInteractiveOrganizationCredentialFromRow,
  organizationSsoDomainsSql,
} from '@kilocode/worker-utils/organization-sso';
import { isInteractiveUserUtsGrant } from '@kilocode/uts-contracts';
import type { UtsUserGate } from '@kilocode/worker-uts-auth';
import * as z from 'zod';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { readAutoRoutingSecret, type StsBrokerEnv } from './secrets';
import {
  autoRoutingUserGate,
  userBearerEnv,
  utsRouteOf,
  type AutoRoutingUtsEnv,
  type CustomRouterRoute,
  type UtsRouteName,
} from './uts-route';

export class CustomRouterError extends Error {
  readonly code: CustomRouterErrorCode;
  // Set when a dependency was briefly unavailable and the same request can be retried.
  readonly retryAfterSeconds: number | null;
  // A dependency outage is not an internal fault, and a policy answer may not be cached: both
  // travel on the error so every route serializes the same response.
  readonly httpStatus: number | null;
  readonly cacheControlNoStore: boolean;

  constructor(
    code: CustomRouterErrorCode,
    message: string,
    retryAfterSeconds: number | null = null,
    response: { httpStatus?: number; cacheControlNoStore?: boolean } = {}
  ) {
    super(message);
    this.name = 'CustomRouterError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.httpStatus = response.httpStatus ?? null;
    this.cacheControlNoStore = response.cacheControlNoStore ?? false;
  }
}

export const DEPENDENCY_RETRY_AFTER_SECONDS = 5;

export function customRouterErrorResponse(error: CustomRouterError): Response {
  const headers: Record<string, string> = {};
  if (error.retryAfterSeconds !== null) {
    headers['retry-after'] = String(error.retryAfterSeconds);
  }
  if (error.cacheControlNoStore) headers['cache-control'] = 'no-store';
  return Response.json(
    { error: { code: error.code, message: error.message } } satisfies CustomRouterErrorResponse,
    {
      status: error.httpStatus ?? CUSTOM_ROUTER_ERROR_HTTP_STATUS[error.code],
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
    }
  );
}

export type Caller = {
  userId: string;
  // The request's organization context; null for a personal request.
  organizationId: string | null;
  organizationRole: OrganizationRole | null;
  userBalanceMicrodollars: number;
  // The organization's balance, read with the caller's account when an organization context is
  // present; null for a personal request or a missing organization row.
  organizationBalanceMicrodollars: number | null;
  // The caller's spendable allowance in the organization, read with the account; only an explicit
  // organization context has one.
  organizationMemberBalanceMicrodollars: number | null;
  db: WorkerDb;
};

type CallerEnv = Pick<Env, 'HYPERDRIVE' | 'STS'> & StsBrokerEnv & AutoRoutingUtsEnv;

const OrganizationIdSchema = z.uuid();

const emailDomainBlacklist = createEmailDomainBlacklistCache();

const monthlyUserLimits = alias(organization_user_limits, 'monthly_organization_user_limits');
const monthlyUserUsage = alias(organization_user_usage, 'monthly_organization_user_usage');

export function clearEmailDomainBlacklistCache(): void {
  emailDomainBlacklist.clear();
}

async function verifyCallerToken(
  env: CallerEnv,
  token: string,
  ctx?: SecretsExecutionContext
): Promise<KiloTokenPayload> {
  const secret = await readAutoRoutingSecret(env, 'NEXTAUTH_SECRET', ctx);
  if (!secret) throw new Error("Secret 'NEXTAUTH_SECRET' is not configured");
  let payload: KiloTokenPayload;
  try {
    // The CLI presents its gateway token, so accept exactly the audiences the gateway accepts.
    payload = await verifyKiloTokenForResource(token, secret, {
      audience: KILO_GATEWAY_AUDIENCE,
      mode: 'allow-legacy',
    });
  } catch {
    throw new CustomRouterError('unauthorized', 'Invalid token');
  }
  // Runtime-scoped tokens need a proxy attestation that only the gateway verifies.
  if (payload.runtimeAuthorization !== undefined) {
    throw new CustomRouterError('unauthorized', 'Invalid token');
  }
  return payload;
}

const callerUserSelection = {
  api_token_pepper: kilocode_users.api_token_pepper,
  blocked_at: kilocode_users.blocked_at,
  blocked_reason: kilocode_users.blocked_reason,
  google_user_email: kilocode_users.google_user_email,
  total_microdollars_acquired: kilocode_users.total_microdollars_acquired,
  microdollars_used: kilocode_users.microdollars_used,
  is_bot: kilocode_users.is_bot,
};

type CallerUserRow = {
  api_token_pepper: string | null;
  blocked_at: string | null;
  blocked_reason: string | null;
  google_user_email: string;
  total_microdollars_acquired: number;
  microdollars_used: number;
  is_bot: boolean;
};

type CallerOrganizationRow = CallerUserRow & {
  organization_id: string | null;
  organization_deleted_at: string | null;
  organization_parent_organization_id: string | null;
  organization_external_org_id: string | null;
  organization_total_microdollars_acquired: number | null;
  organization_microdollars_used: number | null;
  organization_require_seats: boolean | null;
  settings: typeof organizations.$inferSelect.settings;
  byok_microdollar_usage: number | null;
  monthly_byok_microdollar_usage: number | null;
  organization_domains: string[];
  parent_id: string | null;
  parent_deleted_at: string | null;
  parent_parent_organization_id: string | null;
  parent_external_org_id: string | null;
  parent_domains: string[];
  direct_role: OrganizationRole | null;
  inherited_role: OrganizationRole | null;
  service_account_id: string | null;
  service_account_status: string | null;
  service_account_deleted_at: string | null;
  microdollar_limit: number | null;
  microdollar_usage: number | null;
  monthly_microdollar_limit: number | null;
  monthly_microdollar_usage: number | null;
};

async function loadCallerUserRow(db: WorkerDb, userId: string): Promise<CallerUserRow | undefined> {
  const [row] = await db
    .select(callerUserSelection)
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .limit(1);
  return row;
}

// Every organization-context lookup authenticates the same user and reads the user's direct and
// inherited membership, organization balance, member allowance, service-account status, and the
// organization and parent SSO rows. All of those are primary-key or unique-index lookups, so one
// statement answers the whole request.
async function loadCallerOrganizationRow(
  db: WorkerDb,
  userId: string,
  organizationId: string
): Promise<CallerOrganizationRow | undefined> {
  const [row] = await db
    .select({
      ...callerUserSelection,
      organization_id: organizations.id,
      organization_deleted_at: organizations.deleted_at,
      organization_parent_organization_id: organizations.parent_organization_id,
      organization_external_org_id: organizations.external_org_id,
      organization_total_microdollars_acquired: organizations.total_microdollars_acquired,
      organization_microdollars_used: organizations.microdollars_used,
      organization_require_seats: organizations.require_seats,
      settings: memberSpendSettings,
      byok_microdollar_usage: organization_user_usage.byok_microdollar_usage,
      monthly_byok_microdollar_usage: monthlyUserUsage.byok_microdollar_usage,
      organization_domains: organizationSsoDomainsSql(organizations.id),
      parent_id: parentOrganizationsTable.id,
      parent_deleted_at: parentOrganizationsTable.deleted_at,
      parent_parent_organization_id: parentOrganizationsTable.parent_organization_id,
      parent_external_org_id: parentOrganizationsTable.external_org_id,
      parent_domains: organizationSsoDomainsSql(parentOrganizationsTable.id),
      direct_role: organization_memberships.role,
      inherited_role: parentOrganizationMembershipsTable.role,
      service_account_id: organization_service_accounts.id,
      service_account_status: organization_service_accounts.status,
      service_account_deleted_at: organization_service_accounts.deleted_at,
      microdollar_limit: organization_user_limits.microdollar_limit,
      microdollar_usage: organization_user_usage.microdollar_usage,
      monthly_microdollar_limit: monthlyUserLimits.microdollar_limit,
      monthly_microdollar_usage: monthlyUserUsage.microdollar_usage,
    })
    .from(kilocode_users)
    .leftJoin(organizations, eq(organizations.id, organizationId))
    .leftJoin(
      organization_memberships,
      organizationMembershipJoinCondition({
        kiloUserId: userId,
        organizationIdColumn: organizations.id,
      })
    )
    .leftJoin(
      parentOrganizationsTable,
      eq(parentOrganizationsTable.id, organizations.parent_organization_id)
    )
    .leftJoin(
      parentOrganizationMembershipsTable,
      and(
        parentOrganizationMembershipJoinCondition(userId),
        isNull(parentOrganizationsTable.deleted_at)
      )
    )
    .leftJoin(
      organization_service_accounts,
      and(
        eq(organization_service_accounts.kilo_user_id, userId),
        eq(organization_service_accounts.organization_id, organizations.id)
      )
    )
    .leftJoin(
      organization_user_limits,
      and(
        eq(organization_user_limits.organization_id, organizations.id),
        eq(organization_user_limits.kilo_user_id, userId),
        eq(organization_user_limits.limit_type, 'daily')
      )
    )
    .leftJoin(
      organization_user_usage,
      and(
        eq(organization_user_usage.organization_id, organizations.id),
        eq(organization_user_usage.kilo_user_id, userId),
        eq(organization_user_usage.limit_type, 'daily'),
        eq(organization_user_usage.usage_date, sql`(now() AT TIME ZONE 'UTC')::date`)
      )
    )
    .leftJoin(
      monthlyUserLimits,
      and(
        eq(monthlyUserLimits.organization_id, organizations.id),
        eq(monthlyUserLimits.kilo_user_id, userId),
        eq(monthlyUserLimits.limit_type, 'monthly')
      )
    )
    .leftJoin(
      monthlyUserUsage,
      and(
        eq(monthlyUserUsage.organization_id, organizations.id),
        eq(monthlyUserUsage.kilo_user_id, userId),
        eq(monthlyUserUsage.limit_type, 'monthly'),
        eq(monthlyUserUsage.usage_date, sql`date_trunc('month', now() AT TIME ZONE 'UTC')::date`)
      )
    )
    .where(eq(kilocode_users.id, userId))
    .limit(1);
  return row;
}

function organizationMemberBalanceMicrodollars(row: CallerOrganizationRow): number {
  // Billing managers manage credits but cannot spend them; a spend allowance requires a direct
  // membership in the live organization.
  if (
    row.organization_id === null ||
    row.organization_deleted_at !== null ||
    row.direct_role === null ||
    row.direct_role === 'billing_manager'
  ) {
    return 0;
  }
  // A service account may spend only while active and not deleted.
  if (
    row.service_account_id !== null &&
    (row.service_account_status !== 'active' || row.service_account_deleted_at !== null)
  ) {
    return 0;
  }
  return organizationMemberBalance({
    settings: row.settings,
    byok_microdollar_usage: row.byok_microdollar_usage,
    monthly_byok_microdollar_usage: row.monthly_byok_microdollar_usage,
    microdollar_limit: row.microdollar_limit,
    microdollar_usage: row.microdollar_usage,
    monthly_microdollar_limit: row.monthly_microdollar_limit,
    monthly_microdollar_usage: row.monthly_microdollar_usage,
    is_bot: row.is_bot,
    require_seats: row.organization_require_seats ?? false,
    total_microdollars_acquired: row.organization_total_microdollars_acquired ?? 0,
    microdollars_used: row.organization_microdollars_used ?? 0,
  }).balanceMicrodollars;
}

// Both credentials still need a live account, an allowed email domain and effective membership
// in the request's organization. Only the legacy credential carries a pepper to compare.
export async function authenticateCaller(
  env: CallerEnv,
  headers: Headers,
  route: CustomRouterRoute,
  ctx?: SecretsExecutionContext,
  gate: UtsUserGate<UtsRouteName> = autoRoutingUserGate
): Promise<Caller | Response> {
  const token = extractBearerToken(headers.get('authorization'));
  const headerOrganizationId = headers.get(AUTO_ROUTING_ORGANIZATION_HEADER);
  // The header selects the organization contract, so a token bound to another organization (or
  // to none) is refused before any account or membership read.
  const credential = await gate.decide(
    token,
    userBearerEnv(env),
    utsRouteOf(route, headerOrganizationId),
    promise => ctx?.waitUntil(promise),
    headerOrganizationId ?? undefined
  );
  if (credential.kind === 'refused') return credential.response;
  let legacyPayload: KiloTokenPayload | undefined;
  let userId: string;
  let organizationId: string | null;
  if (credential.kind === 'legacy') {
    if (!token) throw new CustomRouterError('unauthorized', 'Authentication required');
    legacyPayload = await verifyCallerToken(env, token, ctx);
    userId = legacyPayload.kiloUserId;
    // The signed claim outranks the mutable header, as it does for every legacy Kilo bearer.
    organizationId =
      requestOrganizationId(legacyPayload.organizationId, headerOrganizationId) ?? null;
  } else {
    userId = credential.caller.userId;
    // The gate already matched this against the header: the organization it names, or none.
    organizationId = credential.caller.org;
  }

  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 2_000 });
  // A non-UUID organization id never reaches the uuid column: the account read uses the user row
  // alone and the id is rejected after the account and blocked-domain checks.
  const organizationIdValid =
    organizationId !== null && OrganizationIdSchema.safeParse(organizationId).success;
  let organizationRow: CallerOrganizationRow | undefined;
  let user: CallerUserRow | undefined;
  if (organizationIdValid && organizationId !== null) {
    organizationRow = await loadCallerOrganizationRow(db, userId, organizationId);
    user = organizationRow;
  } else {
    user = await loadCallerUserRow(db, userId);
  }
  if (
    !user ||
    (legacyPayload && !isKiloUserCredentialPepperCurrent(legacyPayload, user.api_token_pepper))
  ) {
    throw new CustomRouterError('unauthorized', 'Invalid token');
  }
  // This Worker does not depend on @kilocode/web-shared, so the account availability rule is
  // applied here before any routing work runs.
  if (user.blocked_at || user.blocked_reason) {
    throw new CustomRouterError('forbidden', 'Access denied');
  }
  // Fail closed: without the blocked-domain answer this request cannot be admitted.
  const blacklisted = await emailDomainBlacklist
    .isBlacklisted(db, user.google_user_email)
    .catch((error: unknown) => {
      console.warn(
        JSON.stringify({
          event: 'auto_routing_blacklisted_domains_read_failed',
          ...formatError(error),
        })
      );
      throw new CustomRouterError(
        'internal_error',
        'Account checks are temporarily unavailable',
        DEPENDENCY_RETRY_AFTER_SECONDS
      );
    });
  if (blacklisted) throw new CustomRouterError('forbidden', 'Access denied');

  let organizationRole: OrganizationRole | null = null;
  let organizationBalanceMicrodollars: number | null = null;
  let organizationMemberBalanceMicrodollarsValue: number | null = null;
  if (organizationId !== null) {
    if (!organizationIdValid) {
      throw new CustomRouterError('invalid_request', 'Invalid organization ID');
    }
    const row = organizationRow;
    if (row === undefined || row.organization_id === null || row.organization_deleted_at !== null) {
      throw new CustomRouterError('forbidden', 'Not a member of the organization');
    }
    const rowOrganizationId = row.organization_id;
    // The organization context resolves through the effective-membership rule: a direct
    // membership in a live organization, or a permitted parent-organization role on a live
    // parent.
    const inheritedRole = row.parent_deleted_at === null ? row.inherited_role : null;
    const role = resolveEffectiveOrganizationRole(row.direct_role, inheritedRole);
    if (role === null) {
      throw new CustomRouterError('forbidden', 'Not a member of the organization');
    }
    organizationRole = role;
    organizationBalanceMicrodollars = accountBalanceMicrodollars({
      total_microdollars_acquired: row.organization_total_microdollars_acquired ?? 0,
      microdollars_used: row.organization_microdollars_used ?? 0,
    });
    organizationMemberBalanceMicrodollarsValue = organizationMemberBalanceMicrodollars(row);
    // An interactive user token answers to the organization's live SSO policy. A workload or
    // delegated token keeps its grant-based admission.
    if (credential.kind === 'uts' && isInteractiveUserUtsGrant(credential.claims)) {
      let admitted: boolean;
      try {
        admitted = await admitsInteractiveOrganizationCredentialFromRow(db, {
          organizationId,
          organization: {
            id: rowOrganizationId,
            deletedAt: row.organization_deleted_at,
            domains: row.organization_domains,
            parentOrganizationId: row.organization_parent_organization_id,
            parentId: row.parent_id,
            parentDeletedAt: row.parent_deleted_at,
            parentDomains: row.parent_domains,
            parentParentOrganizationId: row.parent_parent_organization_id,
            workosOrganizationId: row.organization_external_org_id,
            parentWorkosOrganizationId: row.parent_external_org_id,
          },
          amr: credential.claims.amr,
          ...(credential.claims.org !== undefined && {
            tokenOrganizationId: credential.claims.org,
          }),
          ...(credential.claims.sso_org !== undefined && {
            ssoOrganizationId: credential.claims.sso_org,
          }),
        });
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: 'auto_routing_sso_policy_read_failed',
            ...formatError(error),
          })
        );
        throw new CustomRouterError(
          'internal_error',
          'Account checks are temporarily unavailable',
          DEPENDENCY_RETRY_AFTER_SECONDS,
          { httpStatus: 503, cacheControlNoStore: true }
        );
      }
      if (!admitted) {
        throw new CustomRouterError('forbidden', 'Access denied', null, {
          cacheControlNoStore: true,
        });
      }
    }
  }

  return {
    userId,
    organizationId,
    organizationRole,
    userBalanceMicrodollars: accountBalanceMicrodollars(user),
    organizationBalanceMicrodollars,
    organizationMemberBalanceMicrodollars: organizationMemberBalanceMicrodollarsValue,
    db,
  };
}

// The organization pays in an organization context, within the member's allowance; otherwise
// the user pays.
export async function loadPayerBalanceUsd(caller: Caller): Promise<number> {
  if (caller.organizationId === null) return caller.userBalanceMicrodollars / 1_000_000;
  return (caller.organizationMemberBalanceMicrodollars ?? 0) / 1_000_000;
}
