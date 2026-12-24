import {
  DISQUALIFYING_FREE_WELCOME_CREDIT_CATEGORIES,
  LEGACY_WELCOME_CREDIT_CATEGORIES,
  LEGACY_WELCOME_PROMO_CATEGORIES,
  WELCOME_DISPLAY_CREDIT_CATEGORIES,
  isWelcomeDisplayCreditCategory,
} from './legacyWelcomeCreditCategories';
import { promoCategoriesOld } from './promoCreditCategoriesOld';

const categoryNames = (categories: readonly { credit_category: string }[]) =>
  categories.map(category => category.credit_category).sort();

describe('legacyWelcomeCreditCategories', () => {
  it('derives the disqualifying free welcome credit categories from the registry', () => {
    expect(
      categoryNames(LEGACY_WELCOME_CREDIT_CATEGORIES.filter(c => c.disqualifiesFreeWelcomeCredits))
    ).toEqual([
      'automatic-welcome-credits',
      'card-validation-no-stytch',
      'card-validation-upgrade',
      'stytch-validation',
    ]);
    expect([...DISQUALIFYING_FREE_WELCOME_CREDIT_CATEGORIES].sort()).toEqual([
      'automatic-welcome-credits',
      'card-validation-no-stytch',
      'card-validation-upgrade',
      'stytch-validation',
    ]);
  });

  it('derives the welcome display categories from the registry', () => {
    expect([...WELCOME_DISPLAY_CREDIT_CATEGORIES].sort()).toEqual([
      'automatic-welcome-credits',
      'card-validation-no-stytch',
      'card-validation-upgrade',
      'stytch-validation',
      'welcome15',
      'welcome20',
    ]);
    for (const category of LEGACY_WELCOME_CREDIT_CATEGORIES) {
      expect(isWelcomeDisplayCreditCategory(category.credit_category)).toBe(
        category.displayAsWelcome
      );
    }
    expect(isWelcomeDisplayCreditCategory('multiplier-promo')).toBe(false);
    expect(isWelcomeDisplayCreditCategory('toString')).toBe(false);
    expect(isWelcomeDisplayCreditCategory(null)).toBe(false);
  });

  it('emits obsolete promo entries without leaking registry flags', () => {
    expect(LEGACY_WELCOME_PROMO_CATEGORIES).toHaveLength(LEGACY_WELCOME_CREDIT_CATEGORIES.length);
    for (const promo of LEGACY_WELCOME_PROMO_CATEGORIES) {
      expect(promo.obsolete).toBe(true);
      expect(promo).not.toHaveProperty('disqualifiesFreeWelcomeCredits');
      expect(promo).not.toHaveProperty('displayAsWelcome');
    }
  });

  it('keeps promoCategoriesOld in sync with the legacy welcome registry', () => {
    const oldByCategory = new Map(
      promoCategoriesOld.map(promo => [promo.credit_category, promo] as const)
    );
    for (const legacy of LEGACY_WELCOME_CREDIT_CATEGORIES) {
      const oldPromo = oldByCategory.get(legacy.credit_category);
      expect(oldPromo).toBeDefined();
      const {
        disqualifiesFreeWelcomeCredits: _disqualifies,
        displayAsWelcome: _display,
        ...promoConfig
      } = legacy;
      expect(oldPromo).toEqual({ ...promoConfig, obsolete: true });
      expect(oldPromo).not.toHaveProperty('disqualifiesFreeWelcomeCredits');
      expect(oldPromo).not.toHaveProperty('displayAsWelcome');
    }
    expect(oldByCategory.has('multiplier-promo')).toBe(true);
  });

  it('preserves the historical promoCategoriesOld order', () => {
    expect(promoCategoriesOld.map(promo => promo.credit_category)).toEqual([
      'welcome20',
      'welcome15',
      'stytch-validation',
      'card-validation-no-stytch',
      'card-validation-upgrade',
      'multiplier-promo',
      'automatic-welcome-credits',
    ]);
  });
});
