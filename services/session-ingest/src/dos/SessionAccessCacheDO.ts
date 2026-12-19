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

/** Hard cap on cached scoped child-session resolutions per user. */
export const MAX_SCOPED_CHILD_CACHE_ENTRIES = 128;

const DELETED_SESSION_KEY_PREFIX = 'deletedSession/';
const SCOPED_CHILD_KEY_PREFIX = 'scopedChild/';

export type CachedSessionAccess = {
  sessionId: string;
  organizationId: string | null;
  cloudAgentSessionScopeId: string | null;
};

export type CachedScopedChildAccess = {
  sessionId: string;
  organizationId: string | null;
  cloudAgentSessionScopeId: string;
  cloudAgentWorktreeId: string;
  memberRootKiloSessionId: string;
};

type StoredScopedChildAccess = {
  organizationId: string | null;
  cloudAgentSessionScopeId: string;
  cloudAgentWorktreeId: string;
  memberRootKiloSessionId: string;
  expiresAt: number;
};

function scopedChildKey(sessionId: string): string {
  return `${SCOPED_CHILD_KEY_PREFIX}${sessionId}`;
}

function isStoredScopedChildAccess(value: unknown): value is StoredScopedChildAccess {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    (entry.organizationId === null || typeof entry.organizationId === 'string') &&
    typeof entry.cloudAgentSessionScopeId === 'string' &&
    typeof entry.cloudAgentWorktreeId === 'string' &&
    typeof entry.memberRootKiloSessionId === 'string' &&
    typeof entry.expiresAt === 'number'
  );
}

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

  async getScopedChildAccess(sessionId: string): Promise<CachedScopedChildAccess | null> {
    if (this.tombstoneExpiresAt(sessionId) !== null) return null;
    const key = scopedChildKey(sessionId);
    const stored = this.ctx.storage.kv.get<unknown>(key);
    if (stored === undefined) return null;
    if (!isStoredScopedChildAccess(stored)) {
      this.ctx.storage.kv.delete(key);
      return null;
    }
    if (stored.expiresAt <= Date.now()) {
      this.ctx.storage.kv.delete(key);
      return null;
    }
    return {
      sessionId,
      organizationId: stored.organizationId,
      cloudAgentSessionScopeId: stored.cloudAgentSessionScopeId,
      cloudAgentWorktreeId: stored.cloudAgentWorktreeId,
      memberRootKiloSessionId: stored.memberRootKiloSessionId,
    };
  }

  async putScopedChildValidated(access: CachedScopedChildAccess): Promise<void> {
    if (this.tombstoneExpiresAt(access.sessionId) !== null) return;
    const scopeKey = `cloudAgentScope/${access.sessionId}`;
    const scopeIdentity = JSON.stringify([access.cloudAgentSessionScopeId, access.organizationId]);
    const existingScope = this.ctx.storage.kv.get(scopeKey);
    if (existingScope !== undefined && existingScope !== scopeIdentity) return;

    const key = scopedChildKey(access.sessionId);
    const now = Date.now();
    const existing = this.ctx.storage.kv.get<unknown>(key);
    if (existing !== undefined && isStoredScopedChildAccess(existing)) {
      if (
        existing.expiresAt > now &&
        (existing.organizationId !== access.organizationId ||
          existing.cloudAgentSessionScopeId !== access.cloudAgentSessionScopeId ||
          existing.cloudAgentWorktreeId !== access.cloudAgentWorktreeId ||
          existing.memberRootKiloSessionId !== access.memberRootKiloSessionId)
      ) {
        return;
      }
    }

    this.pruneScopedChildEntries(now, key);
    this.ctx.storage.kv.put(scopeKey, scopeIdentity);
    const stored: StoredScopedChildAccess = {
      organizationId: access.organizationId,
      cloudAgentSessionScopeId: access.cloudAgentSessionScopeId,
      cloudAgentWorktreeId: access.cloudAgentWorktreeId,
      memberRootKiloSessionId: access.memberRootKiloSessionId,
      expiresAt: now + SESSION_ACCESS_CACHE_TTL_MS,
    };
    this.ctx.storage.kv.put(key, stored);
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
    this.ctx.storage.kv.delete(scopedChildKey(sessionId));
    this.db.delete(sessions).where(eq(sessions.session_id, sessionId)).run();
  }

  async remove(sessionId: string): Promise<void> {
    this.ctx.storage.kv.delete(scopedChildKey(sessionId));
    this.db.delete(sessions).where(eq(sessions.session_id, sessionId)).run();
  }

  async invalidateOrganization(organizationId: string): Promise<void> {
    for (const [key, value] of this.ctx.storage.kv.list<unknown>({
      prefix: SCOPED_CHILD_KEY_PREFIX,
    })) {
      if (isStoredScopedChildAccess(value) && value.organizationId === organizationId) {
        this.ctx.storage.kv.delete(key);
      }
    }
    this.db.delete(sessions).where(eq(sessions.organization_id, organizationId)).run();
  }

  async invalidateAll(): Promise<void> {
    for (const [key] of this.ctx.storage.kv.list<unknown>({ prefix: SCOPED_CHILD_KEY_PREFIX })) {
      this.ctx.storage.kv.delete(key);
    }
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

  /** Drops expired scoped child entries and evicts the oldest ones past the hard cap. */
  private pruneScopedChildEntries(now: number, currentKey: string): void {
    const live: Array<{ key: string; expiresAt: number }> = [];
    for (const [key, value] of this.ctx.storage.kv.list<unknown>({
      prefix: SCOPED_CHILD_KEY_PREFIX,
    })) {
      if (!isStoredScopedChildAccess(value) || value.expiresAt <= now) {
        this.ctx.storage.kv.delete(key);
        continue;
      }
      live.push({ key, expiresAt: value.expiresAt });
    }
    if (live.some(entry => entry.key === currentKey)) return;
    live.sort((a, b) => a.expiresAt - b.expiresAt);
    while (live.length >= MAX_SCOPED_CHILD_CACHE_ENTRIES) {
      const oldest = live.shift();
      if (oldest) this.ctx.storage.kv.delete(oldest.key);
    }
  }

  /** Drops lapsed tombstones and upgrades legacy boolean ones, so per-user storage stays bounded. */
  private pruneExpiredTombstones(now: number): void {
    for (const [key, value] of this.ctx.storage.kv.list<unknown>({
      prefix: DELETED_SESSION_KEY_PREFIX,
    })) {
      if (typeof value !== 'number') {
        this.ctx.storage.kv.put(key, now + SESSION_ACCESS_TOMBSTONE_TTL_MS);
      } else if (value <= now) {
        this.ctx.storage.kv.delete(key);
      }
    }
  }
}

export function getSessionAccessCacheDO(env: Env, params: { kiloUserId: string }) {
  return env.SESSION_ACCESS_CACHE_DO.getByName(params.kiloUserId);
}
