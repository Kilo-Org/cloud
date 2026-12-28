import { WELCOME_CREDIT_EXPIRY_HRS } from '@kilocode/web-shared/lib/constants';

export type LegacyWelcomeCreditCategory = {
  credit_category: string;
  adminUI_label?: string;
  amount_usd?: number;
  description?: string;
  expiry_hours?: number;
  is_idempotent?: boolean;
  /** Whether receiving this category disqualifies a user from new free welcome credits. */
  disqualifiesFreeWelcomeCredits: boolean;
  /** Whether a grant in this category is displayed to the member as a welcome grant. */
  displayAsWelcome: boolean;
};

export type LegacyWelcomePromoCreditCategory = Omit<
  LegacyWelcomeCreditCategory,
  'disqualifiesFreeWelcomeCredits' | 'displayAsWelcome'
> & {
  obsolete: true;
};

/**
 * Single source of truth for legacy welcome and validation credit categories.
 *
 * Eligibility checks, credit grant display classification, and obsolete promo
 * configuration all derive from this registry so they cannot drift apart.
 *
 * Keep this module free of imports from the promo configuration modules: the
 * obsolete catalogue imports it, and the promo config types reach welcome
 * eligibility through `customerInfo`, so importing them here would create a
 * dependency cycle.
 */
export const LEGACY_WELCOME_CREDIT_CATEGORIES: readonly LegacyWelcomeCreditCategory[] = [
  {
    credit_category: 'welcome20',
    adminUI_label: '$20 - New User Credits',
    amount_usd: 20,
    description: 'Credit for new users who got $0',
    disqualifiesFreeWelcomeCredits: false,
    displayAsWelcome: true,
  },
  {
    credit_category: 'welcome15',
    adminUI_label: '$15 - New User Credits',
    amount_usd: 15,
    description: 'Credit for new users who already got $5',
    disqualifiesFreeWelcomeCredits: false,
    displayAsWelcome: true,
  },
  {
    credit_category: 'stytch-validation',
    description: 'Free credits for passing Stytch fraud detection.',
    amount_usd: 5,
    is_idempotent: true,
    disqualifiesFreeWelcomeCredits: true,
    displayAsWelcome: true,
  },
  {
    credit_category: 'card-validation-no-stytch',
    description: 'Free credits for passing card validation without prior Stytch validation.',
    amount_usd: 20,
    is_idempotent: true,
    disqualifiesFreeWelcomeCredits: true,
    displayAsWelcome: true,
  },
  {
    credit_category: 'card-validation-upgrade',
    description:
      'Upgrade credits for passing card validation after having already passed Stytch validation.',
    amount_usd: 15,
    is_idempotent: true,
    disqualifiesFreeWelcomeCredits: true,
    displayAsWelcome: true,
  },
  {
    credit_category: 'automatic-welcome-credits',
    description: 'Free credits for new users who pass both Turnstile and Stytch validation.',
    amount_usd: 1.25,
    is_idempotent: true,
    expiry_hours: WELCOME_CREDIT_EXPIRY_HRS,
    disqualifiesFreeWelcomeCredits: true,
    displayAsWelcome: true,
  },
];

/** Categories whose past grant disqualifies a user from receiving free welcome credits. */
export const DISQUALIFYING_FREE_WELCOME_CREDIT_CATEGORIES: string[] =
  LEGACY_WELCOME_CREDIT_CATEGORIES.filter(category => category.disqualifiesFreeWelcomeCredits).map(
    category => category.credit_category
  );

/** Categories classified as welcome grants when displayed to the member. */
export const WELCOME_DISPLAY_CREDIT_CATEGORIES: string[] = LEGACY_WELCOME_CREDIT_CATEGORIES.filter(
  category => category.displayAsWelcome
).map(category => category.credit_category);

const welcomeDisplayCreditCategorySet: ReadonlySet<string> = new Set(
  WELCOME_DISPLAY_CREDIT_CATEGORIES
);

export function isWelcomeDisplayCreditCategory(category: string | null | undefined): boolean {
  return category != null && welcomeDisplayCreditCategorySet.has(category);
}

/** Obsolete promo catalogue entries for the legacy welcome and validation grants. */
export const LEGACY_WELCOME_PROMO_CATEGORIES: readonly LegacyWelcomePromoCreditCategory[] =
  LEGACY_WELCOME_CREDIT_CATEGORIES.map(
    ({ disqualifiesFreeWelcomeCredits: _disqualifies, displayAsWelcome: _display, ...config }) => ({
      ...config,
      obsolete: true,
    })
  );
