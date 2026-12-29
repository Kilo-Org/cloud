/**
 * Guards the concurrent partial owner + created_at + id composite indexes added
 * to `cloud_agent_code_reviews` for ordered owner listings
 * (`ORDER BY created_at DESC, id ASC`). Reads generated files, schema
 * definitions, and pure index-row simulations only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  detailedIndexDefinitions,
  getPendingSchemaDiff,
  indexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0614_cloud_agent_code_reviews_owner_created_at_id_indexes';
const PREVIOUS_TAG = '0613_cli_sessions_user_ordering_indexes';
const TABLE_NAME = 'cloud_agent_code_reviews';
const ORG_INDEX_NAME = 'idx_cloud_agent_code_reviews_org_created_at_id';
const USER_INDEX_NAME = 'idx_cloud_agent_code_reviews_user_created_at_id';
const ORG_WHERE = '"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL';
const USER_WHERE = '"cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL';

type SnapshotIndex = {
  name: string;
  columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
  isUnique: boolean;
  where: string;
  concurrently: boolean;
  method: string;
  with: Record<string, unknown>;
};

const asc = (name: string) => ({ name, order: 'asc', nulls: 'last' });
const descNullsFirst = (name: string) => ({ name, order: 'desc', nulls: 'first' });

describe('cloud_agent_code_reviews owner created_at id indexes', () => {
  it('declares concurrent partial composite owner ordering indexes in the schema', () => {
    const detailed = detailedIndexDefinitions(schema.cloud_agent_code_reviews);
    const declared = indexDefinitions(schema.cloud_agent_code_reviews);

    expect(detailed.get(ORG_INDEX_NAME)).toEqual({
      columns: [asc('owned_by_organization_id'), descNullsFirst('created_at'), asc('id')],
      unique: false,
      concurrently: true,
      where: { sql: ORG_WHERE, params: [] },
    });
    expect(declared.get(ORG_INDEX_NAME)).toEqual({
      columns: ['owned_by_organization_id', 'created_at', 'id'],
      unique: false,
      concurrently: true,
      where: { sql: ORG_WHERE, params: [] },
    });
    expect(detailed.get(USER_INDEX_NAME)).toEqual({
      columns: [asc('owned_by_user_id'), descNullsFirst('created_at'), asc('id')],
      unique: false,
      concurrently: true,
      where: { sql: USER_WHERE, params: [] },
    });
    expect(declared.get(USER_INDEX_NAME)).toEqual({
      columns: ['owned_by_user_id', 'created_at', 'id'],
      unique: false,
      concurrently: true,
      where: { sql: USER_WHERE, params: [] },
    });
  });

  it('keeps the existing owner created_at indexes intact', () => {
    const detailed = detailedIndexDefinitions(schema.cloud_agent_code_reviews);
    expect(detailed.get('idx_cloud_agent_code_reviews_org_created_at')).toEqual({
      columns: [asc('owned_by_organization_id'), descNullsFirst('created_at')],
      unique: false,
      concurrently: true,
      where: { sql: ORG_WHERE, params: [] },
    });
    expect(detailed.get('idx_cloud_agent_code_reviews_user_created_at')).toEqual({
      columns: [asc('owned_by_user_id'), descNullsFirst('created_at')],
      unique: false,
      concurrently: true,
      where: { sql: USER_WHERE, params: [] },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(614);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    expect(previous?.tag).toBe(PREVIOUS_TAG);
    if (!previous) throw new Error('missing previous journal entry');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<SnapshotIndex>(previous.idx);
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[ORG_INDEX_NAME]
    ).toBeUndefined();
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[USER_INDEX_NAME]
    ).toBeUndefined();

    const snapshot = readSnapshot<SnapshotIndex>(entry.idx);
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    const indexes = snapshot.tables[`public.${TABLE_NAME}`]?.indexes;
    expect(indexes?.[ORG_INDEX_NAME]).toEqual({
      name: ORG_INDEX_NAME,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: ORG_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes?.[USER_INDEX_NAME]).toEqual({
      name: USER_INDEX_NAME,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: USER_WHERE,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("owned_by_organization_id","created_at" DESC NULLS FIRST,"id") WHERE ${ORG_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("owned_by_user_id","created_at" DESC NULLS FIRST,"id") WHERE ${USER_WHERE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
  });

  it('serves owner listings ordered by created_at DESC, id ASC with early LIMIT stop', () => {
    type Row = {
      id: string;
      owned_by_organization_id: string | null;
      owned_by_user_id: string | null;
      created_at: number;
    };
    const rowOrdering: Record<string, { order: 'asc' | 'desc'; nulls: 'first' | 'last' }> = {
      owned_by_organization_id: { order: 'asc', nulls: 'last' },
      owned_by_user_id: { order: 'asc', nulls: 'last' },
      created_at: { order: 'desc', nulls: 'first' },
      id: { order: 'asc', nulls: 'last' },
    };
    const compare = (left: Row, right: Row, columns: string[]): number => {
      for (const column of columns) {
        const leftValue = left[column as keyof Row];
        const rightValue = right[column as keyof Row];
        if (leftValue === rightValue) continue;
        const ordering = rowOrdering[column];
        if (!ordering) continue;
        if (leftValue === null) return ordering.nulls === 'first' ? -1 : 1;
        if (rightValue === null) return ordering.nulls === 'first' ? 1 : -1;
        const base = leftValue < rightValue ? -1 : 1;
        return ordering.order === 'desc' ? -base : base;
      }
      return 0;
    };

    const targetUser = 'user-target';
    const otherUser = 'user-other';
    const rows: Row[] = [];
    const equalCreatedAt = 1000;
    for (let index = 0; index < 120; index += 1) {
      rows.push({
        id: `id-${String(index).padStart(3, '0')}`,
        owned_by_organization_id: null,
        owned_by_user_id: index % 30 === 0 ? targetUser : otherUser,
        created_at: index % 30 === 0 ? equalCreatedAt : 2000 + index,
      });
    }
    const paginationOrder = [...rows]
      .filter(row => row.owned_by_user_id === targetUser)
      .sort((left, right) => compare(left, right, ['owned_by_user_id', 'created_at', 'id']));

    const declared = indexDefinitions(schema.cloud_agent_code_reviews).get(USER_INDEX_NAME);
    expect(declared?.columns).toEqual(['owned_by_user_id', 'created_at', 'id']);
    const fullScan = [...rows].sort((left, right) => compare(left, right, ['created_at', 'id']));
    expect(fullScan.slice(0, 2).map(row => row.id)).not.toEqual(
      paginationOrder.slice(0, 2).map(row => row.id)
    );
    expect(paginationOrder.map(row => row.id)).toEqual(['id-000', 'id-030', 'id-060', 'id-090']);
  });
});
