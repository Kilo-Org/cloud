import { DurableObject } from 'cloudflare:workers';
import { and, eq, gt, lte } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';

import { sessions } from '../db/sqlite-schema';
import type { Env } from '../env';
import migrations from '../../drizzle/migrations';

export const SESSION_ACCESS_CACHE_TTL_MS = 60_000;

/**
 * How long a deleted session's tombstone blocks re-caching. Worktree deletion clears this cache
 * before it commits the PostgreSQL deletes, so a stalled transaction must not outlive the fence;
 * a day is far longer than any such transaction and still bounds per-user storage.
 */
export const SESSION_ACCESS_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

const DELETED_SESSION_KEY_PREFIX = 'deletedSession/';

/** Maximum tombstone entries examined by one write-path prune. */
export const TOMBSTONE_PRUNE_BATCH_SIZE = 100;

/** Cursor for incremental tombstone pruning; kept outside the deletedSession/ prefix. */
export const TOMBSTONE_PRUNE_CURSOR_KEY = 'tombstonePruneCursor';

export type CachedSessionAccess = {
  sessionId: string;
  organizationId: string | null;
  cloudAgentSessionScopeId: string | null;
};

/**
 * Strongly-consistent per-user cache of recently validated session access.
 *
 * Keyed by kiloUserId (one instance per user).
 */
export class SessionAccessCacheDO extends DurableObject<Env> {
  private db: DrizzleSqliteDODatabase;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.db = drizzle(state.storage, { logger: false });

    void state.blockConcurrencyWhile(() => {
      return migrate(this.db, migrations);
    });
  }

  async getAccess(sessionId: string): Promise<CachedSessionAccess | null> {
    if (this.tombstoneExpiresAt(sessionId) !== null) return null;
    const row = this.db
      .select({
        sessionId: sessions.session_id,
        organizationId: sessions.organization_id,
        cloudAgentSessionScopeId: sessions.cloud_agent_session_scope_id,
      })
      .from(sessions)
      .where(
        and(eq(sessions.session_id, sessionId), gt(sessions.authorization_expires_at, Date.now()))
      )
      .get();
    return row ?? null;
  }

  // TODO(session-access-rollout): Remove legacy RPCs after all pre-TTL Workers are retired.
  /** @deprecated Mixed-version deployment compatibility only. */
  async has(sessionId: string): Promise<boolean> {
    return (await this.getAccess(sessionId)) !== null;
  }

  /** @deprecated The legacy signature cannot safely cache organization-scoped access. */
  async add(_sessionId: string): Promise<void> {
    return;
  }

  async putValidated(access: CachedSessionAccess): Promise<void> {
    if (this.tombstoneExpiresAt(access.sessionId) !== null) return;
    const scopeKey = `cloudAgentScope/${access.sessionId}`;
    const scopeIdentity = JSON.stringify([
      access.cloudAgentSessionScopeId ?? null,
      access.organizationId ?? null,
    ]);
    const existingScope = this.ctx.storage.kv.get(scopeKey);
    if (existingScope !== undefined && existingScope !== scopeIdentity) return;
    if (access.cloudAgentSessionScopeId != null) this.ctx.storage.kv.put(scopeKey, scopeIdentity);
    const now = Date.now();
    const authorizationExpiresAt = now + SESSION_ACCESS_CACHE_TTL_MS;
    // Expired rows are unreadable but would otherwise accumulate forever;
    // purging on write keeps per-user storage bounded without a schedule.
    this.db.delete(sessions).where(lte(sessions.authorization_expires_at, now)).run();
    this.pruneExpiredTombstones(now);
    this.db
      .insert(sessions)
      .values({
        session_id: access.sessionId,
        organization_id: access.organizationId,
        cloud_agent_session_scope_id: access.cloudAgentSessionScopeId,
        authorization_expires_at: authorizationExpiresAt,
      })
      .onConflictDoUpdate({
        target: sessions.session_id,
        set: {
          organization_id: access.organizationId,
          cloud_agent_session_scope_id: access.cloudAgentSessionScopeId,
          authorization_expires_at: authorizationExpiresAt,
        },
      })
      .run();
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.ctx.storage.kv.put(
      `${DELETED_SESSION_KEY_PREFIX}${sessionId}`,
      Date.now() + SESSION_ACCESS_TOMBSTONE_TTL_MS
    );
    this.ctx.storage.kv.delete(`cloudAgentScope/${sessionId}`);
    this.db.delete(sessions).where(eq(sessions.session_id, sessionId)).run();
  }

  async remove(sessionId: string): Promise<void> {
    this.db.delete(sessions).where(eq(sessions.session_id, sessionId)).run();
  }

  async invalidateOrganization(organizationId: string): Promise<void> {
    this.db.delete(sessions).where(eq(sessions.organization_id, organizationId)).run();
  }

  async invalidateAll(): Promise<void> {
    this.db.delete(sessions).run();
  }

  /**
   * The tombstone's expiry, or null when the session is not deleted or its tombstone lapsed.
   * A tombstone written before tombstones carried an expiry (the boolean `true`) is upgraded in
   * place, so it lapses like every other one instead of blocking the session forever.
   */
  private tombstoneExpiresAt(sessionId: string): number | null {
    const key = `${DELETED_SESSION_KEY_PREFIX}${sessionId}`;
    const stored = this.ctx.storage.kv.get<number | boolean>(key);
    if (stored === undefined) return null;
    const now = Date.now();
    if (typeof stored !== 'number') {
      const upgraded = now + SESSION_ACCESS_TOMBSTONE_TTL_MS;
      this.ctx.storage.kv.put(key, upgraded);
      return upgraded;
    }
    if (stored > now) return stored;
    this.ctx.storage.kv.delete(key);
    return null;
  }

  /** Drops lapsed tombstones and upgrades legacy boolean ones, so per-user storage stays bounded. */
  private pruneExpiredTombstones(now: number): void {
    const cursor = this.ctx.storage.kv.get<string>(TOMBSTONE_PRUNE_CURSOR_KEY);
    let entries = this.listTombstoneBatch(cursor);
    if (cursor !== undefined && entries.length === 0) {
      // The cursor points past the last tombstone; wrap around from the start.
      entries = this.listTombstoneBatch(undefined);
    }
    const hasMore = entries.length > TOMBSTONE_PRUNE_BATCH_SIZE;
    const batch = entries.slice(0, TOMBSTONE_PRUNE_BATCH_SIZE);
    for (const [key, value] of batch) {
      if (typeof value !== 'number') {
        this.ctx.storage.kv.put(key, now + SESSION_ACCESS_TOMBSTONE_TTL_MS);
      } else if (value <= now) {
        this.ctx.storage.kv.delete(key);
      }
    }
    if (hasMore && batch.length > 0) {
      this.ctx.storage.kv.put(TOMBSTONE_PRUNE_CURSOR_KEY, batch[batch.length - 1][0] as string);
    } else if (cursor !== undefined) {
      this.ctx.storage.kv.delete(TOMBSTONE_PRUNE_CURSOR_KEY);
    }
  }

  private listTombstoneBatch(startAfter: string | undefined): [string, unknown][] {
    const entries = this.ctx.storage.kv.list<unknown>({
      prefix: DELETED_SESSION_KEY_PREFIX,
      limit: TOMBSTONE_PRUNE_BATCH_SIZE + 1,
      ...(startAfter === undefined ? {} : { startAfter }),
    });
    return [...entries];
  }
}

export function getSessionAccessCacheDO(env: Env, params: { kiloUserId: string }) {
  return env.SESSION_ACCESS_CACHE_DO.getByName(params.kiloUserId);
}
