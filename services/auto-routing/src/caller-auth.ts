import {
  AUTO_ROUTING_ORGANIZATION_HEADER,
  CUSTOM_ROUTER_ERROR_HTTP_STATUS,
  type CustomRouterErrorCode,
  type CustomRouterErrorResponse,
} from '@kilocode/auto-routing-contracts';
import {
  getWorkerDb,
  kilocode_users,
  organizations,
  type OrganizationRole,
  type WorkerDb,
} from '@kilocode/db';
import { eq } from 'drizzle-orm';
import {
  extractBearerToken,
  formatError,
  verifyKiloTokenForResource,
  type KiloTokenPayload,
} from '@kilocode/worker-utils';
import {
  accountBalanceMicrodollars,
  findOrganizationMemberBalanceRow,
  createEmailDomainBlacklistCache,
  organizationMemberBalance,
  requestOrganizationId,
} from '@kilocode/worker-utils/account-access';
import { KILO_GATEWAY_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { isKiloUserCredentialPepperCurrent } from '@kilocode/worker-utils/kilo-token-pepper';
import { findEffectiveOrganizationMemberRole } from '@kilocode/worker-utils/organization-membership';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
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
  db: WorkerDb;
};

type CallerEnv = Pick<Env, 'HYPERDRIVE' | 'STS'> & StsBrokerEnv & AutoRoutingUtsEnv;

const OrganizationIdSchema = z.uuid();

const emailDomainBlacklist = createEmailDomainBlacklistCache();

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

// A live account, an allowed email domain and effective membership in the request's organization
// are required for every caller, whatever credential or internal proxy authenticated it. Only a
// legacy bearer carries a pepper to compare.
async function loadVerifiedCallerAccount(
  env: Pick<Env, 'HYPERDRIVE'>,
  identity: { userId: string; organizationId: string | null },
  legacyPayload?: KiloTokenPayload
): Promise<Caller> {
  const { userId, organizationId } = identity;
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 2_000 });
  const [user] = await db
    .select({
      api_token_pepper: kilocode_users.api_token_pepper,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
      google_user_email: kilocode_users.google_user_email,
      total_microdollars_acquired: kilocode_users.total_microdollars_acquired,
      microdollars_used: kilocode_users.microdollars_used,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .limit(1);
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
  if (organizationId !== null) {
    if (!OrganizationIdSchema.safeParse(organizationId).success) {
      throw new CustomRouterError('invalid_request', 'Invalid organization ID');
    }
    // The organization context resolves through the effective-membership rule: a direct
    // membership, or a permitted parent-organization role on a live parent.
    organizationRole = await findEffectiveOrganizationMemberRole(db, {
      kiloUserId: userId,
      organizationId,
    });
    if (organizationRole === null) {
      throw new CustomRouterError('forbidden', 'Not a member of the organization');
    }
  }

  return {
    userId,
    organizationId,
    organizationRole,
    userBalanceMicrodollars: accountBalanceMicrodollars(user),
    db,
  };
}

/**
 * Repeats the live account and membership checks for an identity an STS-authenticated internal
 * proxy already verified. The web app enforces its own authorization before calling; this keeps
 * the Worker's rules authoritative even if that path changes.
 */
export async function loadVerifiedCaller(
  env: Pick<Env, 'HYPERDRIVE'>,
  identity: { userId: string; organizationId: string | null }
): Promise<Caller> {
  return loadVerifiedCallerAccount(env, identity);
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

  const caller = await loadVerifiedCallerAccount(env, { userId, organizationId }, legacyPayload);

  // An interactive user token answers to the organization's live SSO policy. A workload or
  // delegated token keeps its grant-based admission.
  if (
    organizationId !== null &&
    credential.kind === 'uts' &&
    isInteractiveUserUtsGrant(credential.claims)
  ) {
    let admitted: boolean;
    try {
      admitted = await admitsInteractiveOrganizationCredential(caller.db, {
        organizationId,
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

  return caller;
}

// The organization pays in an organization context, within the member's allowance; otherwise
// the user pays.
export async function loadPayerBalanceUsd(caller: Caller): Promise<number> {
  if (caller.organizationId === null) return caller.userBalanceMicrodollars / 1_000_000;
  const row = await findOrganizationMemberBalanceRow(
    caller.db,
    caller.organizationId,
    caller.userId
  );
  return row ? organizationMemberBalance(row).balanceMicrodollars / 1_000_000 : 0;
}

export async function loadOrganizationBalanceUsd(
  db: WorkerDb,
  organizationId: string
): Promise<number> {
  const [organization] = await db
    .select({
      total_microdollars_acquired: organizations.total_microdollars_acquired,
      microdollars_used: organizations.microdollars_used,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return organization ? accountBalanceMicrodollars(organization) / 1_000_000 : 0;
}
