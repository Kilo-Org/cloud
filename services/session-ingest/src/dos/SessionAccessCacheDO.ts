import { DurableObject } from 'cloudflare:workers';
import { and, eq, getTableName, gt, lte } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';

import { sessions } from '../db/sqlite-schema';
import type { Env } from '../env';
import migrations from '../../drizzle/migrations';
import { migrationsCurrent } from '@kilocode/worker-utils';
import { hasStoredTable } from './migrations';

const LATEST_MIGRATION_MILLIS = migrations.journal.entries.at(-1)?.when ?? 0;

export const SESSION_ACCESS_CACHE_TTL_MS = 60_000;

/**
 * How long a deleted session's tombstone blocks re-caching. Worktree deletion clears this cache
 * before it commits the PostgreSQL deletes, so a stalled transaction must not outlive the fence;
 * a day is far longer than any such transaction and still bounds per-user storage.
 */
export const SESSION_ACCESS_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

/** Hard cap on cached scoped child-session resolutions per user. */
export const MAX_SCOPED_CHILD_CACHE_ENTRIES = 128;

/**
 * How long a session's scope-identity fence blocks conflicting cache writes. Like the deletion
 * tombstone, a day outlives any stalled validation while keeping per-user storage bounded.
 */
export const SESSION_ACCESS_SCOPE_FENCE_TTL_MS = 24 * 60 * 60 * 1000;

/** Hard cap on cached scope-identity fences per user. */
export const MAX_SCOPE_IDENTITY_CACHE_ENTRIES = 128;

/** Maximum tombstone entries inspected by a single prune sweep. */
export const TOMBSTONE_PRUNE_BATCH_SIZE = 32;

const DELETED_SESSION_KEY_PREFIX = 'deletedSession/';
const DELETED_SESSION_PRUNE_CURSOR_KEY = 'deletedSessionPruneCursor';
const SCOPED_CHILD_KEY_PREFIX = 'scopedChild/';
const SCOPE_IDENTITY_KEY_PREFIX = 'cloudAgentScope/';
const INVALIDATION_EPOCH_KEY = 'invalidationEpoch';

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

type StoredScopeIdentity = {
  identity: string;
  expiresAt: number;
};

function scopedChildKey(sessionId: string): string {
  return `${SCOPED_CHILD_KEY_PREFIX}${sessionId}`;
}

function scopeIdentityKey(sessionId: string): string {
  return `${SCOPE_IDENTITY_KEY_PREFIX}${sessionId}`;
}

function scopeIdentity(
  cloudAgentSessionScopeId: string | null,
  organizationId: string | null
): string {
  return JSON.stringify([cloudAgentSessionScopeId, organizationId]);
}

