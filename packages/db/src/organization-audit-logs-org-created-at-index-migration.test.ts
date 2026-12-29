/**
 * Guards the concurrent composite B-tree index on
 * `organization_audit_logs ("organization_id", "created_at")`.
 * Organization audit-log pagination filters by `organization_id` and optional
 * `created_at` bounds, then orders by `created_at` in either direction with a
 * bounded `LIMIT`. Like `migration-journal.test.ts` this reads generated files
 * and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0615_organization_audit_logs_org_created_at_index';
const TABLE_NAME = 'organization_audit_logs';
const PREVIOUS_TAG = '0614_byok_api_keys_user_provider_created_at_index';
const PREVIOUS_WHEN = 1798467464954;
const COMPOSITE_INDEX = 'IDX_organization_audit_logs_organization_id_created_at';

type AuditRow = {
  id: string;
  organization_id: string;
  created_at: string;
};

type PageOptions = {
  before?: string;
  after?: string;
  startTime?: string;
  endTime?: string;
  limit: number;
};

/**
 * Deterministic structural work model for organization audit-log pagination.
 * With the composite `(organization_id, created_at)` index PostgreSQL can scan
 * only the organization's rows in the requested timestamp order and stop after
 * `limit` rows. Without it, the organization lookup reads every row owned by
 * the organization and sorts them per page.
 */
function auditLogPageWork(
  hasIndex: boolean,
  rows: AuditRow[],
  organizationId: string,
  options: PageOptions
): { workCount: number; page: AuditRow[] } {
  const matches = rows.filter(row => {
    if (row.organization_id !== organizationId) return false;
    if (options.startTime !== undefined && row.created_at < options.startTime) return false;
    if (options.endTime !== undefined && row.created_at > options.endTime) return false;
    if (options.before !== undefined && row.created_at >= options.before) return false;
    if (options.after !== undefined && row.created_at <= options.after) return false;
    return true;
  });
  matches.sort((a, b) => {
    const byTime = a.created_at.localeCompare(b.created_at);
    if (byTime !== 0) return byTime;
    return a.id.localeCompare(b.id);
  });
  if (options.after === undefined) matches.reverse();
  const page = matches.slice(0, options.limit);
  return { workCount: hasIndex ? page.length : rows.length, page };
}

function hasCompositeOrgTimestampIndex(
  index:
    | {
        columns: string[];
        unique: boolean;
        concurrently: boolean;
        method: string | undefined;
        where: unknown;
      }
    | undefined
): boolean {
  return (
    index?.concurrently === true &&
    index.unique === false &&
    index.method === 'btree' &&
    index.where === null &&
    index.columns.length === 2 &&
    index.columns[0] === 'organization_id' &&
    index.columns[1] === 'created_at'
  );
}

describe('organization_audit_logs organization_id created_at index migration', () => {
  it('declares a concurrent non-unique btree index on (organization_id, created_at)', () => {
    const indexes = declaredIndexDefinitions(schema.organization_audit_logs);
    expect(indexes.get(COMPOSITE_INDEX)).toEqual({
      columns: ['organization_id', 'created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps all six existing indexes unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.organization_audit_logs);
    for (const [name, columns] of [
      ['IDX_organization_audit_logs_organization_id', ['organization_id']],
      ['IDX_organization_audit_logs_action', ['action']],
      ['IDX_organization_audit_logs_actor_id', ['actor_id']],
      ['IDX_organization_audit_logs_created_at', ['created_at']],
    ] as const) {
      expect(indexes.get(name)).toEqual({
        columns: [...columns],
        unique: false,
        concurrently: false,
        method: 'btree',
        where: null,
      });
    }
    expect(indexes.get('IDX_organization_audit_logs_details_email')).toEqual({
      columns: ['("details"->>\'email\')'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: '"organization_audit_logs"."details"->>\'email\' IS NOT NULL', params: [] },
    });
    expect(indexes.get('IDX_organization_audit_logs_details_emails')).toEqual({
      columns: ['("details"->\'emails\')'],
      unique: false,
      concurrently: true,
      method: 'gin',
      where: {
        sql: 'jsonb_typeof("organization_audit_logs"."details"->\'emails\') = \'array\'',
        params: [],
      },
    });
    expect(indexes.size).toBe(7);
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(615);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[COMPOSITE_INDEX]
    ).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[COMPOSITE_INDEX]).toEqual({
      name: COMPOSITE_INDEX,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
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
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${COMPOSITE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${COMPOSITE_INDEX}" ON "${TABLE_NAME}" USING btree ("organization_id","created_at");`,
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

  it('serves ascending and descending pagination with bounded serial work', () => {
    const indexes = declaredIndexDefinitions(schema.organization_audit_logs);
    const tableConfig = getTableConfig(schema.organization_audit_logs);
    const createdAtColumn = tableConfig.columns.find(column => column.name === 'created_at');
    expect(createdAtColumn?.notNull).toBe(true);

    const hasIndex = hasCompositeOrgTimestampIndex(indexes.get(COMPOSITE_INDEX));
    expect(hasIndex).toBe(true);

    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const rows: AuditRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
      organization_id: `other-org-${index % 50}`,
      created_at: new Date(base + index * 1000).toISOString(),
    }));
    for (const offset of [1_000, 20_000, 40_000]) {
      rows[offset] = {
        id: `00000000-0000-4000-8000-${offset.toString().padStart(12, '0')}`,
        organization_id: 'org-1',
        created_at: new Date(base + offset * 1000).toISOString(),
      };
    }

    const descending: PageOptions = {
      before: new Date(base + 40_000 * 1000).toISOString(),
      limit: 2,
    };
    const ascending: PageOptions = {
      after: new Date(base + 1_000 * 1000).toISOString(),
      limit: 2,
    };
    const windowed: PageOptions = {
      startTime: new Date(base + 1_500 * 1000).toISOString(),
      endTime: new Date(base + 40_000 * 1000).toISOString(),
      limit: 2,
    };

    for (const options of [descending, ascending, windowed]) {
      const indexed = auditLogPageWork(hasIndex, rows, 'org-1', options);
      const unindexed = auditLogPageWork(false, rows, 'org-1', options);
      expect(indexed.page).toEqual(unindexed.page);
      expect(indexed.workCount).toBe(indexed.page.length);
      expect(unindexed.workCount).toBe(rows.length);
      expect(indexed.workCount).toBeLessThan(unindexed.workCount / 1000);
      expect(indexed.workCount).toBeGreaterThan(0);
    }
  });
});
