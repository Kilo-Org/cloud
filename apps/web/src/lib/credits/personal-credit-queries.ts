import { alias } from 'drizzle-orm/pg-core';
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import {
  CREDIT_EXPIRATION_CLOSURE_CATEGORIES,
  computeCreditLotAllocations,
  computeExpiration,
} from '@kilocode/db/credit-expiration';
import { credit_transactions } from '@kilocode/db/schema';
import type { CreditTransactionForBlocks } from '@kilocode/web-shared/lib/creditExpiration';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  decodeCreditTransactionsCursor,
  encodeCreditTransactionsCursor,
} from '@kilocode/web-shared/lib/creditTransactions';
import { toNonNullish } from '@/lib/utils';

export const PERSONAL_CREDIT_DEDUCTIONS_DEFAULT_PAGE_SIZE = 25;
export const PERSONAL_CREDIT_DEDUCTIONS_MAX_PAGE_SIZE = 100;
export const MAX_PERSONAL_CREDIT_BLOCK_DEDUCTIONS = 100;

type EntityForCreditBlocks = {
  id: string;
  microdollars_used: number;
  total_microdollars_acquired: number;
};

const personalCreditTransactionColumns = {
  id: credit_transactions.id,
  amount_microdollars: credit_transactions.amount_microdollars,
  expiration_baseline_microdollars_used: credit_transactions.expiration_baseline_microdollars_used,
  consumed_microdollars: credit_transactions.consumed_microdollars,
  retired_microdollars: credit_transactions.retired_microdollars,
  paid_credit_policy: credit_transactions.paid_credit_policy,
  credit_source: credit_transactions.credit_source,
  source_transaction_id: credit_transactions.source_transaction_id,
  expiry_date: credit_transactions.expiry_date,
  description: credit_transactions.description,
  is_free: credit_transactions.is_free,
  credit_category: credit_transactions.credit_category,
  original_transaction_id: credit_transactions.original_transaction_id,
  created_at: credit_transactions.created_at,
} as const;

function personalOwnerCondition(userId: string) {
  return and(
    eq(credit_transactions.kilo_user_id, userId),
    isNull(credit_transactions.organization_id)
  );
}

/**
 * Loads only the personal credit lots that still hold balance: positive rows
 * with remaining exposure that no expiration or void row has closed. The
 * lateral closure check keeps the unique-link lookup on `original_transaction_id`
 * bounded to one row per candidate lot.
 */
export async function loadOpenPositivePersonalCreditTransactions(
  userId: string,
  fromDb: DrizzleConnection = db
): Promise<CreditTransactionForBlocks[]> {
  const closures = alias(credit_transactions, 'closures');
  const closed = fromDb
    .select({
      original_transaction_id: closures.original_transaction_id,
      owner: closures.kilo_user_id,
      credit_category: closures.credit_category,
    })
    .from(closures)
    .where(eq(closures.original_transaction_id, credit_transactions.id))
    .limit(1)
    .as('closed_personal_credit_lots');

  return await fromDb
    .select(personalCreditTransactionColumns)
    .from(credit_transactions)
    .leftJoinLateral(
      closed,
      and(
        eq(closed.owner, userId),
        inArray(closed.credit_category, [...CREDIT_EXPIRATION_CLOSURE_CATEGORIES])
      )
    )
    .where(
      and(
        personalOwnerCondition(userId),
        sql`${credit_transactions.amount_microdollars} > 0`,
        sql`${credit_transactions.amount_microdollars} > ${credit_transactions.consumed_microdollars} + ${credit_transactions.retired_microdollars}`,
        isNull(closed.original_transaction_id)
      )
    );
}

/**
 * Whether one transaction matches the paid-purchase predicate used for
 * `isFirstPurchase`: a positive principal grant the member paid for, excluding
 * settlement deposits and rows that merely describe another transaction.
 */
export function isPaidCreditPurchaseTransaction(
  transaction: Pick<
    CreditTransactionForBlocks,
    'amount_microdollars' | 'is_free' | 'paid_credit_policy' | 'source_transaction_id'
  >
): boolean {
  return (
    transaction.amount_microdollars > 0 &&
    (!transaction.is_free || transaction.paid_credit_policy != null) &&
    transaction.paid_credit_policy !== 'settlement' &&
    transaction.source_transaction_id == null
  );
}

/**
 * Checks the full personal ledger for any paid purchase with a bounded `LIMIT 1`
 * existence read. The SQL predicate mirrors `isPaidCreditPurchaseTransaction`,
 * including the NULL-safe `IS DISTINCT FROM 'settlement'` rule.
 */