function isStoredScopeIdentity(value: unknown): value is StoredScopeIdentity {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.identity === 'string' && typeof entry.expiresAt === 'number';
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
  private schemaReady = false;
  private migration: Promise<void> | undefined;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.db = drizzle(state.storage, { logger: false });

    void state.blockConcurrencyWhile(async () => {
      if (migrationsCurrent(this.db, LATEST_MIGRATION_MILLIS)) {
        this.schemaReady = true;
        return;
      }
      if (this.hasStoredSchema()) {
        await this.ensureMigrated();
      }
    });
  }

  private hasStoredSchema(): boolean {
    return this.schemaReady || hasStoredTable(this.db, getTableName(sessions));
  }

  private async ensureMigrated(): Promise<void> {
    if (this.schemaReady) return;
    this.migration ??= (async () => {
      if (!migrationsCurrent(this.db, LATEST_MIGRATION_MILLIS)) {
        await migrate(this.db, migrations);
      }
      this.schemaReady = true;
    })().catch((error: unknown) => {
      this.migration = undefined;
      throw error;
    });
    await this.migration;
  }

  async getInvalidationEpoch(): Promise<number> {
    return this.currentInvalidationEpoch();
  }

  async getAccessWithEpoch(
    sessionId: string
  ): Promise<{ access: CachedSessionAccess | null; epoch: number }> {
    const epoch = this.currentInvalidationEpoch();
    const access = await this.getAccess(sessionId);
    return { access, epoch };
  }

  async getAccess(sessionId: string): Promise<CachedSessionAccess | null> {
    if (this.tombstoneExpiresAt(sessionId) !== null) return null;
    if (!this.hasStoredSchema()) return null;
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

  async getScopedChildAccessWithEpoch(
    sessionId: string
  ): Promise<{ access: CachedScopedChildAccess | null; epoch: number }> {
    const epoch = this.currentInvalidationEpoch();
    const access = await this.getScopedChildAccess(sessionId);
    return { access, epoch };
  }

  async putScopedChildValidated(
    access: CachedScopedChildAccess,
    expectedEpoch?: number
  ): Promise<void> {
    if (expectedEpoch !== undefined && expectedEpoch !== this.currentInvalidationEpoch()) return;
    if (this.tombstoneExpiresAt(access.sessionId) !== null) return;
    const now = Date.now();
    const scopeKey = scopeIdentityKey(access.sessionId);
    const expectedScope = scopeIdentity(access.cloudAgentSessionScopeId, access.organizationId);
    const existingScope = this.liveScopeIdentity(scopeKey, now);
    if (existingScope !== null && existingScope !== expectedScope) return;
    if (this.scopedChildEntryConflictsWith(access, now)) return;

    this.writeScopeIdentity(scopeKey, expectedScope, now);
    this.writeScopedChildEntry(access, now);
  }

  /**
   * Warms both the access row and scoped-child resolution for a V2 scoped create in one RPC,
   * sharing epoch, tombstone, fence, and conflict validation while writing the fence once.
   */
  async putScopedChildWithAccessValidated(
    access: CachedScopedChildAccess,
    expectedEpoch?: number
  ): Promise<void> {
    const startEpoch = this.currentInvalidationEpoch();
    if (expectedEpoch !== undefined && expectedEpoch !== startEpoch) return;
    if (this.tombstoneExpiresAt(access.sessionId) !== null) return;
    const scopeKey = scopeIdentityKey(access.sessionId);
    const expectedScope = scopeIdentity(access.cloudAgentSessionScopeId, access.organizationId);
    const passesValidation = (now: number): boolean => {
      const existingScope = this.liveScopeIdentity(scopeKey, now);
      if (existingScope !== null && existingScope !== expectedScope) return false;
      return !this.scopedChildEntryConflictsWith(access, now);
    };
    if (!this.schemaReady) {
      if (!passesValidation(Date.now())) return;
      await this.ensureMigrated();
      if (this.currentInvalidationEpoch() !== startEpoch) return;
      if (this.tombstoneExpiresAt(access.sessionId) !== null) return;
    }
    const now = Date.now();
    if (!passesValidation(now)) return;
    this.writeScopeIdentity(scopeKey, expectedScope, now);
    this.writeScopedChildEntry(access, now);
    this.writeAccessRow(access, now);
  }

  async putValidated(access: CachedSessionAccess, expectedEpoch?: number): Promise<void> {
    const startEpoch = this.currentInvalidationEpoch();
    if (expectedEpoch !== undefined && expectedEpoch !== startEpoch) return;
    if (this.tombstoneExpiresAt(access.sessionId) !== null) return;
    const scopeKey = scopeIdentityKey(access.sessionId);
    const expectedScope = scopeIdentity(
      access.cloudAgentSessionScopeId ?? null,
      access.organizationId ?? null
    );
    if (!this.schemaReady) {
      const fenceNow = Date.now();
      const fenceScope = this.liveScopeIdentity(scopeKey, fenceNow);
      if (fenceScope !== null && fenceScope !== expectedScope) return;
      if (this.scopedChildConflictsWith(access, fenceNow)) return;
      await this.ensureMigrated();
      if (this.currentInvalidationEpoch() !== startEpoch) return;
      if (this.tombstoneExpiresAt(access.sessionId) !== null) return;
    }
    const now = Date.now();
    const existingScope = this.liveScopeIdentity(scopeKey, now);
    if (existingScope !== null && existingScope !== expectedScope) return;
    if (this.scopedChildConflictsWith(access, now)) return;
    if (access.cloudAgentSessionScopeId != null) {
      this.writeScopeIdentity(scopeKey, expectedScope, now);
    }
    this.writeAccessRow(access, now);
  }

  private writeAccessRow(access: CachedSessionAccess, now: number): void {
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
    this.bumpInvalidationEpoch();
    this.ctx.storage.kv.put(
      `${DELETED_SESSION_KEY_PREFIX}${sessionId}`,
      Date.now() + SESSION_ACCESS_TOMBSTONE_TTL_MS
    );
    this.ctx.storage.kv.delete(scopeIdentityKey(sessionId));
    this.ctx.storage.kv.delete(scopedChildKey(sessionId));
    if (this.hasStoredSchema()) {
      this.db.delete(sessions).where(eq(sessions.session_id, sessionId)).run();
    }
  }

  async remove(sessionId: string): Promise<void> {
    this.bumpInvalidationEpoch();
    this.ctx.storage.kv.delete(scopedChildKey(sessionId));
    if (this.hasStoredSchema()) {
      this.db.delete(sessions).where(eq(sessions.session_id, sessionId)).run();
    }
  }

  async invalidateOrganization(organizationId: string): Promise<void> {
    this.bumpInvalidationEpoch();
    // Scope-identity fences survive invalidation so a late unscoped write cannot replace an
    // adopted child scope; only the cached resolutions and access rows are evicted.
    for (const [key, value] of this.ctx.storage.kv.list<unknown>({
      prefix: SCOPED_CHILD_KEY_PREFIX,
    })) {
      if (isStoredScopedChildAccess(value) && value.organizationId === organizationId) {
        this.ctx.storage.kv.delete(key);
      }
    }
    if (this.hasStoredSchema()) {
      this.db.delete(sessions).where(eq(sessions.organization_id, organizationId)).run();
    }
  }

  async invalidateAll(): Promise<void> {
    this.bumpInvalidationEpoch();
    for (const [key] of this.ctx.storage.kv.list<unknown>({ prefix: SCOPED_CHILD_KEY_PREFIX })) {
      this.ctx.storage.kv.delete(key);
    }
    if (this.hasStoredSchema()) {
      this.db.delete(sessions).run();
    }
  }

  private currentInvalidationEpoch(): number {
    const stored = this.ctx.storage.kv.get<unknown>(INVALIDATION_EPOCH_KEY);
    return typeof stored === 'number' && Number.isSafeInteger(stored) && stored >= 0 ? stored : 0;
  }

  private bumpInvalidationEpoch(): number {
    const next = this.currentInvalidationEpoch() + 1;
    this.ctx.storage.kv.put(INVALIDATION_EPOCH_KEY, next);
    return next;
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

  /** Returns the live fence identity, dropping an invalid or lapsed entry. Legacy string fences
   * are kept until the next prune upgrades them with an expiry. */
  private liveScopeIdentity(scopeKey: string, now: number): string | null {
    const stored = this.ctx.storage.kv.get<unknown>(scopeKey);
    if (stored === undefined) return null;
    if (typeof stored === 'string') return stored;
    if (!isStoredScopeIdentity(stored) || stored.expiresAt <= now) {
      this.ctx.storage.kv.delete(scopeKey);
      return null;
    }
    return stored.identity;
  }

  /** Bounds scope-identity fences and refreshes the fence for the session being written. */
  private writeScopeIdentity(scopeKey: string, identity: string, now: number): void {
    this.pruneScopeIdentityEntries(now, scopeKey);
    const stored: StoredScopeIdentity = {
      identity,
      expiresAt: now + SESSION_ACCESS_SCOPE_FENCE_TTL_MS,
    };
    this.ctx.storage.kv.put(scopeKey, stored);
  }

  /**
   * Drops entries under `prefix` that `inspect` rejects, and evicts the oldest entries past the
   * hard cap while keeping the entry for `currentKey`. `inspect` returns the entry's expiry, or
   * null when the entry was already dropped.
   */
  private pruneExpiringPrefix(
    prefix: string,
    maxEntries: number,
    currentKey: string,
    now: number,
    inspect: (key: string, value: unknown, now: number) => number | null
  ): void {
    const live: Array<{ key: string; expiresAt: number }> = [];
    for (const [key, value] of this.ctx.storage.kv.list<unknown>({ prefix })) {
      const expiresAt = inspect(key, value, now);
      if (expiresAt === null) continue;
      live.push({ key, expiresAt });
    }
    live.sort((a, b) => a.expiresAt - b.expiresAt);
    const currentLive = live.some(entry => entry.key === currentKey);
    // When the current entry is already live it occupies one slot; otherwise keep a slot free
    // for the entry about to be written.
    const limit = currentLive ? maxEntries : maxEntries - 1;
    let excess = live.length - limit;
    for (const entry of live) {
      if (excess <= 0) break;
      if (entry.key === currentKey) continue;
      this.ctx.storage.kv.delete(entry.key);
      excess -= 1;
    }
  }

  /**
   * Drops lapsed scope-identity fences, upgrades legacy string fences with an expiry, and evicts
   * the oldest fences past the hard cap while keeping the fence for `currentKey`.
   */
  private pruneScopeIdentityEntries(now: number, currentKey: string): void {
    this.pruneExpiringPrefix(
      SCOPE_IDENTITY_KEY_PREFIX,
      MAX_SCOPE_IDENTITY_CACHE_ENTRIES,
      currentKey,
      now,
      (key, value, at) => {
        if (typeof value === 'string') {
          const expiresAt = at + SESSION_ACCESS_SCOPE_FENCE_TTL_MS;
          const stored: StoredScopeIdentity = { identity: value, expiresAt };
          this.ctx.storage.kv.put(key, stored);
          return expiresAt;
        }
        if (!isStoredScopeIdentity(value) || value.expiresAt <= at) {
          this.ctx.storage.kv.delete(key);
          return null;
        }
        return value.expiresAt;
      }
    );
  }

  private scopedChildConflictsWith(access: CachedSessionAccess, now: number): boolean {
    const stored = this.ctx.storage.kv.get<unknown>(scopedChildKey(access.sessionId));
    if (stored === undefined || !isStoredScopedChildAccess(stored) || stored.expiresAt <= now) {
      return false;
    }
    return (
      stored.cloudAgentSessionScopeId !== (access.cloudAgentSessionScopeId ?? null) ||
      stored.organizationId !== (access.organizationId ?? null)
    );
  }

  private scopedChildEntryConflictsWith(access: CachedScopedChildAccess, now: number): boolean {
    const stored = this.ctx.storage.kv.get<unknown>(scopedChildKey(access.sessionId));
    if (stored === undefined || !isStoredScopedChildAccess(stored) || stored.expiresAt <= now) {
      return false;
    }
    return (
      stored.organizationId !== access.organizationId ||
      stored.cloudAgentSessionScopeId !== access.cloudAgentSessionScopeId ||
      stored.cloudAgentWorktreeId !== access.cloudAgentWorktreeId ||
      stored.memberRootKiloSessionId !== access.memberRootKiloSessionId
    );
  }

  private writeScopedChildEntry(access: CachedScopedChildAccess, now: number): void {
    const key = scopedChildKey(access.sessionId);
    this.pruneScopedChildEntries(now, key);
    const stored: StoredScopedChildAccess = {
      organizationId: access.organizationId,
      cloudAgentSessionScopeId: access.cloudAgentSessionScopeId,
      cloudAgentWorktreeId: access.cloudAgentWorktreeId,
      memberRootKiloSessionId: access.memberRootKiloSessionId,
      expiresAt: now + SESSION_ACCESS_CACHE_TTL_MS,
    };
    this.ctx.storage.kv.put(key, stored);
  }

  /**
   * Drops expired scoped child entries and evicts the oldest ones past the hard cap while keeping
   * the entry for `currentKey`. Runs even when refreshing an existing entry, so expired keys never
   * linger and a pre-existing over-cap store converges back to the bound.
   */
  private pruneScopedChildEntries(now: number, currentKey: string): void {
    this.pruneExpiringPrefix(
      SCOPED_CHILD_KEY_PREFIX,
      MAX_SCOPED_CHILD_CACHE_ENTRIES,
      currentKey,
      now,
      (key, value, at) => {
        if (!isStoredScopedChildAccess(value) || value.expiresAt <= at) {
          this.ctx.storage.kv.delete(key);
          return null;
        }
        return value.expiresAt;
      }
    );
  }

  /**
   * Drops lapsed tombstones and upgrades legacy boolean ones, so per-user storage stays bounded.
   * Each call inspects at most one bounded page and persists a cursor while mid-sweep, so repeated
   * writes cover the whole prefix without an unbounded scan on any single write.
   */
  private pruneExpiredTombstones(now: number): void {
    const storedCursor = this.ctx.storage.kv.get<string>(DELETED_SESSION_PRUNE_CURSOR_KEY);
    const entries = [
      ...this.ctx.storage.kv.list<unknown>({
        prefix: DELETED_SESSION_KEY_PREFIX,
        limit: TOMBSTONE_PRUNE_BATCH_SIZE,
        ...(storedCursor !== undefined ? { startAfter: storedCursor } : {}),
      }),
    ];
    for (const [key, value] of entries) {
      if (typeof value !== 'number') {
        this.ctx.storage.kv.put(key, now + SESSION_ACCESS_TOMBSTONE_TTL_MS);
      } else if (value <= now) {
        this.ctx.storage.kv.delete(key);
      }
    }
    if (entries.length < TOMBSTONE_PRUNE_BATCH_SIZE) {
      if (storedCursor !== undefined) {
        this.ctx.storage.kv.delete(DELETED_SESSION_PRUNE_CURSOR_KEY);
      }
      return;
    }
    const lastKey = entries[entries.length - 1]?.[0];
    if (lastKey !== undefined) {
      this.ctx.storage.kv.put(DELETED_SESSION_PRUNE_CURSOR_KEY, lastKey);
    }
  }
}

export function getSessionAccessCacheDO(
  env: Env,
  params: { kiloUserId: string },
  options?: DurableObjectNamespaceGetDurableObjectOptions
) {
  return env.SESSION_ACCESS_CACHE_DO.getByName(params.kiloUserId, options);
}
