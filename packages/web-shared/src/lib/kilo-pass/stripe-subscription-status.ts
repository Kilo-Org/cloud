import { isKiloPassSubscriptionEndedStatus } from '@kilocode/app-shared/commerce';

export function isStripeSubscriptionEnded(status: string): boolean {
  return isKiloPassSubscriptionEndedStatus(status);
}
