import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import {
  canCancelKiloPassSubscription,
  canResumeCancelledKiloPassSubscription,
  canResumePausedKiloPassSubscription,
} from '@kilocode/app-shared/commerce';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** A live pass, as `kiloPass.getState` reports it. */
export type KiloPassSubscriptionState = NonNullable<
  RouterOutputs['kiloPass']['getState']['subscription']
>;

export type KiloPassBillingEntry =
  RouterOutputs['kiloPass']['getBillingHistory']['entries'][number];

export type KiloPassCreditEntry = RouterOutputs['kiloPass']['getCreditHistory']['entries'][number];

/** Which management action the app can offer for this pass, if any. */
export type KiloPassManagementAction = 'cancel' | 'resume-cancelled' | 'resume-paused' | 'none';

/**
 * The one action the pass needs, chosen from the state its provider reports.
 *
 * A pass the App Store or Play sold has no action here: the server rejects every
 * Stripe control for it, and Kilo Pass is no longer sold in either store, so
 * nothing in the app changes it. The order matches the web console — a pause
 * outranks a pending cancellation, which outranks cancelling.
 */
export function selectKiloPassManagementAction(subscription: {
  paymentProvider: string;
  status: string;
  cancelAtPeriodEnd: boolean;
}): KiloPassManagementAction {
  if (isStoreManagedPass(subscription)) {
    return 'none';
  }
  if (canResumePausedKiloPassSubscription(subscription)) {
    return 'resume-paused';
  }
  if (canResumeCancelledKiloPassSubscription(subscription)) {
    return 'resume-cancelled';
  }
  if (canCancelKiloPassSubscription(subscription)) {
    return 'cancel';
  }
  return 'none';
}

/** Whether the pass was sold by a store rather than by kilo.ai's own checkout. */
export function isStoreManagedPass(subscription: { paymentProvider: string }): boolean {
  return subscription.paymentProvider !== 'stripe';
}
