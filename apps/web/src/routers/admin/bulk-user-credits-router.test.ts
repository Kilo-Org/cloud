import { db } from '@kilocode/web-shared/lib/drizzle';
import * as promoCategories from '@kilocode/web-shared/lib/promoCreditCategories';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { admin_action_audit_logs, credit_transactions } from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';

jest.mock('@kilocode/web-shared/lib/promoCreditCategories', () => ({
  __esModule: true,
  ...jest.requireActual<typeof promoCategories>('@kilocode/web-shared/lib/promoCreditCategories'),
}));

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

  it('batches eligible grants and resolves the promo category once per request', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipients = await Promise.all([insertTestUser(), insertTestUser(), insertTestUser()]);
    const blocked = await insertTestUser({ blocked_reason: 'abuse' });
    const missingEmail = `missing-${crypto.randomUUID()}@example.com`;
    const caller = await createSessionCallerForUser(admin.id);
    const transaction = jest.spyOn(db, 'transaction');
    const categoryLookup = jest.spyOn(promoCategories, 'getPromoCreditCategory');

    try {
      const results = await caller.admin.bulkUserCredits.grantBulkCredits({
        emails: [
          recipients[0].google_user_email,
          blocked.google_user_email,
          recipients[1].google_user_email.toUpperCase(),
          missingEmail,
          recipients[2].google_user_email,
          recipients[0].google_user_email,
        ],
        amountUsd: 4,
        description: 'Bulk fixture',
      });

      expect(results.map(result => result.email)).toEqual([
        recipients[0].google_user_email.toLowerCase(),
        blocked.google_user_email.toLowerCase(),
        recipients[1].google_user_email.toLowerCase(),
        missingEmail.toLowerCase(),
        recipients[2].google_user_email.toLowerCase(),
      ]);
      expect(results.filter(result => result.success)).toHaveLength(3);
      expect(results[1]).toMatchObject({ success: false, error: 'User is blocked' });
      expect(results[3]).toMatchObject({ success: false, error: 'User not found' });
      expect(categoryLookup).toHaveBeenCalledTimes(1);
      expect(categoryLookup).toHaveBeenCalledWith('admin-bulk-grant');
      expect(transaction).toHaveBeenCalledTimes(1);
    } finally {
      transaction.mockRestore();
      categoryLookup.mockRestore();
    }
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
