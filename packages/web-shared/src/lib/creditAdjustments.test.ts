import { describe, expect, it } from '@jest/globals';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@kilocode/db/schema';
import { reconcileCreditExpirationsInTransaction } from '@kilocode/db/credit-expiration';
import {
  recordRefundDebtRepayment,
  refundDebtAllocationCategory,
} from '@kilocode/db/credit-refund-repayments';
import { db, pool, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassOrgBonusMode } from '@kilocode/db/schema-types';
import {
  isPromotionalGrantEligibleForExpiryEdit,
  lockCreditOwners,
  refundCreditTransaction,
  restoreCreditRefund,
  retireCreditBalance,
  transferCreditLots,
  transferCreditLotsBatch,
  updatePromotionalCreditExpiry,
  type PromotionalExpiryEligibilityRow,
} from './creditAdjustments';
import { getAdminCreditTransactionsForOrganization } from './creditTransactions';

const {
  credit_transactions,
  kilo_pass_org_agreements,
  kilo_pass_org_issuance_snapshots,
  kilo_pass_org_term_versions,
  kilocode_users,
  organization_memberships,
  organizations,
} = schema;

const beforeDeadline = new Date('2030-01-01T00:00:00.000Z');
const deadline = '2030-06-01T00:00:00.000Z';
const afterDeadline = new Date('2030-07-01T00:00:00.000Z');

const promotionalTransferInLot: PromotionalExpiryEligibilityRow = {
  amount_microdollars: 100,
  is_free: true,
  paid_credit_policy: null,
  credit_source: 'promotion',
  credit_category: 'parent_to_child_transfer_in',
  stripe_payment_id: null,
  coinbase_credit_block_id: null,
  is_kilo_pass_base: false,
};

describe('isPromotionalGrantEligibleForExpiryEdit', () => {
  it('allows promotion-sourced parent-to-child transfer-in lots', () => {
    expect(isPromotionalGrantEligibleForExpiryEdit(promotionalTransferInLot)).toBe(true);
  });

  it.each([null, 'stripe', 'other'])(
    'rejects parent-to-child transfer-in lots with credit_source %p',
    creditSource => {
      expect(
        isPromotionalGrantEligibleForExpiryEdit({
          ...promotionalTransferInLot,
          credit_source: creditSource,
        })
      ).toBe(false);
    }
  );
});

function createQueryCountingDb() {
  const statements: string[] = [];
  const countingDb = drizzle(pool, {
    schema,
    logger: { logQuery: (query: string) => statements.push(query) },
  });
  return { countingDb, statements };
}

async function sourceLot(used = 0, expiry: string | null = deadline) {
  const user = await insertTestUser({
    total_microdollars_acquired: 100,
    microdollars_used: used,
    next_credit_expiration_at: expiry,
  });
  const [source] = await db
    .insert(credit_transactions)
    .values({
      kilo_user_id: user.id,
      amount_microdollars: 100,
      is_free: false,
      paid_credit_policy: expiry ? 'one_year' : 'apple_exempt',
      credit_source: expiry ? 'google_play' : 'apple',
      expiry_date: expiry,
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
    })
    .returning();
  return { user, source };
}

async function balance(userId: string) {
  const [user] = await db.select().from(kilocode_users).where(eq(kilocode_users.id, userId));
  return user.total_microdollars_acquired - user.microdollars_used;
}

async function refund(
  userId: string,
  sourceId: string,
  amount: number,
  category: string,
  now = beforeDeadline
) {
  return db.transaction(tx =>
    refundCreditTransaction(tx, {
      owner: { type: 'user', id: userId },
      sourceTransactionId: sourceId,
      amountMicrodollars: amount,
      creditCategory: category,
      description: 'Cash refund',
      now,
    })
  );
}

async function restore(
  userId: string,
  sourceId: string,
  refundId: string,
  category: string,
  now = beforeDeadline
) {
  return db.transaction(tx =>
    restoreCreditRefund(tx, {
      owner: { type: 'user', id: userId },
      sourceTransactionId: sourceId,
      refundTransactionId: refundId,
      creditCategory: category,
      description: 'Refund reversed',
      now,
    })
  );
}

async function expire(userId: string, now = afterDeadline) {
  return db.transaction(tx =>
    reconcileCreditExpirationsInTransaction({ type: 'user', id: userId }, tx, now)
  );
}

async function repaymentGrant(userId: string, amount: number, expiry = '2031-01-01T00:00:00.000Z') {
  return db.transaction(async tx => {
    const [owner] = await tx
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, userId))
      .for('update');
    const [grant] = await tx
      .insert(credit_transactions)
      .values({
        kilo_user_id: userId,
        amount_microdollars: amount,
        is_free: false,
        expiry_date: expiry,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        original_baseline_microdollars_used: owner.microdollars_used,
        expiration_baseline_microdollars_used: Math.min(
          owner.microdollars_used,
          owner.total_microdollars_acquired
        ),
      })
      .returning();
    await recordRefundDebtRepayment(tx, {
      owner: { type: 'user', id: userId },
      transactionId: grant.id,
      priorUsed: owner.microdollars_used,
      priorAcquired: owner.total_microdollars_acquired,
      amountMicrodollars: amount,
    });
    await tx
      .update(kilocode_users)
      .set({ total_microdollars_acquired: owner.total_microdollars_acquired + amount })
      .where(eq(kilocode_users.id, userId));
    return grant;
  });
}

