/**
 * The migration-journal guard reads generated files only: it needs no database,
 * so it lives in its own suite and runs wherever this package's tests run —
 * including the DB-less `workspace-tests` matrix. The DB-backed suites in
 * `schema.test.ts` connect to `POSTGRES_URL` and cannot run there.
 *
 * Drizzle applies a migration only when its `folderMillis` is newer than the
 * newest applied row, so a rebased branch that appends its migration with a
 * stale `when` is skipped forever on every database that already applied the
 * entry before it.
 */
import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const SNAPSHOT_HEADER_BYTES = 512;

/**
 * Snapshot documents are over a megabyte, but the chain only needs `id` and
 * `prevId`, which drizzle writes at the top of the file. Read just the header
 * and fall back to full parsing when the keys are not both in the prefix.
 */
function readSnapshotHeader(filePath: string): { id?: string; prevId?: string } {
  const buffer = Buffer.allocUnsafe(SNAPSHOT_HEADER_BYTES);
  const fd = fs.openSync(filePath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buffer, 0, SNAPSHOT_HEADER_BYTES, 0);
  } finally {
    fs.closeSync(fd);
  }
  const prefix = buffer.toString('utf-8', 0, bytesRead);
  // Only top-level keys count: stop before the first nested object or array.
  const nested = prefix.slice(1).search(/[[{]/);
  const header = nested === -1 ? prefix : prefix.slice(0, nested + 1);
  const id = /(?:^\{|[\n,])\s*"id"\s*:\s*"([^"]+)"/.exec(header)?.[1];
  const prevId = /(?:^\{|[\n,])\s*"prevId"\s*:\s*"([^"]+)"/.exec(header)?.[1];
  if (id !== undefined && prevId !== undefined) {
    return { id, prevId };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as {
    id?: string;
    prevId?: string;
  };
  return { id: parsed.id, prevId: parsed.prevId };
}

