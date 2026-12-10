import type {
  HostedMetadataRequest,
  HostedPrecreateRequest,
  SessionSyncRetentionPolicy,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import { and, eq, isNotNull, lt } from 'drizzle-orm';

import { blobs, receipts, session as sessionTable, sessionRoles } from '../../db/sqlite-schema';
import type { SessionNotification } from '../../notifications/protocol';
import type { Principal } from '../../protocol';
import { snapshot, setHostedStatus } from './notifications';
import {
  effectiveTitle,
  isHosted,
  KEY,
  load,
  logHostedRefusal,
  raise,
  requireHosted,
  update,
  visible,
  type Db,
  type Meta,
} from './session';

export const HOSTED_RETENTION: SessionSyncRetentionPolicy = 'hosted_explicit';

export function boundedTitle(title: string): string {
  return title.slice(0, 1024).replace(/[\uD800-\uDBFF]$/, '');
}

const DEFAULT_SESSION_TITLE_PATTERN =
  /^(New session - |Child session - )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isPlaceholderTitle(title: string | null): boolean {
  if (title === null) return true;
  const trimmed = title.trim();
  return trimmed === '' || DEFAULT_SESSION_TITLE_PATTERN.test(trimmed);
}

/**
 * Creates the hosted session row before any sandbox exists. Admission and the creator index are
 * the caller's (SessionSyncDO's) responsibility; this function owns only the persisted shape:
 * `source_id` stays null until the authenticated runner binds it, and the allocation, when
 * supplied, becomes the first lease owner at epoch 1.
 */
export function precreate(
  db: Db,
  principal: Principal,
  sessionID: string,
  request: HostedPrecreateRequest,
  now: number
): Meta {
  if ((request.retentionPolicy ?? HOSTED_RETENTION) !== HOSTED_RETENTION) {
    raise('invalid_request', 'A hosted session requires hosted_explicit retention');
  }
  const row: typeof sessionTable.$inferInsert = {
    key: KEY,
    session_id: sessionID,
    tenant_type: principal.tenant.type,
    tenant_id: principal.tenant.id,
    creator_id: principal.userID,
    source_id: null,
    producer_epoch: request.allocationID === undefined ? 0 : 1,
    hosted_allocation_id: request.allocationID ?? null,
    last_transition_id: null,
    run_batches: 0,
    retention_policy: request.retentionPolicy ?? HOSTED_RETENTION,
    cloud_agent_session_id: request.cloudAgentSessionId ?? null,
    created_on_platform: request.createdOnPlatform ?? null,
    title_override: request.title === undefined ? null : boundedTitle(request.title),
    last_activity_at: request.lastActivityAt ?? now,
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
    deleted_at: null,
  };
  db.insert(sessionTable).values(row).run();
  db.insert(sessionRoles).values({ principal_id: principal.userID, role: 'owner' }).run();
  const created = load(db);
  if (!created) throw new Error('The precreated session row is missing');
  return created;
}

/**
 * Whether an existing row is the identical precreate binding, rather than a conflict.
 *
 * A precreate without an allocation is a pure identity replay: the row already names the same
 * creator, tenant and Cloud Agent session, so it answers as already hosted and changes nothing.
 * The producer lease is not part of that comparison, because `advance-lease` owns every allocation
 * binding (epoch 0 -> 1 -> 2 ...) and a replayed create or a reconciliation must not reset it. A
 * precreate that names an allocation stays strict: the stored allocation must still be that one.
 * Any other creator, tenant or Cloud Agent session fails closed.
 */
export function samePrecreate(meta: Meta, principal: Principal, request: HostedPrecreateRequest) {
  if (
    meta.creator_id !== principal.userID ||
    meta.retention_policy !== HOSTED_RETENTION ||
    meta.tenant_type !== principal.tenant.type ||
    meta.tenant_id !== principal.tenant.id ||
    meta.cloud_agent_session_id !== (request.cloudAgentSessionId ?? null)
  ) {
    return false;
  }
  if (request.allocationID === undefined && request.cloudAgentSessionId !== undefined) {
    return meta.cloud_agent_session_id !== null;
  }
  return meta.hosted_allocation_id === (request.allocationID ?? null);
}

/**
 * Whether an existing local Cloud Agent native row can be upgraded in place: same creator and
 * tenant, still live, still a plain idle session with no Cloud Agent binding and no lease.
 */
export function adoptable(meta: Meta, principal: Principal): boolean {
  return (
    meta.deleted_at === null &&
    meta.retention_policy === 'idle_90d' &&
    meta.cloud_agent_session_id === null &&
    meta.hosted_allocation_id === null &&
    meta.producer_epoch === 0 &&
    meta.creator_id === principal.userID &&
    meta.tenant_type === principal.tenant.type &&
    meta.tenant_id === principal.tenant.id
  );
}

/**
 * The explicit opt-in upgrade of a matching local row. It changes only the hosted binding and
 * metadata: transcript entities, blobs, revision, lifetime batches and the creation time stay
 * untouched. An allocation, when supplied, becomes the first lease owner at epoch 1; otherwise the
 * row stays fenced until `advance-lease` binds one.
 */
export function adopt(db: Db, meta: Meta, request: HostedPrecreateRequest, now: number): Meta {
  const values: Partial<Meta> = {
    retention_policy: HOSTED_RETENTION,
    cloud_agent_session_id: request.cloudAgentSessionId ?? null,
    created_on_platform: request.createdOnPlatform ?? meta.created_on_platform,
    last_activity_at: Math.max(meta.last_activity_at ?? 0, request.lastActivityAt ?? 0),
    updated_at: now,
  };
  if (request.title !== undefined && meta.title_override === null) {
    values.title_override = boundedTitle(request.title);
  }
  if (request.allocationID !== undefined) {
    values.hosted_allocation_id = request.allocationID;
    values.producer_epoch = 1;
  }
  update(db, values);
  const next = load(db);
  if (!next) throw new Error('The adopted session row is missing');
  return next;
}

/**
 * The compare-and-set producer transition. A real transition advances the epoch, installs the next
 * allocation and clears the source slot, so only that allocation can adopt the new lease. The
 * replacement producer starts a new capture position space (position 0, empty receipt tail) while
 * the transcript entities and the monotonic revision survive. A replay of the persisted transition
 * id returns the committed epoch without touching state.
 */
export function advanceLease(
  db: Db,
  principal: Principal,
  sessionID: string,
  request: { expectedEpoch: number; transitionId: string; nextAllocationID: string },
  now: number
): { epoch: number; allocationID: string; changed: boolean } {
  const meta = visible(db, principal, sessionID);
  if (meta.deleted_at !== null) raise('session_deleted', 'The session was deleted from the cloud');
  if (meta.last_transition_id === request.transitionId) {
    // A transition id is bound to the allocation it installed: replaying it with another
    // allocation is a conflict, never a silent success.
    if (meta.hosted_allocation_id !== request.nextAllocationID) {
      logHostedRefusal('advanceLease', 'allocation_mismatch');
      raise('source_conflict', 'The transition was committed with another allocation');
    }
    return {
      epoch: meta.producer_epoch,
      allocationID: meta.hosted_allocation_id,
      changed: false,
    };
  }
  if (!isHosted(meta)) {
    logHostedRefusal('advanceLease', 'allocation_mismatch');
    raise('source_conflict', 'A local session has no hosted producer lease');
  }
  if (meta.producer_epoch !== request.expectedEpoch) {
    logHostedRefusal('advanceLease', 'epoch_mismatch');
    raise('epoch_conflict', 'The producer epoch changed', { epoch: meta.producer_epoch });
  }
  const nextEpoch = meta.producer_epoch + 1;
  // A fenced attempt releases its byte reservation now, but keeps its cleanup intent until the
  // original upload window ends: the sweep must not remove the attempt record while a late PUT can
  // still write that key, and the late object would otherwise have no cleanup record.
  const fenced = db
    .select({ bytes: blobs.bytes })
    .from(blobs)
    .where(and(eq(blobs.state, 'pending'), lt(blobs.producer_epoch, nextEpoch)))
    .all();
  const released = fenced.reduce((sum, row) => sum + row.bytes, 0);
  if (fenced.length > 0) {
    db.update(blobs)
      .set({ state: 'cleaning', bytes: 0 })
      .where(and(eq(blobs.state, 'pending'), lt(blobs.producer_epoch, nextEpoch)))
      .run();
  }
  // The replacement producer starts a new capture position space; the transcript and the
  // monotonic revision survive, but the previous run's receipts cannot be predecessors.
  db.delete(receipts).where(isNotNull(receipts.batch_id)).run();
  update(db, {
    producer_epoch: nextEpoch,
    hosted_allocation_id: request.nextAllocationID,
    last_transition_id: request.transitionId,
    source_id: null,
    position: 0,
    run_batches: 0,
    ...(released > 0 ? { blob_bytes: Math.max(0, meta.blob_bytes - released) } : {}),
    updated_at: now,
    last_activity_at: now,
  });
  return { epoch: nextEpoch, allocationID: request.nextAllocationID, changed: true };
}

export type MetadataResult = {
  meta: Meta;
  changed: boolean;
  titleChanged: boolean;
  statusChanged: boolean;
  activityChanged: boolean;
  notification?: SessionNotification;
};

/**
 * The exact binding an authorized deletion journal entry must still match. The caller has already
 * proved ownership; this proves the deletion still targets the session it was authorized for.
 */
export function requireJournalBinding(meta: Meta, cloudAgentSessionId: string): void {
  requireHosted(meta);
  if (meta.cloud_agent_session_id === null || meta.cloud_agent_session_id !== cloudAgentSessionId) {
    raise('source_conflict', 'The authorized deletion does not match this session');
  }
}

/**
 * Binds the exact Cloud Agent id an authorized PostgreSQL deletion names to an unbound native
 * `idle_90d` row. It runs in the same transaction as the tombstone, so a later `adoptExisting`
 * precreate sees the tombstone and fails with `session_deleted` instead of adopting a deleted
 * chat. A row already bound to another id is a mismatch, never a silent rebind.
 */
export function bindNativeJournal(db: Db, meta: Meta, cloudAgentSessionId: string): void {
  if (meta.cloud_agent_session_id !== null) {
    if (meta.cloud_agent_session_id !== cloudAgentSessionId) {
      raise('source_conflict', 'The authorized deletion does not match this session');
    }
    return;
  }
  update(db, { cloud_agent_session_id: cloudAgentSessionId });
}

/**
 * Hosted metadata authority: a rename, a status transition and an activity mark. `title` takes
 * precedence over the CLI's auto-generated entity title and `null`/empty clears it again. Only a
 * status transition or a rename emits a notification; an activity-only mark is silent.
 */
export function updateMetadata(
  db: Db,
  principal: Principal,
  sessionID: string,
  request: HostedMetadataRequest,
  now: number
): MetadataResult {
  const meta = visible(db, principal, sessionID);
  if (meta.deleted_at !== null) raise('session_deleted', 'The session was deleted from the cloud');
  requireHosted(meta);

  const values: Partial<Meta> = {};
  let titleChanged = false;
  if (request.title !== undefined) {
    const next =
      request.title === null || request.title.trim() === '' ? null : boundedTitle(request.title);
    if (next !== meta.title_override) {
      values.title_override = next;
      titleChanged = true;
    }
  } else if (request.generatedTitle !== undefined) {
    const candidate = boundedTitle(request.generatedTitle.trim());
    if (
      candidate !== '' &&
      !isPlaceholderTitle(candidate) &&
      isPlaceholderTitle(effectiveTitle(db, meta))
    ) {
      values.title_override = candidate;
      titleChanged = true;
    }
  }
  const statusChanged =
    request.status === undefined ? false : setHostedStatus(db, meta, request.status, now).changed;

  const activityAt =
    request.activityAt === undefined ? undefined : Math.min(request.activityAt, now);
  const activityChanged = activityAt !== undefined && activityAt > (meta.last_activity_at ?? 0);
  if (activityChanged) values.last_activity_at = activityAt;

  if (!titleChanged && !statusChanged && !activityChanged) {
    return { meta, changed: false, titleChanged, statusChanged, activityChanged };
  }
  values.updated_at = now;
  update(db, values);
  const next = load(db);
  if (!next) throw new Error('The updated session row is missing');
  const type = statusChanged
    ? ('session.status.updated' as const)
    : titleChanged
      ? ('session.updated' as const)
      : undefined;
  return {
    meta: next,
    changed: true,
    titleChanged,
    statusChanged,
    activityChanged,
    notification: type === undefined ? undefined : snapshot(db, type, now, next),
  };
}

/**
 * The exact-binding tombstone row for an authorized journal deletion that arrives before the
 * control plane's delayed precreate. The row keeps no user-visible content, holds no tenant
 * admission (`tenant_lease = -1`), and is never added to the creator index. A later precreate
 * with the same identity fails closed on `deleted_at`, so the delayed create cannot resurrect a
 * deleted session as an immortal hosted object.
 */
export function fenceMissingHostedSession(
  db: Db,
  principal: Principal,
  sessionID: string,
  cloudAgentSessionId: string,
  now: number
): Meta {
  db.insert(sessionTable)
    .values({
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
      retention_policy: HOSTED_RETENTION,
      cloud_agent_session_id: cloudAgentSessionId,
      created_on_platform: null,
      title_override: null,
      last_activity_at: now,
      position: 0,
      revision: 0,
      batches: 0,
      entity_count: 0,
      inline_bytes: 0,
      blob_bytes: 0,
      tenant_lease: -1,
      created_at: now,
      updated_at: now,
      last_write_at: now,
      deleted_at: now,
    })
    .run();
  db.insert(sessionRoles).values({ principal_id: principal.userID, role: 'owner' }).run();
  const created = load(db);
  if (!created) throw new Error('The fenced session row is missing');
  return created;
}
