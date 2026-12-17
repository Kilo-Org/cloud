/**
 * Guards the concurrent partial indexes added to
 * `web_uts_authority.uts_web_authority_outbox` for the retired-row cleanup in
 * `claim()` and the settled-state check in `withWebAuthorityReadiness()`. Like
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

const MIGRATION_TAG = '0487_uts_web_authority_outbox_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const OUTBOX = '"web_uts_authority"."uts_web_authority_outbox"';
const RETIRED_PREDICATE = `${OUTBOX}."stream" = 'organization' OR ${OUTBOX}."kind" IN ('membership', 'sso-organization')`;
const READINESS_PREDICATE = `NOT (${OUTBOX}."stream" = 'organization' OR ${OUTBOX}."kind" IN ('membership', 'sso-organization')) AND ${OUTBOX}."dead_reason" IS DISTINCT FROM 'credential_recovery_required'`;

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

function readWebSharedSource(file: string): string {
  return fs.readFileSync(
    path.join(__dirname, '..', '..', 'web-shared', 'src', 'lib', 'uts-bff', file),
    'utf-8'
  );
}

describe('uts_web_authority_outbox partial indexes', () => {
  it('declares both partial indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);

    const retired = indexes.get('uts_web_authority_outbox_retired_idx');
    expect(retired?.columns).toEqual(['operation_id']);
    expect(retired?.unique).toBe(false);
    expect(retired?.concurrently).toBe(true);
    expect(retired?.where).toEqual({
      sql: RETIRED_PREDICATE,
      params: [],
    });

    const readiness = indexes.get('uts_web_authority_outbox_readiness_idx');
    expect(readiness?.columns).toEqual(['operation_id']);
    expect(readiness?.unique).toBe(false);
    expect(readiness?.concurrently).toBe(true);
    expect(readiness?.where).toEqual({
      sql: READINESS_PREDICATE,
      params: [],
    });
  });

  it('keeps the existing index and unique constraint unchanged', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    expect(indexes.get('uts_web_authority_outbox_due_idx')).toEqual({
      columns: ['due_at', 'operation_id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `${OUTBOX}."dead_reason" IS NULL`,
        params: [],
      },
    });

    const config = getTableConfig(schema.uts_web_authority_outbox);
    expect(config.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'uts_web_authority_outbox_stream_version',
    ]);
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
        {
          columns: Record<string, unknown>;
          indexes: Record<string, unknown>;
          uniqueConstraints: Record<string, unknown>;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const table = currentSnapshot.tables['web_uts_authority.uts_web_authority_outbox'];
    expect(Object.keys(table?.indexes ?? {})).toEqual([
      'uts_web_authority_outbox_due_idx',
      'uts_web_authority_outbox_readiness_idx',
      'uts_web_authority_outbox_retired_idx',
    ]);
    expect(Object.keys(table?.uniqueConstraints ?? {})).toEqual([
      'uts_web_authority_outbox_stream_version',
    ]);
    expect(Object.keys(table?.columns ?? {})).toEqual([
      'operation_id',
      'stream',
      'subject',
      'source_version',
      'kind',
      'body',
      'attempts',
      'due_at',
      'lease_id',
      'dead_reason',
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
      'DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."uts_web_authority_outbox_retired_idx";',
      `CREATE INDEX CONCURRENTLY "uts_web_authority_outbox_retired_idx" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE ${RETIRED_PREDICATE};`,
      'DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."uts_web_authority_outbox_readiness_idx";',
      `CREATE INDEX CONCURRENTLY "uts_web_authority_outbox_readiness_idx" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE ${READINESS_PREDICATE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"\."[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });

  it('matches the index keys and predicates to the outbox query predicates', () => {
    const drain = readWebSharedSource('web-authority-drain.ts');
    expect(drain).toContain(
      `return sql\`(\${sql.identifier(alias)}.stream = 'organization' OR \${sql.identifier(alias)}.kind IN ('membership', 'sso-organization'))\`;`
    );
    expect(drain).toContain(`WHERE \${retiredWebAuthorityRow('retired')}`);

    const readiness = readWebSharedSource('web-authority-readiness.ts');
    expect(readiness).toContain(`WHERE NOT \${retiredWebAuthorityRow('q')}`);
    expect(readiness).toContain(
      `AND q.dead_reason IS DISTINCT FROM 'credential_recovery_required'`
    );

    const migration = readMigrationSql();
    expect(migration).toContain(RETIRED_PREDICATE);
    expect(migration).toContain(READINESS_PREDICATE);
    expect(migration).not.toContain('NOT IN');
  });
});