describe('migration journal', () => {
  it('keeps a newly appended migration newer than every entry before it', () => {
    const journalPath = path.join(__dirname, 'migrations', 'meta', '_journal.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf-8')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entries = journal.entries;

    for (let index = 1; index < entries.length; index++) {
      const previous = entries[index - 1];
      const current = entries[index];
      if (!previous || !current) throw new Error('journal entry missing');
      expect(current.idx).toBe(previous.idx + 1);
    }

    // New migrations are appended, so the tail must be newer than every earlier
    // entry. (0035 predates this guard and is re-created by 0038, so only the
    // appended tail is asserted here.)
    const last = entries.at(-1);
    if (!last) throw new Error('journal is empty');
    for (const entry of entries.slice(0, -1)) {
      expect(last.when).toBeGreaterThan(entry.when);
    }

    for (const entry of entries) {
      expect(fs.existsSync(path.join(__dirname, 'migrations', `${entry.tag}.sql`))).toBe(true);
    }
  });

  it('keeps the owner-scoped security findings index migration retry-safe', () => {
    const migrationTag = '0574_security_findings_owner_status_repo_indexes';
    const journalPath = path.join(__dirname, 'migrations', 'meta', '_journal.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf-8')) as {
      entries: { tag: string }[];
    };
    expect(journal.entries.some(entry => entry.tag === migrationTag)).toBe(true);

    const migrationPath = path.join(__dirname, 'migrations', `${migrationTag}.sql`);
    const statements = fs
      .readFileSync(migrationPath, 'utf-8')
      .split('--> statement-breakpoint')
      .map(statement => statement.trim());

    expect(statements).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_org_status_repo";',
      'CREATE INDEX CONCURRENTLY "idx_security_findings_org_status_repo" ON "security_findings" USING btree ("owned_by_organization_id","status","repo_full_name") WHERE "security_findings"."status" = \'open\' AND "security_findings"."owned_by_organization_id" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_user_status_repo";',
      'CREATE INDEX CONCURRENTLY "idx_security_findings_user_status_repo" ON "security_findings" USING btree ("owned_by_user_id","status","repo_full_name") WHERE "security_findings"."status" = \'open\' AND "security_findings"."owned_by_user_id" IS NOT NULL;',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
  });

  it('keeps the external side-effect outbox retention index migration retry-safe', () => {
    const migrationTag = '0635_external_side_effect_outbox_retention_indexes';
    const journalPath = path.join(__dirname, 'migrations', 'meta', '_journal.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf-8')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entry = journal.entries.find(candidate => candidate.tag === migrationTag);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(635);
    expect(entry.when).toBeGreaterThan(previous.when);

    const migrationPath = path.join(__dirname, 'migrations', `${migrationTag}.sql`);
    const statements = fs
      .readFileSync(migrationPath, 'utf-8')
      .split('--> statement-breakpoint')
      .map(statement => statement.trim());

    expect(statements).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_external_side_effect_outbox_delivered_purge";',
      'CREATE INDEX CONCURRENTLY "IDX_external_side_effect_outbox_delivered_purge" ON "external_side_effect_outbox" USING btree ("delivered_at") WHERE "external_side_effect_outbox"."status" = \'delivered\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_external_side_effect_outbox_failed_purge";',
      'CREATE INDEX CONCURRENTLY "IDX_external_side_effect_outbox_failed_purge" ON "external_side_effect_outbox" USING btree ("created_at") WHERE "external_side_effect_outbox"."status" = \'failed\';',
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = statements
      .join('\n')
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+";/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
  });

  /**
   * `drizzle-kit check` only looks for id collisions and `generate` diffs against
   * the newest snapshot alone, so both miss a broken chain in the middle. A
   * merge resolution once renamed a snapshot away (#11124), leaving journal idx
   * 361 with no snapshot and making 0362's `prevId` dangle; every check stayed
   * green because the latest snapshot was intact.
   *
   * The five gaps listed below predate this guard (2026-04..08) and are left
   * alone. They are allowed, not required: the assertions are subset checks, so
   * repairing one of them later keeps the suite green, while any new gap or a
   * newly dangling `prevId` fails.
   */
  it('keeps every journal entry backed by a snapshot and every prevId resolvable', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const metaDir = path.join(migrationsDir, 'meta');
    const rootPrevId = '00000000-0000-0000-0000-000000000000';
    const legacyGaps = new Set([21, 34, 72, 110, 303]);

    const journal = JSON.parse(fs.readFileSync(path.join(metaDir, '_journal.json'), 'utf-8')) as {
      entries: { idx: number; tag: string }[];
    };

    // A snapshot document is over a megabyte. Read just the header needed for
    // the chain instead of parsing every snapshot; the newest entries still get
    // a full parse so a truncated or conflicted recent snapshot is caught.
    const snapshotByIdx = new Map<number, { id: string; prevId: string }>();
    const missing: number[] = [];
    for (const entry of journal.entries) {
      const file = path.join(metaDir, `${entry.idx.toString().padStart(4, '0')}_snapshot.json`);
      if (!fs.existsSync(file)) {
        missing.push(entry.idx);
        continue;
      }
      const { id, prevId } = readSnapshotHeader(file);
      if (id === undefined || prevId === undefined) {
        throw new Error(`snapshot ${entry.idx} is missing its id or prevId`);
      }
      snapshotByIdx.set(entry.idx, { id, prevId });
    }
    for (const entry of journal.entries.slice(-5)) {
      const file = path.join(metaDir, `${entry.idx.toString().padStart(4, '0')}_snapshot.json`);
      if (!fs.existsSync(file)) continue;
      JSON.parse(fs.readFileSync(file, 'utf-8'));
    }

    const ids = new Set([...snapshotByIdx.values()].map(snapshot => snapshot.id));
    const dangling: number[] = [];
    for (const [idx, snapshot] of snapshotByIdx) {
      if (snapshot.prevId === rootPrevId) continue;
      if (!ids.has(snapshot.prevId)) dangling.push(idx);
    }

    // Each legacy gap leaves the entry right after it prevId-ing a snapshot that
    // never existed. Every other unresolved `prevId` is new breakage.
    const allowedDangling = new Set(
      [...legacyGaps].map(gap => gap + 1).filter(idx => snapshotByIdx.has(idx))
    );

    expect(missing.filter(idx => !legacyGaps.has(idx))).toEqual([]);
    expect(dangling.filter(idx => !allowedDangling.has(idx))).toEqual([]);

    // Beyond the legacy gaps the chain must close exactly: prevId of each
    // snapshot is the id of the previous existing one. An entry right after a
    // legacy gap is exempt only while that gap is still unfilled — if someone
    // restores the snapshot later, its successor is held to the exact check too.
    const indexes = [...snapshotByIdx.keys()].sort((a, b) => a - b);
    for (let position = 1; position < indexes.length; position++) {
      const current = indexes[position];
      const previous = indexes[position - 1];
      if (current === undefined || previous === undefined) continue;
      if (legacyGaps.has(current - 1) && !snapshotByIdx.has(current - 1)) continue;
      const currentSnapshot = snapshotByIdx.get(current);
      const previousSnapshot = snapshotByIdx.get(previous);
      if (!currentSnapshot || !previousSnapshot) continue;
      expect({ idx: current, prevId: currentSnapshot.prevId }).toEqual({
        idx: current,
        prevId: previousSnapshot.id,
      });
    }
  });

  it('reads snapshot headers from the prefix and falls back to full JSON parsing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-journal-'));
    try {
      const fastPath = path.join(dir, 'fast.json');
      fs.writeFileSync(
        fastPath,
        `{\n  "id": "id-1",\n  "prevId": "prev-1",\n  "version": "7",\n  "tables": {}\n}\n`
      );
      expect(readSnapshotHeader(fastPath)).toEqual({ id: 'id-1', prevId: 'prev-1' });

      const lateKeys = path.join(dir, 'late-keys.json');
      fs.writeFileSync(
        lateKeys,
        `{\n  "version": "7",\n  "pad": "${'x'.repeat(SNAPSHOT_HEADER_BYTES)}",\n  "id": "id-late",\n  "prevId": "prev-late"\n}\n`
      );
      expect(readSnapshotHeader(lateKeys)).toEqual({ id: 'id-late', prevId: 'prev-late' });

      const malformed = path.join(dir, 'malformed.json');
      fs.writeFileSync(malformed, '{\n  "id": "id-malformed",\n  "prevId": ');
      expect(() => readSnapshotHeader(malformed)).toThrow(SyntaxError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
