import 'server-only';
import { after, NextResponse } from 'next/server';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { ORGANIZATION_BOT_ID } from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { KILO_GATEWAY_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import { interactiveSsoProof, patSsoProof } from '@kilocode/app-shared/organizations/sso-policy';
import {
  findEffectiveOrganizationSsoStatus,
  readOrganizationCredentialAccess,
} from '@kilocode/worker-utils/organization-sso';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { ipAddress } from '@vercel/functions';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { failureResult, type FailureResult } from '@kilocode/web-shared/lib/maybe-result';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  RUNTIME_PROXY_ATTESTATION_HEADER,
  verifyRuntimeProxyAttestation,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { validateGatewayBotLink, type GatewayBotLink } from './gateway-bot-link';
import type { GatewayInteractiveSso } from './gateway-interactive-sso';
import type { GatewayInternalBotBearer } from './gateway-uts-access';
import type { GatewayUtsBearerContext } from './gateway-uts-verifier';

const LEGACY_AUTH = { adminOnly: false, expectedAudience: KILO_GATEWAY_AUDIENCE };

type RefusedAuth = {
  user: null;
  authFailedResponse: NextResponse<FailureResult<string>>;
  credentialsRejected: true;
  utsRefusal: { error: string; scope?: string };
};

export type GatewayBearer =
  | { kind: 'legacy' }
  | {
      kind: 'uts';
      subject: string;
      /**
       * The organization the credential binds: a UUID pins that payer, `null` pins the personal
       * payer (a personal runtime delegation, which refuses any organization header), and absence
       * admits the header a first-party personal token selects.
       */
      boundOrganizationId?: string | null;
      /**
       * Set on an organization-bound renewable runtime delegation: the request must repeat the
       * signed organization in the header instead of billing it silently.
       */
      requireOrganizationHeader?: boolean;
      /**
       * Present on an interactive user token and on a personal PAT: the organization's live SSO
       * policy decides it. `tokenOrganizationId` is passed only when the credential binds one.
       */
      interactiveSso?: GatewayInteractiveSso;
    }
  | { kind: 'uts-org-bot'; organizationId: string; botUserId?: string }
  | {
      kind: 'uts-cimd';
      subject: string;
      organizationId: string | null;
      interactiveSso?: GatewayInteractiveSso;
    }
  | GatewayInternalBotBearer
  | ({ kind: 'uts-bot' } & GatewayBotLink)
  | {
      kind: 'uts-bot-runtime';
      subject: string;
      organizationId: string | null;
      leaseId: string;
      target: string;
      purpose?: 'slack-bot' | 'github-bot' | 'discord-bot';
    }
  | { kind: 'refused'; auth: RefusedAuth };

const LEGACY = { kind: 'legacy' } as const;
const ORGANIZATION_ID = z.uuid();

/** The organization a request names, trimmed: a blank or whitespace header names none. */
function requestedOrganizationId(headers: Headers): string | null {
  const value = headers.get(ORGANIZATION_ID_HEADER)?.trim();
  return value === undefined || value === '' ? null : value;
}

function refuse({
  status,
  error,
  reason,
  scope,
  retryAfter,
  message = error,
  guidance,
}: {
  status: number;
  error: string;
  reason: string;
  scope?: string;
  retryAfter?: string;
  message?: string;
  guidance?: string;
}): RefusedAuth {
  console.warn(`AUTH-FAIL ${status} (?): gateway bearer ${reason}`);
  const headers = new Headers({ 'cache-control': 'no-store' });
  if (error === 'invalid_token' || error === 'insufficient_scope' || error === 'invalid_request') {
    headers.set(
      'www-authenticate',
      `Bearer error="${error}"${scope === undefined ? '' : `, scope="${scope}"`}`
    );
  }
  if (retryAfter !== undefined) headers.set('retry-after', retryAfter);
  return {
    user: null,
    authFailedResponse: NextResponse.json(
      {
        ...failureResult(message),
        ...(scope !== undefined && { scope }),
        ...(guidance !== undefined && { message: guidance }),
      },
      { status, headers }
    ),
    credentialsRejected: true,
    utsRefusal: { error, ...(scope !== undefined && { scope }) },
  };
}

function invalidToken(reason: string): GatewayBearer {
  return { kind: 'refused', auth: refuse({ status: 401, error: 'invalid_token', reason }) };
}

/** The signature/feed decision is request-scoped and can also key the inference account cap. */
export function resolveGatewayBearer(
  headers: Headers,
  route?: 'ci-chat' | 'bot-chat' | 'responses' | 'other-chat' | 'system-one'
): GatewayBearer | Promise<GatewayBearer> {
  const authorization = headers.get('authorization');
  if (authorization === null) return LEGACY;
  const token = extractBearerToken(authorization);
  if (token === 'anonymous' && authorization.slice(7) === token) return LEGACY;
  if (token === null) return invalidToken('malformed_bearer');
  return resolveUtsBearer(
    authorization,
    token,
    headers,
    route && {
      requestedOrganizationId: requestedOrganizationId(headers),
      allowBot: route === 'bot-chat',
      allowBotRuntime: route !== 'system-one',
      allowCi: route === 'ci-chat' || route === 'bot-chat',
      // The per-job CI bot grant serves chat, messages and responses.
      allowCiBot: route !== 'system-one',
      allowBenchmarkBot: route !== 'system-one',
      // KWF internal bot grants call System One judge models in addition to chat and responses.
      allowInternalBot: true,
      proof: headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
      bearer: token,
      watch: route === 'ci-chat' || route === 'responses',
    }
  );
}

async function resolveUtsBearer(
  authorization: string,
  token: string,
  headers: Headers,
  chat?: GatewayUtsBearerContext
): Promise<GatewayBearer> {
  // Keep the verifier and STS/feed transport unloaded until a route has a bearer.
  if (kiloApiBearerFamily(token) === 'legacy') return LEGACY;
  const { verifyGatewayUtsBearer } = await import('./gateway-uts-verifier');
  // Only the edge-observed address keys the PAT lookup limit, regardless of the route policy.
  const result = await verifyGatewayUtsBearer(authorization, ipAddress(headers) ?? null, chat);
  return result.kind === 'refused' ? { kind: 'refused', auth: refuse(result) } : result;
}

const CI_BOT_REFUSAL = { error: 'insufficient_scope', reason: 'ci_bot_account' } as const;
const BENCHMARK_BOT_REFUSAL = { error: 'access_denied', reason: 'benchmark_account' } as const;
const WATCH_BOT_REFUSAL = { error: 'access_denied', reason: 'bot_account' } as const;

function stripGatewayAccountPrivileges<T extends typeof kilocode_users.$inferSelect>(user: T): T {
  return {
    ...user,
    is_admin: false,
    is_super_admin: false,
    can_view_sessions: false,
    can_manage_credits: false,
    can_export_api_request_logs: false,
    can_use_internal_read_proxy: false,
  };
}

type ServiceAccountAccessProbe =
  | { ok: true; membershipId: string | null; status: string | null }
  | { ok: false };

async function readServiceAccountAccess(
  subject: string,
  organizationId: string
): Promise<ServiceAccountAccessProbe> {
  try {
    const [row] = await readDb
      .select({
        membershipId: organization_memberships.id,
        status: organization_service_accounts.status,
      })
      .from(organizations)
      .leftJoin(
        organization_memberships,
        and(
          eq(organization_memberships.organization_id, organizations.id),
          eq(organization_memberships.kilo_user_id, subject)
        )
      )
      .leftJoin(
        organization_service_accounts,
        and(
          eq(organization_service_accounts.organization_id, organizations.id),
          eq(organization_service_accounts.kilo_user_id, subject),
          isNull(organization_service_accounts.deleted_at)
        )
      )
      .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
      .limit(1);
    return {
      ok: true,
      membershipId: row?.membershipId ?? null,
      status: row?.status ?? null,
    };
  } catch {
    return { ok: false };
  }
}

async function getGatewayUtsAccount(
  subject: string,
  organizationId: string | undefined,
  botRefusal?: { error: string; reason: string },
  interactiveSso?: GatewayInteractiveSso
) {
  try {
    const validOrgId =
      organizationId !== undefined && ORGANIZATION_ID.safeParse(organizationId).success;
    const saAccessPromise =
      subject.startsWith('bot-sa-') && validOrgId && interactiveSso === undefined
        ? readServiceAccountAccess(subject, organizationId)
        : null;
    const [user, saAccess] = await Promise.all([findUserById(subject, readDb), saAccessPromise]);
    if (!user) return refuse({ status: 401, error: 'invalid_token', reason: 'user_missing' });
    if (botRefusal && !user.is_bot) return refuse({ status: 403, ...botRefusal });
    if (await isUserBlacklistedByDomain(user, readDb)) {
      return refuse({
        status: 403,
        error: 'access_denied',
        reason: 'domain_blocked',
        message: 'Access denied (R0)',
      });
    }
    if (isBlockedAccount(user)) {
      return refuse({
        status: 403,
        error: 'access_denied',
        reason: 'account_blocked',
        message: 'Access denied (R1)',
      });
    }
    if (organizationId !== undefined) {
      if (!validOrgId) {
        return refuse({ status: 400, error: 'invalid_request', reason: 'invalid_organization' });
      }
      if (interactiveSso !== undefined) {
        // One read resolves membership and the organization's live SSO policy. A non-member
        // answers before any domain-authority read; a required policy then decides the token.
        const proof =
          interactiveSso.kind === 'pat'
            ? patSsoProof({
                tokenOrganizationId: interactiveSso.tokenOrganizationId,
                workosOrganizationId: interactiveSso.ssoOrganizationId,
              })
            : interactiveSsoProof({
                amr: interactiveSso.amr,
                tokenOrganizationId: interactiveSso.tokenOrganizationId,
                ...(interactiveSso.ssoOrganizationId !== undefined && {
                  workosOrganizationId: interactiveSso.ssoOrganizationId,
                }),
              });
        const access = await readOrganizationCredentialAccess(readDb, {
          kiloUserId: subject,
          organizationId,
          proof,
        });
        if (access === 'not_member') {
          return refuse({ status: 403, error: 'org_mismatch', reason: 'organization_membership' });
        }
        if (access === 'sso_required') {
          return refuse({ status: 403, error: 'access_denied', reason: 'sso_required' });
        }
      } else if (user.is_bot && saAccess !== null) {
        if (!saAccess.ok) {
          throw new Error('service account access check unavailable');
        }
        if (saAccess.membershipId === null) {
          return refuse({ status: 403, error: 'org_mismatch', reason: 'organization_membership' });
        }
        if (saAccess.status !== 'active') {
          return refuse({
            status: 403,
            error: 'access_denied',
            reason: 'service_account_suspended',
          });
        }
      } else if (
        !(await hasEffectiveOrganizationAccess(readDb, { kiloUserId: subject, organizationId }))
      ) {
        return refuse({ status: 403, error: 'org_mismatch', reason: 'organization_membership' });
      }
    }
    if (user.is_bot && subject.startsWith('bot-sa-') && saAccess === null) {
      if (organizationId === undefined) {
        return refuse({
          status: 403,
          error: 'org_mismatch',
          reason: 'service_account_org_required',
        });
      }
      const [sa] = await readDb
        .select({ status: organization_service_accounts.status })
        .from(organization_service_accounts)
        .where(
          and(
            eq(organization_service_accounts.kilo_user_id, subject),
            eq(organization_service_accounts.organization_id, organizationId),
            isNull(organization_service_accounts.deleted_at)
          )
        )
        .limit(1);
      if (!sa || sa.status !== 'active') {
        return refuse({
          status: 403,
          error: 'access_denied',
          reason: 'service_account_suspended',
        });
      }
    }
    return {
      user: stripGatewayAccountPrivileges(user),
      authFailedResponse: null,
      organizationId,
      userBearerFamily: 'uts' as const,
    };
  } catch {
    return refuse({
      status: 503,
      error: 'temporarily_unavailable',
      reason: 'account_check_unavailable',
      retryAfter: '60',
    });
  }
}

/**
 * The account an org bot key acts as. The key proves the organization, not a person, while every
 * gateway authorization reads a member row for the organization's balance and limits: its first
 * owner is that row. The key never grants the owner's admin rights, and the caller is marked as an
 * organization bot so the account cap keys on it.
 *
 * One query reads the oldest direct owner of the live organization and left-joins its account:
 * the owner is a direct member by construction, so no second membership read decides this. The
 * left join keeps the missing-account refusal: an oldest owner with no account row refuses
 * instead of falling through to the next owner.
 */
async function getGatewayUtsOrganizationBot(organizationId: string) {
  try {
    const [row] = await readDb
      .select({ user: kilocode_users })
      .from(organization_memberships)
      .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
      .leftJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.role, 'owner'),
          isNull(organizations.deleted_at)
        )
      )
      .orderBy(asc(organization_memberships.created_at))
      .limit(1);
    if (!row) {
      return refuse({
        status: 403,
        error: 'access_denied',
        reason: 'organization_bot_unavailable',
      });
    }
    if (!row.user) {
      return refuse({ status: 401, error: 'invalid_token', reason: 'user_missing' });
    }
    return {
      user: stripGatewayAccountPrivileges(row.user),
      authFailedResponse: null,
      organizationId,
      userBearerFamily: 'uts' as const,
      botId: ORGANIZATION_BOT_ID,
    };
  } catch {
    return refuse({
      status: 503,
      error: 'temporarily_unavailable',
      reason: 'account_check_unavailable',
      retryAfter: '60',
    });
  }
}

