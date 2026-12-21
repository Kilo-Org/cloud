import {
  credit_transactions,
  kilo_pass_audit_log,
  kilo_pass_store_events,
  store_credit_purchase_aliases,
} from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import { and, eq, exists, inArray, or, sql } from 'drizzle-orm';

import { enqueueCreditEvent } from '@kilocode/web-shared/lib/bouncer/credit-events';
import { processTopUp } from '@kilocode/web-shared/lib/credits';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassPaymentProvider,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { appendKiloPassAuditLog } from '@kilocode/web-shared/lib/kilo-pass/issuance';

import {
  findEffectiveStoreCreditRefundEvent,
  lockStoreCreditPurchase,
  STORE_PURCHASE_REFUNDED_MESSAGE,
} from './store-refund';
import { StoreCreditPurchaseOwnedByAnotherAccountError } from './store-purchase-errors';
import { recordStoreCreditPurchaseAliases } from './store-purchase-aliases';
import {
  storeCreditPaymentId,
  storeCreditProviderTransactionIdFromPaymentId,
} from './store-products';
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
 * The Google Play order ids a notification already associated with this raw
 * purchase token. A legacy grant keyed by the order id has no digest alias yet,
 * so a retry that can only name the digest resolves the order id here before it
 * locks or grants anything. The token is only an equality predicate on the
 * indexed store-event column and is never returned.
 */
