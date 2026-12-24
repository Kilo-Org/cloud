import { inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cliSessions, cli_sessions_v2 } from '@kilocode/db/schema';

const SESSION_ID_CACHE_MAX_ENTRIES = 2000;
const SESSION_ID_CACHE_TTL_MS = 5 * 60 * 1000;

type CachedSessionResolution = {
  sessionId: string;
  legacy: boolean;
  expiresAt: number;
};

const sessionIdCache = new Map<string, CachedSessionResolution>();

/**
 * Drop cached positive session-id resolutions. Call with an id when a single
 * session's mapping changes, or without arguments to clear the whole cache.
 */
export function invalidateCloudAgentSessionIdCache(cloudAgentSessionId?: string): void {
  if (cloudAgentSessionId === undefined) {
    sessionIdCache.clear();
    return;
  }
  sessionIdCache.delete(cloudAgentSessionId);
}

function readCachedSessionId(
  cloudAgentSessionId: string,
  includeLegacyV1: boolean,
  now: number
): string | null {
  const entry = sessionIdCache.get(cloudAgentSessionId);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    sessionIdCache.delete(cloudAgentSessionId);
    return null;
  }
  // A legacy-only resolution must never be returned to a v2-only viewer.
  if (entry.legacy && !includeLegacyV1) return null;
  sessionIdCache.delete(cloudAgentSessionId);
  sessionIdCache.set(cloudAgentSessionId, entry);
  return entry.sessionId;
}

function writeCachedSessionId(
  cloudAgentSessionId: string,
  sessionId: string,
  legacy: boolean,
  now: number
): void {
  sessionIdCache.delete(cloudAgentSessionId);
  while (sessionIdCache.size >= SESSION_ID_CACHE_MAX_ENTRIES) {
    const oldestKey = sessionIdCache.keys().next().value;
    if (oldestKey === undefined) break;
    sessionIdCache.delete(oldestKey);
  }
  sessionIdCache.set(cloudAgentSessionId, {
    sessionId,
    legacy,
    expiresAt: now + SESSION_ID_CACHE_TTL_MS,
  });
}

/**
 * Resolve cloudAgentSessionIds to kiloSessionIds.
 *
 * By default only cli_sessions_v2 ownership rows are consulted, because every
 * session the app can open has a v2 row; a v1-only match is a legacy id that
 * would render as a dead link.
 *
 * Pass `includeLegacyV1` for viewers that can still open legacy sessions (the
 * admin session viewer): cli_sessions_v2 resolves first and v1 cliSessions
 * resolves the remaining ids, so a legacy v1 row can never shadow a v2 session.
 */
export async function resolveCloudAgentSessionIds(
  cloudAgentSessionIds: string[],
  options: { includeLegacyV1?: boolean } = {}
): Promise<Map<string, string>> {
  if (cloudAgentSessionIds.length === 0) return new Map();

  const now = Date.now();
  const sessionIdMap = new Map<string, string>();
  const pendingIds: string[] = [];
  for (const id of new Set(cloudAgentSessionIds)) {
    const cached = readCachedSessionId(id, !!options.includeLegacyV1, now);
    if (cached !== null) sessionIdMap.set(id, cached);
    else pendingIds.push(id);
  }
  if (pendingIds.length === 0) return sessionIdMap;

  const v2Sessions = await db
    .select({
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      sessionId: cli_sessions_v2.session_id,
    })
    .from(cli_sessions_v2)
    .where(inArray(cli_sessions_v2.cloud_agent_session_id, pendingIds));

  for (const s of v2Sessions) {
    if (s.cloudAgentSessionId === null) continue;
    sessionIdMap.set(s.cloudAgentSessionId, s.sessionId);
    writeCachedSessionId(s.cloudAgentSessionId, s.sessionId, false, now);
  }

  if (!options.includeLegacyV1) return sessionIdMap;

  const unresolvedIds = pendingIds.filter(id => !sessionIdMap.has(id));
  if (unresolvedIds.length > 0) {
    const v1Sessions = await db
      .select({
        cloudAgentSessionId: cliSessions.cloud_agent_session_id,
        sessionId: cliSessions.session_id,
      })
      .from(cliSessions)
      .where(inArray(cliSessions.cloud_agent_session_id, unresolvedIds));

    for (const s of v1Sessions) {
      if (s.cloudAgentSessionId === null) continue;
      sessionIdMap.set(s.cloudAgentSessionId, s.sessionId);
      writeCachedSessionId(s.cloudAgentSessionId, s.sessionId, true, now);
    }
  }

  return sessionIdMap;
}