describe('source-lot credit adjustments', () => {
  it('retires a full refund without reclaiming it again at expiry', async () => {
    const { user, source } = await sourceLot(40);
    const result = await refund(user.id, source.id, 100, 'full-refund');
    expect(result.amountMicrodollars).toBe(100);
    expect(await balance(user.id)).toBe(-40);
    await expire(user.id);
    expect(await balance(user.id)).toBe(-40);
    const [lot] = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.id, source.id));
    expect(lot).toMatchObject({
      amount_microdollars: 100,
      consumed_microdollars: 40,
      retired_microdollars: 60,
    });
    const [entry] = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.id, result.creditTransactionId));
    expect(entry).toMatchObject({
      source_transaction_id: source.id,
      original_transaction_id: null,
      refund_principal_microdollars: -100,
    });
  });

  it('keeps prior usage allocation when a partially consumed lot is partially refunded', async () => {
    const { user, source } = await sourceLot(40);
    await refund(user.id, source.id, 30, 'partial-refund');
    expect(await balance(user.id)).toBe(30);
    await expire(user.id);
    expect(await balance(user.id)).toBe(0);
    const [closure] = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.original_transaction_id, source.id));
    expect(closure.amount_microdollars).toBe(-30);
  });

  it('reconciles overdue expiry before cash refund and reclaims only spent principal as debt', async () => {
    const { user, source } = await sourceLot(40);
    const result = await refund(user.id, source.id, 100, 'late-refund', afterDeadline);
    expect(result.amountMicrodollars).toBe(40);
    expect(await balance(user.id)).toBe(-40);
    await expire(user.id);
    expect(await balance(user.id)).toBe(-40);
    const [entry] = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.id, result.creditTransactionId));
    expect(entry.refund_principal_microdollars).toBe(-100);
  });

  it('records a zero-balance refund of fully expired principal once', async () => {
    const { user, source } = await sourceLot();
    const result = await refund(user.id, source.id, 100, 'expired-refund', afterDeadline);
    expect(result).toMatchObject({ wasInserted: true, amountMicrodollars: 0 });
    expect(await refund(user.id, source.id, 100, 'expired-refund', afterDeadline)).toMatchObject({
      wasInserted: false,
      amountMicrodollars: 0,
    });
    expect(await balance(user.id)).toBe(0);
    const reversal = await restore(
      user.id,
      source.id,
      result.creditTransactionId,
      'expired-reversal',
      afterDeadline
    );
    expect(reversal).toMatchObject({ wasInserted: true, amountMicrodollars: 0 });
    expect(await balance(user.id)).toBe(0);
  });

  it('restores a partial refund to the original deadline and cohort without new principal', async () => {
    const { user, source } = await sourceLot(40);
    const debit = await refund(user.id, source.id, 30, 'partial-refund');
    const reversal = await restore(
      user.id,
      source.id,
      debit.creditTransactionId,
      'partial-reversal'
    );
    expect(reversal.amountMicrodollars).toBe(30);
    expect(await balance(user.id)).toBe(60);
    const [entry] = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.id, reversal.creditTransactionId));
    expect({
      ...entry,
      expiry_date: entry.expiry_date ? new Date(entry.expiry_date).toISOString() : null,
    }).toMatchObject({
      expiry_date: deadline,
      paid_credit_policy: 'one_year',
      credit_source: 'google_play',
      source_transaction_id: debit.creditTransactionId,
      retired_microdollars: 30,
      refund_principal_microdollars: 30,
    });
    await expire(user.id);
    expect(await balance(user.id)).toBe(0);
  });

  it('never resurrects expired unspent principal when reversing a refund after its deadline', async () => {
    const { user, source } = await sourceLot(40);
    const debit = await refund(user.id, source.id, 100, 'refund');
    const reversal = await restore(
      user.id,
      source.id,
      debit.creditTransactionId,
      'reversal',
      afterDeadline
    );
    expect(reversal.amountMicrodollars).toBe(40);
    expect(await balance(user.id)).toBe(0);
    const second = await refund(user.id, source.id, 100, 'refund-second-cycle', afterDeadline);
    expect(second.amountMicrodollars).toBe(40);
    expect(await balance(user.id)).toBe(-40);
  });

  it.each([
    ['both before the deadline', beforeDeadline, beforeDeadline],
    ['across the deadline', beforeDeadline, afterDeadline],
    ['both after the deadline', afterDeadline, afterDeadline],
  ])('offsets expired principal once across partial refunds %s', async (_, first, second) => {
    const { user, source } = await sourceLot(20);
    await refund(user.id, source.id, 30, 'partial-refund-1', first);
    await refund(user.id, source.id, 70, 'partial-refund-2', second);
    await expire(user.id);
    expect(await balance(user.id)).toBe(-20);
  });

  it.each([beforeDeadline, afterDeadline])(
    'reclaims a refunded lot in full after its balance was zeroed (refund at %s)',
    async refundAt => {
      const { user, source } = await sourceLot(40);
      await db.transaction(tx =>
        retireCreditBalance(tx, {
          owner: { type: 'user', id: user.id },
          actorId: user.id,
          creditCategory: 'dispute-reset',
          description: 'Reset',
          now: beforeDeadline,
        })
      );
      const result = await refund(user.id, source.id, 100, 'refund-after-reset', refundAt);
      expect(result.amountMicrodollars).toBe(100);
      expect(await balance(user.id)).toBe(-100);
    }
  );

  it('preserves Apple-exempt refunds and reversals without introducing an expiry', async () => {
    const { user, source } = await sourceLot(10, null);
    const debit = await refund(user.id, source.id, 50, 'apple-refund');
    await restore(user.id, source.id, debit.creditTransactionId, 'apple-reversal', afterDeadline);
    expect(await balance(user.id)).toBe(90);
    const [lot] = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.id, source.id));
    expect(lot).toMatchObject({
      expiry_date: null,
      paid_credit_policy: 'apple_exempt',
      credit_source: 'apple',
      retired_microdollars: 0,
    });
  });

  it('serializes duplicate refunds and reversals even without a caller advisory lock', async () => {
    const { user, source } = await sourceLot(20);
    const refunds = await Promise.all(
      Array.from({ length: 3 }, () => refund(user.id, source.id, 100, 'concurrent-refund'))
    );
    expect(refunds.filter(result => result.wasInserted)).toHaveLength(1);
    expect(await balance(user.id)).toBe(-20);
    const debit = refunds.find(result => result.wasInserted);
    if (!debit) throw new Error('Expected refund');
    const reversals = await Promise.all(
      Array.from({ length: 3 }, () =>
        restore(user.id, source.id, debit.creditTransactionId, 'concurrent-reversal')
      )
    );
    expect(reversals.filter(result => result.wasInserted)).toHaveLength(1);
    expect(await balance(user.id)).toBe(80);
  });

  it('retires administrative partial adjustments and resets without expiring them twice', async () => {
    const { user, source } = await sourceLot(20);
    await db.transaction(tx =>
      retireCreditBalance(tx, {
        owner: { type: 'user', id: user.id },
        actorId: user.id,
        creditCategory: 'admin-adjustment',
        description: 'Partial removal',
        amountMicrodollars: 30,
        now: beforeDeadline,
      })
    );
    expect(await balance(user.id)).toBe(50);
    await db.transaction(tx =>
      retireCreditBalance(tx, {
        owner: { type: 'user', id: user.id },
        actorId: user.id,
        creditCategory: 'admin-reset',
        description: 'Reset',
        now: beforeDeadline,
      })
    );
    expect(await balance(user.id)).toBe(0);
    await expire(user.id);
    expect(await balance(user.id)).toBe(0);
    const linked = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.source_transaction_id, source.id));
    expect(linked.map(row => row.amount_microdollars).sort((a, b) => a - b)).toEqual([-50, -30]);
    expect(linked.every(row => row.is_free)).toBe(true);
  });

  it('restores absorbed refund debt to the later repayment lot rather than the original expired cohort', async () => {
    const { user, source } = await sourceLot(20);
    const debit = await refund(user.id, source.id, 100, 'refund');
    const repaid = await repaymentGrant(user.id, 100);
    await db
      .update(kilocode_users)
      .set({ microdollars_used: 70 })
      .where(eq(kilocode_users.id, user.id));
    expect(await balance(user.id)).toBe(30);
    const restored = await restore(
      user.id,
      source.id,
      debit.creditTransactionId,
      'reversal',
      afterDeadline
    );
    expect(restored.amountMicrodollars).toBe(20);
    expect(await balance(user.id)).toBe(50);
    const [lot] = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.id, repaid.id));
    expect(lot.consumed_microdollars).toBe(50);
    await expire(user.id, new Date('2031-02-01T00:00:00.000Z'));
    expect(await balance(user.id)).toBe(0);
  });

  it('restores original unspent principal and debt repaid by later credits before the original deadline', async () => {
    const { user, source } = await sourceLot(20);
    const debit = await refund(user.id, source.id, 100, 'refund');
    await repaymentGrant(user.id, 100);
    await db
      .update(kilocode_users)
      .set({ microdollars_used: 70 })
      .where(eq(kilocode_users.id, user.id));
    await restore(user.id, source.id, debit.creditTransactionId, 'reversal');
    expect(await balance(user.id)).toBe(130);
    await expire(user.id);
    expect(await balance(user.id)).toBe(50);
  });

  it('does not restore debt repayment principal whose own source deadline already passed', async () => {
    const { user, source } = await sourceLot(20);
    const debit = await refund(user.id, source.id, 100, 'refund');
    await repaymentGrant(user.id, 100);
    const restored = await restore(
      user.id,
      source.id,
      debit.creditTransactionId,
      'reversal',
      new Date('2031-02-01T00:00:00.000Z')
    );
    expect(restored.amountMicrodollars).toBe(0);
    expect(await balance(user.id)).toBe(0);
  });

  it('retires other available source lots when refunded spent principal is funded by the current balance', async () => {
    const { user, source } = await sourceLot(100);
    const available = await repaymentGrant(user.id, 100);
    const debit = await refund(user.id, source.id, 100, 'refund');
    expect(await balance(user.id)).toBe(0);
    await expire(user.id);
    expect(await balance(user.id)).toBe(0);
    const restored = await restore(
      user.id,
      source.id,
      debit.creditTransactionId,
      'reversal',
      afterDeadline
    );
    expect(restored.amountMicrodollars).toBe(100);
    const [lot] = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.id, available.id));
    expect(lot.retired_microdollars).toBe(0);
    expect(await balance(user.id)).toBe(100);
  });

  it('pays preexisting usage debt before attributing a later grant to refundable debt', async () => {
    const { user, source } = await sourceLot(120);
    const debit = await refund(user.id, source.id, 100, 'refund');
    const repayment = await repaymentGrant(user.id, 50);
    expect(await balance(user.id)).toBe(-70);
    const [allocation] = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.source_transaction_id, repayment.id),
          eq(
            credit_transactions.credit_category,
            `refund_debt_absorbed:${debit.creditTransactionId}`
          )
        )
      );
    expect(allocation.consumed_microdollars).toBe(30);
    const restored = await restore(
      user.id,
      source.id,
      debit.creditTransactionId,
      'reversal',
      new Date('2031-02-01T00:00:00.000Z')
    );
    expect(restored.amountMicrodollars).toBe(70);
    expect(await balance(user.id)).toBe(0);
  });

  it('allows a requested administrative debit to create debt without negative exposure', async () => {
    const { user } = await sourceLot(80);
    await db.transaction(tx =>
      retireCreditBalance(tx, {
        owner: { type: 'user', id: user.id },
        actorId: user.id,
        creditCategory: 'admin-debit',
        description: 'Debit',
        amountMicrodollars: 50,
        now: beforeDeadline,
      })
    );
    expect(await balance(user.id)).toBe(-30);
    await expire(user.id);
    expect(await balance(user.id)).toBe(-30);
  });
});

type LotSpec = Pick<
  typeof credit_transactions.$inferInsert,
  'amount_microdollars' | 'expiry_date' | 'paid_credit_policy' | 'credit_source' | 'is_free'
>;

async function ownerWithLots<K extends string>(used: number, specs: Record<K, LotSpec>) {
  const entries = Object.entries(specs) as [K, LotSpec][];
  const user = await insertTestUser({
    total_microdollars_acquired: entries.reduce(
      (sum, [, spec]) => sum + spec.amount_microdollars,
      0
    ),
    microdollars_used: used,
  });
  const lots = {} as Record<K, typeof credit_transactions.$inferSelect>;
  for (const [key, spec] of entries) {
    const [lot] = await db
      .insert(credit_transactions)
      .values({
        ...spec,
        kilo_user_id: user.id,
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      })
      .returning();
    lots[key] = lot;
  }
  return { user, lots };
}

async function lotRow(id: string) {
  const [lot] = await db.select().from(credit_transactions).where(eq(credit_transactions.id, id));
  return lot;
}

const laterDeadline = '2031-01-01T00:00:00.000Z';
const afterLaterDeadline = new Date('2031-02-01T00:00:00.000Z');

