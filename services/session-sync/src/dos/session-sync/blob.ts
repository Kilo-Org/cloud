import { and, asc, count, eq, inArray, lte, ne } from 'drizzle-orm';

import type { HostedProducer } from '@kilocode/worker-utils/cloud-agent-session-sync';
import { blobs } from '../../db/sqlite-schema';
import { LIMITS, type BlobAck, type BlobRef, type Principal } from '../../protocol';
import {
  assertHostedProducer,
  live,
  load,
  logHostedRefusal,
  raise,
  update,
  visible,
  writable,
  type Db,
  type Meta,
} from './session';

/** Includes the last R2 write and clock skew between the Worker and object. */
export const SWEEP_MARGIN_MS = 60_000;
/** Limits each alarm to a bounded set of SQL rows and R2 keys. */
export const CLEANUP_ITEMS = 64;

export type Upload = { status: 'upload'; attempt: string; key: string; deadline: number };
export type Begin = { status: 'ready' } | Upload;
export type Cleanup = { hash: string; attempt: string; key: string };

/** R2 prefix that holds every private object of one session. */
export function prefix(meta: Meta): string {
  const segments = [meta.tenant_type, meta.tenant_id, meta.session_id].map(encodeURIComponent);
  return `sessions/${segments.join('/')}/blobs/`;
}

export function key(meta: Meta, hash: string, attempt: string): string {
  return `${prefix(meta)}${hash}/${attempt}`;
}

/**
 * Admits exactly one live upload per hash while a fenced attempt may still keep its own cleanup
 * row. A second caller cannot refresh another attempt's deadline, abort it, or PUT to its physical
 * object key.
 */
export function begin(
  db: Db,
  principal: Principal,
  sessionID: string,
  ref: BlobRef,
  now: number,
  producer?: HostedProducer
): Begin {
  const meta = writable(db, principal, sessionID, producer, 'beginBlob');
  const rows = db.select().from(blobs).where(eq(blobs.hash, ref.hash)).all();
  const live = rows.find(row => row.state === 'ready' || row.state === 'unreferenced');
  if (live) {
    if (live.bytes !== ref.bytes) {
      raise('blob_hash_mismatch', 'The size differs from the stored blob with this hash', {
        bytes: live.bytes,
      });
    }
    if (live.state === 'ready') return { status: 'ready' };
    db.update(blobs)
      .set({ deadline: now + LIMITS.unreferencedMs })
      .where(and(eq(blobs.hash, ref.hash), eq(blobs.attempt, live.attempt)))
      .run();
    return { status: 'ready' };
  }
  const pending = rows.find(row => row.state === 'pending');
  if (pending) {
    if (pending.bytes !== ref.bytes) {
      raise('blob_hash_mismatch', 'The size differs from the stored blob with this hash', {
        bytes: pending.bytes,
      });
    }
    raise(
      'upload_in_progress',
      'Another upload or cleanup owns this hash; retry after its deadline',
      { retryAt: Math.max(now, pending.deadline) + SWEEP_MARGIN_MS }
    );
  }
  // A cleaning row the current producer epoch owned still holds the hash until its cleanup ends.
  // A row fenced by a replaced epoch owns only its own R2 key, so a replacement producer can
  // upload the same content again under a new attempt key.
  const cleaning = rows.find(
    row => row.state === 'cleaning' && row.producer_epoch >= meta.producer_epoch
  );
  if (cleaning) {
    if (cleaning.bytes !== ref.bytes) {
      raise('blob_hash_mismatch', 'The size differs from the stored blob with this hash', {
        bytes: cleaning.bytes,
      });
    }
    raise(
      'upload_in_progress',
      'Another upload or cleanup owns this hash; retry after its deadline',
      {
        // Cleanup can claim the row only after its deadline plus the margin.
        retryAt:
          cleaning.deadline <= now
            ? Math.max(now + 5000, cleaning.deadline + SWEEP_MARGIN_MS)
            : Math.max(now, cleaning.deadline) + SWEEP_MARGIN_MS,
      }
    );
  }
  const total = meta.blob_bytes + ref.bytes;
  const usage = db.select({ count: count() }).from(blobs).get();
  if (total > LIMITS.sessionBlobBytes || (usage?.count ?? 0) >= LIMITS.sessionBlobs) {
    raise('storage_budget_exceeded', 'The blob exceeds the session storage budget', {
      blobBytes: LIMITS.sessionBlobBytes,
      blobs: LIMITS.sessionBlobs,
    });
  }
  const attempt = crypto.randomUUID();
  const deadline = now + LIMITS.uploadMs;
  db.insert(blobs)
    .values({
      hash: ref.hash,
      attempt,
      producer_epoch: meta.producer_epoch,
      bytes: ref.bytes,
      state: 'pending',
      deadline,
      created_at: now,
    })
    .run();
  update(db, { blob_bytes: total, updated_at: now });
  return { status: 'upload', attempt, key: key(meta, ref.hash, attempt), deadline };
}

/**
 * Fences only the failing attempt. Keep its deadline and reservation until the
 * sweep, so even a disconnected PUT that finishes late has a cleanup record.
 * An old abort is harmless after either a successful commit or a new attempt.
 */
