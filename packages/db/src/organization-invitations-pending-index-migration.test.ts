/**
 * Guards the concurrent partial composite index for pending organization
 * invitations: `IDX_organization_invitations_pending_org_expires_role` on
 * `organization_invitations (organization_id, expires_at, role) WHERE
 * "organization_invitations"."accepted_at" IS NULL`.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
  type WhereQuery,
} from './__tests__/migration-test-helpers';
import * as schema from './schema';

const MIGRATION_TAG = '0530_organization_invitations_pending_org_expires_role_index';
const INDEX_NAME = 'IDX_organization_invitations_pending_org_expires_role';

type SyntheticInvitation = {
  organization_id: string;
  expires_at: string;
  role: string;
  accepted_at: string | null;
};

function planPendingWork(
  index: {
    columns: (string | SQL)[];
    where: WhereQuery | null;
  },
  rows: SyntheticInvitation[],
  organizationId: string,
  now: string
) {
  const pending = rows.filter(
    row =>
      row.organization_id === organizationId && row.accepted_at === null && row.expires_at > now
  );
  const partialPending = index.where?.sql === `"organization_invitations"."accepted_at" IS NULL`;
  const first = index.columns[0];
  const leadingOrg = first === 'organization_id';

  if (leadingOrg && partialPending) {
    return {
      indexEntries: pending.length,
      heapFetches: 0,
      total: pending.length,
    };
  }
  if (leadingOrg) {
    const matching = rows.filter(row => row.organization_id === organizationId);
    return {
      indexEntries: matching.length,
      heapFetches: matching.length,
      total: matching.length * 2,
    };
  }
  return {
    indexEntries: rows.length,
    heapFetches: rows.length,
    total: rows.length * 2,
  };
}

describe('organization invitations pending index', () => {
  it('declares the concurrent partial composite index', () => {
    const indexes = declaredIndexDefinitions(schema.organization_invitations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['organization_id', 'expires_at', 'role'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"organization_invitations"."accepted_at" IS NULL`,
        params: [],
      },
    });
  });

  it('keeps every existing index and unique constraint unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.organization_invitations);
    expect([...indexes.keys()]).toEqual([
      'UQ_organization_invitations_token',
      'UQ_organization_invitations_token_hash',
      'IDX_organization_invitations_org_id',
      'IDX_organization_invitations_email',
      'IDX_organization_invitations_expires_at',
      INDEX_NAME,
    ]);
    expect(indexes.get('IDX_organization_invitations_org_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('UQ_organization_invitations_token_hash')).toEqual({
      columns: ['token_hash'],
      unique: true,
      concurrently: true,
      method: 'btree',
      where: {
        sql: `"organization_invitations"."token_hash" IS NOT NULL`,
        params: [],
      },
    });

    const tableConfig = getTableConfig(schema.organization_invitations);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'id',
      'organization_id',
      'email',
      'role',
      'invited_by',
      'token',
      'token_hash',
      'expires_at',
      'accepted_at',
      'authentication_requirement',
      'sso_source_organization_id',
      'updated_at',
      'created_at',
    ]);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(530);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0529_organization_audit_logs_details_email_indexes');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.organization_invitations']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'expires_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'role', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"organization_invitations"."accepted_at" IS NULL`,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "organization_invitations" USING btree ("organization_id","expires_at","role") WHERE "organization_invitations"."accepted_at" IS NULL;`,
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

  it('reduces pending invitation probes to unaccepted unexpired index entries', () => {
    const rows: SyntheticInvitation[] = [];
    for (let organization = 0; organization < 8; organization++) {
      for (let invitation = 0; invitation < 100; invitation++) {
        rows.push({
          organization_id: `org-${organization}`,
          expires_at: invitation === 0 ? '2027-01-01T00:00:00Z' : '2025-01-01T00:00:00Z',
          role: invitation % 2 === 0 ? 'owner' : 'member',
          accepted_at: invitation === 0 ? null : '2025-02-01T00:00:00Z',
        });
      }
    }

    const indexes = declaredIndexDefinitions(schema.organization_invitations);
    const covering = indexes.get(INDEX_NAME);
    const legacyOrg = indexes.get('IDX_organization_invitations_org_id');
    if (!covering || !legacyOrg) throw new Error('missing organization invitations index');

    expect(rows).toHaveLength(800);
    // org-3 has 100 historical rows but only 1 pending unexpired invitation.
    expect(planPendingWork(covering, rows, 'org-3', '2026-12-19T00:00:00Z')).toEqual({
      indexEntries: 1,
      heapFetches: 0,
      total: 1,
    });
    expect(planPendingWork(legacyOrg, rows, 'org-3', '2026-12-19T00:00:00Z')).toEqual({
      indexEntries: 100,
      heapFetches: 100,
      total: 200,
    });
  });
});
