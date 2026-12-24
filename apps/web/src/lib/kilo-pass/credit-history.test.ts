import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { TRPCError } from '@trpc/server';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  credit_transactions,
  kilo_pass_issuance_items,
  kilo_pass_issuances,
  kilo_pass_subscriptions,
} from '@kilocode/db/schema';
import {
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassIssuanceSource,
  KiloPassPaymentProvider,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import crypto from 'crypto';
import {
  buildKiloPassCreditHistoryQuery,
  decodeCreditHistoryCursor,
  encodeCreditHistoryCursor,
  getKiloPassCreditHistoryPage,
  type KiloPassCreditHistoryCursor,
} from './credit-history';

const dialect = new PgDialect();

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

function renderQuery(query: SQL) {
  return dialect.sqlToQuery(query);
}

type CreditHistoryFixtureRow = {
  issueMonth: string;
  createdAt: string;
  description: string;
  entryId?: string;
  kind?: KiloPassIssuanceItemKind;
  amountUsd?: number;
  expiryDate?: string | null;
};

async function insertSubscription(params: {
  kiloUserId: string;
  paymentProvider: KiloPassPaymentProvider;
}): Promise<string> {
  const providerSubscriptionId = `sub_credit_history_${crypto.randomUUID()}`;
  const stripeSubscriptionId =
    params.paymentProvider === KiloPassPaymentProvider.Stripe ? providerSubscriptionId : null;
  const [subscription] = await db
    .insert(kilo_pass_subscriptions)
    .values({
      kilo_user_id: params.kiloUserId,
      payment_provider: params.paymentProvider,
      provider_subscription_id: providerSubscriptionId,
      stripe_subscription_id: stripeSubscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
      cancel_at_period_end: false,
      current_streak_months: 0,
      started_at: '2026-05-01T00:00:00.000Z',
    })
    .returning({ id: kilo_pass_subscriptions.id });
  if (!subscription) throw new Error('Expected subscription row');
  return subscription.id;
}

async function insertIssuanceRows(params: {
  subscriptionId: string;
  kiloUserId: string;
  rows: CreditHistoryFixtureRow[];
}): Promise<string[]> {
  if (params.rows.length === 0) return [];

  const prepared = params.rows.map(row => ({
    ...row,
    entryId: row.entryId ?? crypto.randomUUID(),
    issuanceId: crypto.randomUUID(),
    creditId: crypto.randomUUID(),
    kind: row.kind ?? KiloPassIssuanceItemKind.Base,
    amountUsd: row.amountUsd ?? 10,
    expiryDate: row.expiryDate ?? null,
  }));

  await db.insert(kilo_pass_issuances).values(
    prepared.map(row => ({
      id: row.issuanceId,
      kilo_pass_subscription_id: params.subscriptionId,
      issue_month: row.issueMonth,
      source: KiloPassIssuanceSource.StripeInvoice,
      stripe_invoice_id: `in_credit_history_${row.issuanceId}`,
      created_at: row.createdAt,
    }))
  );
  await db.insert(credit_transactions).values(
    prepared.map(row => ({
      id: row.creditId,
      kilo_user_id: params.kiloUserId,
      amount_microdollars: Math.round(row.amountUsd * 1_000_000),
      is_free: false,
      description: row.description,
      expiry_date: row.expiryDate,
      created_at: row.createdAt,
    }))
  );
  await db.insert(kilo_pass_issuance_items).values(
    prepared.map(row => ({
      id: row.entryId,
      kilo_pass_issuance_id: row.issuanceId,
      kind: row.kind,
      credit_transaction_id: row.creditId,
      amount_usd: row.amountUsd,
      bonus_percent_applied: null,
      created_at: row.createdAt,
    }))
  );

  return prepared.map(row => row.entryId);
}

describe('credit history cursor', () => {
  test('round-trips a microsecond UTC timestamp and UUID id losslessly', () => {
    const cursor: KiloPassCreditHistoryCursor = {
      createdAt: '2026-05-16T12:34:56.123456Z',
      id: '00000000-0000-4000-8000-000000000001',
    };

    const encoded = encodeCreditHistoryCursor(cursor);

    expect(encoded).toContain(cursor.createdAt);
    expect(decodeCreditHistoryCursor(encoded)).toEqual(cursor);
  });

  test.each([
    '',
    '25',
    'not-a-cursor',
    '2026-05-16T12:34:56.123456Z',
    '2026-05-16T12:34:56.123456Z|not-a-uuid',
    'not-a-timestamp|00000000-0000-4000-8000-000000000001',
    '2026-05-16T12:34:56.123456+00:00|00000000-0000-4000-8000-000000000001',
    '0000-01-01T00:00:00.000000Z|00000000-0000-4000-8000-000000000001',
    '2026-02-31T00:00:00.000000Z|00000000-0000-4000-8000-000000000001',
    '2026-05-16T12:34:56.123456Z|00000000-0000-4000-8000-000000000001|extra',
  ])('rejects malformed cursor %j with BAD_REQUEST', cursor => {
    try {
      decodeCreditHistoryCursor(cursor);
      throw new Error('Expected decodeCreditHistoryCursor to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(TRPCError);
      expect((error as TRPCError).code).toBe('BAD_REQUEST');
    }
  });
});

describe('buildKiloPassCreditHistoryQuery', () => {
  const cursor: KiloPassCreditHistoryCursor = {
    createdAt: '2026-05-16T12:34:56.123456Z',
    id: '00000000-0000-4000-8000-000000000001',
  };

  test.each([
    [KiloPassPaymentProvider.Stripe, 2, false],
    [KiloPassPaymentProvider.AppStore, 4, true],
    [KiloPassPaymentProvider.GooglePlay, 4, true],
  ] as const)(
    'builds %s ledger from %i bounded branches with keyset predicates',
    (paymentProvider, branches, includesStore) => {
      const { sql: text, params } = renderQuery(
        buildKiloPassCreditHistoryQuery({
          kiloUserId: 'user_credit_history',
          subscriptionId: 'sub_credit_history',
          paymentProvider,
          cursor,
          limit: 2,
        })
      );

      expect(occurrences(text, 'UNION ALL')).toBe(branches - 1);
      expect(occurrences(text, 'ORDER BY')).toBe(branches + 1);
      expect(occurrences(text, 'LIMIT')).toBe(branches + 1);
      expect(occurrences(text, '::timestamptz')).toBe(branches);
      expect(occurrences(text, ') < (')).toBe(branches);
      expect(text.includes('kilo_pass_store_purchases')).toBe(includesStore);
      expect(params).toContain(cursor.createdAt);
      expect(params).toContain(cursor.id);
      // Every branch and the outer query fetch limit + 1 rows.
      expect(params.filter(param => param === 3)).toHaveLength(branches + 1);
    }
  );

  test('omits keyset predicates and keeps SQL limits without a cursor', () => {
    const { sql: text, params } = renderQuery(
      buildKiloPassCreditHistoryQuery({
        kiloUserId: 'user_credit_history',
        subscriptionId: 'sub_credit_history',
        paymentProvider: KiloPassPaymentProvider.Stripe,
        cursor: null,
        limit: 25,
      })
    );

    expect(text).not.toContain(') < (');
    expect(occurrences(text, '::timestamptz')).toBe(0);
    expect(occurrences(text, 'LIMIT')).toBe(3);
    expect(params.filter(param => param === 26)).toHaveLength(3);
  });
});

describe('getKiloPassCreditHistoryPage', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  test('pages tied and sub-millisecond timestamps without gaps or duplicates', async () => {
    const user = await insertTestUser({
      google_user_email: 'credit-history-keyset@example.com',
    });
    const subscriptionId = await insertSubscription({
      kiloUserId: user.id,
      paymentProvider: KiloPassPaymentProvider.Stripe,
    });
    await insertIssuanceRows({
      subscriptionId,
      kiloUserId: user.id,
      rows: [
        {
          entryId: '00000000-0000-4000-8000-000000000005',
          issueMonth: '2026-01-01',
          createdAt: '2026-05-16T12:00:00.123456Z',
          description: 'tied five',
          expiryDate: '2027-12-11T09:00:00.000Z',
        },
        {
          entryId: '00000000-0000-4000-8000-000000000004',
          issueMonth: '2026-02-01',
          createdAt: '2026-05-16T12:00:00.123456Z',
          description: 'tied four',
        },
        {
          entryId: '00000000-0000-4000-8000-000000000003',
          issueMonth: '2026-03-01',
          createdAt: '2026-05-16T12:00:00.123456Z',
          description: 'tied three',
        },
        {
          entryId: '00000000-0000-4000-8000-000000000009',
          issueMonth: '2026-04-01',
          createdAt: '2026-05-16T12:00:00.123455Z',
          description: 'earlier microsecond',
        },
      ],
    });

    const first = await getKiloPassCreditHistoryPage({
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.Stripe,
      limit: 2,
    });

    expect(first.entries.map(entry => entry.id)).toEqual([
      '00000000-0000-4000-8000-000000000005',
      '00000000-0000-4000-8000-000000000004',
    ]);
    expect(first.entries.map(entry => entry.date)).toEqual([
      '2026-05-16T12:00:00.123Z',
      '2026-05-16T12:00:00.123Z',
    ]);
    expect(first.entries[0]).toMatchObject({
      amountUsd: 10,
      kind: KiloPassIssuanceItemKind.Base,
      description: 'tied five',
    });
    expect(new Date(first.entries[0]?.expiryDate ?? '').toISOString()).toBe(
      '2027-12-11T09:00:00.000Z'
    );
    expect(first.hasMore).toBe(true);
    expect(first.cursor).toContain('2026-05-16T12:00:00.123456Z');

    const second = await getKiloPassCreditHistoryPage({
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.Stripe,
      cursor: first.cursor,
      limit: 2,
    });

    expect(second.entries.map(entry => entry.id)).toEqual([
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000009',
    ]);
    expect(second.hasMore).toBe(false);
    expect(second.cursor).toBeNull();
  });

  test('executes one bounded SQL query with keyset predicates and limits', async () => {
    const user = await insertTestUser({
      google_user_email: 'credit-history-single-query@example.com',
    });
    const subscriptionId = await insertSubscription({
      kiloUserId: user.id,
      paymentProvider: KiloPassPaymentProvider.Stripe,
    });
    await insertIssuanceRows({
      subscriptionId,
      kiloUserId: user.id,
      rows: [
        {
          issueMonth: '2026-01-01',
          createdAt: '2026-05-16T12:00:00.000001Z',
          description: 'older',
        },
        {
          issueMonth: '2026-02-01',
          createdAt: '2026-05-16T12:00:00.000002Z',
          description: 'newer',
        },
      ],
    });

    const first = await getKiloPassCreditHistoryPage({
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.Stripe,
      limit: 1,
    });
    const executeSpy = jest.spyOn(db, 'execute');
    try {
      const second = await getKiloPassCreditHistoryPage({
        kiloUserId: user.id,
        subscriptionId,
        paymentProvider: KiloPassPaymentProvider.Stripe,
        cursor: first.cursor,
        limit: 1,
      });

      expect(second.entries.map(entry => entry.description)).toEqual(['older']);
      expect(executeSpy).toHaveBeenCalledTimes(1);
      const query = executeSpy.mock.calls[0]?.[0] as SQL;
      const { sql: text, params } = renderQuery(query);
      expect(occurrences(text, 'UNION ALL')).toBe(1);
      expect(occurrences(text, 'ORDER BY')).toBe(3);
      expect(occurrences(text, 'LIMIT')).toBe(3);
      expect(occurrences(text, '::timestamptz')).toBe(2);
      expect(text).not.toContain('kilo_pass_store_purchases');
      expect(params).toContain('2026-05-16T12:00:00.000002Z');
      expect(params.filter(param => param === 2)).toHaveLength(3);
    } finally {
      executeSpy.mockRestore();
    }
  });

  test('does not shift or duplicate rows when newer entries are inserted between pages', async () => {
    const user = await insertTestUser({
      google_user_email: 'credit-history-concurrent-insert@example.com',
    });
    const subscriptionId = await insertSubscription({
      kiloUserId: user.id,
      paymentProvider: KiloPassPaymentProvider.Stripe,
    });
    await insertIssuanceRows({
      subscriptionId,
      kiloUserId: user.id,
      rows: [
        {
          issueMonth: '2026-01-01',
          createdAt: '2026-05-16T12:00:00.000001Z',
          description: 'older',
        },
        {
          issueMonth: '2026-02-01',
          createdAt: '2026-05-16T12:00:00.000002Z',
          description: 'newer',
        },
      ],
    });

    const first = await getKiloPassCreditHistoryPage({
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.Stripe,
      limit: 1,
    });
    expect(first.entries.map(entry => entry.description)).toEqual(['newer']);
    expect(first.hasMore).toBe(true);

    await insertIssuanceRows({
      subscriptionId,
      kiloUserId: user.id,
      rows: [
        {
          issueMonth: '2026-03-01',
          createdAt: '2026-05-17T00:00:00.000000Z',
          description: 'inserted later',
        },
      ],
    });

    const second = await getKiloPassCreditHistoryPage({
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.Stripe,
      cursor: first.cursor,
      limit: 1,
    });

    expect(second.entries.map(entry => entry.description)).toEqual(['older']);
    expect(second.hasMore).toBe(false);
    expect(second.cursor).toBeNull();
  });

  test('defaults to 25 entries and honors the explicit limit', async () => {
    const user = await insertTestUser({
      google_user_email: 'credit-history-limit@example.com',
    });
    const subscriptionId = await insertSubscription({
      kiloUserId: user.id,
      paymentProvider: KiloPassPaymentProvider.Stripe,
    });
    await insertIssuanceRows({
      subscriptionId,
      kiloUserId: user.id,
      rows: Array.from({ length: 27 }, (_, index) => ({
        issueMonth: new Date(Date.UTC(2024, index, 1)).toISOString().slice(0, 10),
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
        description: `entry-${index}`,
      })),
    });

    const defaultPage = await getKiloPassCreditHistoryPage({
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.Stripe,
    });
    expect(defaultPage.entries).toHaveLength(25);
    expect(defaultPage.entries[0]?.description).toBe('entry-26');
    expect(defaultPage.entries[24]?.description).toBe('entry-2');
    expect(defaultPage.hasMore).toBe(true);

    const smallPage = await getKiloPassCreditHistoryPage({
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.Stripe,
      limit: 10,
    });
    expect(smallPage.entries).toHaveLength(10);
    expect(smallPage.entries[0]?.description).toBe('entry-26');
    expect(smallPage.hasMore).toBe(true);

    const fullPage = await getKiloPassCreditHistoryPage({
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.Stripe,
      limit: 100,
    });
    expect(fullPage.entries).toHaveLength(27);
    expect(fullPage.hasMore).toBe(false);
    expect(fullPage.cursor).toBeNull();

    const rest = await getKiloPassCreditHistoryPage({
      kiloUserId: user.id,
      subscriptionId,
      paymentProvider: KiloPassPaymentProvider.Stripe,
      cursor: defaultPage.cursor,
      limit: 25,
    });
    expect(rest.entries.map(entry => entry.description)).toEqual(['entry-1', 'entry-0']);
    expect(rest.hasMore).toBe(false);
  });

  test.each(['', '25'])(
    'rejects malformed cursor %j with BAD_REQUEST before executing SQL',
    async cursor => {
      const executeSpy = jest.spyOn(db, 'execute');
      try {
        await expect(
          getKiloPassCreditHistoryPage({
            kiloUserId: 'user-credit-history',
            subscriptionId: '00000000-0000-4000-8000-000000000010',
            paymentProvider: KiloPassPaymentProvider.Stripe,
            cursor,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(executeSpy).not.toHaveBeenCalled();
      } finally {
        executeSpy.mockRestore();
      }
    }
  );
});