async function authorizePresentedBearer(
  bearer: Exclude<GatewayBearer, typeof LEGACY>,
  headers: Headers
) {
  if (bearer.kind === 'refused') return bearer.auth;
  if (bearer.kind === 'uts-watch' || bearer.kind === 'uts-internal-bot') {
    return getGatewayUtsAccount(bearer.subject, bearer.organizationId, WATCH_BOT_REFUSAL);
  }
  if (bearer.kind === 'uts-ci-bot') {
    return getGatewayUtsAccount(bearer.subject, bearer.organizationId, CI_BOT_REFUSAL);
  }
  if (bearer.kind === 'uts-bot') {
    const live = await validateGatewayBotLink(bearer);
    if (live === null) {
      return refuse({
        status: 503,
        error: 'temporarily_unavailable',
        reason: 'bot_link_unavailable',
        retryAfter: '60',
      });
    }
    if (!live) return refuse({ status: 403, error: 'access_denied', reason: 'bot_link_inactive' });
    return getGatewayUtsAccount(bearer.subject, bearer.organizationId ?? undefined);
  }
  if (bearer.kind === 'uts-bot-runtime') {
    // A lease serves only through the runtime proxy of its own workspace: the proxy's
    // attestation binds this exact bearer to the signed subject, the lease (its
    // authorization id is the lease sid), and the workspace target. A bare lease
    // presented from anywhere else is refused.
    const token = extractBearerToken(headers.get('authorization'));
    let secret: string;
    try {
      secret = await readNextAuthSecret();
    } catch {
      return refuse({
        status: 503,
        error: 'temporarily_unavailable',
        reason: 'bot_runtime_attestation_unavailable',
        retryAfter: '60',
      });
    }
    const attested =
      token !== null &&
      (await verifyRuntimeProxyAttestation({
        value: headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
        secret,
        audience: 'kilo-gateway',
        userId: bearer.subject,
        authorizationId: bearer.leaseId,
        resourceId: bearer.target,
        bearer: token,
      }));
    if (!attested) {
      return refuse({ status: 403, error: 'access_denied', reason: 'bot_runtime_attestation' });
    }
    const account = await getGatewayUtsAccount(bearer.subject, bearer.organizationId ?? undefined);
    // The attestation just verified this request came through the Cloud Agent
    // runtime proxy, so its streams get the proxy's first-byte keep-alive and
    // cancellation behavior.
    return account.user
      ? {
          ...account,
          cloudAgentRuntimeProxied: true,
          // The Discord service identity comes only from the lease's signed,
          // attested discord purpose; every other lease keeps plain account
          // behavior.
          ...(bearer.purpose === 'discord-bot' ? { botId: 'discord-bot' } : {}),
        }
      : account;
  }
  if (bearer.kind === 'uts-benchmark') {
    return getGatewayUtsAccount(bearer.subject, bearer.organizationId, BENCHMARK_BOT_REFUSAL);
  }
  if (bearer.kind === 'uts-cimd') {
    const requested = requestedOrganizationId(headers);
    const organizationId = bearer.organizationId?.toLowerCase();
    if (requested !== null && requested.toLowerCase() !== organizationId) {
      return refuse({ status: 403, error: 'org_mismatch', reason: 'org_in_token' });
    }
    return getGatewayUtsAccount(
      bearer.subject,
      organizationId,
      undefined,
      bearer.interactiveSso === undefined
        ? undefined
        : { ...bearer.interactiveSso, tokenOrganizationId: organizationId ?? null }
    );
  }
  if (bearer.kind === 'uts-org-bot') {
    const requested = requestedOrganizationId(headers);
    if (requested !== null && requested.toLowerCase() !== bearer.organizationId) {
      return refuse({ status: 403, error: 'org_mismatch', reason: 'bot_key_org' });
    }
    if (bearer.botUserId !== undefined) {
      return getGatewayUtsAccount(bearer.botUserId, bearer.organizationId);
    }
    return getGatewayUtsOrganizationBot(bearer.organizationId);
  }
  if (bearer.kind === 'uts') {
    const requested = requestedOrganizationId(headers) ?? undefined;
    const pinned = bearer.boundOrganizationId;
    // A pinned credential names its only payer: a personal PAT or personal runtime delegation
    // (`null`) refuses every organization header, and a signed organization admits only its own.
    if (pinned === null) {
      if (requested !== undefined) {
        return refuse({ status: 403, error: 'org_mismatch', reason: 'org_in_token' });
      }
      return getGatewayUtsAccount(bearer.subject, undefined);
    }
    const bound = pinned?.toLowerCase();
    // An organization-bound runtime delegation must repeat its signed payer: a missing header is
    // refused rather than billed silently.
    if (bearer.requireOrganizationHeader === true && requested === undefined) {
      return refuse({ status: 403, error: 'org_mismatch', reason: 'org_header_required' });
    }
    // The signed organization is the payer whether or not the request repeats it; a different
    // header is refused rather than billed.
    if (bound !== undefined && requested !== undefined && requested.toLowerCase() !== bound) {
      return refuse({ status: 403, error: 'org_mismatch', reason: 'org_in_token' });
    }
    return getGatewayUtsAccount(
      bearer.subject,
      bound ?? requested,
      undefined,
      bearer.interactiveSso === undefined
        ? undefined
        : bearer.interactiveSso.kind === 'pat'
          ? {
              ...bearer.interactiveSso,
              tokenOrganizationId: bound ?? bearer.interactiveSso.tokenOrganizationId,
            }
          : {
              ...bearer.interactiveSso,
              // A token that binds no organization proves only its own SSO sign-in; naming one here
              // would refuse every personal session before the organization's policy is read.
              ...(bound !== undefined ? { tokenOrganizationId: bound } : {}),
            }
    );
  }
  const auth = await getUserFromAuth({ ...LEGACY_AUTH, requestHeaders: headers });
  if (!auth.user) {
    auth.authFailedResponse.headers.set('cache-control', 'no-store');
    return { ...auth, authorizationRefused: true };
  }
  return auth;
}

