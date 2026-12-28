import { promoCategoriesOld } from '@kilocode/web-shared/lib/promoCreditCategoriesOld';
import {
  has_Payment,
  has_used1usd_andHoldOrPayment,
} from '@kilocode/web-shared/lib/promoCustomerRequirement';
import {
  buildSelfServicePromos,
  getFirstTopupMultiplierCategories,
  getPromoCreditCategories,
  getRevenueKpiMultiplierCategories,
  getRevenueKpiMultiplierCategoryLists,
  inAppSurveyCreditPromo,
} from './promoCreditCategories';
import type { PromoCreditCategoryConfig } from './PromoCreditCategoryConfig';

import * as z from 'zod';

const GuiCreditCategorySchema = z.object({
  credit_category: z.string(),
  adminUI_label: z.string().optional(),
  // test if this works?
  amount_usd: z.number().optional().describe('Amount in USD'),
  description: z.string().optional(),
  credit_expiry_date: z.date().optional(),
  expiry_hours: z.number().optional(),
});

const PromoCreditCategoryConfigCoreSchema = GuiCreditCategorySchema.extend({
  is_idempotent: z.boolean().optional(),
  total_redemptions_allowed: z.number().optional(),
  promotion_ends_at: z.date().optional(),
  revenue_kpi_multiplier_group: z.enum(['core', 'first-topup']).optional(),
});

const PromoCreditCategoryConfigSchema = z.discriminatedUnion('is_user_selfservicable', [
  // Case 1: is_user_selfservicable is false or undefined
  PromoCreditCategoryConfigCoreSchema.extend({
    is_user_selfservicable: z.literal(false).optional(),
  }),
  // Case 2: is_user_selfservicable is true (requires amount_usd and is_idempotent: true)
  PromoCreditCategoryConfigCoreSchema.extend({
    is_user_selfservicable: z.literal(true),
    amount_usd: z.number(),
    is_idempotent: z.literal(true),
  }),
]);

