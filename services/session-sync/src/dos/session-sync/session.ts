import { boundedSessionTitle } from '@kilocode/session-ingest-contracts';
import { isDefaultSessionTitle } from '@kilocode/session-ingest-contracts/session-live-summary';
import type { HostedProducer } from '@kilocode/worker-utils/cloud-agent-session-sync';
import type { HostedSessionBinding } from '@kilocode/worker-utils/session-sync-internal-contract';
import { and, desc, eq } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';

import { entities, receipts, session, sessionRoles, sessionStatus } from '../../db/sqlite-schema';
import { sessionStatusSchema } from '../../protocol';
import type {
  ErrorCode,
  Principal,
  Receipt,
  SessionState,
  SessionStatus,
  SyncError,
} from '../../protocol';

export type Db = DrizzleSqliteDODatabase;
export type Meta = typeof session.$inferSelect;

/** The only row key of the `session` table. */
export const KEY = 1;

/** A write that a hosted lease fences; each value is a stable reason code. */
export type HostedRefusalReason =
  | 'producer_missing'
  | 'allocation_mismatch'
  | 'epoch_missing'
  | 'epoch_mismatch'
  | 'source_unbound'
  | 'binding_conflict';
export type HostedOperation =
  | 'precreate'
  | 'register'
  | 'applyBatch'
  | 'setStatus'
  | 'beginBlob'
  | 'abortBlob'
  | 'commitBlob'
  | 'advanceLease'
  | 'metadata'
  | 'delete';

/** Thrown inside a storage transaction to roll it back with a client-visible error. */
export class SyncFailure extends Error {
  constructor(readonly error: SyncError) {
    super(error.message);
    this.name = 'SyncFailure';
  }
}

export function raise(code: ErrorCode, message: string, details?: SyncError['details']): never {
  throw new SyncFailure(details ? { code, message, details } : { code, message });
}

/**
 * A refused hosted write is observable without a session, user or allocation identifier: the
 * Axiom/Loki line carries the route family and one fixed reason only.
 */
export function logHostedRefusal(operation: HostedOperation, reason: HostedRefusalReason): void {
  console.warn(
    JSON.stringify({
      event: 'session_sync_hosted_producer_refused',
      operation,
      reason,
    })
  );
}

/**
 * Whether the session is fenced by a hosted producer lease. `hosted_explicit` retention is part of
 * the identity: a hosted session stays hosted even before an allocation or epoch exists, so a human
 * credential can never bind it and idle retention never deletes it.
 */
export function isHosted(meta: Meta): boolean {
  return (
    meta.retention_policy === 'hosted_explicit' ||
    meta.hosted_allocation_id !== null ||
    meta.producer_epoch > 0
  );
}

/** A hosted-only operation on a local session fails closed. */
export function requireHosted(meta: Meta): void {
  if (!isHosted(meta)) raise('session_type_conflict', 'The session is not a hosted session');
}

/** A local-only operation on a hosted session fails closed; the broker owns hosted deletion. */
export function requireLocal(meta: Meta): void {
  if (isHosted(meta)) {
    raise('session_type_conflict', 'A hosted session must be changed through the hosted broker');
  }
}

/**
 * Every hosted mutation requires the authenticated runtime allocation and its producer epoch.
 * A null `source_id` is a bindable slot, never an authorization. The epoch is mandatory: the Cloud
 * Agent control plane can keep the same allocation ID across a wrapper restart, so an
 * allocation-only credential cannot fence a request that was already admitted before the
 * transition. Local `idle_90d` sessions keep the old rules and need no producer identity.
 */
