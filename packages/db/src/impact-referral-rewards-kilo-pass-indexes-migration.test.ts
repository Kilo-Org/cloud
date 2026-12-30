/**
 * Guards the two concurrent partial B-tree indexes on
 * `impact_referral_rewards`:
 * - `IDX_impact_referral_rewards_kilo_pass_expirable` on
 *   `(product, reward_kind, status, expires_at)` for
 *   `expirePendingKiloPassReferralRewards`.
 * - `IDX_impact_referral_rewards_kilo_pass_redeemable_order` on
 *   `(earned_at, created_at)` for
 *   `queueMissingImpactAdvocateRewardRedemptions`.
 * Like `migration-journal.test.ts` this reads generated files and schema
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

const MIGRATION_TAG = '0613_impact_referral_rewards_kilo_pass_indexes';
const TABLE_NAME = 'impact_referral_rewards';
const PREVIOUS_TAG = '0612_cloud_agent_code_review_attempts_created_at_index';
const PREVIOUS_WHEN = 1798465464954;
const PREVIOUS_ID = '00000000-0000-4000-8000-000000000612';
const SNAPSHOT_ID = '00000000-0000-4000-8000-000000000613';

const EXPIRABLE_INDEX = 'IDX_impact_referral_rewards_kilo_pass_expirable';
const REDEEMABLE_INDEX = 'IDX_impact_referral_rewards_kilo_pass_redeemable_order';

const EXPIRABLE_PREDICATE =
  '"impact_referral_rewards"."status" IN (\'pending\', \'earned\') AND ' +
  '"impact_referral_rewards"."applied_at" IS NULL AND ' +
  '"impact_referral_rewards"."consumed_kilo_pass_issuance_id" IS NULL AND ' +
  '"impact_referral_rewards"."expires_at" IS NOT NULL';
const REDEEMABLE_PREDICATE =
  '"impact_referral_rewards"."product" = \'kilo_pass\' AND ' +
  '"impact_referral_rewards"."reward_kind" = \'kilo_pass_bonus\' AND ' +
  "\"impact_referral_rewards\".\"status\" IN ('pending', 'earned', 'applied') AND " +
  '"impact_referral_rewards"."reward_amount_usd" > 0';

type RewardRow = {
  product: 'kiloclaw' | 'kilo_pass';
  reward_kind: 'kiloclaw_free_month' | 'kilo_pass_bonus';
  status:
    | 'pending'
    | 'earned'
    | 'applied'
    | 'reversed'
    | 'expired'
    | 'canceled'
    | 'review_required';
  applied_at: string | null;
  consumed_kilo_pass_issuance_id: string | null;
  expires_at: string | null;
  reward_amount_usd: number | null;
  earned_at: string;
  created_at: string;
};

/**
 * Deterministic structural work model for the two recurring Kilo Pass jobs.
 * A matching partial index visits only rows satisfying the job predicate;
 * without it the broad table or status-only scan visits every row.
 */
function expirableWork(
  indexes: ReturnType<typeof declaredIndexDefinitions>,
  rows: RewardRow[],
  now: string
): { scanned: number; expirable: number } {
  const index = indexes.get(EXPIRABLE_INDEX);
  const indexed =
    index?.concurrently === true &&
    index.where?.sql === EXPIRABLE_PREDICATE &&
    index.columns.join(',') === 'product,reward_kind,status,expires_at';
  const expirableRows = rows.filter(
    row =>
      row.product === 'kilo_pass' &&
      row.reward_kind === 'kilo_pass_bonus' &&
      (row.status === 'pending' || row.status === 'earned') &&
      row.applied_at === null &&
      row.consumed_kilo_pass_issuance_id === null &&
      row.expires_at !== null &&
      row.expires_at <= now
  );
  return { scanned: indexed ? expirableRows.length : rows.length, expirable: expirableRows.length };
}

function redeemableWork(
  indexes: ReturnType<typeof declaredIndexDefinitions>,
  rows: RewardRow[]
): { scanned: number; redeemable: number; orderedByEarnedAtAndCreatedAt: boolean } {
  const index = indexes.get(REDEEMABLE_INDEX);
  const indexed =
    index?.concurrently === true &&
    index.where?.sql === REDEEMABLE_PREDICATE &&
    index.columns.join(',') === 'earned_at,created_at';
  const redeemableRows = rows.filter(
    row =>
      row.product === 'kilo_pass' &&
      row.reward_kind === 'kilo_pass_bonus' &&
      (row.status === 'pending' || row.status === 'earned' || row.status === 'applied') &&
      (row.reward_amount_usd ?? 0) > 0
  );
  return {
    scanned: indexed ? redeemableRows.length : rows.length,
    redeemable: redeemableRows.length,
    orderedByEarnedAtAndCreatedAt: indexed,
  };
}

