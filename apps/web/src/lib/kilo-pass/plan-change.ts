type PlanChangeEligibilityInput = {
  status: string;
  cancelAtPeriodEnd: boolean;
};

/**
 * Single source of truth for Kilo Pass plan-change eligibility and the
 * rejection copy shown by both the web UI and the tRPC mutation.
 */
export function getKiloPassPlanChangeBlockedReason(
  subscription: PlanChangeEligibilityInput
): string | null {
  if (subscription.status !== 'active') {
    return 'Your Kilo Pass subscription is not active. Only active subscriptions can change plans.';
  }

  if (subscription.cancelAtPeriodEnd) {
    return 'Your Kilo Pass is set to cancel. Resume your subscription before changing plans.';
  }

  return null;
}
