import { credit_transactions, kilo_pass_audit_log } from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import { and, eq, or, sql } from 'drizzle-orm';

import { enqueueCreditEvent } from '@kilocode/web-shared/lib/bouncer/credit-events';
import { processTopUp } from '@kilocode/web-shared/lib/credits';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassPaymentProvider,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { appendKiloPassAuditLog } from '@kilocode/web-shared/lib/kilo-pass/issuance';

import { STORE_PURCHASE_REFUNDED_MESSAGE } from '@kilocode/app-shared/commerce';

import {
  createStoreCreditPackAuditPayload,
  STORE_CREDIT_PACK_PRODUCTION_ENVIRONMENT,
  storeCreditPackAuditMatchesSql,
} from './store-credit-contract';
import { findEffectiveStoreCreditRefundEvent, lockStoreCreditPurchase } from './store-refund';
import { StoreCreditPurchaseOwnedByAnotherAccountError } from './store-purchase-errors';
import { storeCreditPaymentId } from './store-products';
import {
  googlePlayCreditProviderTransactionId,
  storeCreditRefundLookupProviderTransactionIds,
  type ValidatedStoreCreditPurchase,
} from './store-verifier';

function roundUsdToCents(usd: number): number {
  return Math.round(usd * 100);
}

function creditDescriptionForProvider(provider: KiloPassPaymentProvider): string {
  return provider === KiloPassPaymentProvider.AppStore
    ? 'Credit purchase via App Store'
    : 'Credit purchase via Google Play';
}

/**
 * The only place a store credit purchase is granted.
 *
 * The amount always comes from the catalog via the verifier, never from a
 * caller argument. `processTopUp` is the canonical way to create paid credits;
 * `skipPostTopUpFreeStuff` keeps the first-top-up bonus and the top-up email
 * out of store packs.
 *
 * A purchase whose refund still stands is never granted. The refund
 * notification can arrive before the client finishes the purchase — a saved
 * receipt replays a transaction that Apple already reversed — and the refunded
 * credits would then have no clawback, because the store never redelivers a
 * processed refund event. The grant and the refund handlers therefore take the
 * same per-purchase lock, so the two are ordered rather than racing.
 *
 * A refund the store has since reversed is not effective, so it no longer
 * blocks the grant: the reversal restores whatever the refund clawed back, and
 * the purchase Kilo never granted is credited here instead.
 */
