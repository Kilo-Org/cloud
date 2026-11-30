import { describe, it, expect, beforeEach } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, organizations } from '@kilocode/db';
import { eq, inArray, sql } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { backfillOrganizationNumericIdBatch, backfillUserNumericIdBatch } from './numeric-ids';

const forever = { deadlineAt: Number.POSITIVE_INFINITY };
const updatedAt = '2026-01-15T12:00:00.000Z';

beforeEach(async () => {
  await cleanupDbForTest();
});

afterEach(() => jest.restoreAllMocks());

async function insertUsersWithoutNumericId(count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) ids.push((await insertTestUser({ updated_at: updatedAt })).id);
  await db
    .update(kilocode_users)
    .set({ user_numeric_id: null, updated_at: sql`${kilocode_users.updated_at}` })
    .where(inArray(kilocode_users.id, ids));
  return ids;
}

async function userNumericIds(ids: string[]) {
  return db
    .select({
      id: kilocode_users.id,
      user_numeric_id: kilocode_users.user_numeric_id,
      updated_at: kilocode_users.updated_at,
    })
    .from(kilocode_users)
    .where(inArray(kilocode_users.id, ids));
}

describe('numeric id defaults', () => {
  it('assigns distinct numeric ids to new users and organizations', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();
    const rows = await userNumericIds([first.id, second.id]);
    expect(rows.map(r => r.user_numeric_id)).toEqual([expect.any(Number), expect.any(Number)]);
    expect(new Set(rows.map(r => r.user_numeric_id)).size).toBe(2);

    const orgA = await createTestOrganization('A', first.id, 0);
    const orgB = await createTestOrganization('B', first.id, 0);
    const orgs = await db
      .select({ organization_numeric_id: organizations.organization_numeric_id })
      .from(organizations)
      .where(inArray(organizations.id, [orgA.id, orgB.id]));
    expect(orgs.map(o => o.organization_numeric_id)).toEqual([
      expect.any(Number),
      expect.any(Number),
    ]);
    expect(new Set(orgs.map(o => o.organization_numeric_id)).size).toBe(2);
  });
});

describe('backfillUserNumericIdBatch', () => {
  it('fills missing ids without colliding with existing ones or touching updated_at', async () => {
    const existing = await insertTestUser();
    const missing = await insertUsersWithoutNumericId(3);

    const result = await backfillUserNumericIdBatch(forever);

    expect(result).toEqual({ processed: 3, remaining: false });
    const rows = await userNumericIds([existing.id, ...missing]);
    const numericIds = rows.map(r => r.user_numeric_id);
    expect(numericIds.every(id => typeof id === 'number')).toBe(true);
    expect(new Set(numericIds).size).toBe(4);
    for (const row of rows.filter(r => r.id !== existing.id)) {
      expect(new Date(row.updated_at).toISOString()).toBe(updatedAt);
    }
  });

  it('does not start a statement without budget and reports remaining work', async () => {
    await insertUsersWithoutNumericId(1);
    const transaction = jest.spyOn(db, 'transaction');

    const result = await backfillUserNumericIdBatch({ deadlineAt: Date.now() + 500 });

    expect(result).toEqual({ processed: 0, remaining: true });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('reports remaining work when the budget runs out before the final check', async () => {
    await insertUsersWithoutNumericId(1);
    const deadlineAt = Date.now() + 60_000;
    const transaction = db.transaction.bind(db);
    const now = jest.spyOn(Date, 'now');
    jest.spyOn(db, 'transaction').mockImplementation((async (
      ...args: Parameters<typeof db.transaction>
    ) => {
      const result = await transaction(...args);
      now.mockReturnValue(deadlineAt);
      return result;
    }) as typeof db.transaction);

    const result = await backfillUserNumericIdBatch({ deadlineAt });

    expect(result).toEqual({ processed: 1, remaining: true });
  });

  it('treats a statement cancelled by the budget timeout as remaining work', async () => {
    await insertUsersWithoutNumericId(1);
    jest
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(Object.assign(new Error('canceling statement'), { code: '57014' }));

    const result = await backfillUserNumericIdBatch(forever);

    expect(result).toEqual({ processed: 0, remaining: true });
  });

  it('rethrows other database errors', async () => {
    jest
      .spyOn(db, 'transaction')
      .mockRejectedValueOnce(Object.assign(new Error('serialization'), { code: '40001' }));

    await expect(backfillUserNumericIdBatch(forever)).rejects.toThrow('serialization');
  });

  it('skips rows locked by live traffic instead of waiting for them', async () => {
    const [locked, free] = await insertUsersWithoutNumericId(2);

    const result = await db.transaction(async tx => {
      await tx
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, locked))
        .for('update');
      return backfillUserNumericIdBatch(forever);
    });

    expect(result).toEqual({ processed: 1, remaining: true });
    const rows = await userNumericIds([locked, free]);
    expect(rows.find(r => r.id === free)?.user_numeric_id).toEqual(expect.any(Number));
    expect(rows.find(r => r.id === locked)?.user_numeric_id).toBeNull();
  });
});

describe('backfillOrganizationNumericIdBatch', () => {
  it('fills missing ids', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Org', owner.id, 0);
    await db
      .update(organizations)
      .set({ organization_numeric_id: null })
      .where(eq(organizations.id, org.id));

    const result = await backfillOrganizationNumericIdBatch(forever);

    expect(result).toEqual({ processed: 1, remaining: false });
    const [row] = await db
      .select({ organization_numeric_id: organizations.organization_numeric_id })
      .from(organizations)
      .where(eq(organizations.id, org.id));
    expect(row.organization_numeric_id).toEqual(expect.any(Number));
  });
});