describe('impact_referral_rewards Kilo Pass indexes migration', () => {
  it('declares both concurrent partial btree indexes', () => {
    const indexes = declaredIndexDefinitions(schema.impact_referral_rewards);
    expect(indexes.get(EXPIRABLE_INDEX)).toEqual({
      columns: ['product', 'reward_kind', 'status', 'expires_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: EXPIRABLE_PREDICATE, params: [] },
    });
    expect(indexes.get(REDEEMABLE_INDEX)).toEqual({
      columns: ['earned_at', 'created_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: REDEEMABLE_PREDICATE, params: [] },
    });
  });

  it('keeps existing indexes unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.impact_referral_rewards);
    expect(indexes.get('IDX_impact_referral_rewards_beneficiary_user_id')).toEqual({
      columns: ['beneficiary_user_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_impact_referral_rewards_status')).toEqual({
      columns: ['status'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
  });

  it('links the snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(613);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<unknown>(previous.idx);
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[EXPIRABLE_INDEX]
    ).toBeUndefined();
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[REDEEMABLE_INDEX]
    ).toBeUndefined();
    expect(previousSnapshot.id).toBe(PREVIOUS_ID);

    const currentSnapshot = readSnapshot<{
      name: string;
      columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
      isUnique: boolean;
      where?: string;
      concurrently: boolean;
      method: string;
      with: Record<string, unknown>;
    }>(entry.idx);
    expect(currentSnapshot.id).toBe(SNAPSHOT_ID);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[EXPIRABLE_INDEX]).toEqual({
      name: EXPIRABLE_INDEX,
      columns: [
        { expression: 'product', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'reward_kind', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'status', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'expires_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: EXPIRABLE_PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[REDEEMABLE_INDEX]).toEqual({
      name: REDEEMABLE_INDEX,
      columns: [
        { expression: 'earned_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: REDEEMABLE_PREDICATE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(
      currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes['IDX_impact_referral_rewards_status']
    ).toBeDefined();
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${EXPIRABLE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${EXPIRABLE_INDEX}" ON "${TABLE_NAME}" USING btree ("product","reward_kind","status","expires_at") WHERE ${EXPIRABLE_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${REDEEMABLE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${REDEEMABLE_INDEX}" ON "${TABLE_NAME}" USING btree ("earned_at","created_at") WHERE ${REDEEMABLE_PREDICATE};`,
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

  it('scans only matching Kilo Pass rows in index order', () => {
    const rows: RewardRow[] = [
      ...Array.from({ length: 20 }, (_, index) => ({
        product: 'kiloclaw' as const,
        reward_kind: 'kiloclaw_free_month' as const,
        status: 'pending' as const,
        applied_at: null,
        consumed_kilo_pass_issuance_id: null,
        expires_at: null,
        reward_amount_usd: 10,
        earned_at: '2026-01-01T00:00:00.000Z',
        created_at: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
      })),
      {
        product: 'kilo_pass',
        reward_kind: 'kilo_pass_bonus',
        status: 'pending',
        applied_at: null,
        consumed_kilo_pass_issuance_id: null,
        expires_at: '2026-02-01T00:00:00.000Z',
        reward_amount_usd: 5,
        earned_at: '2026-01-05T00:00:00.000Z',
        created_at: '2026-01-05T00:00:00.000Z',
      },
      {
        product: 'kilo_pass',
        reward_kind: 'kilo_pass_bonus',
        status: 'earned',
        applied_at: null,
        consumed_kilo_pass_issuance_id: '00000000-0000-4000-8000-000000000101',
        expires_at: '2026-02-01T00:00:00.000Z',
        reward_amount_usd: 5,
        earned_at: '2026-01-06T00:00:00.000Z',
        created_at: '2026-01-06T00:00:00.000Z',
      },
      {
        product: 'kilo_pass',
        reward_kind: 'kilo_pass_bonus',
        status: 'applied',
        applied_at: '2026-01-07T00:00:00.000Z',
        consumed_kilo_pass_issuance_id: '00000000-0000-4000-8000-000000000102',
        expires_at: '2026-02-01T00:00:00.000Z',
        reward_amount_usd: 5,
        earned_at: '2026-01-07T00:00:00.000Z',
        created_at: '2026-01-07T00:00:00.000Z',
      },
      ...(['expired', 'canceled', 'reversed'] as const).map(status => ({
        product: 'kilo_pass' as const,
        reward_kind: 'kilo_pass_bonus' as const,
        status,
        applied_at: null,
        consumed_kilo_pass_issuance_id: null,
        expires_at: '2026-02-01T00:00:00.000Z',
        reward_amount_usd: 5,
        earned_at: '2026-01-08T00:00:00.000Z',
        created_at: '2026-01-08T00:00:00.000Z',
      })),
    ];

    const indexes = declaredIndexDefinitions(schema.impact_referral_rewards);
    expect(expirableWork(indexes, rows, '2026-02-02T00:00:00.000Z')).toEqual({
      scanned: 1,
      expirable: 1,
    });
    expect(expirableWork(new Map(), rows, '2026-02-02T00:00:00.000Z')).toEqual({
      scanned: rows.length,
      expirable: 1,
    });
    expect(redeemableWork(indexes, rows)).toEqual({
      scanned: 3,
      redeemable: 3,
      orderedByEarnedAtAndCreatedAt: true,
    });
    expect(redeemableWork(new Map(), rows)).toEqual({
      scanned: rows.length,
      redeemable: 3,
      orderedByEarnedAtAndCreatedAt: false,
    });
  });
});
