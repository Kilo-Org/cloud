/**
 * Guards the concurrent partial indexes added to
 * `web_uts_authority.uts_web_authority_outbox` for foreground `claim()`
 * retired-row cleanup and global exclusive-locked readiness checks. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0507_uts_web_authority_outbox_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const RETIRED_INDEX = 'uts_web_authority_outbox_retired_idx';
const READINESS_INDEX = 'uts_web_authority_outbox_readiness_idx';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.uts_web_authority_outbox);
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

function readWebSharedSource(file: string): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../packages/web-shared/src/lib/uts-bff', file),
    'utf-8'
  );
}

describe('uts_web_authority_outbox partial indexes', () => {
  it('declares the retired and readiness partial indexes as concurrent', () => {
    const indexes = indexDefinitions();

    const retired = indexes.get(RETIRED_INDEX);
    expect(retired?.columns).toEqual(['operation_id']);
    expect(retired?.unique).toBe(false);
    expect(retired?.concurrently).toBe(true);
    expect(retired?.where).toEqual({
      sql: `"web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')`,
      params: [],
    });

    const readiness = indexes.get(READINESS_INDEX);
    expect(readiness?.columns).toEqual(['operation_id']);
    expect(readiness?.unique).toBe(false);
    expect(readiness?.concurrently).toBe(true);
    expect(readiness?.where).toEqual({
      sql: `NOT ("web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND "web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS DISTINCT FROM 'credential_recovery_required'`,
      params: [],
    });
  });

  it('keeps the existing due index, primary key, and unique constraint unchanged', () => {
    const config = getTableConfig(schema.uts_web_authority_outbox);
    const indexes = indexDefinitions();

    expect(indexes.get('uts_web_authority_outbox_due_idx')).toEqual({
      columns: ['due_at', 'operation_id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS NULL`,
        params: [],
      },
    });
    expect(config.columns.find(column => column.name === 'operation_id')?.primary).toBe(true);
    expect(config.uniqueConstraints.map(constraint => constraint.getName())).toEqual([
      'uts_web_authority_outbox_stream_version',
    ]);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string; when: number }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');
    expect(latest.tag).toBe(MIGRATION_TAG);
    expect(latest.idx).toBe(507);
    const previous = journal.entries.at(-2);
    if (!previous) throw new Error('journal has one entry');
    expect(latest.when).toBeGreaterThan(previous.when);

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
      `CREATE INDEX CONCURRENTLY "${RETIRED_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE "web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization');`,
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${READINESS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${READINESS_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE NOT ("web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND "web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS DISTINCT FROM 'credential_recovery_required';`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"\."[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/IF NOT EXISTS/);
  });

  it('matches the partial index predicates to the production query predicates', () => {
    const drain = readWebSharedSource('web-authority-drain.ts');
    expect(drain).toContain(
      `sql\`(\${sql.identifier(alias)}.stream = 'organization' OR \${sql.identifier(alias)}.kind IN ('membership', 'sso-organization'))\``
    );

    const readiness = readWebSharedSource('web-authority-readiness.ts');
    expect(readiness).toContain('WHERE NOT ${retiredWebAuthorityRow(\'q\')}');
    expect(readiness).toContain(`AND q.dead_reason IS DISTINCT FROM 'credential_recovery_required'`);
  });
});
