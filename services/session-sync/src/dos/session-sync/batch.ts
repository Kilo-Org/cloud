import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';

import { blobs, entities, receipts } from '../../db/sqlite-schema';
import { LIMITS, utf8Bytes, type BatchRequest, type Principal, type Receipt } from '../../protocol';
import { raise, toReceipt, update, writable, type Db, type Meta, type ReceiptRow } from './session';
import type { HostedProducer } from '@kilocode/worker-utils/cloud-agent-session-sync';
type BatchWork = { pruneMs: number; pruneAttempts: number; pruneError?: unknown };

/** Durable Object SQLite rejects statements with more than 100 bound parameters. */
const MAX_BIND_PARAMS = 100;
/** `(kind, id)` uses two bindings; reserves headroom for the query predicate. */
const ENTITY_KEYS_PER_QUERY = Math.floor(MAX_BIND_PARAMS / 2) - 2;
/** Inserting one entity row binds seven columns. */
const ENTITY_ROWS_PER_WRITE = Math.floor(MAX_BIND_PARAMS / 7) - 2;
/** A blob hash plus the two eligible states and the deadline stay inside the limit. */
const BLOB_HASHES_PER_STATEMENT = MAX_BIND_PARAMS - 10;
/** Each `(kind, id)` delete predicate binds two columns. */
const ENTITY_KEYS_PER_DELETE = ENTITY_KEYS_PER_QUERY;

type EntityKey = { kind: string; id: string };
type EntityState = EntityKey & { inline: number; hash: string | null };
type UpsertRow = {
  kind: string;
  id: string;
  revision: number;
  value: string | null;
  blob_hash: string | null;
  blob_bytes: number | null;
  inline_bytes: number;
};

