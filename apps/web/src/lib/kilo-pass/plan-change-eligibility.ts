export type KiloPassPlanChangeSubscription = {
  status: string;
  cancelAtPeriodEnd: boolean;
};

export function getKiloPassPlanChangeBlockedReason(
  subscription: KiloPassPlanChangeSubscription
): string | null {
  if (subscription.status !== 'active') {
    return `Kilo Pass subscription is not active (status=${subscription.status}).`;
  }

  if (subscription.cancelAtPeriodEnd) {
    return 'Your Kilo Pass is set to cancel. Resume your subscription before changing plans.';
  }

  return null;
}
