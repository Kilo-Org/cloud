import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { isStripeSubscriptionEnded } from '@kilocode/web-shared/lib/kilo-pass/stripe-subscription-status';

import { formatIsoDateLabel } from './nextBonusCreditsLabels';
import type { KiloPassSubscription } from './kiloPassSubscription';
import { getTierName } from './utils';

type BadgeVariant = 'default' | 'secondary' | 'destructive';

export type KiloPassSubscriptionStatusView =
  | {
      kind: 'pending_cancellation';
      label: 'Cancellation scheduled';
      badgeVariant: BadgeVariant;
      needsPaymentFix: false;
      isEnded: false;
      isPendingCancellation: true;
    }
  | {
      kind: 'ended';
      label: 'Ended';
      badgeVariant: BadgeVariant;
      needsPaymentFix: false;
      isEnded: true;
      isPendingCancellation: false;
    }
  | {
      kind: 'active';
      label: 'Active';
      badgeVariant: BadgeVariant;
      needsPaymentFix: false;
      isEnded: false;
      isPendingCancellation: false;
    }
  | {
      kind: 'trialing';
      label: 'Trialing';
      badgeVariant: BadgeVariant;
      needsPaymentFix: false;
      isEnded: false;
      isPendingCancellation: false;
    }
  | {
      kind: 'past_due';
      label: 'Payment past due';
      badgeVariant: BadgeVariant;
      needsPaymentFix: true;
      isEnded: false;
      isPendingCancellation: false;
    }
  | {
      kind: 'incomplete';
      label: 'Payment incomplete';
      badgeVariant: BadgeVariant;
      needsPaymentFix: true;
      isEnded: false;
      isPendingCancellation: false;
    }
  | {
      kind: 'paused';
      label: 'Paused';
      badgeVariant: BadgeVariant;
      needsPaymentFix: false;
      isEnded: false;
      isPendingCancellation: false;
    }
  | {
      kind: 'unknown';
      label: 'Active';
      badgeVariant: BadgeVariant;
      needsPaymentFix: false;
      isEnded: false;
      isPendingCancellation: false;
    };

export type KiloPassSubscriptionAlertView =
  | {
      kind: 'paused';
      variant: 'default';
      title: 'Subscription paused';
      description: string;
    }
  | {
      kind: 'past_due';
      variant: 'warning';
      title: 'Payment problem';
      description: "We couldn't process your latest Kilo Pass payment. Update your payment method in Stripe to keep your subscription active.";
    }
  | {
      kind: 'incomplete';
      variant: 'warning';
      title: 'Payment incomplete';
      description: "Your Kilo Pass subscription was created, but the payment wasn't completed. Finish payment in Stripe to activate your subscription.";
    };

export type KiloPassSubscriptionInfoView = {
  header: {
    tierLabel: string;
    cadenceLabel: 'Monthly' | 'Yearly';
  };
  status: KiloPassSubscriptionStatusView;
  alerts: readonly KiloPassSubscriptionAlertView[];

  dates: {
    nextBillingDateLabel: string | null;
  };

  pendingCancellation: {
    accessActiveUntilLabel: string;
  } | null;

  actions: {
    resume: { label: 'Resume subscription' } | null;
    resumePaused: { label: 'Resume subscription' } | null;
    cancel: { label: 'Cancel subscription' } | null;
  };
};

function getCadenceLabel(cadence: KiloPassCadence): 'Monthly' | 'Yearly' {
  return cadence === KiloPassCadence.Monthly ? 'Monthly' : 'Yearly';
}

