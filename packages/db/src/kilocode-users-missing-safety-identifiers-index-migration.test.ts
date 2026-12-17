/**
 * Guards the concurrent partial index for finding users with missing safety
 * identifiers: `IDX_kilocode_users_missing_safety_identifiers` on
 * `kilocode_users (id)` where any of the three safety-identifier columns is
 * NULL. Like `migration-journal.test.ts` this reads the generated files and
 * schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0496_kilocode_users_missing_safety_identifiers_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_kilocode_users_missing_safety_identifiers';
const SAFETY_COLUMNS = [
  'openrouter_upstream_safety_identifier',
  'openrouter_downstream_safety_identifier',
  'vercel_downstream_safety_identifier',
] as const;
const EXPECTED_PREDICATE =
  '"kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL';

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
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SafetyIdentifierRow = {
  id: string;
  openrouter_upstream_safety_identifier: string | null;
  openrouter_downstream_safety_identifier: string | null;
  vercel_downstream_safety_identifier: string | null;
};

type IndexDefinition = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

type QueryPlan = {
  strategy: 'index-only' | 'sequential';
  indexEntries: number;
  rowsInspected: number;
};

function hasMissingSafetyIdentifier(row: SafetyIdentifierRow): boolean {
  return SAFETY_COLUMNS.some(column => row[column] === null);
}

/**
 * A partial index on `(id)` serves both the count query and the batched `id`
 * lookup only when its predicate matches the backfill predicate. Otherwise
 * PostgreSQL scans the whole table, even when every user is already populated.
 */
function usableSafetyIdentifierIndex(
  index: IndexDefinition | undefined
): IndexDefinition | undefined {
  if (!index || index.columns.length !== 1 || index.columns[0] !== 'id') return undefined;
  if (index.where !== EXPECTED_PREDICATE) return undefined;
  return index;
}

function planMissingSafetyIdentifierCount(
  index: IndexDefinition | undefined,
  rows: SafetyIdentifierRow[]
): QueryPlan {
  const usable = usableSafetyIdentifierIndex(index);
  if (!usable) {
    return {
      strategy: 'sequential',
      indexEntries: usableSafetyIdentifierEntries(index, rows),
      rowsInspected: rows.length,
    };
  }
  const entries = usableSafetyIdentifierEntries(usable, rows);
  // `count(*)` with no selected heap columns can be answered from the partial
  // index alone, visiting only entries that match the predicate.
  return {
    strategy: 'index-only',
    indexEntries: entries,
    rowsInspected: entries,
  };
}

function planMissingSafetyIdentifierBatch(
  index: IndexDefinition | undefined,
  rows: SafetyIdentifierRow[],
  limit = 1000
): QueryPlan {
  const usable = usableSafetyIdentifierIndex(index);
  if (!usable) {
    return {
      strategy: 'sequential',
      indexEntries: usableSafetyIdentifierEntries(index, rows),
      rowsInspected: rows.length,
    };
  }
  const entries = usableSafetyIdentifierEntries(usable, rows);
  return {
    strategy: 'index-only',
    indexEntries: entries,
    rowsInspected: Math.min(entries, limit),
  };
}

function usableSafetyIdentifierEntries(
  index: IndexDefinition | undefined,
  rows: SafetyIdentifierRow[]
): number {
  if (!usableSafetyIdentifierIndex(index)) return 0;
  return rows.filter(hasMissingSafetyIdentifier).length;
}

