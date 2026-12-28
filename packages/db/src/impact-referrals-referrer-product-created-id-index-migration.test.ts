/**
 * Guards the concurrent composite index for the admin impact-referral
 * investigation keyset listing:
 * `IDX_impact_referrals_referrer_product_created_id` on
 * `impact_referrals ("referrer_user_id", "product", "created_at" DESC NULLS FIRST, "id" DESC NULLS FIRST)`.
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0613_impact_referrals_referrer_product_created_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const TABLE_NAME = 'impact_referrals';
const INDEX_NAME = 'IDX_impact_referrals_referrer_product_created_id';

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

type ReferralListRow = {
  referrer_user_id: string | null;
  product: string;
  created_at: string;
  id: string;
};

/**
 * Deterministic structural work model for `investigateReferrer`'s
 * `WHERE product = $1 AND referrer_user_id = $2 ORDER BY created_at DESC, id DESC LIMIT n`.
 * With the composite index, PostgreSQL descends directly to the matching
 * (referrer_user_id, product) prefix in descending (created_at, id) order and
 * reads only the page; without it, all rows for the referrer must be fetched,
 * filtered by product, and sorted before the limit applies.
 */
function listOrderingWork(
  indexes: Map<string, DeclaredIndex>,
  rows: ReferralListRow[],
  referrerId: string,
  product: string,
  limit: number
): { scanned: number; sorted: number; orderedDescending: boolean } {
  const index = indexes.get(INDEX_NAME);
  const orderedDescending =
    index?.concurrently === true &&
    index.where === null &&
    index.columns.length === 4 &&
    index.columns.every(
      (column, position) =>
        column.name === (['referrer_user_id', 'product', 'created_at', 'id'] as const)[position] &&
        (position < 2
          ? column.order === 'asc'
          : column.order === 'desc' && column.nulls === 'first')
    );
  if (orderedDescending) {
    const matching = rows.filter(
      row => row.referrer_user_id === referrerId && row.product === product
    );
    return { scanned: Math.min(limit, matching.length), sorted: 0, orderedDescending: true };
  }
  const referrerRows = rows.filter(row => row.referrer_user_id === referrerId);
  const matching = referrerRows.filter(row => row.product === product);
  return {
    scanned: referrerRows.length,
    sorted: matching.length,
    orderedDescending: false,
  };
}

describe('impact_referrals referrer product created_at id index', () => {
  it('declares the concurrent composite descending index', () => {
    const indexes = indexDefinitions(schema.impact_referrals);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'referrer_user_id', order: 'asc', nulls: 'last' },
        { name: 'product', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'id', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps existing impact_referrals indexes, constraints, and checks unchanged', () => {
    const indexes = indexDefinitions(schema.impact_referrals);
    expect([...indexes.keys()]).toEqual([
      'IDX_impact_referrals_referrer_user_id',
      'IDX_impact_referrals_source_touch_id',
      INDEX_NAME,
    ]);

    const config = getTableConfig(schema.impact_referrals);
    expect(config.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_impact_referrals_product_referee_user_id',
    ]);
    expect(config.uniqueConstraints.map(constraint => constraint.columns.map(c => c.name))).toEqual(
      [['product', 'referee_user_id']]
    );
    expect(config.foreignKeys.map(fk => fk.getName())).toEqual([
      'impact_referrals_referee_user_id_kilocode_users_id_fk',
      'impact_referrals_referrer_user_id_kilocode_users_id_fk',
      'impact_referrals_source_touch_id_impact_attribution_touches_id_fk',
    ]);
    expect(config.checks.map(check => check.name)).toEqual(['impact_referrals_product_check']);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(613);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0612_cloud_agent_code_review_attempts_created_at_index');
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
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'referrer_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'product', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
        { expression: 'id', isExpression: false, asc: false, nulls: 'first' },
      ],
      isUnique: false,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("referrer_user_id","product","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('pages referrer referrals without sorting unrelated rows when indexed', () => {
    const rows: ReferralListRow[] = Array.from({ length: 20_000 }, (_, index) => ({
      referrer_user_id: index % 100 === 0 ? 'referrer:target' : `referrer:${index % 500}`,
      product: index % 2 === 0 ? 'kiloclaw' : 'kilo_pass',
      created_at: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    }));
    const indexes = indexDefinitions(schema.impact_referrals);
    const indexed = listOrderingWork(indexes, rows, 'referrer:target', 'kiloclaw', 25);
    const unindexed = listOrderingWork(new Map(), rows, 'referrer:target', 'kiloclaw', 25);

    expect(indexed).toEqual({ scanned: 25, sorted: 0, orderedDescending: true });
    expect(unindexed.orderedDescending).toBe(false);
    expect(unindexed.scanned).toBeGreaterThan(indexed.scanned);
    expect(indexed.scanned).toBeLessThan(unindexed.scanned);
  });
});
