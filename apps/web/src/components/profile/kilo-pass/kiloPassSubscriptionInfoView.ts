import { isKiloPassSubscriptionEndedStatus } from '@kilocode/worker-utils/kilo-pass-bonus-projection';

import { formatIsoDateLabel } from './nextBonusCreditsLabels';
import type { KiloPassSubscription } from './kiloPassSubscription';
import {
  canCancelKiloPassSubscription,
  canResumeCancelledKiloPassSubscription,
  canResumePausedKiloPassSubscription,
  getKiloPassTierDisplayName,
} from '@kilocode/app-shared/commerce';
import { formatKiloPassCadenceLabel } from '@/components/subscriptions/helpers';

export type KiloPassSubscriptionStatusView =
  | {
      kind: 'pending_cancellation';
      isEnded: false;
    }
  | {
      kind: 'ended';
      isEnded: true;
    }
  | {
      kind: 'active';
      isEnded: false;
    }
  | {
      kind: 'trialing';
      isEnded: false;
    }
  | {
      kind: 'past_due';
      isEnded: false;
    }
  | {
      kind: 'incomplete';
      isEnded: false;
    }
  | {
      kind: 'paused';
      isEnded: false;
    }
  | {
      kind: 'unknown';
      isEnded: false;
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

export function getKiloPassSubscriptionStatusView(subscription: {
  status: string;
  cancelAtPeriodEnd: boolean;
}): KiloPassSubscriptionStatusView {
  const isEnded = isKiloPassSubscriptionEndedStatus(subscription.status);

  if (subscription.cancelAtPeriodEnd) {
    return {
      kind: 'pending_cancellation',
      isEnded: false,
    };
  }

  if (isEnded) {
    return {
      kind: 'ended',
      isEnded: true,
    };
  }

  if (subscription.status === 'active') {
    return {
      kind: 'active',
      isEnded: false,
    };
  }

  if (subscription.status === 'trialing') {
    return {
      kind: 'trialing',
      isEnded: false,
    };
  }

  if (subscription.status === 'past_due') {
    return {
      kind: 'past_due',
      isEnded: false,
    };
  }

  if (subscription.status === 'incomplete') {
    return {
      kind: 'incomplete',
      isEnded: false,
    };
  }

  if (subscription.status === 'paused') {
    return {
      kind: 'paused',
      isEnded: false,
    };
  }

  return {
    kind: 'unknown',
    isEnded: false,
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
  const tierLabel = getKiloPassTierDisplayName(subscription.tier);
  const cadenceLabel = formatKiloPassCadenceLabel(subscription.cadence);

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

  const canCancelSubscription = canCancelKiloPassSubscription(subscription);
  const canResumeSubscription = canResumeCancelledKiloPassSubscription(subscription);
  const canResumePausedSubscription = canResumePausedKiloPassSubscription(subscription);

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