describe('kilocode users missing safety identifiers index', () => {
  it('declares the concurrent partial index and preserves every existing index and check', () => {
    const indexes = indexDefinitions(schema.kilocode_users);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['id'],
      unique: false,
      concurrently: true,
      where: EXPECTED_PREDICATE,
    });

    expect([...indexes.keys()]).toEqual([
      'UQ_kilocode_users_user_numeric_id',
      'IDX_kilocode_users_anthropic_user_profile_id',
      'IDX_kilocode_users_signup_ip_created_at',
      'IDX_kilocode_users_next_credit_expiration_at',
      'IDX_kilocode_users_blocked_at',
      'IDX_kilocode_users_blocked_by_kilo_user_id',
      'IDX_kilocode_users_external_id',
      'UQ_kilocode_users_openrouter_upstream_safety_identifier',
      'UQ_kilocode_users_openrouter_downstream_safety_identifier',
      'UQ_kilocode_users_vercel_downstream_safety_identifier',
      INDEX_NAME,
      'IDX_kilocode_users_normalized_email',
      'IDX_kilocode_users_lower_google_user_email',
      'IDX_kilocode_users_email_domain',
      'IDX_kilocode_users_stripe_customer_id',
    ]);

    expect(indexes.get('UQ_kilocode_users_openrouter_upstream_safety_identifier')).toEqual({
      columns: ['openrouter_upstream_safety_identifier'],
      unique: true,
      concurrently: undefined,
      where: '"kilocode_users"."openrouter_upstream_safety_identifier" IS NOT NULL',
    });
    expect(indexes.get('UQ_kilocode_users_openrouter_downstream_safety_identifier')).toEqual({
      columns: ['openrouter_downstream_safety_identifier'],
      unique: true,
      concurrently: true,
      where: '"kilocode_users"."openrouter_downstream_safety_identifier" IS NOT NULL',
    });
    expect(indexes.get('UQ_kilocode_users_vercel_downstream_safety_identifier')).toEqual({
      columns: ['vercel_downstream_safety_identifier'],
      unique: true,
      concurrently: undefined,
      where: '"kilocode_users"."vercel_downstream_safety_identifier" IS NOT NULL',
    });

    const checks = getTableConfig(schema.kilocode_users).checks.map(check => check.name);
    expect(checks).toEqual([
      'blocked_reason_not_empty',
      'kilocode_users_is_super_admin_requires_admin_check',
      'kilocode_users_can_view_sessions_requires_admin_check',
      'kilocode_users_can_manage_credits_requires_admin_check',
      'kilocode_users_can_export_api_request_logs_requires_admin_check',
    ]);
  });

  it('matches the safety-identifier backfill predicate', () => {
    const backfillSource = fs.readFileSync(
      path.join(__dirname, '../../../apps/web/src/lib/backfills/safety-identifiers.ts'),
      'utf-8'
    );
    const candidateColumns = [
      ...backfillSource.matchAll(/isNull\(kilocode_users\.([a-z_]+)\)/g),
    ].map(match => match[1]);
    expect(candidateColumns).toEqual([...SAFETY_COLUMNS]);

    const predicateColumns = [
      ...EXPECTED_PREDICATE.matchAll(/"kilocode_users"\."([a-z_]+)" IS NULL/g),
    ].map(match => match[1]);
    expect(predicateColumns).toEqual(candidateColumns);
  });

  it('links the generated snapshot to the previous migration and only adds the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(496);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0495_web_session_revoked_sessions_kilo_user_id_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    type KilocodeUsersSnapshot = {
      indexes: Record<string, unknown>;
      checkConstraints: Record<string, unknown>;
    };
    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string; tables: Record<string, KilocodeUsersSnapshot> };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as { prevId: string; tables: Record<string, KilocodeUsersSnapshot> };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const currentUser = currentSnapshot.tables['public.kilocode_users'];
    const previousUser = previousSnapshot.tables['public.kilocode_users'];
    if (!currentUser || !previousUser) throw new Error('missing kilocode_users snapshot');
    const { [INDEX_NAME]: addedIndex, ...existingIndexes } = currentUser.indexes;
    expect(addedIndex).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'id', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: EXPECTED_PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(existingIndexes).toEqual(previousUser.indexes);
    expect(currentUser.checkConstraints).toEqual(previousUser.checkConstraints);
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "kilocode_users" USING btree ("id") WHERE ${EXPECTED_PREDICATE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('uses zero index entries and no full-table scans in steady state', () => {
    const rows: SafetyIdentifierRow[] = [];
    for (let user = 0; user < 5000; user++) {
      const id = `user-${user}`;
      rows.push({
        id,
        openrouter_upstream_safety_identifier: `upstream-${id}`,
        openrouter_downstream_safety_identifier: `downstream-${id}`,
        vercel_downstream_safety_identifier: `vercel-${id}`,
      });
    }

    const indexes = indexDefinitions(schema.kilocode_users);
    const partialIndex = indexes.get(INDEX_NAME);
    const countPlan = planMissingSafetyIdentifierCount(partialIndex, rows);
    const batchPlan = planMissingSafetyIdentifierBatch(partialIndex, rows);
    const sequentialPlan = planMissingSafetyIdentifierCount(undefined, rows);

    expect(countPlan).toEqual({
      strategy: 'index-only',
      indexEntries: 0,
      rowsInspected: 0,
    });
    expect(batchPlan).toEqual({
      strategy: 'index-only',
      indexEntries: 0,
      rowsInspected: 0,
    });
    expect(sequentialPlan).toEqual({
      strategy: 'sequential',
      indexEntries: 0,
      rowsInspected: rows.length,
    });
    expect(countPlan.rowsInspected + batchPlan.rowsInspected).toBeLessThan(
      sequentialPlan.rowsInspected
    );

    // With missing rows the index still stores exactly the rows the backfill
    // predicate selects.
    const partiallyPopulated = rows.map((row, index) =>
      index === 7 || index === 4999
        ? {
            ...row,
            openrouter_downstream_safety_identifier: null,
          }
        : row
    );
    expect(usableSafetyIdentifierEntries(partialIndex, partiallyPopulated)).toBe(2);
    expect(planMissingSafetyIdentifierCount(partialIndex, partiallyPopulated)).toEqual({
      strategy: 'index-only',
      indexEntries: 2,
      rowsInspected: 2,
    });
    expect(planMissingSafetyIdentifierBatch(partialIndex, partiallyPopulated)).toEqual({
      strategy: 'index-only',
      indexEntries: 2,
      rowsInspected: 2,
    });
  });
});
