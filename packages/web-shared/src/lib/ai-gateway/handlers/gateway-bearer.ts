import 'server-only';
import jwt from 'jsonwebtoken';
import { NextResponse } from 'next/server';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { ORGANIZATION_BOT_ID } from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { KILO_GATEWAY_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { ipAddress } from '@vercel/functions';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { failureResult, type FailureResult } from '@kilocode/web-shared/lib/maybe-result';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import {
  kiloApiBearerAcceptance,
  type KiloApiBearerAcceptance,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import {
  RUNTIME_PROXY_ATTESTATION_HEADER,
  verifyRuntimeProxyAttestation,
} from '@kilocode/worker-utils/runtime-proxy-attestation';
import { validateGatewayBotLink, type GatewayBotLink } from './gateway-bot-link';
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
  | { kind: 'legacy-in-dual' }
  | { kind: 'uts'; subject: string; boundOrganizationId?: string }
  | { kind: 'uts-org-bot'; organizationId: string }
  | { kind: 'uts-cimd'; subject: string; organizationId: string | null }
  | { kind: 'uts-watch'; subject: string; organizationId: string }
  | { kind: 'uts-ci-bot'; subject: string; organizationId: string }
  | ({ kind: 'uts-bot' } & GatewayBotLink)
  | {
      kind: 'uts-bot-runtime';
      subject: string;
      organizationId: string | null;
      leaseId: string;
      target: string;
      purpose?: 'slack-bot' | 'github-bot' | 'discord-bot';
    }
  | { kind: 'uts-benchmark'; subject: string; organizationId: string }
  | { kind: 'refused'; auth: RefusedAuth };

const LEGACY = { kind: 'legacy' } as const;
const LEGACY_IN_DUAL = { kind: 'legacy-in-dual' } as const;
const MULTIPLE_AUDIENCES = z.object({ aud: z.array(z.string()).min(2) });
const ORGANIZATION_ID = z.uuid();

function refuse({
  status,
  error,
  reason,
  scope,
  retryAfter,
  message = error,
}: {
  status: number;
  error: string;
  reason: string;
  scope?: string;
  retryAfter?: string;
  message?: string;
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
      { ...failureResult(message), ...(scope !== undefined && { scope }) },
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
  route?: 'ci-chat' | 'bot-chat' | 'responses' | 'other-chat'
): GatewayBearer | Promise<GatewayBearer> {
  const acceptance = kiloApiBearerAcceptance(process.env.KILO_GATEWAY_BEARER_ACCEPT ?? '');
  if (acceptance?.legacy && !acceptance.uts) return LEGACY;
  const authorization = headers.get('authorization');
  if (authorization === null) return LEGACY;
  const token = extractBearerToken(authorization);
  if (token === 'anonymous' && authorization.slice(7) === token) return LEGACY;
  if (acceptance === null) {
    return {
      kind: 'refused',
      auth: refuse({ status: 500, error: 'server_error', reason: 'acceptance_misconfigured' }),
    };
  }
  if (!acceptance.uts) return invalidToken('family_not_accepted');
  if (token === null) {
    return acceptance.legacy && !acceptance.singleLegacyAudience
      ? LEGACY
      : invalidToken('malformed_bearer');
  }
  return resolveDualBearer(
    authorization,
    token,
    acceptance,
    headers,
    route && {
      requestedOrganizationId: headers.get(ORGANIZATION_ID_HEADER),
      allowBot: route === 'bot-chat' && process.env.KILO_GATEWAY_BOT_INFERENCE === 'true',
      allowBotRuntime: process.env.KILO_GATEWAY_BOT_INFERENCE === 'true',
      allowCi: route === 'ci-chat' || route === 'bot-chat',
      // The per-job CI bot grant serves every inference route (chat, messages, responses).
      allowCiBot: true,
      proof: headers.get(RUNTIME_PROXY_ATTESTATION_HEADER),
      bearer: token,
      watch: route === 'ci-chat' || route === 'responses',
    }
  );
}

async function resolveDualBearer(
  authorization: string,
  token: string,
  acceptance: KiloApiBearerAcceptance,
  headers: Headers,
  chat?: GatewayUtsBearerContext
): Promise<GatewayBearer> {
  // Keep the verifier and STS/feed transport unloaded until an enabled route has a bearer.
  if (kiloApiBearerFamily(token) === 'legacy') {
    if (!acceptance.legacy) return invalidToken('family_not_accepted');
    if (!acceptance.singleLegacyAudience) return LEGACY;
    // This unverified read can only refuse. Legacy authentication still verifies the signature,
    // audience and pepper, and continues to admit the legacy format with no audience.
    try {
      if (MULTIPLE_AUDIENCES.safeParse(jwt.decode(token)).success) {
        return invalidToken('legacy_multiple_audiences');
      }
    } catch {
      return invalidToken('malformed_bearer');
    }
    return LEGACY_IN_DUAL;
  }
  const { verifyGatewayUtsBearer } = await import('./gateway-uts-verifier');
  // Only the edge-observed address keys the PAT lookup limit, regardless of the route policy.
  const result = await verifyGatewayUtsBearer(authorization, ipAddress(headers) ?? null, chat);
  return result.kind === 'refused' ? { kind: 'refused', auth: refuse(result) } : result;
}

const CI_BOT_REFUSAL = { error: 'insufficient_scope', reason: 'ci_bot_account' } as const;
const BENCHMARK_BOT_REFUSAL = { error: 'access_denied', reason: 'benchmark_account' } as const;
const WATCH_BOT_REFUSAL = { error: 'access_denied', reason: 'bot_account' } as const;

async function getGatewayUtsAccount(
  subject: string,
  organizationId: string | undefined,
  botRefusal?: { error: string; reason: string },
  organizationService = false
) {
  try {
    const user = await findUserById(subject, readDb);
    if (!user) return refuse({ status: 401, error: 'invalid_token', reason: 'user_missing' });
    if (botRefusal && !user.is_bot) return refuse({ status: 403, ...botRefusal });
    // An organization bot key acts as the organization. The owner row pays, but the owner's own
    // domain and block state are personal facts and never decide the key's request.
    if (!organizationService && (await isUserBlacklistedByDomain(user, readDb))) {
      return refuse({
        status: 403,
        error: 'access_denied',
        reason: 'domain_blocked',
        message: 'Access denied (R0)',
      });
    }
    if (!organizationService && isBlockedAccount(user)) {
      return refuse({
        status: 403,
        error: 'access_denied',
        reason: 'account_blocked',
        message: 'Access denied (R1)',
      });
    }
    if (organizationId !== undefined) {
      if (!ORGANIZATION_ID.safeParse(organizationId).success) {
        return refuse({ status: 400, error: 'invalid_request', reason: 'invalid_organization' });
      }
      if (
        !(await hasEffectiveOrganizationAccess(readDb, { kiloUserId: subject, organizationId }))
      ) {
        return refuse({ status: 403, error: 'org_mismatch', reason: 'organization_membership' });
      }
    }
    return {
      user: {
        ...user,
        is_admin: false,
        is_super_admin: false,
        can_view_sessions: false,
        can_manage_credits: false,
        can_export_api_request_logs: false,
      },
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
 */
async function getGatewayUtsOrganizationBot(organizationId: string) {
  try {
    const [owner] = await readDb
      .select({ userId: organization_memberships.kilo_user_id })
      .from(organization_memberships)
      .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.role, 'owner'),
          isNull(organizations.deleted_at)
        )
      )
      .orderBy(asc(organization_memberships.created_at))
      .limit(1);
    if (!owner) {
      return refuse({
        status: 403,
        error: 'access_denied',
        reason: 'organization_bot_unavailable',
      });
    }
    const auth = await getGatewayUtsAccount(owner.userId, organizationId, undefined, true);
    return auth.user === null ? auth : { ...auth, botId: ORGANIZATION_BOT_ID };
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
  if (bearer.kind === 'uts-watch') {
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
    const requested = headers.get(ORGANIZATION_ID_HEADER);
    const organizationId = bearer.organizationId?.toLowerCase();
    if (requested !== null && requested.toLowerCase() !== organizationId) {
      return refuse({ status: 403, error: 'org_mismatch', reason: 'org_in_token' });
    }
    return getGatewayUtsAccount(bearer.subject, organizationId);
  }
  if (bearer.kind === 'uts-org-bot') {
    const requested = headers.get(ORGANIZATION_ID_HEADER);
    if (requested !== null && requested.toLowerCase() !== bearer.organizationId) {
      return refuse({ status: 403, error: 'org_mismatch', reason: 'bot_key_org' });
    }
    return getGatewayUtsOrganizationBot(bearer.organizationId);
  }
  if (bearer.kind === 'uts') {
    const requested = headers.get(ORGANIZATION_ID_HEADER) ?? undefined;
    const bound = bearer.boundOrganizationId?.toLowerCase();
    if (bound !== undefined && requested?.toLowerCase() !== bound) {
      return refuse({ status: 403, error: 'org_mismatch', reason: 'org_in_token' });
    }
    return getGatewayUtsAccount(bearer.subject, bound ?? requested);
  }
  const auth = await getUserFromAuth({ ...LEGACY_AUTH, requestHeaders: headers });
  if (!auth.user) {
    auth.authFailedResponse.headers.set('cache-control', 'no-store');
    return { ...auth, authorizationRefused: true };
  }
  return auth;
}

export async function getGatewayUserFromAuth(headers: Headers, bearer?: GatewayBearer) {
  const decision = bearer ?? (await resolveGatewayBearer(headers));
  if (decision.kind === 'legacy') return getUserFromAuth(LEGACY_AUTH);
  return authorizePresentedBearer(decision, headers);
}

/** Public catalog routes preserve the legacy fallback only for the legacy path. */
/** The bearer the catalog route resolves; passed in so the route can see its kind too. */
export async function getGatewayCatalogAuth(headers: Headers, bearer?: GatewayBearer) {
  const decision = bearer ?? (await resolveGatewayBearer(headers));
  if (decision.kind !== 'legacy') return authorizePresentedBearer(decision, headers);
  try {
    const auth = await getUserFromAuth(LEGACY_AUTH);
    return auth?.user ? auth : null;
  } catch {
    console.error('Gateway catalog legacy account check failed');
    return null;
  }
}
