import {
  loadOpenCreditTransactions,
  type CreditOwner,
  type ExpiringTransaction,
} from '@kilocode/db/credit-expiration';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';

export type ExpiringCreditsOwner = CreditOwner;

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
  return await loadOpenCreditTransactions(owner, fromDb);
}
