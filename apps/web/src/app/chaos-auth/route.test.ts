import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import {
  getUserFromSessionForCredentialIssuance,
  userOrRedirect,
} from '@kilocode/web-shared/lib/user/server';
import { isValidCallbackPath } from '@/lib/getSignInCallbackUrl';
import { createChaosAuthCode } from '@/lib/chaos-auth/chaos-auth-code';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
  userOrRedirect: jest.fn(),
}));

jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));

jest.mock('@/lib/chaos-auth/chaos-auth-code', () => {
  const actual = jest.requireActual('@/lib/chaos-auth/chaos-auth-code');
  return {
    ...actual,
    createChaosAuthCode: jest.fn(),
  };
});

const mockedGetUser = jest.mocked(getUserFromSessionForCredentialIssuance);
const mockedUserOrRedirect = jest.mocked(userOrRedirect);
const mockedCreateChaosAuthCode = jest.mocked(createChaosAuthCode);

const AUDIENCE = 'kilo-chaos';
const LOCAL_ORIGIN = 'http://localhost:3100';
const STATE = 'S'.repeat(43);
const CHALLENGE = 'C'.repeat(43);
const CODE = 'k'.repeat(43);

const ENV_KEYS = [
  'CHAOS_AUTH_CALLBACK_ORIGIN',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
] as const;
const ORIGINAL_ENV = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

