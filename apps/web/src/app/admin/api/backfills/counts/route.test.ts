import { NextResponse } from 'next/server';
import { createDeletionInProgressBlockedReason } from '@kilocode/db/user-soft-delete';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));

beforeEach(async () => {
  jest.clearAllMocks();
  await cleanupDbForTest();
  jest.mocked(getUserFromAuth).mockResolvedValue({
    user: defineTestUser({ is_admin: true }),
    authFailedResponse: null,
  });
});

it('requires admin authorization', async () => {
  const denied = NextResponse.json(
    { success: false as const, error: 'Unauthorized' },
    { status: 403 }
  );
  jest.mocked(getUserFromAuth).mockResolvedValue({ user: null, authFailedResponse: denied });

  expect(await GET()).toBe(denied);
  expect(getUserFromAuth).toHaveBeenCalledWith({ adminOnly: true });
});

it('returns all five missing backfill counts in one response', async () => {
  await insertTestUser();
  await insertTestUser({
    normalized_email: 'filled@example.com',
    email_domain: 'example.com',
    blocked_reason: createDeletionInProgressBlockedReason(),
    blocked_at: '2026-01-01T00:00:00.000Z',
    api_token_pepper: 'pepper',
    openrouter_upstream_safety_identifier: 'upstream',
    openrouter_downstream_safety_identifier: 'downstream',
    vercel_downstream_safety_identifier: 'vercel',
  });

  const response = await GET();

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({
    'normalized-email': 1,
    'email-domain': 1,
    'blocked-at': 0,
    'blocked-user-pepper': 0,
    'safety-identifiers': 1,
  });
});
