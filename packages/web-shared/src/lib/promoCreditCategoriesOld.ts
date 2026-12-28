import type { PromoCreditCategoryConfig } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import { PROMO_CREDIT_EXPIRY_HRS } from '@kilocode/web-shared/lib/constants';
import { LEGACY_WELCOME_PROMO_CATEGORIES } from '@kilocode/web-shared/lib/legacyWelcomeCreditCategories';

// The obsolete catalogue historically listed `automatic-welcome-credits` after
// `multiplier-promo`; keep that order while deriving the entries from the
// legacy welcome registry.
const beforeMultiplier = LEGACY_WELCOME_PROMO_CATEGORIES.slice(0, -1);
const afterMultiplier = LEGACY_WELCOME_PROMO_CATEGORIES.slice(-1);

export const promoCategoriesOld: PromoCreditCategoryConfig[] = [
  ...beforeMultiplier,
  {
    credit_category: 'multiplier-promo',
    description: 'Special multiplier promotion for the week of 2025-07-28',
    expiry_hours: PROMO_CREDIT_EXPIRY_HRS,
    is_idempotent: false,
    obsolete: true,
    revenue_kpi_multiplier_group: 'core',
  },
  ...afterMultiplier,
];
