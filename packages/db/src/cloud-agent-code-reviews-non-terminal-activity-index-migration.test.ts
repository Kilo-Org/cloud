/**
 * Guards the concurrent partial expression index on
 * `cloud_agent_code_reviews (COALESCE(started_at, updated_at, created_at))`
 * filtered to non-terminal statuses for the stale-review reaper. Like
 * `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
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

const MIGRATION_TAG = '0627_cloud_agent_code_reviews_non_terminal_activity_index';
const TABLE_NAME = 'cloud_agent_code_reviews';
const PREVIOUS_TAG = '0626_credit_transactions_user_category_index';
const PREVIOUS_WHEN = 1798479464954;
const ACTIVITY_INDEX = 'idx_cloud_agent_code_reviews_non_terminal_activity_at';

describe('cloud_agent_code_reviews non-terminal activity index migration', () => {
  it('declares a concurrent partial expression index matching the reaper predicate', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_code_reviews);
    expect(indexes.get(ACTIVITY_INDEX)).toEqual({
      columns: [
        'COALESCE("cloud_agent_code_reviews"."started_at", "cloud_agent_code_reviews"."updated_at", "cloud_agent_code_reviews"."created_at")',
      ],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`,
        params: [],
      },
    });
  });

  it('keeps existing cloud_agent_code_reviews indexes unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_code_reviews);
    const effective = indexes.get('idx_cloud_agent_code_reviews_started_at_effective');
    expect(effective?.columns).toEqual([
      'COALESCE("cloud_agent_code_reviews"."started_at", "cloud_agent_code_reviews"."updated_at", "cloud_agent_code_reviews"."created_at")',
    ]);
    expect(effective?.concurrently).toBe(true);
    expect(effective?.where?.sql).toBe(
      `"cloud_agent_code_reviews"."status" NOT IN ('pending', 'queued') AND COALESCE("cloud_agent_code_reviews"."terminal_reason", '') <> 'abandoned'`
    );
    expect(indexes.get('idx_cloud_agent_code_reviews_org_in_flight')?.concurrently).toBe(true);
    expect(indexes.get('idx_cloud_agent_code_reviews_user_in_flight')?.concurrently).toBe(true);
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(627);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[ACTIVITY_INDEX]
    ).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      where: string;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[ACTIVITY_INDEX]).toEqual({
      name: ACTIVITY_INDEX,
      columns: [
        {
          expression: 'COALESCE("started_at", "updated_at", "created_at")',
          isExpression: true,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: `"cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ACTIVITY_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ACTIVITY_INDEX}" ON "${TABLE_NAME}" USING btree (COALESCE("started_at", "updated_at", "created_at")) WHERE "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running');`,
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

  it('covers all non-terminal statuses and the shared activity timestamp columns', () => {
    const columnNames = getTableConfig(schema.cloud_agent_code_reviews).columns.map(
      column => column.name
    );
    expect(columnNames).toEqual(
      expect.arrayContaining(['status', 'started_at', 'updated_at', 'created_at'])
    );
    const index = declaredIndexDefinitions(schema.cloud_agent_code_reviews).get(ACTIVITY_INDEX);
    expect(index?.where?.sql).toContain("'pending'");
    expect(index?.where?.sql).toContain("'queued'");
    expect(index?.where?.sql).toContain("'running'");
    expect(index?.columns).toEqual([
      'COALESCE("cloud_agent_code_reviews"."started_at", "cloud_agent_code_reviews"."updated_at", "cloud_agent_code_reviews"."created_at")',
    ]);
  });
});
