/**
 * Guards the concurrent partial index on `organizations` that serves active
 * OSS sponsorship listing and streaming export ordered by `created_at DESC,
 * id DESC`. Reads schema definitions and generated migration files only, so it
 * runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_FILE = '0650_organizations_active_oss_sponsorship_created_at_id_index.sql';
const INDEX_NAME = 'IDX_organizations_active_oss_sponsorship_created_at_id';
const PREDICATE_SQL = `"organizations"."settings"->>'oss_sponsorship_tier' IS NOT NULL AND "organizations"."deleted_at" IS NULL`;
const PAGE_SIZE = 200;

type DeclaredColumn = {
  name: string;
  order: 'asc' | 'desc';
  nulls: 'first' | 'last';
};

type DeclaredIndex = {
  columns: DeclaredColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name ?? '',
        {
          columns: index.config.columns.map(column => {
            if ('indexConfig' in column) {
              const indexed = column as {
                name: string;
                indexConfig: { order?: 'asc' | 'desc'; nulls?: 'first' | 'last' };
              };
              return {
                name: indexed.name,
                order: indexed.indexConfig.order ?? 'asc',
                nulls: indexed.indexConfig.nulls ?? 'last',
              };
            }
            return {
              name: dialect.sqlToQuery(column as SQL).sql,
              order: 'asc',
              nulls: 'last',
            };
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as { sql: string; params: unknown[] }) : null,
        },
      ];
    })
  );
}

type OrganizationRow = {
  id: number;
  createdAt: number | null;
  active: boolean;
};

function compareDescNullsFirst(a: OrganizationRow, b: OrganizationRow): number {
  if (a.createdAt !== b.createdAt) {
    if (a.createdAt === null) return -1;
    if (b.createdAt === null) return 1;
    return b.createdAt - a.createdAt;
  }
  return b.id - a.id;
}

type ExportResult = { ids: number[]; work: number };

/**
 * Deterministic structural work model for exporting every page of active OSS
 * sponsorships. Without the matching partial index each keyset page scans all
 * organizations and sorts the active subset; with it each page reads the next
 * contiguous slice in index order.
 */
function runExport(rows: OrganizationRow[], indexed: boolean): ExportResult {
  const ids: number[] = [];
  let work = 0;
  let cursor: OrganizationRow | null = null;
  const activeCount = rows.filter(row => row.active).length;
  const pages = Math.ceil(activeCount / PAGE_SIZE);

  if (indexed) {
    work += activeCount;
    const indexOrder = rows.filter(row => row.active).sort(compareDescNullsFirst);
    for (let page = 0; page < pages; page++) {
      work += Math.ceil(Math.log2(activeCount + 1));
      const slice = indexOrder.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
      for (const row of slice) {
        work++;
        ids.push(row.id);
      }
    }
    return { ids, work };
  }

  for (let page = 0; page < pages; page++) {
    const matched: OrganizationRow[] = [];
    for (const row of rows) {
      work++;
      if (row.active) matched.push(row);
    }
    matched.sort((a, b) => {
      work++;
      return compareDescNullsFirst(a, b);
    });
    let pageRows = 0;
    let lastRow: OrganizationRow | null = null;
    for (const row of matched) {
      work++;
      if (cursor && compareDescNullsFirst(row, cursor) <= 0) {
        continue;
      }
      if (pageRows === PAGE_SIZE) break;
      pageRows++;
      lastRow = row;
      ids.push(row.id);
    }
    cursor = lastRow;
  }
  return { ids, work };
}

describe('organizations active OSS sponsorship created_at/id index', () => {
  it('declares the concurrent partial index with DESC NULLS FIRST ordering', () => {
    const indexes = indexDefinitions(schema.organizations);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'id', order: 'desc', nulls: 'first' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: PREDICATE_SQL, params: [] },
    });
  });

  it('ships a retry-safe concurrent migration for the declared index', () => {
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
    const statements = sql
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "organizations" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE ${PREDICATE_SQL};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
  });

  it('paginates in the same order with bounded per-page work', () => {
    const rows: OrganizationRow[] = [];
    for (let id = 0; id < 2000; id++) {
      rows.push({
        id,
        createdAt: id % 17 === 0 ? null : 1_700_000_000 + (id % 500),
        active: id % 5 === 0,
      });
    }

    const unindexed = runExport(rows, false);
    const indexed = runExport(rows, true);
    expect(unindexed.ids.length).toBeGreaterThan(PAGE_SIZE);
    expect(indexed.ids).toEqual(unindexed.ids);
    expect(new Set(indexed.ids).size).toBe(indexed.ids.length);
    expect(indexed.work * 2).toBeLessThanOrEqual(unindexed.work);
  });
});
