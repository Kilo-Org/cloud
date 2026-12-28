import { alias } from 'drizzle-orm/pg-core';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  CREDIT_EXPIRATION_CLOSURE_CATEGORIES,
  type ExpiringTransaction,
} from '@kilocode/db/credit-expiration';
import { credit_transactions } from '@kilocode/db/schema';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';

export type ExpiringCreditsOwner =
  | { type: 'user'; id: string }
  | { type: 'organization'; id: string };

/**
 * Loads only the open positive expiring grant rows for one owner. The owner
 * column and expiry_date predicates match the partial positive-expiry indexes,
 * and the lateral `LIMIT 1` closure lookup keeps the global unique-link lookup
 * on `original_transaction_id` per outer row.
 */
export async function loadOpenExpiringCreditTransactions(
  owner: ExpiringCreditsOwner,
  fromDb: DrizzleConnection = db
): Promise<ExpiringTransaction[]> {
  const closures = alias(credit_transactions, 'closures');
  const ownerColumn = owner.type === 'user' ? 'kilo_user_id' : 'organization_id';
  const closed = fromDb
    .select({
      original_transaction_id: closures.original_transaction_id,
      owner: closures[ownerColumn],
      credit_category: closures.credit_category,
    })
    .from(closures)
    .where(eq(closures.original_transaction_id, credit_transactions.id))
    .limit(1)
    .as('closed_credit_lots');

  const ownerCondition =
    owner.type === 'user'
      ? and(
          eq(credit_transactions.kilo_user_id, owner.id),
          isNull(credit_transactions.organization_id)
        )
      : eq(credit_transactions.organization_id, owner.id);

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
    })
    .from(credit_transactions)
    .leftJoinLateral(
      closed,
      and(
        eq(closed.owner, owner.id),
        inArray(closed.credit_category, [...CREDIT_EXPIRATION_CLOSURE_CATEGORIES])
      )
    )
    .where(
      and(
        ownerCondition,
        sql`${credit_transactions.amount_microdollars} > 0`,
        isNotNull(credit_transactions.expiry_date),
        isNull(closed.original_transaction_id)
      )
    );
}