describe('interleaved refund reversals', () => {
  // Apple Pass month: exempt base 190 and dated bonus 95, with 150 used and the bonus spent first.
  const passLots = () =>
    ownerWithLots(150, {
      base: {
        amount_microdollars: 190,
        expiry_date: null,
        paid_credit_policy: 'apple_exempt',
        credit_source: 'apple',
        is_free: false,
      },
      bonus: {
        amount_microdollars: 95,
        expiry_date: deadline,
        paid_credit_policy: null,
        credit_source: 'apple',
        is_free: true,
      },
    });

  it.each([
    ['base', 'bonus'],
    ['bonus', 'base'],
  ] as const)(
    'restores the full Kilo Pass balance when the %s refund is reversed first',
    async (first, second) => {
      const { user, lots } = await passLots();
      const refunds = {
        base: await refund(user.id, lots.base.id, 190, 'pass-base-refund'),
        bonus: await refund(user.id, lots.bonus.id, 95, 'pass-bonus-refund'),
      };
      expect(await lotRow(refunds.base.creditTransactionId)).toMatchObject({
        amount_microdollars: -190,
        retired_microdollars: 135,
      });
      expect(await lotRow(refunds.bonus.creditTransactionId)).toMatchObject({
        amount_microdollars: -95,
        retired_microdollars: 0,
      });
      expect(await balance(user.id)).toBe(-150);
      await restore(
        user.id,
        lots[first].id,
        refunds[first].creditTransactionId,
        `pass-${first}-reversal`
      );
      expect(await balance(user.id)).toBe(first === 'base' ? 40 : -55);
      await restore(
        user.id,
        lots[second].id,
        refunds[second].creditTransactionId,
        `pass-${second}-reversal`
      );
      expect(await balance(user.id)).toBe(135);
      expect(
        await restore(
          user.id,
          lots[first].id,
          refunds[first].creditTransactionId,
          `pass-${first}-reversal`
        )
      ).toMatchObject({ wasInserted: false, amountMicrodollars: 0 });
      expect(await balance(user.id)).toBe(135);
      expect(await lotRow(lots.base.id)).toMatchObject({
        expiry_date: null,
        consumed_microdollars: 55,
        retired_microdollars: 0,
      });
      expect(await lotRow(lots.bonus.id)).toMatchObject({
        consumed_microdollars: 95,
        retired_microdollars: 0,
      });
      await expire(user.id);
      expect(await balance(user.id)).toBe(135);
    }
  );

  // Store packs: A (earlier deadline) fully spent, C (later deadline) with 80 unspent.
  const packLots = () =>
    ownerWithLots(120, {
      a: {
        amount_microdollars: 100,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'google_play',
        is_free: false,
      },
      c: {
        amount_microdollars: 100,
        expiry_date: laterDeadline,
        paid_credit_policy: 'one_year',
        credit_source: 'google_play',
        is_free: false,
      },
    });

  async function refundBothPacks() {
    const { user, lots } = await packLots();
    const refunds = {
      c: await refund(user.id, lots.c.id, 100, 'pack-c-refund'),
      a: await refund(user.id, lots.a.id, 100, 'pack-a-refund'),
    };
    expect(await balance(user.id)).toBe(-120);
    return { user, lots, refunds };
  }

  it.each([
    ['c', 'a'],
    ['a', 'c'],
  ] as const)('restores both store packs when pack %s is reversed first', async (first, second) => {
    const { user, lots, refunds } = await refundBothPacks();
    await restore(
      user.id,
      lots[first].id,
      refunds[first].creditTransactionId,
      `pack-${first}-reversal`
    );
    expect(await balance(user.id)).toBe(-20);
    await restore(
      user.id,
      lots[second].id,
      refunds[second].creditTransactionId,
      `pack-${second}-reversal`
    );
    expect(await balance(user.id)).toBe(80);
    expect(await lotRow(lots.c.id)).toMatchObject({
      consumed_microdollars: 20,
      retired_microdollars: 0,
    });
    await expire(user.id);
    expect(await balance(user.id)).toBe(80);
    await expire(user.id, afterLaterDeadline);
    expect(await balance(user.id)).toBe(0);
  });

  it('attributes debt absorbed by restored principal to the restoring lot and its deadline', async () => {
    const { user, lots, refunds } = await refundBothPacks();
    await restore(user.id, lots.c.id, refunds.c.creditTransactionId, 'pack-c-reversal');
    const [allocation] = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, user.id),
          eq(
            credit_transactions.credit_category,
            `refund_debt_absorbed:${refunds.a.creditTransactionId}`
          )
        )
      );
    expect({
      ...allocation,
      expiry_date: allocation.expiry_date ? new Date(allocation.expiry_date).toISOString() : null,
    }).toMatchObject({
      source_transaction_id: lots.c.id,
      amount_microdollars: 0,
      consumed_microdollars: 80,
      expiry_date: laterDeadline,
    });
    expect(await lotRow(lots.c.id)).toMatchObject({
      consumed_microdollars: 100,
      retired_microdollars: 0,
    });
  });

  it('does not resurrect restored principal whose restoring lot expired before the later reversal', async () => {
    const { user, lots, refunds } = await refundBothPacks();
    await restore(user.id, lots.c.id, refunds.c.creditTransactionId, 'pack-c-reversal');
    const reversal = await restore(
      user.id,
      lots.a.id,
      refunds.a.creditTransactionId,
      'pack-a-reversal',
      afterLaterDeadline
    );
    expect(reversal.amountMicrodollars).toBe(20);
    expect(await balance(user.id)).toBe(0);
  });

  it('covers unrelated usage debt before attributing restored principal to other refunds', async () => {
    const { user, lots, refunds } = await refundBothPacks();
    await db
      .update(kilocode_users)
      .set({ microdollars_used: 150 })
      .where(eq(kilocode_users.id, user.id));
    await restore(user.id, lots.c.id, refunds.c.creditTransactionId, 'pack-c-reversal');
    expect(await balance(user.id)).toBe(-50);
    const [allocation] = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, user.id),
          eq(
            credit_transactions.credit_category,
            `refund_debt_absorbed:${refunds.a.creditTransactionId}`
          )
        )
      );
    expect(allocation.consumed_microdollars).toBe(50);
    await restore(user.id, lots.a.id, refunds.a.creditTransactionId, 'pack-a-reversal');
    expect(await balance(user.id)).toBe(50);
  });
});

async function transfer(fromId: string, toId: string, amount: number, now = beforeDeadline) {
  return db.transaction(tx =>
    transferCreditLots(tx, {
      from: { type: 'user', id: fromId },
      to: { type: 'user', id: toId },
      actorId: fromId,
      amountMicrodollars: amount,
      incomingCategory: 'parent_to_child_transfer_in',
      outgoingCategory: 'parent_to_child_transfer_out',
      incomingDescription: 'Incoming transfer',
      outgoingDescription: 'Outgoing transfer',
      now,
    })
  );
}

