import { db } from '@kilocode/web-shared/lib/drizzle';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { admin_action_audit_logs, credit_transactions } from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import {
  grantCreditForCategory,
  grantCreditForCategoryConfig,
} from '@kilocode/web-shared/lib/promotionalCredits';
import type * as PromotionalCreditsModule from '@kilocode/web-shared/lib/promotionalCredits';
import { getPromoCreditCategory } from '@kilocode/web-shared/lib/promoCreditCategories';
import type * as PromoCreditCategoriesModule from '@kilocode/web-shared/lib/promoCreditCategories';
import type { PromoCreditCategoryConfig } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';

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
const actualGetPromoCreditCategory = jest.requireActual<typeof PromoCreditCategoriesModule>(
  '@kilocode/web-shared/lib/promoCreditCategories'
).getPromoCreditCategory;

const mockedGrantCreditForCategory = jest.mocked(grantCreditForCategory);
const mockedGrantCreditForCategoryConfig = jest.mocked(grantCreditForCategoryConfig);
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

  it('resolves the promotion once and grants with bounded concurrency in request order', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all(Array.from({ length: 7 }, () => insertTestUser()));
    const blocked = await insertTestUser({ blocked_reason: 'abuse' });
    const missingEmail = `missing-${crypto.randomUUID()}@example.com`;
    const caller = await createSessionCallerForUser(admin.id);

    mockedGetPromoCreditCategory.mockResolvedValue(adminBulkGrantPromotion);

    let active = 0;
    let maxActive = 0;
    let started = 0;
    async function controlledGrant(userId: string) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      started += 1;
      const index = recipients.findIndex(recipient => recipient.id === userId);
      // Vary completions so they finish out of request order.
      for (let i = 0; i < 14 - index; i++) await Promise.resolve();
      active -= 1;
      return {
        success: true as const,
        message: 'Granted',
        amount_usd: 7,
        credit_transaction_id: `tx-${userId}`,
      };
    }
    mockedGrantCreditForCategory.mockImplementation(user => controlledGrant(user.id));
    mockedGrantCreditForCategoryConfig.mockImplementation(entity =>
      controlledGrant(entity.user.id)
    );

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
    expect(started).toBe(recipients.length);
    expect(maxActive).toBe(5);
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

  it('preserves per-user failure isolation and request order when grants fail', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all([insertTestUser(), insertTestUser(), insertTestUser()]);
    const caller = await createSessionCallerForUser(admin.id);

    mockedGetPromoCreditCategory.mockResolvedValue(adminBulkGrantPromotion);
    mockedGrantCreditForCategoryConfig.mockImplementation(async entity => {
      if (entity.user.id === recipients[1]!.id) {
        throw new Error('ledger failure');
      }
      return {
        success: true as const,
        message: 'Granted',
        amount_usd: 4,
        credit_transaction_id: `tx-${entity.user.id}`,
      };
    });

    const results = await caller.admin.bulkUserCredits.grantBulkCredits({
      emails: recipients.map(recipient => recipient.google_user_email),
      amountUsd: 4,
    });

    expect(mockedGetPromoCreditCategory).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      { email: recipients[0]!.google_user_email, userId: recipients[0]!.id, success: true },
      {
        email: recipients[1]!.google_user_email,
        userId: recipients[1]!.id,
        success: false,
        error: 'ledger failure',
      },
      { email: recipients[2]!.google_user_email, userId: recipients[2]!.id, success: true },
    ]);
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
