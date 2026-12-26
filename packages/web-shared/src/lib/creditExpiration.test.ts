import type { credit_transactions } from '@kilocode/db/schema';
import {
  credit_transactions as creditTransactionsTable,
  kilocode_users,
} from '@kilocode/db/schema';
import {
  computeNextExpirationAmount,
  fetchExpiringTransactions,
  processLocalExpirations,
  processUserExpirationsBatch,
} from './creditExpiration';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  defineTestUserInsert,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { computeExpiration } from '@kilocode/db/credit-expiration';
import { grantCreditForCategory } from './promotionalCredits';

const makeTransaction = (
  id: string,
  expiryDate: string,
  baseline: number,
  amount: number,
  description = 'Test credits'
) => ({
  id,
  orb_credit_block_id: `orb_${id}`,
  amount_microdollars: amount,
  expiration_baseline_microdollars_used: baseline,
  expiry_date: expiryDate,
  description,
  is_free: true,
});

const userMicrodollarsUsed = (microdollars_used: number) => ({
  id: 'ignored',
  microdollars_used,
});

type Transaction = ReturnType<typeof makeTransaction>;
type NewTransaction = typeof credit_transactions.$inferInsert;

const applyExpirationResult = (
  transactions: Transaction[],
  result: ReturnType<typeof computeExpiration>
): Transaction[] => {
  const expiredIds = new Set(result.newTransactions.map(t => t.original_transaction_id));
  return transactions
    .filter(t => !expiredIds.has(t.id))
    .map(t => ({
      ...t,
      expiration_baseline_microdollars_used:
        result.newBaselines.get(t.id) ?? t.expiration_baseline_microdollars_used,
    }));
};