describe('source-lot transfers', () => {
  it('preserves promotional provenance when transferring and allows expiring the incoming lot', async () => {
    const source = await insertTestUser({ total_microdollars_acquired: 100 });
    const target = await insertTestUser();
    const [promoLot] = await db
      .insert(credit_transactions)
      .values({
        kilo_user_id: source.id,
        amount_microdollars: 100,
        is_free: true,
        paid_credit_policy: null,
        credit_source: 'promotion',
        credit_category: 'organization_custom',
        expiry_date: deadline,
        original_baseline_microdollars_used: 0,
        expiration_baseline_microdollars_used: 0,
      })
      .returning();
    await transfer(source.id, target.id, 100);
    const [incoming] = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, target.id),
          eq(credit_transactions.credit_category, 'parent_to_child_transfer_in')
        )
      );
    expect(incoming).toMatchObject({
      amount_microdollars: 100,
      is_free: true,
      paid_credit_policy: null,
      credit_source: 'promotion',
      credit_category: 'parent_to_child_transfer_in',
      source_transaction_id: promoLot.id,
    });
    expect(incoming.expiry_date ? new Date(incoming.expiry_date).toISOString() : null).toBe(
      deadline
    );
    expect(isPromotionalGrantEligibleForExpiryEdit(incoming)).toBe(true);
    const updatedExpiry = '2030-08-01T00:00:00.000Z';
    const result = await db.transaction(tx =>
      updatePromotionalCreditExpiry(tx, {
        owner: { type: 'user', id: target.id },
        transactionId: incoming.id,
        expiryDate: updatedExpiry,
        now: beforeDeadline,
      })
    );
    expect(result).toMatchObject({ ok: true, expiryDate: updatedExpiry });
  });

  it('preserves a nonexpiring Apple lot after earlier expiry has claimed prior usage', async () => {
    const source = await insertTestUser({
      total_microdollars_acquired: 200,
      microdollars_used: 40,
    });
    const target = await insertTestUser();
    const [, apple] = await db
      .insert(credit_transactions)
      .values([
        {
          kilo_user_id: source.id,
          amount_microdollars: 100,
          is_free: false,
          expiry_date: deadline,
          paid_credit_policy: 'one_year',
          credit_source: 'stripe',
          expiration_baseline_microdollars_used: 0,
        },
        {
          kilo_user_id: source.id,
          amount_microdollars: 100,
          is_free: false,
          expiry_date: null,
          paid_credit_policy: 'apple_exempt',
          credit_source: 'apple',
          expiration_baseline_microdollars_used: 0,
        },
      ])
      .returning();
    await transfer(source.id, target.id, 100, afterDeadline);
    const incoming = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, target.id),
          eq(credit_transactions.credit_category, 'parent_to_child_transfer_in')
        )
      );
    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({
      amount_microdollars: 100,
      source_transaction_id: apple.id,
      credit_source: 'apple',
      paid_credit_policy: 'apple_exempt',
      expiry_date: null,
    });
  });

  it('breaks equal-deadline ties by source transaction id before splitting lots', async () => {
    const source = await insertTestUser({
      total_microdollars_acquired: 200,
      microdollars_used: 20,
    });
    const target = await insertTestUser();
    const ids = [crypto.randomUUID(), crypto.randomUUID()].sort();
    await db.insert(credit_transactions).values(
      ids.map(id => ({
        id,
        kilo_user_id: source.id,
        amount_microdollars: 100,
        is_free: false,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        expiration_baseline_microdollars_used: 0,
      }))
    );
    await transfer(source.id, target.id, 100);
    const incoming = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, target.id),
          eq(credit_transactions.credit_category, 'parent_to_child_transfer_in')
        )
      )
      .orderBy(asc(credit_transactions.source_transaction_id));
    expect(incoming.map(row => [row.source_transaction_id, row.amount_microdollars])).toEqual([
      [ids[0], 80],
      [ids[1], 20],
    ]);
  });

  it('splits partially consumed mixed-deadline lots in expiry order and keeps reverse-transfer cohorts', async () => {
    const source = await insertTestUser({
      total_microdollars_acquired: 300,
      microdollars_used: 40,
    });
    const target = await insertTestUser();
    const [early, late, legacy] = await db
      .insert(credit_transactions)
      .values([
        {
          kilo_user_id: source.id,
          amount_microdollars: 100,
          is_free: false,
          expiry_date: deadline,
          paid_credit_policy: 'one_year',
          credit_source: 'stripe',
          expiration_baseline_microdollars_used: 0,
        },
        {
          kilo_user_id: source.id,
          amount_microdollars: 100,
          is_free: true,
          expiry_date: '2030-08-01T00:00:00.000Z',
          paid_credit_policy: 'one_year',
          credit_source: 'pass',
          expiration_baseline_microdollars_used: 0,
        },
        {
          kilo_user_id: source.id,
          amount_microdollars: 100,
          is_free: false,
          expiry_date: null,
          paid_credit_policy: 'apple_exempt',
          credit_source: 'apple',
          expiration_baseline_microdollars_used: 0,
        },
      ])
      .returning();
    await transfer(source.id, target.id, 180);
    expect(await balance(source.id)).toBe(80);
    expect(await balance(target.id)).toBe(180);
    const incoming = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, target.id),
          eq(credit_transactions.credit_category, 'parent_to_child_transfer_in')
        )
      )
      .orderBy(asc(credit_transactions.expiry_date));
    expect(
      incoming.map(row => [
        row.amount_microdollars,
        row.expiry_date ? new Date(row.expiry_date).toISOString() : null,
        row.credit_source,
        row.source_transaction_id,
      ])
    ).toEqual([
      [60, deadline, 'stripe', early.id],
      [100, '2030-08-01T00:00:00.000Z', 'pass', late.id],
      [20, null, 'apple', legacy.id],
    ]);
    await transfer(target.id, source.id, 80);
    const reverse = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, source.id),
          eq(credit_transactions.credit_category, 'parent_to_child_transfer_in')
        )
      )
      .orderBy(asc(credit_transactions.expiry_date));
    expect(
      reverse.map(row => [
        row.amount_microdollars,
        new Date(row.expiry_date ?? '').toISOString(),
        row.credit_source,
      ])
    ).toEqual([
      [60, deadline, 'stripe'],
      [20, '2030-08-01T00:00:00.000Z', 'pass'],
    ]);
    expect(reverse.map(row => row.source_transaction_id)).toEqual(
      incoming.slice(0, 2).map(row => row.id)
    );
    await expire(source.id);
    await expire(target.id);
    expect(await balance(source.id)).toBe(100);
    expect(await balance(target.id)).toBe(100);
  });

  it('allows nonexpiring legacy counter remainder transfers with no lot ledger', async () => {
    const source = await insertTestUser({
      total_microdollars_acquired: 100,
      microdollars_used: 20,
    });
    const target = await insertTestUser();
    await transfer(source.id, target.id, 80);
    expect(await balance(source.id)).toBe(0);
    expect(await balance(target.id)).toBe(80);
    const [incoming] = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, target.id));
    expect(incoming).toMatchObject({
      paid_credit_policy: 'legacy',
      expiry_date: null,
      is_free: true,
    });
  });

  it('accounts for destination debt before a transferred grant expires', async () => {
    const { user } = await sourceLot();
    const target = await insertTestUser({ total_microdollars_acquired: 0, microdollars_used: 20 });
    await transfer(user.id, target.id, 100);
    expect(await balance(target.id)).toBe(80);
    await expire(target.id);
    expect(await balance(target.id)).toBe(0);
  });

  it('serializes opposite-direction transfers without deadlock or duplicated balances', async () => {
    const left = await sourceLot();
    const right = await sourceLot();
    await Promise.all([
      transfer(left.user.id, right.user.id, 30),
      transfer(right.user.id, left.user.id, 40),
    ]);
    expect(await balance(left.user.id)).toBe(110);
    expect(await balance(right.user.id)).toBe(90);
    await expire(left.user.id);
    await expire(right.user.id);
    expect(await balance(left.user.id)).toBe(0);
    expect(await balance(right.user.id)).toBe(0);
  });

  it('rejects concurrent overspending transfers while preserving the winning source lot', async () => {
    const { user } = await sourceLot();
    const targetA = await insertTestUser();
    const targetB = await insertTestUser();
    const results = await Promise.allSettled([
      transfer(user.id, targetA.id, 70),
      transfer(user.id, targetB.id, 70),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(await balance(user.id)).toBe(30);
    expect((await balance(targetA.id)) + (await balance(targetB.id))).toBe(70);
  });

  it('refreshes pointers from live lots instead of fully exhausted earlier lots', async () => {
    const source = await insertTestUser({
      total_microdollars_acquired: 200,
      microdollars_used: 100,
      next_credit_expiration_at: deadline,
    });
    const target = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    await db.insert(credit_transactions).values([
      {
        kilo_user_id: source.id,
        amount_microdollars: 100,
        consumed_microdollars: 100,
        is_free: false,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        expiry_date: deadline,
        expiration_baseline_microdollars_used: 0,
      },
      {
        kilo_user_id: source.id,
        amount_microdollars: 100,
        is_free: false,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        expiry_date: laterDeadline,
        expiration_baseline_microdollars_used: 100,
      },
    ]);

    await transfer(source.id, target.id, 40);

    const [sourceRow, targetRow] = await Promise.all([
      db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, source.id) }),
      db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, target.id) }),
    ]);
    expect(new Date(sourceRow!.next_credit_expiration_at ?? '').toISOString()).toBe(laterDeadline);
    expect(new Date(targetRow!.next_credit_expiration_at ?? '').toISOString()).toBe(laterDeadline);
  });

  it('accepts uppercase organization ids and bumps updated_at on transfers and pointer refreshes', async () => {
    const owner = await insertTestUser();
    const source = await createTestOrganization('Uppercase Source Org', owner.id, 100);
    const target = await createTestOrganization('Uppercase Target Org', owner.id, 0);
    await db.insert(credit_transactions).values({
      kilo_user_id: owner.id,
      organization_id: source.id,
      amount_microdollars: 100,
      is_free: false,
      paid_credit_policy: 'one_year',
      credit_source: 'stripe',
      expiry_date: deadline,
      expiration_baseline_microdollars_used: 0,
    });
    const oldUpdatedAt = new Date('2020-01-01T00:00:00.000Z');
    await db.execute(sql`
      UPDATE organizations
      SET updated_at = ${oldUpdatedAt.toISOString()}::timestamptz
      WHERE id IN (${source.id}::uuid, ${target.id}::uuid)
    `);

    await db.transaction(tx =>
      transferCreditLots(tx, {
        from: { type: 'organization', id: source.id.toUpperCase() },
        to: { type: 'organization', id: target.id.toUpperCase() },
        actorId: owner.id,
        amountMicrodollars: 40,
        incomingCategory: 'parent_to_child_transfer_in',
        outgoingCategory: 'parent_to_child_transfer_out',
        incomingDescription: 'Incoming transfer',
        outgoingDescription: 'Outgoing transfer',
        now: beforeDeadline,
      })
    );

    const [sourceRow, targetRow] = await Promise.all([
      db.query.organizations.findFirst({ where: eq(organizations.id, source.id) }),
      db.query.organizations.findFirst({ where: eq(organizations.id, target.id) }),
    ]);
    expect(sourceRow).toMatchObject({
      total_microdollars_acquired: 60,
      microdollars_used: 0,
      microdollars_balance: 60,
    });
    expect(targetRow).toMatchObject({
      total_microdollars_acquired: 40,
      microdollars_used: 0,
      microdollars_balance: 40,
    });
    expect(new Date(sourceRow!.next_credit_expiration_at ?? '').toISOString()).toBe(deadline);
    expect(new Date(targetRow!.next_credit_expiration_at ?? '').toISOString()).toBe(deadline);
    expect(new Date(sourceRow!.updated_at).getTime()).toBeGreaterThan(oldUpdatedAt.getTime());
    expect(new Date(targetRow!.updated_at).getTime()).toBeGreaterThan(oldUpdatedAt.getTime());
  });

  it('normalizes uppercase organization owners and bumps updated_at when expirations apply', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Expiring Org', owner.id, 100);
    await db
      .update(organizations)
      .set({ next_credit_expiration_at: deadline })
      .where(eq(organizations.id, org.id));
    await db.insert(credit_transactions).values({
      kilo_user_id: owner.id,
      organization_id: org.id,
      amount_microdollars: 100,
      is_free: false,
      paid_credit_policy: 'one_year',
      credit_source: 'stripe',
      expiry_date: deadline,
      expiration_baseline_microdollars_used: 0,
    });
    const oldUpdatedAt = new Date('2020-01-01T00:00:00.000Z');
    await db.execute(sql`
      UPDATE organizations
      SET updated_at = ${oldUpdatedAt.toISOString()}::timestamptz
      WHERE id = ${org.id}::uuid
    `);

    const states = await db.transaction(tx =>
      lockCreditOwners(tx, [{ type: 'organization', id: org.id.toUpperCase() }], afterDeadline)
    );

    expect([...states.values()]).toEqual([
      expect.objectContaining({
        total_microdollars_acquired: 0,
        microdollars_used: 0,
        next_credit_expiration_at: null,
      }),
    ]);
    const updated = await db.query.organizations.findFirst({
      where: eq(organizations.id, org.id),
    });
    expect(new Date(updated!.updated_at).getTime()).toBeGreaterThan(oldUpdatedAt.getTime());
  });

  it('bumps updated_at on raw user balance and pointer updates', async () => {
    const oldUpdatedAt = '2020-01-01T00:00:00.000Z';
    const source = await insertTestUser({
      total_microdollars_acquired: 100,
      microdollars_used: 0,
      next_credit_expiration_at: deadline,
      updated_at: oldUpdatedAt,
    });
    const target = await insertTestUser({ updated_at: oldUpdatedAt });
    await db.insert(credit_transactions).values({
      kilo_user_id: source.id,
      amount_microdollars: 100,
      is_free: false,
      paid_credit_policy: 'one_year',
      credit_source: 'stripe',
      expiry_date: deadline,
      expiration_baseline_microdollars_used: 0,
    });

    await transfer(source.id, target.id, 40);

    const [sourceRow, targetRow] = await Promise.all([
      db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, source.id) }),
      db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, target.id) }),
    ]);
    expect(new Date(sourceRow!.updated_at).getTime()).toBeGreaterThan(
      new Date(oldUpdatedAt).getTime()
    );
    expect(new Date(targetRow!.updated_at).getTime()).toBeGreaterThan(
      new Date(oldUpdatedAt).getTime()
    );
  });
});

