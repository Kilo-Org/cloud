/**
 * Repair tool for reconciling an organization's denormalized balance columns with the ledger.
 *
 * Design choice: this intentionally preserves the user-visible balance (total_acquired - used)
 * and corrects the underlying columns to be internally consistent. When the recomputed
 * microdollars_used (from usage records) differs from the cached value, we adjust
 * total_microdollars_acquired to keep the balance unchanged. If that causes total_acquired
 * to diverge from the credit_transactions sum, we insert a corrective accounting_adjustment
 * transaction to reconcile the *ledger* to match the cached balance — not the other way around.
 *
 * This avoids surprising balance changes for users while still ensuring the org row and
 * credit transaction baselines are self-consistent.
 */
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  organizations,
  credit_transactions,
  microdollar_usage,
  exa_usage_log,
  enkrypt_usage_v2,
  compute_usage_charge,
  type Organization,
} from '@kilocode/db/schema';
import { eq, and, asc, gt, sql, type SQL } from 'drizzle-orm';
import { type Result, failureResult, successResult } from '@kilocode/web-shared/lib/maybe-result';
import { computeExpiration, ORGANIZATION_CREDIT_ACTOR } from '@kilocode/db/credit-expiration';
import { excludeOrganizationConsumptionTransactionsSql } from '@kilocode/worker-utils/organization-consumption';
import { applyBalanceRepair } from '@/lib/user/recompute-balances';

const PHASE2_BATCH_SIZE = 1000;

type Phase2CreditTransactionRow = {
  id: string;
  createdAt: string;
  expiry_date: string | null;
  amount_microdollars: number;
  original_baseline_microdollars_used: number | null;
  expiration_baseline_microdollars_used: number | null;
  description: string | null;
  is_free: boolean;
  consumed_microdollars: number;
  retired_microdollars: number;
  credit_source: string | null;
  source_transaction_id: string | null;
  paid_credit_policy: string | null;
};

type OrganizationBalanceUpdates = {
  org: Pick<
    Organization,
    'id' | 'updated_at' | 'microdollars_used' | 'total_microdollars_acquired'
  >;
  org_update: Pick<
    Organization,
    'microdollars_used' | 'total_microdollars_acquired' | 'microdollars_balance'
  >;
  accounting_error_mUsd: number;
  updatesForOriginalBaseline: { id: string; baseline: number; db: number | null }[];
  updatesForExpirationBaseline: { id: string; baseline: number; db: number | null }[];
};

export type OrganizationBalanceSnapshot = Pick<
  Organization,
  'id' | 'updated_at' | 'microdollars_used' | 'total_microdollars_acquired'
>;