describe('computeExpiration', () => {
  const now = new Date('2024-01-15');

  it('returns empty result when no transactions are expired', () => {
    const transactions = [makeTransaction('t1', '2024-02-01', 0, 1000)];
    const user = userMicrodollarsUsed(500);

    const result = computeExpiration(transactions, user, now, user.id);
    expect(result.newTransactions).toHaveLength(0);
    expect(result.newBaselines.size).toBe(0);
  });

  it('expires full amount when user has no usage', () => {
    const transactions = [makeTransaction('t1', '2024-01-10', 0, 1000)];
    const user = userMicrodollarsUsed(0);

    const result = computeExpiration(transactions, user, now, user.id);

    expect(result.newTransactions).toHaveLength(1);
    expect(result.newTransactions[0].amount_microdollars).toBe(-1000);
    expect(result.newBaselines.size).toBe(0);
  });

  it('expires nothing when user has used all credits', () => {
    const transactions = [makeTransaction('t1', '2024-01-10', 0, 1000)];
    const user = userMicrodollarsUsed(1500);

    const result = computeExpiration(transactions, user, now, user.id);

    expect(result.newTransactions).toHaveLength(1);
    expect(result.newTransactions[0].amount_microdollars).toBe(0);
    expect(result.newBaselines.size).toBe(0);
  });

  it('handles partial expiry correctly', () => {
    const transactions = [makeTransaction('t1', '2024-01-10', 0, 1000)];
    const user = userMicrodollarsUsed(400);

    const result = computeExpiration(transactions, user, now, user.id);

    expect(result.newTransactions).toHaveLength(1);
    expect(result.newTransactions[0].amount_microdollars).toBe(-600);
  });

  it('sets correct metadata on new transaction', () => {
    const transactions = [makeTransaction('t1', '2024-01-10', 0, 1000, 'Promo credits')];
    const user = userMicrodollarsUsed(0);

    const result = computeExpiration(transactions, user, now, user.id);

    expect(result.newTransactions[0].kilo_user_id).toBe('ignored');
    expect(result.newTransactions[0].credit_category).toBe('credits_expired');
    expect(result.newTransactions[0].is_free).toBe(true);
    expect(result.newTransactions[0].created_at).toBe('2024-01-10');
    expect(result.newTransactions[0].description).toBe('Expired: Promo credits');
  });

  it('expires all expired transactions in order', () => {
    const transactions = [
      makeTransaction('t2', '2024-01-12', 300, 2000, 'Later credits'),
      makeTransaction('t1', '2024-01-10', 0, 1000, 'Earlier credits'),
    ];
    const user = userMicrodollarsUsed(500);

    const result = computeExpiration(transactions, user, now, user.id);
    expect(result.newTransactions.reduce((sum, t) => sum + t.amount_microdollars, 0)).toBe(-2500);
    expect(result.newTransactions).toHaveLength(2);
    expect(result.newTransactions[0].original_transaction_id).toBe('t1');
    expect(result.newTransactions[0].description).toBe('Expired: Earlier credits');
    expect(result.newTransactions[0].amount_microdollars).toBe(-500);
    expect(result.newTransactions[1].original_transaction_id).toBe('t2');
    expect(result.newTransactions[1].description).toBe('Expired: Later credits');
    expect(result.newTransactions[1].amount_microdollars).toBe(-2000);
    expect(result.newBaselines.get('t2')).toBe(500);
  });

  it('expires all expired transactions in order, even if some are not expired', () => {
    const transactions = [
      makeTransaction('t1', '2024-01-10', 0, 1000, 'Earlier credits'),
      makeTransaction('t2', '2024-01-12', 100, 2000, 'Later credits'),
      makeTransaction('t3', '2024-01-14', 300, 6000, 'Even later credits'),
      makeTransaction('t4', '2024-01-24', 500, 3000, 'Nonexpired credits'),
    ];
    const user = userMicrodollarsUsed(4000);

    const result = computeExpiration(transactions, user, now, user.id);
    expect(result.newTransactions.reduce((sum, t) => sum + t.amount_microdollars, 0)).toBe(-5000);

    expect(result.newTransactions).toHaveLength(3);
    expect(result.newTransactions[0].original_transaction_id).toBe('t1');
    expect(result.newTransactions[0].amount_microdollars).toBe(0);

    expect(result.newTransactions[1].original_transaction_id).toBe('t2');
    expect(result.newTransactions[1].amount_microdollars).toBe(0);

    expect(result.newTransactions[2].original_transaction_id).toBe('t3');
    expect(result.newTransactions[2].amount_microdollars).toBe(-5000);

    expect(result.newBaselines.has('t1')).toBe(false);
    expect(result.newBaselines.get('t2')).toBe(1000);
    expect(result.newBaselines.get('t3')).toBe(3000);
    expect(result.newBaselines.get('t4')).toBe(4000);
  });

  it("when expiring multiple transactions, it correctly uses the transaction's baseline", () => {
    const transactions = [
      makeTransaction('t1', '2024-01-10', 14000, 1000, 'Earlier credits'),
      makeTransaction('t2', '2024-01-12', 15500, 2000, 'Later credits'),
    ];
    const user = userMicrodollarsUsed(16000);

    const result = computeExpiration(transactions, user, now, user.id);
    expect(result.newTransactions.reduce((sum, t) => sum + t.amount_microdollars, 0)).toBe(-1500);

    expect(result.newTransactions).toHaveLength(2);
    expect(result.newTransactions[0].original_transaction_id).toBe('t1');
    expect(result.newTransactions[0].description).toBe('Expired: Earlier credits');
    expect(result.newTransactions[0].amount_microdollars).toBe(0);

    expect(result.newTransactions[1].original_transaction_id).toBe('t2');
    expect(result.newTransactions[1].amount_microdollars).toBe(-1500);

    expect(result.newBaselines.has('t1')).toBe(false);
    expect(result.newBaselines.has('t2')).toBe(false);
  });

  it('shifts baselines for other transactions correctly when partially expiring', () => {
    const transactions = [
      makeTransaction('t1', '2024-01-10', 0, 1000),
      makeTransaction('t2', '2024-01-20', 200, 2000),
      makeTransaction('t3', '2024-02-01', 300, 500),
    ];
    const user = userMicrodollarsUsed(700);

    const result = computeExpiration(transactions, user, now, user.id);

    expect(result.newBaselines.has('t1')).toBe(false);
    expect(result.newBaselines.get('t2')).toBe(700);
    expect(result.newBaselines.get('t3')).toBe(700);
  });

  it('shifts baselines for other transactions correctly when fully expiring', () => {
    const transactions = [
      makeTransaction('t1', '2024-01-10', 0, 1000),
      makeTransaction('t2', '2024-01-20', 600, 2000),
      makeTransaction('t3', '2024-02-01', 1200, 500),
    ];
    const user = userMicrodollarsUsed(1700);

    const result = computeExpiration(transactions, user, now, user.id);

    expect(result.newBaselines.has('t1')).toBe(false);
    expect(result.newBaselines.get('t2')).toBe(1000);
    expect(result.newBaselines.has('t3')).toBe(false);
  });

  it('deals with out-of-order expiry well', () => {
    const transactions = [
      makeTransaction('t1', '2024-01-14', 1000, 1000),
      makeTransaction('t2', '2024-01-10', 1200, 2000), //higher baseline, so acquired later but expires earlier.
      makeTransaction('t3', '2024-02-01', 1300, 500),
    ];
    const user = userMicrodollarsUsed(1700);

    const result = computeExpiration(transactions, user, now, user.id);
    expect(result.newTransactions.reduce((sum, t) => sum + t.amount_microdollars, 0)).toBe(-2300);

    expect(result.newTransactions[0].original_transaction_id).toBe('t2');
    expect(result.newTransactions[0].amount_microdollars).toBe(-1500);
    expect(result.newBaselines.has('t2')).toBe(false);

    expect(result.newBaselines.get('t1')).toBe(1500);
    expect(result.newTransactions[1].original_transaction_id).toBe('t1');
    expect(result.newTransactions[1].amount_microdollars).toBe(-800);

    expect(result.newBaselines.get('t3')).toBe(1700);
  });

  it('deals with out-of-order expiry well, even if unexpired credits have the lowest baseline', () => {
    const transactions = [
      makeTransaction('t1', '2024-02-01', 700, 500),
      makeTransaction('t2', '2024-01-14', 1000, 1000),
      makeTransaction('t3', '2024-01-10', 1200, 2000), //higher baseline, so acquired later but expires earlier.
    ];
    const user = userMicrodollarsUsed(1700);

    const result = computeExpiration(transactions, user, now, user.id);
    expect(result.newTransactions.reduce((sum, t) => sum + t.amount_microdollars, 0)).toBe(-2300);

    expect(result.newTransactions[0].original_transaction_id).toBe('t3');
    expect(result.newTransactions[0].amount_microdollars).toBe(-1500);
    expect(result.newBaselines.has('t3')).toBe(false);

    expect(result.newTransactions[1].original_transaction_id).toBe('t2');
    expect(result.newTransactions[1].amount_microdollars).toBe(-800);
    expect(result.newBaselines.get('t2')).toBe(1500);

    expect(result.newBaselines.get('t1')).toBe(1400);
  });

  it('deals with out-of-order expiry well, 2', () => {
    const transactions = [
      makeTransaction('t1', '2024-01-14', 1000, 1000),
      makeTransaction('t2', '2024-01-12', 1100, 2000),
      makeTransaction('t3', '2024-01-10', 1200, 2000), //higher baseline, so acquired later but expires earlier.
      makeTransaction('t4', '2024-02-01', 1300, 500),
    ];
    const user = userMicrodollarsUsed(1700);

    const result = computeExpiration(transactions, user, now, user.id);
    expect(result.newTransactions.reduce((sum, t) => sum + t.amount_microdollars, 0)).toBe(-4300);

    expect(result.newTransactions[0].original_transaction_id).toBe('t3');
    expect(result.newTransactions[0].amount_microdollars).toBe(-1500);
    expect(result.newTransactions[1].original_transaction_id).toBe('t2');
    expect(result.newTransactions[1].amount_microdollars).toBe(-1900);
    expect(result.newTransactions[2].original_transaction_id).toBe('t1');
    expect(result.newTransactions[2].amount_microdollars).toBe(-900);

    expect(result.newBaselines.has('t3')).toBe(false);
    expect(result.newBaselines.get('t2')).toBe(1600);
    expect(result.newBaselines.get('t1')).toBe(1600);
    expect(result.newBaselines.get('t4')).toBe(1700);
  });

  it('deals with out-of-order expiry well, 3', () => {
    const transactions = [
      makeTransaction('t1', '2024-01-14', 1000, 1000),
      makeTransaction('t2', '2024-01-12', 1400, 2000),
      makeTransaction('t3', '2024-01-10', 1200, 2000), //higher baseline, so acquired later but expires earlier.
      makeTransaction('t4', '2024-02-01', 1300, 500),
    ];
    const user = userMicrodollarsUsed(1700);

    const result = computeExpiration(transactions, user, now, user.id);
    expect(result.newTransactions.reduce((sum, t) => sum + t.amount_microdollars, 0)).toBe(-4300);

    expect(result.newTransactions[0].original_transaction_id).toBe('t3');
    expect(result.newTransactions[0].amount_microdollars).toBe(-1500);
    expect(result.newTransactions[1].original_transaction_id).toBe('t2');
    expect(result.newTransactions[1].amount_microdollars).toBe(-2000);
    expect(result.newTransactions[2].original_transaction_id).toBe('t1');
    expect(result.newTransactions[2].amount_microdollars).toBe(-800);

    expect(result.newBaselines.has('t3')).toBe(false);
    expect(result.newBaselines.get('t2')).toBe(1700);
    expect(result.newBaselines.get('t1')).toBe(1500);
    expect(result.newBaselines.get('t4')).toBe(1700);
  });

  it('correctly handles breathing room when later-expiring transaction has lower baseline (2 transactions)', () => {
    const transactions = [
      makeTransaction('t1', '2024-01-14', 4, 10),
      makeTransaction('t2', '2024-01-10', 10, 5), // expires first!
    ];
    const user = userMicrodollarsUsed(15);

    const result = computeExpiration(transactions, user, now, user.id);

    expect(result.newTransactions[0].original_transaction_id).toBe('t2');
    expect(result.newTransactions[0].amount_microdollars).toBe(0);

    expect(result.newBaselines.get('t1')).toBe(9);
    expect(result.newTransactions[1].original_transaction_id).toBe('t1');
    expect(result.newTransactions[1].amount_microdollars).toBe(-4);
  });

  it('correctly handles breathing room when later-expiring transaction has lower baseline (3 transactions)', () => {
    const transactions = [
      makeTransaction('t1', '2024-01-12', 2, 3),
      makeTransaction('t2', '2024-01-14', 4, 10),
      makeTransaction('t3', '2024-01-10', 10, 5), // expires first!
    ];
    const user = userMicrodollarsUsed(15);

    const result = computeExpiration(transactions, user, now, user.id);

    expect(result.newTransactions.reduce((sum, t) => sum + t.amount_microdollars, 0)).toBe(-5);
    expect(result.newTransactions[0].original_transaction_id).toBe('t3');
    expect(result.newTransactions[0].amount_microdollars).toBe(0);

    expect(result.newTransactions[1].original_transaction_id).toBe('t1');
    expect(result.newTransactions[1].amount_microdollars).toBe(0);
    expect(result.newBaselines.get('t1')).toBe(7);

    expect(result.newBaselines.get('t2')).toBe(10);
    expect(result.newTransactions[2].original_transaction_id).toBe('t2');
    expect(result.newTransactions[2].amount_microdollars).toBe(-5);
  });

  const describeIncrementalExpirationScenario = (scenario: {
    name: string;
    transactions: Transaction[];
    microdollarsUsed: number;
    finalDate: Date;
    expectedResults: [string, number][];
  }) => {
    describe(`incremental expiration: ${scenario.name}`, () => {
      const user = userMicrodollarsUsed(scenario.microdollarsUsed);
      const expiryDates = scenario.transactions
        .map(t => new Date(t.expiry_date))
        .filter(d => d < scenario.finalDate)
        .sort((a, b) => a.getTime() - b.getTime());

      const expectTransactionsMatch = (actual: NewTransaction[], expected: [string, number][]) => {
        expect(actual).toHaveLength(expected.length);
        for (let i = 0; i < expected.length; i++) {
          expect(actual[i].original_transaction_id).toBe(expected[i][0]);
          expect(actual[i].amount_microdollars).toBe(expected[i][1]);
        }
      };

      const runIncrementalExpiration = (initialTransactions: Transaction[], dates: Date[]) => {
        let currentTransactions = initialTransactions;
        const collectedTransactions: NewTransaction[] = [];
        for (const date of dates) {
          const result = computeExpiration(currentTransactions, user, date, user.id);
          collectedTransactions.push(...result.newTransactions);
          currentTransactions = applyExpirationResult(currentTransactions, result);
        }
        return collectedTransactions;
      };

      it('incremental day-by-day expiration produces expected results', () => {
        const collected = runIncrementalExpiration(scenario.transactions, expiryDates);
        expectTransactionsMatch(collected, scenario.expectedResults);
      });

      it('immediate mode produces same results as incremental', () => {
        const immediateResult = computeExpiration(
          scenario.transactions,
          user,
          scenario.finalDate,
          user.id
        );
        expectTransactionsMatch(immediateResult.newTransactions, scenario.expectedResults);
      });

      it.each(expiryDates)('split at %s produces same result as full incremental', splitDate => {
        const collected = runIncrementalExpiration(scenario.transactions, [
          splitDate,
          scenario.finalDate,
        ]);
        expectTransactionsMatch(collected, scenario.expectedResults);
      });
    });
  };

  describeIncrementalExpirationScenario({
    name: 'overlapping credits with different expiry dates',
    transactions: [
      makeTransaction('t1', '2024-01-02', 1000, 1000),
      makeTransaction('t2', '2024-01-10', 10500, 1000), // expires first!
      makeTransaction('t3', '2024-01-11', 10300, 1000),
      // t2 and t3 overlap in range 10500-11300
    ],
    microdollarsUsed: 10900,
    finalDate: new Date('2024-01-15'),
    expectedResults: [
      ['t1', 0],
      ['t2', -600],
      ['t3', -800],
    ],
  });
  describeIncrementalExpirationScenario({
    name: 'three overlapping credits expiring on different dates',
    transactions: [
      makeTransaction('t1', '2024-01-10', 100, 100),
      makeTransaction('t2', '2024-01-11', 80, 100),
      makeTransaction('t3', '2024-01-12', 50, 100),
      // all three overlap
    ],
    microdollarsUsed: 150,
    finalDate: new Date('2024-01-15'),
    expectedResults: [
      ['t1', -50],
      ['t2', -80],
      ['t3', -70],
    ],
  });

  describeIncrementalExpirationScenario({
    name: 'overlapping later credits reclaim usage after earlier disjoint credits expired',
    transactions: [
      makeTransaction('t1', '2024-01-01', 0, 100),
      makeTransaction('t2', '2024-01-03', 220, 80),
      makeTransaction('t3', '2024-01-04', 200, 80),
    ],
    microdollarsUsed: 260,
    finalDate: new Date('2024-01-10'),
    expectedResults: [
      ['t1', 0],
      ['t2', -40],
      ['t3', -60],
    ],
  });

  describeIncrementalExpirationScenario({
    name: 'long term overlap',
    transactions: [
      makeTransaction('t1', '2024-01-14', 0, 1000),
      makeTransaction('t2', '2024-01-01', 100, 100),
      makeTransaction('t3', '2024-01-02', 300, 100),
      makeTransaction('t4', '2024-01-03', 500, 100),
      makeTransaction('t5', '2024-01-04', 700, 100),
    ],
    microdollarsUsed: 1000,
    finalDate: new Date('2024-01-15'),
    expectedResults: [
      ['t2', 0],
      ['t3', 0],
      ['t4', 0],
      ['t5', 0],
      ['t1', -400],
    ],
  });
});