/**
 * Authenticates a `GET /api/v1/profile` caller using a UTS `kilo-gateway:profile.read` bearer
 * token and resolves the live account, organization binding, membership, and SSO policy.
 */
export async function resolveGatewayProfileAccount(headers: Headers) {
  const authorization = headers.get('authorization');
  if (authorization === null) {
    return refuse({ status: 401, error: 'invalid_token', reason: 'missing_authorization' });
  }
  const token = extractBearerToken(authorization);
  if (token === null || kiloApiBearerFamily(token) === 'legacy') {
    return refuse({ status: 401, error: 'invalid_token', reason: 'invalid_bearer' });
  }
  // Keep the verifier and STS/feed transport unloaded until a route has a UTS bearer.
  const { verifyGatewayProfileUtsBearer } = await import('./gateway-uts-verifier');
  const bearer = await verifyGatewayProfileUtsBearer(authorization, ipAddress(headers) ?? null);
  if (bearer.kind === 'refused') return refuse(bearer);

  // Resolve the profile organization solely from the signed `org` claim for both third-party and
  // first-party tokens so a personal token can never select an organization via header.
  const organizationId =
    (bearer.kind === 'uts-cimd'
      ? bearer.organizationId
      : bearer.boundOrganizationId
    )?.toLowerCase() ?? undefined;
  const requested = requestedOrganizationId(headers);
  if (requested !== null && requested.toLowerCase() !== organizationId) {
    return refuse({ status: 403, error: 'org_mismatch', reason: 'org_in_token' });
  }
  return getGatewayUtsAccount(bearer.subject, organizationId, undefined, {
    ...bearer.interactiveSso,
    tokenOrganizationId: organizationId ?? null,
  });
}

