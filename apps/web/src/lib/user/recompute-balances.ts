/**
 * Logic for recomputing a user's balance and credit transactions from the source of truth.
 *
 * This module handles the re-calculation of a user's balance based on their credit transactions
 * and usage history, ensuring the denormalized user record matches the ledger.
 */
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  credit_transactions,
  microdollar_usage,
  exa_usage_log,
  compute_usage_charge,
  type CreditTransaction,
  type User,
} from '@kilocode/db/schema';
import { eq, and, isNull, gt, asc } from 'drizzle-orm';
import { type Result, failureResult, successResult } from '@kilocode/web-shared/lib/maybe-result';
import { bulkUpdate } from '@/lib/utils/bulkUpdate';
import { computeExpiration } from '@kilocode/db/credit-expiration';

export type MigrationResult = Result<UserBalanceUpdates, string>;

/**
 * Recompute a single user's balance based on their transaction and usage history.
 *
 * This function:
 * 1. Fetches all credit transactions and usage records.
 * 2. Recomputes the running baseline of usage for each transaction.
 * 3. Calculates the total acquired credits and total usage.
 * 4. Compares the reconstructed balance against the current user record.
 * 5. If there's a discrepancy, calculates an accounting error adjustment.
 * 6. Updates the user record and transaction baselines (unless dryRun is true).
 *
 * Postconditions:
 * - microdollars_used = sum(personal microdollar_usage.cost)
 *   + sum(personal exa_usage_log.cost_microdollars where charged_to_balance)
 *   + sum(compute_usage_charge.amount_microdollars where user_id matches)
 * - total_microdollars_acquired = sum(credit_transactions) [including any new adjustment]
 * - All expiring credit transactions have expiration_baseline_microdollars_used set
 */
export async function recomputeUserBalances(args: {
  userId: string;
  dryRun?: boolean;
}): Promise<MigrationResult> {
  const data = await fetchUserBalanceData(args.userId);
  if (!data) return failureResult('User not found');

  const updates = computeUserBalanceUpdates(data);

  if (!args.dryRun) {
    const success = await applyUserBalanceUpdates(updates);
    if (!success) return failureResult('User was modified during recomputation - retry later');
  }

  return successResult(updates);
}

export type UserBalanceUpdates = {
  user: Pick<User, 'id' | 'updated_at' | 'microdollars_used' | 'total_microdollars_acquired'>;
  user_update: Pick<User, 'microdollars_used' | 'total_microdollars_acquired'>;
  accounting_error_mUsd: number;
  updatesForOriginalBaseline: { id: string; baseline: number; db: number | null }[];
  updatesForExpirationBaseline: { id: string; baseline: number; db: number | null }[];
};

export type UsageRecord = { cost: number; created_at: string };

export type BalanceOwner = {
  id: string;
  microdollars_used: number;
  total_microdollars_acquired: number;
};

type CreditTransactionSnapshot = Pick<
  CreditTransaction,
  | 'id'
  | 'created_at'
  | 'expiry_date'
  | 'amount_microdollars'
  | 'original_baseline_microdollars_used'
  | 'expiration_baseline_microdollars_used'
  | 'original_transaction_id'
  | 'consumed_microdollars'
  | 'retired_microdollars'
  | 'credit_source'
  | 'source_transaction_id'
  | 'paid_credit_policy'
  | 'credit_category'
  | 'description'
  | 'is_free'
>;

export type BalanceRepair = {
  accounting_error_mUsd: number;
  new_microdollars_used: number;
  new_total_microdollars_acquired: number;
  updatesForOriginalBaseline: { id: string; baseline: number; db: number | null }[];
  updatesForExpirationBaseline: { id: string; baseline: number; db: number | null }[];
};

/**
 * Shared balance-repair core used by both user and organization recomputation.
 * Reconstructs usage baselines, expiration baselines, and the balance-preserving
 * total_acquired correction from the owner's usage and credit-transaction ledgers.
 */
