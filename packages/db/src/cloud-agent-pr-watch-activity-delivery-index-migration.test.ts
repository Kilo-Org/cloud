/**
 * Guards the concurrent partial index added to `cloud_agent_pr_watch_activity`:
 * webhook deduplication looks up activity by `(watch_id, delivery_id)` without
 * filtering on generation. Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0489_cloud_agent_pr_watch_activity_delivery_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.cloud_agent_pr_watch_activity);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => (column as { name: string }).name),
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

describe('cloud_agent_pr_watch_activity delivery index', () => {
  it('declares the partial index as concurrent in the schema', () => {
    const indexes = indexDefinitions();

    const delivery = indexes.get('IDX_cloud_agent_pr_watch_activity_watch_delivery');
    expect(delivery?.columns).toEqual(['watch_id', 'delivery_id']);
    expect(delivery?.unique).toBe(false);
    expect(delivery?.concurrently).toBe(true);
    expect(delivery?.where?.params).toEqual([]);
    expect(delivery?.where?.sql).toBe('"cloud_agent_pr_watch_activity"."delivery_id" IS NOT NULL');
  });

  it('keeps the existing indexes unchanged', () => {
    const indexes = indexDefinitions();
    expect(indexes.get('UQ_cloud_agent_pr_watch_activity_delivery')?.columns).toEqual([
      'watch_id',
      'generation',
      'delivery_id',
    ]);
    expect(indexes.get('IDX_cloud_agent_pr_watch_activity_watch')?.columns).toEqual([
      'watch_id',
      'created_at',
    ]);
    expect(indexes.get('IDX_cloud_agent_pr_watch_activity_created')?.columns).toEqual([
      'created_at',
    ]);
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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_pr_watch_activity_watch_delivery";',
      'CREATE INDEX CONCURRENTLY "IDX_cloud_agent_pr_watch_activity_watch_delivery" ON "cloud_agent_pr_watch_activity" USING btree ("watch_id","delivery_id") WHERE "cloud_agent_pr_watch_activity"."delivery_id" IS NOT NULL;',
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
