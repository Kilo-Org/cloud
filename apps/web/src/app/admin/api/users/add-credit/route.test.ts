import { NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { admin_action_audit_logs, credit_transactions, kilocode_users } from '@kilocode/db/schema';
import * as promoCategories from '@kilocode/web-shared/lib/promoCreditCategories';
import { PromoCreditKeyUnavailableError } from '@kilocode/web-shared/lib/promoCreditEncryption';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { eq } from 'drizzle-orm';
import {
  getCachedCreditCategoryStats,
  invalidateCreditCategoryStatsCache,
  type CreditCategoryAggregateStats,
} from '@/lib/admin/credit-category-stats';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server');
jest.mock('@kilocode/web-shared/lib/promoCreditCategories', () => ({
  __esModule: true,
  ...jest.requireActual<typeof promoCategories>('@kilocode/web-shared/lib/promoCreditCategories'),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

function statsFor(stats: CreditCategoryAggregateStats[], category: string) {
  return (
    stats.find(stat => stat.credit_category === category) ?? {
      credit_count: 0,
      total_dollars: 0,
    }
  );
}

function request(body: unknown, force200 = false) {
  return new NextRequest(
    `http://localhost:3000/admin/api/users/add-credit${force200 ? '?force_200_response=true' : ''}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
  );
}

describe('POST /admin/api/users/add-credit', () => {
  it('applies paid credit terms without caller promotional expiry overrides', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const response = await POST(
        request({
          email: recipient.google_user_email,
          credit_category: 'custom',
          amount_usd: 10,
          creditKind: 'paid',
          never_expire: true,
          credit_expiry_date: '2030-01-01T00:00:00.000Z',
          expiry_hours: 1,
        })
      );
      expect(response.status).toBe(200);
      const credit = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.kilo_user_id, recipient.id),
      });
      expect(credit).toMatchObject({
        is_free: false,
        credit_source: 'admin',
        paid_credit_policy: 'one_year',
      });
      expect(credit?.expiry_date).toEqual(expect.any(String));
      const logged = logSpy.mock.calls.flat().join(' ');
      expect(logged).toContain(`Credit expiry date: ${credit?.expiry_date}`);
      expect(logged).not.toContain('<never expire>');
      expect(logged).not.toContain('<no expiry>');
      expect(logged).not.toContain('<no expiry hours>');
    } finally {
      logSpy.mockRestore();
    }
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'not-an-object'],
    ['a number', 7],
  ])('rejects a JSON %s body without throwing', async (_label, body) => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(request(body));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid email parameter' });
    const transactions = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.created_by_kilo_user_id, admin.id));
    expect(transactions).toHaveLength(0);
  });

  it('returns 200 and records a grant failure row for a null body with force-200', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(request(null, true));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid email parameter' });
    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'user.credit.grant',
        outcome: 'failure',
        metadata: { forced200: true, errorCode: '400' },
      }),
    ]);
  });

  it('credits the kilo_user_id recipient even when the email names another account', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    const other = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        kilo_user_id: recipient.id,
        email: other.google_user_email,
        credit_category: 'custom',
        amount_usd: 5,
      })
    );

    expect(response.status).toBe(200);
    const transactions = await db
      .select({ kilo_user_id: credit_transactions.kilo_user_id })
      .from(credit_transactions)
      .where(eq(credit_transactions.created_by_kilo_user_id, admin.id));
    expect(transactions).toEqual([{ kilo_user_id: recipient.id }]);
  });

  it.each([
    ['invalid string', ''],
    ['blank string', '   '],
    ['null', null],
  ])('refuses a %s kilo_user_id without falling back to email', async (_label, kiloUserId) => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const other = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        kilo_user_id: kiloUserId,
        email: other.google_user_email,
        credit_category: 'custom',
        amount_usd: 5,
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid kilo_user_id parameter' });
    const transactions = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, other.id));
    expect(transactions).toHaveLength(0);
  });

  it('refuses an unknown kilo_user_id without falling back to email', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const other = await insertTestUser();
    const missingId = crypto.randomUUID();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        kilo_user_id: missingId,
        email: other.google_user_email,
        credit_category: 'custom',
        amount_usd: 5,
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: `User with id ${missingId} not found in database`,
    });
    const transactions = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, other.id));
    expect(transactions).toHaveLength(0);
  });

  async function fundedRecipient() {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'custom',
        amount_usd: 10,
        credit_expiry_date: '2030-01-01T00:00:00.000Z',
      })
    );
    return recipient;
  }

  async function debits(recipientId: string) {
    const credits = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, recipientId));
    return credits.filter(credit => credit.amount_microdollars < 0);
  }

  it.each([
    ['custom', 2],
    ['manual_decrement', -2],
  ])(
    'leaves the ledger untouched for %s when the selected promo key is denied',
    async (category, amount) => {
      const recipient = await fundedRecipient();
      const readLedger = () =>
        db
          .select({
            amount: credit_transactions.amount_microdollars,
            retired: credit_transactions.retired_microdollars,
          })
          .from(credit_transactions)
          .where(eq(credit_transactions.kilo_user_id, recipient.id));
      const before = await readLedger();
      expect(before).toEqual([{ amount: 10_000_000, retired: 0 }]);

      const keyName = 'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2';
      const originalRead = globalThis.__kilocodeServerSecretRead;
      installServerSecretRead(
        Object.assign(
          async (name: string, envValue: string) => {
            if (name === keyName) throw new Error('denied');
            return envValue;
          },
          { fromSts: (name: string) => name === keyName }
        )
      );
      try {
        const result = await POST(
          request({
            email: recipient.google_user_email,
            credit_category: category,
            amount_usd: amount,
          })
        ).catch((error: unknown) => error);
        expect(await readLedger()).toEqual(before);
        expect(result).toBeInstanceOf(PromoCreditKeyUnavailableError);
      } finally {
        globalThis.__kilocodeServerSecretRead = originalRead;
      }
    }
  );

  it.each(['debit_unregistered', 'credits_expired', 'admin-cancel-refund-kilo-pass', 'custom'])(
    'rejects a debit under %s, which is not an operator-facing negative-amount category',
    async category => {
      const recipient = await fundedRecipient();
      const response = await POST(
        request({
          email: recipient.google_user_email,
          credit_category: category,
          amount_usd: -2,
          description: 'Correction',
        })
      );
      expect(response.status).toBe(400);
      expect(await debits(recipient.id)).toHaveLength(0);
    }
  );

  it('retires debited principal under a registered non-idempotent debit category on every request', async () => {
    const recipient = await fundedRecipient();
    const debit = {
      email: recipient.google_user_email,
      credit_category: 'manual_decrement',
      amount_usd: -2,
      description: 'Correction',
    };
    expect((await POST(request(debit))).status).toBe(200);
    const credits = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, recipient.id));
    expect(credits.find(credit => credit.amount_microdollars > 0)?.retired_microdollars).toBe(
      2_000_000
    );
    expect((await POST(request(debit))).status).toBe(200);
    expect(await debits(recipient.id)).toHaveLength(2);
  });

  it('replays an idempotent negative-amount category without a second debit', async () => {
    const category = `idempotent_decrement_${crypto.randomUUID()}`;
    const lookup = promoCategories.getPromoCreditCategory;
    const spy = jest
      .spyOn(promoCategories, 'getPromoCreditCategory')
      .mockImplementation(async key =>
        key === category
          ? {
              credit_category: category,
              adminUI_label: 'Idempotent decrement',
              expect_negative_amount: true,
              is_idempotent: true,
            }
          : lookup(key)
      );
    try {
      const recipient = await fundedRecipient();
      const debit = {
        email: recipient.google_user_email,
        credit_category: category,
        amount_usd: -2,
        description: 'Correction',
      };
      expect((await POST(request(debit))).status).toBe(200);
      expect((await POST(request(debit))).status).toBe(400);
      expect(await debits(recipient.id)).toHaveLength(1);
      const [user] = await db
        .select()
        .from(kilocode_users)
        .where(eq(kilocode_users.id, recipient.id));
      expect(user.total_microdollars_acquired - user.microdollars_used).toBe(8_000_000);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects a positive grant whose credit_expiry_date is in the past', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'custom',
        amount_usd: 10,
        creditKind: 'promotional',
        credit_expiry_date: '2024-06-01T00:00:00.000Z',
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'Credit expiry date must be in the future',
    });
    expect(
      await db
        .select({ id: credit_transactions.id })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, recipient.id))
    ).toHaveLength(0);
  });

  it('reports an already applied idempotent grant instead of a past expiry on replay', async () => {
    const categoryKey = `expiry-replay-${crypto.randomUUID()}`;
    const lookup = promoCategories.getPromoCreditCategory;
    const template = await lookup('custom');
    const spy = jest
      .spyOn(promoCategories, 'getPromoCreditCategory')
      .mockImplementation(async key =>
        key === categoryKey && template
          ? {
              ...template,
              credit_category: categoryKey,
              adminUI_label: 'Expiry replay grant',
              expect_negative_amount: false,
              is_idempotent: true,
            }
          : lookup(key)
      );
    try {
      const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
      const recipient = await insertTestUser();
      mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
      const grant = {
        email: recipient.google_user_email,
        credit_category: categoryKey,
        amount_usd: 10,
        creditKind: 'promotional',
        credit_expiry_date: '2030-01-01T00:00:00.000Z',
      };
      expect((await POST(request(grant))).status).toBe(200);

      const replay = await POST(
        request({ ...grant, credit_expiry_date: '2024-06-01T00:00:00.000Z' })
      );

      expect(replay.status).toBe(400);
      await expect(replay.json()).resolves.toMatchObject({
        error: expect.stringContaining('has already been applied'),
      });
      expect(
        await db
          .select({ id: credit_transactions.id })
          .from(credit_transactions)
          .where(eq(credit_transactions.kilo_user_id, recipient.id))
      ).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('treats a category row that cannot conflict on insert as not yet applied', async () => {
    const categoryKey = `expiry-replay-stale-${crypto.randomUUID()}`;
    const lookup = promoCategories.getPromoCreditCategory;
    const template = await lookup('custom');
    const spy = jest
      .spyOn(promoCategories, 'getPromoCreditCategory')
      .mockImplementation(async key =>
        key === categoryKey && template
          ? {
              ...template,
              credit_category: categoryKey,
              adminUI_label: 'Expiry replay stale grant',
              expect_negative_amount: false,
              is_idempotent: true,
            }
          : lookup(key)
      );
    try {
      const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
      const recipient = await insertTestUser();
      mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
      // A row written while the category was not idempotent stays outside the
      // partial unique index, so the grant insert does not conflict with it.
      await db.insert(credit_transactions).values({
        kilo_user_id: recipient.id,
        created_by_kilo_user_id: admin.id,
        credit_category: categoryKey,
        amount_microdollars: 1_000_000,
        is_free: true,
        check_category_uniqueness: false,
      });

      const response = await POST(
        request({
          email: recipient.google_user_email,
          credit_category: categoryKey,
          amount_usd: 10,
          creditKind: 'promotional',
          credit_expiry_date: '2024-06-01T00:00:00.000Z',
        })
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: 'Credit expiry date must be in the future',
      });
      expect(
        await db
          .select({ id: credit_transactions.id })
          .from(credit_transactions)
          .where(eq(credit_transactions.kilo_user_id, recipient.id))
      ).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects a malformed credit_expiry_date instead of writing an invalid transaction', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'custom',
        amount_usd: 10,
        creditKind: 'promotional',
        credit_expiry_date: 'not-a-date',
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'Credit expiry date is not a valid date',
    });
    expect(
      await db
        .select({ id: credit_transactions.id })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, recipient.id))
    ).toHaveLength(0);
  });

  it('rejects a positive promotional grant whose expiry_hours is not a number', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'expiry-hours-text',
        amount_usd: 10,
        creditKind: 'promotional',
        expiry_hours: '24',
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Expiry hours must be a number',
    });
    expect(
      await db
        .select({ id: credit_transactions.id })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, recipient.id))
    ).toHaveLength(0);
  });

  it('rejects a positive promotional grant whose expiry_hours is negative', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'expiry-hours-negative',
        amount_usd: 10,
        creditKind: 'promotional',
        expiry_hours: -5,
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Expiry hours must not be negative',
    });
    expect(
      await db
        .select({ id: credit_transactions.id })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, recipient.id))
    ).toHaveLength(0);
  });

  it('rejects a negative expiry_hours even when a future credit_expiry_date is supplied', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'expiry-hours-negative-with-date',
        amount_usd: 10,
        creditKind: 'promotional',
        credit_expiry_date: '2030-01-01T00:00:00.000Z',
        expiry_hours: -5,
      })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Expiry hours must not be negative',
    });
    expect(
      await db
        .select({ id: credit_transactions.id })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, recipient.id))
    ).toHaveLength(0);
  });

  it('stores a future expiry for a positive promotional grant with positive expiry_hours', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'custom',
        amount_usd: 10,
        creditKind: 'promotional',
        expiry_hours: 24,
      })
    );

    expect(response.status).toBe(200);
    const [credit] = await db
      .select({ expiry_date: credit_transactions.expiry_date })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, recipient.id));
    expect(credit.expiry_date).not.toBeNull();
    expect(new Date(credit.expiry_date!).getTime()).toBeGreaterThan(Date.now());
  });

  it('stores no expiry when never_expire is true even for a category with default expiry', async () => {
    const categoryKey = `never-expire-${crypto.randomUUID()}`;
    const lookup = promoCategories.getPromoCreditCategory;
    const template = await lookup('custom');
    const spy = jest
      .spyOn(promoCategories, 'getPromoCreditCategory')
      .mockImplementation(async key =>
        key === categoryKey && template
          ? {
              ...template,
              credit_category: categoryKey,
              expiry_hours: 24,
              credit_expiry_date: new Date('2030-01-01T00:00:00.000Z'),
            }
          : lookup(key)
      );
    try {
      const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
      const recipient = await insertTestUser();
      mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const response = await POST(
          request({
            email: recipient.google_user_email,
            credit_category: categoryKey,
            amount_usd: 10,
            creditKind: 'promotional',
            never_expire: true,
            credit_expiry_date: '2030-01-01T00:00:00.000Z',
            expiry_hours: 5,
          })
        );

        expect(response.status).toBe(200);
        const [credit] = await db
          .select({ expiry_date: credit_transactions.expiry_date })
          .from(credit_transactions)
          .where(eq(credit_transactions.kilo_user_id, recipient.id));
        expect(credit.expiry_date).toBeNull();
        const [user] = await db
          .select({ next_credit_expiration_at: kilocode_users.next_credit_expiration_at })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, recipient.id));
        expect(user.next_credit_expiration_at).toBeNull();
        const logged = logSpy.mock.calls.flat().join(' ');
        expect(logged).toContain('Credit expiry date: <never expire>');
        expect(logged).toContain('Expiry hours: <never expire>');
      } finally {
        logSpy.mockRestore();
      }
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ['omitted', {}],
    ['false', { never_expire: false }],
  ])(
    'applies category default expiry when never_expire is %s',
    async (_label, neverExpireField) => {
      const categoryKey = `never-expire-default-${crypto.randomUUID()}`;
      const lookup = promoCategories.getPromoCreditCategory;
      const template = await lookup('custom');
      const spy = jest
        .spyOn(promoCategories, 'getPromoCreditCategory')
        .mockImplementation(async key =>
          key === categoryKey && template
            ? { ...template, credit_category: categoryKey, expiry_hours: 24 }
            : lookup(key)
        );
      try {
        const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
        const recipient = await insertTestUser();
        mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

        const response = await POST(
          request({
            email: recipient.google_user_email,
            credit_category: categoryKey,
            amount_usd: 10,
            creditKind: 'promotional',
            ...neverExpireField,
          })
        );

        expect(response.status).toBe(200);
        const [credit] = await db
          .select({ expiry_date: credit_transactions.expiry_date })
          .from(credit_transactions)
          .where(eq(credit_transactions.kilo_user_id, recipient.id));
        expect(credit.expiry_date).not.toBeNull();
        const hours = (new Date(credit.expiry_date!).getTime() - Date.now()) / 3_600_000;
        expect(hours).toBeCloseTo(24, 0);
      } finally {
        spy.mockRestore();
      }
    }
  );

  it.each([
    ['a string', 'yes'],
    ['a number', 1],
    ['null', null],
  ])('rejects never_expire of %s without writing a transaction', async (_label, value) => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'custom',
        amount_usd: 10,
        never_expire: value,
      })
    );

    expect(response.status).toBe(400);
    const rows = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, recipient.id));
    expect(rows).toHaveLength(0);
  });

  it('allows an expiry_hours of zero, which means no hours-based expiry', async () => {
    const categoryKey = `expiry-hours-zero-${crypto.randomUUID()}`;
    const lookup = promoCategories.getPromoCreditCategory;
    const template = await lookup('custom');
    const spy = jest
      .spyOn(promoCategories, 'getPromoCreditCategory')
      .mockImplementation(async key =>
        key === categoryKey && template
          ? { ...template, credit_category: categoryKey }
          : lookup(key)
      );
    try {
      const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
      const recipient = await insertTestUser();
      mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

      const response = await POST(
        request({
          email: recipient.google_user_email,
          credit_category: categoryKey,
          amount_usd: 10,
          creditKind: 'promotional',
          credit_expiry_date: '2030-01-01T00:00:00.000Z',
          expiry_hours: 0,
        })
      );

      expect(response.status).toBe(200);
      const [credit] = await db
        .select({ expiry_date: credit_transactions.expiry_date })
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, recipient.id));
      expect(new Date(credit.expiry_date!).getTime()).toBe(
        new Date('2030-01-01T00:00:00.000Z').getTime()
      );
      expect(new Date(credit.expiry_date!).getTime()).toBeGreaterThan(Date.now());
    } finally {
      spy.mockRestore();
    }
  });

  it('allows a past credit_expiry_date on a debit, which stores no expiry', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'manual_decrement',
        amount_usd: -2,
        description: 'Correction',
        creditKind: 'promotional',
        credit_expiry_date: '2024-06-01T00:00:00.000Z',
      })
    );

    expect(response.status).toBe(200);
    const debitsRows = (
      await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, recipient.id))
    ).filter(credit => credit.amount_microdollars < 0);
    expect(debitsRows).toHaveLength(1);
    expect(debitsRows[0].expiry_date).toBeNull();
  });

  it('allows a negative expiry_hours on a debit, which stores no expiry', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'manual_decrement',
        amount_usd: -2,
        description: 'Correction',
        creditKind: 'promotional',
        expiry_hours: -5,
      })
    );

    expect(response.status).toBe(200);
    const debitsRows = (
      await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.kilo_user_id, recipient.id))
    ).filter(credit => credit.amount_microdollars < 0);
    expect(debitsRows).toHaveLength(1);
    expect(debitsRows[0].expiry_date).toBeNull();
  });

  it('returns 403 without credit management access even when force-200 is requested', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request(
        {
          email: recipient.google_user_email,
          credit_category: 'custom',
          amount_usd: 10,
        },
        true
      )
    );

    expect(response.status).toBe(403);
    const transactions = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, recipient.id));
    expect(transactions).toHaveLength(0);
  });

  it('stores the authenticated operator on positive and negative adjustments', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const positiveResponse = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'custom',
        amount_usd: 10,
      })
    );
    const negativeResponse = await POST(
      request({
        email: recipient.google_user_email,
        credit_category: 'manual_decrement',
        amount_usd: -2,
        description: 'Correction',
      })
    );

    expect(positiveResponse.status).toBe(200);
    expect(negativeResponse.status).toBe(200);

    const transactions = await db
      .select({
        kilo_user_id: credit_transactions.kilo_user_id,
        created_by_kilo_user_id: credit_transactions.created_by_kilo_user_id,
        description: credit_transactions.description,
      })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, recipient.id));

    expect(transactions).toHaveLength(2);
    expect(transactions).toEqual(
      expect.arrayContaining([
        {
          kilo_user_id: recipient.id,
          created_by_kilo_user_id: admin.id,
          description: 'Correction',
        },
      ])
    );
    expect(
      transactions.every(transaction => transaction.created_by_kilo_user_id === admin.id)
    ).toBe(true);
    expect(
      transactions.every(transaction => !transaction.description?.includes(admin.google_user_email))
    ).toBe(true);
    expect(
      transactions.every(transaction => transaction.created_by_kilo_user_id === admin.id)
    ).toBe(true);
  });

  it('records a grant row naming the operator and the recipient', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({ email: recipient.google_user_email, credit_category: 'custom', amount_usd: 7 })
    );

    expect(response.status).toBe(200);
    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'user.credit.grant',
        outcome: 'success',
        target_type: 'user',
        target_id: recipient.id,
        metadata: { amountUsd: 7, creditKind: 'promotional', creditCategory: 'custom' },
      }),
    ]);
    expect(JSON.stringify(rows)).not.toContain(recipient.google_user_email);
  });

  it('records a failure row when the grant is refused with a 400', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser({ blocked_reason: 'abuse' });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({ email: recipient.google_user_email, credit_category: 'custom', amount_usd: 7 })
    );

    expect(response.status).toBe(400);
    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'user.credit.grant',
        outcome: 'failure',
        target_type: 'user',
        target_id: recipient.id,
        metadata: { adjustment: 'user.credit.grant', errorCode: '400' },
      }),
    ]);
  });

  it('refuses a recipient blocked only by blocked_at and records a failure row', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser({
      blocked_at: '2025-01-01T00:00:00.000Z',
      blocked_reason: null,
    });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({ email: recipient.google_user_email, credit_category: 'custom', amount_usd: 7 })
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: `User with email ${recipient.google_user_email} is blocked`,
    });
    const creditRows = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, recipient.id));
    expect(creditRows).toEqual([]);
    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'user.credit.grant',
        outcome: 'failure',
        target_type: 'user',
        target_id: recipient.id,
        metadata: { adjustment: 'user.credit.grant', errorCode: '400' },
      }),
    ]);
  });

  it('records a debit failure row when a debit is refused with a 400', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const recipient = await insertTestUser();
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });

    const response = await POST(
      request({ email: recipient.google_user_email, credit_category: 'custom', amount_usd: -2 })
    );

    expect(response.status).toBe(400);
    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, admin.id));
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'user.credit.debit',
        target_type: 'user',
        target_id: recipient.id,
        metadata: { adjustment: 'user.credit.debit', errorCode: '400' },
      }),
    ]);
  });

  it('redacts recipient email and description from success logs while keeping operability fields', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const canaryEmail = 'canary-recipient-credits@canary.invalid';
    const canaryDescription = 'CANARY_DESCRIPTION_DO_NOT_LOG';
    const recipient = await insertTestUser({ google_user_email: canaryEmail });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await POST(
        request({
          email: canaryEmail,
          credit_category: 'custom',
          amount_usd: 7,
          description: canaryDescription,
        })
      );
      expect(response.status).toBe(200);
      const logged = logSpy.mock.calls.flat().join(' ');
      expect(logged).toContain(`Recipient user id: ${recipient.id}`);
      expect(logged).toContain('Credit amount: $7');
      expect(logged).toContain('Credit Category: custom');
      expect(logged).not.toContain(canaryEmail);
      expect(logged).not.toContain(canaryDescription);
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain(canaryEmail);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('redacts recipient email from error warn logs while preserving the admin response message', async () => {
    const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
    const canaryEmail = 'canary-blocked-credits@canary.invalid';
    await insertTestUser({ google_user_email: canaryEmail, blocked_reason: 'abuse' });
    mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const response = await POST(
        request({ email: canaryEmail, credit_category: 'custom', amount_usd: 7 })
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: `User with email ${canaryEmail} is blocked`,
      });
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain(canaryEmail);
    } finally {
      warnSpy.mockRestore();
    }
  });

  describe('credit category stats cache invalidation', () => {
    beforeEach(() => {
      invalidateCreditCategoryStatsCache();
    });

    afterEach(() => {
      invalidateCreditCategoryStatsCache();
    });

    async function addOverdueCreditLot(
      userId: string,
      amountMicrodollars = 5_000_000,
      totalMicrodollarsAcquired = amountMicrodollars
    ) {
      await db.insert(credit_transactions).values({
        kilo_user_id: userId,
        amount_microdollars: amountMicrodollars,
        is_free: true,
        expiry_date: '2024-01-01T00:00:00.000Z',
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
        description: 'Overdue credits',
      });
      await db
        .update(kilocode_users)
        .set({ total_microdollars_acquired: totalMicrodollarsAcquired })
        .where(eq(kilocode_users.id, userId));
    }

    async function warmUnrelatedCategory() {
      const key = `warm-${crypto.randomUUID()}`;
      await getCachedCreditCategoryStats(key);
      return key;
    }

    async function expectCategoryStillWarm(key: string) {
      const loader = jest.fn(async () => []);
      await getCachedCreditCategoryStats(key, loader);
      expect(loader).not.toHaveBeenCalled();
    }

    async function warmExpirationStats() {
      const beforeExpired = statsFor(
        await getCachedCreditCategoryStats('credits_expired'),
        'credits_expired'
      );
      const beforeAll = statsFor(await getCachedCreditCategoryStats(null), 'credits_expired');
      return { beforeExpired, beforeAll };
    }

    async function expectExpirationStatsRefreshed(
      before: Awaited<ReturnType<typeof warmExpirationStats>>,
      expiredDollars: number
    ) {
      const afterExpired = statsFor(
        await getCachedCreditCategoryStats('credits_expired'),
        'credits_expired'
      );
      const afterAll = statsFor(await getCachedCreditCategoryStats(null), 'credits_expired');
      expect(afterExpired.credit_count - before.beforeExpired.credit_count).toBe(1);
      expect(afterExpired.total_dollars - before.beforeExpired.total_dollars).toBeCloseTo(
        expiredDollars
      );
      expect(afterAll.credit_count - before.beforeAll.credit_count).toBe(1);
      expect(afterAll.total_dollars - before.beforeAll.total_dollars).toBeCloseTo(expiredDollars);
    }

    it('reflects a successful grant in warmed category-specific and all-categories stats caches', async () => {
      const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
      const recipient = await insertTestUser();
      mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
      const category = 'custom';
      const amountUsd = 10;

      const beforeCategory = statsFor(await getCachedCreditCategoryStats(category), category);
      const beforeAll = statsFor(await getCachedCreditCategoryStats(null), category);

      const response = await POST(
        request({
          email: recipient.google_user_email,
          credit_category: category,
          amount_usd: amountUsd,
        })
      );

      expect(response.status).toBe(200);
      const afterCategory = statsFor(await getCachedCreditCategoryStats(category), category);
      const afterAll = statsFor(await getCachedCreditCategoryStats(null), category);
      expect(afterCategory.credit_count - beforeCategory.credit_count).toBe(1);
      expect(afterCategory.total_dollars - beforeCategory.total_dollars).toBeCloseTo(amountUsd);
      expect(afterAll.credit_count - beforeAll.credit_count).toBe(1);
      expect(afterAll.total_dollars - beforeAll.total_dollars).toBeCloseTo(amountUsd);
    });

    it('reflects a successful debit in warmed category-specific and all-categories stats caches', async () => {
      const recipient = await fundedRecipient();
      const category = 'manual_decrement';
      const amountUsd = -2;

      const beforeCategory = statsFor(await getCachedCreditCategoryStats(category), category);
      const beforeAll = statsFor(await getCachedCreditCategoryStats(null), category);

      const response = await POST(
        request({
          email: recipient.google_user_email,
          credit_category: category,
          amount_usd: amountUsd,
          description: 'Correction',
        })
      );

      expect(response.status).toBe(200);
      const afterCategory = statsFor(await getCachedCreditCategoryStats(category), category);
      const afterAll = statsFor(await getCachedCreditCategoryStats(null), category);
      expect(afterCategory.credit_count - beforeCategory.credit_count).toBe(1);
      expect(afterCategory.total_dollars - beforeCategory.total_dollars).toBeCloseTo(amountUsd);
      expect(afterAll.credit_count - beforeAll.credit_count).toBe(1);
      expect(afterAll.total_dollars - beforeAll.total_dollars).toBeCloseTo(amountUsd);
    });

    it('reflects reconciled overdue lots in warmed expiration stats after a grant', async () => {
      const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
      const recipient = await insertTestUser();
      mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
      await addOverdueCreditLot(recipient.id);
      const warmCategory = await warmUnrelatedCategory();
      const before = await warmExpirationStats();

      const response = await POST(
        request({
          email: recipient.google_user_email,
          credit_category: 'custom',
          amount_usd: 10,
        })
      );

      expect(response.status).toBe(200);
      await expectExpirationStatsRefreshed(before, -5);
      await expectCategoryStillWarm(warmCategory);
    });

    it('reflects reconciled overdue lots in warmed expiration stats after a debit', async () => {
      const recipient = await fundedRecipient();
      await addOverdueCreditLot(recipient.id, 5_000_000, 15_000_000);
      const warmCategory = await warmUnrelatedCategory();
      const before = await warmExpirationStats();

      const response = await POST(
        request({
          email: recipient.google_user_email,
          credit_category: 'manual_decrement',
          amount_usd: -2,
          description: 'Correction',
        })
      );

      expect(response.status).toBe(200);
      await expectExpirationStatsRefreshed(before, -5);
      await expectCategoryStillWarm(warmCategory);
    });

    it('reflects reconciled overdue lots when an idempotent debit replay is refused', async () => {
      const categoryKey = `stats-debit-replay-${crypto.randomUUID()}`;
      const lookup = promoCategories.getPromoCreditCategory;
      const template = await lookup('manual_decrement');
      const spy = jest
        .spyOn(promoCategories, 'getPromoCreditCategory')
        .mockImplementation(async key =>
          key === categoryKey && template
            ? {
                ...template,
                credit_category: categoryKey,
                adminUI_label: 'Stats replay debit',
                expect_negative_amount: true,
                is_idempotent: true,
              }
            : lookup(key)
        );
      try {
        const recipient = await fundedRecipient();
        const debit = {
          email: recipient.google_user_email,
          credit_category: categoryKey,
          amount_usd: -2,
          description: 'Correction',
        };
        expect((await POST(request(debit))).status).toBe(200);
        await addOverdueCreditLot(recipient.id, 5_000_000, 15_000_000);
        const warmCategory = await warmUnrelatedCategory();
        const before = await warmExpirationStats();

        const replay = await POST(request(debit));

        expect(replay.status).toBe(400);
        await expectExpirationStatsRefreshed(before, -5);
        await expectCategoryStillWarm(warmCategory);
      } finally {
        spy.mockRestore();
      }
    });

    it('reflects reconciled overdue lots when an idempotent grant replay is refused', async () => {
      const categoryKey = `stats-replay-${crypto.randomUUID()}`;
      const lookup = promoCategories.getPromoCreditCategory;
      const template = await lookup('custom');
      const spy = jest
        .spyOn(promoCategories, 'getPromoCreditCategory')
        .mockImplementation(async key =>
          key === categoryKey && template
            ? {
                ...template,
                credit_category: categoryKey,
                adminUI_label: 'Stats replay grant',
                expect_negative_amount: false,
                is_idempotent: true,
              }
            : lookup(key)
        );
      try {
        const admin = await insertTestUser({ is_admin: true, can_manage_credits: true });
        const recipient = await insertTestUser();
        mockedGetUserFromAuth.mockResolvedValue({ user: admin, authFailedResponse: null });
        const grant = {
          email: recipient.google_user_email,
          credit_category: categoryKey,
          amount_usd: 10,
          creditKind: 'promotional',
          credit_expiry_date: '2030-01-01T00:00:00.000Z',
        };
        expect((await POST(request(grant))).status).toBe(200);
        await addOverdueCreditLot(recipient.id, 5_000_000, 15_000_000);
        const warmCategory = await warmUnrelatedCategory();
        const before = await warmExpirationStats();

        const replay = await POST(request(grant));

        expect(replay.status).toBe(400);
        await expectExpirationStatsRefreshed(before, -5);
        await expectCategoryStillWarm(warmCategory);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
