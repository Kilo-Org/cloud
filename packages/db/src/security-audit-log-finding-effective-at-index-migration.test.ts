/**
 * Guards the concurrent partial index added to `security_audit_log` for
 * polled `getRemediationTimeline` lookups by `finding_id` ordered by
 * `COALESCE(occurred_at, created_at)`. Like `migration-journal.test.ts` this
 * reads the generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0501_security_audit_log_finding_effective_at_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_security_audit_log_finding_effective_at';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.security_audit_log);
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

function readWebSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '../../../apps/web/src/lib', relativePath), 'utf-8');
}

describe('security_audit_log finding effective-at partial index', () => {
  it('declares the partial finding timeline index as concurrent in the schema', () => {
    const indexes = indexDefinitions();

    const findingEffectiveAt = indexes.get(INDEX_NAME);
    expect(findingEffectiveAt?.columns[0]).toBe('finding_id');
    expect(findingEffectiveAt?.columns[1]).toMatch(
      /^COALESCE\((?:"security_audit_log"\.)?"occurred_at", (?:"security_audit_log"\.)?"created_at"\)$/
    );
    expect(findingEffectiveAt?.columns).toHaveLength(2);
    expect(findingEffectiveAt?.unique).toBe(false);
    expect(findingEffectiveAt?.concurrently).toBe(true);
    expect(findingEffectiveAt?.where).toEqual({
      sql: '"security_audit_log"."finding_id" IS NOT NULL',
      params: [],
    });
  });

  it('keeps the existing security_audit_log indexes unchanged', () => {
    const indexes = indexDefinitions();

    expect(indexes.get('IDX_security_audit_log_action')).toEqual({
      columns: ['action', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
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
    expect(indexes.get('UQ_security_audit_log_org_event_key')).toEqual({
      columns: ['owned_by_organization_id', 'event_key'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: '"security_audit_log"."owned_by_organization_id" IS NOT NULL AND "security_audit_log"."event_key" IS NOT NULL',
        params: [],
      },
    });
    expect(indexes.get('UQ_security_audit_log_user_event_key')).toEqual({
      columns: ['owned_by_user_id', 'event_key'],
      unique: true,
      concurrently: undefined,
      where: {
        sql: '"security_audit_log"."owned_by_user_id" IS NOT NULL AND "security_audit_log"."event_key" IS NOT NULL',
        params: [],
      },
    });
    expect(indexes.get('IDX_security_audit_log_org_occurred')).toEqual({
      columns: ['owned_by_organization_id', 'occurred_at', 'id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: '"security_audit_log"."owned_by_organization_id" IS NOT NULL AND "security_audit_log"."occurred_at" IS NOT NULL',
        params: [],
      },
    });
    expect(indexes.get('IDX_security_audit_log_user_occurred')).toEqual({
      columns: ['owned_by_user_id', 'occurred_at', 'id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: '"security_audit_log"."owned_by_user_id" IS NOT NULL AND "security_audit_log"."occurred_at" IS NOT NULL',
        params: [],
      },
    });
  });

  it('links the journal entry and snapshot to the previous migration', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(501);
    expect(entry.when).toBeGreaterThan(1797510000000);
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
      fs.readFileSync(path.join(migrationsDir, 'meta', '0501_snapshot.json'), 'utf-8')
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.security_audit_log']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'finding_id', asc: true, isExpression: false, nulls: 'last' },
        {
          expression: 'COALESCE("occurred_at", "created_at")',
          asc: true,
          isExpression: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: '"security_audit_log"."finding_id" IS NOT NULL',
      concurrently: true,
      method: 'btree',
      with: {},
    });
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the partial index predicate and key order to the production query', () => {
    const handlers = readWebSource('security-agent/router/shared-handlers.ts');
    expect(handlers).toContain(
      'const effectiveAt = sql<string>`COALESCE(${security_audit_log.occurred_at}, ${security_audit_log.created_at})`;'
    );
    expect(handlers).toContain('eq(security_audit_log.finding_id, findingId)');
    expect(handlers).toContain(
      'inArray(security_audit_log.action, [...REMEDIATION_TIMELINE_ACTIONS])'
    );
    expect(handlers).toContain('orderBy(asc(effectiveAt))');
  });
});