describe('promoCreditCategories', () => {
  let promoCreditCategories: readonly PromoCreditCategoryConfig[];
  beforeAll(async () => {
    promoCreditCategories = await getPromoCreditCategories();
    expect(promoCreditCategories.some(promo => promo.is_user_selfservicable)).toBe(true);
  });

  describe('user self servicable', () => {
    it('all should be idempotent', () => {
      for (const promo of promoCreditCategories) {
        if (promo.is_user_selfservicable) {
          expect(promo.is_idempotent).toBe(true);
        }
      }
    });

    it('all should have some amount of maximum redemptions', () => {
      for (const promo of promoCreditCategories) {
        if (promo.is_user_selfservicable) {
          expect(promo.total_redemptions_allowed).toBeDefined();
          expect(promo.total_redemptions_allowed).toBeGreaterThan(0);
        }
      }
    });

    it('all should have a dollar amount', () => {
      for (const promo of promoCreditCategories) {
        if (promo.is_user_selfservicable) {
          expect(typeof promo.amount_usd).toBe('number');
          expect(promo.amount_usd).toBeGreaterThan(0);
        }
      }
    });
  });

  it('all should have unique credit_category', () => {
    const categories = new Set<string>();
    for (const promo of promoCreditCategories) {
      expect(categories.has(promo.credit_category)).toBe(false);
      categories.add(promo.credit_category);
    }
  });

  it('everything in promoCategoriesOld is obsolete and nothing else is missing', () => {
    const oldCategorySet = new Set<string>(promoCategoriesOld.map(p => p.credit_category));

    for (const oldPromo of promoCategoriesOld) {
      expect(oldPromo.obsolete).toBe(true);
    }

    for (const promo of promoCreditCategories) {
      if (!oldCategorySet.has(promo.credit_category)) {
        if (promo.obsolete) {
          throw new Error(
            `Promo category ${promo.credit_category} should not be obsolete, or be moved to promoCategoriesOld`
          );
        }
      }
    }
  });

  it('all should match the PromoCreditCategoryConfigSchema', () => {
    for (const promo of promoCreditCategories) {
      expect(PromoCreditCategoryConfigSchema.safeParse(promo).success).toBe(true);
    }
  });

  it('uses the canonical in-app survey promo in the catalogue', () => {
    expect(inAppSurveyCreditPromo).toMatchObject({
      credit_category: 'in-app-5usd',
      amount_usd: 5,
      is_idempotent: true,
      customer_requirement: has_used1usd_andHoldOrPayment,
    });
    expect(promoCreditCategories.find(promo => promo.credit_category === 'in-app-5usd')).toBe(
      inAppSurveyCreditPromo
    );
  });

  it('derives revenue KPI multiplier categories from the catalogue', async () => {
    const coreAndPayment = await getRevenueKpiMultiplierCategories(false);
    const hasPaymentCategories = promoCreditCategories
      .filter(promo => promo.customer_requirement === has_Payment)
      .map(promo => promo.credit_category);
    const expectedCore = [
      'multiplier-promo',
      ...hasPaymentCategories,
      'payment-tripled',
      'fibonacci-topup-bonus',
      'non-card-payment-promotion',
    ];

    expect(coreAndPayment).toEqual(expectedCore);

    const includingFirstTopup = await getRevenueKpiMultiplierCategories(true);
    expect(includingFirstTopup).toEqual([
      'multiplier-promo',
      ...hasPaymentCategories,
      'payment-tripled',
      '20-usd-after-first-top-up',
      'fibonacci-topup-bonus',
      'first-topup-bonus',
      'non-card-payment-promotion',
    ]);
    const firstTopup = await getFirstTopupMultiplierCategories();
    expect(firstTopup).toEqual(['20-usd-after-first-top-up', 'first-topup-bonus']);

    expect(await getRevenueKpiMultiplierCategoryLists(false)).toEqual({
      multiplierCategories: coreAndPayment,
      firstTopupMultiplierCategories: firstTopup,
    });
    expect(await getRevenueKpiMultiplierCategoryLists(true)).toEqual({
      multiplierCategories: includingFirstTopup,
      firstTopupMultiplierCategories: firstTopup,
    });
  });
});

describe('buildSelfServicePromos', () => {
  const entries = [
    {
      encrypted_credit_category: 'decrypts-fine',
      amount_usd: 5,
      is_user_selfservicable: true,
      is_idempotent: true,
      total_redemptions_allowed: 1,
      description: 'kept',
    },
    {
      encrypted_credit_category: 'wrong-key',
      amount_usd: 10,
      is_user_selfservicable: true,
      is_idempotent: true,
      total_redemptions_allowed: 2,
    },
  ] as const;

  it('decrypts each entry and drops the encrypted field', () => {
    const promos = buildSelfServicePromos(entries, () => 'runtime-code');

    expect(promos).toEqual([
      {
        amount_usd: 5,
        is_user_selfservicable: true,
        is_idempotent: true,
        total_redemptions_allowed: 1,
        description: 'kept',
        credit_category: 'runtime-code',
      },
      {
        amount_usd: 10,
        is_user_selfservicable: true,
        is_idempotent: true,
        total_redemptions_allowed: 2,
        credit_category: 'runtime-code',
      },
    ]);
  });

  it('skips only the entry whose ciphertext fails to decrypt', () => {
    const promos = buildSelfServicePromos(entries, encrypted => {
      if (encrypted === 'wrong-key') {
        throw new Error('Unsupported state or unable to authenticate data');
      }
      return 'runtime-code';
    });

    expect(promos).toHaveLength(1);
    expect(promos[0].credit_category).toBe('runtime-code');
    expect(promos[0].amount_usd).toBe(5);
  });

  it('returns an empty list instead of throwing when every ciphertext fails', () => {
    const promos = buildSelfServicePromos(entries, () => {
      throw new Error('Unsupported state or unable to authenticate data');
    });

    expect(promos).toEqual([]);
  });
});
