/**
 * Guards the concurrent partial composite indexes for the pending export
 * notification sweep: `IDX_user_data_exports_ready_pending_email` and
 * `IDX_user_data_exports_ready_sending_email` on
 * `user_data_exports ("completed_at", "id")` with single-status ready
 * predicates matching `pendingNotifications()`'s literal branches. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0604_user_data_exports_ready_pending_email_index';
const TABLE_NAME = 'user_data_exports';
const PENDING_INDEX_NAME = 'IDX_user_data_exports_ready_pending_email';
const SENDING_INDEX_NAME = 'IDX_user_data_exports_ready_sending_email';
const PENDING_INDEX_WHERE = `"user_data_exports"."status" = 'ready' AND "user_data_exports"."email_status" = 'pending'`;
const SENDING_INDEX_WHERE = `"user_data_exports"."status" = 'ready' AND "user_data_exports"."email_status" = 'sending'`;
const PREVIOUS_TAG = '0603_subscriptions_credit_renewal_due_index';
const PREVIOUS_WHEN = 1798440629000;

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) throw new Error('index is missing a name');
    const where = index.config.where;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
            .indexConfig;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

type ExportNotificationRow = {
  id: string;
  status: 'queued' | 'processing' | 'finalizing' | 'ready' | 'failed' | 'expired';
  completed_at: string | null;
  expires_at: string | null;
  email_status: 'pending' | 'sending' | 'sent' | 'failed';
  email_attempt_count: number;
  email_lease_expires_at: string | null;
};

type PendingNotificationWork = {
  usesIndex: boolean;
  scannedRows: number;
  sortedRows: number;
  page: ExportNotificationRow[];
};

function matchesIndexPredicate(whereSql: string | null, row: ExportNotificationRow): boolean {
  if (!whereSql) return true;
  if (whereSql === PENDING_INDEX_WHERE) {
    return row.status === 'ready' && row.email_status === 'pending';
  }
  if (whereSql === SENDING_INDEX_WHERE) {
    return row.status === 'ready' && row.email_status === 'sending';
  }
  throw new Error(`Unsupported index predicate: ${whereSql}`);
}

type NotificationBranch = {
  indexName: string;
  indexWhere: string;
  matches(row: ExportNotificationRow, nowIso: string, maxEmailAttempts: number): boolean;
};

function matchesReadyBranch(
  row: ExportNotificationRow,
  emailStatus: 'pending' | 'sending',
  nowIso: string,
  maxEmailAttempts: number
): boolean {
  return (
    row.status === 'ready' &&
    row.email_status === emailStatus &&
    row.expires_at !== null &&
    row.expires_at > nowIso &&
    row.email_attempt_count < maxEmailAttempts &&
    (emailStatus === 'pending' ||
      (row.email_lease_expires_at !== null && row.email_lease_expires_at < nowIso))
  );
}

const NOTIFICATION_BRANCHES: NotificationBranch[] = [
  {
    indexName: PENDING_INDEX_NAME,
    indexWhere: PENDING_INDEX_WHERE,
    matches: (row, nowIso, maxEmailAttempts) =>
      matchesReadyBranch(row, 'pending', nowIso, maxEmailAttempts),
  },
  {
    indexName: SENDING_INDEX_NAME,
    indexWhere: SENDING_INDEX_WHERE,
    matches: (row, nowIso, maxEmailAttempts) =>
      matchesReadyBranch(row, 'sending', nowIso, maxEmailAttempts),
  },
];

/**
 * The sweep's two literal branches are `email_status = 'pending'` and
 * `email_status = 'sending' AND email_lease_expires_at < now()`. Every row
 * either branch can return satisfies its single-status partial index predicate.
 */
function matchesQueryPredicate(
  row: ExportNotificationRow,
  nowIso: string,
  maxEmailAttempts: number
): boolean {
  return (
    row.status === 'ready' &&
    row.expires_at !== null &&
    row.expires_at > nowIso &&
    row.email_attempt_count < maxEmailAttempts &&
    (row.email_status === 'pending' ||
      (row.email_status === 'sending' &&
        row.email_lease_expires_at !== null &&
        row.email_lease_expires_at < nowIso))
  );
}

function compareRows(left: ExportNotificationRow, right: ExportNotificationRow): number {
  const boundary = (left.completed_at ?? '').localeCompare(right.completed_at ?? '');
  if (boundary !== 0) return boundary;
  return left.id.localeCompare(right.id);
}

