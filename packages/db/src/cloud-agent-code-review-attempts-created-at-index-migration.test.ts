/**
 * Guards the concurrent B-tree index on `cloud_agent_code_review_attempts`:
 * `idx_cloud_agent_code_review_attempts_created_at` on `(created_at)`.
 * Time-bounded all-attempts analytics queries filter this column with a
 * `[startDate, endDate)` range; without the index they sequentially scan the
 * table. Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0611_cloud_agent_code_review_attempts_created_at_index';
const INDEX_NAME = 'idx_cloud_agent_code_review_attempts_created_at';

type CreatedAtRow = { id: string; created_at: string };

/**
 * Deterministic structural work model for a time-bounded created_at range
 * query. With the btree index on `created_at`, a lower-bound binary search
 * lands at the first matching entry and the scan reads only matching rows.
 * Without it, the query scans every row in the table.
 */
function timeBoundedRangeScanWork(
  hasIndex: boolean,
  rows: readonly CreatedAtRow[],
  startIso: string,
  endIso: string
): { workCount: number; ids: string[] } {
  if (hasIndex) {
    const sorted = [...rows].sort((a, b) => a.created_at.localeCompare(b.created_at));
    let workCount = 0;
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      workCount++;
      const middle = (low + high) >>> 1;
      if (sorted[middle].created_at < startIso) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const matches: CreatedAtRow[] = [];
    for (let index = low; index < sorted.length; index++) {
      if (sorted[index].created_at >= endIso) break;
      workCount++;
      matches.push(sorted[index]);
    }
    return { workCount, ids: matches.map(row => row.id) };
  }

  const matches = rows.filter(row => row.created_at >= startIso && row.created_at < endIso);
  return { workCount: rows.length, ids: matches.map(row => row.id) };
}

describe('cloud_agent_code_review_attempts created_at index migration', () => {
  it('declares the non-unique concurrent btree index on created_at', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_code_review_attempts);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('keeps every existing index unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_code_review_attempts);
    expect([...indexes.keys()]).toEqual([
      'UQ_cloud_agent_code_review_attempts_review_attempt_number',
      'idx_cloud_agent_code_review_attempts_code_review_id',
      'idx_cloud_agent_code_review_attempts_retry_of_attempt_id',
      'idx_cloud_agent_code_review_attempts_session_id',
      'idx_cloud_agent_code_review_attempts_cli_session_id',
      'idx_cloud_agent_code_review_attempts_status',
      'idx_cloud_agent_code_review_attempts_retry_reason',
      INDEX_NAME,
    ]);
    expect(indexes.get('UQ_cloud_agent_code_review_attempts_review_attempt_number')).toEqual({
      columns: ['code_review_id', 'attempt_number'],
      unique: true,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_review_attempts_retry_of_attempt_id')).toEqual({
      columns: ['retry_of_attempt_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(611);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0610_code_indexing_manifest_manifest_agg_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(
      currentSnapshot.tables['public.cloud_agent_code_review_attempts']?.indexes[INDEX_NAME]
    ).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: 'created_at',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cloud_agent_code_review_attempts" USING btree ("created_at");`,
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

  it('scans only matching rows for a time-bounded created_at range query', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const rows: CreatedAtRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      id: `attempt-${index}`,
      created_at: new Date(base + index * 1000).toISOString(),
    })).reverse();
    const startIso = new Date(base + 20_000 * 1000).toISOString();
    const endIso = new Date(base + 20_050 * 1000).toISOString();

    const index = declaredIndexDefinitions(schema.cloud_agent_code_review_attempts).get(INDEX_NAME);
    const hasIndex =
      index?.concurrently === true &&
      index.unique === false &&
      index.method === 'btree' &&
      index.where === null &&
      index.columns.length === 1 &&
      index.columns[0] === 'created_at';

    const indexed = timeBoundedRangeScanWork(hasIndex, rows, startIso, endIso);
    const unindexed = timeBoundedRangeScanWork(false, rows, startIso, endIso);

    expect([...indexed.ids].sort()).toEqual([...unindexed.ids].sort());
    expect(indexed.ids).toHaveLength(50);
    expect(unindexed.workCount).toBe(rows.length);
    expect(indexed.workCount).toBeLessThan(unindexed.workCount / 100);
  });
});
