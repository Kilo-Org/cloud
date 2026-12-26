import 'server-only';
import type { User } from '@kilocode/db/schema';
import { TRPCError } from '@trpc/server';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { buildModernKiloTokenPayload } from '@kilocode/worker-utils/kilo-token-policy';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import jwt from 'jsonwebtoken';
import { getResourceDelegationAuthority } from '@/lib/auth/resource-delegation';
import {
  exchangeSessionSyncGrant,
  type SessionSyncCaller,
  type SessionSyncGrant,
} from '@/lib/session-sync/client';

/** The Worker grant lasts at most this long; the exchange credential only needs to reach it. */
const EXCHANGE_CREDENTIAL_TTL_SECONDS = 5 * 60;

export type SessionSyncCallerContext = Pick<
  TRPCContext,
  'user' | 'headersList' | 'userBearerFamily' | 'utsGrant'
>;

type ExchangeSource = {
  user: Pick<User, 'id' | 'api_token_pepper'>;
  credentialKind: 'human-api' | 'device-access';
  expiresAt?: number;
  deviceSessionId?: string;
};

/** Refresh before the Worker stops accepting the grant, absorbing clock skew and slow requests. */
const GRANT_REUSE_MARGIN_MS = 30_000;
/** Bounds per-instance memory; eviction only costs an extra exchange on a busy instance. */
const MAX_CACHED_GRANTS = 5_000;

type CachedGrant = { token: string; expiresAtMs: number };

// The exchange endpoint is limited to 60 calls/min per account and 120/min per shared egress IP,
// far below the data routes, and grants stay valid for five minutes. Reuse a verified user's
// grant across requests while it remains usable; the Worker's own five-minute bound still applies
// to revocations.
const grantsByKey = new Map<string, CachedGrant>();
// Concurrent requests for the same identity on this instance share one exchange.
const pendingGrants = new Map<string, Promise<string>>();

// createTRPCContext supplies a new Headers object per request. Weak keys keep the per-request
// authority resolution memo within that request, including concurrent members of a tRPC batch.
const tokensByRequest = new WeakMap<Headers, Map<string, Promise<string>>>();

function tokenKey(userId: string, organizationId: string | undefined): string {
  return `${userId}\u0000${organizationId ?? ''}`;
}

function grantKey(source: ExchangeSource, organizationId: string | undefined): string {
  return [
    source.user.id,
    organizationId ?? '',
    source.credentialKind,
    source.deviceSessionId ?? '',
  ].join('\u0000');
}

function readCachedGrant(key: string, nowMs: number): CachedGrant | undefined {
  const cached = grantsByKey.get(key);
  if (cached === undefined) return undefined;
  if (cached.expiresAtMs - GRANT_REUSE_MARGIN_MS <= nowMs) {
    grantsByKey.delete(key);
    return undefined;
  }
  // Refresh insertion order so bounded eviction drops the least recently used grant.
  grantsByKey.delete(key);
  grantsByKey.set(key, cached);
  return cached;
}

function storeCachedGrant(key: string, grant: SessionSyncGrant, nowMs: number): void {
  const expiresAtMs = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs - GRANT_REUSE_MARGIN_MS <= nowMs) return;
  grantsByKey.delete(key);
  grantsByKey.set(key, { token: grant.token, expiresAtMs });
  while (grantsByKey.size > MAX_CACHED_GRANTS) {
    const oldest = grantsByKey.keys().next().value;
    if (oldest === undefined) break;
    grantsByKey.delete(oldest);
  }
}

async function resolveExchangeSource(
  ctx: SessionSyncCallerContext,
  organizationId: string | undefined
): Promise<ExchangeSource> {
  if (ctx.userBearerFamily === 'uts') {
    const expiresAt = ctx.utsGrant?.expiresAt ?? Math.floor(Date.now() / 1000) + 60;
    return { user: ctx.user, credentialKind: 'human-api', expiresAt };
  }
  const authority = await getResourceDelegationAuthority(ctx.user, {
    headers: ctx.headersList ?? new Headers(),
    ...(organizationId === undefined ? {} : { organizationId }),
  });
  return {
    user: authority.user,
    credentialKind: authority.credentialKind,
    ...(authority.expiresAt === undefined ? {} : { expiresAt: authority.expiresAt }),
    ...(authority.deviceSessionId === undefined
      ? {}
      : { deviceSessionId: authority.deviceSessionId }),
  };
}

