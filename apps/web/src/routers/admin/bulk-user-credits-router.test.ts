import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { bulkUserCreditsRouter } from './bulk-user-credits-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { admin_action_audit_logs, credit_transactions } from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import {
  grantBulkPersonalCreditsForCategoryConfig,
  grantCreditForCategory,
  grantCreditForCategoryConfig,
} from '@kilocode/web-shared/lib/promotionalCredits';
import type * as PromotionalCreditsModule from '@kilocode/web-shared/lib/promotionalCredits';
import { getPromoCreditCategory } from '@kilocode/web-shared/lib/promoCreditCategories';
import type * as PromoCreditCategoriesModule from '@kilocode/web-shared/lib/promoCreditCategories';
import type { PromoCreditCategoryConfig } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import {
  getCachedCreditCategoryStats,
  invalidateCreditCategoryStatsCache,
} from '@/lib/admin/credit-category-stats';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ bulkUserCredits: bulkUserCreditsRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => {
  const actual = jest.requireActual<typeof PromotionalCreditsModule>(
    '@kilocode/web-shared/lib/promotionalCredits'
  );
  return {
    ...actual,
    grantCreditForCategory: jest.fn((...args: Parameters<typeof actual.grantCreditForCategory>) =>
      actual.grantCreditForCategory(...args)
    ),
    grantCreditForCategoryConfig: jest.fn(
      (...args: Parameters<typeof actual.grantCreditForCategoryConfig>) =>
        actual.grantCreditForCategoryConfig(...args)
    ),
    grantBulkPersonalCreditsForCategoryConfig: jest.fn(
      (...args: Parameters<typeof actual.grantBulkPersonalCreditsForCategoryConfig>) =>
        actual.grantBulkPersonalCreditsForCategoryConfig(...args)
    ),
  };
});

jest.mock('@kilocode/web-shared/lib/promoCreditCategories', () => {
  const actual = jest.requireActual<typeof PromoCreditCategoriesModule>(
    '@kilocode/web-shared/lib/promoCreditCategories'
  );
  return {
    ...actual,
    getPromoCreditCategory: jest.fn((...args: Parameters<typeof actual.getPromoCreditCategory>) =>
      actual.getPromoCreditCategory(...args)
    ),
  };
});

const actualGrantCreditForCategory = jest.requireActual<typeof PromotionalCreditsModule>(
  '@kilocode/web-shared/lib/promotionalCredits'
).grantCreditForCategory;
const actualGrantCreditForCategoryConfig = jest.requireActual<typeof PromotionalCreditsModule>(
  '@kilocode/web-shared/lib/promotionalCredits'
).grantCreditForCategoryConfig;
const actualGrantBulkPersonalCreditsForCategoryConfig = jest.requireActual<
  typeof PromotionalCreditsModule
>('@kilocode/web-shared/lib/promotionalCredits').grantBulkPersonalCreditsForCategoryConfig;
const actualGetPromoCreditCategory = jest.requireActual<typeof PromoCreditCategoriesModule>(
  '@kilocode/web-shared/lib/promoCreditCategories'
).getPromoCreditCategory;

const mockedGrantCreditForCategory = jest.mocked(grantCreditForCategory);
const mockedGrantCreditForCategoryConfig = jest.mocked(grantCreditForCategoryConfig);
const mockedGrantBulkPersonalCreditsForCategoryConfig = jest.mocked(
  grantBulkPersonalCreditsForCategoryConfig
);
const mockedGetPromoCreditCategory = jest.mocked(getPromoCreditCategory);

const adminBulkGrantPromotion: PromoCreditCategoryConfig = {
  credit_category: 'admin-bulk-grant',
  description: 'Admin bulk credit grant to personal accounts',
  is_idempotent: false,
};

