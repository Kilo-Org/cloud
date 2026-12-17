/**
 * Guards the concurrent partial cleanup and readiness indexes on
 * uts_web_authority.uts_web_authority_outbox. Like `migration-journal.test.ts`
 * this reads generated files, schema definitions, and query sources only, so it
 * runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0500_uts_web_authority_outbox_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const RETIRED_INDEX = 'uts_web_authority_outbox_retired_idx';
const READINESS_INDEX = 'uts_web_authority_outbox_readiness_idx';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      const query = where ? (dialect.sqlToQuery(where) as WhereQuery) : null;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: query
            ? {
                ...query,
                sql: query.sql.replaceAll(
                  '"web_uts_authority"."uts_web_authority_outbox".',
                  '"uts_web_authority_outbox".'
                ),
              }
            : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readWebSharedSource(relativePath: string): string {
  return fs.readFileSync(
    path.join(__dirname, '..', '..', 'web-shared', 'src', 'lib', 'uts-bff', relativePath),
    'utf-8'
  );
}

type OutboxRows = {
  retired: number;
  retiredRecovery: number;
  deadRecovery: number;
  deadInvalid: number;
  active: number;
};

/**
 * Deterministic model of the retired-row sweep in `claim()`. Its `WHERE`
 * disjunction cannot use the stream/version unique index or the live `due_idx`,
 * so only the partial retired index avoids reading every active user-stream
 * row. Rows matching the retired predicate are included regardless of
 * `dead_reason`.
 */
function retiredSweepWork(indexed: boolean, rows: OutboxRows, limit: number): number {
  const matching = rows.retired + rows.retiredRecovery;
  if (indexed) return Math.min(matching, limit);
  const total = matching + rows.deadRecovery + rows.deadInvalid + rows.active;
  return total + matching;
}

/**
 * Rows represented in the partial readiness index. Retired rows and
 * `credential_recovery_required` rows are excluded, while live rows and other
 * dead rows such as `invalid_event` are included.
 */
function readinessIndexEntries(rows: OutboxRows): number {
  return rows.deadInvalid + rows.active;
}

/**
 * Deterministic model of the readiness `EXISTS` subquery under the sender
 * fence. Without the matching partial index, PostgreSQL must scan the whole
 * relation. With it, the probe reads one index entry when a blocking row
 * exists and zero entries when the partial index is empty.
 */
function readinessScanWork(indexed: boolean, rows: OutboxRows): number {
  const total =
    rows.retired + rows.retiredRecovery + rows.deadRecovery + rows.deadInvalid + rows.active;
  if (indexed) return readinessIndexEntries(rows) > 0 ? 1 : 0;
  return total;
}

