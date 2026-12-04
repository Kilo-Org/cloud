jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@/lib/notifications', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/notifications'),
  generateUserNotifications: jest.fn(),
}));

import { NextRequest, NextResponse } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { failureResult } from '@kilocode/web-shared/lib/maybe-result';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { generateUserNotifications } from '@/lib/notifications';
import { GET } from './route';

const auth = jest.mocked(getUserFromAuth);
const generate = jest.mocked(generateUserNotifications);

const request = () => new NextRequest('http://localhost/api/users/notifications');

afterEach(() => {
  jest.clearAllMocks();
});

it('returns a reauthenticate notification when authentication fails', async () => {
  jest.useFakeTimers({ now: new Date('2026-11-25T23:59:00Z') });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  auth.mockResolvedValue({
    user: null,
    authFailedResponse: NextResponse.json(failureResult('Invalid API token'), { status: 401 }),
    credentialsRejected: true,
  });

  const response = await GET(request());
  jest.useRealTimers();

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    notifications: [
      {
        id: 'reauthenticate-2026-11-25',
        title: 'Authentication failed',
        message: 'Please reauthenticate to Kilo.',
      },
    ],
  });
  expect(generate).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith(
    '[notifications] returning reauthenticate notification after auth failure',
    { credentialsRejected: true, userAgent: null }
  );
  warn.mockRestore();
});

it('passes through authorization refusals', async () => {
  auth.mockResolvedValue({
    user: null,
    authFailedResponse: NextResponse.json(failureResult('Access denied (R1)'), { status: 403 }),
    authorizationRefused: true,
  });

  const response = await GET(request());

  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ success: false, error: 'Access denied (R1)' });
});

it.each<[string, number, string, string | null, Record<string, unknown>]>([
  [
    'its rejected-cookie 401',
    401,
    'Reauthentication required',
    null,
    { credentialsRejected: true },
  ],
  [
    'its unchecked 503 with Retry-After',
    503,
    'Session check unavailable',
    '60',
    { sessionCheckUnavailable: { retryAfterSeconds: 60 } },
  ],
])(
  'passes through a selected UTS browser session refusal: %s',
  async (_label, status, error, retryAfter, fields) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const refused = NextResponse.json(failureResult(error), {
      status,
      headers: {
        'cache-control': 'no-store',
        ...(retryAfter !== null && { 'retry-after': retryAfter }),
      },
    });
    auth.mockResolvedValue({
      user: null,
      authFailedResponse: refused,
      utsBrowserRefusal: true,
      ...fields,
    } as never);

    const response = await GET(request());

    expect(response).toBe(refused);
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBe(retryAfter);
    expect(await response.json()).toEqual({ success: false, error });
    expect(generate).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  }
);

it('returns the user notifications when authenticated', async () => {
  const user = defineTestUser();
  auth.mockResolvedValue({ user, authFailedResponse: null });
  const notification = { id: 'example', title: 'Example', message: 'Hello' };
  generate.mockResolvedValue([notification]);

  const response = await GET(request());

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ notifications: [notification] });
  expect(generate).toHaveBeenCalledWith(user, { isLegacyExtension: false, organizationId: null });
});

it('passes the organization header through to the notification generators', async () => {
  const user = defineTestUser();
  auth.mockResolvedValue({ user, authFailedResponse: null });
  generate.mockResolvedValue([]);

  await GET(
    new NextRequest('http://localhost/api/users/notifications', {
      headers: { 'X-KiloCode-OrganizationId': 'org-1' },
    })
  );

  expect(generate).toHaveBeenCalledWith(user, {
    isLegacyExtension: false,
    organizationId: 'org-1',
  });
});
