import { store_credit_purchase_aliases } from '@kilocode/db/schema';

import type { db, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { KiloPassPaymentProvider } from '@kilocode/web-shared/lib/kilo-pass/enums';

type DbOrTx = DrizzleTransaction | typeof db;

/**
 * Records the provider transaction ids a store credit purchase is known by: a
 * Google Play purchase has an order id when Play reports one and always has a
 * digest of its purchase token. Legacy credit rows were keyed by the order id
 * only, so recording the digest alias lets a later completion or refund that
 * can only name the digest resolve to the same credit transaction instead of
 * granting the purchase a second time.
 *
 * The raw purchase token is never passed here; callers pass only the order id
 * and/or the token digest.
 */
export async function recordStoreCreditPurchaseAliases(
  dbOrTx: DbOrTx,
  params: {
    paymentProvider: KiloPassPaymentProvider;
    providerTransactionIds: readonly string[];
    creditTransactionId: string;
  }
): Promise<void> {
  const providerTransactionIds = [...new Set(params.providerTransactionIds)].filter(
    providerTransactionId => providerTransactionId.length > 0
  );
  if (providerTransactionIds.length === 0) return;
  await dbOrTx
    .insert(store_credit_purchase_aliases)
    .values(
      providerTransactionIds.map(providerTransactionId => ({
        payment_provider: params.paymentProvider,
        provider_transaction_id: providerTransactionId,
        credit_transaction_id: params.creditTransactionId,
      }))
    )
    .onConflictDoNothing();
}
