import { getKiloPassPlanChangeBlockedReason } from '@/lib/kilo-pass/plan-change-eligibility';

import type { KiloPassSubscription } from './kiloPassSubscription';

export function getPlanChangeBlockedReason(
  subscription: Pick<KiloPassSubscription, 'status' | 'cancelAtPeriodEnd'>
): string | null {
  return getKiloPassPlanChangeBlockedReason(subscription);
}
