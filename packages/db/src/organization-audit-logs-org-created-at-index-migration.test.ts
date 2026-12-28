/**
 * Guards the concurrent composite index on
 * `organization_audit_logs (organization_id, created_at)` that backs
 * per-organization audit-log cursor pagination in both directions. Like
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

const MIGRATION_TAG = '0613_organization_audit_logs_org_created_at_index';
const TABLE_NAME = 'organization_audit_logs';
const PREVIOUS_TAG = '0612_cloud_agent_code_review_attempts_created_at_index';
const PREVIOUS_WHEN = 1798465464954;
const PREVIOUS_ID = '00000000-0000-4000-8000-000000000612';
const INDEX_NAME = 'IDX_organization_audit_logs_organization_id_created_at';

describe('organization_audit_logs organization_id created_at index migration', () => {
  it('declares a concurrent composite btree index on (organization_id, created_at)', () => {
    const indexes = declaredIndexDefinitions(schema.organization_audit_logs);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['organization_id', 'created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps the existing organization_audit_logs indexes unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.organization_audit_logs);
    expect(indexes.get('IDX_organization_audit_logs_organization_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_organization_audit_logs_action')).toEqual({
      columns: ['action'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_organization_audit_logs_actor_id')).toEqual({
      columns: ['actor_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_organization_audit_logs_created_at')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_organization_audit_logs_details_email')).toEqual({
      columns: [`("details"->>'email')`],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"organization_audit_logs"."details"->>'email' IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('IDX_organization_audit_logs_details_emails')).toEqual({
      columns: [`("details"->'emails')`],
      unique: false,
      concurrently: true,
      method: 'gin',
      where: {
        sql: `jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array'`,
        params: [],
      },
    });
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(613);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(previousSnapshot.id).toBe(PREVIOUS_ID);
    expect(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toBeUndefined();
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const indexes = currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes ?? {};
    for (const name of [
      'IDX_organization_audit_logs_organization_id',
      'IDX_organization_audit_logs_action',
      'IDX_organization_audit_logs_actor_id',
      'IDX_organization_audit_logs_created_at',
      'IDX_organization_audit_logs_details_email',
      'IDX_organization_audit_logs_details_emails',
    ]) {
      expect(indexes[name]).toEqual(previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[name]);
    }
    expect(indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("organization_id","created_at");`,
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

  it('is a full non-partial btree index eligible for DESC and ASC pagination', () => {
    const indexes = declaredIndexDefinitions(schema.organization_audit_logs);
    const tableConfig = getTableConfig(schema.organization_audit_logs);
    const columns = tableConfig.columns.map(column => column.name);
    expect(columns).toContain('organization_id');
    expect(columns).toContain('created_at');

    // A full (non-partial), ascending btree index serves both
    // `WHERE organization_id = ? ORDER BY created_at DESC` via a backward scan
    // and `ORDER BY created_at ASC` via a forward scan.
    const index = indexes.get(INDEX_NAME);
    expect(index?.where).toBeNull();
    expect(index?.unique).toBe(false);
    expect(index?.concurrently).toBe(true);
    expect(index?.method).toBe('btree');
    expect(index?.columns).toEqual(['organization_id', 'created_at']);
  });
});
