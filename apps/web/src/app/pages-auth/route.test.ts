import { createHash } from 'node:crypto';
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

function parseFormPost(html: string): {
  action: string;
  code: string;
  state: string;
  script: string;
} {
  const actionMatch = /<form[^>]*method="POST"[^>]*action="([^"]+)"/.exec(html);
  const codeMatch = /<input[^>]*type="hidden"[^>]*name="code"[^>]*value="([^"]+)"/.exec(html);
  const stateMatch = /<input[^>]*type="hidden"[^>]*name="state"[^>]*value="([^"]+)"/.exec(html);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  return {
    action: actionMatch?.[1] ?? '',
    code: codeMatch?.[1] ?? '',
    state: stateMatch?.[1] ?? '',
    script: scriptMatch?.[1] ?? '',
  };
}

describe('GET /pages-auth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetUser.mockResolvedValue({ user: { id: 'user-1' } } as never);
    mockedUserOrRedirect.mockImplementation(async auth => auth.user as never);
  });

  afterEach(() => jest.restoreAllMocks());

  test.each([
    ['pages', 'https://pages.kiloapps.io'],
    [PAGES_DEV, 'https://pages-dev.kiloapps.io'],
  ])(
    'sends a signed-in person to the fixed callback via form_post with a code for %s',
    async (audience, expectedOrigin) => {
      const response = await enter(queryOf(audience, STATE));

      expect(mockedGetUser).toHaveBeenCalledWith({ DANGEROUS_allowBlockedUsers: true });
      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
      expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('referrer-policy')).toBe('strict-origin');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('server-timing')).toMatch(
        /^auth;dur=\d+, code;dur=\d+, total;dur=\d+$/
      );

      const html = await response.text();
      const { action, code, state, script } = parseFormPost(html);
      const actionUrl = new URL(action);
      expect(actionUrl.origin).toBe(expectedOrigin);
      expect(actionUrl.pathname).toBe('/api/auth/kilo/callback');
      expect(actionUrl.search).toBe('');
      expect(state).toBe(STATE);
      expect(html).toContain('<noscript><button type="submit">Continue</button></noscript>');
      expect(html).toContain('<svg class="mark"');

      const expectedHash = createHash('sha256').update(script).digest('base64');
      const csp = response.headers.get('content-security-policy') ?? '';
      expect(csp).toContain(`script-src 'sha256-${expectedHash}'`);
      expect(csp).toContain(`form-action ${expectedOrigin}`);
      expect(csp).toContain("frame-ancestors 'none'");

      expect(await verifyPagesAuthCode(code)).toEqual({
        userId: 'user-1',
        audience,
        state: STATE,
        challenge: CHALLENGE,
      });
    }
  );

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
    expect(response.status).toBe(200);

    const signInUrl = mockedUserOrRedirect.mock.calls[0]?.[1] ?? '';
    const callbackPath = new URL(signInUrl, 'http://localhost:3000').searchParams.get(
      'callbackPath'
    );
    expect(new URL(callbackPath ?? '', 'http://localhost:3000').searchParams.get('challenge')).toBe(
      challenge
    );

    const { code } = parseFormPost(await response.text());
    expect(await verifyPagesAuthCode(code)).toEqual({
      userId: 'user-1',
      audience: PAGES_DEV,
      state: STATE,
      challenge,
    });
  });

  test('carries the browser session SSO provenance into the code', async () => {
    mockedGetUser.mockResolvedValue({
      user: { id: 'user-1' },
      ssoSourceOrganizationId: 'org-source',
      browserSessionSsoOrganization: 'workos-org',
    } as never);

    const response = await enter(queryOf(PAGES_DEV, STATE));

    const { code } = parseFormPost(await response.text());
    expect(await verifyPagesAuthCode(code)).toEqual({
      userId: 'user-1',
      audience: PAGES_DEV,
      state: STATE,
      challenge: CHALLENGE,
      ssoSourceOrganizationId: 'org-source',
      browserSessionSsoOrganization: 'workos-org',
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
    ['an unknown Pages deployment', queryOf('pages-staging', STATE)],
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
