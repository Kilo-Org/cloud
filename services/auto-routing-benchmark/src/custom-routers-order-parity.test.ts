import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import {
  CANONICAL_POOL,
  FIXTURE_CONFIG,
  FIXTURE_SOURCE,
  POOL_PERMUTATIONS,
  ROUTE_A,
  fixtureContext,
  seedCustomTableFixture,
} from '../test/fixtures/custom-table-deployed-order';
import { assembleCustomRouterTable } from './custom-routers';

describe('custom router order parity (real migrated SQLite)', () => {
  let db: D1Database;

  beforeEach(() => {
    const sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    db = sqliteD1(sqlite);
    seedCustomTableFixture(sqlite);
  });

  it('gives a pool and its reversed entry order byte-identical tables and versions', async () => {
    const forward = await assembleCustomRouterTable(
      db,
      FIXTURE_CONFIG,
      fixtureContext(CANONICAL_POOL),
      FIXTURE_SOURCE
    );
    const reversed = await assembleCustomRouterTable(
      db,
      FIXTURE_CONFIG,
      fixtureContext([...CANONICAL_POOL].reverse()),
      FIXTURE_SOURCE
    );
    expect(reversed.table).not.toBeNull();
    expect(reversed.table?.version).toBe(forward.table?.version);
    expect(JSON.stringify(reversed.table)).toBe(JSON.stringify(forward.table));
  });

  it('keeps the database row order the deployed table published, not the pool order', async () => {
    const { table } = await assembleCustomRouterTable(
      db,
      FIXTURE_CONFIG,
      fixtureContext([...CANONICAL_POOL].reverse()),
      FIXTURE_SOURCE
    );
    // model_summaries primary key order: run, model, variant, route.
    expect(table?.routes[ROUTE_A]?.map(candidate => candidate.model)).toEqual([
      'vendor/aaa',
      'vendor/variants',
      'vendor/variants',
      'vendor/zzz',
    ]);
    expect(table?.routes[ROUTE_A]?.map(candidate => candidate.variant ?? null)).toEqual([
      null,
      'high',
      'low',
      null,
    ]);
    // Both variants tie on every ranking key, so the pair key decides: 'high' sorts first.
    expect(table?.effortByComplexity?.[ROUTE_A]?.['vendor/variants']).toEqual({
      low: 'high',
      medium: 'high',
      high: 'high',
    });
  });

  it('re-emits the same table for every permutation of the pool entries', async () => {
    const tables = await Promise.all(
      POOL_PERMUTATIONS.map(order =>
        assembleCustomRouterTable(db, FIXTURE_CONFIG, fixtureContext(order), FIXTURE_SOURCE)
      )
    );
    expect(tables[0]!.table).not.toBeNull();
    const baseline = JSON.stringify(tables[0]!.table);
    for (const { table } of tables) {
      expect(JSON.stringify(table)).toBe(baseline);
    }
  });
});