describe('processLocalExpirations', () => {
  const insertMigratedTestUser = async (
    userData: Partial<typeof kilocode_users.$inferInsert> = {}
  ) => {
    const user = defineTestUserInsert(userData);
    const [insertedUser] = await db.insert(kilocode_users).values(user).returning();
    // Note: NOT inserting into legacy_orb_credit_expiration_users - this is a migrated user
    return insertedUser;
  };

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(creditTransactionsTable);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kilocode_users);
  });

  it('processes expired transactions and creates expiration entries', async () => {
    const user = await insertMigratedTestUser({
      microdollars_used: 500,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });

    // Insert a transaction that should expire
    const initialId = randomUUID();
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: user.id,
      amount_microdollars: 1000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      id: initialId,
      description: 'Test credits',
    });

    const now = new Date('2024-01-15');
    const result = await processLocalExpirations(user.id, now);

    expect(result).not.toBeNull();

    // Check that expiration transaction was created
    const expirationTxns = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));

    expect(expirationTxns).toHaveLength(1);
    expect(expirationTxns[0].amount_microdollars).toBe(-500); // 1000 - 500 used = 500 expired
    expect(expirationTxns[0].original_transaction_id).toBe(initialId);
  });

  it('expires against current persisted usage rather than a prior caller snapshot', async () => {
    const user = await insertMigratedTestUser({
      microdollars_used: 500,
      total_microdollars_acquired: 1000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });

    const initialId = randomUUID();
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: user.id,
      amount_microdollars: 1000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      id: initialId,
      description: 'Test credits',
    });

    await db
      .update(kilocode_users)
      .set({ microdollars_used: 900 })
      .where(eq(kilocode_users.id, user.id));

    const now = new Date('2024-01-15');
    const result = await processLocalExpirations(user.id, now);

    expect(result).toEqual({
      microdollars_used: 900,
      total_microdollars_acquired: 900,
      next_credit_expiration_at: null,
    });

    const committed = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(committed).toHaveLength(1);
    expect(committed[0].amount_microdollars).toBe(-100);
    expect(committed[0].original_baseline_microdollars_used).toBe(900);

    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(updatedUser!.total_microdollars_acquired).toBe(900);
    expect(updatedUser!.microdollars_used).toBe(900);
    expect(updatedUser!.next_credit_expiration_at).toBeNull();
  });

  it('is idempotent - calling twice does not create duplicate expirations', async () => {
    const user = await insertMigratedTestUser({
      microdollars_used: 0,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });

    await db.insert(creditTransactionsTable).values({
      kilo_user_id: user.id,
      amount_microdollars: 1000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Test credits',
    });

    const now = new Date('2024-01-15');

    const first = await processLocalExpirations(user.id, now);
    const second = await processLocalExpirations(user.id, now);
    expect(second).toEqual(first);

    // Should still only have one expiration transaction
    const expirationTxns = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));

    expect(expirationTxns).toHaveLength(1);
  });

  it('ignores fully exhausted earlier lots when refreshing next_credit_expiration_at', async () => {
    const user = await insertMigratedTestUser({
      microdollars_used: 5_000_000,
      total_microdollars_acquired: 5_000_000,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });
    await db.insert(creditTransactionsTable).values([
      {
        kilo_user_id: user.id,
        amount_microdollars: 5_000_000,
        consumed_microdollars: 5_000_000,
        is_free: true,
        expiry_date: '2024-02-01T00:00:00Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      },
      {
        kilo_user_id: user.id,
        amount_microdollars: 5_000_000,
        is_free: true,
        expiry_date: '2024-03-01T00:00:00Z',
        expiration_baseline_microdollars_used: 5_000_000,
        original_baseline_microdollars_used: 0,
      },
    ]);

    const result = await processLocalExpirations(user.id, new Date('2024-01-15'));

    expect(new Date(result.next_credit_expiration_at ?? '').toISOString()).toBe(
      '2024-03-01T00:00:00.000Z'
    );
    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(new Date(updatedUser!.next_credit_expiration_at ?? '').toISOString()).toBe(
      '2024-03-01T00:00:00.000Z'
    );
  });

  it('returns current state when no expirations are due', async () => {
    const user = await insertMigratedTestUser({
      microdollars_used: 0,
      next_credit_expiration_at: '2024-02-01T00:00:00Z', // Future date
    });

    await db.insert(creditTransactionsTable).values({
      kilo_user_id: user.id,
      amount_microdollars: 1000,
      is_free: true,
      expiry_date: '2024-02-01T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Test credits',
    });

    const now = new Date('2024-01-15');
    const result = await processLocalExpirations(user.id, now);

    expect(result).toEqual({
      microdollars_used: user.microdollars_used,
      total_microdollars_acquired: user.total_microdollars_acquired,
      next_credit_expiration_at: user.next_credit_expiration_at,
    });
  });

  it('returns the same committed state to concurrent callers without duplicate expirations', async () => {
    const user = await insertMigratedTestUser({
      microdollars_used: 0,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });

    await db.insert(creditTransactionsTable).values({
      kilo_user_id: user.id,
      amount_microdollars: 1000,
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Test credits',
    });

    const now = new Date('2024-01-15');

    const [result1, result2] = await Promise.all([
      processLocalExpirations(user.id, now),
      processLocalExpirations(user.id, now),
    ]);

    expect(result1).toEqual(result2);
    expect(result1).toEqual({
      microdollars_used: 0,
      total_microdollars_acquired: user.total_microdollars_acquired - 1000,
      next_credit_expiration_at: null,
    });

    const expirations = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));

    expect(expirations).toHaveLength(1);
    expect(expirations[0].amount_microdollars).toBe(-1000);
  });

  it('grantCreditForCategory sets next_credit_expiration_at correctly', async () => {
    const year = new Date().getUTCFullYear() + 3;

    // Create user with no expiration date set
    const user = await insertMigratedTestUser({
      microdollars_used: 0,
      total_microdollars_acquired: 0,
      next_credit_expiration_at: null,
    });

    // Grant credits with expiry - should set next_credit_expiration_at
    const expiry1 = new Date(Date.UTC(year, 1, 15));
    await grantCreditForCategory(user, {
      credit_category: 'custom',
      counts_as_selfservice: false,
      amount_usd: 5,
      description: 'First credits',
      credit_expiry_date: expiry1,
    });

    const userAfter1 = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(new Date(userAfter1!.next_credit_expiration_at!).getTime()).toBe(expiry1.getTime());

    // Grant credits with earlier expiry - should update to earlier date
    const expiry2 = new Date(Date.UTC(year, 0, 10));
    await grantCreditForCategory(userAfter1!, {
      credit_category: 'custom',
      counts_as_selfservice: false,
      amount_usd: 3,
      description: 'Earlier credits',
      credit_expiry_date: expiry2,
    });

    const userAfter2 = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(new Date(userAfter2!.next_credit_expiration_at!).getTime()).toBe(expiry2.getTime());

    // Grant credits with later expiry - should NOT update (keep earlier date)
    const expiry3 = new Date(Date.UTC(year, 2, 1));
    await grantCreditForCategory(userAfter2!, {
      credit_category: 'custom',
      counts_as_selfservice: false,
      amount_usd: 2,
      description: 'Later credits',
      credit_expiry_date: expiry3,
    });

    const userAfter3 = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(new Date(userAfter3!.next_credit_expiration_at!).getTime()).toBe(expiry2.getTime());
  });

  it('tracks original_baseline_microdollars_used immutably through full lifecycle', async () => {
    // Scenario:
    // 1. Create user with non-zero usage ($2 already spent)
    // 2. Acquire credits A ($10, expires Jan 10) via grantCreditForCategory - original_baseline = 2M
    // 3. User spends $3 more (microdollars_used = 5_000_000)
    // 4. Acquire credits B ($5, expires Jan 20) via grantCreditForCategory - original_baseline = 5M
    // 5. User spends $2 more (microdollars_used = 7_000_000)
    // 6. Jan 15: Expire A - should shift B's expiration_baseline but NOT original_baseline
    // 7. User spends $1 more (microdollars_used = 8_000_000)
    // 8. Jan 25: Expire B - verify original_baseline unchanged

    const year = new Date().getUTCFullYear() + 3;

    // Step 1: Create user with non-zero usage
    const user = await insertMigratedTestUser({
      microdollars_used: 2_000_000, // Start with $2 already spent
      total_microdollars_acquired: 2_000_000,
    });

    // Step 2: Acquire credits A ($10, expires Jan 10) using production function
    const expiryA = new Date(Date.UTC(year, 0, 10));
    const resultA = await grantCreditForCategory(user, {
      credit_category: 'custom',
      counts_as_selfservice: false,
      amount_usd: 10,
      description: 'Credits A',
      credit_expiry_date: expiryA,
    });
    expect(resultA.success).toBe(true);

    // Verify grantCreditForCategory set next_credit_expiration_at
    const userAfterA = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    expect(new Date(userAfterA!.next_credit_expiration_at!).getTime()).toBe(expiryA.getTime());

    // Verify A was created with correct original_baseline
    const txnA = await db.query.credit_transactions.findFirst({
      where: eq(creditTransactionsTable.description, 'Credits A'),
    });
    expect(txnA).toBeDefined();
    expect(txnA!.original_baseline_microdollars_used).toBe(2_000_000);
    expect(txnA!.expiration_baseline_microdollars_used).toBe(2_000_000);

    // Step 3: User spends $3 more (total $5)
    await db
      .update(kilocode_users)
      .set({ microdollars_used: 5_000_000 })
      .where(eq(kilocode_users.id, user.id));

    // Refetch user for next grant
    const userAfterUsage1 = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });

    // Step 4: Acquire credits B ($5, expires Jan 20) using production function
    const expiryB = new Date(Date.UTC(year, 0, 20));
    const resultB = await grantCreditForCategory(userAfterUsage1!, {
      credit_category: 'custom',
      counts_as_selfservice: false,
      amount_usd: 5,
      description: 'Credits B',
      credit_expiry_date: expiryB,
    });
    expect(resultB.success).toBe(true);

    // Verify B was created with correct original_baseline
    const txnB = await db.query.credit_transactions.findFirst({
      where: eq(creditTransactionsTable.description, 'Credits B'),
    });
    expect(txnB).toBeDefined();
    expect(txnB!.original_baseline_microdollars_used).toBe(5_000_000);
    expect(txnB!.expiration_baseline_microdollars_used).toBe(5_000_000);

    // Step 5: User spends $2 more (total $7)
    await db
      .update(kilocode_users)
      .set({ microdollars_used: 7_000_000 })
      .where(eq(kilocode_users.id, user.id));

    // Step 6: Process expiration at Jan 15 (A expires)
    const userAtJan15 = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    const jan15 = new Date(Date.UTC(year, 0, 15));

    await processLocalExpirations(userAtJan15!.id, jan15);

    // Verify: A expired, B's expiration_baseline shifted but original_baseline unchanged
    const txnsAfterFirstExpiry = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.kilo_user_id, user.id));

    const blockB = txnsAfterFirstExpiry.find(t => t.description === 'Credits B');
    expect(blockB).toBeDefined();
    // B's expiration_baseline should have shifted
    // A's range: 2M-12M, used 2M-7M = 5M usage claimed
    // B's original range: 5M-10M, overlaps with A's claimed 2M-7M by 2M (5M-7M)
    // So B's expiration_baseline shifts from 5M to 7M
    expect(blockB!.expiration_baseline_microdollars_used).toBe(7_000_000);
    // But original_baseline must remain unchanged
    expect(blockB!.original_baseline_microdollars_used).toBe(5_000_000);

    // Verify expiration transaction for A was created (linked via original_transaction_id)
    const expirationA = txnsAfterFirstExpiry.find(
      t => t.credit_category === 'credits_expired' && t.original_transaction_id === txnA!.id
    );
    expect(expirationA).toBeDefined();
    // A had $10 (range 2M-12M), user at 7M, so 5M used from A (2M-7M), 5M expired
    expect(expirationA!.amount_microdollars).toBe(-5_000_000);

    // Step 7: User spends $1 more (total $8)
    await db
      .update(kilocode_users)
      .set({ microdollars_used: 8_000_000 })
      .where(eq(kilocode_users.id, user.id));

    // Step 8: Process expiration at Jan 25 (B expires)
    const userAtJan25 = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });
    // Verify next_credit_expiration_at was updated to B's expiry after A expired
    expect(new Date(userAtJan25!.next_credit_expiration_at!).getTime()).toBe(expiryB.getTime());
    const jan25 = new Date(Date.UTC(year, 0, 25));
    await processLocalExpirations(userAtJan25!.id, jan25);

    // Final verification
    const finalTxns = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.kilo_user_id, user.id));

    // Verify B's original_baseline is still unchanged
    const finalBlockB = finalTxns.find(
      t => t.description === 'Credits B' && t.credit_category !== 'credits_expired'
    );
    expect(finalBlockB!.original_baseline_microdollars_used).toBe(5_000_000);

    // Verify expiration transaction for B was created (linked via original_transaction_id)
    const expirationB = finalTxns.find(
      t => t.credit_category === 'credits_expired' && t.original_transaction_id === txnB!.id
    );
    expect(expirationB).toBeDefined();
    // B had $5 (range 5M-10M), baseline shifted to 7M, user at 8M
    // So 1M used from B (7M-8M), 4M expired (8M-10M + the 2M that was shifted = wait, let me recalc)
    // After shift: B's range is 7M-12M (baseline 7M + amount 5M)
    // User at 8M, so 1M used from B, 4M expired
    expect(expirationB!.amount_microdollars).toBe(-4_000_000);
  });

  it('zero-amount expirations are created, do not affect balance, and refresh the pointer', async () => {
    // Scenario: User has fully consumed credits before expiration
    // Should create a zero-amount expiration transaction and not affect balance
    const initialAcquired = 5_000_000; // $5
    const initialUsed = 3_000_000; // $3 (more than the $1 credit, so it's fully consumed)
    const user = await insertMigratedTestUser({
      microdollars_used: initialUsed,
      total_microdollars_acquired: initialAcquired,
      next_credit_expiration_at: '2024-01-10T00:00:00Z',
    });

    const initialId = randomUUID();
    // Add a credit that will expire with zero amount (fully consumed)
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: user.id,
      amount_microdollars: 1_000_000, // $1
      is_free: true,
      expiry_date: '2024-01-10T00:00:00Z',
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      id: initialId,
      description: 'Fully consumed credits',
    });

    const now = new Date('2024-01-15');
    const result = await processLocalExpirations(user.id, now);

    expect(result).toEqual({
      total_microdollars_acquired: initialAcquired,
      microdollars_used: initialUsed,
      next_credit_expiration_at: null,
    });

    // Verify zero-amount expiration transaction was created
    const expirationTxns = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));

    expect(expirationTxns).toHaveLength(1);
    expect(expirationTxns[0].amount_microdollars).toBe(0); // Zero amount
    expect(expirationTxns[0].original_transaction_id).toBe(initialId);

    // Verify user balance is unchanged (zero-amount expiration)
    const updatedUser = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, user.id),
    });

    // Balance should still be: acquired - used = $5 - $3 = $2
    // The zero-amount expiration should not change total_microdollars_acquired
    expect(updatedUser?.total_microdollars_acquired).toBe(initialAcquired);
    expect(updatedUser?.microdollars_used).toBe(initialUsed);

    const balance =
      (updatedUser!.total_microdollars_acquired - updatedUser!.microdollars_used) / 1_000_000;
    expect(balance).toBe(2); // $2 balance
  });
});

