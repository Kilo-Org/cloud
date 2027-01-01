import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { Client } from 'pg';
import { inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  credit_transactions,
  kiloclaw_instances,
  kilocode_users,
  organization_memberships,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { userRouter } from './user-router';

const testRouter = createTRPCRouter({ user: userRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

type TransactionRow = typeof credit_transactions.$inferInsert;

async function captureQueryValues<T>(
  run: () => Promise<T>,
  options?: { overlapWatchValues?: unknown[]; overlapTimeoutMs?: number }
): Promise<{
  result: T;
  values: unknown[];
  texts: string[];
  maxInFlight: number;
}> {
  const values: unknown[] = [];
  const texts: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let overlapReleased = false;
  const overlapWaiters: (() => void)[] = [];
  const overlapTimers: ReturnType<typeof setTimeout>[] = [];
  const releaseOverlap = () => {
    if (overlapReleased) return;
    overlapReleased = true;
    for (const release of overlapWaiters.splice(0)) release();
    for (const timer of overlapTimers.splice(0)) clearTimeout(timer);
  };
  const overlapWatchValues = options?.overlapWatchValues ?? [];
  const overlapTimeoutMs = options?.overlapTimeoutMs ?? 2000;
  const original = Client.prototype.query as unknown as (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) => unknown;
  const spy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) {
    const [config, params] = args;
    if (typeof config === 'string') {
      texts.push(config);
    } else if (config && typeof config === 'object' && 'text' in config) {
      const configText = (config as { text?: unknown }).text;
      if (typeof configText === 'string') texts.push(configText);
    }
    const queryValues: unknown[] = [];
    if (Array.isArray(params)) {
      queryValues.push(...params);
    } else if (config && typeof config === 'object' && 'values' in config) {
      const configValues = (config as { values?: unknown }).values;
      if (Array.isArray(configValues)) queryValues.push(...configValues);
    }
    values.push(...queryValues);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (inFlight >= 2) releaseOverlap();
    const watched =
      overlapWatchValues.length > 0 &&
      queryValues.some(value => overlapWatchValues.includes(value));
    const finish = (callback: () => void) => {
      if (watched && !overlapReleased) {
        overlapWaiters.push(callback);
        overlapTimers.push(setTimeout(releaseOverlap, overlapTimeoutMs));
      } else {
        callback();
      }
    };
    const lastArg = args[args.length - 1];
    const callback = typeof lastArg === 'function' ? lastArg : undefined;
    try {
      if (callback) {
        const result = original.apply(this, [
          ...args.slice(0, -1),
          (...callbackArgs: unknown[]) => {
            finish(() => {
              inFlight -= 1;
              (callback as (...values: unknown[]) => void)(...callbackArgs);
            });
          },
        ]);
        return result;
      }
      const result = original.apply(this, args);
      if (result && typeof (result as Promise<unknown>).finally === 'function') {
        return Promise.resolve(result)
          .then(async value => {
            if (watched && !overlapReleased) {
              await new Promise<void>(resolve => {
                overlapWaiters.push(resolve);
                overlapTimers.push(setTimeout(releaseOverlap, overlapTimeoutMs));
              });
            }
            return value;
          })
          .finally(() => {
            inFlight -= 1;
          });
      }
      inFlight -= 1;
      return result;
    } catch (error) {
      inFlight -= 1;
      throw error;
    }
  } as unknown as typeof Client.prototype.query);

  try {
    return { result: await run(), values, texts, maxInFlight };
  } finally {
    spy.mockRestore();
  }
}

describe('user router - credit deduction history', () => {
  let viewer: User;
  let stranger: User;
  let pageUser: User;
  let organizationId: string;

  const sourceGrantId = crypto.randomUUID();
  const expiryDeductionId = crypto.randomUUID();
  const kiloclawInstanceId = crypto.randomUUID();
  const kiloclawDeductionId = crypto.randomUUID();
  const orgScopedDeductionId = crypto.randomUUID();
  const strangerDeductionId = crypto.randomUUID();

  const pageStartMs = Date.UTC(2026, 7, 1, 10, 0, 0);
  const pageIds: string[] = [];
  let sourceAId = '';
  let sourceBId = '';
  let instanceAId = '';
  let instanceBId = '';
  let item23Id = '';
  let item24Id = '';
  let item25Id = '';
  let item26Id = '';

  const deduction = (userId: string, overrides: Partial<TransactionRow> = {}): TransactionRow => ({
    id: crypto.randomUUID(),
    kilo_user_id: userId,
    amount_microdollars: -1_000_000,
    is_free: false,
    description: 'Usage charge',
    ...overrides,
  });

  beforeAll(async () => {
    viewer = await insertTestUser({
      total_microdollars_acquired: 5_000_000,
      microdollars_used: 5_000_000,
    });
    stranger = await insertTestUser();
    pageUser = await insertTestUser();
    const organization = await createTestOrganization(
      `credit-deduction-history-${crypto.randomUUID()}`,
      viewer.id,
      0
    );
    organizationId = organization.id;

    await db.insert(kiloclaw_instances).values({
      id: kiloclawInstanceId,
      user_id: viewer.id,
      sandbox_id: `history-${crypto.randomUUID()}`,
      name: 'Build Server',
    });

    await db.insert(credit_transactions).values([
      {
        id: sourceGrantId,
        kilo_user_id: viewer.id,
        amount_microdollars: 5_000_000,
        is_free: true,
        description: 'Welcome credits',
        credit_category: 'automatic-welcome-credits',
        created_at: '2026-07-01T10:00:00.000Z',
      },
      deduction(viewer.id, {
        id: expiryDeductionId,
        amount_microdollars: -5_000_000,
        description: 'Credits expired',
        credit_category: 'credits_expired',
        original_transaction_id: sourceGrantId,
        created_at: '2026-07-02T10:00:00.000Z',
      }),
      deduction(viewer.id, {
        id: kiloclawDeductionId,
        amount_microdollars: -2_000_000,
        description: 'KiloClaw standard enrollment',
        credit_category: `kiloclaw-subscription:${kiloclawInstanceId}:2026-07`,
        created_at: '2026-07-03T10:00:00.000Z',
      }),
      deduction(viewer.id, {
        id: orgScopedDeductionId,
        organization_id: organizationId,
        description: 'Organization usage',
        created_at: '2026-07-04T10:00:00.000Z',
      }),
      deduction(stranger.id, {
        id: strangerDeductionId,
        description: 'Other account usage',
        created_at: '2026-07-05T10:00:00.000Z',
      }),
    ]);

    // 28 deductions paginating at 25: the first page ends on item25 inside a
    // millisecond tie with item26 on the next page, so the id tie-breaker must
    // carry the page boundary; the expiry rows sit below the tie.
    for (let index = 0; index < 24; index += 1) {
      pageIds.push(crypto.randomUUID());
    }
    item23Id = crypto.randomUUID();
    item24Id = crypto.randomUUID();
    const tiedIds = [crypto.randomUUID(), crypto.randomUUID()].sort();
    item25Id = tiedIds[1];
    item26Id = tiedIds[0];

    sourceAId = crypto.randomUUID();
    sourceBId = crypto.randomUUID();
    instanceAId = crypto.randomUUID();
    instanceBId = crypto.randomUUID();

    await db.insert(kiloclaw_instances).values([
      {
        id: instanceAId,
        user_id: pageUser.id,
        sandbox_id: `page-one-${crypto.randomUUID()}`,
        name: 'Page One Instance',
      },
      {
        id: instanceBId,
        user_id: pageUser.id,
        sandbox_id: `page-two-${crypto.randomUUID()}`,
        name: 'Page Two Instance',
      },
    ]);

    const pageRows: TransactionRow[] = [
      ...pageIds.map((id, index) => ({
        id,
        kilo_user_id: pageUser.id,
        amount_microdollars: -1_000_000,
        is_free: false,
        description: 'Usage charge',
        created_at: new Date(pageStartMs - index * 1000).toISOString(),
        ...(index === 22
          ? {
              description: 'KiloClaw standard enrollment',
              credit_category: `kiloclaw-subscription:${instanceAId}:2026-07`,
            }
          : {}),
      })),
      {
        id: sourceAId,
        kilo_user_id: pageUser.id,
        amount_microdollars: 1_000_000,
        is_free: true,
        description: 'First grant',
        credit_category: 'welcome-grant',
        // Older grant whose expiry row was written later than sourceB's.
        created_at: '2026-07-29T09:00:00.000Z',
      },
      {
        id: sourceBId,
        kilo_user_id: pageUser.id,
        amount_microdollars: 1_000_000,
        is_free: true,
        description: 'Second grant',
        credit_category: 'welcome-grant',
        // Newer grant whose expiry row was written earlier than sourceA's.
        created_at: '2026-07-30T10:00:00.000Z',
      },
      {
        id: item23Id,
        kilo_user_id: pageUser.id,
        amount_microdollars: -1_000_000,
        is_free: false,
        description: 'Credits expired',
        credit_category: 'credits_expired',
        original_transaction_id: sourceAId,
        created_at: '2026-07-31T10:00:00.957200Z',
      },
      {
        id: item25Id,
        kilo_user_id: pageUser.id,
        amount_microdollars: -1_000_000,
        is_free: false,
        description: 'Usage charge',
        created_at: '2026-07-31T10:00:00.957050Z',
      },
      {
        id: item26Id,
        kilo_user_id: pageUser.id,
        amount_microdollars: -1_000_000,
        is_free: false,
        description: 'KiloClaw standard enrollment',
        credit_category: `kiloclaw-subscription:${instanceBId}:2026-07`,
        created_at: '2026-07-31T10:00:00.957050Z',
      },
      {
        id: item24Id,
        kilo_user_id: pageUser.id,
        amount_microdollars: -1_000_000,
        is_free: false,
        description: 'Credits expired',
        credit_category: 'credits_expired',
        original_transaction_id: sourceBId,
        created_at: '2026-07-31T10:00:00.957049Z',
      },
    ];
    await db.insert(credit_transactions).values(pageRows);
  });

  afterAll(async () => {
    await db
      .delete(credit_transactions)
      .where(inArray(credit_transactions.kilo_user_id, [viewer.id, stranger.id, pageUser.id]));
    await db
      .delete(kiloclaw_instances)
      .where(inArray(kiloclaw_instances.id, [kiloclawInstanceId, instanceAId, instanceBId]));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, [organizationId]));
    await db.delete(organizations).where(inArray(organizations.id, [organizationId]));
    await db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [viewer.id, stranger.id, pageUser.id]));
  });

  it('returns only personal negative rows, enriched exactly like the credit blocks ledger', async () => {
    const caller = await createCallerForUser(viewer.id);

    const [blocks, history] = await Promise.all([
      caller.user.getCreditBlocks({}),
      caller.user.getCreditDeductionHistory({}),
    ]);

    expect(history.deductions).toEqual(blocks.deductions);
    expect(history.deductions.map(row => row.id)).toEqual([kiloclawDeductionId, expiryDeductionId]);
    expect(history.deductions.map(row => row.id)).not.toContain(orgScopedDeductionId);
    expect(history.deductions.map(row => row.id)).not.toContain(strangerDeductionId);
    expect(history.hasMore).toBe(false);
    expect(history.nextCursor).toBeNull();

    const [kiloclaw, expiry] = history.deductions;
    expect(kiloclaw).toMatchObject({
      id: kiloclawDeductionId,
      description: 'KiloClaw Hosting - Standard: Enrollment (Build Server)',
      amount_mUsd: -2_000_000,
      kind: 'deduction',
      expiry: null,
      reason: null,
      planName: null,
      purchase: null,
    });
    expect(expiry).toMatchObject({
      id: expiryDeductionId,
      description: 'Credits expired',
      amount_mUsd: -5_000_000,
      kind: 'adjustment',
      expiry: 'expired',
      reason: null,
      planName: null,
      purchase: {
        id: sourceGrantId,
        description: 'Welcome credits',
        amount_mUsd: 5_000_000,
        is_free: true,
        credit_source: null,
        kind: 'welcome',
      },
    });
  });

  it('rejects malformed cursor input before it reaches PostgreSQL', async () => {
    const caller = await createCallerForUser(viewer.id);

    for (const createdAt of [
      '1',
      'foo 1',
      '2026-02-30T10:00:00Z',
      '2026-07-02 10:00:00',
      '2026-07-02T10:00:00+16:00',
      '2026-07-02 10:00:00+16',
    ]) {
      await expect(
        caller.user.getCreditDeductionHistory({
          cursor: { createdAt, id: crypto.randomUUID() },
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    await expect(
      caller.user.getCreditDeductionHistory({
        cursor: { createdAt: '2026-07-02T10:00:00Z', id: 'not-a-uuid' },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('accepts the raw PostgreSQL timestamp form a cursor round-trip can carry', async () => {
    const caller = await createCallerForUser(viewer.id);

    const history = await caller.user.getCreditDeductionHistory({
      cursor: { createdAt: '2026-07-03 10:00:00.000000+00', id: kiloclawDeductionId },
    });

    expect(history.deductions.map(row => row.id)).toEqual([expiryDeductionId]);
    expect(history.hasMore).toBe(false);
  });

  it('pages newest first by rendered date and id without skipping or duplicating rows', async () => {
    const pageCaller = await createCallerForUser(pageUser.id);
    // item24's grant is newer than item23's, so its expiry row renders above
    // item23 even though item23's deduction row was created later.
    const expectedIds = [...pageIds, item25Id, item26Id, item24Id, item23Id];

    const first = await captureQueryValues(() => pageCaller.user.getCreditDeductionHistory({}));

    expect(first.result.deductions).toHaveLength(25);
    expect(first.result.hasMore).toBe(true);
    expect(first.result.deductions.map(row => row.id)).toEqual(expectedIds.slice(0, 25));
    expect(first.result.nextCursor).toEqual({
      createdAt: '2026-07-31T10:00:00.957050Z',
      id: item25Id,
    });

    // The source grants and instance name for a later page are not read while
    // loading this page; only rows the page references are enriched.
    expect(first.values).toContain(instanceAId);
    expect(first.values).not.toContain(sourceAId);
    expect(first.values).not.toContain(sourceBId);
    expect(first.values).not.toContain(instanceBId);

    const second = await captureQueryValues(
      () =>
        pageCaller.user.getCreditDeductionHistory({
          cursor: first.result.nextCursor ?? undefined,
        }),
      { overlapWatchValues: [sourceAId, sourceBId, instanceBId] }
    );

    expect(second.result.deductions.map(row => row.id)).toEqual([item26Id, item24Id, item23Id]);
    expect(second.result.hasMore).toBe(false);
    expect(second.result.nextCursor).toBeNull();
    expect(second.values).toContain(sourceAId);
    expect(second.values).toContain(sourceBId);
    expect(second.values).toContain(instanceBId);
    expect(second.values).not.toContain(instanceAId);
    // The source-grant and instance-name enrichment queries are issued in the
    // same tick so they overlap instead of running as sequential round-trips.
    expect(second.maxInFlight).toBeGreaterThanOrEqual(2);

    const combined = [...first.result.deductions, ...second.result.deductions];
    expect(combined.map(row => row.id)).toEqual(expectedIds);
    expect(new Set(combined.map(row => row.id)).size).toBe(expectedIds.length);

    const expiryA = second.result.deductions.find(row => row.id === item23Id);
    expect(expiryA?.purchase).toMatchObject({ id: sourceAId, amount_mUsd: 1_000_000 });
    const instanceARow = first.result.deductions.find(row => row.id === pageIds[22]);
    expect(instanceARow?.description).toBe(
      'KiloClaw Hosting - Standard: Enrollment (Page One Instance)'
    );

    const [instanceBRow, expiryB] = second.result.deductions;
    expect(instanceBRow?.description).toBe(
      'KiloClaw Hosting - Standard: Enrollment (Page Two Instance)'
    );
    expect(expiryB?.purchase).toMatchObject({ id: sourceBId, amount_mUsd: 1_000_000 });
  });
});

describe('user router - credit summary first purchase', () => {
  type FirstPurchaseCase = { label: string; user: User; expected: boolean };
  const cases: FirstPurchaseCase[] = [];
  const userIds: string[] = [];

  beforeAll(async () => {
    const addUser = async (label: string, expected: boolean) => {
      const user = await insertTestUser();
      userIds.push(user.id);
      cases.push({ label, user, expected });
      return user;
    };

    const freeOnly = await addUser('only free credits', true);
    const settlement = await addUser('settlement deposit', true);
    const sourceLinked = await addUser('source-linked grant', true);
    const freeWithPolicy = await addUser('policy-backed free grant', false);
    const paid = await addUser('paid purchase', false);
    const organizationScoped = await addUser('organization purchase', true);

    await db.insert(credit_transactions).values([
      {
        kilo_user_id: freeOnly.id,
        amount_microdollars: 5_000_000,
        is_free: true,
        description: 'Welcome credits',
        credit_category: 'welcome',
      },
      {
        kilo_user_id: settlement.id,
        amount_microdollars: 1_000_000,
        is_free: false,
        paid_credit_policy: 'settlement',
        description: 'Hosting settlement deposit',
      },
      {
        kilo_user_id: sourceLinked.id,
        amount_microdollars: 1_000_000,
        is_free: false,
        source_transaction_id: crypto.randomUUID(),
        description: 'Linked grant',
      },
      {
        kilo_user_id: freeWithPolicy.id,
        amount_microdollars: 1_000_000,
        is_free: true,
        paid_credit_policy: 'one_year',
        description: 'Policy-backed grant',
      },
      {
        kilo_user_id: paid.id,
        amount_microdollars: 1_000_000,
        is_free: false,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        description: 'Paid top-up',
      },
      {
        kilo_user_id: organizationScoped.id,
        organization_id: crypto.randomUUID(),
        amount_microdollars: 1_000_000,
        is_free: false,
        description: 'Organization top-up',
      },
    ]);
  });

  afterAll(async () => {
    if (userIds.length === 0) return;
    await db.delete(credit_transactions).where(inArray(credit_transactions.kilo_user_id, userIds));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
  });

  it('matches the credit-blocks first-purchase predicate for every personal row shape', async () => {
    for (const testCase of cases) {
      const caller = await createCallerForUser(testCase.user.id);
      const [summary, blocks] = await Promise.all([
        caller.user.getCreditSummary({}),
        caller.user.getCreditBlocks({}),
      ]);

      expect({ label: testCase.label, value: summary.isFirstPurchase }).toEqual({
        label: testCase.label,
        value: blocks.isFirstPurchase,
      });
      expect({ label: testCase.label, value: summary.isFirstPurchase }).toEqual({
        label: testCase.label,
        value: testCase.expected,
      });
    }
  });

  it('answers the summary with the open-expiring read and one LIMIT 1 purchase check', async () => {
    const paidCase = cases.find(testCase => !testCase.expected);
    expect(paidCase).toBeDefined();
    const caller = await createCallerForUser(paidCase!.user.id);

    const { result, texts, values } = await captureQueryValues(() =>
      caller.user.getCreditSummary({})
    );

    expect(result.isFirstPurchase).toBe(false);
    expect(texts).toHaveLength(2);
    const existenceQuery = texts.find(text => !/left join lateral/i.test(text));
    expect(existenceQuery).toBeDefined();
    const lower = existenceQuery!.toLowerCase();
    expect(lower).toContain('limit');
    expect(lower).toContain('paid_credit_policy');
    expect(lower).toContain('"organization_id" is null');
    expect(lower).toContain('"source_transaction_id" is null');
    expect(lower).toContain('amount_microdollars');
    expect(lower).toContain('is_free');
    expect(values).toContain(paidCase!.user.id);
    expect(values).toContain('settlement');
  });

  it('expires due personal credits before answering the balance and expiring groups', async () => {
    const expiry = new Date(Date.now() - 60_000).toISOString();
    const user = await insertTestUser({
      total_microdollars_acquired: 5_000_000,
      microdollars_used: 0,
      next_credit_expiration_at: expiry,
    });
    userIds.push(user.id);
    await db.insert(credit_transactions).values({
      kilo_user_id: user.id,
      amount_microdollars: 5_000_000,
      is_free: false,
      expiry_date: expiry,
      expiration_baseline_microdollars_used: 0,
      original_baseline_microdollars_used: 0,
      description: 'Paid credits due one minute ago',
    });
    const caller = await createCallerForUser(user.id);

    const summary = await caller.user.getCreditSummary({});

    expect(summary.totalBalance_mUsd).toBe(0);
    expect(summary.expiringCreditGroups).toEqual([]);
  });
});