async function mintExchangeCredential(source: ExchangeSource): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const requestedExpiry = now + EXCHANGE_CREDENTIAL_TTL_SECONDS;
  const expiresAt =
    source.expiresAt === undefined ? requestedExpiry : Math.min(requestedExpiry, source.expiresAt);
  if (expiresAt <= now) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' });
  }
  let payload: ReturnType<typeof buildModernKiloTokenPayload>;
  // Device-bound authorities re-present a device-access token so the Worker rechecks the
  // still-active device session; exchangeable human-api tokens cannot carry that binding.
  if (source.credentialKind === 'device-access') {
    if (source.deviceSessionId === undefined) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' });
    }
    payload = buildModernKiloTokenPayload({
      userId: source.user.id,
      pepper: source.user.api_token_pepper,
      env: process.env.NODE_ENV,
      audience: KILO_API_AUDIENCE,
      issuedAt: now,
      expiresAt,
      tokenPurpose: 'device-access',
      credentialExchange: false,
      extra: { deviceSessionId: source.deviceSessionId },
    });
  } else {
    payload = buildModernKiloTokenPayload({
      userId: source.user.id,
      pepper: source.user.api_token_pepper,
      env: process.env.NODE_ENV,
      audience: KILO_API_AUDIENCE,
      issuedAt: now,
      expiresAt,
      tokenPurpose: 'human-api',
      credentialExchange: true,
    });
  }
  let secret: string;
  try {
    secret = await readNextAuthSecret();
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Session sync authorization is unavailable',
    });
  }
  return jwt.sign(payload, secret, { algorithm: 'HS256' });
}

async function exchangeGrantToken(
  ctx: SessionSyncCallerContext,
  organizationId: string | undefined
): Promise<string> {
  const source = await resolveExchangeSource(ctx, organizationId);
  const key = grantKey(source, organizationId);
  const cached = readCachedGrant(key, Date.now());
  if (cached !== undefined) return cached.token;
  const pending = pendingGrants.get(key);
  if (pending !== undefined) return await pending;

  const exchange = (async () => {
    const credential = await mintExchangeCredential(source);
    const grant = await exchangeSessionSyncGrant(credential, organizationId);
    storeCachedGrant(key, grant, Date.now());
    return grant.token;
  })();
  pendingGrants.set(key, exchange);
  try {
    return await exchange;
  } finally {
    if (pendingGrants.get(key) === exchange) pendingGrants.delete(key);
  }
}

/**
 * Mints a short-lived server-side Kilo credential and exchanges it for a session-sync Worker grant,
 * reusing the grant across requests while it stays valid. The caller's presented credential is
 * never forwarded to the Worker: web auth has already verified it, and the Worker's data routes
 * accept only sync grants or session-sync UTS tokens.
 */
export async function createSessionSyncCaller(
  ctx: SessionSyncCallerContext,
  organizationId: string | undefined
): Promise<SessionSyncCaller> {
  if (!ctx.user) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Authentication required' });
  }
  const key = tokenKey(ctx.user.id, organizationId);
  const requestHeaders = ctx.headersList;
  let tokens = requestHeaders === undefined ? undefined : tokensByRequest.get(requestHeaders);
  const cached = tokens?.get(key);
  if (cached !== undefined) return { authorization: ['Bearer', await cached].join(' ') };

  const pending = exchangeGrantToken(ctx, organizationId);
  if (requestHeaders !== undefined) {
    if (tokens === undefined) {
      tokens = new Map();
      tokensByRequest.set(requestHeaders, tokens);
    }
    tokens.set(key, pending);
    void pending.catch(() => {
      if (tokens?.get(key) === pending) tokens.delete(key);
    });
  }
  return { authorization: ['Bearer', await pending].join(' ') };
}