describe('processUserExpirationsBatch', () => {
  const insertUser = async (userData: Partial<typeof kilocode_users.$inferInsert> = {}) => {
    const [insertedUser] = await db
      .insert(kilocode_users)
      .values(defineTestUserInsert(userData))
      .returning();
    return insertedUser;
  };

  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(creditTransactionsTable);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kilocode_users);
  });

  it('batches personal expirations across users and ignores organization or closed lots', async () => {
    const expiry = '2024-01-10T00:00:00Z';
    const personalUser = await insertUser({
      microdollars_used: 300,
      total_microdollars_acquired: 1000,
      next_credit_expiration_at: expiry,
    });
    const oauthUser = await insertUser({
      id: 'oauth/non-uuid-user',
      microdollars_used: 0,
      total_microdollars_acquired: 2000,
      next_credit_expiration_at: expiry,
    });
    const voidedLotId = randomUUID();
    await db.insert(creditTransactionsTable).values([
      {
        kilo_user_id: personalUser.id,
        amount_microdollars: 1000,
        is_free: true,
        expiry_date: expiry,
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        description: 'Personal lot',
      },
      {
        kilo_user_id: personalUser.id,
        organization_id: randomUUID(),
        amount_microdollars: 1000,
        is_free: true,
        expiry_date: expiry,
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        description: 'Organization lot',
      },
      {
        id: voidedLotId,
        kilo_user_id: personalUser.id,
        amount_microdollars: 1000,
        is_free: true,
        expiry_date: expiry,
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        description: 'Voided lot',
      },
      {
        kilo_user_id: personalUser.id,
        amount_microdollars: -1000,
        is_free: true,
        credit_category: 'orb_credit_voided',
        original_transaction_id: voidedLotId,
      },
      {
        kilo_user_id: oauthUser.id,
        amount_microdollars: 2000,
        is_free: true,
        expiry_date: expiry,
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        description: 'OAuth user lot',
      },
    ]);

    const now = new Date('2024-01-15');
    const states = await processUserExpirationsBatch(
      [personalUser, oauthUser].map(user => ({
        id: user.id,
        microdollars_used: user.microdollars_used,
        total_microdollars_acquired: user.total_microdollars_acquired,
        next_credit_expiration_at: user.next_credit_expiration_at,
      })),
      now
    );

    expect(states.get(personalUser.id)).toEqual({
      microdollars_used: 300,
      total_microdollars_acquired: 300,
      next_credit_expiration_at: null,
    });
    expect(states.get(oauthUser.id)).toEqual({
      microdollars_used: 0,
      total_microdollars_acquired: 0,
      next_credit_expiration_at: null,
    });

    const expired = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(expired).toHaveLength(2);
    expect(expired.find(row => row.kilo_user_id === personalUser.id)).toMatchObject({
      amount_microdollars: -700,
      organization_id: null,
    });
    expect(expired.find(row => row.kilo_user_id === oauthUser.id)).toMatchObject({
      amount_microdollars: -2000,
      organization_id: null,
    });

    const updatedPersonal = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, personalUser.id),
    });
    expect(updatedPersonal).toMatchObject({
      total_microdollars_acquired: 300,
      microdollars_used: 300,
      next_credit_expiration_at: null,
    });
  });

  it('retries with fresh state when a snapshot loses an optimistic concurrency race', async () => {
    const expiry = '2024-01-10T00:00:00Z';
    const user = await insertUser({
      microdollars_used: 500,
      total_microdollars_acquired: 1000,
      next_credit_expiration_at: expiry,
    });
    await db.insert(creditTransactionsTable).values({
      kilo_user_id: user.id,
      amount_microdollars: 1000,
      is_free: true,
      expiry_date: expiry,
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Test credits',
    });

    const now = new Date('2024-01-15');
    const states = await processUserExpirationsBatch(
      [
        {
          id: user.id,
          microdollars_used: 0,
          total_microdollars_acquired: 1000,
          next_credit_expiration_at: expiry,
        },
      ],
      now
    );

    expect(states.get(user.id)).toEqual({
      microdollars_used: 500,
      total_microdollars_acquired: 500,
      next_credit_expiration_at: null,
    });
    const expired = await db
      .select()
      .from(creditTransactionsTable)
      .where(eq(creditTransactionsTable.credit_category, 'credits_expired'));
    expect(expired).toHaveLength(1);
    expect(expired[0].amount_microdollars).toBe(-500);
  });
});