beforeEach(() => {
  mockedGrantCreditForCategory.mockReset().mockImplementation(actualGrantCreditForCategory);
  mockedGrantCreditForCategoryConfig
    .mockReset()
    .mockImplementation(actualGrantCreditForCategoryConfig);
  mockedGrantBulkPersonalCreditsForCategoryConfig
    .mockReset()
    .mockImplementation(actualGrantBulkPersonalCreditsForCategoryConfig);
  mockedGetPromoCreditCategory.mockReset().mockImplementation(actualGetPromoCreditCategory);
});

describe('bulk user credits router', () => {
  it('allows ordinary admins to match users but not grant credits', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const recipient = await insertTestUser();
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.admin.bulkUserCredits.matchUsers({ emails: [recipient.google_user_email] })
    ).resolves.toMatchObject({
      matched: [{ userId: recipient.id }],
      unmatched: [],
    });

    await expect(
      caller.admin.bulkUserCredits.grantBulkCredits({
        emails: [recipient.google_user_email],
        amountUsd: 5,
      })
    ).rejects.toThrow('Credit management access required');

    const transactions = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, recipient.id));
    expect(transactions).toHaveLength(0);
  });

  it('attributes each successful grant to the authenticated credit manager', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all([insertTestUser(), insertTestUser()]);
    const missingEmail = `missing-${crypto.randomUUID()}@example.com`;
    const caller = await createSessionCallerForUser(admin.id);

    const results = await caller.admin.bulkUserCredits.grantBulkCredits({
      emails: [...recipients.map(user => user.google_user_email), missingEmail],
      amountUsd: 7,
      description: 'Support adjustment',
    });

    expect(results.filter(result => result.success)).toHaveLength(2);
    expect(results.find(result => result.email === missingEmail)).toMatchObject({ success: false });

    const transactions = await db
      .select({
        kilo_user_id: credit_transactions.kilo_user_id,
        created_by_kilo_user_id: credit_transactions.created_by_kilo_user_id,
        credit_category: credit_transactions.credit_category,
        description: credit_transactions.description,
      })
      .from(credit_transactions)
      .where(
        inArray(
          credit_transactions.kilo_user_id,
          recipients.map(user => user.id)
        )
      );

    expect(transactions).toHaveLength(2);
    expect(transactions).toEqual(
      expect.arrayContaining(
        recipients.map(user => ({
          kilo_user_id: user.id,
          created_by_kilo_user_id: admin.id,
          credit_category: 'admin-bulk-grant',
          description: 'Support adjustment',
        }))
      )
    );
  });

  it('records one admin audit row per requested user, failures included', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all([insertTestUser(), insertTestUser()]);
    const caller = await createSessionCallerForUser(admin.id);

    await caller.admin.bulkUserCredits.grantBulkCredits({
      emails: [
        ...recipients.map(user => user.google_user_email),
        `missing-${crypto.randomUUID()}@example.com`,
      ],
      amountUsd: 3,
    });

    const rows = await db
      .select({
        action: admin_action_audit_logs.action,
        outcome: admin_action_audit_logs.outcome,
        target_type: admin_action_audit_logs.target_type,
        target_id: admin_action_audit_logs.target_id,
        metadata: admin_action_audit_logs.metadata,
      })
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));

    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        ...recipients.map(user => ({
          action: 'credits.bulk_grant',
          outcome: 'success',
          target_type: 'user',
          target_id: user.id,
          metadata: { amountUsd: 3, expirationDate: null },
        })),
        {
          action: 'credits.bulk_grant',
          outcome: 'failure',
          target_type: null,
          target_id: null,
          metadata: { amountUsd: 3, expirationDate: null, errorCode: 'user_not_found' },
        },
      ])
    );
  });

  it('records only failure rows when no grant succeeds, without the addresses', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const blocked = await insertTestUser({ blocked_reason: 'abuse' });
    const missingEmail = `missing-${crypto.randomUUID()}@example.com`;
    const caller = await createSessionCallerForUser(admin.id);

    const results = await caller.admin.bulkUserCredits.grantBulkCredits({
      emails: [blocked.google_user_email, missingEmail],
      amountUsd: 3,
    });
    expect(results.every(result => !result.success)).toBe(true);

    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));

    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'credits.bulk_grant',
          outcome: 'failure',
          target_type: 'user',
          target_id: blocked.id,
          metadata: { amountUsd: 3, expirationDate: null, errorCode: 'user_blocked' },
        }),
        expect.objectContaining({
          action: 'credits.bulk_grant',
          outcome: 'failure',
          target_id: null,
          metadata: { amountUsd: 3, expirationDate: null, errorCode: 'user_not_found' },
        }),
      ])
    );
    const stored = JSON.stringify(rows.map(row => [row.target_id, row.message, row.metadata]));
    expect(stored).not.toContain(blocked.google_user_email);
    expect(stored).not.toContain(missingEmail);
  });

  it('refuses an account blocked only by timestamp without granting credits', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const blocked = await insertTestUser({
      blocked_at: new Date().toISOString(),
      blocked_reason: null,
    });
    const caller = await createSessionCallerForUser(admin.id);

    const results = await caller.admin.bulkUserCredits.grantBulkCredits({
      emails: [blocked.google_user_email],
      amountUsd: 3,
    });

    expect(results).toEqual([
      {
        email: blocked.google_user_email,
        userId: blocked.id,
        success: false,
        error: 'User is blocked',
      },
    ]);

    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));

    expect(rows).toHaveLength(1);
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'credits.bulk_grant',
        outcome: 'failure',
        target_type: 'user',
        target_id: blocked.id,
        metadata: { amountUsd: 3, expirationDate: null, errorCode: 'user_blocked' },
      }),
    ]);

    const transactions = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, blocked.id));
    expect(transactions).toHaveLength(0);
  });

  it('resolves the promotion once and grants eligible users in request order', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all(Array.from({ length: 7 }, () => insertTestUser()));
    const blocked = await insertTestUser({ blocked_reason: 'abuse' });
    const missingEmail = `missing-${crypto.randomUUID()}@example.com`;
    const caller = await createSessionCallerForUser(admin.id);

    mockedGetPromoCreditCategory.mockResolvedValue(adminBulkGrantPromotion);

    const emails = [
      ...recipients.map(recipient => recipient.google_user_email),
      missingEmail,
      blocked.google_user_email,
    ];
    const results = await caller.admin.bulkUserCredits.grantBulkCredits({
      emails,
      amountUsd: 7,
    });

    expect(mockedGetPromoCreditCategory).toHaveBeenCalledTimes(1);
    expect(mockedGetPromoCreditCategory).toHaveBeenCalledWith('admin-bulk-grant');
    expect(mockedGrantCreditForCategoryConfig).not.toHaveBeenCalled();
    expect(results.map(result => result.email)).toEqual(emails.map(email => email.toLowerCase()));
    expect(results.slice(0, recipients.length)).toEqual(
      recipients.map(recipient => ({
        email: recipient.google_user_email,
        userId: recipient.id,
        success: true,
      }))
    );
    expect(results.at(-2)).toMatchObject({
      email: missingEmail,
      success: false,
      error: 'User not found',
    });
    expect(results.at(-1)).toMatchObject({
      email: blocked.google_user_email,
      userId: blocked.id,
      success: false,
      error: 'User is blocked',
    });

    const auditRows = await db
      .select({
        outcome: admin_action_audit_logs.outcome,
        target_id: admin_action_audit_logs.target_id,
      })
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));
    expect(auditRows).toEqual(
      expect.arrayContaining(
        recipients.map(recipient => ({ outcome: 'success', target_id: recipient.id }))
      )
    );
  });

  it('grants a chunk of users in one narrow-projection transaction', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all(Array.from({ length: 5 }, () => insertTestUser()));
    const caller = await createSessionCallerForUser(admin.id);

    const originalSelect = db.select.bind(db) as (...args: unknown[]) => unknown;
    const selectFields: unknown[] = [];
    const selectSpy = jest.spyOn(db, 'select').mockImplementation(((...args: unknown[]) => {
      const fields = args[0];
      if (fields) selectFields.push(fields);
      return originalSelect(...args);
    }) as never);
    const transactionSpy = jest.spyOn(db, 'transaction');
    try {
      const results = await caller.admin.bulkUserCredits.grantBulkCredits({
        emails: recipients.map(recipient => recipient.google_user_email),
        amountUsd: 7,
      });

      expect(results.every(result => result.success)).toBe(true);
      expect(transactionSpy).toHaveBeenCalledTimes(1);
      const userSelections = selectFields.filter(
        fields => fields !== null && typeof fields === 'object' && 'google_user_email' in fields
      );
      expect(userSelections).toHaveLength(1);
      expect(Object.keys(userSelections[0] as Record<string, unknown>).sort()).toEqual([
        'blocked_at',
        'blocked_reason',
        'google_user_email',
        'id',
      ]);
    } finally {
      selectSpy.mockRestore();
      transactionSpy.mockRestore();
    }
  });

  it('preserves per-user failure isolation and request order when grants fail', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all([insertTestUser(), insertTestUser(), insertTestUser()]);
    const caller = await createSessionCallerForUser(admin.id);
    await db.insert(credit_transactions).values({
      kilo_user_id: recipients[1]!.id,
      amount_microdollars: 1000,
      is_free: true,
      credit_category: 'admin-bulk-grant',
      check_category_uniqueness: true,
    });
    mockedGetPromoCreditCategory.mockResolvedValue({
      ...adminBulkGrantPromotion,
      is_idempotent: true,
    });

    const results = await caller.admin.bulkUserCredits.grantBulkCredits({
      emails: recipients.map(recipient => recipient.google_user_email),
      amountUsd: 4,
    });

    expect(mockedGetPromoCreditCategory).toHaveBeenCalledTimes(1);
    expect(results[0]).toEqual({
      email: recipients[0]!.google_user_email,
      userId: recipients[0]!.id,
      success: true,
    });
    expect(results[1]).toMatchObject({
      email: recipients[1]!.google_user_email,
      userId: recipients[1]!.id,
      success: false,
    });
    expect(results[1]!.error).toContain('has already been applied');
    expect(results[2]).toEqual({
      email: recipients[2]!.google_user_email,
      userId: recipients[2]!.id,
      success: true,
    });
  });

  it('isolates thrown per-user grant errors and records the thrown error code', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all([insertTestUser(), insertTestUser(), insertTestUser()]);
    const caller = await createSessionCallerForUser(admin.id);
    let redemptionCapReads = 0;
    const promotion = { ...adminBulkGrantPromotion, is_idempotent: true };
    Object.defineProperty(promotion, 'total_redemptions_allowed', {
      get() {
        redemptionCapReads += 1;
        if (redemptionCapReads === 2) {
          throw new TypeError('per-user grant exploded');
        }
        return undefined;
      },
    });
    mockedGetPromoCreditCategory.mockResolvedValue(promotion);

    const results = await caller.admin.bulkUserCredits.grantBulkCredits({
      emails: recipients.map(recipient => recipient.google_user_email),
      amountUsd: 4,
    });

    expect(results).toEqual([
      {
        email: recipients[0]!.google_user_email,
        userId: recipients[0]!.id,
        success: false,
        error: 'per-user grant exploded',
      },
      {
        email: recipients[1]!.google_user_email,
        userId: recipients[1]!.id,
        success: true,
      },
      {
        email: recipients[2]!.google_user_email,
        userId: recipients[2]!.id,
        success: true,
      },
    ]);

    const failedAudit = await db
      .select({
        outcome: admin_action_audit_logs.outcome,
        target_id: admin_action_audit_logs.target_id,
        metadata: admin_action_audit_logs.metadata,
      })
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));

    expect(failedAudit).toEqual(
      expect.arrayContaining([
        {
          outcome: 'failure',
          target_id: recipients[0]!.id,
          metadata: { amountUsd: 4, expirationDate: null, errorCode: 'TypeError' },
        },
      ])
    );
  });

  it('refreshes credit category stats cache after a partial-success bulk grant', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    const failingRecipient = await insertTestUser();
    const missingEmail = `missing-${crypto.randomUUID()}@example.com`;
    const caller = await createSessionCallerForUser(admin.id);
    await db.insert(credit_transactions).values({
      kilo_user_id: failingRecipient.id,
      amount_microdollars: 1000,
      is_free: true,
      credit_category: 'admin-bulk-grant',
      check_category_uniqueness: true,
    });
    mockedGetPromoCreditCategory.mockResolvedValue({
      ...adminBulkGrantPromotion,
      is_idempotent: true,
    });
    const warmStats = [
      {
        credit_category: 'admin-bulk-grant',
        user_count: 1,
        credit_count: 1,
        total_dollars: 1,
        user_count_last_week: 1,
        credit_count_last_week: 1,
        total_dollars_last_week: 1,
        first_used_at: null,
        last_used_at: null,
        blocked_user_count: 0,
      },
    ];
    const freshStats = warmStats.map(stats => ({ ...stats, total_dollars: 8 }));
    const unrelatedCategory = `unrelated-${crypto.randomUUID()}`;
    const warmLoaders = {
      bulk: jest.fn(async () => warmStats),
      aggregate: jest.fn(async () => warmStats),
      unrelated: jest.fn(async () => warmStats),
    };

    invalidateCreditCategoryStatsCache();
    try {
      await getCachedCreditCategoryStats('admin-bulk-grant', warmLoaders.bulk);
      await getCachedCreditCategoryStats(null, warmLoaders.aggregate);
      await getCachedCreditCategoryStats(unrelatedCategory, warmLoaders.unrelated);

      const results = await caller.admin.bulkUserCredits.grantBulkCredits({
        emails: [recipient.google_user_email, failingRecipient.google_user_email, missingEmail],
        amountUsd: 8,
      });
      expect(results.filter(result => result.success)).toHaveLength(1);
      expect(results.filter(result => !result.success)).toHaveLength(2);
      expect(results[1]).toMatchObject({
        email: failingRecipient.google_user_email,
        userId: failingRecipient.id,
        success: false,
      });
      expect(results[1]!.error).toContain('has already been applied');

      const refreshBulk = jest.fn(async () => freshStats);
      const refreshAggregate = jest.fn(async () => freshStats);
      const refreshUnrelated = jest.fn(async () => warmStats);

      await expect(getCachedCreditCategoryStats('admin-bulk-grant', refreshBulk)).resolves.toEqual(
        freshStats
      );
      await expect(getCachedCreditCategoryStats(null, refreshAggregate)).resolves.toEqual(
        freshStats
      );
      await expect(
        getCachedCreditCategoryStats(unrelatedCategory, refreshUnrelated)
      ).resolves.toEqual(warmStats);

      expect(refreshBulk).toHaveBeenCalledTimes(1);
      expect(refreshAggregate).toHaveBeenCalledTimes(1);
      expect(refreshUnrelated).not.toHaveBeenCalled();
      expect(warmLoaders.unrelated).toHaveBeenCalledTimes(1);
    } finally {
      invalidateCreditCategoryStatsCache();
    }
  });

  it('records the thrown error code when the bulk grant rejects unexpectedly', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all([insertTestUser(), insertTestUser()]);
    const caller = await createSessionCallerForUser(admin.id);
    mockedGetPromoCreditCategory.mockResolvedValue(adminBulkGrantPromotion);
    mockedGrantBulkPersonalCreditsForCategoryConfig.mockRejectedValueOnce(
      new TypeError('bulk grant exploded')
    );

    const results = await caller.admin.bulkUserCredits.grantBulkCredits({
      emails: recipients.map(recipient => recipient.google_user_email),
      amountUsd: 5,
    });

    expect(results).toEqual(
      recipients.map(recipient => ({
        email: recipient.google_user_email,
        userId: recipient.id,
        success: false,
        error: 'bulk grant exploded',
      }))
    );

    const auditRows = await db
      .select({
        outcome: admin_action_audit_logs.outcome,
        target_id: admin_action_audit_logs.target_id,
        metadata: admin_action_audit_logs.metadata,
      })
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));

    expect(auditRows).toEqual(
      expect.arrayContaining(
        recipients.map(recipient => ({
          outcome: 'failure',
          target_id: recipient.id,
          metadata: { amountUsd: 5, expirationDate: null, errorCode: 'TypeError' },
        }))
      )
    );
  });

  it('falls back to isolated per-user grants when a chunk transaction fails', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all([insertTestUser(), insertTestUser(), insertTestUser()]);
    const caller = await createSessionCallerForUser(admin.id);
    const transactionSpy = jest
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(new Error('chunk transaction failed'));
    try {
      const results = await caller.admin.bulkUserCredits.grantBulkCredits({
        emails: recipients.map(recipient => recipient.google_user_email),
        amountUsd: 4,
      });

      expect(transactionSpy).toHaveBeenCalledTimes(1 + recipients.length);
      expect(results).toEqual(
        recipients.map(recipient => ({
          email: recipient.google_user_email,
          userId: recipient.id,
          success: true,
        }))
      );
    } finally {
      transactionSpy.mockRestore();
    }

    const transactions = await db
      .select({ kilo_user_id: credit_transactions.kilo_user_id })
      .from(credit_transactions)
      .where(
        inArray(
          credit_transactions.kilo_user_id,
          recipients.map(recipient => recipient.id)
        )
      );
    expect(transactions).toHaveLength(recipients.length);
  });

  it('fails every eligible user when the promotion lookup rejects', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all([insertTestUser(), insertTestUser()]);
    const blocked = await insertTestUser({ blocked_reason: 'abuse' });
    const caller = await createSessionCallerForUser(admin.id);

    mockedGetPromoCreditCategory.mockRejectedValue(new Error('promotion key unavailable'));

    const results = await caller.admin.bulkUserCredits.grantBulkCredits({
      emails: [
        ...recipients.map(recipient => recipient.google_user_email),
        blocked.google_user_email,
      ],
      amountUsd: 5,
    });

    expect(mockedGetPromoCreditCategory).toHaveBeenCalledTimes(1);
    expect(mockedGrantCreditForCategoryConfig).not.toHaveBeenCalled();
    expect(results).toEqual([
      ...recipients.map(recipient => ({
        email: recipient.google_user_email,
        userId: recipient.id,
        success: false,
        error: 'promotion key unavailable',
      })),
      {
        email: blocked.google_user_email,
        userId: blocked.id,
        success: false,
        error: 'User is blocked',
      },
    ]);
  });

  it('returns an empty result without looking up the promotion or users for empty input', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const caller = await createSessionCallerForUser(admin.id);

    const results = await caller.admin.bulkUserCredits.grantBulkCredits({
      emails: [],
      amountUsd: 5,
    });

    expect(results).toEqual([]);
    expect(mockedGetPromoCreditCategory).not.toHaveBeenCalled();
    expect(mockedGrantCreditForCategoryConfig).not.toHaveBeenCalled();
  });

  it('distinguishes an invalid expiration date from a past one', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    const caller = await createSessionCallerForUser(admin.id);

    async function refusalMessage(expirationDate: string): Promise<string> {
      let message = '';
      await caller.admin.bulkUserCredits
        .grantBulkCredits({
          emails: [recipient.google_user_email],
          amountUsd: 5,
          expirationDate,
        })
        .catch((error: unknown) => {
          message = error instanceof Error ? error.message : String(error);
        });
      return message;
    }

    const invalidMessage = await refusalMessage('2026-13-01');
    expect(invalidMessage).toContain('Invalid date');
    expect(invalidMessage).not.toContain('must be in the future');

    const pastMessage = await refusalMessage('2024-01-01');
    expect(pastMessage).toContain('Expiration date must be in the future');
    expect(pastMessage).not.toContain('Invalid date');

    const transactions = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, recipient.id));
    expect(transactions).toHaveLength(0);
  });
});
