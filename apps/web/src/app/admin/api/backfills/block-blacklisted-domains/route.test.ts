import '@/tests/setup/mock-device-session-realtime';
import { NextResponse } from 'next/server';
import { blacklisted_domains } from '@kilocode/db/schema';
import { cleanupDbForTest, db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { closeBlockedAccounts } from '@/lib/auth/device-session-realtime';
import { GET, POST } from './route';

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

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));

describe('GET /admin/api/backfills/block-blacklisted-domains', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs both queries on the read replica and none on the primary database', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const domain = 'backfill-read.example.com';
    await db.insert(blacklisted_domains).values({ domain });
    await insertTestUser({ google_user_email: `user@${domain}`, email_domain: domain });
    jest.mocked(getUserFromAuth).mockResolvedValue({ user: admin, authFailedResponse: null });
    const originalSelect = readDb.select.bind(readDb);
    const replicaSelect = jest.spyOn(readDb, 'select').mockImplementation(originalSelect);
    const primarySelect = jest.spyOn(db, 'select');

    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ unblocked: 1 });
    expect(primarySelect).not.toHaveBeenCalled();
    expect(replicaSelect).toHaveBeenCalledTimes(2);
  });

  it('returns zero unblocked users without scanning users when the blacklist is empty', async () => {
    const admin = await insertTestUser({ is_admin: true });
    jest.mocked(getUserFromAuth).mockResolvedValue({ user: admin, authFailedResponse: null });
    const originalSelect = readDb.select.bind(readDb);
    const replicaSelect = jest.spyOn(readDb, 'select').mockImplementation(originalSelect);
    const primarySelect = jest.spyOn(db, 'select');

    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ unblocked: 0 });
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
});

it('returns each receiver total separately from the committed block count', async () => {
  const admin = await insertTestUser({ is_admin: true });
  const domain = 'backfill.example.com';
  await db.insert(blacklisted_domains).values({ domain });
  await insertTestUser({ google_user_email: `user-1@${domain}`, email_domain: domain });
  jest.mocked(getUserFromAuth).mockResolvedValue({ user: admin, authFailedResponse: null });
  jest
    .mocked(closeBlockedAccounts)
    .mockResolvedValueOnce({ 'session-ingest': 0, 'event-service': 1 });

  const response = await POST(
    new Request('http://localhost/admin/api/backfills/block-blacklisted-domains', {
      method: 'POST',
    })
  );

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({
    processed: 1,
    remaining: false,
    unconfirmedClosures: { 'session-ingest': 0, 'event-service': 1 },
  });
});