export function getKiloPassSubscriptionStatusView(subscription: {
  status: string;
  cancelAtPeriodEnd: boolean;
}): KiloPassSubscriptionStatusView {
  const isEnded = isStripeSubscriptionEnded(subscription.status);

  if (subscription.cancelAtPeriodEnd) {
    return {
      kind: 'pending_cancellation',
      label: 'Cancellation scheduled',
      badgeVariant: 'secondary',
      needsPaymentFix: false,
      isEnded: false,
      isPendingCancellation: true,
    };
  }

  if (isEnded) {
    return {
      kind: 'ended',
      label: 'Ended',
      badgeVariant: 'secondary',
      needsPaymentFix: false,
      isEnded: true,
      isPendingCancellation: false,
    };
  }

  if (subscription.status === 'active') {
    return {
      kind: 'active',
      label: 'Active',
      badgeVariant: 'default',
      needsPaymentFix: false,
      isEnded: false,
      isPendingCancellation: false,
    };
  }

  if (subscription.status === 'trialing') {
    return {
      kind: 'trialing',
      label: 'Trialing',
      badgeVariant: 'default',
      needsPaymentFix: false,
      isEnded: false,
      isPendingCancellation: false,
    };
  }

  if (subscription.status === 'past_due') {
    return {
      kind: 'past_due',
      label: 'Payment past due',
      badgeVariant: 'destructive',
      needsPaymentFix: true,
      isEnded: false,
      isPendingCancellation: false,
    };
  }

  if (subscription.status === 'incomplete') {
    return {
      kind: 'incomplete',
      label: 'Payment incomplete',
      badgeVariant: 'destructive',
      needsPaymentFix: true,
      isEnded: false,
      isPendingCancellation: false,
    };
  }

  if (subscription.status === 'paused') {
    return {
      kind: 'paused',
      label: 'Paused',
      badgeVariant: 'secondary',
      needsPaymentFix: false,
      isEnded: false,
      isPendingCancellation: false,
    };
  }

  return {
    kind: 'unknown',
    label: 'Active',
    badgeVariant: 'secondary',
    needsPaymentFix: false,
    isEnded: false,
    isPendingCancellation: false,
  };
}

export function getKiloPassSubscriptionPaymentAlert(
  status: KiloPassSubscriptionStatusView
): Extract<KiloPassSubscriptionAlertView, { kind: 'past_due' | 'incomplete' }> | null {
  if (status.kind === 'past_due') {
    return {
      kind: 'past_due',
      variant: 'warning',
      title: 'Payment problem',
      description:
        "We couldn't process your latest Kilo Pass payment. Update your payment method in Stripe to keep your subscription active.",
    };
  }
  if (status.kind === 'incomplete') {
    return {
      kind: 'incomplete',
      variant: 'warning',
      title: 'Payment incomplete',
      description:
        "Your Kilo Pass subscription was created, but the payment wasn't completed. Finish payment in Stripe to activate your subscription.",
    };
  }
  return null;
}

export function deriveKiloPassSubscriptionInfoView(
  subscription: KiloPassSubscription
): KiloPassSubscriptionInfoView {
  const tierLabel = getTierName(subscription.tier);
  const cadenceLabel = getCadenceLabel(subscription.cadence);

  const status = getKiloPassSubscriptionStatusView(subscription);
  const nextBillingDateLabel = formatIsoDateLabel({ iso: subscription.nextBillingAt });

  const alerts: KiloPassSubscriptionAlertView[] = [];
  if (status.kind === 'paused') {
    const resumeDateLabel = formatIsoDateLabel({ iso: subscription.resumesAt });
    const description = resumeDateLabel
      ? `Your subscription is paused. It will automatically resume on ${resumeDateLabel}.`
      : 'Your subscription is paused.';
    alerts.push({
      kind: 'paused',
      variant: 'default',
      title: 'Subscription paused',
      description,
    });
  }
  const paymentAlert = getKiloPassSubscriptionPaymentAlert(status);
  if (paymentAlert) {
    alerts.push(paymentAlert);
  }

  const pendingCancellation =
    status.kind === 'pending_cancellation' && nextBillingDateLabel
      ? { accessActiveUntilLabel: nextBillingDateLabel }
      : null;

  const canCancelSubscription =
    (subscription.status === 'active' ||
      subscription.status === 'paused' ||
      subscription.status === 'past_due') &&
    !subscription.cancelAtPeriodEnd;
  const canResumeSubscription = !status.isEnded && subscription.cancelAtPeriodEnd;
  const canResumePausedSubscription = subscription.status === 'paused';

  return {
    header: {
      tierLabel,
      cadenceLabel,
    },
    status,
    alerts,
    dates: {
      nextBillingDateLabel,
    },
    pendingCancellation,
    actions: {
      resume: canResumeSubscription ? { label: 'Resume subscription' } : null,
      resumePaused: canResumePausedSubscription ? { label: 'Resume subscription' } : null,
      cancel: canCancelSubscription ? { label: 'Cancel subscription' } : null,
    },
  };
}
