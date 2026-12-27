import type { WorkerDb } from './client';
import { credit_transactions, type CreditTransaction } from './schema';
import type { CreditOwner } from './credit-expiration';
import { and, asc, eq, inArray, isNotNull, isNull, lte, sql, type SQL } from 'drizzle-orm';

type DrizzleTransaction = Parameters<Parameters<WorkerDb['transaction']>[0]>[0];

export function refundDebtAllocationCategory(refundTransactionId: string) {
  return `refund_debt_absorbed:${refundTransactionId}`;
}

export function creditOwnerKey(owner: CreditOwner) {
  const id = owner.type === 'organization' ? owner.id.toLowerCase() : owner.id;
  return `${owner.type}:${id}`;
}

function creditTransactionOwnerKey(
  row: Pick<CreditTransaction, 'kilo_user_id' | 'organization_id'>
) {
  return row.organization_id
    ? creditOwnerKey({ type: 'organization', id: row.organization_id })
    : creditOwnerKey({ type: 'user', id: row.kilo_user_id });
}

function ownerCondition(owner: CreditOwner) {
  return owner.type === 'organization'
    ? eq(credit_transactions.organization_id, owner.id)
    : and(
        eq(credit_transactions.kilo_user_id, owner.id),
        isNull(credit_transactions.organization_id)
      );
}

export type OutstandingRefundDebt = {
  refund: CreditTransaction;
  amount: number;
};

type RefundDebtReversal = Pick<
  CreditTransaction,
  'source_transaction_id' | 'kilo_user_id' | 'organization_id'
>;

export type RefundDebtPartition = {
  refunds: CreditTransaction[];
  allocations: CreditTransaction[];
  reversals: RefundDebtReversal[];
};

async function loadRefundDebtPartition(
  tx: DrizzleTransaction,
  scope: SQL | undefined
): Promise<RefundDebtPartition> {
  const empty: RefundDebtPartition = { refunds: [], allocations: [], reversals: [] };
  if (!scope) return empty;
  const refunds = await tx
    .select()
    .from(credit_transactions)
    .where(
      and(
        scope,
        isNotNull(credit_transactions.refund_principal_microdollars),
        lte(credit_transactions.refund_principal_microdollars, 0),
        lte(credit_transactions.amount_microdollars, 0)
      )
    )
    .orderBy(asc(credit_transactions.created_at), asc(credit_transactions.id));
  if (refunds.length === 0) return { ...empty, refunds };
  const refundIds = refunds.map(refund => refund.id);
  const allocations = await tx
    .select()
    .from(credit_transactions)
    .where(
      and(
        scope,
        inArray(
          credit_transactions.credit_category,
          refunds.map(refund => refundDebtAllocationCategory(refund.id))
        )
      )
    );
  const reversals = await tx
    .select({
      source_transaction_id: credit_transactions.source_transaction_id,
      kilo_user_id: credit_transactions.kilo_user_id,
      organization_id: credit_transactions.organization_id,
    })
    .from(credit_transactions)
    .where(
      and(
        scope,
        isNotNull(credit_transactions.refund_principal_microdollars),
        sql`${credit_transactions.refund_principal_microdollars} > 0`,
        inArray(credit_transactions.source_transaction_id, refundIds)
      )
    );
  return { refunds, allocations, reversals };
}

export function computeOutstandingRefundDebtsByOwner(
  partition: RefundDebtPartition
): Map<string, OutstandingRefundDebt[]> {
  const { refunds, allocations, reversals } = partition;
  const debtsByOwner = new Map<string, OutstandingRefundDebt[]>();
  if (refunds.length === 0) return debtsByOwner;

  const allocationTotals = new Map<string, number>();
  for (const allocation of allocations) {
    if (!allocation.credit_category) continue;
    const key = `${creditTransactionOwnerKey(allocation)}\n${allocation.credit_category}`;
    allocationTotals.set(
      key,
      (allocationTotals.get(key) ?? 0) +
        allocation.retired_microdollars +
        allocation.consumed_microdollars
    );
  }
  const restored = new Map<string, Set<string>>();
  for (const reversal of reversals) {
    if (!reversal.source_transaction_id) continue;
    const key = creditTransactionOwnerKey(reversal);
    const restoredForOwner = restored.get(key) ?? new Set<string>();
    restoredForOwner.add(reversal.source_transaction_id);
    restored.set(key, restoredForOwner);
  }

  for (const refund of refunds) {
    const key = creditTransactionOwnerKey(refund);
    if (restored.get(key)?.has(refund.id)) continue;
    const allocated =
      allocationTotals.get(`${key}\n${refundDebtAllocationCategory(refund.id)}`) ?? 0;
    const debt = {
      refund,
      amount: Math.max(0, -refund.amount_microdollars - refund.retired_microdollars - allocated),
    };
    const debts = debtsByOwner.get(key);
    if (debts) debts.push(debt);
    else debtsByOwner.set(key, [debt]);
  }
  return debtsByOwner;
}

