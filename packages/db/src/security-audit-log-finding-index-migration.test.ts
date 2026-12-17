/**
 * Guards the concurrent partial index on security_audit_log that serves
 * getRemediationTimeline lookups. Like `migration-journal.test.ts` this reads
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const INDEX_NAME = 'IDX_security_audit_log_finding_effective_at';
const MIGRATION_TAG = '0488_security_audit_log_finding_effective_at_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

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

describe('security_audit_log finding effective_at partial index', () => {
  it('declares the finding timeline partial index as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.security_audit_log);
    const findingEffectiveAt = indexes.get(INDEX_NAME);
    expect(findingEffectiveAt).toEqual({
      columns: [
        'finding_id',
        'COALESCE("security_audit_log"."occurred_at", "security_audit_log"."created_at")',
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"security_audit_log"."finding_id" IS NOT NULL`,
        params: [],
      },
    });
  });

  it('keeps the existing indexes and check constraints unchanged', () => {
    const indexes = indexDefinitions(schema.security_audit_log);
    expect([...indexes.keys()]).toEqual([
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
    ]);
    expect(indexes.get('IDX_security_audit_log_org_occurred')).toEqual({
      columns: ['owned_by_organization_id', 'occurred_at', 'id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"security_audit_log"."owned_by_organization_id" IS NOT NULL AND "security_audit_log"."occurred_at" IS NOT NULL`,
        params: [],
      },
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

    const checks = getTableConfig(schema.security_audit_log).checks.map(check => check.name);
    expect(checks).toEqual([
      'security_audit_log_owner_check',
      'security_audit_log_action_check',
      'security_audit_log_actor_type_check',
      'security_audit_log_source_context_check',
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
        { indexes: Record<string, { columns: { expression: string; isExpression: boolean }[] }> }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const snapshotIndex = currentSnapshot.tables['public.security_audit_log']?.indexes[INDEX_NAME];
    expect(snapshotIndex?.columns).toEqual([
      { expression: 'finding_id', isExpression: false, asc: true, nulls: 'last' },
      {
        expression: 'COALESCE("occurred_at", "created_at")',
        isExpression: true,
        asc: true,
        nulls: 'last',
      },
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "security_audit_log" USING btree ("finding_id",COALESCE("occurred_at", "created_at")) WHERE "security_audit_log"."finding_id" IS NOT NULL;`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
    expect(tokens.indexOf('BEGIN;')).toBeGreaterThan(tokens.indexOf('COMMIT;'));
  });

  it('matches the getRemediationTimeline filter and effective_at ordering', () => {
    const handlersPath = path.join(
      __dirname,
      '..',
      '..',
      '..',
      'apps',
      'web',
      'src',
      'lib',
      'security-agent',
      'router',
      'shared-handlers.ts'
    );
    const source = fs.readFileSync(handlersPath, 'utf-8');
    expect(source).toContain(
      'COALESCE(${security_audit_log.occurred_at}, ${security_audit_log.created_at})'
    );
    expect(source).toContain('eq(security_audit_log.finding_id, findingId)');
    expect(source).toContain('.orderBy(asc(effectiveAt))');
  });
});