describe('batched owner-locked credit adjustments', () => {
  it('batches multi-lot refund retirements and repayment allocations', async () => {
    const { user, lots } = await ownerWithLots(40, {
      source: {
        amount_microdollars: 100,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
      first: {
        amount_microdollars: 5,
        expiry_date: laterDeadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
      second: {
        amount_microdollars: 5,
        expiry_date: laterDeadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
      third: {
        amount_microdollars: 5,
        expiry_date: laterDeadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
      fourth: {
        amount_microdollars: 5,
        expiry_date: laterDeadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
    });
    await db
      .update(kilocode_users)
      .set({ total_microdollars_acquired: 140 })
      .where(eq(kilocode_users.id, user.id));

    const { countingDb, statements } = createQueryCountingDb();
    const result = await countingDb.transaction(tx =>
      refundCreditTransaction(tx as DrizzleTransaction, {
        owner: { type: 'user', id: user.id },
        sourceTransactionId: lots.source.id,
        amountMicrodollars: 100,
        creditCategory: 'batched-refund',
        description: 'Cash refund',
        now: beforeDeadline,
      })
    );

    expect(result.amountMicrodollars).toBe(100);
    expect(await balance(user.id)).toBe(0);
    expect((await lotRow(lots.source.id)).retired_microdollars).toBe(60);
    const absorbedLots = await Promise.all(
      [lots.first, lots.second, lots.third, lots.fourth].map(lot => lotRow(lot.id))
    );
    expect(absorbedLots.map(row => row.retired_microdollars)).toEqual([5, 5, 5, 5]);
    const allocationRows = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, user.id),
          eq(
            credit_transactions.credit_category,
            refundDebtAllocationCategory(result.creditTransactionId)
          )
        )
      );
    expect(allocationRows).toHaveLength(5);
    expect(
      allocationRows.map(row => row.retired_microdollars).sort((left, right) => left - right)
    ).toEqual([5, 5, 5, 5, 20]);
    expect(allocationRows.find(row => row.source_transaction_id === null)).toMatchObject({
      paid_credit_policy: 'legacy',
      credit_source: null,
      expiry_date: null,
      amount_microdollars: 0,
      retired_microdollars: 20,
    });

    const retiredUpdates = statements.filter(
      statement =>
        /update\s+"credit_transactions"/i.test(statement) &&
        statement.includes('retired_microdollars')
    );
    expect(retiredUpdates).toHaveLength(1);
    expect(retiredUpdates[0]).toContain('jsonb_to_recordset');
    expect(
      statements.filter(statement => /insert\s+into\s+"credit_transactions"/i.test(statement))
    ).toHaveLength(2);
  });

  it('batches multi-lot retirement updates and rows', async () => {
    const { user, lots } = await ownerWithLots(0, {
      first: {
        amount_microdollars: 50,
        expiry_date: laterDeadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
      second: {
        amount_microdollars: 40,
        expiry_date: laterDeadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
      third: {
        amount_microdollars: 30,
        expiry_date: laterDeadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
    });
    const { countingDb, statements } = createQueryCountingDb();
    const retired = await countingDb.transaction(tx =>
      retireCreditBalance(tx as DrizzleTransaction, {
        owner: { type: 'user', id: user.id },
        actorId: user.id,
        creditCategory: 'batched-retirement',
        description: 'Retire credits',
        amountMicrodollars: 130,
        now: beforeDeadline,
      })
    );

    expect(retired).toBe(130);
    expect(await balance(user.id)).toBe(-10);
    expect((await lotRow(lots.first.id)).retired_microdollars).toBe(50);
    expect((await lotRow(lots.second.id)).retired_microdollars).toBe(40);
    expect((await lotRow(lots.third.id)).retired_microdollars).toBe(30);
    const rows = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.kilo_user_id, user.id),
          eq(credit_transactions.credit_category, 'batched-retirement')
        )
      )
      .orderBy(asc(credit_transactions.amount_microdollars));
    expect(rows.map(row => row.amount_microdollars)).toEqual([-50, -40, -30, -10]);
    for (const row of rows.filter(row => row.source_transaction_id !== null)) {
      expect(row.retired_microdollars).toBe(-row.amount_microdollars);
    }
    expect(rows.find(row => row.source_transaction_id === null)).toMatchObject({
      paid_credit_policy: 'legacy',
      credit_source: null,
      expiry_date: null,
      retired_microdollars: 0,
    });

    const retiredUpdates = statements.filter(
      statement =>
        /update\s+"credit_transactions"/i.test(statement) &&
        statement.includes('retired_microdollars')
    );
    expect(retiredUpdates).toHaveLength(1);
    expect(retiredUpdates[0]).toContain('jsonb_to_recordset');
    expect(
      statements.filter(statement => /insert\s+into\s+"credit_transactions"/i.test(statement))
    ).toHaveLength(1);
  });

  it('preloads refund debts once and settles batched transfer repayments', async () => {
    const targetA = await insertTestUser({
      total_microdollars_acquired: 100,
      microdollars_used: 20,
    });
    const [lotA1] = await db
      .insert(credit_transactions)
      .values({
        kilo_user_id: targetA.id,
        amount_microdollars: 100,
        is_free: false,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      })
      .returning();
    const refundA1 = await refund(targetA.id, lotA1.id, 100, 'target-a-refund-1');
    const [lotA2] = await db
      .insert(credit_transactions)
      .values({
        kilo_user_id: targetA.id,
        amount_microdollars: 100,
        is_free: false,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        expiration_baseline_microdollars_used: 20,
        original_baseline_microdollars_used: 20,
      })
      .returning();
    await db
      .update(kilocode_users)
      .set({ total_microdollars_acquired: 100, microdollars_used: 40 })
      .where(eq(kilocode_users.id, targetA.id));
    const refundA2 = await refund(targetA.id, lotA2.id, 100, 'target-a-refund-2');
    await db
      .update(kilocode_users)
      .set({ microdollars_used: 47 })
      .where(eq(kilocode_users.id, targetA.id));

    const targetB = await insertTestUser({
      total_microdollars_acquired: 100,
      microdollars_used: 10,
    });
    const [lotB] = await db
      .insert(credit_transactions)
      .values({
        kilo_user_id: targetB.id,
        amount_microdollars: 100,
        is_free: false,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      })
      .returning();
    const refundB = await refund(targetB.id, lotB.id, 100, 'target-b-refund');

    const orgOwner = await insertTestUser();
    const targetOrg = await createTestOrganization('Batched Debt Org', orgOwner.id, 100);
    const [orgLot] = await db
      .insert(credit_transactions)
      .values({
        kilo_user_id: orgOwner.id,
        organization_id: targetOrg.id,
        amount_microdollars: 100,
        is_free: false,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      })
      .returning();
    await db
      .update(organizations)
      .set({ microdollars_used: 10 })
      .where(eq(organizations.id, targetOrg.id));
    const refundOrg = await db.transaction(tx =>
      refundCreditTransaction(tx, {
        owner: { type: 'organization', id: targetOrg.id },
        sourceTransactionId: orgLot.id,
        amountMicrodollars: 100,
        creditCategory: 'target-org-refund',
        description: 'Cash refund',
        now: beforeDeadline,
      })
    );

    const { user: sourceOwner, lots: sourceLots } = await ownerWithLots(0, {
      early: {
        amount_microdollars: 30,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
      late: {
        amount_microdollars: 100,
        expiry_date: laterDeadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
    });
    const { countingDb, statements } = createQueryCountingDb();
    await countingDb.transaction(tx =>
      transferCreditLotsBatch(tx as DrizzleTransaction, {
        from: { type: 'user', id: sourceOwner.id },
        actorId: sourceOwner.id,
        transfers: [
          {
            to: { type: 'user', id: targetA.id },
            amountMicrodollars: 60,
            outgoingCategory: 'batched-transfer-out',
            incomingCategory: 'batched-transfer-in',
            outgoingDescription: 'Outgoing transfer',
            incomingDescription: 'Incoming transfer',
          },
          {
            to: { type: 'user', id: targetB.id },
            amountMicrodollars: 20,
            outgoingCategory: 'batched-transfer-out',
            incomingCategory: 'batched-transfer-in',
            outgoingDescription: 'Outgoing transfer',
            incomingDescription: 'Incoming transfer',
          },
          {
            to: { type: 'organization', id: targetOrg.id.toUpperCase() },
            amountMicrodollars: 25,
            outgoingCategory: 'batched-transfer-out',
            incomingCategory: 'batched-transfer-in',
            outgoingDescription: 'Outgoing transfer',
            incomingDescription: 'Incoming transfer',
          },
        ],
        now: beforeDeadline,
      })
    );

    expect(await balance(sourceOwner.id)).toBe(25);
    expect(await balance(targetA.id)).toBe(13);
    expect(await balance(targetB.id)).toBe(10);
    const [orgRow] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, targetOrg.id));
    expect(orgRow.total_microdollars_acquired - orgRow.microdollars_used).toBe(15);

    const allocationCategories = [refundA1, refundA2, refundB, refundOrg].map(result =>
      refundDebtAllocationCategory(result.creditTransactionId)
    );
    const allocationRows = await db
      .select()
      .from(credit_transactions)
      .where(inArray(credit_transactions.credit_category, allocationCategories));
    const allocatedByCategory = new Map<string, number>();
    for (const row of allocationRows) {
      if (!row.credit_category) continue;
      allocatedByCategory.set(
        row.credit_category,
        (allocatedByCategory.get(row.credit_category) ?? 0) + row.consumed_microdollars
      );
    }
    expect(
      allocatedByCategory.get(refundDebtAllocationCategory(refundA1.creditTransactionId))
    ).toBe(20);
    expect(
      allocatedByCategory.get(refundDebtAllocationCategory(refundA2.creditTransactionId))
    ).toBe(20);
    expect(allocatedByCategory.get(refundDebtAllocationCategory(refundB.creditTransactionId))).toBe(
      10
    );
    expect(
      allocatedByCategory.get(refundDebtAllocationCategory(refundOrg.creditTransactionId))
    ).toBe(10);

    const incomingRows = await db
      .select()
      .from(credit_transactions)
      .where(
        and(
          eq(credit_transactions.credit_category, 'batched-transfer-in'),
          inArray(credit_transactions.source_transaction_id, [
            sourceLots.early.id,
            sourceLots.late.id,
          ])
        )
      );
    expect(incomingRows).toHaveLength(4);
    const incomingById = new Map(incomingRows.map(row => [row.id, row]));
    for (const allocation of allocationRows) {
      const incoming = allocation.source_transaction_id
        ? incomingById.get(allocation.source_transaction_id)
        : undefined;
      expect(incoming).toBeDefined();
      expect(allocation.created_at).toBe(incoming!.created_at);
    }

    const refundDebtScans = statements.filter(
      statement =>
        /\bselect\b/i.test(statement) &&
        statement.includes('"credit_transactions"') &&
        /refund_principal_microdollars"?\s*<=/.test(statement) &&
        /amount_microdollars"?\s*<=/.test(statement)
    );
    expect(refundDebtScans).toHaveLength(1);
    expect(refundDebtScans[0]).toMatch(/"credit_transactions"\."organization_id" in/i);
    expect(refundDebtScans[0]).toMatch(/"credit_transactions"\."kilo_user_id" in/i);
    expect(refundDebtScans[0]).toMatch(/ or /i);
    expect(
      statements.filter(statement => /insert\s+into\s+"credit_transactions"/i.test(statement))
    ).toHaveLength(2);
    const grantRescans = statements.filter(
      statement =>
        /\bselect\b/i.test(statement) &&
        statement.includes('from "credit_transactions"') &&
        /where\s+"credit_transactions"\."id"\s*=/.test(statement)
    );
    expect(grantRescans).toHaveLength(0);
  });

  it('batches refund restoration lot updates, preloads, and rows while keeping cumulative clamping', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 1000,
      microdollars_used: 100,
    });
    const baseLot = {
      kilo_user_id: user.id,
      original_baseline_microdollars_used: 100,
      expiration_baseline_microdollars_used: 100,
      paid_credit_policy: 'one_year',
      credit_source: 'stripe',
      is_free: false,
    };
    const [source, repDup, repActive, repExpired] = await db
      .insert(credit_transactions)
      .values([
        {
          ...baseLot,
          amount_microdollars: 200,
          expiry_date: laterDeadline,
          retired_microdollars: 50,
          consumed_microdollars: 12,
        },
        {
          ...baseLot,
          amount_microdollars: 300,
          expiry_date: laterDeadline,
          retired_microdollars: 15,
          consumed_microdollars: 7,
        },
        {
          ...baseLot,
          amount_microdollars: 200,
          expiry_date: laterDeadline,
          retired_microdollars: 18,
          consumed_microdollars: 9,
        },
        {
          ...baseLot,
          amount_microdollars: 150,
          expiry_date: deadline,
          retired_microdollars: 15,
          consumed_microdollars: 11,
        },
      ])
      .returning();
    // Mark the past-deadline lot as already reconciled so only its expiry check affects restoration.
    await db.insert(credit_transactions).values({
      kilo_user_id: user.id,
      amount_microdollars: 0,
      is_free: false,
      credit_category: 'credits_expired',
      original_transaction_id: repExpired.id,
      paid_credit_policy: 'one_year',
      credit_source: 'stripe',
      created_at: deadline,
      original_baseline_microdollars_used: 100,
    });
    const [currentRefund] = await db
      .insert(credit_transactions)
      .values({
        kilo_user_id: user.id,
        source_transaction_id: source.id,
        amount_microdollars: -100,
        refund_principal_microdollars: -100,
        retired_microdollars: 40,
        is_free: false,
        credit_category: 'restore-batched-refund',
        created_at: '2029-01-01T00:00:00.000Z',
        original_baseline_microdollars_used: 100,
      })
      .returning();
    const allocationIds = {
      dupFirst: crypto.randomUUID(),
      dupSecond: crypto.randomUUID(),
      sourceLot: crypto.randomUUID(),
      expired: crypto.randomUUID(),
      active: crypto.randomUUID(),
      legacy: crypto.randomUUID(),
    };
    const allocationBase = {
      kilo_user_id: user.id,
      amount_microdollars: 0,
      is_free: true,
      credit_category: refundDebtAllocationCategory(currentRefund.id),
      original_baseline_microdollars_used: 100,
    };
    await db.insert(credit_transactions).values([
      {
        ...allocationBase,
        id: allocationIds.dupFirst,
        source_transaction_id: repDup.id,
        retired_microdollars: 10,
        consumed_microdollars: 5,
        created_at: '2029-01-02T00:00:00.000Z',
      },
      {
        ...allocationBase,
        id: allocationIds.dupSecond,
        source_transaction_id: repDup.id,
        retired_microdollars: 7,
        consumed_microdollars: 3,
        created_at: '2029-01-03T00:00:00.000Z',
      },
      {
        ...allocationBase,
        id: allocationIds.sourceLot,
        source_transaction_id: source.id,
        retired_microdollars: 5,
        consumed_microdollars: 5,
        created_at: '2029-01-04T00:00:00.000Z',
      },
      {
        ...allocationBase,
        id: allocationIds.expired,
        source_transaction_id: repExpired.id,
        retired_microdollars: 5,
        consumed_microdollars: 5,
        created_at: '2029-01-05T00:00:00.000Z',
      },
      {
        ...allocationBase,
        id: allocationIds.active,
        source_transaction_id: repActive.id,
        retired_microdollars: 6,
        consumed_microdollars: 4,
        created_at: '2029-01-06T00:00:00.000Z',
      },
      {
        ...allocationBase,
        id: allocationIds.legacy,
        source_transaction_id: null,
        retired_microdollars: 5,
        consumed_microdollars: 0,
        created_at: '2029-01-07T00:00:00.000Z',
      },
    ]);

    const { countingDb, statements } = createQueryCountingDb();
    const result = await countingDb.transaction(tx =>
      restoreCreditRefund(tx as DrizzleTransaction, {
        owner: { type: 'user', id: user.id },
        sourceTransactionId: source.id,
        refundTransactionId: currentRefund.id,
        creditCategory: 'restore-batched-reversal',
        description: 'Refund reversed',
        now: afterDeadline,
      })
    );

    expect(result.amountMicrodollars).toBe(90);
    expect(await lotRow(source.id)).toMatchObject({
      retired_microdollars: 5,
      consumed_microdollars: 7,
      expiration_baseline_microdollars_used: 100,
    });
    expect(await lotRow(repDup.id)).toMatchObject({
      retired_microdollars: 0,
      consumed_microdollars: 0,
      expiration_baseline_microdollars_used: 100,
    });
    expect(await lotRow(repActive.id)).toMatchObject({
      retired_microdollars: 12,
      consumed_microdollars: 5,
      expiration_baseline_microdollars_used: 100,
    });
    expect(await lotRow(repExpired.id)).toMatchObject({
      retired_microdollars: 15,
      consumed_microdollars: 11,
    });
    expect(await lotRow(result.creditTransactionId)).toMatchObject({
      amount_microdollars: 85,
      retired_microdollars: 85,
      consumed_microdollars: 12,
      expiration_baseline_microdollars_used: 100,
    });

    const rows = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, user.id));
    const restorations = rows.filter(row =>
      row.credit_category?.startsWith('refund_debt_restored:')
    );
    expect(restorations).toHaveLength(5);
    const restorationBySource = new Map(restorations.map(row => [row.source_transaction_id, row]));
    expect(restorationBySource.has(allocationIds.expired)).toBe(false);
    expect(restorationBySource.get(allocationIds.dupFirst)).toMatchObject({
      amount_microdollars: 0,
      retired_microdollars: 10,
      consumed_microdollars: 5,
      paid_credit_policy: 'one_year',
      credit_source: 'stripe',
      original_baseline_microdollars_used: 100,
      expiration_baseline_microdollars_used: 100,
    });
    expect(
      new Date(restorationBySource.get(allocationIds.dupFirst)!.expiry_date ?? '').toISOString()
    ).toBe(laterDeadline);
    expect(restorationBySource.get(allocationIds.sourceLot)).toMatchObject({
      amount_microdollars: 0,
      retired_microdollars: 5,
      consumed_microdollars: 5,
    });
    expect(restorationBySource.get(allocationIds.legacy)).toMatchObject({
      amount_microdollars: 5,
      retired_microdollars: 0,
      consumed_microdollars: 0,
      paid_credit_policy: 'legacy',
      credit_source: null,
      expiry_date: null,
    });

    const singleLotSelects = statements.filter(
      statement =>
        /\bselect\b/i.test(statement) &&
        statement.includes('from "credit_transactions"') &&
        /"credit_transactions"\."id"\s*=/.test(statement)
    );
    expect(singleLotSelects).toHaveLength(0);
    const batchedLotSelects = statements.filter(
      statement =>
        /\bselect\b/i.test(statement) &&
        statement.includes('from "credit_transactions"') &&
        /"credit_transactions"\."id"\s+in\s*\(/.test(statement)
    );
    expect(batchedLotSelects).toHaveLength(2);
    const lotUpdates = statements.filter(
      statement =>
        /update\s+"credit_transactions"/i.test(statement) &&
        statement.includes('retired_microdollars')
    );
    expect(lotUpdates).toHaveLength(1);
    expect(lotUpdates[0]).toContain('jsonb_to_recordset');
    expect(
      statements.filter(statement => /insert\s+into\s+"credit_transactions"/i.test(statement))
    ).toHaveLength(2);
  });

  it('batches restored-credit debt absorption updates and rows', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 80,
      microdollars_used: 180,
    });
    const sourceExpiry = '2030-08-01T00:00:00.000Z';
    const baseLot = {
      kilo_user_id: user.id,
      original_baseline_microdollars_used: 180,
      expiration_baseline_microdollars_used: 180,
      paid_credit_policy: 'one_year',
      credit_source: 'stripe',
      is_free: false,
    };
    const [source, lotA, lotB] = await db
      .insert(credit_transactions)
      .values([
        {
          ...baseLot,
          amount_microdollars: 120,
          expiry_date: sourceExpiry,
          retired_microdollars: 20,
          consumed_microdollars: 0,
        },
        {
          ...baseLot,
          amount_microdollars: 60,
          expiry_date: deadline,
          retired_microdollars: 25,
          consumed_microdollars: 15,
        },
        {
          ...baseLot,
          amount_microdollars: 60,
          expiry_date: laterDeadline,
          retired_microdollars: 20,
          consumed_microdollars: 20,
        },
      ])
      .returning();
    const [currentRefund, otherRefund1, otherRefund2] = await db
      .insert(credit_transactions)
      .values([
        {
          kilo_user_id: user.id,
          source_transaction_id: source.id,
          amount_microdollars: -100,
          refund_principal_microdollars: -100,
          retired_microdollars: 20,
          is_free: false,
          credit_category: 'absorption-refund',
          created_at: '2025-01-03T00:00:00.000Z',
          original_baseline_microdollars_used: 180,
        },
        {
          kilo_user_id: user.id,
          source_transaction_id: null,
          amount_microdollars: -30,
          refund_principal_microdollars: -30,
          retired_microdollars: 0,
          is_free: false,
          credit_category: 'absorption-other-refund-1',
          created_at: '2025-01-01T00:00:00.000Z',
          original_baseline_microdollars_used: 180,
        },
        {
          kilo_user_id: user.id,
          source_transaction_id: null,
          amount_microdollars: -30,
          refund_principal_microdollars: -30,
          retired_microdollars: 0,
          is_free: false,
          credit_category: 'absorption-other-refund-2',
          created_at: '2025-01-02T00:00:00.000Z',
          original_baseline_microdollars_used: 180,
        },
      ])
      .returning();
    const allocationBase = {
      kilo_user_id: user.id,
      amount_microdollars: 0,
      is_free: true,
      credit_category: refundDebtAllocationCategory(currentRefund.id),
      original_baseline_microdollars_used: 180,
    };
    await db.insert(credit_transactions).values([
      {
        ...allocationBase,
        source_transaction_id: lotA.id,
        retired_microdollars: 15,
        consumed_microdollars: 10,
        created_at: '2029-01-02T00:00:00.000Z',
      },
      {
        ...allocationBase,
        source_transaction_id: lotA.id,
        retired_microdollars: 10,
        consumed_microdollars: 5,
        created_at: '2029-01-03T00:00:00.000Z',
      },
      {
        ...allocationBase,
        source_transaction_id: lotB.id,
        retired_microdollars: 20,
        consumed_microdollars: 20,
        created_at: '2029-01-04T00:00:00.000Z',
      },
    ]);

    const { countingDb, statements } = createQueryCountingDb();
    const result = await countingDb.transaction(tx =>
      restoreCreditRefund(tx as DrizzleTransaction, {
        owner: { type: 'user', id: user.id },
        sourceTransactionId: source.id,
        refundTransactionId: currentRefund.id,
        creditCategory: 'absorption-reversal',
        description: 'Refund reversed',
        now: beforeDeadline,
      })
    );

    expect(result.amountMicrodollars).toBe(100);
    expect(await lotRow(source.id)).toMatchObject({
      retired_microdollars: 0,
      consumed_microdollars: 20,
      expiration_baseline_microdollars_used: 180,
    });
    expect(await lotRow(lotA.id)).toMatchObject({
      retired_microdollars: 0,
      consumed_microdollars: 40,
      expiration_baseline_microdollars_used: 180,
    });
    expect(await lotRow(lotB.id)).toMatchObject({
      retired_microdollars: 0,
      consumed_microdollars: 40,
      expiration_baseline_microdollars_used: 180,
    });
    expect(await lotRow(result.creditTransactionId)).toMatchObject({
      amount_microdollars: 100,
      retired_microdollars: 100,
      consumed_microdollars: 0,
      expiration_baseline_microdollars_used: 180,
    });

    const absorptionRows = await db
      .select()
      .from(credit_transactions)
      .where(
        inArray(credit_transactions.credit_category, [
          refundDebtAllocationCategory(otherRefund1.id),
          refundDebtAllocationCategory(otherRefund2.id),
        ])
      );
    expect(absorptionRows).toHaveLength(3);
    const findAbsorption = (sourceId: string, refundId: string) =>
      absorptionRows.find(
        row =>
          row.source_transaction_id === sourceId &&
          row.credit_category === refundDebtAllocationCategory(refundId)
      );
    const sourceAbsorption = findAbsorption(source.id, otherRefund1.id);
    expect(sourceAbsorption).toMatchObject({
      amount_microdollars: 0,
      consumed_microdollars: 20,
      is_free: true,
      original_baseline_microdollars_used: 180,
    });
    expect(new Date(sourceAbsorption?.expiry_date ?? '').toISOString()).toBe(sourceExpiry);
    expect(findAbsorption(lotB.id, otherRefund1.id)).toMatchObject({
      amount_microdollars: 0,
      consumed_microdollars: 10,
    });
    expect(findAbsorption(lotB.id, otherRefund2.id)).toMatchObject({
      amount_microdollars: 0,
      consumed_microdollars: 30,
    });

    const lotUpdates = statements.filter(
      statement =>
        /update\s+"credit_transactions"/i.test(statement) &&
        statement.includes('retired_microdollars')
    );
    expect(lotUpdates).toHaveLength(1);
    expect(lotUpdates[0]).toContain('jsonb_to_recordset');
    const consumptionUpdates = statements.filter(
      statement =>
        /update\s+"credit_transactions"/i.test(statement) &&
        statement.includes('consumed_microdollars') &&
        !statement.includes('retired_microdollars')
    );
    expect(consumptionUpdates).toHaveLength(1);
    expect(consumptionUpdates[0]).toContain('jsonb_to_recordset');
    expect(
      statements.filter(statement => /insert\s+into\s+"credit_transactions"/i.test(statement))
    ).toHaveLength(3);
  });

  it('reuses complete pre-locked owner states for credit lot transfers', async () => {
    const { user: sourceOwner } = await ownerWithLots(0, {
      source: {
        amount_microdollars: 100,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
    });
    const target = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const from = { type: 'user' as const, id: sourceOwner.id };
    const to = { type: 'user' as const, id: target.id };
    const transferParams = {
      to,
      amountMicrodollars: 40,
      outgoingCategory: 'locked-transfer-out',
      incomingCategory: 'locked-transfer-in',
      outgoingDescription: 'Outgoing transfer',
      incomingDescription: 'Incoming transfer',
    };
    const { countingDb, statements } = createQueryCountingDb();

    await countingDb.transaction(async tx => {
      const txDb = tx as DrizzleTransaction;
      const lockedOwnerStates = await lockCreditOwners(txDb, [from, to], beforeDeadline);
      await transferCreditLotsBatch(txDb, {
        from,
        actorId: sourceOwner.id,
        transfers: [transferParams],
        now: beforeDeadline,
        lockedOwnerStates,
      });
    });

    expect(await balance(sourceOwner.id)).toBe(60);
    expect(await balance(target.id)).toBe(40);
    expect(statements.filter(statement => /for no key update/i.test(statement))).toHaveLength(1);
    const expiringLotScans = statements.filter(
      statement =>
        /from\s+"credit_transactions"/i.test(statement) &&
        /"reconcile_expiration_closures"/i.test(statement) &&
        /"credit_transactions"\."expiry_date"\s+is not null/i.test(statement)
    );
    expect(expiringLotScans).toHaveLength(1);
  });

  it('relocks owners when pre-locked owner states are incomplete', async () => {
    const { user: sourceOwner } = await ownerWithLots(0, {
      source: {
        amount_microdollars: 100,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
    });
    const target = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const from = { type: 'user' as const, id: sourceOwner.id };
    const to = { type: 'user' as const, id: target.id };
    const { countingDb, statements } = createQueryCountingDb();

    await countingDb.transaction(async tx => {
      const txDb = tx as DrizzleTransaction;
      const partialStates = await lockCreditOwners(txDb, [from], beforeDeadline);
      await transferCreditLotsBatch(txDb, {
        from,
        actorId: sourceOwner.id,
        transfers: [
          {
            to,
            amountMicrodollars: 40,
            outgoingCategory: 'partial-locked-out',
            incomingCategory: 'partial-locked-in',
            outgoingDescription: 'Outgoing transfer',
            incomingDescription: 'Incoming transfer',
          },
        ],
        now: beforeDeadline,
        lockedOwnerStates: partialStates,
      });
    });

    expect(await balance(sourceOwner.id)).toBe(60);
    expect(await balance(target.id)).toBe(40);
    expect(statements.filter(statement => /for no key update/i.test(statement))).toHaveLength(2);
  });

  it('locks owners when pre-locked owner states are omitted', async () => {
    const { user: sourceOwner } = await ownerWithLots(0, {
      source: {
        amount_microdollars: 100,
        expiry_date: deadline,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        is_free: false,
      },
    });
    const target = await insertTestUser({
      total_microdollars_acquired: 0,
      microdollars_used: 0,
    });
    const { countingDb, statements } = createQueryCountingDb();

    await countingDb.transaction(tx =>
      transferCreditLotsBatch(tx as DrizzleTransaction, {
        from: { type: 'user', id: sourceOwner.id },
        actorId: sourceOwner.id,
        transfers: [
          {
            to: { type: 'user', id: target.id },
            amountMicrodollars: 40,
            outgoingCategory: 'unlocked-out',
            incomingCategory: 'unlocked-in',
            outgoingDescription: 'Outgoing transfer',
            incomingDescription: 'Incoming transfer',
          },
        ],
        now: beforeDeadline,
      })
    );

    expect(await balance(sourceOwner.id)).toBe(60);
    expect(await balance(target.id)).toBe(40);
    expect(statements.filter(statement => /for no key update/i.test(statement))).toHaveLength(1);
  });
});

