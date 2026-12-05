import 'server-only';
import { waitUntil } from '@vercel/functions';
import { and, eq, inArray } from 'drizzle-orm';
import { decodeJwt } from 'jose';
import { NextResponse } from 'next/server';
import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import {
  BOUNCER_WATCH_BOT,
  KILO_API_AUDIENCE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_API_WATCH_CATALOG_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  UTS_FEED_HTTPS_WORKLOADS,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { createVerifier, MAX_AUTHORIZATION_LENGTH, type Verifier } from '@kilocode/verify';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  activeOrganizationJoinCondition,
  directOrganizationMembershipCondition,
} from '@kilocode/worker-utils/organization-membership';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { isUserBlacklistedByDomain } from '@kilocode/web-shared/lib/user/domain-gates';
import { KILO_API_RESOURCE_METADATA_PATH } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { utsEnvironmentTransport } from '@kilocode/web-shared/lib/user/uts-environment-transport';

const BENCHMARK_BOT = {
  workload: 'auto-routing-benchmark',
  userId: DEFAULT_BENCHMARK_USER_ID,
  organizationId: DEFAULT_BENCHMARK_ORG_ID,
} as const;
type CatalogRoute = { kind: 'gateway' } | { kind: 'organization'; organizationId: string };
type Audience = typeof KILO_API_AUDIENCE | typeof KILO_GATEWAY_AUDIENCE;
const verifiers: Partial<Record<Audience, Verifier<false> | null>> = {};

function buildVerifier(audience: Audience): Verifier<false> | null {
  const config = utsEnvironmentTransport();
  if (config.status === 'unconfigured') return null;
  const { environment, issuer, jwks, revocation, bootstrap, scopeRegistry } = config.transport;
  const origin = resourceOriginOf(environment, audience);
  if (!origin || !UTS_FEED_HTTPS_WORKLOADS[environment].includes('ai-gateway')) return null;
  return createVerifier({
    audience,
    environment,
    resourceMetadataUrl: `${origin}${KILO_API_RESOURCE_METADATA_PATH}`,
    uts: { issuer, jwks, revocation, bootstrap, scopeRegistry },
  });
}

// Unverified claims only select this verifier or a terminal refusal, never admit a request.
// Check each fragment so a merged duplicate Authorization cannot slip into the old path.
function catalogBotAttempt(authorization: string) {
  for (const value of authorization.slice(0, MAX_AUTHORIZATION_LENGTH).split(',')) {
    const token = extractBearerToken(value);
    if (token === null) continue;
    try {
      const { scope, client_id: clientId, req } = decodeJwt(token);
      if (
        clientId === BOUNCER_WATCH_BOT.workload ||
        req === BOUNCER_WATCH_BOT.workload ||
        scope === KILO_API_WATCH_CATALOG_SCOPE
      ) {
        return BOUNCER_WATCH_BOT;
      }
      if (
        clientId === BENCHMARK_BOT.workload ||
        req === BENCHMARK_BOT.workload ||
        scope === KILO_API_BENCHMARK_CATALOG_SCOPE ||
        scope === KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE
      ) {
        return BENCHMARK_BOT;
      }
    } catch {
      // Decoding here only identifies a verifier. A valid bearer is still required below.
    }
  }
  return null;
}

/**
 * A Vercel production deployment pins both bot catalogs to UTS, whatever
 * `WATCH_CATALOG_BEARER_ACCEPT` or `BENCHMARK_CATALOG_BEARER_ACCEPT` says: a stale, missing or
 * invalid value must not revoke a bot catalog. Staging, previews, local development and tests
 * keep the configured value, so they still exercise the rollback.
 */
function catalogBearerAccept(watch: boolean): string | undefined {
  if (process.env.VERCEL_ENV === 'production') return 'legacy-and-uts';
  return watch
    ? process.env.WATCH_CATALOG_BEARER_ACCEPT
    : process.env.BENCHMARK_CATALOG_BEARER_ACCEPT;
}

function refuse(status: number, error: string, retryAfter?: string) {
  return {
    kind: 'refused',
    response: NextResponse.json(
      { error },
      {
        status,
        headers: {
          'cache-control': 'no-store',
          ...(retryAfter !== undefined ? { 'retry-after': retryAfter } : {}),
        },
      }
    ),
  } as const;
}

export async function authorizeBotCatalog(request: Request, route: CatalogRoute) {
  const authorization = request.headers.get('authorization');
  if (authorization === null) return { kind: 'unchanged' } as const;
  const bot = catalogBotAttempt(authorization);
  if (bot === null) return { kind: 'unchanged' } as const;
  const watch = bot === BOUNCER_WATCH_BOT;
  if (catalogBearerAccept(watch) !== 'legacy-and-uts' || request.method !== 'GET') {
    return refuse(401, 'invalid_token');
  }
  if (watch && route.kind !== 'organization') return refuse(403, 'insufficient_scope');
  const requestedOrganization = request.headers.get(ORGANIZATION_ID_HEADER);
  if (
    (requestedOrganization !== null && requestedOrganization !== bot.organizationId) ||
    (route.kind === 'organization' && route.organizationId !== bot.organizationId)
  ) {
    return refuse(403, 'org_mismatch');
  }
  const [audience, scope]: readonly [Audience, string] =
    route.kind === 'gateway'
      ? [KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE]
      : [
          KILO_API_AUDIENCE,
          watch ? KILO_API_WATCH_CATALOG_SCOPE : KILO_API_BENCHMARK_CATALOG_SCOPE,
        ];
  if (verifiers[audience] === undefined) verifiers[audience] = buildVerifier(audience);
  const verifier = verifiers[audience];
  if (!verifier) return refuse(503, 'temporarily_unavailable', '60');
  const verified = await verifier.verify(
    authorization,
    { issuer: 'uts', scope, org: bot.organizationId },
    { waitUntil }
  );
  if (!verified.ok) {
    return refuse(
      verified.status,
      verified.error ?? 'invalid_token',
      verified.headers['retry-after']
    );
  }
  if (verified.credential !== 'access_token') return refuse(401, 'invalid_token');
  const claims = verified.claims;
  if (
    claims.bot_user !== true ||
    claims.sub !== bot.userId ||
    claims.client_id !== bot.workload ||
    claims.req !== bot.workload ||
    claims.act !== undefined ||
    claims.sid !== undefined ||
    claims.auth_time !== undefined ||
    claims.amr !== undefined ||
    claims.exp - claims.iat > UTS_ACCESS_TOKEN_LIFETIME_SECONDS
  ) {
    return refuse(403, 'insufficient_scope');
  }
  try {
    const [account] = await db
      .select({ user: kilocode_users })
      .from(organization_memberships)
      .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .innerJoin(
        organizations,
        activeOrganizationJoinCondition(organization_memberships.organization_id)
      )
      .where(
        and(
          directOrganizationMembershipCondition({
            kiloUserId: bot.userId,
            organizationId: bot.organizationId,
          }),
          inArray(organization_memberships.role, ['owner', 'member'])
        )
      )
      .limit(1);
    if (
      !account?.user.is_bot ||
      isBlockedAccount(account.user) ||
      (await isUserBlacklistedByDomain(account.user, db))
    ) {
      return refuse(403, 'access_denied');
    }
  } catch {
    return refuse(503, 'temporarily_unavailable', '60');
  }
  return {
    kind: 'bot',
    userId: bot.userId,
    organizationId: bot.organizationId,
  } as const;
}
