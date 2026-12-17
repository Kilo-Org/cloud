/**
 * Guards the two concurrent partial indexes added to
 * `web_uts_authority.uts_web_authority_outbox` for the retired-row cleanup
 * in `claim()` and the settled-outbox check in `withWebAuthorityReadiness()`.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0490_uts_web_authority_outbox_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const RETIRED_INDEX = 'uts_web_authority_outbox_retired_idx';
const READINESS_INDEX = 'uts_web_authority_outbox_readiness_idx';

const RETIRED_PREDICATE =
  `"web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR ` +
  `"web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')`;
const READINESS_PREDICATE =
  `NOT ("web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR ` +
  `"web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND ` +
  `"web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS DISTINCT FROM 'credential_recovery_required'`;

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

type SyntheticOutboxRow = {
  stream: string;
  kind: string;
  dead_reason: string | null;
};

function isRetired(row: SyntheticOutboxRow): boolean {
  return (
    row.stream === 'organization' || row.kind === 'membership' || row.kind === 'sso-organization'
  );
}

function matchesReadinessQuery(row: SyntheticOutboxRow): boolean {
  return !isRetired(row) && row.dead_reason !== 'credential_recovery_required';
}

/**
 * Deterministic stand-in for PostgreSQL's plan choice: an index can satisfy an
 * exact predicate using a partial predicate only when its predicate equals the
 * query predicate. Otherwise the planner scans every heap row.
 */
function planWork(
  indexes: ReturnType<typeof indexDefinitions>,
  queryPredicate: string,
  matches: (row: SyntheticOutboxRow) => boolean,
  rows: SyntheticOutboxRow[]
) {
  const matchingIndex = [...indexes.entries()].find(
    ([, index]) =>
      index.concurrently === true &&
      index.where?.sql === queryPredicate &&
      index.columns.length === 1 &&
      index.columns[0] === 'operation_id'
  );
  if (matchingIndex) {
    return {
      usedIndex: matchingIndex[0],
      rowsScanned: rows.filter(matches).length,
    };
  }
  return { usedIndex: null, rowsScanned: rows.length };
}

describe('uts_web_authority_outbox partial indexes', () => {
  it('declares both partial indexes as concurrent on operation_id', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);

    expect(indexes.get(RETIRED_INDEX)).toEqual({
      columns: ['operation_id'],
      unique: false,
      concurrently: true,
      where: { sql: RETIRED_PREDICATE, params: [] },
    });
    expect(indexes.get(READINESS_INDEX)).toEqual({
      columns: ['operation_id'],
      unique: false,
      concurrently: true,
      where: { sql: READINESS_PREDICATE, params: [] },
    });
  });

  it('keeps existing indexes, unique constraints, and primary key unchanged', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    expect([...indexes.keys()]).toEqual([
      'uts_web_authority_outbox_due_idx',
      RETIRED_INDEX,
      READINESS_INDEX,
    ]);
    expect(indexes.get('uts_web_authority_outbox_due_idx')).toEqual({
      columns: ['due_at', 'operation_id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS NULL`,
        params: [],
      },
    });

    const tableConfig = getTableConfig(schema.uts_web_authority_outbox);
    expect(tableConfig.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'uts_web_authority_outbox_stream_version',
    ]);
    expect(tableConfig.columns.find(column => column.primary)?.name).toBe('operation_id');
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(490);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0489_organization_seats_purchases_latest_status_index');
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
    const table = currentSnapshot.tables['web_uts_authority.uts_web_authority_outbox'];
    expect(Object.keys(table?.indexes ?? {})).toEqual([
      'uts_web_authority_outbox_due_idx',
      RETIRED_INDEX,
      READINESS_INDEX,
    ]);
    expect(table?.indexes[RETIRED_INDEX]).toEqual({
      name: RETIRED_INDEX,
      columns: [{ expression: 'operation_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where:
        `"web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR ` +
        `"web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(table?.indexes[READINESS_INDEX]).toEqual({
      name: READINESS_INDEX,
      columns: [{ expression: 'operation_id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where:
        `NOT ("web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR ` +
        `"web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND ` +
        `"web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS DISTINCT FROM 'credential_recovery_required'`,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${RETIRED_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${RETIRED_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE "web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization');`,
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${READINESS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${READINESS_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE NOT ("web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR "web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND "web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS DISTINCT FROM 'credential_recovery_required';`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"(?:\."[^"]+")?/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('matches the indexed predicates to the drain and readiness queries', () => {
    const drain = readWebSharedSource('web-authority-drain.ts');
    expect(drain).toContain(
      `return sql\`(\${sql.identifier(alias)}.stream = 'organization' OR \${sql.identifier(alias)}.kind IN ('membership', 'sso-organization'))\`;`
    );
    expect(drain).toContain("WHERE ${retiredWebAuthorityRow('retired')}");
    const readiness = readWebSharedSource('web-authority-readiness.ts');
    expect(readiness).toContain("WHERE NOT ${retiredWebAuthorityRow('q')}");
    expect(readiness).toContain(
      "AND q.dead_reason IS DISTINCT FROM 'credential_recovery_required'"
    );
  });

  it('reduces retired cleanup and readiness checks to index work instead of a full scan', () => {
    const rows: SyntheticOutboxRow[] = [];
    for (let index = 0; index < 1000; index++) {
      rows.push({ stream: 'user', kind: 'email', dead_reason: 'credential_recovery_required' });
    }
    for (let index = 0; index < 100; index++) {
      rows.push({
        stream: index % 2 === 0 ? 'organization' : 'user',
        kind: index % 2 === 0 ? 'email' : index % 4 === 1 ? 'membership' : 'sso-organization',
        dead_reason: index % 3 === 0 ? 'credential_recovery_required' : null,
      });
    }
    for (let index = 0; index < 3; index++) {
      rows.push({ stream: 'user', kind: 'email', dead_reason: 'invalid_event' });
    }
    for (let index = 0; index < 5; index++) {
      rows.push({ stream: 'user', kind: 'email', dead_reason: null });
    }

    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    expect(rows).toHaveLength(1108);

    expect(planWork(indexes, RETIRED_PREDICATE, isRetired, rows)).toEqual({
      usedIndex: RETIRED_INDEX,
      rowsScanned: 100,
    });
    expect(planWork(indexes, READINESS_PREDICATE, matchesReadinessQuery, rows)).toEqual({
      usedIndex: READINESS_INDEX,
      rowsScanned: 8,
    });

    const withoutPartialIndexes = new Map(
      [...indexes.entries()].filter(([, index]) => index.where?.sql !== RETIRED_PREDICATE)
    );
    expect(planWork(withoutPartialIndexes, RETIRED_PREDICATE, isRetired, rows).rowsScanned).toBe(
      rows.length
    );
    const withoutReadinessIndex = new Map(
      [...indexes.entries()].filter(([, index]) => index.where?.sql !== READINESS_PREDICATE)
    );
    expect(
      planWork(withoutReadinessIndex, READINESS_PREDICATE, matchesReadinessQuery, rows).rowsScanned
    ).toBe(rows.length);
  });
});