async function findGooglePlayOrderIdsForPurchaseToken(
  tx: DrizzleTransaction,
  purchaseToken: string
): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ providerTransactionId: kilo_pass_store_events.provider_transaction_id })
    .from(kilo_pass_store_events)
    .where(
      and(
        eq(kilo_pass_store_events.payment_provider, KiloPassPaymentProvider.GooglePlay),
        eq(kilo_pass_store_events.provider_subscription_id, purchaseToken)
      )
    );
  return [
    ...new Set(
      rows
        .map(row => row.providerTransactionId?.trim() ?? '')
        .filter(
          providerTransactionId =>
            providerTransactionId.length > 0 && providerTransactionId !== purchaseToken
        )
    ),
  ];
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

  // Google Play documents orderId as optional while the purchase token is
  // always present for the purchase. Keying on the order id when Play returns
  // one lets a retry or concurrent completion that omits it acquire a
  // different lock and grant a second time, so a purchase carrying a token is
  // always keyed by the token's non-reversible digest. The raw token never
  // becomes a lock key, ledger value, audit field, or reported error.
  const googlePlayPurchaseToken =
    purchase.paymentProvider === KiloPassPaymentProvider.GooglePlay &&
    typeof purchase.googlePlayPurchaseToken === 'string' &&
    purchase.googlePlayPurchaseToken.length > 0
      ? purchase.googlePlayPurchaseToken
      : null;
  const canonicalProviderTransactionId = googlePlayPurchaseToken
    ? googlePlayCreditProviderTransactionId({ purchaseToken: googlePlayPurchaseToken })
    : purchase.providerTransactionId;
  const providerOrderId =
    purchase.paymentProvider === KiloPassPaymentProvider.GooglePlay &&
    purchase.providerTransactionId !== canonicalProviderTransactionId &&
    purchase.providerTransactionId !== googlePlayPurchaseToken
      ? purchase.providerTransactionId
      : null;

  const paymentId = storeCreditPaymentId(purchase.paymentProvider, canonicalProviderTransactionId);
  const amountUsd = purchase.amountUsd * purchase.quantity;
  const amountCents = roundUsdToCents(amountUsd);
  const amountMicrodollars = purchase.amountMicrodollars;
  const isAppStore = purchase.paymentProvider === KiloPassPaymentProvider.AppStore;

  const attemptedCreditTransactionId = crypto.randomUUID();
  // The refund event table stores the raw Play purchase token by design, so the
  // refund lookup also matches the raw token (and the canonical digest). It may
  // reach this SELECT only: the token never becomes a lock key or a ledger value.
  const refundLookupTransaction = {
    paymentProvider: purchase.paymentProvider,
    providerTransactionIds: [
      ...new Set([
        ...storeCreditRefundLookupProviderTransactionIds(purchase),
        canonicalProviderTransactionId,
      ]),
    ],
  };

  type ExistingGrant = {
    id: string;
    kiloUserId: string;
    stripePaymentId: string | null;
  };

  const asAlreadyProcessed = (existing: ExistingGrant | null) => {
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
    // A retry that carries only the token digest has no order id of its own.
    // If a store event already recorded the order id for this token, its legacy
    // order-id-keyed grant must be resolved and locked together with the digest.
    const mappedOrderIds =
      googlePlayPurchaseToken && providerOrderId === null
        ? await findGooglePlayOrderIdsForPurchaseToken(tx, googlePlayPurchaseToken)
        : [];
    const providerTransactionIdCandidates = [
      ...new Set([
        canonicalProviderTransactionId,
        purchase.providerTransactionId,
        ...mappedOrderIds,
      ]),
    ].filter(
      providerTransactionId =>
        providerTransactionId.length > 0 && providerTransactionId !== googlePlayPurchaseToken
    );
    const candidatePaymentIds = providerTransactionIdCandidates.map(id =>
      storeCreditPaymentId(purchase.paymentProvider, id)
    );
    const storeTransaction = {
      paymentProvider: purchase.paymentProvider,
      providerTransactionIds: providerTransactionIdCandidates,
    };
    const mappedOrderId = mappedOrderIds.length === 1 ? mappedOrderIds[0] : null;
    const resolvedProviderOrderId =
      providerOrderId ??
      (mappedOrderId && mappedOrderId !== canonicalProviderTransactionId ? mappedOrderId : null);

    await lockStoreCreditPurchase(tx, storeTransaction);

    // Apple and Google purchases for the same user share this lock. The first
    // grant's audit marker commits or rolls back with its credits.
    if (purchase.environment === 'Production') {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`store-credit-first-purchase:${user.id}`}, 0))`
      );
    }

    const findGrant = async (): Promise<ExistingGrant | null> => {
      const rows = await tx
        .select({
          id: credit_transactions.id,
          kiloUserId: credit_transactions.kilo_user_id,
          stripePaymentId: credit_transactions.stripe_payment_id,
        })
        .from(credit_transactions)
        .where(
          or(
            inArray(credit_transactions.stripe_payment_id, candidatePaymentIds),
            exists(
              tx
                .select({ id: store_credit_purchase_aliases.id })
                .from(store_credit_purchase_aliases)
                .where(
                  and(
                    eq(store_credit_purchase_aliases.payment_provider, purchase.paymentProvider),
                    inArray(
                      store_credit_purchase_aliases.provider_transaction_id,
                      providerTransactionIdCandidates
                    ),
                    eq(store_credit_purchase_aliases.credit_transaction_id, credit_transactions.id)
                  )
                )
            )
          )
        );
      return rows.find(row => row.stripePaymentId === paymentId) ?? rows[0] ?? null;
    };

    /**
     * Persists every other id this purchase is known by against the credit row
     * that owns it. A legacy order-id-keyed row thus gains the token digest
     * alias, so a later retry that only has the digest finds it instead of
     * granting the purchase again.
     */
    const recordAliasesForGrant = async (grant: ExistingGrant) => {
      if (purchase.paymentProvider !== KiloPassPaymentProvider.GooglePlay) return;
      const grantIdentity = grant.stripePaymentId
        ? storeCreditProviderTransactionIdFromPaymentId(
            purchase.paymentProvider,
            grant.stripePaymentId
          )
        : null;
      await recordStoreCreditPurchaseAliases(tx, {
        paymentProvider: purchase.paymentProvider,
        providerTransactionIds: providerTransactionIdCandidates.filter(
          providerTransactionId => providerTransactionId !== grantIdentity
        ),
        creditTransactionId: grant.id,
      });
    };

    /**
     * A grant first completed without the Play order id gains it when a later
     * retry reports it, so the audit trail and the web-tip refund lookup keep
     * the order id alongside the canonical digest.
     */
    const recordAuditOrderId = async (grant: ExistingGrant) => {
      if (!resolvedProviderOrderId) return;
      const payload = JSON.stringify({ providerOrderId: resolvedProviderOrderId });
      await tx
        .update(kilo_pass_audit_log)
        .set({
          payload_json: sql`${kilo_pass_audit_log.payload_json} || ${payload}::jsonb`,
        })
        .where(
          and(
            eq(kilo_pass_audit_log.related_credit_transaction_id, grant.id),
            eq(kilo_pass_audit_log.action, KiloPassAuditLogAction.StorePurchaseCompleted),
            eq(kilo_pass_audit_log.result, KiloPassAuditLogResult.Success),
            sql`${kilo_pass_audit_log.payload_json}->>'providerTransactionId' <> ${resolvedProviderOrderId}::text`,
            sql`NOT (${kilo_pass_audit_log.payload_json} @> ${payload}::jsonb)`
          )
        );
    };

    const existingGrant = await findGrant();
    const refundEvent = await findEffectiveStoreCreditRefundEvent(tx, refundLookupTransaction);
    if (refundEvent && !existingGrant) {
      throw new Error(STORE_PURCHASE_REFUNDED_MESSAGE);
    }
    if (existingGrant) {
      const replay = asAlreadyProcessed(existingGrant);
      await recordAliasesForGrant(existingGrant);
      await recordAuditOrderId(existingGrant);
      await enqueueBouncerPurchase(tx, existingGrant.stripePaymentId ?? paymentId);
      return replay;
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
                  sql`${kilo_pass_audit_log.payload_json} @> '{"kind":"store_credit_pack","environment":"Production"}'::jsonb`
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
        payload: {
          kind: 'store_credit_pack',
          paymentProvider: purchase.paymentProvider,
          productId: purchase.productId,
          providerTransactionId: canonicalProviderTransactionId,
          ...(resolvedProviderOrderId ? { providerOrderId: resolvedProviderOrderId } : {}),
          environment: purchase.environment,
          amountUsd,
          ...(purchase.environment === 'Production' && priorProductionGrant.length === 0
            ? { firstCreditPackPurchase: true }
            : {}),
        },
      });
      await recordAliasesForGrant({
        id: attemptedCreditTransactionId,
        kiloUserId: user.id,
        stripePaymentId: paymentId,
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
    const fallbackGrant = await findGrant();
    const replay = asAlreadyProcessed(fallbackGrant);
    if (fallbackGrant) {
      await recordAliasesForGrant(fallbackGrant);
      await recordAuditOrderId(fallbackGrant);
    }
    await enqueueBouncerPurchase(tx, fallbackGrant?.stripePaymentId ?? paymentId);
    return replay;
  };

  return dbOrTx ? complete(dbOrTx) : db.transaction(complete);
}
