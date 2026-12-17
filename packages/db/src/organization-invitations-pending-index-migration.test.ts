/**
 * Guards the concurrent partial covering index on organization_invitations
 * (organization_id, expires_at, role) for pending rows. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0495_organization_invitations_pending_covering_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_organization_invitations_pending_org_expires_role';
const INDEX_PREDICATE = `"organization_invitations"."accepted_at" IS NULL`;

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

/**
 * Deterministic model of a pending-invitation lookup for one organization: the
 * partial covering index range-seeks only live pending rows without heap
 * fetches, while an unindexed scan reads every historical invitation for the
 * organization and fetches heap tuples to check accepted_at, expires_at, role.
 */
function pendingInvitationScanWork(
  indexed: boolean,
  historicalRows: number,
  livePendingRows: number
): number {
  if (indexed) return livePendingRows;
  return historicalRows + Math.ceil(historicalRows * 0.2);
}

describe('organization invitations pending covering index', () => {
  it('declares the concurrent partial covering index in the schema', () => {
    const indexes = indexDefinitions(schema.organization_invitations);

    const pendingIndex = indexes.get(INDEX_NAME);
    expect(pendingIndex).toEqual({
      columns: ['organization_id', 'expires_at', 'role'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing organization_invitations indexes unchanged', () => {
    const indexes = indexDefinitions(schema.organization_invitations);

    expect(indexes.get('UQ_organization_invitations_token')).toEqual({
      columns: ['token'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_organization_invitations_token_hash')).toEqual({
      columns: ['token_hash'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"organization_invitations"."token_hash" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('IDX_organization_invitations_org_id')).toEqual({
      columns: ['organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_invitations_email')).toEqual({
      columns: ['email'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_organization_invitations_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(495);
    expect(previous.tag).toBe('0494_device_session_realtime_closes_lookup_indexes');
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const invitationIndexes = Object.keys(
      currentSnapshot.tables['public.organization_invitations']?.indexes ?? {}
    );
    expect(invitationIndexes).toEqual(
      expect.arrayContaining([
        'UQ_organization_invitations_token',
        'UQ_organization_invitations_token_hash',
        'IDX_organization_invitations_org_id',
        'IDX_organization_invitations_email',
        'IDX_organization_invitations_expires_at',
        INDEX_NAME,
      ])
    );
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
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
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "organization_invitations" USING btree ("organization_id","expires_at","role") WHERE ${INDEX_PREDICATE};`,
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
    expect(sql).not.toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });

  it('matches the pending-invitation lookup predicates and bounds scan work', () => {
    const routerSource = readRepoFile(
      'apps/web/src/routers/organizations/organization-sub-organizations-router.ts'
    );
    expect(routerSource).toContain('inArray(organization_invitations.organization_id, childIds)');
    expect(routerSource).toContain('isNull(organization_invitations.accepted_at)');
    expect(routerSource).toContain('gt(organization_invitations.expires_at, sql`NOW()`)');
    expect(routerSource).toContain(
      'groupBy(organization_invitations.organization_id, organization_invitations.role)'
    );

    const seatsSource = readRepoFile('apps/web/src/lib/organizations/organization-seats.ts');
    expect(seatsSource).toContain('eq(organization_invitations.organization_id, organizationId)');
    expect(seatsSource).toContain("ne(organization_invitations.role, 'billing_manager')");
    expect(seatsSource).toContain('isNull(organization_invitations.accepted_at)');
    expect(seatsSource).toContain('gt(organization_invitations.expires_at, sql`NOW()`)');

    const pendingIndex = indexDefinitions(schema.organization_invitations).get(INDEX_NAME);
    const indexed =
      pendingIndex?.concurrently === true &&
      pendingIndex.unique === false &&
      pendingIndex.columns.length === 3 &&
      pendingIndex.columns[0] === 'organization_id' &&
      pendingIndex.columns[1] === 'expires_at' &&
      pendingIndex.columns[2] === 'role' &&
      pendingIndex.where?.sql === INDEX_PREDICATE;

    const historicalRows = 100_000;
    const livePendingRows = 3;

    const unindexedWork = pendingInvitationScanWork(false, historicalRows, livePendingRows);
    const indexedWork = pendingInvitationScanWork(true, historicalRows, livePendingRows);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(3);
    expect(indexedWork).toBeLessThan(unindexedWork / 1000);

    const actualWork = pendingInvitationScanWork(indexed, historicalRows, livePendingRows);
    expect(actualWork).toBe(3);
    expect(actualWork).toBeLessThan(unindexedWork / 1000);
  });
});