export function assertHostedProducer(
  meta: Meta,
  producer: HostedProducer | undefined,
  operation: HostedOperation
): void {
  if (!isHosted(meta)) return;
  if (producer === undefined || producer.allocationID === undefined) {
    logHostedRefusal(operation, 'producer_missing');
    raise('producer_fenced', 'The hosted session requires its authenticated runtime allocation');
  }
  if (meta.hosted_allocation_id === null || meta.hosted_allocation_id !== producer.allocationID) {
    logHostedRefusal(operation, 'allocation_mismatch');
    raise('producer_fenced', 'Another runtime allocation owns this hosted session');
  }
  if (producer.producerEpoch === undefined) {
    logHostedRefusal(operation, 'epoch_missing');
    raise('producer_fenced', 'The hosted writer must present its producer epoch');
  }
  if (producer.producerEpoch !== meta.producer_epoch) {
    logHostedRefusal(operation, 'epoch_mismatch');
    raise('producer_fenced', 'The hosted producer lease moved to another runtime');
  }
}

export function load(db: Db): Meta | undefined {
  return db.select().from(session).where(eq(session.key, KEY)).get();
}

export function readStatus(db: Db): SessionStatus | null {
  const row = db.select().from(sessionStatus).where(eq(sessionStatus.key, KEY)).get();
  if (!row) return null;
  const parsed = sessionStatusSchema.safeParse({
    value: row.value,
    version: row.version,
    updatedAt: row.updated_at,
  });
  return parsed.success ? parsed.data : null;
}

function belongs(meta: Meta, principal: Principal, sessionID: string): boolean {
  return (
    meta.session_id === sessionID &&
    meta.tenant_type === principal.tenant.type &&
    meta.tenant_id === principal.tenant.id
  );
}

/** Returns an owner-authorized session, including its tombstone. */
export function visible(db: Db, principal: Principal, sessionID: string): Meta {
  const meta = load(db);
  if (!meta || !belongs(meta, principal, sessionID)) {
    raise('session_not_found', 'The session is not registered');
  }
  const grant = db
    .select({ role: sessionRoles.role })
    .from(sessionRoles)
    .where(eq(sessionRoles.principal_id, principal.userID))
    .get();
  // Until multiplayer is enabled, even an accidentally persisted non-creator
  // owner grant or a future/invalid role must not widen access.
  if (grant?.role !== 'owner' || meta.creator_id !== principal.userID) {
    raise('creator_mismatch', 'Only the session creator can access this session');
  }
  return meta;
}

/** Returns an owner-authorized session that was not deleted. */
export function live(db: Db, principal: Principal, sessionID: string): Meta {
  const meta = visible(db, principal, sessionID);
  if (meta.deleted_at !== null) raise('session_deleted', 'The session was deleted from the cloud');
  return meta;
}

/** All currently granted roles are owners, so reads and writes share one ACL. */
export function writable(
  db: Db,
  principal: Principal,
  sessionID: string,
  producer: HostedProducer | undefined,
  operation: HostedOperation
): Meta {
  const meta = live(db, principal, sessionID);
  assertHostedProducer(meta, producer, operation);
  return meta;
}

export const isPlaceholderTitle = (title: string | null): boolean =>
  !title?.trim() || isDefaultSessionTitle(title?.trim());

