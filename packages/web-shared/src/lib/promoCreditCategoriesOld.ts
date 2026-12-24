import type { PromoCreditCategoryConfig } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import {
  PROMO_CREDIT_EXPIRY_HRS,
  WELCOME_CREDIT_EXPIRY_HRS,
} from '@kilocode/web-shared/lib/constants';

export const promoCategoriesOld: PromoCreditCategoryConfig[] = [
  {
    credit_category: 'welcome20',
    adminUI_label: '$20 - New User Credits',
    amount_usd: 20,
    description: 'Credit for new users who got $0',
    obsolete: true,
    is_welcome_credit: true,
  },
  {
    credit_category: 'welcome15',
    adminUI_label: '$15 - New User Credits',
    amount_usd: 15,
    description: 'Credit for new users who already got $5',
    obsolete: true,
    is_welcome_credit: true,
  },
  {
    credit_category: 'stytch-validation',
    description: 'Free credits for passing Stytch fraud detection.',
    amount_usd: 5,
    is_idempotent: true,
    obsolete: true,
    is_welcome_credit: true,
  },
  {
    credit_category: 'card-validation-no-stytch',
    description: 'Free credits for passing card validation without prior Stytch validation.',
    amount_usd: 20,
    is_idempotent: true,
    obsolete: true,
    is_welcome_credit: true,
  },
  {
    credit_category: 'card-validation-upgrade',
    description:
      'Upgrade credits for passing card validation after having already passed Stytch validation.',
    amount_usd: 15,
    is_idempotent: true,
    obsolete: true,
    is_welcome_credit: true,
  },
  {
    credit_category: 'multiplier-promo',
    description: 'Special multiplier promotion for the week of 2025-07-28',
    expiry_hours: PROMO_CREDIT_EXPIRY_HRS,
    is_idempotent: false,
    obsolete: true,
  },
  {
    credit_category: 'automatic-welcome-credits',
    description: 'Free credits for new users who pass both Turnstile and Stytch validation.',
    amount_usd: 1.25,
    is_idempotent: true,
    expiry_hours: WELCOME_CREDIT_EXPIRY_HRS,
    obsolete: true,
    is_welcome_credit: true,
  },
];