describe('computeNextExpirationAmount', () => {
  it('returns null when nextExpirationAt is null', () => {
    const result = computeNextExpirationAmount([], { id: 'org', microdollars_used: 0 }, null);
    expect(result).toBeNull();
  });

  it('returns total unused amount for a single grant with no usage', () => {
    const transactions = [makeTransaction('t1', '2024-02-01', 0, 1_000_000)];
    const entity = { id: 'org', microdollars_used: 0 };

    const result = computeNextExpirationAmount(transactions, entity, '2024-02-01');

    expect(result).toBe(1_000_000);
  });

  it('subtracts consumed credits from the expiring amount', () => {
    // Grant of $1, but $0.40 was consumed → $0.60 expires
    const transactions = [makeTransaction('t1', '2024-02-01', 0, 1_000_000)];
    const entity = { id: 'org', microdollars_used: 400_000 };

    const result = computeNextExpirationAmount(transactions, entity, '2024-02-01');

    expect(result).toBe(600_000);
  });

  it('sums multiple grants expiring on the same date', () => {
    // Grant A ($10) + Grant B ($9) both expire Feb 1; Grant C ($50) expires Mar 1
    const transactions = [
      makeTransaction('t1', '2024-02-01', 0, 10_000_000),
      makeTransaction('t2', '2024-02-01', 0, 9_000_000),
      makeTransaction('t3', '2024-03-01', 0, 50_000_000),
    ];
    const entity = { id: 'org', microdollars_used: 0 };

    const result = computeNextExpirationAmount(transactions, entity, '2024-02-01');

    // Only Feb 1 grants are summed; Mar 1 grant is excluded
    expect(result).toBe(19_000_000);
  });

  it('excludes grants expiring on a later date', () => {
    const transactions = [makeTransaction('t1', '2024-03-01', 0, 50_000_000)];
    const entity = { id: 'org', microdollars_used: 0 };

    // Next expiration is Feb 1 but the only grant expires Mar 1
    const result = computeNextExpirationAmount(transactions, entity, '2024-02-01');

    expect(result).toBeNull();
  });

  it('returns null when all grants expiring at that date are fully consumed', () => {
    // Grant of $1, but $1.50 was already consumed → nothing expires
    const transactions = [makeTransaction('t1', '2024-02-01', 0, 1_000_000)];
    const entity = { id: 'org', microdollars_used: 1_500_000 };

    const result = computeNextExpirationAmount(transactions, entity, '2024-02-01');

    expect(result).toBeNull();
  });

  it('accounts for baseline propagation when usage spans multiple grants', () => {
    // Two grants of $10 each expiring Feb 1; total usage = $10 (claims from t1)
    // t1: baseline=0, amount=10M, usage=10M, expires=0
    // t2: baseline raised to 10M by propagation, usageEnd=min(20M,10M)=10M, usage=max(0,10M-10M)=0, expires=10M
    const transactions = [
      makeTransaction('t1', '2024-02-01', 0, 10_000_000),
      makeTransaction('t2', '2024-02-01', 0, 10_000_000),
    ];
    const entity = { id: 'org', microdollars_used: 10_000_000 };

    const result = computeNextExpirationAmount(transactions, entity, '2024-02-01');

    // t1 fully consumed, t2 fully expires → total 10M
    expect(result).toBe(10_000_000);
  });
});