describe('promotional expiry eligibility for Kilo Pass base credits', () => {
  function eligibleRow(
    overrides: Partial<Parameters<typeof isPromotionalGrantEligibleForExpiryEdit>[0]>
  ) {
    return {
      amount_microdollars: 100,
      is_free: true,
      paid_credit_policy: null,
      credit_source: null,
      credit_category: 'organization_custom',
      stripe_payment_id: null,
      coinbase_credit_block_id: null,
      ...overrides,
    };
  }

  it('excludes snapshot-referenced Kilo Pass base lots without a kpo base category prefix', () => {
    expect(
      isPromotionalGrantEligibleForExpiryEdit(
        eligibleRow({ is_kilo_pass_base: true, credit_source: null })
      )
    ).toBe(false);
    expect(
      isPromotionalGrantEligibleForExpiryEdit(
        eligibleRow({ is_kilo_pass_base: true, credit_source: 'promotion' })
      )
    ).toBe(false);
  });

  it('allows otherwise-eligible rows when is_kilo_pass_base is false or omitted', () => {
    expect(isPromotionalGrantEligibleForExpiryEdit(eligibleRow({ is_kilo_pass_base: false }))).toBe(
      true
    );
    expect(isPromotionalGrantEligibleForExpiryEdit(eligibleRow({}))).toBe(true);
  });
});

