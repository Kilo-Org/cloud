/**
 * Guards the concurrent partial B-tree index that backs the pending export
 * notification sweep on user_data_exports:
 * - `IDX_user_data_exports_pending_notifications` is ordered by
 *   `(completed_at, id)` and covers only ready rows whose notification is still
 *   pending or sending with attempts remaining.
 * Reads generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0543_user_data_exports_pending_notifications_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_TAG = '0542_cloud_agent_worktrees_session_manifest_gin_index';
const INDEX_NAME = 'IDX_user_data_exports_pending_notifications';
const PENDING_WHERE =
  '"user_data_exports"."status" = \'ready\' AND "user_data_exports"."email_status" IN (\'pending\', \'sending\') AND "user_data_exports"."email_attempt_count" < 4';

const DECLARED_INDEX = {
  name: INDEX_NAME,
  columns: [
    {
      expression: 'completed_at',
      isExpression: false,
      asc: true,
      nulls: 'last',
    },
    {
      expression: 'id',
      isExpression: false,
      asc: true,
      nulls: 'last',
    },
  ],
  isUnique: false,
  where: PENDING_WHERE,
  concurrently: true,
  method: 'btree',
  with: {},
};

type GeneratedSchema = {
  tables: Record<string, { indexes: Record<string, Record<string, unknown>> }>;
};

function generatedSchema(): GeneratedSchema {
  return generateDrizzleJson(schema) as unknown as GeneratedSchema;
}

function declaredPendingIndex(): Record<string, unknown> | undefined {
  return generatedSchema().tables['public.user_data_exports']?.indexes[INDEX_NAME];
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, unknown> }>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  );
}

function hasPendingNotificationIndex(): boolean {
  const index = declaredPendingIndex();
  return (
    index !== undefined &&
    index.concurrently === true &&
    index.method === 'btree' &&
    index.isUnique === false &&
    index.where === PENDING_WHERE &&
    Array.isArray(index.columns) &&
    index.columns.length === 2 &&
    (index.columns[0] as { expression?: unknown }).expression === 'completed_at' &&
    (index.columns[1] as { expression?: unknown }).expression === 'id'
  );
}

type ExportRow = {
  id: string;
  status: string;
  email_status: string;
  email_attempt_count: number;
  expires_at: string | null;
  email_lease_expires_at: string | null;
  completed_at: string;
};

/**
 * Deterministic structural model for the pending-notification sweep. Without the
 * partial index every row is visited; with it only the ready pending/sending
 * candidates are visited in `(completed_at, id)` order.
 */
function pendingNotificationSweep(
  indexed: boolean,
  rows: ExportRow[],
  now: string
): { ids: string[]; work: number } {
  let candidates: ExportRow[];
  if (indexed) {
    candidates = rows.filter(
      row =>
        row.status === 'ready' &&
        (row.email_status === 'pending' || row.email_status === 'sending') &&
        row.email_attempt_count < 4
    );
  } else {
    candidates = rows;
  }

  const ids = candidates
    .filter(
      row =>
        row.status === 'ready' &&
        row.expires_at !== null &&
        row.expires_at > now &&
        row.email_attempt_count < 4 &&
        (row.email_status === 'pending' ||
          (row.email_status === 'sending' &&
            row.email_lease_expires_at !== null &&
            row.email_lease_expires_at < now))
    )
    .sort((a, b) => a.completed_at.localeCompare(b.completed_at) || a.id.localeCompare(b.id))
    .slice(0, 100)
    .map(row => row.id);

  return { ids, work: candidates.length + ids.length };
}

describe('user_data_exports pending notifications index migration', () => {
  it('declares the concurrent partial B-tree index on user_data_exports', () => {
    expect(declaredPendingIndex()).toEqual(DECLARED_INDEX);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(543);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const indexes = currentSnapshot.tables['public.user_data_exports']?.indexes;
    expect(indexes?.[INDEX_NAME]).toEqual(DECLARED_INDEX);
    // Existing indexes remain intact alongside the new one.
    expect(indexes?.['IDX_user_data_exports_ready_expiry']).toBeDefined();
    expect(indexes?.['IDX_user_data_exports_email_lease_expiry']).toBeDefined();
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "user_data_exports" USING btree ("completed_at","id") WHERE "user_data_exports"."status" = 'ready' AND "user_data_exports"."email_status" IN ('pending', 'sending') AND "user_data_exports"."email_attempt_count" < 4;`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('scans only pending-ready candidates and preserves sweep ordering and exclusions', () => {
    const rows: ExportRow[] = [];
    for (let index = 0; index < 5000; index++) {
      rows.push({
        id: `sent-${index}`,
        status: 'ready',
        email_status: 'sent',
        email_attempt_count: 1,
        expires_at: '2026-02-01T00:00:00Z',
        email_lease_expires_at: null,
        completed_at: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}Z`,
      });
    }
    rows.push(
      {
        id: 'pending-later',
        status: 'ready',
        email_status: 'pending',
        email_attempt_count: 0,
        expires_at: '2026-02-01T00:00:00Z',
        email_lease_expires_at: null,
        completed_at: '2026-01-01T00:00:05Z',
      },
      {
        id: 'pending-earlier',
        status: 'ready',
        email_status: 'pending',
        email_attempt_count: 3,
        expires_at: '2026-02-01T00:00:00Z',
        email_lease_expires_at: null,
        completed_at: '2026-01-01T00:00:01Z',
      },
      {
        id: 'sending-stale',
        status: 'ready',
        email_status: 'sending',
        email_attempt_count: 2,
        expires_at: '2026-02-01T00:00:00Z',
        email_lease_expires_at: '2025-12-31T00:00:00Z',
        completed_at: '2026-01-01T00:00:02Z',
      },
      {
        id: 'sending-live',
        status: 'ready',
        email_status: 'sending',
        email_attempt_count: 2,
        expires_at: '2026-02-01T00:00:00Z',
        email_lease_expires_at: '2026-01-02T00:00:00Z',
        completed_at: '2026-01-01T00:00:00Z',
      },
      {
        id: 'attempts-exhausted',
        status: 'ready',
        email_status: 'pending',
        email_attempt_count: 4,
        expires_at: '2026-02-01T00:00:00Z',
        email_lease_expires_at: null,
        completed_at: '2026-01-01T00:00:00Z',
      },
      {
        id: 'expired',
        status: 'ready',
        email_status: 'pending',
        email_attempt_count: 0,
        expires_at: '2025-12-31T00:00:00Z',
        email_lease_expires_at: null,
        completed_at: '2026-01-01T00:00:00Z',
      },
      {
        id: 'queued',
        status: 'queued',
        email_status: 'pending',
        email_attempt_count: 0,
        expires_at: null,
        email_lease_expires_at: null,
        completed_at: '2026-01-01T00:00:00Z',
      }
    );

    const now = '2026-01-01T00:00:00Z';
    const indexed = pendingNotificationSweep(hasPendingNotificationIndex(), rows, now);
    const unindexed = pendingNotificationSweep(false, rows, now);

    expect(indexed.ids).toEqual(['pending-earlier', 'sending-stale', 'pending-later']);
    expect(indexed.ids).toEqual(unindexed.ids);
    expect(indexed.work).toBeLessThan(unindexed.work / 100);
  });
});
