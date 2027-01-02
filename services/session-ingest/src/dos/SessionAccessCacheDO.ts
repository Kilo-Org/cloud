import { DurableObject } from 'cloudflare:workers';
import { and, eq, getTableName, gt, lte, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';

import { scopeIdentityFences, scopedChildAccess, sessions } from '../db/sqlite-schema';
import type { Env } from '../env';
import migrations from '../../drizzle/migrations';
import { migrationsCurrent } from '@kilocode/worker-utils';
import { ensureSessionAccessCacheTables, hasStoredTable } from './migrations';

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

  private hasStoredAccessCacheTables(): boolean {
    return (
      this.schemaReady ||
      (hasStoredTable(this.db, getTableName(scopeIdentityFences)) &&
        hasStoredTable(this.db, getTableName(scopedChildAccess)))
    );
  }

  private async ensureMigrated(): Promise<void> {
    if (this.schemaReady) return;
    this.migration ??= (async () => {
      if (!migrationsCurrent(this.db, LATEST_MIGRATION_MILLIS)) {
        ensureSessionAccessCacheTables(this.db);
        await migrate(this.db, migrations);
      }
      this.migrateLegacyKvEntries();
      this.schemaReady = true;
    })().catch((error: unknown) => {
      this.migration = undefined;
      throw error;
    });
    await this.migration;
  }

  /** Deletes pre-migration KV scoped child entries, optionally only those matching a predicate. */
  private deleteLegacyScopedChildEntries(
    predicate?: (entry: StoredScopedChildAccess) => boolean
  ): void {
    for (const [key, value] of this.ctx.storage.kv.list<unknown>({
      prefix: SCOPED_CHILD_KEY_PREFIX,
    })) {
      if (predicate === undefined || (isStoredScopedChildAccess(value) && predicate(value))) {
        this.ctx.storage.kv.delete(key);
      }
    }
  }

  /** Moves pre-existing KV fences and scoped child entries into the indexed SQLite tables. */
  private migrateLegacyKvEntries(): void {
    const now = Date.now();
    for (const [key, value] of this.ctx.storage.kv.list<unknown>({
      prefix: SCOPE_IDENTITY_KEY_PREFIX,
    })) {
      const sessionId = key.slice(SCOPE_IDENTITY_KEY_PREFIX.length);
      if (sessionId.length > 0) {
        let row: { session_id: string; identity: string; expires_at: number } | null = null;
        if (typeof value === 'string') {
          row = {
            session_id: sessionId,
            identity: value,
            expires_at: now + SESSION_ACCESS_SCOPE_FENCE_TTL_MS,
          };
        } else if (isStoredScopeIdentity(value) && value.expiresAt > now) {
          row = {
            session_id: sessionId,
            identity: value.identity,
            expires_at: value.expiresAt,
          };
        }
        if (row !== null) {
          this.db
            .insert(scopeIdentityFences)
            .values(row)
            .onConflictDoUpdate({
              target: scopeIdentityFences.session_id,
              set: { identity: row.identity, expires_at: row.expires_at },
            })
            .run();
        }
      }
      this.ctx.storage.kv.delete(key);
    }

    for (const [key, value] of this.ctx.storage.kv.list<unknown>({
      prefix: SCOPED_CHILD_KEY_PREFIX,
    })) {
      const sessionId = key.slice(SCOPED_CHILD_KEY_PREFIX.length);
      if (sessionId.length > 0 && isStoredScopedChildAccess(value) && value.expiresAt > now) {
        const row = {
          session_id: sessionId,
          organization_id: value.organizationId,
          cloud_agent_session_scope_id: value.cloudAgentSessionScopeId,
          cloud_agent_worktree_id: value.cloudAgentWorktreeId,
          member_root_kilo_session_id: value.memberRootKiloSessionId,
          expires_at: value.expiresAt,
        };
        this.db
          .insert(scopedChildAccess)
          .values(row)
          .onConflictDoUpdate({
            target: scopedChildAccess.session_id,
            set: {
              organization_id: row.organization_id,
              cloud_agent_session_scope_id: row.cloud_agent_session_scope_id,
              cloud_agent_worktree_id: row.cloud_agent_worktree_id,
              member_root_kilo_session_id: row.member_root_kilo_session_id,
              expires_at: row.expires_at,
            },
          })
          .run();
      }
      this.ctx.storage.kv.delete(key);
    }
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
    if (!this.hasStoredAccessCacheTables()) {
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
    const row = this.db
      .select({
        organizationId: scopedChildAccess.organization_id,
        cloudAgentSessionScopeId: scopedChildAccess.cloud_agent_session_scope_id,
        cloudAgentWorktreeId: scopedChildAccess.cloud_agent_worktree_id,
        memberRootKiloSessionId: scopedChildAccess.member_root_kilo_session_id,
      })
      .from(scopedChildAccess)
      .where(
        and(
          eq(scopedChildAccess.session_id, sessionId),
          gt(scopedChildAccess.expires_at, Date.now())
        )
      )
      .get();
    if (row === undefined) return null;
    return {
      sessionId,
      organizationId: row.organizationId,
      cloudAgentSessionScopeId: row.cloudAgentSessionScopeId,
      cloudAgentWorktreeId: row.cloudAgentWorktreeId,
      memberRootKiloSessionId: row.memberRootKiloSessionId,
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
    const startEpoch = this.currentInvalidationEpoch();
    if (expectedEpoch !== undefined && expectedEpoch !== startEpoch) return;
    if (this.tombstoneExpiresAt(access.sessionId) !== null) return;
    const scopeKey = scopeIdentityKey(access.sessionId);
    const expectedScope = scopeIdentity(access.cloudAgentSessionScopeId, access.organizationId);
    if (!this.schemaReady) {
      const fenceNow = Date.now();
      const existingScope = this.liveScopeIdentity(scopeKey, fenceNow);
      if (existingScope !== null && existingScope !== expectedScope) return;
      if (this.legacyScopedChildEntryConflictsWith(access, fenceNow)) return;
      await this.ensureMigrated();
      if (this.currentInvalidationEpoch() !== startEpoch) return;
      if (this.tombstoneExpiresAt(access.sessionId) !== null) return;
    }

    const now = Date.now();
    const existingScope = this.liveScopeIdentityFromDb(access.sessionId, now);
    if (existingScope !== null && existingScope !== expectedScope) return;
    if (this.scopedChildEntryConflictsWith(access, now)) return;

    this.writeScopeIdentity(access.sessionId, expectedScope, now);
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
    if (!this.schemaReady) {
      const fenceNow = Date.now();
      const existingScope = this.liveScopeIdentity(scopeKey, fenceNow);
      if (existingScope !== null && existingScope !== expectedScope) return;
      if (this.legacyScopedChildEntryConflictsWith(access, fenceNow)) return;
      await this.ensureMigrated();
      if (this.currentInvalidationEpoch() !== startEpoch) return;
      if (this.tombstoneExpiresAt(access.sessionId) !== null) return;
    }
    const now = Date.now();
    const existingScope = this.liveScopeIdentityFromDb(access.sessionId, now);
    if (existingScope !== null && existingScope !== expectedScope) return;
    if (this.scopedChildEntryConflictsWith(access, now)) return;
    this.writeScopeIdentity(access.sessionId, expectedScope, now);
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
    const existingScope = this.liveScopeIdentityFromDb(access.sessionId, now);
    if (existingScope !== null && existingScope !== expectedScope) return;
    if (this.scopedChildConflictsWithDb(access, now)) return;
    if (access.cloudAgentSessionScopeId != null) {
      this.writeScopeIdentity(access.sessionId, expectedScope, now);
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
    if (this.hasStoredAccessCacheTables()) {
      this.db
        .delete(scopeIdentityFences)
        .where(eq(scopeIdentityFences.session_id, sessionId))
        .run();
      this.db.delete(scopedChildAccess).where(eq(scopedChildAccess.session_id, sessionId)).run();
    }
  }

  async remove(sessionId: string): Promise<void> {
    this.bumpInvalidationEpoch();
    this.ctx.storage.kv.delete(scopedChildKey(sessionId));
    if (this.hasStoredSchema()) {
      this.db.delete(sessions).where(eq(sessions.session_id, sessionId)).run();
    }
    if (this.hasStoredAccessCacheTables()) {
      this.db.delete(scopedChildAccess).where(eq(scopedChildAccess.session_id, sessionId)).run();
    }
  }

  async invalidateOrganization(organizationId: string): Promise<void> {
    this.bumpInvalidationEpoch();
    // Scope-identity fences survive invalidation so a late unscoped write cannot replace an
    // adopted child scope; only the cached resolutions and access rows are evicted.
    if (!this.schemaReady) {
      this.deleteLegacyScopedChildEntries(entry => entry.organizationId === organizationId);
    }
    if (this.hasStoredSchema()) {
      this.db.delete(sessions).where(eq(sessions.organization_id, organizationId)).run();
    }
    if (this.hasStoredAccessCacheTables()) {
      this.db
        .delete(scopedChildAccess)
        .where(eq(scopedChildAccess.organization_id, organizationId))
        .run();
    }
  }

  async invalidateAll(): Promise<void> {
    this.bumpInvalidationEpoch();
    if (!this.schemaReady) {
      this.deleteLegacyScopedChildEntries();
    }
    if (this.hasStoredSchema()) {
      this.db.delete(sessions).run();
    }
    if (this.hasStoredAccessCacheTables()) {
      this.db.delete(scopedChildAccess).run();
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
  private writeScopeIdentity(sessionId: string, identity: string, now: number): void {
    this.pruneScopeIdentityEntries(now, sessionId);
    const expiresAt = now + SESSION_ACCESS_SCOPE_FENCE_TTL_MS;
    this.db
      .insert(scopeIdentityFences)
      .values({ session_id: sessionId, identity, expires_at: expiresAt })
      .onConflictDoUpdate({
        target: scopeIdentityFences.session_id,
        set: { identity, expires_at: expiresAt },
      })
      .run();
  }

  private liveScopeIdentityFromDb(sessionId: string, now: number): string | null {
    const row = this.db
      .select({ identity: scopeIdentityFences.identity })
      .from(scopeIdentityFences)
      .where(
        and(eq(scopeIdentityFences.session_id, sessionId), gt(scopeIdentityFences.expires_at, now))
      )
      .get();
    return row?.identity ?? null;
  }

  /**
   * Drops lapsed scope-identity fences and evicts the oldest fences past the hard cap while
   * keeping the fence for `currentSessionId`.
   */
  private pruneScopeIdentityEntries(now: number, currentSessionId: string): void {
    this.db.delete(scopeIdentityFences).where(lte(scopeIdentityFences.expires_at, now)).run();
    this.db
      .delete(scopeIdentityFences)
      .where(
        sql`
          ${scopeIdentityFences.session_id} <> ${currentSessionId}
          AND ${scopeIdentityFences.session_id} IN (
            SELECT ${scopeIdentityFences.session_id}
            FROM ${scopeIdentityFences}
            WHERE ${scopeIdentityFences.session_id} <> ${currentSessionId}
            ORDER BY ${scopeIdentityFences.expires_at} DESC
            LIMIT -1 OFFSET ${MAX_SCOPE_IDENTITY_CACHE_ENTRIES - 1}
          )
        `
      )
      .run();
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

  private scopedChildConflictsWithDb(access: CachedSessionAccess, now: number): boolean {
    const stored = this.db
      .select({
        organizationId: scopedChildAccess.organization_id,
        cloudAgentSessionScopeId: scopedChildAccess.cloud_agent_session_scope_id,
      })
      .from(scopedChildAccess)
      .where(
        and(
          eq(scopedChildAccess.session_id, access.sessionId),
          gt(scopedChildAccess.expires_at, now)
        )
      )
      .get();
    if (stored === undefined) return false;
    return (
      stored.cloudAgentSessionScopeId !== (access.cloudAgentSessionScopeId ?? null) ||
      stored.organizationId !== (access.organizationId ?? null)
    );
  }

  private legacyScopedChildEntryConflictsWith(
    access: CachedScopedChildAccess,
    now: number
  ): boolean {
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

  private scopedChildEntryConflictsWith(access: CachedScopedChildAccess, now: number): boolean {
    const stored = this.db
      .select({
        organizationId: scopedChildAccess.organization_id,
        cloudAgentSessionScopeId: scopedChildAccess.cloud_agent_session_scope_id,
        cloudAgentWorktreeId: scopedChildAccess.cloud_agent_worktree_id,
        memberRootKiloSessionId: scopedChildAccess.member_root_kilo_session_id,
      })
      .from(scopedChildAccess)
      .where(
        and(
          eq(scopedChildAccess.session_id, access.sessionId),
          gt(scopedChildAccess.expires_at, now)
        )
      )
      .get();
    if (stored === undefined) return false;
    return (
      stored.organizationId !== access.organizationId ||
      stored.cloudAgentSessionScopeId !== access.cloudAgentSessionScopeId ||
      stored.cloudAgentWorktreeId !== access.cloudAgentWorktreeId ||
      stored.memberRootKiloSessionId !== access.memberRootKiloSessionId
    );
  }

  private writeScopedChildEntry(access: CachedScopedChildAccess, now: number): void {
    this.pruneScopedChildEntries(now, access.sessionId);
    const expiresAt = now + SESSION_ACCESS_CACHE_TTL_MS;
    this.db
      .insert(scopedChildAccess)
      .values({
        session_id: access.sessionId,
        organization_id: access.organizationId,
        cloud_agent_session_scope_id: access.cloudAgentSessionScopeId,
        cloud_agent_worktree_id: access.cloudAgentWorktreeId,
        member_root_kilo_session_id: access.memberRootKiloSessionId,
        expires_at: expiresAt,
      })
      .onConflictDoUpdate({
        target: scopedChildAccess.session_id,
        set: {
          organization_id: access.organizationId,
          cloud_agent_session_scope_id: access.cloudAgentSessionScopeId,
          cloud_agent_worktree_id: access.cloudAgentWorktreeId,
          member_root_kilo_session_id: access.memberRootKiloSessionId,
          expires_at: expiresAt,
        },
      })
      .run();
  }

  /**
   * Drops expired scoped child entries and evicts the oldest ones past the hard cap while keeping
   * the entry for `currentSessionId`. Runs even when refreshing an existing entry, so expired keys
   * never linger and a pre-existing over-cap store converges back to the bound.
   */
  private pruneScopedChildEntries(now: number, currentSessionId: string): void {
    this.db.delete(scopedChildAccess).where(lte(scopedChildAccess.expires_at, now)).run();
    this.db
      .delete(scopedChildAccess)
      .where(
        sql`
          ${scopedChildAccess.session_id} <> ${currentSessionId}
          AND ${scopedChildAccess.session_id} IN (
            SELECT ${scopedChildAccess.session_id}
            FROM ${scopedChildAccess}
            WHERE ${scopedChildAccess.session_id} <> ${currentSessionId}
            ORDER BY ${scopedChildAccess.expires_at} DESC
            LIMIT -1 OFFSET ${MAX_SCOPED_CHILD_CACHE_ENTRIES - 1}
          )
        `
      )
      .run();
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
