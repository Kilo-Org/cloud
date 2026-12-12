import { redirect } from 'next/navigation';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { utsBrowserSessionEnvironment } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { getAuthPageProps } from './auth-page-wrapper';

jest.mock('next/navigation', () => ({
  redirect: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session-config'
  ),
  utsBrowserSessionEnvironment: jest.fn(),
}));

const mockedRedirect = jest.mocked(redirect);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedUtsEnvironment = jest.mocked(utsBrowserSessionEnvironment);

beforeEach(() => {
  // Every case starts with the UTS flag off; a case that needs it on sets its own environment.
  mockedUtsEnvironment.mockReturnValue(null);
});

type AuthResponse = Awaited<ReturnType<typeof getUserFromAuth>>;

function signedInAs(email: string | null, id = 'kilo-user-b') {
  mockedGetUserFromAuth.mockResolvedValue({
    user: email === null ? null : { id, google_user_email: email },
  } as unknown as AuthResponse);
}

describe('getAuthPageProps SSO account mismatch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not redirect and reports the mismatch when the device sign-in expected email differs', async () => {
    signedInAs('b@example.com');

    const result = await getAuthPageProps(
      Promise.resolve({
        sso: 'true',
        email: 'a@example.com',
        callbackPath: '/device-auth?code=ABC&app=1',
      })
    );

    expect(mockedRedirect).not.toHaveBeenCalled();
    expect(result.accountMismatch).toEqual({
      expectedEmail: 'a@example.com',
      signedInEmail: 'b@example.com',
      currentUserId: 'kilo-user-b',
    });
  });

  it('redirects when the signed-in address matches the requested email exactly', async () => {
    signedInAs('a@example.com');

    await getAuthPageProps(Promise.resolve({ sso: 'true', email: 'a@example.com' }));

    expect(mockedRedirect).toHaveBeenCalledWith(
      '/users/after-sign-in?sso=true&email=a%40example.com'
    );
    expect(mockedRedirect).toHaveBeenCalledTimes(1);
  });

  it('treats a differently-cased or padded address as a match', async () => {
    signedInAs('b@example.com');

    await getAuthPageProps(Promise.resolve({ sso: 'true', email: ' B@Example.com ' }));

    expect(mockedRedirect).toHaveBeenCalledTimes(1);
    expect(mockedRedirect.mock.calls[0]?.[0]).toContain('/users/after-sign-in?');
  });

  it('redirects when the SSO request carries an empty email', async () => {
    signedInAs('b@example.com');

    await getAuthPageProps(Promise.resolve({ sso: 'true', email: '' }));

    expect(mockedRedirect).toHaveBeenCalledWith('/users/after-sign-in?sso=true&email=');
  });

  it('does not throw on a repeated email and compares its first value', async () => {
    signedInAs('b@example.com');

    const result = await getAuthPageProps(
      Promise.resolve({ sso: 'true', email: ['a@example.com', 'b@example.com'] })
    );

    expect(mockedRedirect).not.toHaveBeenCalled();
    expect(result.accountMismatch).toEqual({
      expectedEmail: 'a@example.com',
      signedInEmail: 'b@example.com',
      currentUserId: 'kilo-user-b',
    });
  });

  it('collapses a repeated key to a single value for the rendered page', async () => {
    signedInAs(null);

    const result = await getAuthPageProps(
      Promise.resolve({ email: ['a@example.com', 'b@example.com'] })
    );

    expect(result.params.email).toBe('a@example.com');
  });

  it('redirects when the SSO request carries no email parameter', async () => {
    signedInAs('b@example.com');

    await getAuthPageProps(Promise.resolve({ sso: 'true' }));

    expect(mockedRedirect).toHaveBeenCalledWith('/users/after-sign-in?sso=true');
  });

  it('redirects a non-SSO prefilled email without comparing it', async () => {
    signedInAs('b@example.com');

    await getAuthPageProps(Promise.resolve({ email: 'a@example.com' }));

    expect(mockedRedirect).toHaveBeenCalledWith('/users/after-sign-in?email=a%40example.com');
  });

  it('does not compare or redirect a signed-out visitor', async () => {
    signedInAs(null);

    const result = await getAuthPageProps(Promise.resolve({ sso: 'true', email: 'a@example.com' }));

    expect(mockedRedirect).not.toHaveBeenCalled();
    expect(result.accountMismatch).toBeUndefined();
  });
});

describe('getAuthPageProps treats the retired query notice by the UTS flag', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function heldByUts(email: string) {
    mockedGetUserFromAuth.mockResolvedValue({
      user: { google_user_email: email },
      browserSessionFamily: 'uts',
    } as unknown as AuthResponse);
  }

  it('does not bypass a UTS session redirect for the retired error query', async () => {
    heldByUts('b@example.com');

    await getAuthPageProps(Promise.resolve({ error: 'SIGN-OUT-REQUIRED' }));

    expect(mockedRedirect).toHaveBeenCalledWith('/users/after-sign-in?error=SIGN-OUT-REQUIRED');
  });

  it('still redirects a browser a UTS session holds for any other visit', async () => {
    heldByUts('b@example.com');

    await getAuthPageProps(Promise.resolve({ error: 'BLOCKED' }));

    expect(mockedRedirect).toHaveBeenCalledWith('/users/after-sign-in?error=BLOCKED');
  });

  it('keeps the redirect of a NextAuth session, as with UTS browser sessions off', async () => {
    signedInAs('b@example.com');

    await getAuthPageProps(Promise.resolve({ error: 'SIGN-OUT-REQUIRED' }));

    expect(mockedRedirect).toHaveBeenCalledWith('/users/after-sign-in?error=SIGN-OUT-REQUIRED');
  });

  it('keeps the legacy SIGN-OUT-REQUIRED error with the UTS flag off', async () => {
    signedInAs(null);

    const result = await getAuthPageProps(Promise.resolve({ error: 'SIGN-OUT-REQUIRED' }));

    expect(result.error).toBe('SIGN-OUT-REQUIRED');
    expect(mockedRedirect).not.toHaveBeenCalled();
  });

  it('still suppresses the retired error with the UTS flag on', async () => {
    signedInAs(null);
    mockedUtsEnvironment.mockReturnValue('development');

    const result = await getAuthPageProps(Promise.resolve({ error: 'SIGN-OUT-REQUIRED' }));

    expect(result.error).toBeUndefined();
    expect(mockedRedirect).not.toHaveBeenCalled();
  });

  it('keeps every other error in both modes', async () => {
    signedInAs(null);

    const flagOff = await getAuthPageProps(Promise.resolve({ error: 'BLOCKED' }));
    mockedUtsEnvironment.mockReturnValue('production');
    const flagOn = await getAuthPageProps(Promise.resolve({ error: 'BLOCKED' }));

    expect(flagOff.error).toBe('BLOCKED');
    expect(flagOn.error).toBe('BLOCKED');
    expect(mockedRedirect).not.toHaveBeenCalled();
  });
});
