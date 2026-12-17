/**
 * Guards the non-partial owner lookup indexes on `claude_billing_connections`:
 * `IDX_claude_billing_connections_kilo_user_id_organization_id` and
 * `IDX_claude_billing_connections_organization_id_kilo_user_id`. These serve
 * owner lookups that do not filter `status <> 'removed'` and therefore cannot
 * use the status-filtered partial unique indexes. Like
 * `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0500_claude_billing_connections_owner_lookup_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const KILO_USER_INDEX = 'IDX_claude_billing_connections_kilo_user_id_organization_id';
const ORGANIZATION_INDEX = 'IDX_claude_billing_connections_organization_id_kilo_user_id';

type WhereQuery = { sql: string; params: unknown[] };

type SyntheticConnection = {
  kilo_user_id: string | null;
  organization_id: string | null;
  status: string;
};

type OwnerLookup =
  | { kind: 'personal'; kilo_user_id: string }
  | { kind: 'organization'; organization_id: string }
  | { kind: 'user'; kilo_user_id: string }
  | { kind: 'org'; organization_id: string };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const indexName = index.config.name;
      if (!indexName) {
        throw new Error('Index is missing a name');
      }
      const where = index.config.where;
      return [
        indexName,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ] as const;
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function matchesDeclaredPredicate(whereSql: string | null, row: SyntheticConnection) {
  if (!whereSql) return true;
  return whereSql.split(' AND ').every(clause => {
    const trimmed = clause.trim();
    if (trimmed === '"claude_billing_connections"."organization_id" IS NULL') {
      return row.organization_id === null;
    }
    if (trimmed === '"claude_billing_connections"."organization_id" IS NOT NULL') {
      return row.organization_id !== null;
    }
    if (trimmed === '"claude_billing_connections"."kilo_user_id" IS NULL') {
      return row.kilo_user_id === null;
    }
    if (trimmed === '"claude_billing_connections"."kilo_user_id" IS NOT NULL') {
      return row.kilo_user_id !== null;
    }
    if (trimmed === '"claude_billing_connections"."status" <> \'removed\'') {
      return row.status !== 'removed';
    }
    throw new Error(`Unsupported index predicate clause: ${trimmed}`);
  });
}

function matchingRows(row: SyntheticConnection, lookup: OwnerLookup) {
  switch (lookup.kind) {
    case 'personal':
      return row.kilo_user_id === lookup.kilo_user_id && row.organization_id === null;
    case 'organization':
      return row.organization_id === lookup.organization_id && row.kilo_user_id === null;
    case 'user':
      return row.kilo_user_id === lookup.kilo_user_id;
    case 'org':
      return row.organization_id === lookup.organization_id;
  }
}

function scanWork(rows: SyntheticConnection[], lookup: OwnerLookup) {
  return {
    work: rows.length,
    matches: rows.filter(row => matchingRows(row, lookup)).length,
  };
}

function indexWork(
  index: { columns: string[]; where: WhereQuery | null },
  rows: SyntheticConnection[],
  lookup: OwnerLookup
) {
  const ownerColumn =
    lookup.kind === 'personal' || lookup.kind === 'user' ? 'kilo_user_id' : 'organization_id';
  const ownerValue =
    lookup.kind === 'personal' || lookup.kind === 'user'
      ? lookup.kilo_user_id
      : lookup.organization_id;
  if (index.columns[0] !== ownerColumn) {
    return null;
  }
  const indexedRows = rows
    .filter(row => matchesDeclaredPredicate(index.where?.sql ?? null, row))
    .filter(row => row[ownerColumn as keyof SyntheticConnection] === ownerValue);
  // A B-tree descent is O(log N); every matching key, including any second-column
  // residual check, is visited once.
  const work = Math.ceil(Math.log2(rows.length)) + indexedRows.length;
  return {
    work,
    matches: indexedRows.filter(row => matchingRows(row, lookup)).length,
  };
}

function choosePlan(
  indexes: Map<string, { columns: string[]; where: WhereQuery | null }>,
  rows: SyntheticConnection[],
  lookup: OwnerLookup
) {
  // Partials carry `status <> 'removed'` and cannot serve lookups that omit it,
  // so only non-partial indexes are candidates here.
  const candidates = [...indexes.values()]
    .filter(index => index.where === null)
    .map(index => indexWork(index, rows, lookup))
    .filter((result): result is { work: number; matches: number } => result !== null);
  if (candidates.length === 0) {
    return scanWork(rows, lookup);
  }
  return candidates.reduce((best, candidate) => (candidate.work < best.work ? candidate : best));
}

describe('claude billing connections owner lookup indexes', () => {
  it('declares both non-partial concurrent owner lookup indexes in the schema', () => {
    const indexes = indexDefinitions(schema.claude_billing_connections);
    expect(indexes.get(KILO_USER_INDEX)).toEqual({
      columns: ['kilo_user_id', 'organization_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get(ORGANIZATION_INDEX)).toEqual({
      columns: ['organization_id', 'kilo_user_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps every existing constraint and partial unique index unchanged', () => {
    const config = getTableConfig(schema.claude_billing_connections);
    const indexes = indexDefinitions(schema.claude_billing_connections);
    expect([...indexes.keys()]).toEqual([
      'UQ_claude_billing_connections_personal',
      'UQ_claude_billing_connections_org_member',
      'UQ_claude_billing_connections_shared_services',
      KILO_USER_INDEX,
      ORGANIZATION_INDEX,
    ]);
    expect(indexes.get('UQ_claude_billing_connections_personal')).toEqual({
      columns: ['kilo_user_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: '"claude_billing_connections"."organization_id" IS NULL AND "claude_billing_connections"."status" <> \'removed\'',
        params: [],
      },
    });
    expect(indexes.get('UQ_claude_billing_connections_org_member')).toEqual({
      columns: ['kilo_user_id', 'organization_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: '"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."status" <> \'removed\'',
        params: [],
      },
    });
    expect(indexes.get('UQ_claude_billing_connections_shared_services')).toEqual({
      columns: ['organization_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: '"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."kilo_user_id" IS NULL AND "claude_billing_connections"."status" <> \'removed\'',
        params: [],
      },
    });
    expect(
      config.uniqueConstraints.map(constraint => ({
        name: constraint.name,
        columns: constraint.columns.map(column => column.name),
      }))
    ).toEqual([
      { name: 'UQ_claude_billing_connections_user_profile_id', columns: ['user_profile_id'] },
    ]);
    expect(config.checks.map(check => check.name)).toEqual([
      'claude_billing_connections_status_check',
      'claude_billing_connections_owner_check',
    ]);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(500);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0499_github_signing_kms');
    expect(entry.when).toBeGreaterThan(1797509253013);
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
    expect(previousSnapshot.id).toBe('515c06e8-d316-4570-b419-fc1871c9a85d');
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const indexes = currentSnapshot.tables['public.claude_billing_connections']?.indexes ?? {};
    expect(Object.keys(indexes)).toEqual([
      'UQ_claude_billing_connections_personal',
      'UQ_claude_billing_connections_org_member',
      'UQ_claude_billing_connections_shared_services',
      KILO_USER_INDEX,
      ORGANIZATION_INDEX,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${KILO_USER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${KILO_USER_INDEX}" ON "claude_billing_connections" USING btree ("kilo_user_id","organization_id");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORGANIZATION_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORGANIZATION_INDEX}" ON "claude_billing_connections" USING btree ("organization_id","kilo_user_id");`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/\b(?:CREATE|DROP)\s+(?:UNIQUE\s+)?INDEX\b/i);
    expect(withoutConcurrent).not.toMatch(/\bALTER\s+TABLE\b/i);
  });

  it('serves non-status-filtered owner lookups without scanning retired-only rows', () => {
    const indexes = indexDefinitions(schema.claude_billing_connections);
    const rows: SyntheticConnection[] = [
      { kilo_user_id: 'user-1', organization_id: null, status: 'removed' },
      { kilo_user_id: 'user-1', organization_id: null, status: 'active' },
      { kilo_user_id: 'user-1', organization_id: 'org-1', status: 'active' },
      { kilo_user_id: 'user-1', organization_id: 'org-1', status: 'removed' },
      { kilo_user_id: 'user-2', organization_id: 'org-1', status: 'active' },
      { kilo_user_id: null, organization_id: 'org-1', status: 'active' },
      { kilo_user_id: null, organization_id: 'org-2', status: 'removed' },
      { kilo_user_id: 'user-3', organization_id: null, status: 'active' },
    ];

    const lookups: OwnerLookup[] = [
      { kind: 'personal', kilo_user_id: 'user-1' },
      { kind: 'organization', organization_id: 'org-1' },
      { kind: 'user', kilo_user_id: 'user-1' },
      { kind: 'org', organization_id: 'org-1' },
    ];

    for (const lookup of lookups) {
      const before = scanWork(rows, lookup);
      const after = choosePlan(indexes, rows, lookup);
      expect(before.matches).toBeGreaterThanOrEqual(1);
      expect(after.matches).toBe(before.matches);
      expect(after.work).toBeLessThan(before.work);
    }

    // Personal and organization fallbacks visit only owner-matching index
    // entries rather than every row or every retired org-member row.
    const kiloTuple = indexes.get(KILO_USER_INDEX);
    const orgTuple = indexes.get(ORGANIZATION_INDEX);
    if (!kiloTuple || !orgTuple) throw new Error('missing owner lookup index');
    const descent = Math.ceil(Math.log2(rows.length));
    expect(indexWork(kiloTuple, rows, { kind: 'personal', kilo_user_id: 'user-1' })?.work).toBe(
      descent + 4
    );
    expect(
      indexWork(orgTuple, rows, { kind: 'organization', organization_id: 'org-1' })?.work
    ).toBe(descent + 4);
  });
});