export async function refuseVerifiedLegacyGatewayOrganization(organizationId: string | undefined) {
  const configuredPolicy = process.env.LEGACY_GATEWAY_ORG_HEADER_POLICY;
  const policy =
    configuredPolicy === 'reject_sso_orgs' || configuredPolicy === 'reject_all'
      ? configuredPolicy
      : 'allow';
  const readSsoPolicy = async () => {
    const ssoPolicy =
      organizationId === undefined
        ? 'not_checked'
        : await findEffectiveOrganizationSsoStatus(readDb, organizationId).catch(
            () => 'unavailable' as const
          );
    console.info(JSON.stringify({ event: 'legacy_gateway_org_header', policy, ssoPolicy }));
    return ssoPolicy;
  };
  if (policy !== 'reject_sso_orgs') {
    try {
      after(async () => {
        await readSsoPolicy();
      });
    } catch {
      // Outside a Next.js request, record the observation without a policy read.
      console.info(
        JSON.stringify({ event: 'legacy_gateway_org_header', policy, ssoPolicy: 'not_checked' })
      );
    }
    if (policy === 'reject_all') {
      return refuse({
        status: 403,
        error: 'access_denied',
        reason: 'legacy_organization_bearer',
        guidance: 'Sign in again to use this organization.',
      });
    }
    return;
  }

  const ssoPolicy = await readSsoPolicy();

  if (ssoPolicy === 'unavailable') {
    return refuse({
      status: 503,
      error: 'temporarily_unavailable',
      reason: 'account_check_unavailable',
      retryAfter: '60',
    });
  }
  if (ssoPolicy === 'required' || ssoPolicy === 'misconfigured') {
    return refuse({
      status: 403,
      error: 'access_denied',
      reason: 'sso_required',
      guidance: 'Sign in again using your organization’s SSO.',
    });
  }
  return undefined;
}

