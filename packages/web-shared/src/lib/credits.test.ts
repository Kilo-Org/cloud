import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { credit_transactions, kilocode_users } from '@kilocode/db/schema';
import { eq, and } from 'drizzle-orm';
import { processTopUp } from './credits';

// Mock firstTopupBonus to avoid side effects (it creates additional transactions)
jest.mock('@kilocode/web-shared/lib/firstTopupBonus', () => ({
  processFirstTopupBonus: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendCreditsTopUpEmail: jest.fn(async () => ({ sent: true })),
}));

describe('processTopUp', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('should prevent duplicate credit transactions via unique constraint', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });

    const stripePaymentId = `stripe-test-duplicate-${Date.now()}-${Math.random()}`;
    const amountInCents = 500;

    // First top-up should succeed
    const result1 = await processTopUp(user, amountInCents, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });
    expect(result1).toBe(true);

    // Second top-up with same stripe_payment_id should be rejected
    const result2 = await processTopUp(user, amountInCents, {
      type: 'stripe',
      stripe_payment_id: stripePaymentId,
    });
    expect(result2).toBe(false);

    // Only one transaction with this stripe_payment_id should exist
    const transactions = await db.query.credit_transactions.findMany({
      where: and(
        eq(credit_transactions.kilo_user_id, user.id),
        eq(credit_transactions.stripe_payment_id, stripePaymentId)
      ),
    });
    expect(transactions.length).toBe(1);
  });

  test('runs onCreditTransactionInserted only when a new payment row is inserted', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const stripePaymentId = `stripe-test-callback-once-${Date.now()}-${Math.random()}`;
    const onCreditTransactionInserted = jest.fn(async () => {});

    await expect(
      processTopUp(
        user,
        500,
        { type: 'stripe', stripe_payment_id: stripePaymentId },
        { onCreditTransactionInserted }
      )
    ).resolves.toBe(true);
    await expect(
      processTopUp(
        user,
        500,
        { type: 'stripe', stripe_payment_id: stripePaymentId },
        { onCreditTransactionInserted }
      )
    ).resolves.toBe(false);

    expect(onCreditTransactionInserted).toHaveBeenCalledTimes(1);
  });

  test('rolls back the credit insert and balance when onCreditTransactionInserted throws', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const stripePaymentId = `stripe-test-callback-rollback-${Date.now()}-${Math.random()}`;

    await expect(
      processTopUp(
        user,
        500,
        { type: 'stripe', stripe_payment_id: stripePaymentId },
        {
          onCreditTransactionInserted: async () => {
            throw new Error('setup persistence failed');
          },
        }
      )
    ).rejects.toThrow('setup persistence failed');

    const transactions = await db.query.credit_transactions.findMany({
      where: and(
        eq(credit_transactions.kilo_user_id, user.id),
        eq(credit_transactions.stripe_payment_id, stripePaymentId)
      ),
    });
    expect(transactions).toHaveLength(0);

    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(updatedUser?.total_microdollars_acquired).toBe(0);
  });

  test('concurrent first deliveries insert one credit row and run the callback once', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const stripePaymentId = `stripe-test-callback-concurrent-${Date.now()}-${Math.random()}`;
    const onCreditTransactionInserted = jest.fn(async () => {});
    let transactionsStarted = 0;
    let releaseTransactionsStart: (() => void) | undefined;
    const bothTransactionsStarted = new Promise<void>(resolve => {
      releaseTransactionsStart = resolve;
    });
    const beforeCreditTransaction = async () => {
      transactionsStarted += 1;
      if (transactionsStarted === 2) releaseTransactionsStart?.();
      await bothTransactionsStarted;
    };

    const results = await Promise.all([
      processTopUp(
        user,
        500,
        { type: 'stripe', stripe_payment_id: stripePaymentId },
        { beforeCreditTransaction, onCreditTransactionInserted }
      ),
      processTopUp(
        user,
        500,
        { type: 'stripe', stripe_payment_id: stripePaymentId },
        { beforeCreditTransaction, onCreditTransactionInserted }
      ),
    ]);

    expect(results.sort()).toEqual([false, true]);
    expect(onCreditTransactionInserted).toHaveBeenCalledTimes(1);
    const transactions = await db.query.credit_transactions.findMany({
      where: and(
        eq(credit_transactions.kilo_user_id, user.id),
        eq(credit_transactions.stripe_payment_id, stripePaymentId)
      ),
    });
    expect(transactions).toHaveLength(1);
    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(updatedUser?.total_microdollars_acquired).toBe(500 * 10_000);
  });

  test('runs beforeCreditTransaction before the dedup check on first delivery and replay', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const stripePaymentId = `stripe-test-before-tx-${Date.now()}-${Math.random()}`;
    const order: string[] = [];

    await processTopUp(
      user,
      500,
      { type: 'stripe', stripe_payment_id: stripePaymentId },
      {
        beforeCreditTransaction: async () => {
          order.push('before-first');
        },
        onCreditTransactionInserted: async () => {
          order.push('inserted-first');
        },
      }
    );
    await processTopUp(
      user,
      500,
      { type: 'stripe', stripe_payment_id: stripePaymentId },
      {
        beforeCreditTransaction: async () => {
          order.push('before-replay');
        },
        onCreditTransactionInserted: async () => {
          order.push('inserted-replay');
        },
      }
    );

    expect(order).toEqual(['before-first', 'inserted-first', 'before-replay']);
  });
});
