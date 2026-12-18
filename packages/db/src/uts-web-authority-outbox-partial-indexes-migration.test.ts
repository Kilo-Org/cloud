/**
 * Guards the concurrent partial indexes on
 * `web_uts_authority.uts_web_authority_outbox` that cover the foreground
 * retired-row cleanup in `claim()` and the settled check in
 * `withWebAuthorityReadiness()`. Like `migration-journal.test.ts` this reads
 * generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0512_uts_web_authority_outbox_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const RETIRED_INDEX = 'uts_web_authority_outbox_retired_idx';
const READINESS_INDEX = 'uts_web_authority_outbox_readiness_idx';
const TABLE_KEY = 'web_uts_authority.uts_web_authority_outbox';
const TABLE_SQL = '"web_uts_authority"."uts_web_authority_outbox"';

const RETIRED_WHERE = `${TABLE_SQL}."stream" = 'organization' OR ${TABLE_SQL}."kind" IN ('membership', 'sso-organization')`;
const READINESS_WHERE = `NOT (${TABLE_SQL}."stream" = 'organization' OR ${TABLE_SQL}."kind" IN ('membership', 'sso-organization')) AND ${TABLE_SQL}."dead_reason" IS DISTINCT FROM 'credential_recovery_required'`;

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) throw new Error('index is missing a name');
    const where = index.config.where;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
            .indexConfig;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? dialect.sqlToQuery(where) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type OutboxRow = {
  operation_id: string;
  stream: string;
  kind: string;
  dead_reason: string | null;
};

function isRetired(row: OutboxRow): boolean {
  return (
    row.stream === 'organization' || row.kind === 'membership' || row.kind === 'sso-organization'
  );
}

function isReadinessBlocking(row: OutboxRow): boolean {
  return !isRetired(row) && row.dead_reason !== 'credential_recovery_required';
}

function hasIndex(indexes: Map<string, DeclaredIndex>, name: string, whereSql: string): boolean {
  const index = indexes.get(name);
  return (
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === whereSql &&
    index.columns.length === 1 &&
    index.columns[0]?.name === 'operation_id'
  );
}

/**
 * Deterministic structural work model. Without the partial indexes, both the
 * retired cleanup probe and the settled readiness probe scan every outbox row,
 * including retained credential-recovery dead rows. With the matching partial
 * indexes, each probe visits only its index predicate's rows plus one index
 * probe.
 */
function outboxWork(indexes: Map<string, DeclaredIndex>, rows: OutboxRow[]) {
  const retiredMatches = rows.filter(isRetired);
  const readinessMatches = rows.filter(isReadinessBlocking);
  const retiredIndexed = hasIndex(indexes, RETIRED_INDEX, RETIRED_WHERE);
  const readinessIndexed = hasIndex(indexes, READINESS_INDEX, READINESS_WHERE);

  const retiredWork = retiredIndexed ? retiredMatches.length + 1 : rows.length;
  const readinessWork = readinessIndexed ? readinessMatches.length + 1 : rows.length;

  return {
    retiredWork,
    readinessWork,
    totalWork: retiredWork + readinessWork,
    retiredIds: retiredMatches.map(row => row.operation_id),
    readinessBlockingIds: readinessMatches.map(row => row.operation_id),
  };
}

describe('uts_web_authority_outbox partial indexes', () => {
  it('declares both concurrent partial indexes on the claim and readiness predicates', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    expect(indexes.get(RETIRED_INDEX)).toEqual({
      columns: [{ name: 'operation_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: RETIRED_WHERE, params: [] },
    });
    expect(indexes.get(READINESS_INDEX)).toEqual({
      columns: [{ name: 'operation_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: { sql: READINESS_WHERE, params: [] },
    });
  });

  it('preserves the existing outbox columns, primary key, unique constraint, and due index', () => {
    const tableConfig = getTableConfig(schema.uts_web_authority_outbox);
    expect(tableConfig.columns.map(column => column.name)).toEqual([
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
    expect(tableConfig.columns.find(column => column.name === 'operation_id')?.primary).toBe(true);
    expect(tableConfig.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'uts_web_authority_outbox_stream_version',
    ]);

    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    expect(indexes.get('uts_web_authority_outbox_due_idx')).toEqual({
      columns: [
        { name: 'due_at', order: 'asc', nulls: 'last' },
        { name: 'operation_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: undefined,
      where: { sql: `${TABLE_SQL}."dead_reason" IS NULL`, params: [] },
    });
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(512);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0511_blocked_openai_identities');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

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
    expect(currentSnapshot.tables[TABLE_KEY]?.indexes[RETIRED_INDEX]).toEqual({
      name: RETIRED_INDEX,
      columns: [{ expression: 'operation_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: RETIRED_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables[TABLE_KEY]?.indexes[READINESS_INDEX]).toEqual({
      name: READINESS_INDEX,
      columns: [{ expression: 'operation_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: READINESS_WHERE,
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
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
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
      `CREATE INDEX CONCURRENTLY "${RETIRED_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE ${RETIRED_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${READINESS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${READINESS_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE ${READINESS_WHERE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"\."[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the production claim and readiness queries that use these indexes', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const drain = fs.readFileSync(
      path.join(root, 'packages/web-shared/src/lib/uts-bff/web-authority-drain.ts'),
      'utf-8'
    );
    expect(drain).toContain(
      "sql`(${sql.identifier(alias)}.stream = 'organization' OR ${sql.identifier(alias)}.kind IN ('membership', 'sso-organization'))`"
    );
    expect(drain).toContain("WHERE ${retiredWebAuthorityRow('retired')}");
    expect(drain).toContain('LIMIT ${WEB_AUTHORITY_BATCH_SIZE * 8}');

    const readiness = fs.readFileSync(
      path.join(root, 'packages/web-shared/src/lib/uts-bff/web-authority-readiness.ts'),
      'utf-8'
    );
    expect(readiness).toContain("WHERE NOT ${retiredWebAuthorityRow('q')}");
    expect(readiness).toContain(
      "AND q.dead_reason IS DISTINCT FROM 'credential_recovery_required'"
    );
  });

  it('skips retained dead rows while still detecting live, invalid_event, and retired rows', () => {
    const rows: OutboxRow[] = [];
    for (let index = 0; index < 10000; index++) {
      rows.push({
        operation_id: `retained-${index}`,
        stream: 'user',
        kind: 'email',
        dead_reason: 'credential_recovery_required',
      });
    }
    rows.push({
      operation_id: 'live',
      stream: 'user',
      kind: 'email',
      dead_reason: null,
    });
    rows.push({
      operation_id: 'invalid',
      stream: 'user',
      kind: 'email',
      dead_reason: 'invalid_event',
    });
    rows.push({
      operation_id: 'retired',
      stream: 'organization',
      kind: 'email',
      dead_reason: null,
    });

    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    const indexed = outboxWork(indexes, rows);
    const unindexed = outboxWork(new Map(), rows);

    expect(indexed.retiredIds).toEqual(['retired']);
    expect(indexed.readinessBlockingIds).toEqual(['live', 'invalid']);
    expect(indexed.retiredWork).toBe(2);
    expect(indexed.readinessWork).toBe(3);
    expect(indexed.totalWork).toBe(5);
    expect(indexed.totalWork).toBeLessThan(unindexed.totalWork / 1000);
    expect(unindexed.retiredWork).toBe(rows.length);
    expect(unindexed.readinessWork).toBe(rows.length);

    const settledRows = rows.filter(row => row.dead_reason === 'credential_recovery_required');
    expect(outboxWork(indexes, settledRows).readinessBlockingIds).toEqual([]);
  });
});
