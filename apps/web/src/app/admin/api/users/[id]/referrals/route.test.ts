import { NextRequest, NextResponse } from 'next/server';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { referral_code_usages, referral_codes } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/drizzle');
  const readDb = new Proxy(
    {},
    {
      get(target, prop, receiver) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
        const value = Reflect.get(actual.readDb, prop, actual.readDb);
        return typeof value === 'function' ? value.bind(actual.readDb) : value;
      },
    }
  );
  return { ...actual, readDb };
});

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

function request(userId: string, query = '') {
  return GET(new NextRequest(`https://kilo.ai/admin/api/users/${userId}/referrals${query}`), {
    params: Promise.resolve({ id: userId }),
  });
}

function wrapQueryBuilder<T extends object>(
  builder: T,
  onStart: () => void,
  onDone: () => void,
  onMethod?: (prop: string | symbol, args: unknown[]) => void
): T {
  return new Proxy(builder, {
    get(target, prop) {
      if (prop === 'then') {
        return (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => {
          onStart();
          const then = Reflect.get(target, 'then', target) as (
            onFulfilled: (value: unknown) => unknown,
            onRejected: (reason: unknown) => unknown
          ) => Promise<unknown>;
          return then.call(
            target,
            value => {
              onDone();
              return onFulfilled ? onFulfilled(value) : value;
            },
            reason => {
              onDone();
              return onRejected ? onRejected(reason) : Promise.reject(reason);
            }
          );
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          onMethod?.(prop, args);
          const result = (value as (...methodArgs: unknown[]) => unknown).apply(target, args);
          return result && typeof result === 'object'
            ? wrapQueryBuilder(result, onStart, onDone, onMethod)
            : result;
        };
      }
      return value;
    },
  });
}

describe('GET /admin/api/users/[id]/referrals', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
    mockedGetUserFromAuth.mockResolvedValue({
      user: defineTestUser({ is_admin: true }),
      authFailedResponse: null,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('enforces admin auth before any database query', async () => {
    const denied = NextResponse.json(
      { success: false as const, error: 'Unauthorized' },
      { status: 401 }
    );
    mockedGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse: denied });
    const selectSpy = jest.spyOn(readDb, 'select');

    const response = await request('oauth/user-denied');

    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({ adminOnly: true });
    expect(response).toBe(denied);
    expect(selectSpy).not.toHaveBeenCalled();
  });

  it('returns 404 when the target user does not exist', async () => {
    const response = await request('oauth/missing-user');

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'User not found' });
  });

  it('returns a null code without writing when the user has no referral code', async () => {
    const user = await insertTestUser({ id: 'oauth/read-only-user' });
    const insertSpy = jest.spyOn(db, 'insert');
    const selectSpy = jest.spyOn(readDb, 'select');

    const response = await request(user.id);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      userId: user.id,
      code: null,
      referrers: [],
      referredUsers: [],
      nextCursor: null,
      hasMore: false,
    });
    expect(insertSpy).not.toHaveBeenCalled();
    expect(selectSpy).toHaveBeenCalledTimes(3);
    const rows = await db
      .select()
      .from(referral_codes)
      .where(eq(referral_codes.kilo_user_id, user.id));
    expect(rows).toHaveLength(0);
  });

  it('returns codes, referrers, and referred users without credential columns', async () => {
    const target = await insertTestUser({
      id: 'oauth/target-user',
      created_at: '2024-01-01T00:00:00.000Z',
      microdollars_used: 123456,
    });
    const referrer = await insertTestUser({
      id: 'oauth/referrer-user',
      created_at: '2023-01-01T00:00:00.000Z',
    });
    const referred = await insertTestUser({
      id: 'oauth/referred-user',
      created_at: '2024-06-01T00:00:00.000Z',
    });
    await db.insert(referral_codes).values({
      kilo_user_id: target.id,
      code: 'TARGET-CODE',
      max_redemptions: 5,
    });
    await db.insert(referral_code_usages).values([
      {
        referring_kilo_user_id: referrer.id,
        redeeming_kilo_user_id: target.id,
        code: 'REFERRER-CODE',
        created_at: '2024-02-01T00:00:00.000Z',
        paid_at: '2024-02-02T00:00:00.000Z',
        amount_usd: 10,
      },
      {
        referring_kilo_user_id: target.id,
        redeeming_kilo_user_id: referred.id,
        code: 'TARGET-CODE',
        created_at: '2024-07-01T00:00:00.000Z',
        paid_at: '2024-07-02T00:00:00.000Z',
        amount_usd: 25,
      },
    ]);

    const response = await request(target.id);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      userId: target.id,
      code: { code: 'TARGET-CODE', maxRedemptions: 5 },
      referrers: [
        {
          id: referrer.id,
          email: referrer.google_user_email,
          name: referrer.google_user_name,
          created_at: '2024-02-01 00:00:00+00',
          google_user_image_url: referrer.google_user_image_url,
          paid_at: '2024-02-02 00:00:00+00',
          amount_usd: 10,
        },
      ],
      referredUsers: [
        {
          id: referred.id,
          email: referred.google_user_email,
          name: referred.google_user_name,
          created_at: '2024-06-01 00:00:00+00',
          google_user_image_url: referred.google_user_image_url,
          paid_at: '2024-07-02 00:00:00+00',
          amount_usd: 25,
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    expect(JSON.stringify(body)).not.toContain('api_token_pepper');
    expect(JSON.stringify(body)).not.toContain('web_session_pepper');
    expect(JSON.stringify(body)).not.toContain('app_store_account_token');
  });

  it('paginates referred users with a deterministic keyset cursor', async () => {
    const target = await insertTestUser({
      id: 'oauth/paginated-target',
      created_at: '2024-01-01T00:00:00.000Z',
    });
    const referred = await Promise.all(
      [1, 2, 3, 4].map(index =>
        insertTestUser({
          id: `oauth/paginated-referred-${index}`,
          created_at: `2024-0${index}-01T00:00:00.000Z`,
        })
      )
    );
    await db.insert(referral_code_usages).values(
      referred.map((user, index) => ({
        referring_kilo_user_id: target.id,
        redeeming_kilo_user_id: user.id,
        code: 'TARGET-CODE',
        created_at: `2024-0${index + 1}-01T00:00:00.000Z`,
        paid_at: `2024-0${index + 2}-01T00:00:00.000Z`,
        amount_usd: (index + 1) * 10,
      }))
    );

    const originalSelect = readDb.select.bind(readDb) as unknown as (
      ...selectArgs: unknown[]
    ) => object;
    const limitArgs: unknown[][] = [];
    jest.spyOn(readDb, 'select').mockImplementation(((...args: unknown[]) => {
      const builder = originalSelect(...args);
      return wrapQueryBuilder(
        builder,
        () => {},
        () => {},
        (prop, methodArgs) => {
          if (prop === 'limit') limitArgs.push(methodArgs);
        }
      );
    }) as unknown as typeof readDb.select);

    const first = await request(target.id, '?limit=2');
    expect(first.status).toBe(200);
    expect(limitArgs).toContainEqual([3]);
    const firstBody = await first.json();
    expect(firstBody.hasMore).toBe(true);
    expect(typeof firstBody.nextCursor).toBe('string');
    expect(firstBody.referredUsers.map((user: { id: string }) => user.id)).toEqual([
      referred[3]!.id,
      referred[2]!.id,
    ]);
    expect(firstBody.referredUsers.map((user: { created_at: string }) => user.created_at)).toEqual([
      '2024-04-01 00:00:00+00',
      '2024-03-01 00:00:00+00',
    ]);

    const second = await request(
      target.id,
      `?limit=2&cursor=${encodeURIComponent(firstBody.nextCursor)}`
    );
    expect(second.status).toBe(200);
    const secondBody = await second.json();
    expect(secondBody.hasMore).toBe(false);
    expect(secondBody.nextCursor).toBeNull();
    expect(secondBody.referredUsers.map((user: { id: string }) => user.id)).toEqual([
      referred[1]!.id,
      referred[0]!.id,
    ]);
    expect(secondBody.referredUsers.map((user: { created_at: string }) => user.created_at)).toEqual(
      ['2024-02-01 00:00:00+00', '2024-01-01 00:00:00+00']
    );

    const third = await request(
      target.id,
      `?limit=2&cursor=${encodeURIComponent(secondBody.nextCursor ?? '')}`
    );
    expect(third.status).toBe(400);
  });

  it('rejects invalid limit and malformed cursor values before querying', async () => {
    const target = await insertTestUser({ id: 'oauth/invalid-pagination-user' });
    const selectSpy = jest.spyOn(readDb, 'select');

    for (const query of [
      '?limit=0',
      '?limit=101',
      '?limit=abc',
      '?limit=1.5',
      '?cursor=not-a-cursor',
      '?cursor=abc',
      `?cursor=${Buffer.from('{"createdAt":"2024-01-01","id":"not-a-uuid"}').toString(
        'base64url'
      )}`,
      `?cursor=${Buffer.from(
        '{"createdAt":"1","id":"00000000-0000-4000-8000-000000000001"}'
      ).toString('base64url')}`,
      `?cursor=${Buffer.from(
        '{"createdAt":"foo 1","id":"00000000-0000-4000-8000-000000000001"}'
      ).toString('base64url')}`,
      `?cursor=${Buffer.from(
        '{"createdAt":"2024-01-01T00:00:00","id":"00000000-0000-4000-8000-000000000001"}'
      ).toString('base64url')}`,
      `?cursor=${Buffer.from(
        '{"createdAt":"2024-02-30T00:00:00Z","id":"00000000-0000-4000-8000-000000000001"}'
      ).toString('base64url')}`,
      `?cursor=${Buffer.from(
        '{"createdAt":"2024-01-01T25:00:00Z","id":"00000000-0000-4000-8000-000000000001"}'
      ).toString('base64url')}`,
    ]) {
      const response = await request(target.id, query);
      expect(response.status).toBe(400);
    }
    expect(selectSpy).not.toHaveBeenCalled();
  });

  it('reads from readDb in a single concurrent wave and never touches the primary db', async () => {
    const target = await insertTestUser({ id: 'oauth/wave-user' });
    const originalSelect = readDb.select.bind(readDb) as unknown as (
      ...selectArgs: unknown[]
    ) => object;
    let active = 0;
    let maxActive = 0;
    jest.spyOn(readDb, 'select').mockImplementation(((...args: unknown[]) => {
      const builder = originalSelect(...args);
      return wrapQueryBuilder(
        builder,
        () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
        },
        () => {
          active -= 1;
        }
      );
    }) as unknown as typeof readDb.select);
    const primarySelectSpy = jest.spyOn(db, 'select');
    const primaryInsertSpy = jest.spyOn(db, 'insert');

    const response = await request(target.id);

    expect(response.status).toBe(200);
    expect(maxActive).toBe(3);
    expect(primarySelectSpy).not.toHaveBeenCalled();
    expect(primaryInsertSpy).not.toHaveBeenCalled();
  });
});
