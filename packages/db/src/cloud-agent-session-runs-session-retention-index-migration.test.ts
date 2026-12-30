/**
 * Guards the concurrent B-tree expression index on
 * `cloud_agent_session_runs ("cloud_agent_session_id",
 * coalesce("queued_at", "terminal_at"))`. Failure-history queries filter by
 * session and the coalesced retention window, so the expression index lets
 * PostgreSQL range-prune runs outside the window. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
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

const MIGRATION_TAG = '0642_cloud_agent_session_runs_session_retention_index';
const TABLE_NAME = 'cloud_agent_session_runs';
const PREVIOUS_TAG = '0641_cloud_agent_code_review_attempts_analytics_completed_index';
const PREVIOUS_WHEN = 1798575467266;
const RETENTION_INDEX = 'IDX_cloud_agent_session_runs_session_retention';

describe('cloud_agent_session_runs session retention index migration', () => {
  it('declares a concurrent btree expression index on the retention timestamp', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_session_runs);
    expect(indexes.get(RETENTION_INDEX)).toEqual({
      columns: [
        'cloud_agent_session_id',
        'coalesce("cloud_agent_session_runs"."queued_at", "cloud_agent_session_runs"."terminal_at")',
      ],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps existing indexes unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_session_runs);
    expect(indexes.get('IDX_cloud_agent_session_runs_session_queued')).toEqual({
      columns: ['cloud_agent_session_id', 'queued_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_cloud_agent_session_runs_latest')).toEqual({
      columns: [
        'cloud_agent_session_id',
        '"cloud_agent_session_runs"."queued_at" DESC NULLS LAST',
        'message_id',
      ],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
    const sessionActive = indexes.get('IDX_cloud_agent_session_runs_session_active');
    expect(sessionActive).toBeDefined();
    expect(sessionActive?.columns).toEqual(['cloud_agent_session_id']);
    expect(sessionActive?.concurrently).toBe(true);
    expect(sessionActive?.where).not.toBeNull();
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(642);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    type SnapshotIndex = {
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      where?: string;
      concurrently?: boolean;
      method?: string;
      with?: Record<string, unknown>;
    };
    const previousSnapshot = readSnapshot<SnapshotIndex>(previous.idx);
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[RETENTION_INDEX]
    ).toBeUndefined();
    const currentSnapshot = readSnapshot<SnapshotIndex>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[RETENTION_INDEX]).toEqual({
      name: RETENTION_INDEX,
      columns: [
        { expression: 'cloud_agent_session_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'coalesce("queued_at", "terminal_at")',
          isExpression: true,
          asc: true,
          nulls: 'last',
        },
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${RETENTION_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${RETENTION_INDEX}" ON "${TABLE_NAME}" USING btree ("cloud_agent_session_id",coalesce("queued_at", "terminal_at"));`,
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

  it('matches the failure-history retention expression without a partial predicate', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_session_runs);
    const tableConfig = getTableConfig(schema.cloud_agent_session_runs);
    const columns = tableConfig.columns.map(column => column.name);
    expect(columns).toContain('cloud_agent_session_id');
    expect(columns).toContain('queued_at');
    expect(columns).toContain('terminal_at');

    const index = indexes.get(RETENTION_INDEX);
    expect(index?.where).toBeNull();
    expect(index?.unique).toBe(false);
    expect(index?.concurrently).toBe(true);
    expect(index?.method).toBe('btree');
    expect(index?.columns).toEqual([
      'cloud_agent_session_id',
      'coalesce("cloud_agent_session_runs"."queued_at", "cloud_agent_session_runs"."terminal_at")',
    ]);
  });
});
