import { NextRequest, NextResponse } from 'next/server';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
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

function request(query: string) {
  return GET(new NextRequest(`https://kilo.ai/admin/api/users/search${query}`));
}

describe('GET /admin/api/users/search', () => {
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

    const response = await request('?search=alice');

    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({ adminOnly: true });
    expect(response).toBe(denied);
    expect(selectSpy).not.toHaveBeenCalled();
  });

  it('returns no users and skips the database for a missing or blank search', async () => {
    const selectSpy = jest.spyOn(readDb, 'select');

    const missing = await request('');
    const blank = await request('?search=%20%20');

    expect(missing.status).toBe(200);
    await expect(missing.json()).resolves.toEqual({ users: [] });
    expect(blank.status).toBe(200);
    await expect(blank.json()).resolves.toEqual({ users: [] });
    expect(selectSpy).not.toHaveBeenCalled();
  });

  it('reads only the minimal fields from readDb in a single select', async () => {
    const target = await insertTestUser({
      id: 'oauth/search-target',
      google_user_email: 'alice@example.com',
      google_user_name: 'Alice Example',
    });
    const readSelectSpy = jest.spyOn(readDb, 'select');
    const primarySelectSpy = jest.spyOn(db, 'select');

    const response = await request('?search=alice');

    expect(response.status).toBe(200);
    const body = (await response.json()) as { users: Record<string, unknown>[] };
    expect(body).toEqual({
      users: [
        {
          id: target.id,
          google_user_email: target.google_user_email,
          google_user_name: target.google_user_name,
        },
      ],
    });
    expect(Object.keys(body.users[0]!).sort()).toEqual([
      'google_user_email',
      'google_user_name',
      'id',
    ]);
    expect(readSelectSpy).toHaveBeenCalledTimes(1);
    expect(primarySelectSpy).not.toHaveBeenCalled();
  });

  it('matches exact arbitrary text user IDs including oauth/ IDs', async () => {
    const target = await insertTestUser({
      id: 'oauth/user/with-slashes',
      google_user_email: 'other@example.com',
      google_user_name: 'Other User',
    });

    const response = await request(`?search=${encodeURIComponent(target.id)}`);

    expect(response.status).toBe(200);
    const body = (await response.json()) as { users: { id: string }[] };
    expect(body.users.map(user => user.id)).toEqual([target.id]);
  });

  it('escapes ILIKE wildcards so search text matches literally', async () => {
    await insertTestUser({ google_user_email: 'alice@example.com', google_user_name: 'Alice' });
    await insertTestUser({ google_user_email: 'bob@example.com', google_user_name: 'Bob' });

    const percent = await request('?search=%25');
    const underscore = await request('?search=_');

    await expect(percent.json()).resolves.toEqual({ users: [] });
    await expect(underscore.json()).resolves.toEqual({ users: [] });
  });

  it('clamps limit and defaults non-finite limits', async () => {
    await insertTestUser({
      google_user_email: 'alice1@example.com',
      google_user_name: 'Alice One',
    });
    await insertTestUser({
      google_user_email: 'alice2@example.com',
      google_user_name: 'Alice Two',
    });
    await insertTestUser({
      google_user_email: 'alice3@example.com',
      google_user_name: 'Alice Three',
    });

    const clampedLow = await request('?search=alice&limit=0');
    const clampedInvalid = await request('?search=alice&limit=not-a-number');

    const lowBody = (await clampedLow.json()) as { users: unknown[] };
    const invalidBody = (await clampedInvalid.json()) as { users: unknown[] };
    expect(lowBody.users).toHaveLength(1);
    expect(invalidBody.users).toHaveLength(3);
  });
});