export function abort(
  db: Db,
  principal: Principal,
  sessionID: string,
  hash: string,
  attempt: string,
  producer?: HostedProducer
): void {
  const meta = visible(db, principal, sessionID);
  assertHostedProducer(meta, producer, 'abortBlob');
  db.update(blobs)
    .set({ state: 'cleaning' })
    .where(and(eq(blobs.hash, hash), eq(blobs.attempt, attempt), eq(blobs.state, 'pending')))
    .run();
}

/** A verified object becomes readable only while its original reservation remains pending. */
export function commit(
  db: Db,
  principal: Principal,
  sessionID: string,
  ref: BlobRef,
  attempt: string,
  now: number,
  producer?: HostedProducer
): BlobAck {
  const meta = live(db, principal, sessionID);
  const row = db
    .select()
    .from(blobs)
    .where(and(eq(blobs.hash, ref.hash), eq(blobs.attempt, attempt)))
    .get();
  if (!row) {
    raise('upload_timeout', 'The upload attempt no longer owns its reservation', {
      hash: ref.hash,
    });
  }
  // A verified attempt is acknowledged before the producer fence: replaying its commit after a
  // lease transition must never fail the request and make the caller delete bytes the session
  // still references.
  if (row.state === 'ready' || row.state === 'unreferenced')
    return { version: 1, hash: ref.hash, bytes: ref.bytes, created: false };
  assertHostedProducer(meta, producer, 'commitBlob');
  // A lease transition while this attempt was in R2 fences it, even when the transition already
  // marked the attempt for cleanup: the epoch that reserved it is not the committed epoch.
  if (row.producer_epoch !== meta.producer_epoch) {
    logHostedRefusal('commitBlob', 'epoch_mismatch');
    raise('producer_fenced', 'The upload started under an older producer lease', {
      hash: ref.hash,
    });
  }
  if (row.state === 'cleaning') {
    raise('upload_timeout', 'The upload attempt no longer owns its reservation', {
      hash: ref.hash,
    });
  }
  if (row.bytes !== ref.bytes) raise('blob_hash_mismatch', 'The upload size does not match');
  if (row.deadline + SWEEP_MARGIN_MS <= now) {
    raise('upload_timeout', 'The upload reservation expired; upload the blob again', {
      hash: ref.hash,
    });
  }
  db.update(blobs)
    .set({ state: 'unreferenced', deadline: now + LIMITS.unreferencedMs })
    .where(and(eq(blobs.hash, ref.hash), eq(blobs.attempt, attempt)))
    .run();
  update(db, { last_write_at: now, last_activity_at: now });
  return { version: 1, hash: ref.hash, bytes: ref.bytes, created: true };
}

/** Derives only this attempt's key, even after deletion or replacement of its row. */
export function target(
  db: Db,
  principal: Principal,
  sessionID: string,
  hash: string,
  attempt: string
) {
  const meta = visible(db, principal, sessionID);
  return { key: key(meta, hash, attempt), deleted: meta.deleted_at !== null };
}

/** Returns the physical object of a verified blob for an authorized owner. */
export function locate(db: Db, principal: Principal, sessionID: string, hash: string) {
  const meta = live(db, principal, sessionID);
  const row = db
    .select({ bytes: blobs.bytes, attempt: blobs.attempt })
    .from(blobs)
    .where(and(eq(blobs.hash, hash), inArray(blobs.state, ['ready', 'unreferenced'])))
    .get();
  if (!row) raise('blob_not_found', 'The blob is not stored for this session', { hash });
  return { key: key(meta, hash, row.attempt), bytes: row.bytes };
}

/** Claims expired attempts before yielding to R2; a claim prevents any later commit. */
export function claim(db: Db, meta: Meta, now: number): Cleanup[] {
  const rows = db
    .select({ hash: blobs.hash, attempt: blobs.attempt })
    .from(blobs)
    .where(and(ne(blobs.state, 'ready'), lte(blobs.deadline, now - SWEEP_MARGIN_MS)))
    .orderBy(asc(blobs.deadline), asc(blobs.hash))
    .limit(CLEANUP_ITEMS)
    .all();
  for (const row of rows) {
    db.update(blobs)
      .set({ state: 'cleaning' })
      .where(and(eq(blobs.hash, row.hash), eq(blobs.attempt, row.attempt)))
      .run();
  }
  return rows.map(row => ({ ...row, key: key(meta, row.hash, row.attempt) }));
}

/** Releases only completed claims; no stale cleanup can remove a replacement attempt. */
export function finish(db: Db, claimed: Cleanup[], now: number): void {
  let released = 0;
  for (const item of claimed) {
    const rows = db
      .delete(blobs)
      .where(
        and(eq(blobs.hash, item.hash), eq(blobs.attempt, item.attempt), eq(blobs.state, 'cleaning'))
      )
      .returning({ bytes: blobs.bytes })
      .all();
    for (const row of rows) released += row.bytes;
  }
  const meta = load(db);
  if (meta && meta.deleted_at === null && released > 0) {
    update(db, { blob_bytes: meta.blob_bytes - released, updated_at: now });
  }
}

/** Earliest non-ready attempt's cleanup time, or null when every blob is ready. */
export function nextSweep(db: Db): number | null {
  const oldest = db
    .select({ deadline: blobs.deadline })
    .from(blobs)
    .where(ne(blobs.state, 'ready'))
    .orderBy(asc(blobs.deadline))
    .limit(1)
    .get();
  return oldest ? oldest.deadline + SWEEP_MARGIN_MS : null;
}
