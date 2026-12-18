import type { PaidCreditSource, PaidCreditTerms } from '@kilocode/web-shared/lib/paidCreditPolicy';

export const PAID_CREDIT_EXPIRATION_EFFECTIVE_AT = '2026-10-27T12:00:00Z';
const PAID_CREDIT_EXPIRATION_EFFECTIVE_TIME = new Date(
  PAID_CREDIT_EXPIRATION_EFFECTIVE_AT
).getTime();

export function getPaidCreditTerms(
  source: PaidCreditSource,
  purchasedAt: Date | string = new Date()
): PaidCreditTerms {
  if (source === 'apple') return 'apple_exempt';
  const purchaseTime = new Date(purchasedAt).getTime();
  return Number.isFinite(purchaseTime) && purchaseTime >= PAID_CREDIT_EXPIRATION_EFFECTIVE_TIME
    ? 'one_year'
    : 'legacy';
}
