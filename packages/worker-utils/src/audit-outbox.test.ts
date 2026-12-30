import { DatabaseSync } from 'node:sqlite';
import { AUDIT_ALWAYS_FITS_BYTES } from '@kilocode/sts-contracts';
import { sqliteTable } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import {
  AUDIT_MAX_SYNC_EVENT_BYTES,
  AUDIT_TABLE_SPECS,
  advanceAuditWatermark,
  assertSyncAuditEventFits,
  auditEvent,
  auditEventColumns,
  auditPrune,
  auditWatermark,
  insertAuditEvent,
  pruneAuditEventsIfDue,
  readAuditPruneAt,
  readAuditWatermark,
  readOldestAuditEvent,
  recordAuditPrune,
  selectAuditEventRelayRows,
  selectLatestAuditSeq,
  sqliteTableSpec,
  type AuditStorage,
} from './audit-outbox.js';

function createStorage(): { storage: AuditStorage; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE audit_event (
      seq INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      event TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE audit_watermark (
      id INTEGER PRIMARY KEY NOT NULL,
      relayed_seq INTEGER NOT NULL
    );
    CREATE TABLE audit_prune (
      id INTEGER PRIMARY KEY NOT NULL,
      pruned_at INTEGER NOT NULL
    );
  `);
  const storage: AuditStorage = {
    sql: {
      exec<T extends Record<string, string | number | null | ArrayBuffer>>(
        query: string,
        ...bindings: unknown[]
      ) {
        const statement = db.prepare(query);
        const returnsRows = /^\s*(?:SELECT|WITH)\b/i.test(query) || /\bRETURNING\b/i.test(query);
        let rows: T[] | undefined;
        const run = (): T[] => {
          if (rows === undefined) {
            rows = returnsRows
              ? (statement.all(...(bindings as Array<string | number | null>)) as unknown as T[])
              : (statement.run(...(bindings as Array<string | number | null>)), []);
          }
          return rows;
        };
        if (!returnsRows) run();
        return {
          toArray: run,
          next(): IteratorResult<T, undefined> {
            const first = run()[0];
            return first === undefined
              ? { done: true, value: undefined }
              : { done: false, value: first };
          },
        };
      },
    },
  };
  return { storage, db };
}

function seqs(db: DatabaseSync): number[] {
  return db
    .prepare('SELECT seq FROM audit_event ORDER BY seq ASC')
    .all()
    .map(row => row.seq as number);
}

describe('audit outbox canonical tables', () => {
  it('derives the cold-start DDL spec from the canonical Drizzle tables', () => {
    expect(AUDIT_TABLE_SPECS).toEqual([
      {
        name: 'audit_event',
        columns: [
          ['seq', 'INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL'],
          ['event', 'TEXT NOT NULL'],
          ['created_at', 'INTEGER NOT NULL'],
        ],
      },
      {
        name: 'audit_watermark',
        columns: [
          ['id', 'INTEGER PRIMARY KEY NOT NULL'],
          ['relayed_seq', 'INTEGER NOT NULL'],
        ],
      },
      {
        name: 'audit_prune',
        columns: [
          ['id', 'INTEGER PRIMARY KEY NOT NULL'],
          ['pruned_at', 'INTEGER NOT NULL'],
        ],
      },
    ]);
    expect(auditEvent).toBeDefined();
    expect(auditWatermark).toBeDefined();
    expect(auditPrune).toBeDefined();
  });

  it('exposes fresh canonical audit_event column builders from auditEventColumns()', () => {
    const first = auditEventColumns();
    const second = auditEventColumns();
    expect(first).not.toBe(second);
    expect(first.seq).not.toBe(second.seq);
    expect(first.event).not.toBe(second.event);
    expect(first.createdAt).not.toBe(second.createdAt);
    expect(sqliteTableSpec(sqliteTable('audit_event', first))).toEqual(AUDIT_TABLE_SPECS[0]);
    expect(sqliteTableSpec(sqliteTable('audit_event', second))).toEqual(AUDIT_TABLE_SPECS[0]);
  });

  it('derives the synchronous append bound from the relay sure-to-fit bound', () => {
    expect(AUDIT_MAX_SYNC_EVENT_BYTES).toBe(AUDIT_ALWAYS_FITS_BYTES);
    expect(AUDIT_MAX_SYNC_EVENT_BYTES).toBe(50_000);
  });

  it('accepts events just under the byte bound and rejects events at or above it', () => {
    expect(() => assertSyncAuditEventFits('a'.repeat(49_999))).not.toThrow();
    expect(() => assertSyncAuditEventFits('a'.repeat(50_000))).toThrow(
      /synchronous append size bound/
    );
    // 16,667 x 3 UTF-8 bytes = 50,001 bytes, above the bound despite fewer characters.
    expect(() => assertSyncAuditEventFits('€'.repeat(16_667))).toThrow(
      /synchronous append size bound/
    );
    expect(() => assertSyncAuditEventFits('€'.repeat(16_666))).not.toThrow();
  });

  it('reads and advances the relay watermark', () => {
    const { storage } = createStorage();
    expect(readAuditWatermark(storage)).toBe(0);
    advanceAuditWatermark(storage, 5);
    expect(readAuditWatermark(storage)).toBe(5);
    advanceAuditWatermark(storage, 7);
    expect(readAuditWatermark(storage)).toBe(7);
  });

  it('inserts events and scans relay rows, latest and oldest sequences', () => {
    const { storage } = createStorage();
    expect(selectLatestAuditSeq(storage)).toBeNull();
    expect(readOldestAuditEvent(storage)).toBeUndefined();
    expect(insertAuditEvent(storage, '{"n":1}', 100)).toBe(1);
    expect(insertAuditEvent(storage, '{"n":2}', 200)).toBe(2);
    expect(storeSummary(storage)).toEqual({
      latest: 2,
      oldest: { seq: 1, created_at: 100 },
      relay: [
        { seq: 1, event: '{"n":1}' },
        { seq: 2, event: '{"n":2}' },
      ],
      after: [{ seq: 2, event: '{"n":2}' }],
    });
  });

  it('prunes relayed rows strictly older than the cutoff and retains the boundary row', () => {
    const { storage, db } = createStorage();
    insertAuditEvent(storage, 'old', 1_000);
    insertAuditEvent(storage, 'boundary', 2_000);
    insertAuditEvent(storage, 'fresh', 3_000);
    advanceAuditWatermark(storage, 3);
    const result = pruneAuditEventsIfDue(storage, 12_000, {
      retentionMs: 10_000,
      pruneIntervalMs: 1_000,
    });
    expect(result).toEqual({ due: true, pruned: true, moreToPruneNow: false });
    expect(seqs(db)).toEqual([2, 3]);
    expect(readAuditPruneAt(storage)).toBe(12_000);
  });

  it('never deletes rows past the relay watermark even when they are old', () => {
    const { storage, db } = createStorage();
    insertAuditEvent(storage, 'unrelayed', 1_000);
    insertAuditEvent(storage, 'relayed', 1_000);
    advanceAuditWatermark(storage, 1);
    const result = pruneAuditEventsIfDue(storage, 12_000, {
      retentionMs: 10_000,
      pruneIntervalMs: 1_000,
    });
    expect(result).toEqual({ due: true, pruned: true, moreToPruneNow: false });
    // The oldest retained row is seq 2 past the watermark, so pruning stops there.
    expect(seqs(db)).toEqual([2]);
    expect(readAuditPruneAt(storage)).toBe(12_000);
  });

  it('bounds each run by batch count and records prune only when finished', () => {
    const { storage, db } = createStorage();
    for (let index = 0; index < 5; index += 1) {
      insertAuditEvent(storage, `old-${index + 1}`, 1_000);
    }
    advanceAuditWatermark(storage, 5);
    const options = { retentionMs: 10_000, pruneIntervalMs: 1_000, batchRows: 2, maxBatches: 2 };
    const first = pruneAuditEventsIfDue(storage, 12_000, options);
    expect(first).toEqual({ due: true, pruned: true, moreToPruneNow: true });
    expect(seqs(db)).toEqual([5]);
    expect(readAuditPruneAt(storage)).toBeNull();

    const second = pruneAuditEventsIfDue(storage, 12_000, options);
    expect(second).toEqual({ due: true, pruned: true, moreToPruneNow: false });
    expect(seqs(db)).toEqual([]);
    expect(readAuditPruneAt(storage)).toBe(12_000);
  });

  it('reports the batch cap as more work without probing retained rows', () => {
    const { storage, db } = createStorage();
    insertAuditEvent(storage, 'old-1', 1_000);
    insertAuditEvent(storage, 'old-2', 1_000);
    insertAuditEvent(storage, 'fresh', 5_000);
    advanceAuditWatermark(storage, 3);
    const options = { retentionMs: 10_000, pruneIntervalMs: 1_000, batchRows: 2, maxBatches: 1 };

    const first = pruneAuditEventsIfDue(storage, 12_000, options);
    expect(first).toEqual({ due: true, pruned: true, moreToPruneNow: true });
    expect(seqs(db)).toEqual([3]);
    expect(readAuditPruneAt(storage)).toBeNull();

    const second = pruneAuditEventsIfDue(storage, 12_000, options);
    expect(second).toEqual({ due: true, pruned: false, moreToPruneNow: false });
    expect(seqs(db)).toEqual([3]);
    expect(readAuditPruneAt(storage)).toBe(12_000);
  });

  it('respects the prune interval and leaves rows untouched while not due', () => {
    const { storage, db } = createStorage();
    insertAuditEvent(storage, 'old', 0);
    advanceAuditWatermark(storage, 1);
    recordAuditPrune(storage, 1_000);
    const options = { retentionMs: 1_000, pruneIntervalMs: 500 };
    expect(pruneAuditEventsIfDue(storage, 1_499, options)).toEqual({
      due: false,
      pruned: false,
      moreToPruneNow: false,
    });
    expect(seqs(db)).toEqual([1]);
    expect(pruneAuditEventsIfDue(storage, 1_500, options)).toEqual({
      due: true,
      pruned: true,
      moreToPruneNow: false,
    });
    expect(seqs(db)).toEqual([]);
    expect(readAuditPruneAt(storage)).toBe(1_500);
  });
});

function storeSummary(storage: AuditStorage) {
  return {
    latest: selectLatestAuditSeq(storage),
    oldest: readOldestAuditEvent(storage),
    relay: selectAuditEventRelayRows(storage, 0, 10),
    after: selectAuditEventRelayRows(storage, 1, 10),
  };
}