export async function recomputeOrganizationBalances(args: {
  organizationId: string;
  organization?: OrganizationBalanceSnapshot & Pick<Organization, 'organization_numeric_id'>;
  dryRun?: boolean;
}): Promise<Result<OrganizationBalanceUpdates, string>> {
  const org =
    args.organization ??
    (await db.query.organizations.findFirst({
      where: eq(organizations.id, args.organizationId),
      columns: {
        id: true,
        organization_numeric_id: true,
        updated_at: true,
        microdollars_used: true,
        total_microdollars_acquired: true,
      },
    }));

  if (!org) return failureResult('Organization not found');

  const enkryptOrganizationNumericIdCondition =
    org.organization_numeric_id === null
      ? sql`false`
      : eq(enkrypt_usage_v2.organization_numeric_id, org.organization_numeric_id);
  const untrackedLotSql = sql`(${credit_transactions.credit_source} is null and ${credit_transactions.source_transaction_id} is null)`;

  // Phase 1: reduce the per-organization history to one row per table. The
  // steady-state path returns from these five queries alone.
  const [llmUsage, exaUsage, enkryptUsage, computeUsage, ledgerSummaryRows] = await Promise.all([
    db
      .select({
        total: sql<number>`coalesce(sum(${microdollar_usage.cost}), 0)::double precision`,
      })
      .from(microdollar_usage)
      .where(
        and(
          eq(microdollar_usage.organization_id, args.organizationId),
          gt(microdollar_usage.cost, 0)
        )
      ),

    // Per-request Exa charges for this org. Using the log instead of the
    // monthly aggregate so each charge is interleaved chronologically with LLM
    // usage — required for correct credit-expiration baselines.
    db
      .select({
        total: sql<number>`coalesce(sum(${exa_usage_log.cost_microdollars}), 0)::double precision`,
      })
      .from(exa_usage_log)
      .where(
        and(
          eq(exa_usage_log.organization_id, args.organizationId),
          eq(exa_usage_log.charged_to_balance, true),
          gt(exa_usage_log.cost_microdollars, 0)
        )
      ),

    db
      .select({
        total: sql<number>`coalesce(sum(${enkrypt_usage_v2.charged_microdollars}), 0)::double precision`,
      })
      .from(enkrypt_usage_v2)
      .where(
        and(enkryptOrganizationNumericIdCondition, gt(enkrypt_usage_v2.charged_microdollars, 0))
      ),

    db
      .select({
        total: sql<number>`coalesce(sum(${compute_usage_charge.amount_microdollars}), 0)::double precision`,
      })
      .from(compute_usage_charge)
      .where(
        and(
          eq(compute_usage_charge.organization_id, args.organizationId),
          gt(compute_usage_charge.amount_microdollars, 0)
        )
      ),

    db
      .select({
        // Kilo Pass consumption debits mirror usage already counted in microdollars_used and
        // never change total_microdollars_acquired, so they are not acquired credit. Positive
        // rows with the same category prefix remain acquired credit.
        acquiredSum: sql<number>`coalesce(sum(${credit_transactions.amount_microdollars}) filter (where ${credit_transactions.amount_microdollars} >= 0 or ${excludeOrganizationConsumptionTransactionsSql(credit_transactions.credit_category)}), 0)::double precision`,
        hasNormalizedLots: sql<boolean>`coalesce(bool_or((${credit_transactions.paid_credit_policy} is distinct from 'settlement') and (${credit_transactions.credit_category} is distinct from 'accounting_adjustment') and (coalesce(${credit_transactions.consumed_microdollars}, 0) > 0 or coalesce(${credit_transactions.retired_microdollars}, 0) > 0)), false)`,
        missingOriginalBaselineCount: sql<number>`(count(*) filter (where ${credit_transactions.original_baseline_microdollars_used} is null))::integer`,
        untrackedCount: sql<number>`(count(*) filter (where ${untrackedLotSql}))::integer`,
        positiveLotCount: sql<number>`(count(*) filter (where ${credit_transactions.amount_microdollars} > 0))::integer`,
        untrackedExpiringCount: sql<number>`(count(*) filter (where ${untrackedLotSql} and ${credit_transactions.expiry_date} is not null))::integer`,
        lastExpirationTimeMs: sql<
          number | null
        >`(extract(epoch from max(${credit_transactions.created_at}) filter (where ${credit_transactions.original_transaction_id} is not null)) * 1000)::double precision`,
      })
      .from(credit_transactions)
      .where(eq(credit_transactions.organization_id, args.organizationId)),
  ]);

  const orgSnapshot: OrganizationBalanceSnapshot = {
    id: org.id,
    updated_at: org.updated_at,
    microdollars_used: org.microdollars_used,
    total_microdollars_acquired: org.total_microdollars_acquired,
  };

  const totalUsage =
    Number(llmUsage[0]?.total ?? 0) +
    Number(exaUsage[0]?.total ?? 0) +
    Number(enkryptUsage[0]?.total ?? 0) +
    Number(computeUsage[0]?.total ?? 0);
  const ledgerSummary = ledgerSummaryRows[0];
  if (!ledgerSummary) return failureResult('Failed to summarize credit transactions');
  const acquiredSum = Number(ledgerSummary.acquiredSum);
  const hasNormalizedLots = ledgerSummary.hasNormalizedLots === true;
  const missingOriginalBaselineCount = Number(ledgerSummary.missingOriginalBaselineCount);
  const untrackedCount = Number(ledgerSummary.untrackedCount);
  const positiveLotCount = Number(ledgerSummary.positiveLotCount);
  const untrackedExpiringCount = Number(ledgerSummary.untrackedExpiringCount);
  const lastExpirationTime =
    ledgerSummary.lastExpirationTimeMs === null
      ? new Date(0)
      : new Date(Math.max(0, Number(ledgerSummary.lastExpirationTimeMs)));

  const needsBaselineReconstruction =
    missingOriginalBaselineCount > 0 || (!hasNormalizedLots && untrackedCount > 0);
  const needsExpirationReplay = !hasNormalizedLots && untrackedExpiringCount > 0;
  const usageDelta = totalUsage - org.microdollars_used;
  const needsShiftedExpirationUpdates = usageDelta !== 0 && positiveLotCount > 0;

  const updatesForOriginalBaseline: OrganizationBalanceUpdates['updatesForOriginalBaseline'] = [];
  const updatesForExpirationBaseline: OrganizationBalanceUpdates['updatesForExpirationBaseline'] =
    [];

  if (needsBaselineReconstruction || needsExpirationReplay || needsShiftedExpirationUpdates) {
    const isTracked = (row: Phase2CreditTransactionRow) =>
      row.credit_source !== null || row.source_transaction_id !== null;
    const needsOriginalBaseline = (row: Phase2CreditTransactionRow) =>
      hasNormalizedLots
        ? row.original_baseline_microdollars_used === null
        : row.original_baseline_microdollars_used === null || !isTracked(row);

    const neededConditions: SQL[] = [];
    if (needsBaselineReconstruction) {
      neededConditions.push(
        hasNormalizedLots
          ? sql`${credit_transactions.original_baseline_microdollars_used} is null`
          : sql`(${credit_transactions.original_baseline_microdollars_used} is null or ${untrackedLotSql})`
      );
    }
    if (needsExpirationReplay) {
      neededConditions.push(
        sql`(${credit_transactions.amount_microdollars} > 0 and ${credit_transactions.expiry_date} is not null)`
      );
    }
    if (needsShiftedExpirationUpdates) {
      neededConditions.push(
        hasNormalizedLots
          ? sql`${credit_transactions.amount_microdollars} > 0`
          : sql`(${credit_transactions.amount_microdollars} > 0 and (${credit_transactions.credit_source} is not null or ${credit_transactions.source_transaction_id} is not null or ${credit_transactions.expiry_date} is null))`
      );
    }
    const neededCondition = sql`(${sql.join(neededConditions, sql` or `)})`;

    const rows: Phase2CreditTransactionRow[] = [];
    let cursor: { createdAt: string; id: string } | null = null;
    for (;;) {
      const batchFilter: SQL = cursor
        ? sql`(${neededCondition} and (${credit_transactions.created_at} > ${cursor.createdAt}::timestamptz or (${credit_transactions.created_at} = ${cursor.createdAt}::timestamptz and ${credit_transactions.id} > ${cursor.id}::uuid)))`
        : neededCondition;
      const batch: Phase2CreditTransactionRow[] = await db
        .select({
          id: credit_transactions.id,
          createdAt: sql<string>`${credit_transactions.created_at}::text`,
          expiry_date: credit_transactions.expiry_date,
          amount_microdollars: credit_transactions.amount_microdollars,
          original_baseline_microdollars_used:
            credit_transactions.original_baseline_microdollars_used,
          expiration_baseline_microdollars_used:
            credit_transactions.expiration_baseline_microdollars_used,
          description: credit_transactions.description,
          is_free: credit_transactions.is_free,
          consumed_microdollars: credit_transactions.consumed_microdollars,
          retired_microdollars: credit_transactions.retired_microdollars,
          credit_source: credit_transactions.credit_source,
          source_transaction_id: credit_transactions.source_transaction_id,
          paid_credit_policy: credit_transactions.paid_credit_policy,
        })
        .from(credit_transactions)
        .where(and(eq(credit_transactions.organization_id, org.id), batchFilter))
        .orderBy(asc(credit_transactions.created_at), asc(credit_transactions.id))
        .limit(PHASE2_BATCH_SIZE);
      rows.push(...batch);
      if (batch.length < PHASE2_BATCH_SIZE) break;
      const last = batch[batch.length - 1];
      cursor = { createdAt: last.createdAt, id: last.id };
    }

    const cumulativeByBoundary = new Map<string, number>();
    if (needsBaselineReconstruction) {
      // Derive boundaries only from the repair rows whose baselines depend on cumulative
      // usage. Rows arrive in chronological order, so the Set preserves timestamp order.
      const boundarySet = new Set<string>();
      for (const row of rows) {
        const needsExpirationReplayBaseline =
          needsExpirationReplay &&
          row.amount_microdollars > 0 &&
          row.expiry_date !== null &&
          !isTracked(row);
        if (needsOriginalBaseline(row) || needsExpirationReplayBaseline) {
          boundarySet.add(row.createdAt);
        }
      }
      const boundaries = Array.from(boundarySet);
      if (boundaries.length > 0) {
        const fetchUsageBucketTotals = async (query: {
          table: SQL;
          valueColumn: SQL;
          predicate: SQL;
        }): Promise<Map<string, number>> => {
          const { rows: bucketRows } = await db.execute<{
            bucket: string | null;
            total: number | string;
          }>(sql`
            WITH bounds AS (
              SELECT ${sql.param(boundaries)}::timestamptz[] AS arr
            )
            SELECT
              bounds.arr[width_bucket(u.created_at, bounds.arr) + 1]::text AS bucket,
              coalesce(sum(${query.valueColumn}), 0)::double precision AS total
            FROM bounds
            CROSS JOIN ${query.table} u
            WHERE ${query.predicate}
              AND u.created_at < bounds.arr[cardinality(bounds.arr)]
            GROUP BY 1
          `);
          const totals = new Map<string, number>();
          for (const row of bucketRows) {
            if (row.bucket !== null) totals.set(row.bucket, Number(row.total));
          }
          return totals;
        };
        const enkryptBucketCondition =
          org.organization_numeric_id === null
            ? sql`false`
            : sql`u.organization_numeric_id = ${org.organization_numeric_id}`;

        const [llmBuckets, exaBuckets, enkryptBuckets, computeBuckets] = await Promise.all([
          fetchUsageBucketTotals({
            table: sql`${microdollar_usage}`,
            valueColumn: sql`u.cost`,
            predicate: sql`u.organization_id = ${org.id} AND u.cost > 0`,
          }),
          fetchUsageBucketTotals({
            table: sql`${exa_usage_log}`,
            valueColumn: sql`u.cost_microdollars`,
            predicate: sql`u.organization_id = ${org.id} AND u.charged_to_balance = true AND u.cost_microdollars > 0`,
          }),
          fetchUsageBucketTotals({
            table: sql`${enkrypt_usage_v2}`,
            valueColumn: sql`u.charged_microdollars`,
            predicate: sql`${enkryptBucketCondition} AND u.charged_microdollars > 0`,
          }),
          fetchUsageBucketTotals({
            table: sql`${compute_usage_charge}`,
            valueColumn: sql`u.amount_microdollars`,
            predicate: sql`u.organization_id = ${org.id} AND u.amount_microdollars > 0`,
          }),
        ]);

        const bucketTotals = new Map<string, number>();
        for (const buckets of [llmBuckets, exaBuckets, enkryptBuckets, computeBuckets]) {
          for (const [bucket, total] of buckets) {
            bucketTotals.set(bucket, (bucketTotals.get(bucket) ?? 0) + total);
          }
        }
        let running = 0;
        for (const boundary of boundaries) {
          running += bucketTotals.get(boundary) ?? 0;
          cumulativeByBoundary.set(boundary, running);
        }
      }
    }

    const expirationBaselines = new Map<string, number>();
    if (needsExpirationReplay) {
      const expiringTransactions = rows
        .filter(row => row.amount_microdollars > 0 && row.expiry_date !== null)
        .map(row => ({
          id: row.id,
          amount_microdollars: row.amount_microdollars,
          expiration_baseline_microdollars_used: isTracked(row)
            ? (row.expiration_baseline_microdollars_used ?? 0) + usageDelta
            : (cumulativeByBoundary.get(row.createdAt) ?? 0),
          consumed_microdollars: row.consumed_microdollars,
          retired_microdollars: row.retired_microdollars,
          paid_credit_policy: row.paid_credit_policy,
          credit_source: row.credit_source,
          source_transaction_id: row.source_transaction_id,
          expiry_date: row.expiry_date,
          description: row.description,
          is_free: row.is_free,
        }));
      const result = computeExpiration(
        expiringTransactions,
        { id: org.id, microdollars_used: totalUsage },
        lastExpirationTime,
        ORGANIZATION_CREDIT_ACTOR
      );
      for (const [id, baseline] of result.newBaselines) {
        expirationBaselines.set(id, baseline);
      }
    }

    for (const row of rows) {
      if (needsBaselineReconstruction) {
        const cumulativeUsage = cumulativeByBoundary.get(row.createdAt) ?? 0;
        const baseline =
          hasNormalizedLots || isTracked(row)
            ? (row.original_baseline_microdollars_used ?? cumulativeUsage)
            : cumulativeUsage;
        if (baseline !== row.original_baseline_microdollars_used) {
          updatesForOriginalBaseline.push({
            id: row.id,
            baseline,
            db: row.original_baseline_microdollars_used,
          });
        }
      }

      if (row.amount_microdollars > 0) {
        const baseline =
          hasNormalizedLots || isTracked(row) || row.expiry_date === null
            ? (row.expiration_baseline_microdollars_used ?? 0) + usageDelta
            : (expirationBaselines.get(row.id) ?? cumulativeByBoundary.get(row.createdAt) ?? 0);
        const db = row.expiration_baseline_microdollars_used;
        if (baseline !== (db ?? 0)) {
          updatesForExpirationBaseline.push({ id: row.id, baseline, db });
        }
      }
    }
  }

  const currentBalance = org.total_microdollars_acquired - org.microdollars_used;
  const newTotalMicrodollarsAcquired = currentBalance + totalUsage;
  const accountingErrorMicrodollars = newTotalMicrodollarsAcquired - acquiredSum;

  const updates: OrganizationBalanceUpdates = {
    org: orgSnapshot,
    org_update: {
      microdollars_used: totalUsage,
      total_microdollars_acquired: newTotalMicrodollarsAcquired,
      microdollars_balance: newTotalMicrodollarsAcquired - totalUsage,
    },
    accounting_error_mUsd: accountingErrorMicrodollars,
    updatesForOriginalBaseline,
    updatesForExpirationBaseline,
  };

  if (!args.dryRun) {
    const success = await applyOrganizationBalanceUpdates(updates);
    if (!success)
      return failureResult('Organization was modified during recomputation - retry later');
  }

  return successResult(updates);
}

async function applyOrganizationBalanceUpdates(
  updates: OrganizationBalanceUpdates
): Promise<boolean> {
  const { org, org_update } = updates;
  return await applyBalanceRepair({
    repair: {
      accounting_error_mUsd: updates.accounting_error_mUsd,
      new_microdollars_used: org_update.microdollars_used,
      new_total_microdollars_acquired: org_update.total_microdollars_acquired,
      updatesForOriginalBaseline: updates.updatesForOriginalBaseline,
      updatesForExpirationBaseline: updates.updatesForExpirationBaseline,
    },
    updateOwner: tx =>
      tx
        .update(organizations)
        .set(org_update)
        .where(
          and(
            eq(organizations.id, org.id),
            eq(organizations.updated_at, org.updated_at),
            eq(organizations.microdollars_used, org.microdollars_used),
            eq(organizations.total_microdollars_acquired, org.total_microdollars_acquired)
          )
        ),
    accountingAdjustmentOwner: {
      kilo_user_id: ORGANIZATION_CREDIT_ACTOR,
      organization_id: org.id,
    },
  });
}