describe('fetchExpiringTransactions', () => {
  afterEach(async () => {
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(creditTransactionsTable);
    // eslint-disable-next-line drizzle/enforce-delete-with-where
    await db.delete(kilocode_users);
  });

  test('returns transactions with expiry dates', async () => {
    const user = await insertTestUser();
    const futureDate = new Date(Date.now() + 86400000).toISOString();

    await db.insert(creditTransactionsTable).values({
      kilo_user_id: user.id,
      amount_microdollars: 5_000_000,
      is_free: true,
      credit_category: 'free_credits',
      expiry_date: futureDate,
    });

    const result = await fetchExpiringTransactions(user.id);
    expect(result).toHaveLength(1);
    expect(result[0].expiry_date).toContain(futureDate.slice(0, 10));
  });

  test.each([
    { category: 'credits_expired', matchesOwner: true, closed: true },
    { category: 'orb_credit_expired', matchesOwner: true, closed: true },
    { category: 'orb_credit_voided', matchesOwner: true, closed: true },
    { category: 'accounting_adjustment', matchesOwner: true, closed: false },
    { category: null, matchesOwner: true, closed: false },
    { category: 'credits_expired', matchesOwner: false, closed: false },
  ])(
    'matches expiration owner and category ($category, owner match: $matchesOwner)',
    async ({ category, matchesOwner, closed }) => {
      const user = await insertTestUser();
      const closureOwner = matchesOwner ? user : await insertTestUser();
      const pastDate = new Date(Date.now() - 86400000).toISOString();

      const [original] = await db
        .insert(creditTransactionsTable)
        .values({
          kilo_user_id: user.id,
          amount_microdollars: 5_000_000,
          is_free: true,
          credit_category: 'free_credits',
          expiry_date: pastDate,
        })
        .returning();

      // Add expiration record
      await db.insert(creditTransactionsTable).values({
        kilo_user_id: closureOwner.id,
        amount_microdollars: -5_000_000,
        is_free: true,
        credit_category: category,
        original_transaction_id: original.id,
      });

      const result = await fetchExpiringTransactions(user.id);
      expect(result.map(transaction => transaction.id)).toEqual(closed ? [] : [original.id]);
    }
  );
});
