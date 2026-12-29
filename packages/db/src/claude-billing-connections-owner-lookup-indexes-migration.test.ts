/**
 * Guards the non-partial concurrent owner lookup indexes added to
 * `claude_billing_connections` for ungranted fallback queries. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0527_claude_billing_connections_owner_lookup_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USER_ORG_INDEX_NAME = 'IDX_claude_billing_connections_kilo_user_org';
const ORG_USER_INDEX_NAME = 'IDX_claude_billing_connections_org_kilo_user';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.claude_billing_connections);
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

function readJournal() {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

describe('claude_billing_connections owner lookup indexes', () => {
  it('declares non-partial concurrent composite owner lookup indexes in the schema', () => {
    const indexes = indexDefinitions();

    expect(indexes.get(USER_ORG_INDEX_NAME)).toEqual({
      columns: ['kilo_user_id', 'organization_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get(ORG_USER_INDEX_NAME)).toEqual({
      columns: ['organization_id', 'kilo_user_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing claude_billing_connections constraints unchanged', () => {
    const config = getTableConfig(schema.claude_billing_connections);
    const indexes = indexDefinitions();

    expect(config.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_claude_billing_connections_user_profile_id',
    ]);
    expect(config.checks.map(constraint => constraint.name)).toEqual([
      'claude_billing_connections_status_check',
      'claude_billing_connections_owner_check',
    ]);
    expect(indexes.get('UQ_claude_billing_connections_personal')).toEqual({
      columns: ['kilo_user_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"claude_billing_connections"."organization_id" IS NULL AND "claude_billing_connections"."status" <> 'removed'`,
        params: [],
      },
    });
    expect(indexes.get('UQ_claude_billing_connections_org_member')).toEqual({
      columns: ['kilo_user_id', 'organization_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."status" <> 'removed'`,
        params: [],
      },
    });
    expect(indexes.get('UQ_claude_billing_connections_shared_services')).toEqual({
      columns: ['organization_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."kilo_user_id" IS NULL AND "claude_billing_connections"."status" <> 'removed'`,
        params: [],
      },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(527);
    for (const prior of journal.entries.slice(0, entry?.idx ?? 0)) {
      expect(entry?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0526_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0527_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.claude_billing_connections']?.indexes;
    for (const [name, columns] of [
      [USER_ORG_INDEX_NAME, ['kilo_user_id', 'organization_id']],
      [ORG_USER_INDEX_NAME, ['organization_id', 'kilo_user_id']],
    ] as const) {
      expect(indexes?.[name]).toEqual({
        name,
        columns: columns.map(expression => ({
          expression,
          isExpression: false,
          asc: true,
          nulls: 'last',
        })),
        isUnique: false,
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = readJournal();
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_ORG_INDEX_NAME}" ON "claude_billing_connections" USING btree ("kilo_user_id","organization_id");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_USER_INDEX_NAME}" ON "claude_billing_connections" USING btree ("organization_id","kilo_user_id");`,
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