export function computeBalanceRepair(args: {
  owner: BalanceOwner;
  usageRecords: UsageRecord[];
  creditTransactions: CreditTransactionSnapshot[];
  expirationActor: string;
  includeInAcquiredTotal?: (txn: CreditTransactionSnapshot) => boolean;
}): BalanceRepair {
  const { owner, usageRecords, creditTransactions, expirationActor, includeInAcquiredTotal } = args;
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
  // usageRecords contains LLM, Exa, Enkrypt guardrail (org), and metered-compute charges,
  // merge-sorted by created_at, so baselines are computed at the correct points in time.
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

  // Use computeExpiration to determine correct expiration baselines.
  // Start with original baselines, then merge in shifts from computeExpiration.
  const expiringTransactions = creditTransactions
    .filter(t => t.expiry_date != null)
    .map(t => ({
      ...t,
      expiration_baseline_microdollars_used: trackedLotIds.has(t.id)
        ? (t.expiration_baseline_microdollars_used ?? 0) + cumulativeUsage - owner.microdollars_used
        : (computedOriginalBaselines.get(t.id) ?? 0),
    }));

  // Use the latest expiration event time (max created_at of records with original_transaction_id)
  // This ensures we only replay expirations that have already been processed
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
          { id: owner.id, microdollars_used: cumulativeUsage },
          lastExpirationTime,
          expirationActor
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
          ? (t.expiration_baseline_microdollars_used ?? 0) +
            cumulativeUsage -
            owner.microdollars_used
          : (computedExpirationBaselines.get(t.id) ?? 0),
      db: t.expiration_baseline_microdollars_used,
    }))
    .filter(t => t.baseline !== (t.db ?? 0));

  const new_microdollars_used = cumulativeUsage;
  let credit_transactions_sum = 0;
  for (const txn of creditTransactions) {
    if (!includeInAcquiredTotal || includeInAcquiredTotal(txn)) {
      credit_transactions_sum += txn.amount_microdollars;
    }
  }
  // Preserve the current balance (Total - Used) and correct usage from the ledger.
  const current_balance = owner.total_microdollars_acquired - owner.microdollars_used;
  const new_total_microdollars_acquired = current_balance + new_microdollars_used;
  const accounting_error_mUsd = new_total_microdollars_acquired - credit_transactions_sum;

  return {
    accounting_error_mUsd,
    new_microdollars_used,
    new_total_microdollars_acquired,
    updatesForOriginalBaseline,
    updatesForExpirationBaseline,
  };
}

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Shared transactional persistence for balance repairs, with optimistic concurrency. */
export async function applyBalanceRepair(args: {
  repair: BalanceRepair;
  updateOwner: (tx: DbTransaction) => Promise<{ rowCount: number | null }>;
  accountingAdjustmentOwner: { kilo_user_id: string; organization_id?: string };
}): Promise<boolean> {
  const { repair, updateOwner, accountingAdjustmentOwner } = args;
  return await db.transaction(async tx => {
    const updateResult = await updateOwner(tx);
    if (updateResult.rowCount === 0) return false;

    if (repair.accounting_error_mUsd !== 0) {
      await tx.insert(credit_transactions).values({
        ...accountingAdjustmentOwner,
        amount_microdollars: repair.accounting_error_mUsd,
        is_free: true,
        credit_category: 'accounting_adjustment',
        retired_microdollars: Math.max(0, repair.accounting_error_mUsd),
        description: 'Correction to match cached balance during recomputation',
        original_baseline_microdollars_used: repair.new_microdollars_used,
      });
    }

    await bulkUpdate({
      tx,
      table: credit_transactions,
      idColumn: credit_transactions.id,
      valueColumn: credit_transactions.original_baseline_microdollars_used,
      updates: repair.updatesForOriginalBaseline.map(({ id, baseline }) => ({
        id,
        value: baseline,
      })),
    });
    await bulkUpdate({
      tx,
      table: credit_transactions,
      idColumn: credit_transactions.id,
      valueColumn: credit_transactions.expiration_baseline_microdollars_used,
      updates: repair.updatesForExpirationBaseline.map(({ id, baseline }) => ({
        id,
        value: baseline,
      })),
    });

    return true;
  });
}

