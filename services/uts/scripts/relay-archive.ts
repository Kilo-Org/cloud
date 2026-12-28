import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import {
  AUDIT_RELAY_BATCH_EVENTS,
  AUDIT_RELAY_TERMINAL_SIGNAL_EVENTS,
  ArchivedBatchSchema,
  AuditBatchSchema,
} from '@kilocode/sts-contracts';
import { AUDIT_RELAY_LAGGING_EVENT } from '../src/audit/maintenance';

const ARCHIVE_PREFIX = 'streams/';

export type Archived = {
  archived: Map<string, Map<number, string>>;
  objects: number;
  conflicts: number;
};

type StoredObject = { key: string; blobIds: string[] };

/**
 * Miniflare v3's R2 persistence keeps object metadata (`key`, `blob_id`) in SQLite and raw bytes
 * in opaque `blobs/<blob_id>` files, so the archive key is only known from the metadata. Returns
 * the objects under `streams/` only; dead-letter custody under `dead-letter/` holds raw queue
 * message bytes, which can also be gzip-compressed audit batches, and must not count as archived.
 */
function storedObjects(sqlitePath: string): StoredObject[] {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true });
  } catch {
    return [];
  }
  try {
    const present = db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = '_mf_objects'"
      )
      .get();
    if (present === undefined) return [];
    const objects: StoredObject[] = [];
    for (const row of db.prepare('SELECT key, blob_id FROM _mf_objects').all()) {
      if (typeof row.key !== 'string' || !row.key.startsWith(ARCHIVE_PREFIX)) continue;
      if (typeof row.blob_id === 'string') {
        objects.push({ key: row.key, blobIds: [row.blob_id] });
        continue;
      }
      // A completed multipart upload stores no `blob_id` on the object row; its parts are linked
      // to the object key and concatenate in part-number order.
      const parts = db
        .prepare(
          'SELECT blob_id FROM _mf_multipart_parts WHERE object_key = ? ORDER BY part_number'
        )
        .all(row.key);
      const blobIds = parts
        .map(part => part.blob_id)
        .filter((id): id is string => typeof id === 'string');
      if (blobIds.length > 0) objects.push({ key: row.key, blobIds });
    }
    return objects;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function filesUnder(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(path));
    else files.push(path);
  }
  return files;
}

/** Reads the miniflare R2 blobs of the archive, keeping each stream's sequence to event id. */
export function readArchive(root: string): Archived {
  const archived = new Map<string, Map<number, string>>();
  let objects = 0;
  let conflicts = 0;
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    return { archived, objects, conflicts };
  }
  const databases: string[] = [];
  const blobs = new Map<string, string>();
  for (const path of filesUnder(root)) {
    if (path.endsWith('.sqlite')) databases.push(path);
    else if (basename(dirname(path)) === 'blobs') blobs.set(basename(path), path);
  }
  for (const database of databases) {
    for (const object of storedObjects(database)) {
      const paths: string[] = [];
      let missing = false;
      for (const id of object.blobIds) {
        const path = blobs.get(id);
        if (path === undefined) {
          missing = true;
          break;
        }
        paths.push(path);
      }
      if (missing) continue;
      let body: unknown;
      try {
        const raw =
          paths.length === 1
            ? readFileSync(paths[0])
            : Buffer.concat(paths.map(path => readFileSync(path)));
        body = JSON.parse(gunzipSync(raw).toString('utf8'));
      } catch {
        continue;
      }
      const batch =
        AuditBatchSchema.safeParse(body).data ?? ArchivedBatchSchema.safeParse(body).data?.batch;
      if (batch === undefined || !batch.stream.startsWith('uts:')) continue;
      const { stream, fromSeq, events } = batch;
      objects += 1;
      let seqs = archived.get(stream);
      if (seqs === undefined) {
        seqs = new Map();
        archived.set(stream, seqs);
      }
      for (const [offset, event] of events.entries()) {
        const seq = fromSeq + offset;
        const held = seqs.get(seq);
        if (held !== undefined) {
          conflicts += 1;
          if (held !== event.id) console.log(`MISMATCH ${stream} seq ${seq}`);
        }
        seqs.set(seq, event.id);
      }
    }
  }
  return { archived, objects, conflicts };
}

const RELAY_EVENT_PATTERN = /"event":"((?:uts\.)?audit_relay\.[a-z_.]+)"/g;

export type RelayLogSummary = {
  events: Record<string, number>;
  lagAlerts: number;
  duplicateBatches: number;
  terminalSignals: Record<string, number>;
};

/** Counts relay log events by wire name, separating lag alerts, duplicate batches, and terminal signals. */
export function summarizeRelayLogs(text: string): RelayLogSummary {
  const events: Record<string, number> = {};
  for (const match of text.matchAll(RELAY_EVENT_PATTERN)) {
    const name = match[1];
    if (name === undefined) continue;
    events[name] = (events[name] ?? 0) + 1;
  }
  const terminalSignals: Record<string, number> = {};
  for (const name of AUDIT_RELAY_TERMINAL_SIGNAL_EVENTS) {
    const count = events[name] ?? 0;
    if (count > 0) terminalSignals[name] = count;
  }
  return {
    events,
    lagAlerts: events[AUDIT_RELAY_LAGGING_EVENT] ?? 0,
    duplicateBatches: events[AUDIT_RELAY_BATCH_EVENTS.duplicate] ?? 0,
    terminalSignals,
  };
}