/** Unreversed refunds with spent principal not yet repaid, oldest first; repayments settle them in this order. */
export async function outstandingRefundDebts(
  tx: DrizzleTransaction,
  owner: CreditOwner
): Promise<OutstandingRefundDebt[]> {
  const partition = await loadRefundDebtPartition(tx, ownerCondition(owner));
  return computeOutstandingRefundDebtsByOwner(partition).get(creditOwnerKey(owner)) ?? [];
}

export async function outstandingRefundDebtsForOwners(
  tx: DrizzleTransaction,
  owners: CreditOwner[]
): Promise<Map<string, OutstandingRefundDebt[]>> {
  const uniqueOwners = [...new Map(owners.map(owner => [creditOwnerKey(owner), owner])).values()];
  const organizationIds = uniqueOwners
    .filter(owner => owner.type === 'organization')
    .map(owner => owner.id.toLowerCase());
  const userIds = uniqueOwners.filter(owner => owner.type === 'user').map(owner => owner.id);

  const organizationPartition = await loadRefundDebtPartition(
    tx,
    organizationIds.length === 0
      ? undefined
      : and(
          inArray(credit_transactions.organization_id, organizationIds),
          isNotNull(credit_transactions.organization_id)
        )
  );
  const userPartition = await loadRefundDebtPartition(
    tx,
    userIds.length === 0
      ? undefined
      : and(
          inArray(credit_transactions.kilo_user_id, userIds),
          isNull(credit_transactions.organization_id)
        )
  );
  return computeOutstandingRefundDebtsByOwner({
    refunds: [...organizationPartition.refunds, ...userPartition.refunds],
    allocations: [...organizationPartition.allocations, ...userPartition.allocations],
    reversals: [...organizationPartition.reversals, ...userPartition.reversals],
  });
}

export async function recordRefundDebtRepayment(
  tx: DrizzleTransaction,
  params: {
    owner: CreditOwner;
    transactionId: string;
    priorAcquired: number;
    priorUsed: number;
    amountMicrodollars: number;
  }
): Promise<void> {
  let repayment = Math.min(
    params.amountMicrodollars,
    Math.max(0, params.priorUsed - params.priorAcquired)
  );
  if (repayment <= 0) return;
  const debts = await outstandingRefundDebts(tx, params.owner);
  if (debts.length === 0) return;
  const unrelatedDebt = Math.max(
    0,
    params.priorUsed - params.priorAcquired - debts.reduce((sum, debt) => sum + debt.amount, 0)
  );
  repayment = Math.max(0, repayment - unrelatedDebt);
  if (repayment === 0) return;
  const [grant] = await tx
    .select()
    .from(credit_transactions)
    .where(eq(credit_transactions.id, params.transactionId))
    .limit(1);
  if (!grant) throw new Error('Refund debt repayment grant not found');
  const rows = [];
  for (const debt of debts) {
    if (repayment <= 0) break;
    const amount = Math.min(repayment, debt.amount);
    if (amount <= 0) continue;
    rows.push({
      kilo_user_id: grant.kilo_user_id,
      organization_id: grant.organization_id,
      source_transaction_id: grant.id,
      amount_microdollars: 0,
      consumed_microdollars: amount,
      is_free: true,
      credit_category: refundDebtAllocationCategory(debt.refund.id),
      description: 'Refund debt absorbed by credit grant',
      paid_credit_policy: grant.paid_credit_policy ?? (grant.is_free ? null : 'legacy'),
      credit_source: grant.credit_source,
      expiry_date: grant.expiry_date,
      created_at: grant.created_at,
      original_baseline_microdollars_used: params.priorUsed,
    });
    repayment -= amount;
  }
  if (rows.length > 0) await tx.insert(credit_transactions).values(rows);
}
