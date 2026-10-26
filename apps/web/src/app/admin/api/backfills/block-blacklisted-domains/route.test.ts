import '@/tests/setup/mock-device-session-realtime';
import { blacklisted_domains } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { closeBlockedAccounts } from '@/lib/auth/device-session-realtime';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));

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
