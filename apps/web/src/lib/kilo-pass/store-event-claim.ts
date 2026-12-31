import { and, eq, sql } from 'drizzle-orm';

import { kilo_pass_store_events } from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { KiloPassPaymentProvider } from '@kilocode/web-shared/lib/kilo-pass/enums';

type DbOrTx = DrizzleTransaction | typeof db;

export const STORE_EVENT_CLAIM_STALE_AFTER_MS = 5 * 60 * 1000;

export type StoreEventClaimStatus = 'claimed' | 'already_processed' | 'in_flight';

export type StoreNotificationProcessingResult =
  | { processed: true }
  | { processed: true; status: 'already_processed' }
  | { processed: false; status: 'in_flight' };

export async function claimStoreEventForProcessing(params: {
  paymentProvider: KiloPassPaymentProvider;
  eventId: string;
  providerSubscriptionId: string | null;
  providerTransactionId: string | null;
  appAccountToken: string | null;
  productId: string;
  environment: string;
  payloadJson: Record<string, unknown>;
}): Promise<StoreEventClaimStatus> {
  const processingStartedAtIso = new Date().toISOString();
  const staleBeforeIso = new Date(Date.now() - STORE_EVENT_CLAIM_STALE_AFTER_MS).toISOString();

  const claimedRows = await db
    .insert(kilo_pass_store_events)
    .values({
      payment_provider: params.paymentProvider,
      event_id: params.eventId,
      provider_subscription_id: params.providerSubscriptionId,
      provider_transaction_id: params.providerTransactionId,
      app_account_token: params.appAccountToken,
      product_id: params.productId,
      environment: params.environment,
      payload_json: params.payloadJson,
      processing_started_at: processingStartedAtIso,
    })
    .onConflictDoUpdate({
      target: [kilo_pass_store_events.payment_provider, kilo_pass_store_events.event_id],
      set: {
        provider_subscription_id: params.providerSubscriptionId,
        provider_transaction_id: params.providerTransactionId,
        app_account_token: params.appAccountToken,
        product_id: params.productId,
        environment: params.environment,
        payload_json: params.payloadJson,
        processing_started_at: processingStartedAtIso,
      },
      setWhere: sql`${kilo_pass_store_events.processed_at} IS NULL AND (${kilo_pass_store_events.processing_started_at} IS NULL OR ${kilo_pass_store_events.processing_started_at} < ${staleBeforeIso})`,
    })
    .returning({ id: kilo_pass_store_events.id });

  if (claimedRows.length > 0) {
    return 'claimed';
  }

  const existingEvent = await db.query.kilo_pass_store_events.findFirst({
    columns: { processed_at: true },
    where: and(
      eq(kilo_pass_store_events.payment_provider, params.paymentProvider),
      eq(kilo_pass_store_events.event_id, params.eventId)
    ),
  });

  return existingEvent?.processed_at ? 'already_processed' : 'in_flight';
}

export async function markStoreEventProcessed(
  paymentProvider: KiloPassPaymentProvider,
  eventId: string,
  dbOrTx: DbOrTx = db
): Promise<void> {
  await dbOrTx
    .update(kilo_pass_store_events)
    .set({ processed_at: new Date().toISOString() })
    .where(
      and(
        eq(kilo_pass_store_events.payment_provider, paymentProvider),
        eq(kilo_pass_store_events.event_id, eventId)
      )
    );
}
