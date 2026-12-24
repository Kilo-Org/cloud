import type { PromoCreditCategoryConfig } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import { PROMO_CREDIT_EXPIRY_HRS } from '@kilocode/web-shared/lib/constants';
import { LEGACY_WELCOME_PROMO_CATEGORIES } from '@kilocode/web-shared/lib/legacyWelcomeCreditCategories';

export const promoCategoriesOld: PromoCreditCategoryConfig[] = [
  ...LEGACY_WELCOME_PROMO_CATEGORIES,
  {
    credit_category: 'multiplier-promo',
    description: 'Special multiplier promotion for the week of 2025-07-28',
    expiry_hours: PROMO_CREDIT_EXPIRY_HRS,
    is_idempotent: false,
    obsolete: true,
  },
];
