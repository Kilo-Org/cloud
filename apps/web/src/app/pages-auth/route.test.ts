import { NextRequest } from 'next/server';
import {
  getUserFromSessionForCredentialIssuance,
  userOrRedirect,
} from '@kilocode/web-shared/lib/user/server';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { verifyPagesAuthCode } from '@/lib/pages-auth/pages-auth-code';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
  userOrRedirect: jest.fn(),
}));

const mockedGetUser = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockedUserOrRedirect = jest.mocked(userOrRedirect);

const PAGES_DEV = 'pages-dev';
const STATE = 'S'.repeat(43);
const CHALLENGE = 'C'.repeat(43);

function enter(query: string) {
  return GET(new NextRequest(`http://localhost:3000/pages-auth${query}`));
}
const queryOf = (audience: string, state: string) =>
  `?${new URLSearchParams({ audience, state, challenge: CHALLENGE }).toString()}`;

describe('GET /pages-auth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUser.mockResolvedValue({
      user: { id: 'user-1' },
      authFailedResponse: null,
    } as never);
    mockedUserOrRedirect.mockResolvedValue({ id: 'user-1' } as never);
  });

  afterEach(() => jest.restoreAllMocks());

  test('sends a signed-in person to the fixed callback with a code for them', async () => {
    const response = await enter(queryOf(PAGES_DEV, STATE));

    expect(response.status).toBe(303);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');

    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe('https://pages-dev.kiloapps.io');
    expect(location.pathname).toBe('/api/auth/kilo/callback');
    expect([...location.searchParams.keys()].sort()).toEqual(['code', 'state']);
    expect(location.searchParams.get('state')).toBe(STATE);
    expect(await verifyPagesAuthCode(location.searchParams.get('code'))).toEqual({
      userId: 'user-1',
      audience: PAGES_DEV,
      state: STATE,
      challenge: CHALLENGE,
    });
  });

  test('sign-in is asked to come back to the same link', async () => {
    await enter(queryOf(PAGES_DEV, STATE));

    const signInUrl = mockedUserOrRedirect.mock.calls[0]?.[1] ?? '';
    const callbackPath = new URL(signInUrl, 'http://localhost:3000').searchParams.get(
      'callbackPath'
    );
    expect(signInUrl.startsWith('/users/sign_in?callbackPath=')).toBe(true);
    expect(callbackPath).toBe(`/pages-auth${queryOf(PAGES_DEV, STATE)}`);
    // Sign-in drops a callback path it does not recognize.
    expect(isValidCallbackPath(callbackPath ?? '')).toBe(true);
  });

  test('a challenge survives the sign-in round trip into the code', async () => {
    const challenge = 'C'.repeat(43);
    const query = `?${new URLSearchParams({
      audience: PAGES_DEV,
      state: STATE,
      challenge,
    }).toString()}`;

    const response = await enter(query);
    expect(response.status).toBe(303);

    const signInUrl = mockedUserOrRedirect.mock.calls[0]?.[1] ?? '';
    const callbackPath = new URL(signInUrl, 'http://localhost:3000').searchParams.get(
      'callbackPath'
    );
    expect(new URL(callbackPath ?? '', 'http://localhost:3000').searchParams.get('challenge')).toBe(
      challenge
    );

    const location = new URL(response.headers.get('location') ?? '');
    expect(await verifyPagesAuthCode(location.searchParams.get('code'))).toEqual({
      userId: 'user-1',
      audience: PAGES_DEV,
      state: STATE,
      challenge,
    });
  });

  test('embeds the WorkOS organization a UTS browser session verified', async () => {
    mockedGetUser.mockResolvedValueOnce({
      user: { id: 'user-1' },
      authFailedResponse: null,
      browserSessionFamily: 'uts',
      browserSessionSsoOrganization: 'org_workos_1',
      ssoSourceOrganizationId: 'source-kilo-1',
    } as never);

    const response = await enter(queryOf(PAGES_DEV, STATE));
    const location = new URL(response.headers.get('location') ?? '');
    expect(await verifyPagesAuthCode(location.searchParams.get('code'))).toEqual({
      userId: 'user-1',
      audience: PAGES_DEV,
      state: STATE,
      challenge: CHALLENGE,
      ssoWorkosOrganizationId: 'org_workos_1',
    });
  });

  test('embeds the source organization a legacy NextAuth session signed through', async () => {
    mockedGetUser.mockResolvedValueOnce({
      user: { id: 'user-1' },
      authFailedResponse: null,
      ssoSourceOrganizationId: 'source-kilo-1',
    } as never);

    const response = await enter(queryOf(PAGES_DEV, STATE));
    const location = new URL(response.headers.get('location') ?? '');
    expect(await verifyPagesAuthCode(location.searchParams.get('code'))).toEqual({
      userId: 'user-1',
      audience: PAGES_DEV,
      state: STATE,
      challenge: CHALLENGE,
      ssoSourceOrganizationId: 'source-kilo-1',
    });
  });

  test.each([
    ['a short challenge', 'C'.repeat(42)],
    ['a challenge with other characters', `${'C'.repeat(42)}/`],
  ])('refuses %s without asking anyone to sign in', async (_name, challenge) => {
    const response = await enter(
      `?${new URLSearchParams({ audience: PAGES_DEV, state: STATE, challenge }).toString()}`
    );

    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toContain('This sign-in link is not valid.');
    expect(mockedGetUser).not.toHaveBeenCalled();
  });

  test('refuses a repeated challenge without asking anyone to sign in', async () => {
    const challenge = 'C'.repeat(43);
    const params = new URLSearchParams({ audience: PAGES_DEV, state: STATE, challenge });
    const response = await enter(
      `?${params.toString()}&challenge=${encodeURIComponent(challenge)}`
    );

    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
    expect(mockedGetUser).not.toHaveBeenCalled();
  });

  test.each([
    ['no parameters', ''],
    ['no state', `?audience=${PAGES_DEV}`],
    ['no audience', `?state=${STATE}`],
    ['no challenge', `?${new URLSearchParams({ audience: PAGES_DEV, state: STATE }).toString()}`],
    ['an audience that is not a deployment', queryOf('kilo-api', STATE)],
    ['an origin instead of an audience', queryOf('https://pages-dev.kiloapps.io', STATE)],
    ['a different case', queryOf('PAGES-DEV', STATE)],
    ['the retired production deployment', queryOf('pages', STATE)],
    ['a short state', queryOf(PAGES_DEV, 'short')],
    ['a state with other characters', queryOf(PAGES_DEV, `${'S'.repeat(42)}/`)],
    ['a repeated state', `${queryOf(PAGES_DEV, STATE)}&state=${STATE}`],
    ['a repeated audience', `${queryOf(PAGES_DEV, STATE)}&audience=${PAGES_DEV}`],
  ])('refuses %s without asking anyone to sign in', async (_name, query) => {
    const response = await enter(query);

    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedGetUser).not.toHaveBeenCalled();
  });
});