export async function completeStoreCreditPurchase(params: {
  user: User;
  purchase: ValidatedStoreCreditPurchase;
  dbOrTx?: DrizzleTransaction;
}): Promise<{
  alreadyProcessed: boolean;
  amountUsd: number;
  amountMicrodollars: number;
  creditTransactionId: string | null;
}> {
  const { user, purchase, dbOrTx } = params;

  const purchaseToken = purchase.googlePlayPurchaseToken;
  const canonicalProviderTransactionId =
    purchase.paymentProvider === KiloPassPaymentProvider.GooglePlay &&
    typeof purchaseToken === 'string' &&
    purchaseToken.length > 0
      ? googlePlayCreditProviderTransactionId({ purchaseToken })
      : purchase.providerTransactionId;
  const candidateProviderTransactionIds = [
    ...new Set([canonicalProviderTransactionId, purchase.providerTransactionId]),
  ];
  const paymentId = storeCreditPaymentId(purchase.paymentProvider, canonicalProviderTransactionId);
  const candidatePaymentIds = candidateProviderTransactionIds.map(providerTransactionId =>
    storeCreditPaymentId(purchase.paymentProvider, providerTransactionId)
  );
  const amountUsd = purchase.amountUsd * purchase.quantity;
  const amountCents = roundUsdToCents(amountUsd);
  const amountMicrodollars = purchase.amountMicrodollars;
  const isAppStore = purchase.paymentProvider === KiloPassPaymentProvider.AppStore;

  const attemptedCreditTransactionId = crypto.randomUUID();
  const storeTransaction = {
    paymentProvider: purchase.paymentProvider,
    providerTransactionIds: candidateProviderTransactionIds,
  };
  // The refund event table stores the raw Play purchase token by design, while a
  // grant is keyed by the token digest when Play reported no order id, so the
  // refund lookup also matches the raw token. It may reach this SELECT only: the
  // token never becomes a lock key or a ledger value.
  const refundLookupTransaction = {
    paymentProvider: purchase.paymentProvider,
    providerTransactionIds: [
      ...new Set([
        ...storeCreditRefundLookupProviderTransactionIds(purchase),
        ...candidateProviderTransactionIds,
      ]),
    ],
  };

  const asAlreadyProcessed = (existing: { id: string; kiloUserId: string } | null) => {
    if (!existing) {
      throw new Error('Failed to find the existing store credit transaction');
    }
    if (existing.kiloUserId !== user.id) {
      throw new StoreCreditPurchaseOwnedByAnotherAccountError();
    }
    return {
      alreadyProcessed: true,
      amountUsd,
      amountMicrodollars,
      creditTransactionId: existing.id,
    };
  };

  /**
   * Durably enqueues the store purchase for bouncer inside the same transaction as the grant (or
   * the replay of it). Idempotent on the deterministic payment id, so a replay re-attempts a
   * report the first grant's enqueue may have lost, and never duplicates a delivered one. The
   * credit event is the store's money event, not the refund: a refund is reported by the store
   * notification handler.
   */
  const enqueueBouncerPurchase = async (tx: DrizzleTransaction, eventId: string) => {
    if (purchase.environment !== 'Production') return;
    await enqueueCreditEvent(tx, {
      type: 'store.purchase',
      eventId,
      occurredAt: purchase.purchasedAtIso,
      userId: user.id,
      provider: isAppStore ? 'apple' : 'google',
      referenceId: purchase.providerTransactionId,
      environment: 'production',
      amountCents,
    });
  };

  const complete = async (tx: DrizzleTransaction) => {
    await lockStoreCreditPurchase(tx, storeTransaction);

    // Apple and Google purchases for the same user share this lock. The first
    // grant's audit marker commits or rolls back with its credits.
    if (purchase.environment === 'Production') {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`store-credit-first-purchase:${user.id}`}, 0))`
      );
    }

    const findGrant = async () =>
      (
        await tx
          .select({
            id: credit_transactions.id,
            kiloUserId: credit_transactions.kilo_user_id,
            stripePaymentId: credit_transactions.stripe_payment_id,
          })
          .from(credit_transactions)
          .where(
            candidatePaymentIds.length === 1
              ? eq(credit_transactions.stripe_payment_id, paymentId)
              : or(
                  ...candidatePaymentIds.map(candidatePaymentId =>
                    eq(credit_transactions.stripe_payment_id, candidatePaymentId)
                  )
                )
          )
          .orderBy(
            sql`CASE WHEN ${credit_transactions.stripe_payment_id} = ${paymentId} THEN 0 ELSE 1 END`
          )
          .limit(1)
      )[0] ?? null;

    const existingGrant = await findGrant();
    if (existingGrant) {
      const replay = asAlreadyProcessed(existingGrant);
      await enqueueBouncerPurchase(tx, existingGrant.stripePaymentId ?? paymentId);
      return replay;
    }
    const refundEvent = await findEffectiveStoreCreditRefundEvent(tx, refundLookupTransaction);
    if (refundEvent) {
      throw new Error(STORE_PURCHASE_REFUNDED_MESSAGE);
    }

    const didGrant = await processTopUp(
      user,
      amountCents,
      {
        type: 'stripe',
        stripe_payment_id: paymentId,
      },
      {
        dbOrTx: tx,
        creditTransactionId: attemptedCreditTransactionId,
        creditDescription: creditDescriptionForProvider(purchase.paymentProvider),
        skipPostTopUpFreeStuff: true,
        paidCredit: {
          source: isAppStore ? 'apple' : 'google_play',
          purchasedAt: purchase.purchasedAtIso,
          terms: purchase.paidCreditTerms,
        },
      }
    );

    if (didGrant) {
      const priorProductionGrant =
        purchase.environment === 'Production'
          ? await tx
              .select({ id: kilo_pass_audit_log.id })
              .from(kilo_pass_audit_log)
              .where(
                and(
                  eq(kilo_pass_audit_log.kilo_user_id, user.id),
                  eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.StorePurchaseCompleted),
                  eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.Success),
                  storeCreditPackAuditMatchesSql(kilo_pass_audit_log.payload_json, {
                    environment: STORE_CREDIT_PACK_PRODUCTION_ENVIRONMENT,
                  })
                )
              )
              .limit(1)
          : [];

      // The store purchase audit trail shared with Kilo Pass. A credit pack has
      // no subscription, so only the user and the granted credit row are linked.
      await appendKiloPassAuditLog(tx, {
        action: KiloPassAuditLogAction.StorePurchaseCompleted,
        result: KiloPassAuditLogResult.Success,
        kiloUserId: user.id,
        relatedCreditTransactionId: attemptedCreditTransactionId,
        payload: createStoreCreditPackAuditPayload({
          paymentProvider: purchase.paymentProvider,
          productId: purchase.productId,
          providerTransactionId: canonicalProviderTransactionId,
          environment: purchase.environment,
          amountUsd,
          firstCreditPackPurchase:
            purchase.environment === 'Production' && priorProductionGrant.length === 0,
        }),
      });
      await enqueueBouncerPurchase(tx, paymentId);
      return {
        alreadyProcessed: false,
        amountUsd,
        amountMicrodollars,
        creditTransactionId: attemptedCreditTransactionId,
      };
    }

    // processTopUp returned false: this store transaction was already credited.
    // Reaching it with a processed refund event is a replayed completion of a
    // purchase the refund already clawed back, so it stays idempotent too. The
    // grant may have committed on a previous attempt whose bouncer enqueue was
    // lost, so re-attempt the idempotent enqueue here rather than skip it.
    const replayGrant = await findGrant();
    const replay = asAlreadyProcessed(replayGrant);
    await enqueueBouncerPurchase(tx, replayGrant?.stripePaymentId ?? paymentId);
    return replay;
  };

  return dbOrTx ? complete(dbOrTx) : db.transaction(complete);
}