async function fetchUserBalanceData(userId: string) {
  const user = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, userId),
    columns: {
      id: true,
      updated_at: true,
      microdollars_used: true,
      total_microdollars_acquired: true,
    },
  });

  if (!user) return null;

  const llmUsage = await db
    .select({
      cost: microdollar_usage.cost,
      created_at: microdollar_usage.created_at,
    })
    .from(microdollar_usage)
    .where(
      and(
        eq(microdollar_usage.kilo_user_id, userId),
        gt(microdollar_usage.cost, 0),
        isNull(microdollar_usage.organization_id)
      )
    )
    .orderBy(asc(microdollar_usage.created_at));

  // Per-request Exa charges (personal only). Using the log instead of the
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
        eq(exa_usage_log.kilo_user_id, userId),
        eq(exa_usage_log.charged_to_balance, true),
        isNull(exa_usage_log.organization_id)
      )
    )
    .orderBy(asc(exa_usage_log.created_at));

  const computeUsage = await db
    .select({
      cost: compute_usage_charge.amount_microdollars,
      created_at: compute_usage_charge.created_at,
    })
    .from(compute_usage_charge)
    .where(
      and(eq(compute_usage_charge.user_id, userId), gt(compute_usage_charge.amount_microdollars, 0))
    )
    .orderBy(asc(compute_usage_charge.created_at));

  const usageRecords = mergeSortedByCreatedAt(llmUsage, exaUsage, computeUsage);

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
    .where(
      and(eq(credit_transactions.kilo_user_id, userId), isNull(credit_transactions.organization_id))
    )
    .orderBy(asc(credit_transactions.created_at));

  return { user, usageRecords, creditTransactions };
}

export function computeUserBalanceUpdates(
  data: NonNullable<Awaited<ReturnType<typeof fetchUserBalanceData>>>
) {
  const { user, usageRecords, creditTransactions } = data;
  const repair = computeBalanceRepair({
    owner: user,
    usageRecords,
    creditTransactions,
    expirationActor: user.id,
  });

  return {
    user,
    user_update: {
      microdollars_used: repair.new_microdollars_used,
      total_microdollars_acquired: repair.new_total_microdollars_acquired,
    },
    accounting_error_mUsd: repair.accounting_error_mUsd,
    updatesForOriginalBaseline: repair.updatesForOriginalBaseline,
    updatesForExpirationBaseline: repair.updatesForExpirationBaseline,
  };
}

async function applyUserBalanceUpdates(updates: UserBalanceUpdates): Promise<boolean> {
  const { user, user_update } = updates;
  return await applyBalanceRepair({
    repair: {
      accounting_error_mUsd: updates.accounting_error_mUsd,
      new_microdollars_used: user_update.microdollars_used,
      new_total_microdollars_acquired: user_update.total_microdollars_acquired,
      updatesForOriginalBaseline: updates.updatesForOriginalBaseline,
      updatesForExpirationBaseline: updates.updatesForExpirationBaseline,
    },
    updateOwner: tx =>
      tx
        .update(kilocode_users)
        .set(user_update)
        .where(
          and(
            eq(kilocode_users.id, user.id),
            eq(kilocode_users.updated_at, user.updated_at),
            eq(kilocode_users.microdollars_used, user.microdollars_used),
            eq(kilocode_users.total_microdollars_acquired, user.total_microdollars_acquired)
          )
        ),
    accountingAdjustmentOwner: { kilo_user_id: user.id },
  });
}

/** Merge usage ledgers into a single chronology for balance-baseline reconstruction. */
export function mergeSortedByCreatedAt(...records: UsageRecord[][]): UsageRecord[] {
  return records.flat().sort((x, y) => x.created_at.localeCompare(y.created_at));
}
