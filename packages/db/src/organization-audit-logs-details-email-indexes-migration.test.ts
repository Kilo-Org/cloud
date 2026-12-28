/**
 * Guards the partial JSONB indexes that back the organization audit log PII
 * scrub in `softDeleteUser`. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0529_organization_audit_logs_details_email_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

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
          opclasses: index.config.columns.map(column => {
            const opclass = (column as { opclass?: unknown }).opclass;
            return typeof opclass === 'string' ? opclass : null;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          method: (index.config as { method?: string }).method ?? null,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

describe('organization audit log detail email indexes', () => {
  it('declares both partial indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.organization_audit_logs);

    const email = indexes.get('IDX_organization_audit_logs_details_email');
    expect(email?.columns).toEqual([`("details"->>'email')`]);
    expect(email?.opclasses).toEqual([null]);
    expect(email?.unique).toBe(false);
    expect(email?.concurrently).toBe(true);
    expect(email?.method).toBe('btree');
    expect(email?.where).toEqual({
      sql: `"organization_audit_logs"."details"->>'email' IS NOT NULL`,
      params: [],
    });

    const emails = indexes.get('IDX_organization_audit_logs_details_emails');
    expect(emails?.columns).toEqual([`("details"->'emails')`]);
    expect(emails?.opclasses).toEqual([null]);
    expect(emails?.unique).toBe(false);
    expect(emails?.concurrently).toBe(true);
    expect(emails?.method).toBe('gin');
    expect(emails?.where).toEqual({
      sql: `jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array'`,
      params: [],
    });
  });

  it('keeps the existing organization_audit_logs indexes and constraints unchanged', () => {
    const indexes = indexDefinitions(schema.organization_audit_logs);
    expect([...indexes.keys()]).toEqual([
      'IDX_organization_audit_logs_organization_id',
      'IDX_organization_audit_logs_action',
      'IDX_organization_audit_logs_actor_id',
      'IDX_organization_audit_logs_created_at',
      'IDX_organization_audit_logs_details_email',
      'IDX_organization_audit_logs_details_emails',
      'IDX_organization_audit_logs_organization_id_created_at',
    ]);
    for (const name of [
      'IDX_organization_audit_logs_organization_id',
      'IDX_organization_audit_logs_action',
      'IDX_organization_audit_logs_actor_id',
      'IDX_organization_audit_logs_created_at',
    ]) {
      expect(indexes.get(name)?.concurrently).toBeUndefined();
      expect(indexes.get(name)?.where).toBeNull();
    }
  });

  it('covers both anonymization predicates with exactly two matching indexes', () => {
    const indexes = indexDefinitions(schema.organization_audit_logs);
    const emailPredicates = [...indexes.values()].filter(
      index =>
        index.columns.length === 1 &&
        index.columns[0] === `("details"->>'email')` &&
        index.where?.sql === `"organization_audit_logs"."details"->>'email' IS NOT NULL`
    );
    const emailsPredicates = [...indexes.values()].filter(
      index =>
        index.columns.length === 1 &&
        index.columns[0] === `("details"->'emails')` &&
        index.method === 'gin' &&
        index.opclasses[0] === null &&
        index.where?.sql === `jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array'`
    );
    expect(emailPredicates).toHaveLength(1);
    expect(emailsPredicates).toHaveLength(1);
  });

  it('links the generated snapshot to the previous migration and preserves table shape', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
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
      tables: Record<
        string,
        { indexes: Record<string, { method: string; where?: string; columns: unknown[] }> }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const indexes = currentSnapshot.tables['public.organization_audit_logs']?.indexes ?? {};
    expect(indexes['IDX_organization_audit_logs_details_email']).toEqual({
      name: 'IDX_organization_audit_logs_details_email',
      columns: [
        { expression: `("details"->>'email')`, asc: true, isExpression: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"organization_audit_logs"."details"->>'email' IS NOT NULL`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes['IDX_organization_audit_logs_details_emails']).toEqual({
      name: 'IDX_organization_audit_logs_details_emails',
      columns: [
        { expression: `("details"->'emails')`, asc: true, isExpression: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array'`,
      concurrently: true,
      method: 'gin',
      with: {},
    });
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_audit_logs_details_email";',
      `CREATE INDEX CONCURRENTLY "IDX_organization_audit_logs_details_email" ON "organization_audit_logs" USING btree (("details"->>'email')) WHERE "organization_audit_logs"."details"->>'email' IS NOT NULL;`,
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_audit_logs_details_emails";',
      `CREATE INDEX CONCURRENTLY "IDX_organization_audit_logs_details_emails" ON "organization_audit_logs" USING gin (("details"->'emails')) WHERE jsonb_typeof("organization_audit_logs"."details"->'emails') = 'array';`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });
});