function entityKey(kind: string, id: string): string {
  return JSON.stringify([kind, id]);
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

/**
 * Applies one batch, records its receipt, and advances the source position.
 * Call inside a storage transaction: any failure must roll back every write.
 * `digest` is the SHA-256 of the exact request body, so a retry must repeat the
 * packet byte for byte.
 *
 * A retry of a recorded batch returns its receipt unchanged. Once a receipt
 * leaves the bounded tail, the committed position already covers the batch,
 * so the predecessor check refuses it instead of applying it again.
 */
export function apply(
  db: Db,
  principal: Principal,
  sessionID: string,
  batch: BatchRequest,
  digest: string,
  now: number,
  work?: BatchWork,
  producer?: HostedProducer
): { receipt: Receipt; meta?: Meta } {
  const meta = writable(db, principal, sessionID, producer, 'applyBatch');
  if (meta.source_id !== batch.sourceID) {
    raise('source_conflict', 'The session is bound to another source');
  }

  const prior = db.select().from(receipts).where(eq(receipts.batch_id, batch.batchID)).get();
  if (prior) {
    if (prior.digest !== digest) {
      raise('batch_conflict', 'The batch ID was already committed with different content');
    }
    return { receipt: toReceipt(sessionID, prior) };
  }

  if (batch.after !== meta.position) {
    if (batch.through <= meta.position) {
      raise('batch_superseded', 'The committed position already covers this batch', {
        position: meta.position,
      });
    }
    raise('position_conflict', '`after` does not match the committed position', {
      position: meta.position,
    });
  }

  const revision = meta.revision + 1;
  const prefetched = new Map<string, EntityState>();
  const blobHashes = new Set<string>();
  const seenKeys = new Set<string>();
  const keys: EntityKey[] = [];
  for (const change of batch.changes) {
    const key = entityKey(change.kind, change.id);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      keys.push({ kind: change.kind, id: change.id });
    }
    if (change.op !== 'remove' && 'blob' in change) blobHashes.add(change.blob.hash);
  }

  for (const group of chunks(keys, ENTITY_KEYS_PER_QUERY)) {
    const rows = db
      .select({
        kind: entities.kind,
        id: entities.id,
        inline: entities.inline_bytes,
        hash: entities.blob_hash,
      })
      .from(entities)
      .where(or(...group.map(key => and(eq(entities.kind, key.kind), eq(entities.id, key.id)))))
      .all();
    for (const row of rows) prefetched.set(entityKey(row.kind, row.id), row);
  }

  const availableBlobs = new Map<string, { bytes: number }>();
  for (const group of chunks([...blobHashes], BLOB_HASHES_PER_STATEMENT)) {
    const rows = db
      .select({ hash: blobs.hash, bytes: blobs.bytes })
      .from(blobs)
      .where(and(inArray(blobs.hash, group), inArray(blobs.state, ['ready', 'unreferenced'])))
      .all();
    for (const row of rows) {
      if (!availableBlobs.has(row.hash)) availableBlobs.set(row.hash, row);
    }
  }

  let entityCount = meta.entity_count;
  let inlineBytes = meta.inline_bytes;
  const touched = new Set<string>();
  const current = new Map(prefetched);
  const upserts = new Map<string, UpsertRow>();

  for (const change of batch.changes) {
    const key = entityKey(change.kind, change.id);
    const prev = current.get(key);
    if (prev?.hash) touched.add(prev.hash);

    if (change.op === 'remove') {
      if (!prev) continue;
      current.delete(key);
      upserts.delete(key);
      entityCount -= 1;
      inlineBytes -= prev.inline;
      continue;
    }

    let row: Pick<UpsertRow, 'value' | 'blob_hash' | 'blob_bytes' | 'inline_bytes'>;
    if ('blob' in change) {
      const blob = availableBlobs.get(change.blob.hash);
      if (!blob) {
        raise('blob_missing', 'Upload the blob before referencing it', { hash: change.blob.hash });
      }
      if (blob.bytes !== change.blob.bytes) {
        raise('invalid_request', 'The blob size does not match the stored blob', {
          hash: change.blob.hash,
          bytes: blob.bytes,
        });
      }
      row = { value: null, blob_hash: change.blob.hash, blob_bytes: blob.bytes, inline_bytes: 0 };
      touched.add(change.blob.hash);
    } else {
      const value = JSON.stringify(change.value);
      row = { value, blob_hash: null, blob_bytes: null, inline_bytes: utf8Bytes(value) };
    }

    current.set(key, {
      kind: change.kind,
      id: change.id,
      inline: row.inline_bytes,
      hash: row.blob_hash,
    });
    upserts.set(key, { kind: change.kind, id: change.id, revision, ...row });
    if (!prev) entityCount += 1;
    inlineBytes += row.inline_bytes - (prev?.inline ?? 0);
  }

  if (entityCount > LIMITS.sessionEntities || inlineBytes > LIMITS.sessionInlineBytes) {
    raise('storage_budget_exceeded', 'The batch exceeds the session storage budget', {
      entities: LIMITS.sessionEntities,
      inlineBytes: LIMITS.sessionInlineBytes,
    });
  }

  const deletes: EntityKey[] = [];
  for (const [key, row] of prefetched) {
    if (!current.has(key)) deletes.push({ kind: row.kind, id: row.id });
  }
  for (const group of chunks(deletes, ENTITY_KEYS_PER_DELETE)) {
    db.delete(entities)
      .where(or(...group.map(key => and(eq(entities.kind, key.kind), eq(entities.id, key.id)))))
      .run();
  }
  for (const group of chunks([...upserts.values()], ENTITY_ROWS_PER_WRITE)) {
    db.insert(entities)
      .values(group)
      .onConflictDoUpdate({
        target: [entities.kind, entities.id],
        set: {
          revision: sql`excluded.revision`,
          value: sql`excluded.value`,
          blob_hash: sql`excluded.blob_hash`,
          blob_bytes: sql`excluded.blob_bytes`,
          inline_bytes: sql`excluded.inline_bytes`,
        },
      })
      .run();
  }

  for (const group of chunks([...touched], BLOB_HASHES_PER_STATEMENT)) {
    db.update(blobs)
      .set({
        state: sql`case when exists (select 1 from entities where entities.blob_hash = blobs.hash) then 'ready' else 'unreferenced' end`,
        deadline: now,
      })
      .where(and(inArray(blobs.hash, group), inArray(blobs.state, ['ready', 'unreferenced'])))
      .run();
  }

  const updated = {
    position: batch.through,
    revision,
    batches: meta.batches + 1,
    run_batches: meta.run_batches + 1,
    entity_count: entityCount,
    inline_bytes: inlineBytes,
    updated_at: now,
    last_write_at: now,
    last_activity_at: now,
  };
  update(db, updated);

  const receipt: ReceiptRow = {
    batch_id: batch.batchID,
    digest,
    after: batch.after,
    through: batch.through,
    revision,
    changes: batch.changes.length,
    committed_at: now,
  };
  db.insert(receipts).values(receipt).run();
  prune(db, meta.run_batches + 1, work);
  return { receipt: toReceipt(sessionID, receipt), meta: { ...meta, ...updated } };
}

/**
 * One accepted batch inserts one receipt; positions strictly order that tail. The per-run batch
 * count decides pruning, because a producer transition clears the tail without resetting the
 * lifetime count. Reading the row count instead would scan the whole tail on every accepted batch.
 */
function prune(db: Db, accepted: number, work?: BatchWork): void {
  if (accepted <= LIMITS.receipts) return;
  const started = work ? performance.now() : 0;
  if (work) work.pruneAttempts++;
  try {
    const oldest = db
      .select({ through: receipts.through })
      .from(receipts)
      .orderBy(asc(receipts.through))
      .limit(1)
      .get();
    if (oldest) db.delete(receipts).where(eq(receipts.through, oldest.through)).run();
  } catch (error) {
    if (work) work.pruneError = error;
    throw error;
  } finally {
    if (work) work.pruneMs += performance.now() - started;
  }
}
