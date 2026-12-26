/**
 * Client-safe taxonomy shared by the promotional credit service and UI.
 * Keep this module pure: no server-only, Node, or database imports.
 */
export const PROMO_REDEMPTION_ERROR_CODES = {
  disabled: 'disabled',
  not_found: 'not_found',
  invalid: 'invalid',
  expired: 'expired',
  missing_amount: 'missing_amount',
  cap_reached: 'cap_reached',
  already_applied: 'already_applied',
  organization_only: 'organization_only',
  individual_only: 'individual_only',
  requirement_not_met: 'requirement_not_met',
  failed_to_apply: 'failed_to_apply',
  unexpected_failure: 'unexpected_failure',
} as const;

export type PromoRedemptionErrorCode =
  (typeof PROMO_REDEMPTION_ERROR_CODES)[keyof typeof PROMO_REDEMPTION_ERROR_CODES];

const PROMO_REDEMPTION_ERROR_CODE_VALUES = new Set<string>(
  Object.values(PROMO_REDEMPTION_ERROR_CODES)
);

export function isPromoRedemptionErrorCode(value: unknown): value is PromoRedemptionErrorCode {
  return typeof value === 'string' && PROMO_REDEMPTION_ERROR_CODE_VALUES.has(value);
}
