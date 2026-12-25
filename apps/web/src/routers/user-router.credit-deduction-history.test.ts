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
import { createCallerForUser } from '@/routers/test-utils';

type TransactionRow = typeof credit_transactions.$inferInsert;

async function captureQueryValues<T>(run: () => Promise<T>): Promise<{
  result: T;
  values: unknown[];
}> {
  const values: unknown[] = [];
  const original = Client.prototype.query as unknown as (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) => unknown;
  const spy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) {
    const [config, params] = args;
    if (Array.isArray(params)) {
      values.push(...params);
    } else if (config && typeof config === 'object' && 'values' in config) {
      const configValues = (config as { values?: unknown }).values;
      if (Array.isArray(configValues)) values.push(...configValues);
    }
    return original.apply(this, args);
  } as unknown as typeof Client.prototype.query);

  try {
    return { result: await run(), values };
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
  const pageSourceIds: { source: string; deduction: string }[] = [];
  const pageInstanceIds: { instance: string; deduction: string }[] = [];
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

    // 27 deductions paginating at 25: the first page ends inside a millisecond
    // whose microsecond value is older on the next page, and the last two share
    // the exact timestamp so the id tie-breaker must order them.
    for (let index = 0; index < 23; index += 1) {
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
    pageSourceIds.push(
      { source: sourceAId, deduction: item23Id },
      { source: sourceBId, deduction: item25Id }
    );
    pageInstanceIds.push(
      { instance: instanceAId, deduction: pageIds[22] },
      { instance: instanceBId, deduction: item26Id }
    );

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
        created_at: '2026-07-29T10:00:00.000Z',
      },
      {
        id: sourceBId,
        kilo_user_id: pageUser.id,
        amount_microdollars: 1_000_000,
        is_free: true,
        description: 'Second grant',
        credit_category: 'welcome-grant',
        created_at: '2026-07-29T10:00:00.000Z',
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
        id: item24Id,
        kilo_user_id: pageUser.id,
        amount_microdollars: -1_000_000,
        is_free: false,
        description: 'Usage charge',
        created_at: '2026-07-31T10:00:00.957100Z',
      },
      {
        id: item25Id,
        kilo_user_id: pageUser.id,
        amount_microdollars: -1_000_000,
        is_free: false,
        description: 'Credits expired',
        credit_category: 'credits_expired',
        original_transaction_id: sourceBId,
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

    for (const createdAt of ['1', 'foo 1', '2026-02-30T10:00:00Z', '2026-07-02 10:00:00']) {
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

  it('pages newest first by (created_at, id) without skipping or duplicating rows', async () => {
    const pageCaller = await createCallerForUser(pageUser.id);
    const expectedIds = [...pageIds, item23Id, item24Id, item25Id, item26Id];

    const first = await captureQueryValues(() => pageCaller.user.getCreditDeductionHistory({}));

    expect(first.result.deductions).toHaveLength(25);
    expect(first.result.hasMore).toBe(true);
    expect(first.result.deductions.map(row => row.id)).toEqual(expectedIds.slice(0, 25));
    expect(first.result.nextCursor).toEqual({
      createdAt: '2026-07-31T10:00:00.957100Z',
      id: item24Id,
    });

    // The source grant and instance name for a later page are not read while
    // loading this page; only rows the page references are enriched.
    expect(first.values).toContain(sourceAId);
    expect(first.values).toContain(instanceAId);
    expect(first.values).not.toContain(sourceBId);
    expect(first.values).not.toContain(instanceBId);

    const second = await captureQueryValues(() =>
      pageCaller.user.getCreditDeductionHistory({
        cursor: first.result.nextCursor ?? undefined,
      })
    );

    expect(second.result.deductions.map(row => row.id)).toEqual([item25Id, item26Id]);
    expect(second.result.hasMore).toBe(false);
    expect(second.result.nextCursor).toBeNull();
    expect(second.values).toContain(sourceBId);
    expect(second.values).toContain(instanceBId);
    expect(second.values).not.toContain(sourceAId);
    expect(second.values).not.toContain(instanceAId);

    const combined = [...first.result.deductions, ...second.result.deductions];
    expect(combined.map(row => row.id)).toEqual(expectedIds);
    expect(new Set(combined.map(row => row.id)).size).toBe(expectedIds.length);

    const expiryA = first.result.deductions.find(row => row.id === item23Id);
    expect(expiryA?.purchase).toMatchObject({ id: sourceAId, amount_mUsd: 1_000_000 });
    const instanceARow = first.result.deductions.find(row => row.id === pageIds[22]);
    expect(instanceARow?.description).toBe(
      'KiloClaw Hosting - Standard: Enrollment (Page One Instance)'
    );

    const [expiryB, instanceBRow] = second.result.deductions;
    expect(expiryB?.purchase).toMatchObject({ id: sourceBId, amount_mUsd: 1_000_000 });
    expect(instanceBRow?.description).toBe(
      'KiloClaw Hosting - Standard: Enrollment (Page Two Instance)'
    );
  });
});
