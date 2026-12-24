import { alias } from 'drizzle-orm/pg-core';
import { and, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { CREDIT_EXPIRATION_CLOSURE_CATEGORIES } from '@kilocode/db/credit-expiration';
import { credit_transactions } from '@kilocode/db/schema';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import type { CreditTransactionForBlocks } from '@kilocode/web-shared/lib/creditExpiration';
import type { CreditDeductionEntry } from '@/lib/getCreditBlocks';

export const PERSONAL_CREDIT_DEDUCTIONS_DEFAULT_LIMIT = 25;
export const PERSONAL_CREDIT_DEDUCTIONS_MAX_LIMIT = 100;

export type PersonalCreditDeductionsCursor = {
  createdAt: string;
  id: string;
};

export type PersonalCreditDeductionsPage = {
  entries: CreditDeductionEntry[];
  nextCursor: PersonalCreditDeductionsCursor | null;
};

/**
 * Loads the open positive personal lots that can still expose a balance: both
 * expiring and non-expiring lots with `amount > consumed + retired`, excluding
 * lots closed by an expiration or void row. The owner/amount predicates match
 * `IDX_credit_transactions_user_positive_expiry` and the lateral `LIMIT 1`
 * closure lookup keeps the unique `original_transaction_id` lookup per outer row.
 */
export async function loadOpenPersonalCreditLots(
  kiloUserId: string,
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
    .as('closed_credit_lots');

  return await fromDb
    .select({
      id: credit_transactions.id,
      amount_microdollars: credit_transactions.amount_microdollars,
      expiration_baseline_microdollars_used:
        credit_transactions.expiration_baseline_microdollars_used,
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
    })
    .from(credit_transactions)
    .leftJoinLateral(
      closed,
      and(
        eq(closed.owner, kiloUserId),
        inArray(closed.credit_category, [...CREDIT_EXPIRATION_CLOSURE_CATEGORIES])
      )
    )
    .where(
      and(
        eq(credit_transactions.kilo_user_id, kiloUserId),
        isNull(credit_transactions.organization_id),
        sql`${credit_transactions.amount_microdollars} > 0`,
        sql`${credit_transactions.amount_microdollars} > ${credit_transactions.consumed_microdollars} + ${credit_transactions.retired_microdollars}`,
        isNull(closed.original_transaction_id)
      )
    );
}

/**
 * Short-circuited `LIMIT 1` existence probe for `isFirstPurchase`. Only called
 * when no open positive lot already proves the member has a paid purchase.
 */
export async function hasPersonalPaidCreditTransaction(
  kiloUserId: string,
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  const rows = await fromDb
    .select({ id: credit_transactions.id })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.kilo_user_id, kiloUserId),
        isNull(credit_transactions.organization_id),
        gt(credit_transactions.amount_microdollars, 0),
        or(
          eq(credit_transactions.is_free, false),
          isNotNull(credit_transactions.paid_credit_policy)
        ),
        sql`${credit_transactions.paid_credit_policy} is distinct from 'settlement'`,
        isNull(credit_transactions.source_transaction_id)
      )
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Loads one keyset page of personal negative ledger rows, newest first, with
 * source grant metadata joined by primary key only over the page subquery.
 * `created_at` is carried in `mode: 'string'` so `nextCursor` preserves the full
 * PostgreSQL timestamptz precision.
 */
export async function loadPersonalCreditDeductionsPage(
  options: {
    kiloUserId: string;
    cursor?: PersonalCreditDeductionsCursor | null;
    limit?: number;
  },
  fromDb: DrizzleConnection = db
): Promise<PersonalCreditDeductionsPage> {
  const limit = Math.min(
    Math.max(1, options.limit ?? PERSONAL_CREDIT_DEDUCTIONS_DEFAULT_LIMIT),
    PERSONAL_CREDIT_DEDUCTIONS_MAX_LIMIT
  );
  const cursor = options.cursor ?? null;

  const page = fromDb
    .select({
      id: credit_transactions.id,
      created_at: credit_transactions.created_at,
      description: credit_transactions.description,
      credit_category: credit_transactions.credit_category,
      amount_microdollars: credit_transactions.amount_microdollars,
      original_transaction_id: credit_transactions.original_transaction_id,
    })
    .from(credit_transactions)
    .where(
      and(
        eq(credit_transactions.kilo_user_id, options.kiloUserId),
        isNull(credit_transactions.organization_id),
        sql`${credit_transactions.amount_microdollars} < 0`,
        cursor
          ? and(
              sql`${credit_transactions.created_at} <= ${cursor.createdAt}::timestamptz`,
              sql`(${credit_transactions.created_at} < ${cursor.createdAt}::timestamptz OR ${credit_transactions.id} < ${cursor.id}::uuid)`
            )
          : undefined
      )
    )
    .orderBy(desc(credit_transactions.created_at), desc(credit_transactions.id))
    .limit(limit + 1)
    .as('deduction_page');

  const source = alias(credit_transactions, 'source_credit_transaction');
  const rows = await fromDb
    .select({
      id: page.id,
      created_at: page.created_at,
      description: page.description,
      credit_category: page.credit_category,
      amount_microdollars: page.amount_microdollars,
      original_transaction_id: page.original_transaction_id,
      source_id: source.id,
      source_created_at: source.created_at,
      source_description: source.description,
      source_credit_category: source.credit_category,
      source_amount_microdollars: source.amount_microdollars,
      source_is_free: source.is_free,
      source_credit_source: source.credit_source,
    })
    .from(page)
    .leftJoin(source, eq(source.id, page.original_transaction_id))
    .orderBy(desc(page.created_at), desc(page.id));

  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const last = pageRows.at(-1);

  return {
    entries: pageRows.map(row => ({
      transaction: {
        id: row.id,
        created_at: row.created_at,
        description: row.description,
        credit_category: row.credit_category,
        amount_microdollars: row.amount_microdollars,
        original_transaction_id: row.original_transaction_id,
      },
      source:
        row.source_id === null ||
        row.source_created_at === null ||
        row.source_amount_microdollars === null ||
        row.source_is_free === null
          ? null
          : {
              id: row.source_id,
              created_at: row.source_created_at,
              description: row.source_description,
              credit_category: row.source_credit_category,
              amount_microdollars: row.source_amount_microdollars,
              is_free: row.source_is_free,
              credit_source: row.source_credit_source,
            },
    })),
    nextCursor: hasMore && last ? { createdAt: last.created_at, id: last.id } : null,
  };
}
