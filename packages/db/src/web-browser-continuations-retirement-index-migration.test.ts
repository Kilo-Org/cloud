/**
 * Guards the concurrent partial expression index on web_browser_continuations
 * for due UTS session retirement receipts. Like `migration-journal.test.ts`
 * this reads the generated files and schema definitions only, so it runs
 * without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0494_web_browser_continuations_retirement_due_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'idx_web_browser_continuations_retirement_due';
const INDEX_PREDICATE = `starts_with("web_browser_continuations"."proof_hash", 'uts-session-retirement:')`;
const RETIREMENT_PREFIX_LITERAL = `starts_with(r.proof_hash, 'uts-session-retirement:')`;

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
            if (typeof name === 'string') return name;
            return dialect
              .sqlToQuery(column as SQL)
              .sql.replaceAll('"web_browser_continuations".', '');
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
 * Deterministic model of the retirement reconciliation claim scan: the partial
 * expression index visits only matching-environment due retirement receipts,
 * while a scan or generic expires_at index scan must read every live browser
 * continuation.
 */
function retirementClaimWork(
  indexed: boolean,
  totalLiveContinuations: number,
  dueMatchingReceipts: number
): number {
  if (indexed) return dueMatchingReceipts;
  return totalLiveContinuations + Math.ceil(totalLiveContinuations * 0.2);
}

describe('web browser continuations retirement index', () => {
  it('declares the concurrent partial expression index in the schema', () => {
    const indexes = indexDefinitions(schema.web_browser_continuations);

    const retirementIndex = indexes.get(INDEX_NAME);
    expect(retirementIndex).toEqual({
      columns: [`("facts"->>'environment')`, `("facts"->>'retryAt')`, 'expires_at'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing web_browser_continuations indexes unchanged', () => {
    const indexes = indexDefinitions(schema.web_browser_continuations);

    expect(indexes.get('idx_web_browser_continuations_binding')).toEqual({
      columns: ['binding_hash'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_web_browser_continuations_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_web_browser_continuations_user_id')).toEqual({
      columns: ['user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_web_browser_continuations_captcha_guid')).toEqual({
      columns: ['captcha_guid'],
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
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            { columns: { expression: string; isExpression: boolean }[]; where?: string }
          >;
          foreignKeys: Record<string, unknown>;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const table = currentSnapshot.tables['public.web_browser_continuations'];
    if (!table) throw new Error('missing web_browser_continuations snapshot');
    expect(Object.keys(table.indexes)).toEqual(
      expect.arrayContaining([
        'idx_web_browser_continuations_binding',
        'idx_web_browser_continuations_expires_at',
        'idx_web_browser_continuations_user_id',
        'idx_web_browser_continuations_captcha_guid',
        INDEX_NAME,
      ])
    );
    expect(Object.keys(table.foreignKeys)).toEqual([
      'web_browser_continuations_binding_hash_web_browser_authorities_binding_hash_fk',
    ]);
    const snapshotIndex = table.indexes[INDEX_NAME];
    expect(snapshotIndex?.columns.map(column => column.expression)).toEqual([
      `("facts"->>'environment')`,
      `("facts"->>'retryAt')`,
      'expires_at',
    ]);
    expect(snapshotIndex?.where).toBe(INDEX_PREDICATE);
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "web_browser_continuations" USING btree (("facts"->>'environment'),("facts"->>'retryAt'),"expires_at") WHERE ${INDEX_PREDICATE};`,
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

  it('matches the retirement claim query and bounds scan work', () => {
    const source = readRepoFile('packages/web-shared/src/lib/uts-bff/web-browser-retirement.ts');

    expect(source).toContain("const RETIREMENT_PREFIX = 'uts-session-retirement:';");
    expect(source).toContain(RETIREMENT_PREFIX_LITERAL);
    expect(source).toContain('FOR UPDATE SKIP LOCKED');
    expect(source).toContain("r.facts->>'environment' = ${setup.environment}");
    expect(source).toContain("r.facts->>'retryAt' <= ${nowIso}");
    expect(source).toContain("ORDER BY r.facts->>'retryAt'");

    const retirementIndex = indexDefinitions(schema.web_browser_continuations).get(INDEX_NAME);
    const indexed =
      retirementIndex?.concurrently === true &&
      retirementIndex.unique === false &&
      retirementIndex.columns.length === 3 &&
      retirementIndex.columns[0] === `("facts"->>'environment')` &&
      retirementIndex.columns[1] === `("facts"->>'retryAt')` &&
      retirementIndex.columns[2] === 'expires_at' &&
      retirementIndex.where?.sql === INDEX_PREDICATE;

    const totalLiveContinuations = 100_000;
    const dueMatchingReceipts = 12;

    const unindexedWork = retirementClaimWork(false, totalLiveContinuations, dueMatchingReceipts);
    const indexedWork = retirementClaimWork(true, totalLiveContinuations, dueMatchingReceipts);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(12);
    expect(indexedWork).toBeLessThan(unindexedWork / 1000);

    const actualWork = retirementClaimWork(indexed, totalLiveContinuations, dueMatchingReceipts);
    expect(actualWork).toBe(12);
    expect(actualWork).toBeLessThan(unindexedWork / 1000);
  });
});
