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
import { eq, and, asc, gt, sql } from 'drizzle-orm';
import { type Result, failureResult, successResult } from '@kilocode/web-shared/lib/maybe-result';
import { computeExpiration, ORGANIZATION_CREDIT_ACTOR } from '@kilocode/db/credit-expiration';
import { bulkUpdate } from '@/lib/utils/bulkUpdate';
import { mergeSortedByCreatedAt } from '@/lib/user/recompute-balances';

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

export async function recomputeOrganizationBalances(args: {
  organizationId: string;
  dryRun?: boolean;
}): Promise<Result<OrganizationBalanceUpdates, string>> {
  const org = await db.query.organizations.findFirst({
    where: eq(organizations.id, args.organizationId),
    columns: {
      id: true,
      updated_at: true,
      microdollars_used: true,
      total_microdollars_acquired: true,
    },
  });

  if (!org) return failureResult('Organization not found');

  // Fetch all org usage records to recompute microdollars_used
  const llmUsage = await db
    .select({
      cost: microdollar_usage.cost,
      created_at: microdollar_usage.created_at,
    })
    .from(microdollar_usage)
    .where(
      and(eq(microdollar_usage.organization_id, args.organizationId), gt(microdollar_usage.cost, 0))
    )
    .orderBy(asc(microdollar_usage.created_at));

  // Per-request Exa charges for this org. Using the log instead of the
  // monthly aggregate so each charge is interleaved chronologically with LLM
  // usage — required for correct credit-expiration baselines.
  const exaUsage = await db
    .select({
      cost: exa_usage_log.cost_microdollars,
      created_at: exa_usage_log.created_at,
    })
    .from(exa_usage_log)
    .where(
      and(
        eq(exa_usage_log.organization_id, args.organizationId),
        eq(exa_usage_log.charged_to_balance, true)
      )
    )
    .orderBy(asc(exa_usage_log.created_at));

  const enkryptUsage = await db
    .select({
      cost: enkrypt_usage_v2.charged_microdollars,
      created_at: enkrypt_usage_v2.created_at,
    })
    .from(enkrypt_usage_v2)
    .where(
      and(
        eq(
          enkrypt_usage_v2.organization_numeric_id,
          sql`(select ${organizations.organization_numeric_id} from ${organizations} where ${organizations.id} = ${args.organizationId})`
        ),
        gt(enkrypt_usage_v2.charged_microdollars, 0)
      )
    )
    .orderBy(asc(enkrypt_usage_v2.created_at));

  const computeUsage = await db
    .select({
      cost: compute_usage_charge.amount_microdollars,
      created_at: compute_usage_charge.created_at,
    })
    .from(compute_usage_charge)
    .where(
      and(
        eq(compute_usage_charge.organization_id, args.organizationId),
        gt(compute_usage_charge.amount_microdollars, 0)
      )
    )
    .orderBy(asc(compute_usage_charge.created_at));

  const usageRecords = mergeSortedByCreatedAt(llmUsage, exaUsage, enkryptUsage, computeUsage);

  // Fetch all credit transactions for this org
  const creditTransactions = await db
    .select({
      id: credit_transactions.id,
      created_at: credit_transactions.created_at,
      expiry_date: credit_transactions.expiry_date,
      amount_microdollars: credit_transactions.amount_microdollars,
      original_baseline_microdollars_used: credit_transactions.original_baseline_microdollars_used,
      expiration_baseline_microdollars_used:
        credit_transactions.expiration_baseline_microdollars_used,
      description: credit_transactions.description,
      is_free: credit_transactions.is_free,
      original_transaction_id: credit_transactions.original_transaction_id,
      consumed_microdollars: credit_transactions.consumed_microdollars,
      retired_microdollars: credit_transactions.retired_microdollars,
      credit_source: credit_transactions.credit_source,
      source_transaction_id: credit_transactions.source_transaction_id,
      paid_credit_policy: credit_transactions.paid_credit_policy,
      credit_category: credit_transactions.credit_category,
    })
    .from(credit_transactions)
    .where(eq(credit_transactions.organization_id, args.organizationId))
    .orderBy(asc(credit_transactions.created_at));

  const hasNormalizedLots = creditTransactions.some(
    transaction =>
      transaction.paid_credit_policy !== 'settlement' &&
      transaction.credit_category !== 'accounting_adjustment' &&
      (transaction.consumed_microdollars > 0 || transaction.retired_microdollars > 0)
  );
  // Lots written by source-aware grants or linked to a source lot carry exposure baselines.
  // Only untracked legacy lots are rebuilt from usage history.
  const trackedLotIds = new Set(
    creditTransactions
      .filter(t => t.credit_source !== null || t.source_transaction_id !== null)
      .map(t => t.id)
  );
  // Compute total usage AND original baselines in a single pass.
  // usageRecords contains LLM, Exa, Enkrypt guardrail, and metered-compute charges, merge-sorted
  // by created_at, so baselines are computed at the correct points in time.
  const computedOriginalBaselines = new Map<string, number>();
  let usageIdx = 0;
  let cumulativeUsage = 0;
  for (const txn of creditTransactions) {
    while (usageIdx < usageRecords.length && usageRecords[usageIdx].created_at < txn.created_at) {
      cumulativeUsage += usageRecords[usageIdx].cost;
      usageIdx++;
    }
    computedOriginalBaselines.set(
      txn.id,
      trackedLotIds.has(txn.id) || hasNormalizedLots
        ? (txn.original_baseline_microdollars_used ?? cumulativeUsage)
        : cumulativeUsage
    );
  }
  while (usageIdx < usageRecords.length) {
    cumulativeUsage += usageRecords[usageIdx].cost;
    usageIdx++;
  }

  // Use computeExpiration to determine correct expiration baselines
  const expiringTransactions = creditTransactions
    .filter(t => t.expiry_date != null)
    .map(t => ({
      ...t,
      expiration_baseline_microdollars_used: trackedLotIds.has(t.id)
        ? (t.expiration_baseline_microdollars_used ?? 0) + cumulativeUsage - org.microdollars_used
        : (computedOriginalBaselines.get(t.id) ?? 0),
    }));

  const lastExpirationTime = creditTransactions
    .filter(t => t.original_transaction_id != null)
    .map(t => new Date(t.created_at))
    .reduce((max, d) => (d > max ? d : max), new Date(0));

  const computedExpirationBaselines = hasNormalizedLots
    ? new Map<string, number>()
    : new Map([
        ...computedOriginalBaselines,
        ...computeExpiration(
          expiringTransactions,
          { id: org.id, microdollars_used: cumulativeUsage },
          lastExpirationTime,
          ORGANIZATION_CREDIT_ACTOR
        ).newBaselines,
      ]);

  const updatesForOriginalBaseline = creditTransactions
    .map(t => ({
      id: t.id,
      baseline: computedOriginalBaselines.get(t.id) ?? 0,
      db: t.original_baseline_microdollars_used,
    }))
    .filter(t => t.baseline !== t.db);

  const updatesForExpirationBaseline = creditTransactions
    .filter(t => t.amount_microdollars > 0)
    .map(t => ({
      id: t.id,
      baseline:
        hasNormalizedLots || trackedLotIds.has(t.id) || t.expiry_date === null
          ? (t.expiration_baseline_microdollars_used ?? 0) + cumulativeUsage - org.microdollars_used
          : (computedExpirationBaselines.get(t.id) ?? 0),
      db: t.expiration_baseline_microdollars_used,
    }))
    .filter(t => t.baseline !== (t.db ?? 0));

  const new_microdollars_used = cumulativeUsage;
  // Kilo Pass consumption debits mirror usage already counted in microdollars_used and never
  // change total_microdollars_acquired, so they are not acquired credit.
  const credit_transactions_sum = creditTransactions
    .filter(
      txn => !(txn.amount_microdollars < 0 && txn.credit_category?.startsWith('kpo:consumption:'))
    )
    .reduce((acc, txn) => acc + txn.amount_microdollars, 0);
  // Preserve the user-visible balance while correcting microdollars_used from the ledger.
  // If microdollars_used drifted, total_acquired shifts to compensate, and an
  // accounting_adjustment transaction reconciles the ledger to match.
  const current_balance = org.total_microdollars_acquired - org.microdollars_used;
  const new_total_microdollars_acquired = current_balance + new_microdollars_used;
  const accounting_error_mUsd = new_total_microdollars_acquired - credit_transactions_sum;

  const updates: OrganizationBalanceUpdates = {
    org,
    org_update: {
      microdollars_used: new_microdollars_used,
      total_microdollars_acquired: new_total_microdollars_acquired,
      microdollars_balance: new_total_microdollars_acquired - new_microdollars_used,
    },
    accounting_error_mUsd,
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
  return await db.transaction(async tx => {
    const updateResult = await tx
      .update(organizations)
      .set(updates.org_update)
      .where(
        and(
          eq(organizations.id, updates.org.id),
          eq(organizations.updated_at, updates.org.updated_at),
          eq(organizations.microdollars_used, updates.org.microdollars_used),
          eq(organizations.total_microdollars_acquired, updates.org.total_microdollars_acquired)
        )
      );

    if (updateResult.rowCount === 0) return false;

    if (updates.accounting_error_mUsd !== 0) {
      await tx.insert(credit_transactions).values({
        kilo_user_id: ORGANIZATION_CREDIT_ACTOR,
        organization_id: updates.org.id,
        amount_microdollars: updates.accounting_error_mUsd,
        is_free: true,
        credit_category: 'accounting_adjustment',
        retired_microdollars: Math.max(0, updates.accounting_error_mUsd),
        description: 'Correction to match cached balance during recomputation',
        original_baseline_microdollars_used: updates.org_update.microdollars_used,
      });
    }

    await bulkUpdate({
      tx,
      table: credit_transactions,
      idColumn: credit_transactions.id,
      valueColumn: credit_transactions.original_baseline_microdollars_used,
      updates: updates.updatesForOriginalBaseline.map(({ id, baseline }) => ({
        id,
        value: baseline,
      })),
    });
    await bulkUpdate({
      tx,
      table: credit_transactions,
      idColumn: credit_transactions.id,
      valueColumn: credit_transactions.expiration_baseline_microdollars_used,
      updates: updates.updatesForExpirationBaseline.map(({ id, baseline }) => ({
        id,
        value: baseline,
      })),
    });

    return true;
  });
}
