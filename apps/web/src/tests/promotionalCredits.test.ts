import { describe, it, expect, jest, afterEach } from '@jest/globals';
import {
  GRANT_MSG_CAP_REACHED,
  GRANT_MSG_UNEXPECTED_FAILURE,
  grantBulkUserCreditsForCategoryConfig,
  grantCreditForCategory,
  grantCreditForCategoryConfig,
  invalidatePromoCapCache,
  redeemSelfServicePromoCode,
  SELF_SERVICE_PROMO_REDEMPTION_DISABLED_MESSAGE,
} from '@kilocode/web-shared/lib/promotionalCredits';
import type { PromoCreditCategoryConfig } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import { type User, credit_transactions, kilocode_users } from '@kilocode/db/schema';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq, desc, inArray } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { toMicrodollars } from '@kilocode/web-shared/lib/microdollars';
import { millisecondsInDay, millisecondsInHour } from 'date-fns/constants';
import { assertNoError } from '@kilocode/web-shared/lib/maybe-result';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { PromoCreditKeyUnavailableError } from '@kilocode/web-shared/lib/promoCreditEncryption';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
describe('grantCreditForCategory', () => {
  const mockUser: User = defineTestUser({});

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should refuse user redemption while the kill switch is off', async () => {
    const result = await redeemSelfServicePromoCode(mockUser, 'pull_request');
    expect(result.success).toBe(false);
    expect(result.message).toBe(SELF_SERVICE_PROMO_REDEMPTION_DISABLED_MESSAGE);
  });

  it.each(['denied', 'blank'])(
    'cannot grant a self-service code when the selected key is %s',
    async failure => {
      const activeKeyName = 'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2';
      const read = jest.fn(async (_name: string, _envValue: string) => {
        if (failure === 'denied') throw new Error('denied');
        return ' \t';
      });
      const originalRead = globalThis.__kilocodeServerSecretRead;
      const transaction = jest.spyOn(db, 'transaction');
      installServerSecretRead(Object.assign(read, { fromSts: () => true }));
      try {
        await expect(
          grantCreditForCategory(mockUser, {
            credit_category: 'self-service-promo-fixture',
            counts_as_selfservice: true,
          })
        ).rejects.toBeInstanceOf(PromoCreditKeyUnavailableError);
        expect(read.mock.calls).toEqual([[activeKeyName, '']]);
        expect(transaction).not.toHaveBeenCalled();
      } finally {
        globalThis.__kilocodeServerSecretRead = originalRead;
      }
    }
  );

  it('should return error for non-existent credit category', async () => {
    const result = await grantCreditForCategory(mockUser, {
      credit_category: 'non-existent-category',
      counts_as_selfservice: false,
    });

    expect(result.success).toBe(false);
    expect(result.message).toContain('not found');
  });

  it('should successfully grant credits for valid category', async () => {
    const result = await grantCreditForCategory(await insertTestUser(), {
      credit_category: 'vibeday',
      counts_as_selfservice: false,
    });
    expect(result.message).toContain('Successfully added');
    expect(result.success).toBe(true);
  });

  it('should require amount for custom category', async () => {
    const result = await grantCreditForCategory(mockUser, {
      credit_category: 'custom',
      counts_as_selfservice: false,
    });

    expect(result.success).toBe(false);
    expect(result.message).toContain('Missing required amount_usd');
  });

  it('should grant custom category with amount', async () => {
    const result = await grantCreditForCategory(await insertTestUser(), {
      credit_category: 'custom',
      amount_usd: 25,
      counts_as_selfservice: false,
    });

    expect(result.success).toBe(true);
    expect(result.message).toContain('Successfully added');
  });

  it('returns a fixed message when the grant throws', async () => {
    const user = await insertTestUser();
    const thrown = new Error('sensitive-internal-detail');
    jest.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
      throw thrown;
    });
    const captureException = jest.fn();
    jest.doMock('@sentry/nextjs', () => ({
      captureException,
      captureMessage: jest.fn(),
    }));

    const config: PromoCreditCategoryConfig = {
      credit_category: 'unexpected-failure',
      amount_usd: 10,
    };

    await jest.isolateModulesAsync(async () => {
      const { grantCreditForCategoryConfig: isolatedGrant } =
        await import('@kilocode/web-shared/lib/promotionalCredits');

      const result = await isolatedGrant(
        { organization: null, user },
        { credit_category: 'unexpected-failure', counts_as_selfservice: false },
        config
      );

      expect(result.success).toBe(false);
      expect(result.message).toBe(GRANT_MSG_UNEXPECTED_FAILURE);
      expect(result.message).not.toContain('sensitive-internal-detail');
    });

    expect(captureException).toHaveBeenCalledWith(thrown, {
      tags: { source: 'promotional_credits_grant' },
      extra: {
        credit_category: 'unexpected-failure',
        kilo_user_id: user.id,
        organization_id: null,
      },
    });

    jest.dontMock('@sentry/nextjs');
  });

  it('stores an explicitly provided creator and leaves omitted creators null', async () => {
    const recipient = await insertTestUser();
    const creator = await insertTestUser({ is_admin: true });

    const attributedResult = await grantCreditForCategory(recipient, {
      credit_category: 'custom',
      amount_usd: 10,
      counts_as_selfservice: false,
      created_by_kilo_user_id: creator.id,
    });
    const attributedGrant = assertNoError(attributedResult);

    const unattributedResult = await grantCreditForCategory(recipient, {
      credit_category: 'custom',
      amount_usd: 5,
      counts_as_selfservice: false,
    });
    const unattributedGrant = assertNoError(unattributedResult);

    const transactions = await db
      .select({
        id: credit_transactions.id,
        created_by_kilo_user_id: credit_transactions.created_by_kilo_user_id,
      })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, recipient.id));

    expect(transactions).toEqual(
      expect.arrayContaining([
        {
          id: attributedGrant.credit_transaction_id,
          created_by_kilo_user_id: creator.id,
        },
        {
          id: unattributedGrant.credit_transaction_id,
          created_by_kilo_user_id: null,
        },
      ])
    );
  });

  it('checks grant requirements before opening the grant transaction', async () => {
    const owner = await insertTestUser();
    const organization = await createOrganization(
      `promo-requirement-${crypto.randomUUID()}`,
      owner.id
    );
    const transaction = jest.spyOn(db, 'transaction');
    let transactionsOpenedDuringRequirement: number | undefined;
    try {
      const result = await grantCreditForCategoryConfig(
        { organization, user: owner },
        { credit_category: 'ORG_REQUIREMENT_OUTSIDE_TX', counts_as_selfservice: false },
        {
          credit_category: 'ORG_REQUIREMENT_OUTSIDE_TX',
          amount_usd: 5,
          organization_requirement: async () => {
            transactionsOpenedDuringRequirement = transaction.mock.calls.length;
            return { success: true };
          },
        }
      );
      assertNoError(result);
      expect(transactionsOpenedDuringRequirement).toBe(0);
      expect(transaction).toHaveBeenCalledTimes(1);
    } finally {
      transaction.mockRestore();
    }
  });

  it('should grant valid self-serviceable promo codes', async () => {
    const freshUser: User = await insertTestUser();

    const futureDate = new Date();
    futureDate.setFullYear(futureDate.getFullYear() + 1);

    const validPromoConfig: PromoCreditCategoryConfig = {
      credit_category: 'MCPJULY',
      is_user_selfservicable: true,
      is_idempotent: true,
      amount_usd: 100,
      promotion_ends_at: futureDate,
      total_redemptions_allowed: 10,
    };

    const result = await grantCreditForCategoryConfig(
      { organization: null, user: freshUser },
      {
        credit_category: 'MCPJULY',
        counts_as_selfservice: true,
      },
      validPromoConfig
    );

    const grant = assertNoError(result);

    const [transaction] = await db
      .select({ created_by_kilo_user_id: credit_transactions.created_by_kilo_user_id })
      .from(credit_transactions)
      .where(eq(credit_transactions.id, grant.credit_transaction_id));
    expect(transaction.created_by_kilo_user_id).toBeNull();
  });

  it('should reject expired self-serviceable promo codes', async () => {
    const pastDate = new Date();
    pastDate.setFullYear(pastDate.getFullYear() - 1);

    const expiredPromoConfig: PromoCreditCategoryConfig = {
      credit_category: 'MCPJULY',
      is_user_selfservicable: true,
      is_idempotent: true,
      amount_usd: 100,
      promotion_ends_at: pastDate,
      total_redemptions_allowed: 10,
    };

    const result = await grantCreditForCategoryConfig(
      { organization: null, user: mockUser },
      {
        credit_category: 'MCPJULY',
        counts_as_selfservice: true,
      },
      expiredPromoConfig
    );

    expect(result.success).toBe(false);
    expect(result.message).toContain('expired');
  });

  it('should reject non-self-serviceable promo codes when counts_as_selfservice is true', async () => {
    const nonSelfServiceableConfig: PromoCreditCategoryConfig = {
      credit_category: 'vibeday',
      amount_usd: 50,
    };

    const result = await grantCreditForCategoryConfig(
      { organization: null, user: mockUser },
      {
        credit_category: 'vibeday',
        counts_as_selfservice: true,
      },
      nonSelfServiceableConfig
    );

    expect(result.success).toBe(false);
    expect(result.message).toContain('Invalid promotional code');
  });

  it('should handle idempotent categories', async () => {
    const freshUser: User = await insertTestUser();

    // First call should succeed
    const firstResult = await grantCreditForCategory(freshUser, {
      credit_category: 'stytch-validation',
      counts_as_selfservice: false,
    });
    expect(firstResult.success).toBe(true);

    // Second call should fail due to idempotency
    const secondResult = await grantCreditForCategory(freshUser, {
      credit_category: 'stytch-validation',
      counts_as_selfservice: false,
    });
    expect(secondResult.success).toBe(false);
    expect(secondResult.message).toContain('already been applied');
  });

  it.each([0, -1])(
    'rejects non-positive total_redemptions_allowed (%s) before opening a transaction',
    async cap => {
      const user = await insertTestUser();
      const category = `NONPOSITIVE_CAP_${crypto.randomUUID()}`;
      const transaction = jest.spyOn(db, 'transaction');
      try {
        const result = await grantCreditForCategoryConfig(
          { organization: null, user },
          { credit_category: category, counts_as_selfservice: false },
          { credit_category: category, amount_usd: 10, total_redemptions_allowed: cap }
        );
        expect(result.success).toBe(false);
        expect(result.message).toContain(GRANT_MSG_CAP_REACHED);
        expect(transaction).not.toHaveBeenCalled();
      } finally {
        transaction.mockRestore();
      }
    }
  );

  it('checks the redemption cap with a bounded existence query', async () => {
    const user = await insertTestUser();
    const category = `BOUNDED_CAP_QUERY_${crypto.randomUUID()}`;
    let observedLimit: number | undefined;
    let observedOffset: number | undefined;
    const execute = jest.fn(async () => undefined);
    const tx = {
      execute,
      select: jest.fn(() => {
        const chain = {
          from: () => chain,
          where: () => chain,
          limit: (n: number) => {
            observedLimit = n;
            return chain;
          },
          offset: (n: number) => {
            observedOffset = n;
            return chain;
          },
          then: (resolve: (value: unknown) => void) => resolve([{ one: 1 }]),
        };
        return chain;
      }),
    };

    const result = await grantCreditForCategoryConfig(
      { organization: null, user },
      {
        credit_category: category,
        counts_as_selfservice: false,
        dbOrTx: tx as never,
      },
      { credit_category: category, amount_usd: 10, total_redemptions_allowed: 5 }
    );

    expect(result.success).toBe(false);
    expect(result.message).toContain(GRANT_MSG_CAP_REACHED);
    expect(observedLimit).toBe(1);
    expect(observedOffset).toBe(4);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('short-circuits cached exhausted caps and bypasses the cache when the cap is raised', async () => {
    const category = `CAP_CACHE_${crypto.randomUUID()}`;
    const promoConfig: PromoCreditCategoryConfig = {
      credit_category: category,
      amount_usd: 10,
      total_redemptions_allowed: 1,
    };

    try {
      const firstUser = await insertTestUser();
      assertNoError(
        await grantCreditForCategoryConfig(
          { organization: null, user: firstUser },
          { credit_category: category, counts_as_selfservice: false },
          promoConfig
        )
      );

      const transaction = jest.spyOn(db, 'transaction');
      try {
        const atCapUser = await insertTestUser();
        const atCapResult = await grantCreditForCategoryConfig(
          { organization: null, user: atCapUser },
          { credit_category: category, counts_as_selfservice: false },
          promoConfig
        );
        expect(atCapResult.success).toBe(false);
        expect(atCapResult.message).toContain(GRANT_MSG_CAP_REACHED);

        transaction.mockClear();
        const cachedUser = await insertTestUser();
        const cachedResult = await grantCreditForCategoryConfig(
          { organization: null, user: cachedUser },
          { credit_category: category, counts_as_selfservice: false },
          promoConfig
        );
        expect(cachedResult.success).toBe(false);
        expect(cachedResult.message).toContain(GRANT_MSG_CAP_REACHED);
        expect(transaction).not.toHaveBeenCalled();

        const raisedUser = await insertTestUser();
        const raisedResult = await grantCreditForCategoryConfig(
          { organization: null, user: raisedUser },
          { credit_category: category, counts_as_selfservice: false },
          { ...promoConfig, total_redemptions_allowed: 2 }
        );
        assertNoError(raisedResult);
        expect(transaction).toHaveBeenCalledTimes(1);
      } finally {
        transaction.mockRestore();
      }
    } finally {
      invalidatePromoCapCache(category);
    }
  });

  it('does not populate the cap cache from caller-supplied transactions', async () => {
    const category = `CALLER_TX_NO_CACHE_${crypto.randomUUID()}`;
    const promoConfig: PromoCreditCategoryConfig = {
      credit_category: category,
      amount_usd: 10,
      total_redemptions_allowed: 1,
    };

    try {
      const firstUser = await insertTestUser();
      assertNoError(
        await grantCreditForCategoryConfig(
          { organization: null, user: firstUser },
          { credit_category: category, counts_as_selfservice: false },
          promoConfig
        )
      );

      const transaction = jest.spyOn(db, 'transaction');
      try {
        const callerUser = await insertTestUser();
        const callerResult = await db.transaction(tx =>
          grantCreditForCategoryConfig(
            { organization: null, user: callerUser },
            { credit_category: category, counts_as_selfservice: false, dbOrTx: tx },
            promoConfig
          )
        );
        expect(callerResult.success).toBe(false);
        expect(callerResult.message).toContain(GRANT_MSG_CAP_REACHED);

        transaction.mockClear();
        const selfUser = await insertTestUser();
        const selfResult = await grantCreditForCategoryConfig(
          { organization: null, user: selfUser },
          { credit_category: category, counts_as_selfservice: false },
          promoConfig
        );
        expect(selfResult.success).toBe(false);
        expect(selfResult.message).toContain(GRANT_MSG_CAP_REACHED);
        expect(transaction).toHaveBeenCalledTimes(1);
      } finally {
        transaction.mockRestore();
      }
    } finally {
      invalidatePromoCapCache(category);
    }
  });

  it('should enforce total_redemptions_allowed limit', async () => {
    const promoConfigWithLimit: PromoCreditCategoryConfig = {
      credit_category: 'LIMITED_PROMO',
      amount_usd: 10,
      total_redemptions_allowed: 3,
    };

    const results = [];
    for (let i = 0; i < 5; i++) {
      const user = await insertTestUser();
      const options = { credit_category: 'LIMITED_PROMO', counts_as_selfservice: false };
      const result = await grantCreditForCategoryConfig(
        { organization: null, user },
        options,
        promoConfigWithLimit
      );
      results.push(result);
    }

    // First 3 should succeed
    expect(results[0].success).toBe(true);
    expect(results[1].success).toBe(true);
    expect(results[2].success).toBe(true);

    // Last 2 should fail due to redemption limit
    expect(results[3].success).toBe(false);
    expect(results[3].message).toContain('reached its redemption limit');
    expect(results[4].success).toBe(false);
    expect(results[4].message).toContain('reached its redemption limit');
  });

  it('should use expiry_hours when set', async () => {
    const promoConfigWithExpiryHours: PromoCreditCategoryConfig = {
      credit_category: 'EXPIRY_HOURS_TEST',
      amount_usd: 10,
      expiry_hours: 24,
    };

    const user = await insertTestUser();
    const options = { credit_category: 'EXPIRY_HOURS_TEST', counts_as_selfservice: false };

    const beforeTime = new Date();
    const result = await grantCreditForCategoryConfig(
      { organization: null, user },
      options,
      promoConfigWithExpiryHours
    );
    assertNoError(result);

    // Query the database to verify the expiry date using credit_category
    const creditTransaction = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, 'EXPIRY_HOURS_TEST'))
      .orderBy(desc(credit_transactions.created_at))
      .limit(1);

    expect(creditTransaction).toHaveLength(1);
    expect(creditTransaction[0].original_transaction_id).toBeDefined();
    expect(creditTransaction[0].expiry_date).toBeDefined();
    expect(creditTransaction[0].expiry_date).not.toBeNull();

    const expiryDate = new Date(creditTransaction[0].expiry_date!);

    // Verify the expiry date is approximately 24 hours from now
    const hoursDiff = (expiryDate.getTime() - beforeTime.getTime()) / millisecondsInHour;
    expect(hoursDiff).toBeCloseTo(24, 1); // Within 0.1 hours (6 minutes)

    // Verify next_credit_expiration_at is set on the user
    const updatedUser = await db
      .select({ next_credit_expiration_at: kilocode_users.next_credit_expiration_at })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id))
      .limit(1);
    expect(updatedUser[0].next_credit_expiration_at).not.toBeNull();
    const userExpiry = new Date(updatedUser[0].next_credit_expiration_at!);
    expect(userExpiry.getTime()).toBeCloseTo(expiryDate.getTime(), -3); // Within 1000ms
  });

  it('should update next_credit_expiration_at to earlier date when granting credit with earlier expiry', async () => {
    const user = await insertTestUser();

    // Grant first credit with 48h expiry
    const firstConfig: PromoCreditCategoryConfig = {
      credit_category: 'FIRST_EXPIRY_TEST',
      amount_usd: 10,
      expiry_hours: 48,
    };
    await grantCreditForCategoryConfig(
      { organization: null, user },
      { credit_category: 'FIRST_EXPIRY_TEST', counts_as_selfservice: false },
      firstConfig
    );

    // Get the next_credit_expiration_at after first grant
    const afterFirst = await db
      .select({ next_credit_expiration_at: kilocode_users.next_credit_expiration_at })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id))
      .limit(1);
    const firstExpiry = new Date(afterFirst[0].next_credit_expiration_at!);
    expect(afterFirst[0].next_credit_expiration_at).not.toBeNull();

    // Grant second credit with 24h expiry (earlier than first)
    const secondConfig: PromoCreditCategoryConfig = {
      credit_category: 'SECOND_EXPIRY_TEST',
      amount_usd: 10,
      expiry_hours: 24,
    };
    await grantCreditForCategoryConfig(
      { organization: null, user },
      { credit_category: 'SECOND_EXPIRY_TEST', counts_as_selfservice: false },
      secondConfig
    );

    // Verify next_credit_expiration_at is updated to the earlier date
    const afterSecond = await db
      .select({ next_credit_expiration_at: kilocode_users.next_credit_expiration_at })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id))
      .limit(1);
    const secondExpiry = new Date(afterSecond[0].next_credit_expiration_at!);
    expect(secondExpiry.getTime()).toBeLessThan(firstExpiry.getTime());
  });

  it('should use earlier date between credit_expiry_date and expiry_hours', async () => {
    const futureDate = new Date();
    futureDate.setHours(futureDate.getHours() + 48);
    const promoConfigWithBoth: PromoCreditCategoryConfig = {
      credit_category: 'BOTH_EXPIRY_TEST',
      amount_usd: 10,
      credit_expiry_date: futureDate,
      expiry_hours: 1, // should be earlier than futureDate
    };

    const user = await insertTestUser();
    const options = { credit_category: 'BOTH_EXPIRY_TEST', counts_as_selfservice: false };

    const beforeTime = new Date();
    const result = await grantCreditForCategoryConfig(
      { organization: null, user },
      options,
      promoConfigWithBoth
    );
    assertNoError(result);

    // Query the database to verify the expiry date using credit_category
    const creditTransaction = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, 'BOTH_EXPIRY_TEST'))
      .orderBy(desc(credit_transactions.created_at))
      .limit(1);

    expect(creditTransaction).toHaveLength(1);
    expect(creditTransaction[0].original_transaction_id).toBeDefined();
    expect(creditTransaction[0].expiry_date).toBeDefined();

    const expiryDate = new Date(creditTransaction[0].expiry_date!);

    // Should use the earlier date (now + 1 hour) instead of the future date
    // Allow for some processing time variance (up to 1 second)
    const expectedExpiry = new Date(beforeTime.getTime() + millisecondsInHour);
    expect(expiryDate.getTime()).toBeCloseTo(expectedExpiry.getTime(), -3); // Within 1000ms
    expect(expiryDate.getTime()).toBeLessThan(futureDate.getTime());
  });

  it('should use credit_expiry_date when it is earlier than expiry_hours', async () => {
    const nearDate = new Date();
    nearDate.setMinutes(nearDate.getMinutes() + 30);

    const promoConfigWithEarlyExpiry: PromoCreditCategoryConfig = {
      credit_category: 'EARLIER_EXPIRY_DATE_TEST',
      amount_usd: 10,
      credit_expiry_date: nearDate,
      expiry_hours: 24, // should be later than nearDate
    };

    const user = await insertTestUser();
    const options = { credit_category: 'EARLIER_EXPIRY_DATE_TEST', counts_as_selfservice: false };

    const result = await grantCreditForCategoryConfig(
      { organization: null, user },
      options,
      promoConfigWithEarlyExpiry
    );
    assertNoError(result);

    // Query the database to verify the expiry date using credit_category
    const creditTransaction = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, 'EARLIER_EXPIRY_DATE_TEST'))
      .orderBy(desc(credit_transactions.created_at))
      .limit(1);

    expect(creditTransaction).toHaveLength(1);
    expect(creditTransaction[0].original_transaction_id).toBeDefined();
    expect(creditTransaction[0].expiry_date).toBeDefined();

    const expiryDate = new Date(creditTransaction[0].expiry_date!);

    expect(expiryDate.getTime()).toBeCloseTo(nearDate.getTime(), -3); // Within 1000ms
  });

  it('should work with only expiry_hours and no credit_expiry_date', async () => {
    const promoConfigOnlyExpiryHours: PromoCreditCategoryConfig = {
      credit_category: 'ONLY_EXPIRY_HOURS_TEST',
      amount_usd: 10,
      expiry_hours: 48,
    };

    const user = await insertTestUser();
    const options = { credit_category: 'ONLY_EXPIRY_HOURS_TEST', counts_as_selfservice: false };

    const beforeTime = new Date();
    const result = await grantCreditForCategoryConfig(
      { organization: null, user },
      options,
      promoConfigOnlyExpiryHours
    );
    assertNoError(result);

    const creditTransaction = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, 'ONLY_EXPIRY_HOURS_TEST'))
      .orderBy(desc(credit_transactions.created_at))
      .limit(1);

    expect(creditTransaction).toHaveLength(1);
    expect(creditTransaction[0].original_transaction_id).toBeDefined();
    expect(creditTransaction[0].expiry_date).toBeDefined();

    const expiryDate = new Date(creditTransaction[0].expiry_date!);
    const expectedExpiry = new Date(beforeTime.getTime() + 2 * millisecondsInDay);
    expect(expiryDate.getTime()).toBeCloseTo(expectedExpiry.getTime(), -3); // Within 1000ms
  });

  it('applies total_redemptions_allowed', async () => {
    const cap = 3;
    const attempts = 10;
    const promoConfig: PromoCreditCategoryConfig = {
      credit_category: 'PARALLEL_CAP_TEST',
      amount_usd: 10,
      total_redemptions_allowed: cap,
    };

    const users = await Promise.all(Array.from({ length: attempts }, () => insertTestUser()));

    const results = await Promise.all(
      users.map(user =>
        grantCreditForCategoryConfig(
          { organization: null, user },
          { credit_category: 'PARALLEL_CAP_TEST', counts_as_selfservice: false },
          promoConfig
        )
      )
    );

    const succeeded = results.filter(r => r.success);
    expect(succeeded.length).toBe(cap);

    const rows = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, 'PARALLEL_CAP_TEST'));
    expect(rows.length).toBe(cap);
  });

  it('reconciles expired lots and repays refund debt once for competing capped grants', async () => {
    const expiredAt = new Date(Date.now() - millisecondsInDay).toISOString();
    const user = await insertTestUser({
      total_microdollars_acquired: 5_000_000,
      microdollars_used: 10_000_000,
      next_credit_expiration_at: expiredAt,
    });
    const sourceId = crypto.randomUUID();
    const refundId = crypto.randomUUID();
    const expiredId = crypto.randomUUID();
    await db.insert(credit_transactions).values([
      {
        id: sourceId,
        kilo_user_id: user.id,
        amount_microdollars: 10_000_000,
        consumed_microdollars: 10_000_000,
        is_free: false,
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      },
      {
        id: refundId,
        kilo_user_id: user.id,
        source_transaction_id: sourceId,
        amount_microdollars: -10_000_000,
        refund_principal_microdollars: -10_000_000,
        is_free: false,
      },
      {
        id: expiredId,
        kilo_user_id: user.id,
        amount_microdollars: 5_000_000,
        is_free: true,
        expiry_date: expiredAt,
        expiration_baseline_microdollars_used: 10_000_000,
        original_baseline_microdollars_used: 10_000_000,
      },
    ]);
    const category = `CAPPED_REFUND_REPAYMENT_${crypto.randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 2 }, () =>
        grantCreditForCategoryConfig(
          { organization: null, user },
          { credit_category: category, counts_as_selfservice: false },
          { credit_category: category, amount_usd: 10, total_redemptions_allowed: 1 }
        )
      )
    );
    const succeeded = results.filter(result => result.success);
    expect(succeeded).toHaveLength(1);
    expect(results.filter(result => !result.success)[0]?.message).toContain('redemption limit');
    const grant = assertNoError(succeeded[0]);
    const rows = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, user.id));
    expect(rows.filter(row => row.credit_category === category)).toHaveLength(1);
    expect(rows.find(row => row.id === grant.credit_transaction_id)).toMatchObject({
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 10_000_000,
    });
    expect(rows.filter(row => row.original_transaction_id === expiredId)).toEqual([
      expect.objectContaining({ amount_microdollars: -5_000_000 }),
    ]);
    expect(rows.filter(row => row.credit_category === `refund_debt_absorbed:${refundId}`)).toEqual([
      expect.objectContaining({
        source_transaction_id: grant.credit_transaction_id,
        amount_microdollars: 0,
        consumed_microdollars: 10_000_000,
      }),
    ]);
    const [current] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, user.id));
    expect(current).toMatchObject({
      total_microdollars_acquired: 10_000_000,
      microdollars_used: 10_000_000,
      next_credit_expiration_at: null,
    });
  });

  it('applies total_redemptions_allowed when the caller supplies the transaction', async () => {
    const cap = 2;
    const attempts = 6;
    const promoConfig: PromoCreditCategoryConfig = {
      credit_category: 'CALLER_TX_CAP_TEST',
      amount_usd: 10,
      total_redemptions_allowed: cap,
    };

    const users = await Promise.all(Array.from({ length: attempts }, () => insertTestUser()));

    // Each grant runs in its own caller-owned transaction; the cap applies
    // across concurrent transactions.
    const results = await Promise.all(
      users.map(user =>
        db.transaction(tx =>
          grantCreditForCategoryConfig(
            { organization: null, user },
            {
              credit_category: 'CALLER_TX_CAP_TEST',
              counts_as_selfservice: false,
              dbOrTx: tx,
            },
            promoConfig
          )
        )
      )
    );

    const succeeded = results.filter(r => r.success);
    expect(succeeded.length).toBe(cap);

    const rows = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, 'CALLER_TX_CAP_TEST'));
    expect(rows.length).toBe(cap);
  });

  it('returns a failure result when the redemption count is unavailable', async () => {
    const user = await insertTestUser();
    const promoConfig: PromoCreditCategoryConfig = {
      credit_category: 'COUNT_QUERY_TEST',
      amount_usd: 10,
      total_redemptions_allowed: 5,
    };

    const result = await db.transaction(async tx => {
      const failing = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === 'select') {
            return () => {
              throw new Error('select unavailable');
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return grantCreditForCategoryConfig(
        { organization: null, user },
        {
          credit_category: 'COUNT_QUERY_TEST',
          counts_as_selfservice: false,
          dbOrTx: failing as never,
        },
        promoConfig
      );
    });

    expect(result.success).toBe(false);

    const rows = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, 'COUNT_QUERY_TEST'));
    expect(rows).toHaveLength(0);
  });
});

describe('grantBulkUserCreditsForCategoryConfig', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reports committed grants without repeating them when the chunk transaction rejects after commit', async () => {
    const users = await Promise.all([insertTestUser(), insertTestUser()]);
    const before = await db
      .select({
        id: kilocode_users.id,
        total: kilocode_users.total_microdollars_acquired,
      })
      .from(kilocode_users)
      .where(
        inArray(
          kilocode_users.id,
          users.map(user => user.id)
        )
      );
    const beforeById = new Map(before.map(row => [row.id, row.total]));
    const category = `BULK_COMMIT_LOST_ACK_${crypto.randomUUID()}`;
    const originalTransaction = db.transaction.bind(db);
    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async callback => {
      await originalTransaction(callback);
      throw new Error('connection dropped after commit');
    });

    const results = await grantBulkUserCreditsForCategoryConfig(
      users,
      { credit_category: category, counts_as_selfservice: false, amount_usd: 5 },
      { credit_category: category, amount_usd: 5 }
    );

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(results.size).toBe(users.length);
    for (const user of users) {
      expect(results.get(user.id)).toMatchObject({ success: true });
    }
    const rows = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, category));
    expect(rows).toHaveLength(users.length);
    const after = await db
      .select({
        id: kilocode_users.id,
        total: kilocode_users.total_microdollars_acquired,
      })
      .from(kilocode_users)
      .where(
        inArray(
          kilocode_users.id,
          users.map(user => user.id)
        )
      );
    for (const row of after) {
      expect(row.total).toBe((beforeById.get(row.id) ?? 0) + toMicrodollars(5));
    }
  });

  it('falls back to per-user transactions for idempotent categories after rollback', async () => {
    const users = await Promise.all([insertTestUser(), insertTestUser()]);
    const before = await db
      .select({
        id: kilocode_users.id,
        total: kilocode_users.total_microdollars_acquired,
      })
      .from(kilocode_users)
      .where(
        inArray(
          kilocode_users.id,
          users.map(user => user.id)
        )
      );
    const beforeById = new Map(before.map(row => [row.id, row.total]));
    const category = `BULK_ROLLBACK_${crypto.randomUUID()}`;
    const originalTransaction = db.transaction.bind(db);
    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async callback => {
      return originalTransaction(async tx => {
        await callback(tx);
        throw new Error('chunk failed before commit');
      });
    });

    const results = await grantBulkUserCreditsForCategoryConfig(
      users,
      { credit_category: category, counts_as_selfservice: false, amount_usd: 5 },
      { credit_category: category, amount_usd: 5, is_idempotent: true }
    );

    expect(transaction).toHaveBeenCalledTimes(users.length + 1);
    expect(results.size).toBe(users.length);
    for (const user of users) {
      expect(results.get(user.id)).toMatchObject({ success: true });
    }
    const rows = await db
      .select({
        id: credit_transactions.id,
        kilo_user_id: credit_transactions.kilo_user_id,
      })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, category));
    expect(rows).toHaveLength(users.length);
    expect(new Set(rows.map(row => row.kilo_user_id)).size).toBe(users.length);
    const after = await db
      .select({
        id: kilocode_users.id,
        total: kilocode_users.total_microdollars_acquired,
      })
      .from(kilocode_users)
      .where(
        inArray(
          kilocode_users.id,
          users.map(user => user.id)
        )
      );
    for (const row of after) {
      expect(row.total).toBe((beforeById.get(row.id) ?? 0) + toMicrodollars(5));
    }
  });

  it('does not re-issue a non-idempotent grant after an ambiguous chunk failure', async () => {
    const users = await Promise.all([insertTestUser(), insertTestUser()]);
    const before = await db
      .select({
        id: kilocode_users.id,
        total: kilocode_users.total_microdollars_acquired,
      })
      .from(kilocode_users)
      .where(
        inArray(
          kilocode_users.id,
          users.map(user => user.id)
        )
      );
    const beforeById = new Map(before.map(row => [row.id, row.total]));
    const category = `BULK_AMBIGUOUS_${crypto.randomUUID()}`;
    const originalTransaction = db.transaction.bind(db);
    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async callback => {
      return originalTransaction(async tx => {
        await callback(tx);
        throw new Error('chunk outcome unknown');
      });
    });

    const results = await grantBulkUserCreditsForCategoryConfig(
      users,
      { credit_category: category, counts_as_selfservice: false, amount_usd: 5 },
      { credit_category: category, amount_usd: 5 }
    );

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(results.size).toBe(users.length);
    for (const user of users) {
      expect(results.get(user.id)).toEqual({
        success: false,
        message: GRANT_MSG_UNEXPECTED_FAILURE,
      });
    }
    const rows = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, category));
    expect(rows).toHaveLength(0);
    const after = await db
      .select({
        id: kilocode_users.id,
        total: kilocode_users.total_microdollars_acquired,
      })
      .from(kilocode_users)
      .where(
        inArray(
          kilocode_users.id,
          users.map(user => user.id)
        )
      );
    for (const row of after) {
      expect(row.total).toBe(beforeById.get(row.id) ?? 0);
    }
  });

  it('deduplicates repeated user ids so the ledger and balance agree', async () => {
    const user = await insertTestUser();
    const [before] = await db
      .select({
        total: kilocode_users.total_microdollars_acquired,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    const category = `BULK_DUPLICATE_USER_${crypto.randomUUID()}`;

    const results = await grantBulkUserCreditsForCategoryConfig(
      [
        { id: user.id, google_user_email: user.google_user_email },
        { id: user.id, google_user_email: user.google_user_email },
      ],
      { credit_category: category, counts_as_selfservice: false, amount_usd: 5 },
      { credit_category: category, amount_usd: 5 }
    );

    expect(results.size).toBe(1);
    expect(results.get(user.id)).toMatchObject({ success: true });
    const rows = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, category));
    expect(rows).toHaveLength(1);
    const [after] = await db
      .select({
        total: kilocode_users.total_microdollars_acquired,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(after.total).toBe(before.total + toMicrodollars(5));
  });

  it('persists due-lot reconciliation and grants in a single owner update per chunk', async () => {
    const [grantedUser, refusedUser] = await Promise.all([insertTestUser(), insertTestUser()]);
    const lotAmount = toMicrodollars(10);
    const grantAmount = toMicrodollars(5);
    const expiredAt = new Date(Date.now() - millisecondsInDay).toISOString();
    const category = `BULK_DUE_LOT_${crypto.randomUUID()}`;
    const otherLotCategory = `DUE_LOT_${crypto.randomUUID()}`;
    await db.insert(credit_transactions).values([
      {
        kilo_user_id: grantedUser.id,
        is_free: true,
        credit_source: 'promotion',
        amount_microdollars: lotAmount,
        description: 'Due lot',
        credit_category: otherLotCategory,
        expiry_date: expiredAt,
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      },
      {
        kilo_user_id: refusedUser.id,
        is_free: true,
        credit_source: 'promotion',
        amount_microdollars: lotAmount,
        description: 'Due lot with the idempotent category',
        credit_category: category,
        expiry_date: expiredAt,
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        check_category_uniqueness: true,
      },
    ]);
    await db
      .update(kilocode_users)
      .set({
        total_microdollars_acquired: lotAmount,
        microdollars_used: 0,
        next_credit_expiration_at: expiredAt,
      })
      .where(inArray(kilocode_users.id, [grantedUser.id, refusedUser.id]));

    const executedSql: string[] = [];
    const originalTransaction = db.transaction.bind(db);
    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async callback => {
      return originalTransaction(async tx => {
        const execute = jest.spyOn(tx, 'execute');
        try {
          return await callback(tx);
        } finally {
          for (const [query] of execute.mock.calls) {
            executedSql.push(new PgDialect().sqlToQuery(query as never).sql);
          }
          execute.mockRestore();
        }
      });
    });

    const results = await grantBulkUserCreditsForCategoryConfig(
      [grantedUser, refusedUser],
      { credit_category: category, counts_as_selfservice: false, amount_usd: 5 },
      { credit_category: category, amount_usd: 5, is_idempotent: true }
    );

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(results.get(grantedUser.id)).toMatchObject({ success: true });
    expect(results.get(refusedUser.id)).toMatchObject({ success: false });
    const ownerUpdates = executedSql.filter(statement =>
      statement.includes('UPDATE "kilocode_users"')
    );
    expect(ownerUpdates).toHaveLength(1);

    const usersAfter = await db
      .select({
        id: kilocode_users.id,
        total: kilocode_users.total_microdollars_acquired,
        next: kilocode_users.next_credit_expiration_at,
      })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, [grantedUser.id, refusedUser.id]));
    expect(usersAfter).toEqual(
      expect.arrayContaining([
        { id: grantedUser.id, total: grantAmount, next: null },
        { id: refusedUser.id, total: 0, next: null },
      ])
    );
    const categoryRows = await db
      .select({
        kilo_user_id: credit_transactions.kilo_user_id,
        amount_microdollars: credit_transactions.amount_microdollars,
      })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, category));
    expect(categoryRows).toHaveLength(2);
    expect(categoryRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kilo_user_id: grantedUser.id,
          amount_microdollars: grantAmount,
        }),
        expect.objectContaining({
          kilo_user_id: refusedUser.id,
          amount_microdollars: lotAmount,
        }),
      ])
    );
  });
});