export async function hasPersonalPaidCreditPurchase(
  userId: string,
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  const rows = await fromDb
    .select({ id: credit_transactions.id })
    .from(credit_transactions)
    .where(
      and(
        personalOwnerCondition(userId),
        sql`${credit_transactions.amount_microdollars} > 0`,
        or(
          sql`${credit_transactions.is_free} = false`,
          isNotNull(credit_transactions.paid_credit_policy)
        ),
        sql`${credit_transactions.paid_credit_policy} IS DISTINCT FROM 'settlement'`,
        isNull(credit_transactions.source_transaction_id)
      )
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Resolves whether this is the member's first purchase. An open paid lot
 * answers in memory without another query; otherwise a bounded existence read
 * catches paid purchases whose lots are already consumed or closed.
 */
export async function isPersonalFirstCreditPurchase(
  openLots: readonly CreditTransactionForBlocks[],
  userId: string,
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  if (openLots.some(isPaidCreditPurchaseTransaction)) return false;
  return !(await hasPersonalPaidCreditPurchase(userId, fromDb));
}

/**
 * Computes the credit blocks a full `getCreditBlocks` read would report from
 * only the open positive lots. Closed, fully consumed, and non-positive rows
 * cannot affect a positive block balance, so the result matches the full read.
 */
export function computeCreditBlocksFromOpenLots(
  transactions: readonly CreditTransactionForBlocks[],
  now: Date,
  entity: EntityForCreditBlocks,
  kilo_user_id: string
): {
  creditBlocks: Array<{
    id: string;
    effective_date: string;
    expiry_date: string | null;
    balance_mUsd: number;
    amount_mUsd: number;
    is_free: boolean;
  }>;
  totalBalance_mUsd: number;
} {
  const closedIds = new Set<string>();
  for (const transaction of transactions) {
    if (
      (CREDIT_EXPIRATION_CLOSURE_CATEGORIES as readonly string[]).includes(
        transaction.credit_category ?? ''
      ) &&
      transaction.original_transaction_id
    ) {
      closedIds.add(transaction.original_transaction_id);
    }
  }
  const openLots = transactions.filter(
    transaction =>
      transaction.amount_microdollars > 0 &&
      transaction.amount_microdollars >
        (transaction.consumed_microdollars ?? 0) + (transaction.retired_microdollars ?? 0) &&
      !closedIds.has(transaction.id)
  );

  const all_expiring_transactions = openLots.filter(transaction => transaction.expiry_date != null);
  const max_expiration_date = all_expiring_transactions.reduce(
    (max, transaction) =>
      transaction.expiry_date && new Date(transaction.expiry_date) > max
        ? new Date(transaction.expiry_date)
        : max,
    now
  );
  const expirationResult = computeExpiration(
    all_expiring_transactions,
    entity,
    max_expiration_date,
    kilo_user_id
  );
  const expiringById = new Map(all_expiring_transactions.map(t => [t.id, t]));
  const expiredWithBalance = expirationResult.newTransactions
    .map(t => {
      const block = toNonNullish(expiringById.get(t.original_transaction_id || ''));
      return {
        id: block.id,
        effective_date: block.created_at,
        expiry_date: block.expiry_date,
        balance_mUsd: -t.amount_microdollars,
        amount_mUsd: block.amount_microdollars,
        is_free: block.is_free,
      };
    })
    .filter(t => t.balance_mUsd > 0);
  const totalBalance_mUsd = entity.total_microdollars_acquired - entity.microdollars_used;
  const expiringBalance_mUsd = expiredWithBalance.reduce((sum, t) => sum + t.balance_mUsd, 0);
  const nonExpiringBalance_mUsd = totalBalance_mUsd - expiringBalance_mUsd;
  let remainingNonExpiringBalance = Math.max(0, nonExpiringBalance_mUsd);
  const nonExpiring = computeCreditLotAllocations([...openLots], entity)
    .filter(({ transaction }) => transaction.expiry_date === null)
    .map(({ transaction, remaining_microdollars }) => {
      const balance_mUsd = Math.min(remaining_microdollars, remainingNonExpiringBalance);
      remainingNonExpiringBalance -= balance_mUsd;
      return {
        id: transaction.id,
        effective_date: transaction.created_at,
        expiry_date: transaction.expiry_date,
        amount_mUsd: transaction.amount_microdollars,
        balance_mUsd,
        is_free: transaction.is_free,
      };
    })
    .filter(transaction => transaction.balance_mUsd > 0);

  return {
    creditBlocks: [...expiredWithBalance, ...nonExpiring],
    totalBalance_mUsd,
  };
}

export type PersonalCreditDeductionsPage = {
  rows: CreditTransactionForBlocks[];
  sourceTransactions: CreditTransactionForBlocks[];
  nextCursor: string | null;
  hasMore: boolean;
};

/**
 * Loads one keyset page of personal negative credit rows ordered by
 * `(created_at DESC, id DESC)`, then batch-loads the referenced source grants
 * by primary key only for the rows on the returned page.
 */
export async function loadPersonalCreditDeductionsPage(
  userId: string,
  options: { cursor?: string | null; limit?: number } = {},
  fromDb: DrizzleConnection = db
): Promise<PersonalCreditDeductionsPage> {
  const limit = Math.min(
    Math.max(1, options.limit ?? PERSONAL_CREDIT_DEDUCTIONS_DEFAULT_PAGE_SIZE),
    PERSONAL_CREDIT_DEDUCTIONS_MAX_PAGE_SIZE
  );
  const decoded = options.cursor ? decodeCreditTransactionsCursor(options.cursor) : null;
  const fetchedRows = await fromDb
    .select(personalCreditTransactionColumns)
    .from(credit_transactions)
    .where(
      and(
        personalOwnerCondition(userId),
        sql`${credit_transactions.amount_microdollars} < 0`,
        decoded
          ? sql`(${credit_transactions.created_at}, ${credit_transactions.id}) < (${decoded.createdAt}::timestamptz, ${decoded.id}::uuid)`
          : undefined
      )
    )
    .orderBy(desc(credit_transactions.created_at), desc(credit_transactions.id))
    .limit(limit + 1);

  const hasMore = fetchedRows.length > limit;
  const rows = fetchedRows.slice(0, limit);
  const lastRow = rows.at(-1);
  const nextCursor = hasMore && lastRow ? encodeCreditTransactionsCursor(lastRow) : null;

  const sourceIds = [
    ...new Set(
      rows.map(row => row.original_transaction_id).filter((id): id is string => id !== null)
    ),
  ];
  const sourceTransactions =
    sourceIds.length === 0
      ? []
      : await fromDb
          .select(personalCreditTransactionColumns)
          .from(credit_transactions)
          .where(and(personalOwnerCondition(userId), inArray(credit_transactions.id, sourceIds)));

  return { rows, sourceTransactions, nextCursor, hasMore };
}
