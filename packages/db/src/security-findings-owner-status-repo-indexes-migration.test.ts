/**
 * Guards the owner-scoped open-finding indexes backing the Security Agent
 * dashboard: the schema declarations, the generated snapshot link, and the
 * retry-safe concurrent DDL. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0550_security_findings_owner_status_repo_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_security_findings_org_status_repo';
const USER_INDEX_NAME = 'idx_security_findings_user_status_repo';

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

describe('security_findings owner status repo indexes migration', () => {
  it('declares both owner status indexes as concurrent partial indexes in the schema', () => {
    const indexes = indexDefinitions(schema.security_findings);
    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: ['owned_by_organization_id', 'status', 'repo_full_name'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_findings"."owned_by_organization_id" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: ['owned_by_user_id', 'status', 'repo_full_name'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_findings"."owned_by_user_id" IS NOT NULL`,
        params: [],
      },
    });
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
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
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const indexes = currentSnapshot.tables['public.security_findings']?.indexes ?? {};
    expect(indexes[ORG_INDEX_NAME]).toEqual({
      name: ORG_INDEX_NAME,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'status', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"security_findings"."owned_by_organization_id" IS NOT NULL`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes[USER_INDEX_NAME]).toEqual({
      name: USER_INDEX_NAME,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'status', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'repo_full_name', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"security_findings"."owned_by_user_id" IS NOT NULL`,
      concurrently: true,
      method: 'btree',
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "security_findings" USING btree ("owned_by_organization_id","status","repo_full_name") WHERE "security_findings"."owned_by_organization_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "security_findings" USING btree ("owned_by_user_id","status","repo_full_name") WHERE "security_findings"."owned_by_user_id" IS NOT NULL;`,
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
  });
});