describe('uts_web_authority_outbox partial indexes', () => {
  it('declares the concurrent partial cleanup and readiness indexes in the schema', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);

    const retired = indexes.get(RETIRED_INDEX);
    expect(retired?.columns).toEqual(['operation_id']);
    expect(retired?.unique).toBe(false);
    expect(retired?.concurrently).toBe(true);
    expect(retired?.where).toEqual({
      sql: `"uts_web_authority_outbox"."stream" = 'organization' OR "uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')`,
      params: [],
    });

    const readiness = indexes.get(READINESS_INDEX);
    expect(readiness?.columns).toEqual(['operation_id']);
    expect(readiness?.unique).toBe(false);
    expect(readiness?.concurrently).toBe(true);
    expect(readiness?.where).toEqual({
      sql: `NOT ("uts_web_authority_outbox"."stream" = 'organization' OR "uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND "uts_web_authority_outbox"."dead_reason" IS DISTINCT FROM 'credential_recovery_required'`,
      params: [],
    });
  });

  it('keeps the existing primary key, unique constraint, and due index unchanged', () => {
    const tableConfig = getTableConfig(schema.uts_web_authority_outbox);
    expect(
      tableConfig.columns.filter(column => column.primary).map(column => column.name)
    ).toEqual(['operation_id']);
    expect(
      tableConfig.uniqueConstraints.map(constraint => ({
        name: constraint.name,
        columns: constraint.columns.map(column => column.name),
      }))
    ).toEqual([
      {
        name: 'uts_web_authority_outbox_stream_version',
        columns: ['stream', 'subject', 'source_version'],
      },
    ]);

    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    expect(indexes.get('uts_web_authority_outbox_due_idx')).toEqual({
      columns: ['due_at', 'operation_id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"uts_web_authority_outbox"."dead_reason" IS NULL`,
        params: [],
      },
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
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(500);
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
          indexes: Record<string, unknown>;
          uniqueConstraints: Record<string, unknown>;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const outbox = currentSnapshot.tables['web_uts_authority.uts_web_authority_outbox'];
    expect(Object.keys(outbox?.indexes ?? {})).toEqual(
      expect.arrayContaining([
        'uts_web_authority_outbox_due_idx',
        RETIRED_INDEX,
        READINESS_INDEX,
      ])
    );
    expect(Object.keys(outbox?.uniqueConstraints ?? {})).toEqual([
      'uts_web_authority_outbox_stream_version',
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
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${RETIRED_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${RETIRED_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE "web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization');`,
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${READINESS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${READINESS_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE NOT ("web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND "web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS DISTINCT FROM 'credential_recovery_required';`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('aligns both partial predicates with the drain and readiness queries', () => {
    const drainSource = readWebSharedSource('web-authority-drain.ts');
    expect(drainSource).toContain(
      `return sql\`(\${sql.identifier(alias)}.stream = 'organization' OR \${sql.identifier(alias)}.kind IN ('membership', 'sso-organization'))\`;`
    );
    expect(drainSource).toContain(
      `SELECT retired.operation_id FROM \${uts_web_authority_outbox} retired\n        WHERE \${retiredWebAuthorityRow('retired')}\n        LIMIT \${WEB_AUTHORITY_BATCH_SIZE * 8}`
    );

    const readinessSource = readWebSharedSource('web-authority-readiness.ts');
    expect(readinessSource).toContain(
      `SELECT 1 FROM \${uts_web_authority_outbox} q\n          WHERE NOT \${retiredWebAuthorityRow('q')}\n            AND q.dead_reason IS DISTINCT FROM 'credential_recovery_required'`
    );
  });

  it('reduces structural scan work for retired sweeps and readiness checks', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    const retired = indexes.get(RETIRED_INDEX);
    const readiness = indexes.get(READINESS_INDEX);
    const retiredIndexed =
      retired?.concurrently === true &&
      retired.columns.length === 1 &&
      retired.columns[0] === 'operation_id' &&
      retired.where?.sql ===
        `"uts_web_authority_outbox"."stream" = 'organization' OR "uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')`;
    const readinessIndexed =
      readiness?.concurrently === true &&
      readiness.columns.length === 1 &&
      readiness.columns[0] === 'operation_id' &&
      readiness.where?.sql ===
        `NOT ("uts_web_authority_outbox"."stream" = 'organization' OR "uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND "uts_web_authority_outbox"."dead_reason" IS DISTINCT FROM 'credential_recovery_required'`;

    expect(retiredIndexed).toBe(true);
    expect(readinessIndexed).toBe(true);

    const limit = 128;
    const rows: OutboxRows = {
      retired: 40,
      retiredRecovery: 10,
      deadRecovery: 50_000,
      deadInvalid: 25,
      active: 100_000,
    };

    const retiredIndexedWork = retiredSweepWork(retiredIndexed, rows, limit);
    const retiredUnindexedWork = retiredSweepWork(false, rows, limit);
    expect(retiredIndexedWork).toBe(50);
    expect(retiredIndexedWork).toBeLessThan(retiredUnindexedWork / 1000);

    const clearRows: OutboxRows = { ...rows, retired: 0, retiredRecovery: 0 };
    expect(retiredSweepWork(retiredIndexed, clearRows, limit)).toBe(0);
    expect(retiredSweepWork(false, clearRows, limit)).toBeGreaterThan(100_000);

    const only = (overrides: Partial<OutboxRows>): OutboxRows => ({
      retired: 0,
      retiredRecovery: 0,
      deadRecovery: 0,
      deadInvalid: 0,
      active: 0,
      ...overrides,
    });

    // Partial index membership matches the readiness predicate verbatim.
    expect(readinessIndexEntries(only({ retired: 1 }))).toBe(0);
    expect(readinessIndexEntries(only({ retiredRecovery: 1 }))).toBe(0);
    expect(readinessIndexEntries(only({ deadRecovery: 1 }))).toBe(0);
    expect(readinessIndexEntries(only({ deadInvalid: 1 }))).toBe(1);
    expect(readinessIndexEntries(only({ active: 1 }))).toBe(1);

    const readinessIndexedWork = readinessScanWork(readinessIndexed, rows);
    const readinessUnindexedWork = readinessScanWork(false, rows);
    expect(readinessIndexedWork).toBe(1);
    expect(readinessIndexedWork).toBeLessThan(readinessUnindexedWork / 1000);

    // Settled outbox: only retired and credential-recovery rows remain.
    const settledRows: OutboxRows = {
      ...rows,
      deadInvalid: 0,
      active: 0,
    };
    expect(readinessIndexEntries(settledRows)).toBe(0);
    expect(readinessScanWork(readinessIndexed, settledRows)).toBe(0);
    expect(readinessScanWork(false, settledRows)).toBe(50_050);

    // Non-recovery dead rows still block readiness, unlike dead due rows.
    const invalidEventRows: OutboxRows = {
      ...rows,
      deadInvalid: 1,
      active: 0,
    };
    expect(readinessIndexEntries(invalidEventRows)).toBe(1);
    expect(readinessScanWork(readinessIndexed, invalidEventRows)).toBe(1);
    expect(readinessScanWork(false, invalidEventRows)).toBe(50_051);
  });
});
