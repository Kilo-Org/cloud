import { db } from '@kilocode/web-shared/lib/drizzle';
import { payment_methods, type PaymentMethod } from '@kilocode/db/schema';
import {
  describePaymentMethods,
  getPaymentStatusByUserIds,
  hasPaymentMethod,
} from './admin-utils-serverside';
import { createTestPaymentMethod } from '@kilocode/web-shared/tests/helpers/payment-method.helper';
import {
  PAYMENT_METHOD_STATUS,
  type PaymentMethodStatus,
} from '@kilocode/web-shared/lib/payment-method-status';

const paymentMethod = (
  overrides: Partial<Pick<PaymentMethod, 'eligible_for_free_credits' | 'deleted_at'>> = {}
): PaymentMethod =>
  ({
    ...createTestPaymentMethod('test-user'),
    ...overrides,
  }) as PaymentMethod;

describe('admin-utils-serverside', () => {
  describe('describePaymentMethods', () => {
    const userWithoutHold = { id: 'test-user', has_validation_novel_card_with_hold: false };
    const userWithHold = { id: 'test-user', has_validation_novel_card_with_hold: true };

    const cases: Array<{
      name: string;
      paymentMethods: PaymentMethod[];
      user: typeof userWithoutHold;
      hasReceivedAnyFreeWelcomeCredits: boolean;
      expected: PaymentMethodStatus;
    }> = [
      {
        name: 'stytch welcome credits takes precedence over payment methods',
        paymentMethods: [paymentMethod({ eligible_for_free_credits: true })],
        user: userWithoutHold,
        hasReceivedAnyFreeWelcomeCredits: true,
        expected: 'stytch welcome credits',
      },
      {
        name: 'has hold when the user has a validation hold',
        paymentMethods: [],
        user: userWithHold,
        hasReceivedAnyFreeWelcomeCredits: false,
        expected: 'has hold',
      },
      {
        name: 'none when there are no payment methods',
        paymentMethods: [],
        user: userWithoutHold,
        hasReceivedAnyFreeWelcomeCredits: false,
        expected: 'none',
      },
      {
        name: 'eligible for hold when an active payment method is eligible',
        paymentMethods: [
          paymentMethod({ eligible_for_free_credits: false }),
          paymentMethod({ eligible_for_free_credits: true }),
        ],
        user: userWithoutHold,
        hasReceivedAnyFreeWelcomeCredits: false,
        expected: 'eligible for hold',
      },
      {
        name: 'prev. eligible when only a deleted payment method was eligible',
        paymentMethods: [
          paymentMethod({
            eligible_for_free_credits: true,
            deleted_at: new Date().toISOString(),
          }),
        ],
        user: userWithoutHold,
        hasReceivedAnyFreeWelcomeCredits: false,
        expected: 'prev. eligible',
      },
      {
        name: 'all deleted when all payment methods are deleted and ineligible',
        paymentMethods: [
          paymentMethod({
            eligible_for_free_credits: false,
            deleted_at: new Date().toISOString(),
          }),
        ],
        user: userWithoutHold,
        hasReceivedAnyFreeWelcomeCredits: false,
        expected: 'all deleted',
      },
      {
        name: 'has ineligible when active payment methods are not eligible',
        paymentMethods: [paymentMethod({ eligible_for_free_credits: false })],
        user: userWithoutHold,
        hasReceivedAnyFreeWelcomeCredits: false,
        expected: 'has ineligible',
      },
    ];

    it.each(cases)(
      '$name',
      ({ paymentMethods, user, hasReceivedAnyFreeWelcomeCredits, expected }) => {
        const status = describePaymentMethods(
          paymentMethods,
          user,
          hasReceivedAnyFreeWelcomeCredits
        );
        expect(status).toBe(expected);
        expect(PAYMENT_METHOD_STATUS).toContain(status);
      }
    );
  });

  describe('getPaymentStatusByUserIds', () => {
    it('groups rows by user and only selects the payment status columns', async () => {
      const userId = crypto.randomUUID();
      const otherUserId = crypto.randomUUID();
      await db.insert(payment_methods).values([
        {
          ...createTestPaymentMethod(userId),
          stripe_data: { secret: 'wide-jsonb-payload' },
        },
        {
          ...createTestPaymentMethod(userId),
          deleted_at: new Date().toISOString(),
          eligible_for_free_credits: false,
          stripe_data: { secret: 'another-wide-jsonb-payload' },
        },
        createTestPaymentMethod(otherUserId),
      ]);

      const result = await getPaymentStatusByUserIds([userId]);

      expect(Object.keys(result)).toEqual([userId]);
      expect(result[userId]).toHaveLength(2);
      for (const row of result[userId] ?? []) {
        expect(Object.keys(row).sort()).toEqual([
          'deleted_at',
          'eligible_for_free_credits',
          'user_id',
        ]);
        expect(row.user_id).toBe(userId);
        expect(row).not.toHaveProperty('stripe_data');
      }
      expect(result[userId]?.filter(row => row.deleted_at === null)).toHaveLength(1);
      expect(result[userId]?.filter(row => row.deleted_at !== null)).toHaveLength(1);
    });
  });

  describe('hasPaymentMethod', () => {
    it('should return true when user has an active payment method', async () => {
      const userId = 'test-user-1';
      const paymentMethod = createTestPaymentMethod(userId);
      await db.insert(payment_methods).values(paymentMethod);

      const result = await hasPaymentMethod(userId);
      expect(result).toBe(true);
    });

    it('should return false when user has no payment method', async () => {
      const result = await hasPaymentMethod('non-existent-user');
      expect(result).toBe(false);
    });

    it('should return false when user only has deleted payment methods', async () => {
      const userId = 'test-user-2';
      const deletedPaymentMethod = {
        ...createTestPaymentMethod(userId),
        deleted_at: new Date().toISOString(),
      };
      await db.insert(payment_methods).values(deletedPaymentMethod);

      const result = await hasPaymentMethod(userId);
      expect(result).toBe(false);
    });

    it('should return true when user has both active and deleted payment methods', async () => {
      const userId = 'test-user-3';
      const activePaymentMethod = createTestPaymentMethod(userId);
      const deletedPaymentMethod = {
        ...createTestPaymentMethod(userId),
        deleted_at: new Date().toISOString(),
      };

      await db.insert(payment_methods).values([activePaymentMethod, deletedPaymentMethod]);

      const result = await hasPaymentMethod(userId);
      expect(result).toBe(true);
    });
  });
});
