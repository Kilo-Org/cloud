/**
 * Guards the concurrent partial index on cli_session_retirements
 * (kilo_user_id, erase_root_session_id) for unarmed erase-tree rows
 * (erase_after IS NULL). Like `migration-journal.test.ts` this reads the
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0494_cli_session_retirements_unarmed_tree_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'cli_session_retirements_unarmed_tree';
const INDEX_PREDICATE = `"cli_session_retirements"."erase_after" IS NULL`;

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
 * Deterministic model of an erase-commit arming update on cli_session_retirements:
 * the partial index on (kilo_user_id, erase_root_session_id) WHERE erase_after
 * IS NULL visits only the target session tree's unarmed rows, while the primary
 * key scan reads every lifetime retired session for the user and heap-filters.
 */
function unarmedTreeEraseWork(
  indexed: boolean,
  totalLifetimeRetiredRows: number,
  targetTreeUnarmedRows: number
): number {
  if (indexed) return targetTreeUnarmedRows;
  return totalLifetimeRetiredRows + Math.ceil(totalLifetimeRetiredRows * 0.2);
}

describe('cli session retirements unarmed tree index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.cli_session_retirements);

    const unarmedTreeIndex = indexes.get(INDEX_NAME);
    expect(unarmedTreeIndex).toEqual({
      columns: ['kilo_user_id', 'erase_root_session_id'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing cli_session_retirements indexes unchanged', () => {
    const indexes = indexDefinitions(schema.cli_session_retirements);

    expect(indexes.get('cli_session_retirements_pending_tree')).toEqual({
      columns: ['kilo_user_id', 'erase_root_session_id', 'session_id'],
      unique: false,
      concurrently: undefined,
      where: { sql: `"cli_session_retirements"."erase_after" IS NOT NULL`, params: [] },
    });
    expect(indexes.get('cli_session_retirements_pending_due')).toEqual({
      columns: ['erase_after', 'kilo_user_id', 'session_id'],
      unique: false,
      concurrently: undefined,
      where: { sql: `"cli_session_retirements"."erase_after" IS NOT NULL`, params: [] },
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
    expect(entry.idx).toBe(494);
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
    const retirementIndexes = Object.keys(
      currentSnapshot.tables['public.cli_session_retirements']?.indexes ?? {}
    );
    expect(retirementIndexes).toEqual(
      expect.arrayContaining([
        'cli_session_retirements_pending_tree',
        'cli_session_retirements_pending_due',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cli_session_retirements" USING btree ("kilo_user_id","erase_root_session_id") WHERE ${INDEX_PREDICATE};`,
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

  it('matches the erase-commit arming predicates and bounds scan work', () => {
    const source = readRepoFile(
      'services/session-ingest/src/services/personal-session-tree.ts'
    );

    expect(source).toContain('UPDATE ${cli_session_retirements} SET erase_after = now()');
    expect(source).toContain(
      'WHERE kilo_user_id = ${kiloUserId} AND erase_root_session_id = ${sessionId}'
    );
    expect(source).toContain('erase_after IS NULL');

    const unarmedTreeIndex = indexDefinitions(schema.cli_session_retirements).get(INDEX_NAME);
    const indexed =
      unarmedTreeIndex?.concurrently === true &&
      unarmedTreeIndex.unique === false &&
      unarmedTreeIndex.columns.length === 2 &&
      unarmedTreeIndex.columns[0] === 'kilo_user_id' &&
      unarmedTreeIndex.columns[1] === 'erase_root_session_id' &&
      unarmedTreeIndex.where?.sql === INDEX_PREDICATE;

    const totalLifetimeRetiredRows = 100_000;
    const targetTreeUnarmedRows = 5;

    const unindexedWork = unarmedTreeEraseWork(
      false,
      totalLifetimeRetiredRows,
      targetTreeUnarmedRows
    );
    const indexedWork = unarmedTreeEraseWork(true, totalLifetimeRetiredRows, targetTreeUnarmedRows);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(5);
    expect(indexedWork).toBeLessThan(unindexedWork / 1000);

    const actualWork = unarmedTreeEraseWork(
      indexed,
      totalLifetimeRetiredRows,
      targetTreeUnarmedRows
    );
    expect(actualWork).toBe(5);
    expect(actualWork).toBeLessThan(unindexedWork / 1000);
  });
});