function readEntityTitle(db: Db, sessionID: string): string | null | undefined {
  const entity = db
    .select({ value: entities.value })
    .from(entities)
    .where(and(eq(entities.kind, 'session'), eq(entities.id, sessionID)))
    .get();
  if (entity?.value === null || entity?.value === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(entity.value);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (!('title' in parsed)) return null;
      const title = (parsed as { title?: unknown }).title;
      if (typeof title === 'string') return boundedSessionTitle(title);
      if (title === null) return null;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * The single display title resolver. Precedence: deleted session (`null`) -> user rename
 * (`title_override`) -> real CLI entity title -> control-plane `generated_title` -> placeholder
 * CLI entity title. An absent, blob-stored, or unreadable session entity with no generated
 * fallback returns `undefined` (no canonical title) so callers can map it to their wire contract.
 */
export function resolveTitle(db: Db, meta: Meta): string | null | undefined {
  if (meta.deleted_at !== null) return null;
  if (meta.title_override !== null) return boundedSessionTitle(meta.title_override);
  const entityTitle = readEntityTitle(db, meta.session_id);
  if (typeof entityTitle === 'string' && !isPlaceholderTitle(entityTitle)) return entityTitle;
  if (meta.generated_title !== null) return boundedSessionTitle(meta.generated_title);
  return entityTitle;
}

/** How long one resolved-title entry may serve batch notifications without re-reading the entity. */
export const TITLE_CACHE_TTL_MS = 30_000;

type TitleCacheEntry = {
  sessionID: string;
  deletedAt: number | null;
  titleOverride: string | null;
  generatedTitle: string | null;
  title: string | null | undefined;
  checkedAt: number;
  expiresAt: number;
};

/**
 * A single-entry, finite-TTL resolved-title cache scoped to one SessionSyncDO.
 * The entry remembers cached `undefined` and `null` titles, expires on TTL or
 * backward clock movement, and is explicitly invalidated by title-affecting
 * writes. It is deliberately instance-local, never module-global.
 */
export class TitleCache {
  private entry: TitleCacheEntry | undefined;

  constructor(private readonly clock: () => number = () => Date.now()) {}

  invalidate(): void {
    this.entry = undefined;
  }

  resolve(db: Db, meta: Meta): string | null | undefined {
    const now = this.clock();
    const entry = this.entry;
    if (entry) {
      if (
        now >= entry.expiresAt ||
        now < entry.checkedAt ||
        entry.sessionID !== meta.session_id ||
        entry.deletedAt !== meta.deleted_at ||
        entry.titleOverride !== meta.title_override ||
        entry.generatedTitle !== meta.generated_title
      ) {
        this.entry = undefined;
      } else {
        entry.checkedAt = now;
        return entry.title;
      }
    }
    const title = resolveTitle(db, meta);
    this.entry = {
      sessionID: meta.session_id,
      deletedAt: meta.deleted_at,
      titleOverride: meta.title_override,
      generatedTitle: meta.generated_title,
      title,
      checkedAt: now,
      expiresAt: now + TITLE_CACHE_TTL_MS,
    };
    return title;
  }
}

/** Effective display title as a nullable string, mapping a missing title to `null`. */
export function effectiveTitle(db: Db, meta: Meta): string | null {
  return resolveTitle(db, meta) ?? null;
}

/** The compact hosted binding the internal lifecycle routes return. */
export function binding(db: Db, meta: Meta): HostedSessionBinding {
  return {
    sessionID: meta.session_id,
    tenant: { type: meta.tenant_type, id: meta.tenant_id },
    creatorID: meta.creator_id,
    producerEpoch: meta.producer_epoch,
    hostedAllocationID: meta.hosted_allocation_id,
    sourceID: meta.source_id,
    retentionPolicy: meta.retention_policy,
    cloudAgentSessionId: meta.cloud_agent_session_id,
    createdOnPlatform: meta.created_on_platform,
    title: effectiveTitle(db, meta),
    deleted: meta.deleted_at !== null,
    deletedAt: meta.deleted_at,
  };
}

export type ReceiptRow = typeof receipts.$inferSelect;

export function toReceipt(sessionID: string, row: ReceiptRow): Receipt {
  return {
    version: 1,
    sessionID,
    batchID: row.batch_id,
    after: row.after,
    through: row.through,
    revision: row.revision,
    digest: row.digest,
    changes: row.changes,
    committedAt: row.committed_at,
  };
}

/** Reads the state a producer needs to recover; `lastReceipt` is the newest receipt. */
export function toState(db: Db, meta: Meta): SessionState {
  const tenant =
    meta.tenant_type === 'user'
      ? { type: 'user' as const, id: meta.tenant_id }
      : { type: 'organization' as const, id: meta.tenant_id };
  if (meta.deleted_at !== null) {
    return {
      version: 1,
      sessionID: meta.session_id,
      tenant,
      deleted: true,
      deletedAt: meta.deleted_at,
    };
  }
  const last = db.select().from(receipts).orderBy(desc(receipts.through)).limit(1).get();
  return {
    version: 1,
    sessionID: meta.session_id,
    tenant,
    deleted: false,
    creatorID: meta.creator_id,
    sourceID: meta.source_id,
    position: meta.position,
    revision: meta.revision,
    batches: meta.batches,
    lastReceipt: last ? toReceipt(meta.session_id, last) : null,
    usage: {
      entities: meta.entity_count,
      inlineBytes: meta.inline_bytes,
      blobBytes: meta.blob_bytes,
    },
    createdAt: meta.created_at,
    updatedAt: meta.updated_at,
    status: readStatus(db),
  };
}

/**
 * Binds the session to its creator and source. A repeated registration by the
 * same creator and source is a no-op; it never replaces an existing binding.
 * A null source slot is bound only by an allocation that passes the hosted
 * producer fence, so a stale or human credential can never adopt a hosted
 * session. A hosted allocation never creates its own session: precreate owns
 * admission and quota.
 */
export function register(
  db: Db,
  principal: Principal,
  sessionID: string,
  sourceID: string,
  now: number,
  producer?: HostedProducer
): { created: boolean; state: SessionState } {
  const existing = load(db);
  if (existing) {
    const meta = visible(db, principal, sessionID);
    if (meta.deleted_at !== null) {
      raise('session_deleted', 'A deleted session cannot be registered again');
    }
    assertHostedProducer(meta, producer, 'register');
    if (meta.source_id === null) {
      const next = { ...meta, source_id: sourceID, last_activity_at: now, updated_at: now };
      db.update(session)
        .set({ source_id: sourceID, last_activity_at: now, updated_at: now })
        .where(eq(session.key, KEY))
        .run();
      return { created: false, state: toState(db, next) };
    }
    if (meta.source_id !== sourceID) {
      raise('source_conflict', 'The session is bound to another source');
    }
    return { created: false, state: toState(db, meta) };
  }
  if (producer?.allocationID !== undefined) {
    logHostedRefusal('register', 'source_unbound');
    raise('session_not_found', 'The hosted session was not precreated');
  }
  const row = createSession(db, principal, sessionID, now, { source_id: sourceID });
  return { created: true, state: toState(db, row) };
}

export type SessionRowOverrides = Partial<
  Omit<Meta, 'key' | 'session_id' | 'tenant_type' | 'tenant_id' | 'creator_id'>
>;

/**
 * The single persisted shape for every new session row, plus the creator's owner grant.
 * Each creation flow supplies only its flow-specific overrides.
 */
export function createSession(
  db: Db,
  principal: Principal,
  sessionID: string,
  now: number,
  overrides: SessionRowOverrides = {}
): Meta {
  const row: Meta = {
    key: KEY,
    session_id: sessionID,
    tenant_type: principal.tenant.type,
    tenant_id: principal.tenant.id,
    creator_id: principal.userID,
    source_id: null,
    producer_epoch: 0,
    hosted_allocation_id: null,
    last_transition_id: null,
    run_batches: 0,
    retention_policy: 'idle_90d',
    cloud_agent_session_id: null,
    created_on_platform: null,
    title_override: null,
    generated_title: null,
    position: 0,
    revision: 0,
    batches: 0,
    entity_count: 0,
    inline_bytes: 0,
    blob_bytes: 0,
    tenant_lease: 0,
    created_at: now,
    updated_at: now,
    last_write_at: now,
    last_activity_at: now,
    deleted_at: null,
    ...overrides,
  };
  db.insert(session).values(row).run();
  db.insert(sessionRoles).values({ principal_id: principal.userID, role: 'owner' }).run();
  return row;
}

/**
 * Updates counters, positions and metadata. Identity columns and the producer
 * lease move only through registration, adoption and the compare-and-set
 * transition, which own their own writes.
 */
export function update(
  db: Db,
  values: Partial<Omit<Meta, 'key' | 'session_id' | 'tenant_type' | 'tenant_id' | 'creator_id'>>
): void {
  db.update(session).set(values).where(eq(session.key, KEY)).run();
}
