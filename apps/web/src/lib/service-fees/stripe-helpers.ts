import 'server-only';

import type Stripe from 'stripe';
import { captureException } from '@sentry/nextjs';

import {
  sendMissedServiceFeeAlert,
  type MissedServiceFeeAlertInput,
} from '@kilocode/web-shared/lib/service-fees/alerts';
import { SERVICE_FEE_SUPPORTED_CURRENCY } from '@kilocode/web-shared/lib/service-fees/types';
import { customerId, unixToDate } from '@kilocode/web-shared/lib/service-fees/values';

export { customerId, unixToDate };

export type StripeSubscriptionRetrieveClient = {
  subscriptions?: {
    retrieve(id: string): Promise<Stripe.Subscription>;
  };
};

function isStripeResourceMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'resource_missing'
  );
}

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
  } catch (error) {
    if (!isStripeResourceMissing(error)) {
      captureException(error, {
        tags: { source: 'service_fee_load_subscription' },
        extra: {
          stripeInvoiceId: invoice.id ?? null,
          stripeSubscriptionId: reference,
        },
      });
    }
    return null;
  }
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