function servesBranch(index: DeclaredIndex | undefined, whereSql: string): boolean {
  return (
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === whereSql &&
    index.columns.length === 2 &&
    index.columns[0]?.name === 'completed_at' &&
    index.columns[0]?.order === 'asc' &&
    index.columns[0]?.nulls === 'last' &&
    index.columns[1]?.name === 'id' &&
    index.columns[1]?.order === 'asc' &&
    index.columns[1]?.nulls === 'last'
  );
}

/**
 * Deterministic structural work model for `pendingNotifications()`: each
 * literal single-status branch walks its matching partial composite index in
 * `(completed_at, id)` order and stops at the limit, then the two ordered
 * branches merge and take the first page. The scan count includes index entries
 * rejected by residual filters (expired, exhausted, or still leased), while
 * sent rows never enter either partial index. Without the indexes the sweep
 * scans the ready window and sorts before limiting.
 */
function pendingNotificationWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ExportNotificationRow[],
  nowIso: string,
  maxEmailAttempts: number,
  limit: number
): PendingNotificationWork {
  const usesIndex = NOTIFICATION_BRANCHES.every(branch =>
    servesBranch(indexes.get(branch.indexName), branch.indexWhere)
  );

  if (usesIndex) {
    let scannedRows = 0;
    const branchPages: ExportNotificationRow[] = [];
    for (const branch of NOTIFICATION_BRANCHES) {
      const branchMatches = rows.filter(row => branch.matches(row, nowIso, maxEmailAttempts));
      const implied = branchMatches.every(row => matchesIndexPredicate(branch.indexWhere, row));
      if (!implied) throw new Error('branch predicate is not implied by its partial index');

      const indexRows = rows
        .filter(row => matchesIndexPredicate(branch.indexWhere, row))
        .sort(compareRows);
      const branchPage: ExportNotificationRow[] = [];
      for (const row of indexRows) {
        scannedRows += 1;
        if (!branch.matches(row, nowIso, maxEmailAttempts)) continue;
        branchPage.push(row);
        if (branchPage.length === limit) break;
      }
      branchPages.push(...branchPage);
    }
    const page = branchPages.sort(compareRows).slice(0, limit);
    return { usesIndex: true, scannedRows, sortedRows: 0, page };
  }

  const eligibleRows = rows
    .filter(row => matchesQueryPredicate(row, nowIso, maxEmailAttempts))
    .sort(compareRows);
  const readyRows = rows.filter(row => row.status === 'ready');
  return {
    usesIndex: false,
    scannedRows: readyRows.length,
    sortedRows: eligibleRows.length,
    page: eligibleRows.slice(0, limit),
  };
}

function buildExportRows(): ExportNotificationRow[] {
  const rows: ExportNotificationRow[] = [];
  for (let index = 0; index < 120; index++) {
    const sending = index % 4 === 0;
    rows.push({
      id: `pending-${String(index).padStart(4, '0')}`,
      status: 'ready',
      completed_at: `2026-01-${String((index % 28) + 1).padStart(2, '0')}T${String(index % 24).padStart(2, '0')}:00:00.000Z`,
      expires_at: '2026-03-01T00:00:00.000Z',
      email_status: sending ? 'sending' : 'pending',
      email_attempt_count: index % 5,
      email_lease_expires_at: sending ? '2025-12-31T23:00:00.000Z' : null,
    });
  }
  for (let index = 0; index < 500; index++) {
    rows.push({
      id: `sent-${String(index).padStart(4, '0')}`,
      status: 'ready',
      completed_at: `2025-12-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
      expires_at: '2026-03-01T00:00:00.000Z',
      email_status: 'sent',
      email_attempt_count: 1,
      email_lease_expires_at: null,
    });
  }
  for (let index = 0; index < 200; index++) {
    rows.push({
      id: `in-flight-lease-${String(index).padStart(4, '0')}`,
      status: 'ready',
      completed_at: `2026-01-10T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      expires_at: '2026-03-01T00:00:00.000Z',
      email_status: 'sending',
      email_attempt_count: 0,
      email_lease_expires_at: '2026-02-01T00:00:00.000Z',
    });
  }
  for (let index = 0; index < 200; index++) {
    rows.push({
      id: `expired-${String(index).padStart(4, '0')}`,
      status: 'ready',
      completed_at: `2025-11-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      expires_at: '2025-12-01T00:00:00.000Z',
      email_status: 'pending',
      email_attempt_count: 0,
      email_lease_expires_at: null,
    });
  }
  for (let index = 0; index < 200; index++) {
    rows.push({
      id: `exhausted-${String(index).padStart(4, '0')}`,
      status: 'ready',
      completed_at: `2026-01-11T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      expires_at: '2026-03-01T00:00:00.000Z',
      email_status: 'pending',
      email_attempt_count: 5,
      email_lease_expires_at: null,
    });
  }
  for (let index = 0; index < 200; index++) {
    rows.push({
      id: `not-ready-${String(index).padStart(4, '0')}`,
      status: index % 2 === 0 ? 'processing' : 'failed',
      completed_at: null,
      expires_at: '2026-03-01T00:00:00.000Z',
      email_status: 'pending',
      email_attempt_count: 0,
      email_lease_expires_at: null,
    });
  }
  return rows;
}

