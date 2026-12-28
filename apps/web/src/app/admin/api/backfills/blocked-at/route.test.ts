import { NextResponse } from 'next/server';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/drizzle');
  const snapshot: Record<PropertyKey, unknown> = {};
  const seen = new Set<PropertyKey>();
  for (
    let current: object | null = actual.readDb;
    current && current !== Object.prototype;
    current = Object.getPrototypeOf(current)
  ) {
    for (const key of Reflect.ownKeys(current)) {
      if (seen.has(key)) continue;
      seen.add(key);
      const value = Reflect.get(actual.readDb, key, actual.readDb);
      snapshot[key] = typeof value === 'function' ? value.bind(actual.readDb) : value;
    }
  }
  const readDb = new Proxy(snapshot, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      const value = Reflect.get(actual.readDb, prop, actual.readDb);
      return typeof value === 'function' ? value.bind(actual.readDb) : value;
    },
  });
  return { ...actual, readDb };
});

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));

beforeEach(async () => {
  await cleanupDbForTest();
  jest.clearAllMocks();
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: defineTestUser({ is_admin: true }),
    authFailedResponse: null,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('queries the read replica for the missing blocked_at count and not the primary database', async () => {
  await insertTestUser({ blocked_reason: 'manual' });
  await insertTestUser({
    blocked_reason: 'manual',
    blocked_at: '2026-01-15T12:00:00.000Z',
  });
  await insertTestUser();

  const replicaSelect = jest.spyOn(readDb, 'select');
  const primarySelect = jest.spyOn(db, 'select');

  const response = await GET();

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ missing: 1 });
  expect(primarySelect).not.toHaveBeenCalled();
  expect(replicaSelect).toHaveBeenCalledTimes(1);
});

it('returns the auth failure response before querying any database pool', async () => {
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: null,
    authFailedResponse: NextResponse.json(
      { success: false as const, error: 'Unauthorized' },
      { status: 401 }
    ),
  });
  const primarySelect = jest.spyOn(db, 'select');
  const replicaSelect = jest.spyOn(readDb, 'select');

  const response = await GET();

  expect(response.status).toBe(401);
  expect(primarySelect).not.toHaveBeenCalled();
  expect(replicaSelect).not.toHaveBeenCalled();
});