describe('snapshot-referenced Kilo Pass base credit expiry exclusion', () => {
  it('does not report or update expiry for a snapshot-referenced base lot', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Kilo Pass snapshot expiry exclusion', owner.id, 200);
    const created = {
      orgId: org.id,
      transactionIds: [] as string[],
      agreementIds: [] as string[],
      termVersionIds: [] as string[],
      snapshotIds: [] as string[],
    };

    try {
      const [referenced, control] = await db
        .insert(credit_transactions)
        .values([
          {
            kilo_user_id: owner.id,
            organization_id: org.id,
            amount_microdollars: 100,
            is_free: true,
            paid_credit_policy: null,
            credit_source: null,
            credit_category: 'organization_custom',
            expiry_date: null,
            expiration_baseline_microdollars_used: 0,
            original_baseline_microdollars_used: 0,
          },
          {
            kilo_user_id: owner.id,
            organization_id: org.id,
            amount_microdollars: 100,
            is_free: true,
            paid_credit_policy: null,
            credit_source: null,
            credit_category: 'organization_custom',
            expiry_date: null,
            expiration_baseline_microdollars_used: 0,
            original_baseline_microdollars_used: 0,
          },
        ])
        .returning({ id: credit_transactions.id });
      created.transactionIds.push(referenced.id, control.id);

      const [termVersion] = await db
        .insert(kilo_pass_org_term_versions)
        .values({
          version_key: crypto.randomUUID(),
          tier: KiloPassTier.Tier19,
          cadence: KiloPassCadence.Monthly,
          billing_price_microdollars_per_pass: 1,
          base_credit_microdollars_per_pass: 100,
          bonus_credit_microdollars_per_pass: 0,
          unlock_spend_microdollars_per_pass: 0,
          bonus_mode: KiloPassOrgBonusMode.AfterBase,
        })
        .returning({ id: kilo_pass_org_term_versions.id });
      created.termVersionIds.push(termVersion.id);

      const [agreement] = await db
        .insert(kilo_pass_org_agreements)
        .values({
          parent_organization_id: org.id,
          term_version_id: termVersion.id,
          state: 'active',
          processing_condition: 'ready',
          purchase_channel: 'manual',
          cadence: KiloPassCadence.Monthly,
          purchased_pass_capacity: 1,
          issuance_anchor_at: new Date().toISOString(),
        })
        .returning({ id: kilo_pass_org_agreements.id });
      created.agreementIds.push(agreement.id);

      const windowStart = new Date().toISOString();
      const windowEnd = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const [snapshot] = await db
        .insert(kilo_pass_org_issuance_snapshots)
        .values({
          agreement_id: agreement.id,
          term_version_id: termVersion.id,
          allocation_container_organization_id: org.id,
          window_start: windowStart,
          window_end: windowEnd,
          qualifying_spend_starts_at: windowStart,
          kind: 'regular',
          tranche_key: crypto.randomUUID(),
          allocated_pass_capacity: 1,
          base_credit_microdollars: 100,
          bonus_credit_microdollars: 0,
          unlock_spend_microdollars: 0,
          bonus_mode: KiloPassOrgBonusMode.AfterBase,
          base_credit_transaction_id: referenced.id,
        })
        .returning({ id: kilo_pass_org_issuance_snapshots.id });
      created.snapshotIds.push(snapshot.id);

      const listed = await getAdminCreditTransactionsForOrganization(org.id);
      const listedById = new Map(listed.transactions.map(row => [row.id, row]));
      expect(listedById.get(referenced.id)?.can_edit_expiry).toBe(false);
      expect(listedById.get(control.id)?.can_edit_expiry).toBe(true);

      const futureExpiry = '2099-01-01T00:00:00.000Z';
      const result = await db.transaction(tx =>
        updatePromotionalCreditExpiry(tx as DrizzleTransaction, {
          owner: { type: 'organization', id: org.id },
          transactionId: referenced.id,
          expiryDate: futureExpiry,
        })
      );
      expect(result).toEqual({ ok: false, reason: 'not_promotional_grant' });

      const persisted = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.id, referenced.id),
      });
      expect(persisted?.expiry_date).toBeNull();
    } finally {
      if (created.snapshotIds.length > 0) {
        await db
          .delete(kilo_pass_org_issuance_snapshots)
          .where(inArray(kilo_pass_org_issuance_snapshots.id, created.snapshotIds));
      }
      if (created.agreementIds.length > 0) {
        await db
          .delete(kilo_pass_org_agreements)
          .where(inArray(kilo_pass_org_agreements.id, created.agreementIds));
      }
      if (created.termVersionIds.length > 0) {
        await db
          .delete(kilo_pass_org_term_versions)
          .where(inArray(kilo_pass_org_term_versions.id, created.termVersionIds));
      }
      if (created.transactionIds.length > 0) {
        await db
          .delete(credit_transactions)
          .where(inArray(credit_transactions.id, created.transactionIds));
      }
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, created.orgId));
      await db.delete(organizations).where(eq(organizations.id, created.orgId));
    }
  });
});
