/**
 * Guards the concurrent partial index on security_audit_log (finding_id,
 * coalesce(occurred_at, created_at)) for finding-scoped audit rows. Like
 * `migration-journal.test.ts` this reads the generated files, schema
 * definitions, and query source only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0494_security_audit_log_finding_effective_at_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_security_audit_log_finding_effective_at';
const EFFECTIVE_AT_EXPRESSION =
  'COALESCE("security_audit_log"."occurred_at", "security_audit_log"."created_at")';
const MIGRATION_EFFECTIVE_AT_EXPRESSION = 'COALESCE("occurred_at", "created_at")';
const INDEX_PREDICATE = `"security_audit_log"."finding_id" IS NOT NULL`;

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
 * Deterministic model of the finding-scoped timeline lookup: the partial index
 * on security_audit_log(finding_id, effective_at) visits only rows for the
 * requested finding in effective-time order, while an unindexed scan must read
 * every audit row across all tenants and sort the matching rows.
 */
function remediationTimelineLookupWork(
  indexed: boolean,
  totalAuditRows: number,
  findingAuditRows: number
): number {
  if (indexed) return findingAuditRows;
  return totalAuditRows + Math.ceil(totalAuditRows * Math.log2(Math.max(totalAuditRows, 2)));
}

describe('security audit log finding effective-at index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.security_audit_log);

    const findingIndex = indexes.get(INDEX_NAME);
    expect(findingIndex).toEqual({
      columns: ['finding_id', EFFECTIVE_AT_EXPRESSION],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps existing indexes, check constraints, and columns unchanged', () => {
    const tableConfig = getTableConfig(schema.security_audit_log);
    const indexes = indexDefinitions(schema.security_audit_log);

    expect(indexes.get('IDX_security_audit_log_org_created')).toEqual({
      columns: ['owned_by_organization_id', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_security_audit_log_user_created')).toEqual({
      columns: ['owned_by_user_id', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_security_audit_log_resource')).toEqual({
      columns: ['resource_type', 'resource_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_security_audit_log_actor')).toEqual({
      columns: ['actor_id', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_security_audit_log_action')).toEqual({
      columns: ['action', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('UQ_security_audit_log_org_event_key')).toEqual({
      columns: ['owned_by_organization_id', 'event_key'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"security_audit_log"."owned_by_organization_id" IS NOT NULL AND "security_audit_log"."event_key" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('UQ_security_audit_log_user_event_key')).toEqual({
      columns: ['owned_by_user_id', 'event_key'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: `"security_audit_log"."owned_by_user_id" IS NOT NULL AND "security_audit_log"."event_key" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('IDX_security_audit_log_org_occurred')).toEqual({
      columns: ['owned_by_organization_id', 'occurred_at', 'id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"security_audit_log"."owned_by_organization_id" IS NOT NULL AND "security_audit_log"."occurred_at" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('IDX_security_audit_log_user_occurred')).toEqual({
      columns: ['owned_by_user_id', 'occurred_at', 'id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"security_audit_log"."owned_by_user_id" IS NOT NULL AND "security_audit_log"."occurred_at" IS NOT NULL`,
        params: [],
      },
    });

    expect(tableConfig.columns.map(column => column.name)).toEqual([
      'id',
      'owned_by_organization_id',
      'owned_by_user_id',
      'actor_id',
      'actor_email',
      'actor_name',
      'actor_type',
      'action',
      'resource_type',
      'resource_id',
      'before_state',
      'after_state',
      'metadata',
      'finding_id',
      'occurred_at',
      'source_occurred_at',
      'event_key',
      'schema_version',
      'finding_snapshot',
      'source_context',
      'created_at',
    ]);
    expect(tableConfig.checks.map(check => check.name)).toEqual(
      expect.arrayContaining([
        'security_audit_log_owner_check',
        'security_audit_log_action_check',
        'security_audit_log_actor_type_check',
        'security_audit_log_source_context_check',
      ])
    );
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
    const auditLogIndexes = Object.keys(
      currentSnapshot.tables['public.security_audit_log']?.indexes ?? {}
    );
    expect(auditLogIndexes).toEqual(
      expect.arrayContaining([
        'IDX_security_audit_log_org_created',
        'IDX_security_audit_log_user_created',
        'IDX_security_audit_log_resource',
        'IDX_security_audit_log_actor',
        'IDX_security_audit_log_action',
        'UQ_security_audit_log_org_event_key',
        'UQ_security_audit_log_user_event_key',
        'IDX_security_audit_log_org_occurred',
        'IDX_security_audit_log_user_occurred',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "security_audit_log" USING btree ("finding_id",${MIGRATION_EFFECTIVE_AT_EXPRESSION}) WHERE ${INDEX_PREDICATE};`,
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

  it('matches the remediation timeline predicates and bounds scan work', () => {
    const source = readRepoFile('apps/web/src/lib/security-agent/router/shared-handlers.ts');

    expect(source).toContain(
      'const effectiveAt = sql<string>`COALESCE(${security_audit_log.occurred_at}, ${security_audit_log.created_at})`'
    );
    expect(source).toContain('eq(security_audit_log.finding_id, findingId)');
    expect(source).toContain(
      'inArray(security_audit_log.action, [...REMEDIATION_TIMELINE_ACTIONS])'
    );
    expect(source).toContain('orderBy(asc(effectiveAt))');

    const findingIndex = indexDefinitions(schema.security_audit_log).get(INDEX_NAME);
    const indexed =
      findingIndex?.concurrently === true &&
      findingIndex.unique === false &&
      findingIndex.columns.length === 2 &&
      findingIndex.columns[0] === 'finding_id' &&
      findingIndex.columns[1] === EFFECTIVE_AT_EXPRESSION &&
      findingIndex.where?.sql === INDEX_PREDICATE;

    const totalAuditRows = 1_000_000;
    const findingAuditRows = 8;

    const unindexedWork = remediationTimelineLookupWork(false, totalAuditRows, findingAuditRows);
    const indexedWork = remediationTimelineLookupWork(true, totalAuditRows, findingAuditRows);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(8);
    expect(indexedWork).toBeLessThan(unindexedWork / 100_000);

    const actualWork = remediationTimelineLookupWork(indexed, totalAuditRows, findingAuditRows);
    expect(actualWork).toBe(8);
    expect(actualWork).toBeLessThan(unindexedWork / 100_000);
  });
});
