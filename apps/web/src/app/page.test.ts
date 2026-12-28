import { redirect } from 'next/navigation';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import Home from './page';

jest.mock('next/navigation', () => ({
  redirect: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  throwIfSessionCheckUnavailable: jest.fn(),
}));

jest.mock('@/lib/user/profile-redirect-path', () => ({
  getProfileRedirectPath: jest.fn(),
}));

const mockedRedirect = jest.mocked(redirect);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);

beforeEach(() => {
  jest.clearAllMocks();
  // Next's `redirect` ends the render by throwing; the mock must not fall through.
  mockedRedirect.mockImplementation(() => {
    throw new Error('NEXT_REDIRECT');
  });
  mockedGetUserFromAuth.mockResolvedValue({ user: null } as never);
});

async function redirectTarget(query: Record<string, string | string[]>): Promise<string> {
  await expect(Home({ searchParams: Promise.resolve(query) })).rejects.toThrow('NEXT_REDIRECT');
  expect(mockedRedirect).toHaveBeenCalledTimes(1);
  return String(mockedRedirect.mock.calls[0]?.[0]);
}

describe('Home unauthenticated redirect', () => {
  test('keeps a local sign-out marker on the way to sign in', async () => {
    await expect(redirectTarget({ signout_scope: 'local' })).resolves.toBe(
      '/users/sign_in?signout_scope=local'
    );
  });

  test('uses the plain sign-in page without a local sign-out marker', async () => {
    await expect(redirectTarget({})).resolves.toBe('/users/sign_in');
  });

  test('reads the first value of a repeated marker', async () => {
    await expect(redirectTarget({ signout_scope: ['local', 'other'] })).resolves.toBe(
      '/users/sign_in?signout_scope=local'
    );
  });
});
