import { describe, it, expect } from '@jest/globals';
import { captureException } from '@sentry/nextjs';
import {
  GRANT_MSG_UNEXPECTED_FAILURE,
  grantBulkUserCreditsForCategoryConfig,
} from '@kilocode/web-shared/lib/promotionalCredits';
import { credit_transactions } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { created_before } from '@kilocode/web-shared/lib/promoCustomerRequirement';
import { millisecondsInDay } from 'date-fns/constants';
import { eq } from 'drizzle-orm';

jest.mock('@sentry/nextjs', () => ({
  __esModule: true,
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/stripe-client', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/stripe-client'),
  hasPaymentMethodInStripe: jest.fn(async () => false),
}));

const mockedCaptureException = jest.mocked(captureException);

describe('grantBulkUserCreditsForCategoryConfig telemetry', () => {
  it('captures the chunk error before recovering', async () => {
    const user = await insertTestUser();
    const category = `BULK_CAPTURE_${crypto.randomUUID()}`;
    const chunkError = new Error('chunk failed before commit');
    const originalTransaction = db.transaction.bind(db);
    const transaction = jest.spyOn(db, 'transaction').mockImplementationOnce(async callback => {
      return originalTransaction(async tx => {
        await callback(tx);
        throw chunkError;
      });
    });
    mockedCaptureException.mockClear();

    try {
      const results = await grantBulkUserCreditsForCategoryConfig(
        [user],
        { credit_category: category, counts_as_selfservice: false, amount_usd: 5 },
        { credit_category: category, amount_usd: 5 }
      );

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(results.get(user.id)).toEqual({
        success: false,
        message: GRANT_MSG_UNEXPECTED_FAILURE,
      });
      expect(mockedCaptureException).toHaveBeenCalledWith(chunkError, {
        tags: { source: 'promotional_credits_bulk_grant_chunk' },
        extra: {
          credit_category: category,
          kilo_user_ids: [user.id],
        },
      });
    } finally {
      transaction.mockRestore();
    }
  });
});

describe('grantBulkUserCreditsForCategoryConfig requirements', () => {
  it('loads full user rows before per-user requirement checks', async () => {
    const user = await insertTestUser();
    const category = `BULK_REQUIREMENT_${crypto.randomUUID()}`;
    const results = await grantBulkUserCreditsForCategoryConfig(
      [{ id: user.id, google_user_email: user.google_user_email }],
      { credit_category: category, counts_as_selfservice: false, amount_usd: 5 },
      {
        credit_category: category,
        amount_usd: 5,
        customer_requirement: created_before(new Date(Date.now() + millisecondsInDay)),
      }
    );

    expect(results.get(user.id)).toMatchObject({ success: true });
    const rows = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, category));
    expect(rows).toHaveLength(1);
  });
});
