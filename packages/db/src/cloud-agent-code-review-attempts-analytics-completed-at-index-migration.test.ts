/**
 * Guards the concurrent partial index that backs the date-window enrollment
 * query for Code Reviewer analytics on cloud_agent_code_review_attempts.
 * Reads generated files and schema definitions only, so it runs without a
 * database.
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

const MIGRATION_TAG = '0610_cloud_agent_code_review_attempts_analytics_completed_at_index';
const INDEX_NAME = 'idx_cloud_agent_code_review_attempts_analytics_completed_at';
const INDEX_WHERE =
  '"cloud_agent_code_review_attempts"."status" = \'completed\' AND "cloud_agent_code_review_attempts"."analytics_enabled_at_dispatch" IS TRUE AND "cloud_agent_code_review_attempts"."completed_at" IS NOT NULL';

type AttemptRow = {
  id: string;
  code_review_id: string;
  attempt_number: number;
  status: string;
  analytics_enabled_at_dispatch: boolean | null;
  completed_at: string | null;
};

type ReviewRow = {
  id: string;
  status: string;
  platform: string;
  owned_by_organization_id: string | null;
};

type DeclaredIndexMap = ReturnType<typeof declaredIndexDefinitions>;

function matchesAnalyticsPartialPredicate(attempt: AttemptRow): boolean {
  return (
    attempt.status === 'completed' &&
    attempt.analytics_enabled_at_dispatch === true &&
    attempt.completed_at !== null
  );
}

function enrolledReviewWork(
  indexes: DeclaredIndexMap,
  reviews: ReviewRow[],
  attempts: AttemptRow[],
  query: {
    ownerId: string;
    platform: string;
    startDate: string;
    endDate: string;
  }
): number {
  const analyticsIndex = indexes.get(INDEX_NAME);
  const hasAnalyticsIndex =
    analyticsIndex?.concurrently === true &&
    analyticsIndex.where?.sql === INDEX_WHERE &&
    analyticsIndex.columns.join(',') === 'completed_at,code_review_id,attempt_number,id';

  if (!hasAnalyticsIndex) {
    // Without the partial index the query scans every completed review for the
    // tenant and platform across all history, then probes each review's latest
    // attempt before applying the date window.
    let work = 0;
    for (const review of reviews) {
      if (
        review.status !== 'completed' ||
        review.platform !== query.platform ||
        review.owned_by_organization_id !== query.ownerId
      ) {
        continue;
      }
      work += 2;
    }
    return work;
  }

  // With the partial index PostgreSQL range-scans only completed enrolled
  // attempts inside the date window, then probes the unique (code_review_id,
  // attempt_number) index for a newer attempt and joins the review by primary
  // key.
  let work = 0;
  for (const attempt of attempts) {
    if (!matchesAnalyticsPartialPredicate(attempt)) continue;
    const completedAt = attempt.completed_at;
    if (completedAt === null) continue;
    if (completedAt < query.startDate || completedAt >= query.endDate) continue;
    work += 3;
  }
  return work;
}

function buildRows(): { reviews: ReviewRow[]; attempts: AttemptRow[] } {
  const reviews: ReviewRow[] = [];
  const attempts: AttemptRow[] = [];
  const ownerId = 'org-1';

  for (let index = 0; index < 2000; index++) {
    const reviewId = `historical-review-${index}`;
    reviews.push({
      id: reviewId,
      status: 'completed',
      platform: 'github',
      owned_by_organization_id: ownerId,
    });
    attempts.push({
      id: `historical-attempt-${index}`,
      code_review_id: reviewId,
      attempt_number: 1,
      status: 'completed',
      analytics_enabled_at_dispatch: true,
      completed_at: '2024-06-01T00:00:00.000Z',
    });
  }

  for (let index = 0; index < 2; index++) {
    const reviewId = `window-review-${index}`;
    reviews.push({
      id: reviewId,
      status: 'completed',
      platform: 'github',
      owned_by_organization_id: ownerId,
    });
    attempts.push({
      id: `window-attempt-${index}`,
      code_review_id: reviewId,
      attempt_number: 1,
      status: 'completed',
      analytics_enabled_at_dispatch: true,
      completed_at: `2025-01-0${index + 1}T00:00:00.000Z`,
    });
  }

  return { reviews, attempts };
}

describe('cloud_agent_code_review_attempts analytics completion index migration', () => {
  it('declares the analytics completion partial index as concurrent', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_code_review_attempts);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['completed_at', 'code_review_id', 'attempt_number', 'id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: INDEX_WHERE, params: [] },
    });
    expect(Buffer.byteLength(INDEX_NAME, 'utf8')).toBeLessThanOrEqual(63);
  });

  it('preserves the existing cloud_agent_code_review_attempts indexes', () => {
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
    expect(indexes.get('idx_cloud_agent_code_review_attempts_code_review_id')).toEqual({
      columns: ['code_review_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
  });

  it('chains the journal and snapshot and has no pending schema diff', async () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(610);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    expect(previous).toMatchObject({
      idx: 609,
      tag: '0609_internal_read_proxy_revocations_pending_index',
    });
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = readSnapshot(previous.idx);
    const snapshot = readSnapshot(entry.idx);
    expect(snapshot.id).toBe('00000000-0000-4000-8000-000000000610');
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    const indexes = snapshot.tables['public.cloud_agent_code_review_attempts']?.indexes;
    expect(indexes?.[INDEX_NAME]).toMatchObject({
      name: INDEX_NAME,
      columns: [
        { expression: 'completed_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'code_review_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'attempt_number', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      concurrently: true,
      method: 'btree',
      where: INDEX_WHERE,
    });

    await expect(getPendingSchemaDiff()).resolves.toEqual([]);
  });

  it('builds the concurrent index retry-safely with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cloud_agent_code_review_attempts" USING btree ("completed_at","code_review_id","attempt_number","id") WHERE ${INDEX_WHERE};`,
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

  it('reduces structural enrollment work from full history to the date window', () => {
    const indexes = declaredIndexDefinitions(schema.cloud_agent_code_review_attempts);
    const { reviews, attempts } = buildRows();
    const query = {
      ownerId: 'org-1',
      platform: 'github',
      startDate: '2025-01-01T00:00:00.000Z',
      endDate: '2025-02-01T00:00:00.000Z',
    };

    const indexedWork = enrolledReviewWork(indexes, reviews, attempts, query);
    const legacyWork = enrolledReviewWork(new Map(), reviews, attempts, query);

    expect(indexedWork).toBe(6);
    expect(legacyWork).toBe(4004);
    expect(indexedWork * 100).toBeLessThan(legacyWork);
  });
});