function setEnv(overrides: Record<string, string | undefined> = {}) {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.CHAOS_AUTH_CALLBACK_ORIGIN = LOCAL_ORIGIN;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function restoreEnv() {
  for (const key of ENV_KEYS) {
    const value = ORIGINAL_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function enter(query = '') {
  return GET(new NextRequest(`http://localhost:3000/chaos-auth${query}`));
}

const queryOf = (audience = AUDIENCE, state = STATE, challenge = CHALLENGE) =>
  `?${new URLSearchParams({ audience, state, code_challenge: challenge }).toString()}`;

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

describe('GET /chaos-auth', () => {
  beforeEach(() => {
    setEnv();
    jest.clearAllMocks();
    mockedGetUser.mockResolvedValue({
      user: { id: 'user-1' },
      browserSessionFamily: 'uts',
    } as never);
    mockedUserOrRedirect.mockImplementation(async auth => auth.user as never);
    mockedCreateChaosAuthCode.mockResolvedValue(CODE);
  });

  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  test('sends an eligible UTS session to the fixed callback by form POST with a bound one-use code', async () => {
    const response = await enter(queryOf());

    expect(mockedGetUser).toHaveBeenCalledWith({ DANGEROUS_allowBlockedUsers: true });
    expect(mockedCreateChaosAuthCode).toHaveBeenCalledWith({
      userId: 'user-1',
      audience: AUDIENCE,
      state: STATE,
      codeChallenge: CHALLENGE,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('authorization')).toBeNull();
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
    expect(action).toBe('http://localhost:3100/api/auth/kilo/callback');
    expect(new URL(action).search).toBe('');
    expect(code).toBe(CODE);
    expect(state).toBe(STATE);
    expect(html).toContain('<noscript><button type="submit">Continue</button></noscript>');
    expect(html).toContain('<svg class="mark"');
    expect(html).not.toContain('Bearer');
    expect(html).not.toContain('access_token');

    const expectedHash = createHash('sha256').update(script).digest('base64');
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain(`script-src 'sha256-${expectedHash}'`);
    expect(csp).toContain(`form-action ${LOCAL_ORIGIN}`);
    expect(csp).toContain("frame-ancestors 'none'");
  });

  test('keeps the registered callback when extra query parameters are present', async () => {
    const response = await enter(
      `${queryOf()}&origin=${encodeURIComponent('https://evil.test')}&redirect_uri=${encodeURIComponent('https://evil.test/cb')}`
    );

    expect(response.status).toBe(200);
    const { action, state } = parseFormPost(await response.text());
    expect(action).toBe('http://localhost:3100/api/auth/kilo/callback');
    expect(state).toBe(STATE);
  });

  test('sign-in is asked to come back to the same link', async () => {
    await enter(queryOf());

    const signInUrl = mockedUserOrRedirect.mock.calls[0]?.[1] ?? '';
    const callbackPath = new URL(signInUrl, 'http://localhost:3000').searchParams.get(
      'callbackPath'
    );
    expect(signInUrl.startsWith('/users/sign_in?callbackPath=')).toBe(true);
    expect(callbackPath).toBe(`/chaos-auth${queryOf()}`);
    expect(isValidCallbackPath(callbackPath ?? '')).toBe(true);
  });

  test('a revoked UTS session is redirected to sign in and gets no code', async () => {
    mockedGetUser.mockResolvedValue({ user: null } as never);
    mockedUserOrRedirect.mockImplementationOnce(async (_auth, url) => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    });

    await expect(enter(queryOf())).rejects.toThrow(
      `NEXT_REDIRECT:/users/sign_in?callbackPath=${encodeURIComponent(`/chaos-auth${queryOf()}`)}`
    );
    expect(mockedCreateChaosAuthCode).not.toHaveBeenCalled();
  });

  test('a blocked account is left to the shared blocked-account redirect and gets no code', async () => {
    mockedUserOrRedirect.mockRejectedValueOnce(new Error('NEXT_REDIRECT:/account-blocked'));

    await expect(enter(queryOf())).rejects.toThrow('NEXT_REDIRECT:/account-blocked');
    expect(mockedCreateChaosAuthCode).not.toHaveBeenCalled();
  });

  test('an ineligible non-UTS browser session is sent to reconnect and gets no code', async () => {
    mockedGetUser.mockResolvedValue({
      user: { id: 'user-1' },
      browserSessionFamily: 'legacy',
    } as never);

    await expect(enter(queryOf())).rejects.toThrow(
      `NEXT_REDIRECT:/users/reconnect?callbackPath=${encodeURIComponent(`/chaos-auth${queryOf()}`)}`
    );
    expect(mockedUserOrRedirect).not.toHaveBeenCalled();
    expect(mockedCreateChaosAuthCode).not.toHaveBeenCalled();
  });

  test('registers production only when the manifest explicitly sets an HTTPS origin', async () => {
    setEnv({
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      CHAOS_AUTH_CALLBACK_ORIGIN: 'https://chaos.kilo.test',
    });

    const response = await enter(queryOf());

    expect(response.status).toBe(200);
    expect(parseFormPost(await response.text()).action).toBe(
      'https://chaos.kilo.test/api/auth/kilo/callback'
    );
  });

  test.each([
    [
      'an unset callback origin',
      { VERCEL: '1', VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
    ],
    [
      'an empty production callback origin',
      {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
        CHAOS_AUTH_CALLBACK_ORIGIN: '',
      },
    ],
    [
      'a loopback HTTP origin in production',
      {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
        CHAOS_AUTH_CALLBACK_ORIGIN: LOCAL_ORIGIN,
      },
    ],
    [
      'an unclassified preview deployment',
      {
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'preview',
        CHAOS_AUTH_CALLBACK_ORIGIN: 'https://chaos.kilo.test',
      },
    ],
    ['an invalid callback origin', { CHAOS_AUTH_CALLBACK_ORIGIN: 'https://chaos.kilo.test/path' }],
  ])('refuses %s without asking anyone to sign in', async (_name, overrides) => {
    setEnv(overrides);

    const response = await enter(queryOf());

    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
    expect(await response.text()).toContain('This sign-in link is not valid.');
    expect(mockedGetUser).not.toHaveBeenCalled();
    expect(mockedCreateChaosAuthCode).not.toHaveBeenCalled();
  });

  test.each([
    ['no parameters', ''],
    ['no state', `?audience=${AUDIENCE}&code_challenge=${CHALLENGE}`],
    ['no audience', `?state=${STATE}&code_challenge=${CHALLENGE}`],
    [
      'no code challenge',
      `?${new URLSearchParams({ audience: AUDIENCE, state: STATE }).toString()}`,
    ],
    ['an audience that is not registered', queryOf('pages')],
    ['an origin instead of an audience', queryOf('http://localhost:3100')],
    ['a different case', queryOf('KILO-CHAOS')],
    ['a short state', queryOf(AUDIENCE, 'short')],
    ['a state with other characters', queryOf(AUDIENCE, `${'S'.repeat(42)}/`)],
    ['a short challenge', queryOf(AUDIENCE, STATE, 'C'.repeat(42))],
    ['a challenge with other characters', queryOf(AUDIENCE, STATE, `${'C'.repeat(42)}/`)],
    ['a repeated state', `${queryOf()}&state=${STATE}`],
    ['a repeated audience', `${queryOf()}&audience=${AUDIENCE}`],
    ['a repeated code challenge', `${queryOf()}&code_challenge=${CHALLENGE}`],
  ])('refuses %s without asking anyone to sign in', async (_name, query) => {
    const response = await enter(query);

    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedGetUser).not.toHaveBeenCalled();
    expect(mockedCreateChaosAuthCode).not.toHaveBeenCalled();
  });
});
