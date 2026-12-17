/**
 * Guards the concurrent partial index on kilocode_users (id) for rows missing
 * any safety identifier. Like `migration-journal.test.ts` this reads generated
 * files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0493_kilocode_users_missing_safety_identifiers_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_kilocode_users_missing_safety_identifiers';
const INDEX_PREDICATE = `"kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL`;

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

describe('kilocode_users missing safety identifiers index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.kilocode_users);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['id'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the safety identifier unique indexes unchanged', () => {
    const indexes = indexDefinitions(schema.kilocode_users);

    expect(indexes.get('UQ_kilocode_users_openrouter_upstream_safety_identifier')).toEqual({
      columns: ['openrouter_upstream_safety_identifier'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"kilocode_users"."openrouter_upstream_safety_identifier" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('UQ_kilocode_users_openrouter_downstream_safety_identifier')).toEqual({
      columns: ['openrouter_downstream_safety_identifier'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"kilocode_users"."openrouter_downstream_safety_identifier" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('UQ_kilocode_users_vercel_downstream_safety_identifier')).toEqual({
      columns: ['vercel_downstream_safety_identifier'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"kilocode_users"."vercel_downstream_safety_identifier" IS NOT NULL`,
        params: [],
      },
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
    expect(entry.idx).toBe(493);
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
    const userIndexes = Object.keys(currentSnapshot.tables['public.kilocode_users']?.indexes ?? {});
    expect(userIndexes).toEqual(
      expect.arrayContaining([
        'UQ_kilocode_users_openrouter_upstream_safety_identifier',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("id") WHERE ${INDEX_PREDICATE};`,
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

  it('matches the safety identifier backfill predicate', () => {
    const backfillSource = readRepoFile('apps/web/src/lib/backfills/safety-identifiers.ts');

    expect(backfillSource).toContain(
      'isNull(kilocode_users.openrouter_upstream_safety_identifier)'
    );
    expect(backfillSource).toContain(
      'isNull(kilocode_users.openrouter_downstream_safety_identifier)'
    );
    expect(backfillSource).toContain(
      'isNull(kilocode_users.vercel_downstream_safety_identifier)'
    );
  });
});