async function getGatewayLegacyAuth(headers: Headers) {
  const organizationHeader = requestedOrganizationId(headers);
  const token =
    organizationHeader === null ? null : extractBearerToken(headers.get('authorization'));
  if (token === null || token === 'anonymous') return getUserFromAuth(LEGACY_AUTH);

  const auth = await getUserFromAuth({ ...LEGACY_AUTH, requestHeaders: headers });
  if (!auth.user) return auth;
  // The authorized payer can come from the signed token rather than the header.
  return (await refuseVerifiedLegacyGatewayOrganization(auth.organizationId)) ?? auth;
}

export async function getGatewayUserFromAuth(headers: Headers, bearer?: GatewayBearer) {
  const decision = bearer ?? (await resolveGatewayBearer(headers));
  if (decision.kind === 'legacy') return getGatewayLegacyAuth(headers);
  return authorizePresentedBearer(decision, headers);
}

/** Public catalog routes preserve the legacy fallback only for the legacy path. */
/** The bearer the catalog route resolves; passed in so the route can see its kind too. */
export async function getGatewayCatalogAuth(headers: Headers, bearer?: GatewayBearer) {
  const decision = bearer ?? (await resolveGatewayBearer(headers));
  if (decision.kind !== 'legacy') return authorizePresentedBearer(decision, headers);
  try {
    const auth = await getGatewayLegacyAuth(headers);
    return auth.user || auth.utsRefusal ? auth : null;
  } catch {
    console.error('Gateway catalog legacy account check failed');
    return null;
  }
}
