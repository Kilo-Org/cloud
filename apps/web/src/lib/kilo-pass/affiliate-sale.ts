import 'server-only';

import type Stripe from 'stripe';

import { runAfterResponse } from '@/lib/after-response';
import {
  buildAffiliateEventDedupeKey,
  enqueueAffiliateEventForUser,
} from '@/lib/impact/affiliate-events';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

const logWarning = sentryLogger('kilo-pass-affiliate-sale', 'warning');

export type KiloPassAffiliateSaleContext = {
  userId: string;
  tier: KiloPassTier;
  cadence: KiloPassCadence;
  itemSku?: string;
};

const KILO_PASS_AFFILIATE_SALE_REPORTING = {
  [KiloPassTier.Tier19]: {
    [KiloPassCadence.Monthly]: {
      itemCategory: 'kilo-pass-tier-19-monthly',
      itemName: 'Kilo Pass Tier 19 Monthly',
    },
    [KiloPassCadence.Yearly]: {
      itemCategory: 'kilo-pass-tier-19-yearly',
      itemName: 'Kilo Pass Tier 19 Yearly',
    },
  },
  [KiloPassTier.Tier49]: {
    [KiloPassCadence.Monthly]: {
      itemCategory: 'kilo-pass-tier-49-monthly',
      itemName: 'Kilo Pass Tier 49 Monthly',
    },
    [KiloPassCadence.Yearly]: {
      itemCategory: 'kilo-pass-tier-49-yearly',
      itemName: 'Kilo Pass Tier 49 Yearly',
    },
  },
  [KiloPassTier.Tier199]: {
    [KiloPassCadence.Monthly]: {
      itemCategory: 'kilo-pass-tier-199-monthly',
      itemName: 'Kilo Pass Tier 199 Monthly',
    },
    [KiloPassCadence.Yearly]: {
      itemCategory: 'kilo-pass-tier-199-yearly',
      itemName: 'Kilo Pass Tier 199 Yearly',
    },
  },
} satisfies Record<
  KiloPassTier,
  Record<KiloPassCadence, { itemCategory: string; itemName: string }>
>;

export function getKiloPassAffiliateSaleReportingFields(context: KiloPassAffiliateSaleContext) {
  const reportingFields = KILO_PASS_AFFILIATE_SALE_REPORTING[context.tier][context.cadence];
  return context.itemSku ? { ...reportingFields, itemSku: context.itemSku } : reportingFields;
}

function getChargeId(charge: string | Stripe.Charge | null | undefined): string | null {
  if (typeof charge === 'string') return charge;
  return charge?.id ?? null;
}

function getLegacyInvoiceChargeId(invoice: Stripe.Invoice): string | null {
  const invoiceCharge = 'charge' in invoice ? invoice.charge : null;
  if (typeof invoiceCharge === 'string') return invoiceCharge;
  if (
    invoiceCharge &&
    typeof invoiceCharge === 'object' &&
    'id' in invoiceCharge &&
    typeof invoiceCharge.id === 'string'
  ) {
    return invoiceCharge.id;
  }
  return null;
}

async function getRecoverableStripeChargeId(params: {
  invoice: Stripe.Invoice;
  stripe: Stripe;
}): Promise<string | null> {
  const { invoice, stripe } = params;
  const paymentIntentIds: string[] = [];

  for (const invoicePayment of invoice.payments?.data ?? []) {
    if (invoicePayment.status !== 'paid') continue;

    const payment = invoicePayment.payment;
    if (payment.type === 'charge') {
      const chargeId = getChargeId(payment.charge);
      if (chargeId) return chargeId;
      continue;
    }

    const rawPaymentIntent = payment.payment_intent;
    const expandedChargeId =
      typeof rawPaymentIntent === 'string' ? null : getChargeId(rawPaymentIntent?.latest_charge);
    if (expandedChargeId) return expandedChargeId;

    const paymentIntentId =
      typeof rawPaymentIntent === 'string' ? rawPaymentIntent : rawPaymentIntent?.id;
    if (paymentIntentId) paymentIntentIds.push(paymentIntentId);
  }

  const legacyChargeId = getLegacyInvoiceChargeId(invoice);
  if (legacyChargeId) return legacyChargeId;

  if (!stripe.paymentIntents?.retrieve) return null;

  for (const paymentIntentId of paymentIntentIds) {
    try {
      const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, {
        expand: ['latest_charge'],
      });
      const chargeId = getChargeId(paymentIntent.latest_charge);
      if (chargeId) return chargeId;
    } catch (error) {
      logWarning('Kilo Pass affiliate charge recovery failed', {
        stripe_invoice_id: invoice.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return null;
}

function getReportablePromoCode(invoice: Stripe.Invoice): string | null {
  for (const discount of invoice.discounts ?? []) {
    if (typeof discount === 'string' || !('promotion_code' in discount)) continue;

    const promotionCode = discount.promotion_code;
    if (!promotionCode || typeof promotionCode === 'string') continue;

    const code = promotionCode.code.trim();
    if (code) return code;
  }

  return null;
}

export async function enqueueKiloPassAffiliateSaleForInvoice(params: {
  eventId: string;
  invoice: Stripe.Invoice;
  stripe: Stripe;
  context: KiloPassAffiliateSaleContext | null;
  productAmountMinor: number;
}): Promise<void> {
  const { eventId, invoice, stripe, context, productAmountMinor } = params;
  if (!context || productAmountMinor <= 0) {
    return;
  }

  const userId = context.userId;
  const orderId = invoice.id;
  const eventDate =
    invoice.status_transitions?.paid_at != null
      ? new Date(invoice.status_transitions.paid_at * 1000)
      : new Date();
  const promoCode = getReportablePromoCode(invoice);
  const reportingFields = getKiloPassAffiliateSaleReportingFields(context);
  const dedupeKey = buildAffiliateEventDedupeKey({
    provider: 'impact',
    eventType: 'sale',
    entityId: orderId,
  });
  const amount = productAmountMinor / 100;
  const currencyCode = invoice.currency ?? 'usd';

  const logEnqueueFailure = (error: unknown) => {
    logWarning('Affiliate sale enqueue failed', {
      stripe_event_id: eventId,
      user_id: userId,
      error: error instanceof Error ? error.message : String(error),
    });
  };

  try {
    await runAfterResponse(async () => {
      try {
        const stripeChargeId = await getRecoverableStripeChargeId({ invoice, stripe });

        await enqueueAffiliateEventForUser({
          userId,
          provider: 'impact',
          eventType: 'sale',
          dedupeKey,
          eventDate,
          orderId,
          amount,
          currencyCode,
          ...reportingFields,
          ...(promoCode ? { promoCode } : {}),
          ...(stripeChargeId ? { stripeChargeId } : {}),
        });
      } catch (error) {
        logEnqueueFailure(error);
      }
    }).catch(logEnqueueFailure);
  } catch (error) {
    logEnqueueFailure(error);
  }
}
