import { partnerUpstreamErrorRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  gatewaySessionId,
  readSessionCache,
  sessionCacheDigest,
  writeSessionCacheAfterResponse,
} from '@kilocode/web-shared/lib/ai-gateway/session-cache';

const CACHE = 'partner-upstream-error-cache';

/**
 * How long a session keeps passing over a partner after the partner's upstream failed for it. Each
 * request of the session that passes over the partner, or sees it fail again, restarts the window.
 */
export const PARTNER_UPSTREAM_ERROR_TTL_SECONDS = 5 * 60;

/** One caller's session with one partner, identified by `gatewaySessionId`. */
export type PartnerSession = { userId: string; partnerId: string; sessionId: string };

/** The session of a request, or null when `gatewaySessionId` finds none. */
export function getPartnerSession(
  request: GatewayRequest,
  taskId: string | null | undefined,
  userId: string,
  partnerId: string
): PartnerSession | null {
  const sessionId = gatewaySessionId(request, taskId);
  if (!sessionId) return null;
  return { userId, partnerId, sessionId };
}

function cacheKey(session: PartnerSession) {
  return partnerUpstreamErrorRedisKey(
    sessionCacheDigest([session.userId, session.partnerId, session.sessionId])
  );
}

/** Remembers, or keeps remembering, that the partner failed for the session. */
export function rememberPartnerUpstreamError(session: PartnerSession): void {
  const key = cacheKey(session);
  writeSessionCacheAfterResponse(CACHE, redis =>
    redis.set(key, '1', { ex: PARTNER_UPSTREAM_ERROR_TTL_SECONDS })
  );
}

/**
 * Whether the partner failed for the session recently; a hit restarts the window. A miss on Redis
 * trouble means the partner is tried as usual.
 */
export async function hasRecentPartnerUpstreamError(session: PartnerSession): Promise<boolean> {
  const key = cacheKey(session);
  const hit = await readSessionCache(CACHE, async redis => (await redis.exists(key)) > 0, false);
  if (hit) rememberPartnerUpstreamError(session);
  return hit;
}
