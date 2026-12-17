/**
 * Guards the concurrent partial indexes on uts_web_authority_outbox used by
 * foreground claim() retired-row cleanup and readiness checks. Like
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

const MIGRATION_TAG = '0493_uts_web_authority_outbox_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const RETIRED_INDEX = 'uts_web_authority_outbox_retired_idx';
const READINESS_INDEX = 'uts_web_authority_outbox_readiness_blocking_idx';
const TABLE = '"web_uts_authority"."uts_web_authority_outbox"';
const RETIRED_PREDICATE = `(${TABLE}."stream" = 'organization' OR ${TABLE}."kind" IN ('membership', 'sso-organization'))`;
const READINESS_PREDICATE = `NOT (${TABLE}."stream" = 'organization' OR ${TABLE}."kind" IN ('membership', 'sso-organization')) AND ${TABLE}."dead_reason" IS DISTINCT FROM 'credential_recovery_required'`;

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
 * Deterministic model of the readiness-blocking and retired-row lookups: a
 * partial index visits only rows matching the predicate, while a table scan
 * reads every outbox row.
 */
function outboxScanWork(indexed: boolean, totalRows: number, matchingRows: number): number {
  if (indexed) return matchingRows;
  return totalRows;
}

describe('uts_web_authority_outbox partial indexes', () => {
  it('declares both partial indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);

    const retired = indexes.get(RETIRED_INDEX);
    expect(retired?.columns).toEqual(['operation_id']);
    expect(retired?.unique).toBe(false);
    expect(retired?.concurrently).toBe(true);
    expect(retired?.where).toEqual({
      sql: RETIRED_PREDICATE,
      params: [],
    });

    const readiness = indexes.get(READINESS_INDEX);
    expect(readiness?.columns).toEqual(['operation_id']);
    expect(readiness?.unique).toBe(false);
    expect(readiness?.concurrently).toBe(true);
    expect(readiness?.where).toEqual({
      sql: READINESS_PREDICATE,
      params: [],
    });
  });

  it('keeps the existing indexes unchanged', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);

    expect(indexes.get('uts_web_authority_outbox_due_idx')).toEqual({
      columns: ['due_at', 'operation_id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `${TABLE}."dead_reason" IS NULL`,
        params: [],
      },
    });
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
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
    const outboxIndexes = Object.keys(
      currentSnapshot.tables['web_uts_authority.uts_web_authority_outbox']?.indexes ?? {}
    );
    expect(outboxIndexes).toEqual(
      expect.arrayContaining(['uts_web_authority_outbox_due_idx', RETIRED_INDEX, READINESS_INDEX])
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
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${RETIRED_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${RETIRED_INDEX}" ON ${TABLE} USING btree ("operation_id") WHERE ${RETIRED_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${READINESS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${READINESS_INDEX}" ON ${TABLE} USING btree ("operation_id") WHERE ${READINESS_PREDICATE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS[^;]+/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });

  it('matches the claim and readiness query predicates and bounds index scan work', () => {
    const drainSource = readRepoFile('packages/web-shared/src/lib/uts-bff/web-authority-drain.ts');
    expect(drainSource).toContain(
      "sql`(${sql.identifier(alias)}.stream = 'organization' OR ${sql.identifier(alias)}.kind IN ('membership', 'sso-organization'))`"
    );
    expect(drainSource).toContain("WHERE ${retiredWebAuthorityRow('retired')}");

    const readinessSource = readRepoFile(
      'packages/web-shared/src/lib/uts-bff/web-authority-readiness.ts'
    );
    expect(readinessSource).toContain("WHERE NOT ${retiredWebAuthorityRow('q')}");
    expect(readinessSource).toContain(
      "q.dead_reason IS DISTINCT FROM 'credential_recovery_required'"
    );

    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    const retiredIndex = indexes.get(RETIRED_INDEX);
    const readinessIndex = indexes.get(READINESS_INDEX);
    const retiredIndexed =
      retiredIndex?.concurrently === true &&
      retiredIndex.columns.length === 1 &&
      retiredIndex.columns[0] === 'operation_id' &&
      retiredIndex.where?.sql === RETIRED_PREDICATE;
    const readinessIndexed =
      readinessIndex?.concurrently === true &&
      readinessIndex.columns.length === 1 &&
      readinessIndex.columns[0] === 'operation_id' &&
      readinessIndex.where?.sql === READINESS_PREDICATE;

    const totalRows = 100_000;
    const retiredRows = 12;
    const blockingRows = 3;

    const unindexedRetiredWork = outboxScanWork(false, totalRows, retiredRows);
    const unindexedReadinessWork = outboxScanWork(false, totalRows, blockingRows);
    expect(retiredIndexed).toBe(true);
    expect(readinessIndexed).toBe(true);
    expect(outboxScanWork(retiredIndexed, totalRows, retiredRows)).toBe(retiredRows);
    expect(outboxScanWork(readinessIndexed, totalRows, blockingRows)).toBe(blockingRows);
    expect(outboxScanWork(retiredIndexed, totalRows, retiredRows)).toBeLessThan(
      unindexedRetiredWork / 100
    );
    expect(outboxScanWork(readinessIndexed, totalRows, blockingRows)).toBeLessThan(
      unindexedReadinessWork / 100
    );
  });
});
