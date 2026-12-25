/**
 * Guards the concurrent composite owner + created_at indexes added to
 * `cloud_agent_code_reviews` for owner-scoped analytics queries. Like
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

const MIGRATION_TAG = '0567_cloud_agent_code_reviews_owner_created_at_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_cloud_agent_code_reviews_org_created_at';
const USER_INDEX_NAME = 'idx_cloud_agent_code_reviews_user_created_at';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.cloud_agent_code_reviews);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const indexed = column as {
              name?: unknown;
              indexConfig?: { order?: string; nulls?: string };
            };
            if (typeof indexed.name !== 'string') {
              return dialect.sqlToQuery(column as SQL).sql;
            }
            const order = indexed.indexConfig?.order;
            const nulls = indexed.indexConfig?.nulls;
            const suffix = [
              order && order !== 'asc' ? order : undefined,
              nulls && nulls !== 'last' ? `${nulls} nulls` : undefined,
            ]
              .filter(Boolean)
              .join(' ');
            return suffix ? `${indexed.name} ${suffix}` : indexed.name;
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

describe('cloud_agent_code_reviews owner + created_at indexes', () => {
  it('declares concurrent partial composite owner + created_at indexes in the schema', () => {
    const indexes = indexDefinitions();

    for (const [name, ownerColumn] of [
      [ORG_INDEX_NAME, 'owned_by_organization_id'],
      [USER_INDEX_NAME, 'owned_by_user_id'],
    ] as const) {
      const index = indexes.get(name);
      expect(index).toBeDefined();
      expect(index?.unique).toBe(false);
      expect(index?.concurrently).toBe(true);
      expect(index?.columns).toHaveLength(2);
      expect(index?.columns[0]).toBe(ownerColumn);
      expect(index?.columns[1]).toMatch(/created_at.*desc/i);
      expect(index?.where).toEqual({
        sql: `"cloud_agent_code_reviews"."${ownerColumn}" IS NOT NULL`,
        params: [],
      });
    }
  });

  it('keeps the existing cloud_agent_code_reviews indexes unchanged', () => {
    const indexes = indexDefinitions();

    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_org_id')).toEqual({
      columns: ['owned_by_organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_user_id')).toEqual({
      columns: ['owned_by_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_created_at')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(567);
    for (const prior of journal.entries.slice(0, entry?.idx ?? 0)) {
      expect(entry?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0566_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0567_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.cloud_agent_code_reviews']?.indexes;
    for (const [name, ownerColumn] of [
      [ORG_INDEX_NAME, 'owned_by_organization_id'],
      [USER_INDEX_NAME, 'owned_by_user_id'],
    ] as const) {
      expect(indexes?.[name]).toEqual({
        name,
        columns: [
          {
            expression: ownerColumn,
            isExpression: false,
            asc: true,
            nulls: 'last',
          },
          {
            expression: 'created_at',
            isExpression: false,
            asc: false,
            nulls: 'last',
          },
        ],
        isUnique: false,
        where: `"cloud_agent_code_reviews"."${ownerColumn}" IS NOT NULL`,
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
    expect(latest.tag).toBe(MIGRATION_TAG);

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
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_organization_id","created_at" DESC NULLS LAST) WHERE "cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_user_id","created_at" DESC NULLS LAST) WHERE "cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL;`,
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
