/**
 * Guards the concurrent partial index on
 * `external_side_effect_outbox (operation, created_at, id) WHERE status = 'pending'`
 * that serves oldest-first invite outbox claims. Like
 * `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0621_external_side_effect_outbox_pending_claim_index';
const PENDING_CLAIM_INDEX = 'IDX_external_side_effect_outbox_pending_claim';
const PENDING_PREDICATE = `"external_side_effect_outbox"."status" = 'pending'`;

describe('external_side_effect_outbox pending claim index', () => {
  it('declares the concurrent partial index in drain order', () => {
    const indexes = declaredIndexDefinitions(schema.external_side_effect_outbox);

    expect(indexes.get(PENDING_CLAIM_INDEX)).toEqual({
      columns: ['operation', 'created_at', 'id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: PENDING_PREDICATE, params: [] },
    });
  });

  it('keeps existing indexes unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.external_side_effect_outbox);

    expect(indexes.get('UQ_external_side_effect_outbox_invitation_id')).toMatchObject({
      columns: ['invitation_id'],
      unique: true,
      where: null,
    });
    expect(indexes.get('IDX_external_side_effect_outbox_status_next_attempt_at')).toMatchObject({
      columns: ['status', 'next_attempt_at'],
      unique: false,
      where: null,
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(621);
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot<{
      columns?: { expression?: string }[];
      concurrently?: boolean;
      isUnique?: boolean;
      where?: string;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const index =
      currentSnapshot.tables['public.external_side_effect_outbox']?.indexes[PENDING_CLAIM_INDEX];
    expect(index?.concurrently).toBe(true);
    expect(index?.isUnique).toBe(false);
    expect(index?.where).toBe(PENDING_PREDICATE);
    expect(index?.columns?.map(column => column.expression)).toEqual([
      'operation',
      'created_at',
      'id',
    ]);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out a retry-safe concurrent build with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${PENDING_CLAIM_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${PENDING_CLAIM_INDEX}" ON "external_side_effect_outbox" USING btree ("operation","created_at","id") WHERE ${PENDING_PREDICATE};`,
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
});
