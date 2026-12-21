import 'server-only';

import type Stripe from 'stripe';

import {
  sendMissedServiceFeeAlert,
  type MissedServiceFeeAlertInput,
} from '@kilocode/web-shared/lib/service-fees/alerts';
import { SERVICE_FEE_SUPPORTED_CURRENCY } from '@kilocode/web-shared/lib/service-fees/types';

export type StripeSubscriptionRetrieveClient = {
  subscriptions?: {
    retrieve(id: string): Promise<Stripe.Subscription>;
  };
};

export async function loadSubscription(
  invoice: Stripe.Invoice,
  stripe: StripeSubscriptionRetrieveClient
): Promise<Stripe.Subscription | null> {
  const reference = invoice.parent?.subscription_details?.subscription;
  if (!reference) return null;
  if (typeof reference !== 'string') return reference;
  if (!stripe.subscriptions?.retrieve) return null;
  try {
    return await stripe.subscriptions.retrieve(reference);
  } catch {
    return null;
  }
}

export function customerId(
  customer: string | Stripe.Customer | Stripe.DeletedCustomer | null | undefined
): string | null {
  if (typeof customer === 'string' && customer.trim()) return customer;
  if (customer && typeof customer === 'object' && 'id' in customer && customer.id) {
    return customer.id;
  }
  return null;
}

export function unixToDate(value: number | null | undefined): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value * 1000);
}

export async function alertSafely(params: {
  assessmentKey: string;
  flow: MissedServiceFeeAlertInput['flow'];
  kiloUserId?: string | null;
  organizationId?: string | null;
  stripeInvoiceId?: string | null;
  stripePaymentIntentId?: string | null;
  stripeChargeId?: string | null;
  livemode?: boolean;
  eligibleSubtotalMinor: number;
  expectedFeeMinor: number;
  failureCode: string;
  deps: { sendAlert?: (input: MissedServiceFeeAlertInput) => Promise<void> };
  now: Date;
}): Promise<void> {
  const sendAlert = params.deps.sendAlert ?? sendMissedServiceFeeAlert;
  try {
    await sendAlert({
      assessmentKey: params.assessmentKey,
      flow: params.flow,
      kiloUserId: params.kiloUserId,
      organizationId: params.organizationId,
      stripeInvoiceId: params.stripeInvoiceId,
      stripePaymentIntentId: params.stripePaymentIntentId,
      stripeChargeId: params.stripeChargeId,
      livemode: params.livemode,
      eligibleSubtotalMinor: params.eligibleSubtotalMinor,
      expectedFeeMinor: params.expectedFeeMinor,
      currency: SERVICE_FEE_SUPPORTED_CURRENCY,
      failureCode: params.failureCode,
      attemptedAt: params.now,
    });
  } catch {
    // Alert failure must not change the service-fee outcome.
  }
}