describe('user_data_exports ready pending email partial index', () => {
  it('declares the concurrent partial composite indexes in the schema', () => {
    const indexes = indexDefinitions(schema.user_data_exports);
    const expectedColumns = [
      { name: 'completed_at', order: 'asc', nulls: 'last' },
      { name: 'id', order: 'asc', nulls: 'last' },
    ];
    expect(indexes.get(PENDING_INDEX_NAME)).toEqual({
      columns: expectedColumns,
      unique: false,
      concurrently: true,
      where: { sql: PENDING_INDEX_WHERE, params: [] },
    });
    expect(indexes.get(SENDING_INDEX_NAME)).toEqual({
      columns: expectedColumns,
      unique: false,
      concurrently: true,
      where: { sql: SENDING_INDEX_WHERE, params: [] },
    });
  });

  it('keeps every existing user_data_exports index intact', () => {
    const indexes = indexDefinitions(schema.user_data_exports);
    expect([...indexes.keys()]).toEqual([
      'UQ_user_data_exports_single_active',
      'UQ_user_data_exports_single_active_org',
      'IDX_user_data_exports_user_created',
      'IDX_user_data_exports_org_created',
      'IDX_user_data_exports_lease_expiry',
      'IDX_user_data_exports_ready_expiry',
      'IDX_user_data_exports_failed_multipart',
      'IDX_user_data_exports_email_lease_expiry',
      'IDX_user_data_exports_created_desc_id_desc',
      PENDING_INDEX_NAME,
      SENDING_INDEX_NAME,
    ]);
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(604);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<{
      id: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    }>(previous.idx);
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[PENDING_INDEX_NAME]
    ).toBeUndefined();
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[SENDING_INDEX_NAME]
    ).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      prevId: string;
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            {
              name: string;
              columns: {
                expression: string;
                isExpression: boolean;
                asc: boolean;
                nulls: string;
              }[];
              isUnique: boolean;
              where: string;
              concurrently: boolean;
              method: string;
              with: Record<string, unknown>;
            }
          >;
        }
      >;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const expectedColumns = [
      { expression: 'completed_at', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
    ];
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[PENDING_INDEX_NAME]).toEqual({
      name: PENDING_INDEX_NAME,
      columns: expectedColumns,
      isUnique: false,
      where: PENDING_INDEX_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[SENDING_INDEX_NAME]).toEqual({
      name: SENDING_INDEX_NAME,
      columns: expectedColumns,
      isUnique: false,
      where: SENDING_INDEX_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    expect(sql.endsWith('\n')).toBe(true);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${PENDING_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${PENDING_INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("completed_at","id") WHERE ${PENDING_INDEX_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${SENDING_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${SENDING_INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("completed_at","id") WHERE ${SENDING_INDEX_WHERE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('sweeps pending notifications with ordered index scans and no sorts', () => {
    const indexes = indexDefinitions(schema.user_data_exports);
    const rows = buildExportRows();
    const nowIso = '2026-02-01T00:00:00.000Z';
    const maxEmailAttempts = 5;
    const limit = 100;

    const indexed = pendingNotificationWork(indexes, rows, nowIso, maxEmailAttempts, limit);
    const unindexed = pendingNotificationWork(new Map(), rows, nowIso, maxEmailAttempts, limit);

    expect(indexed.usesIndex).toBe(true);
    expect(unindexed.usesIndex).toBe(false);
    expect(indexed.page.map(row => row.id)).toEqual(unindexed.page.map(row => row.id));
    expect(indexed.page.length).toBe(limit);
    expect(indexed.sortedRows).toBe(0);
    expect(unindexed.sortedRows).toBeGreaterThan(limit);
    // Each branch index also contains rows rejected by residual filters
    // (expired, exhausted, or still leased), so scan work exceeds the page size.
    expect(indexed.scannedRows).toBe(720);
    expect(indexed.scannedRows).toBeGreaterThan(limit);
    expect(unindexed.scannedRows).toBe(rows.filter(row => row.status === 'ready').length);
    expect(indexed.scannedRows).toBeLessThan(unindexed.scannedRows);
  });
});
