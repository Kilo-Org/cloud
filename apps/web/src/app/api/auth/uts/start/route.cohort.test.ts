import { NextRequest } from 'next/server';
import {
  browserCohortCookieName,
  mintBrowserCohortLaunch,
} from '@/lib/auth/browser-session-cohort';
import {
  readBrowserAuthority,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { credentialSessionRef } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import { GET as start } from './route';

const APP = 'https://app.example.test';
const SECRET = 'synthetic-cohort-secret';
const COHORT_ID = `cohort-browser-id-${'x'.repeat(25)}`;

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session');
  return {
    ...actual,
    browserSessionSetup: () => ({
      appOrigin: APP,
      environment: 'staging',
      issuer: `${APP}/issuer`,
      redirectUri: `${APP}/api/auth/uts/callback`,
      cookies: { session: '__Host-kilo-web-session', transaction: '__Host-kilo-web-tx' },
    }),
    startBrowserSignIn: () => ({
      location: `${APP}/issuer/authorize?state=synthetic-state`,
      setCookie: '__Host-kilo-web-tx=fixture; Path=/; HttpOnly',
    }),
    startBrowserRecovery: async () => ({
      location: `${APP}/issuer/authorize?state=recovery-state`,
      setCookie: '__Host-kilo-web-tx=recovery; Path=/; HttpOnly',
    }),
  };
});

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/tokens'),
  readNextAuthSecret: async () => 'synthetic-cohort-secret',
}));

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

const authority = {
  binding_hash: 'binding-fixture',
  generation: 'd1d235bd-0ca4-46b0-bc85-074fcacbb2f3',
  user_id: null,
  family: null,
  state: 'live',
  reservation_hash: null,
  reservation_action: null,
  reservation_expires_at: null,
  reservation_rotated: false,
} as unknown as BrowserAuthority;

function proof(returnPath: string, subject: string | null, cohortId = COHORT_ID) {
  return mintBrowserCohortLaunch({
    secure: true,
    secret: SECRET,
    cohortId,
    subject,
    returnPath,
  }).split(';')[0];
}

function navigation(query: string, cookies: string[] = [], headers: Record<string, string> = {}) {
  return new NextRequest(`${APP}/api/auth/uts/start${query}`, {
    headers: {
      'sec-fetch-site': 'same-origin',
      ...(cookies.length === 0 ? {} : { cookie: cookies.join('; ') }),
      ...headers,
    },
  });
}

function live() {
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority,
    credential: 'credential-fixture',
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.UTS_BROWSER_SESSIONS = 'on';
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  live();
});

afterEach(() => {
  delete process.env.UTS_BROWSER_SESSIONS;
  delete process.env.UTS_BROWSER_SESSION_COHORT;
});

test('with no cohort stage a direct launch behaves exactly as before', async () => {
  const response = await start(navigation('?callbackPath=%2Fprofile'));
  expect(response.status).toBe(303);
  expect(storeBrowserContinuation).toHaveBeenCalledWith(
    'synthetic-state',
    authority,
    { kind: 'uts_start' },
    600
  );
});

test.each(['staff', 'canary'])(
  'a %s stage refuses a fresh launch without the start proof',
  async stage => {
    process.env.UTS_BROWSER_SESSION_COHORT = stage;
    const response = await start(navigation('?callbackPath=%2Fprofile'));
    expect(response.status).toBe(403);
    expect(storeBrowserContinuation).not.toHaveBeenCalled();
  }
);

test('a proof for another browser, path or duplicated path is refused', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  const cohortCookie = `${browserCohortCookieName(true)}=${COHORT_ID}`;
  expect(
    (
      await start(
        navigation('?callbackPath=%2Fprofile', [
          `${browserCohortCookieName(true)}=${'y'.repeat(43)}`,
          proof('/profile', null),
        ])
      )
    ).status
  ).toBe(403);
  expect(
    (
      await start(
        navigation('?callbackPath=%2Fprivate', [cohortCookie, proof('/profile', null)])
      )
    ).status
  ).toBe(403);
  expect(
    (
      await start(
        navigation(
          '?callbackPath=%2Fprofile&callbackPath=%2Fprivate',
          [cohortCookie, proof('/profile', null)]
        )
      )
    ).status
  ).toBe(403);
});

test('a valid browser proof starts the launch once', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  const response = await start(
    navigation('?callbackPath=%2Fprofile', [
      `${browserCohortCookieName(true)}=${COHORT_ID}`,
      proof('/profile', null),
    ])
  );
  expect(response.status).toBe(303);
  expect(storeBrowserContinuation).toHaveBeenCalledTimes(1);
  const [, , init] = jest.mocked(storeBrowserContinuation).mock.calls[0] ?? [];
  expect(init).toEqual({ kind: 'uts_start' });
});

test('a staff launch is bound to its subject and re-checks the staff policy', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'staff';
  const subject = '2ad2e1dd-0a2b-4d71-8d33-6e6fb2a1c6f0';
  jest.mocked(findUserById).mockResolvedValue({ id: subject, is_admin: true } as never);
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority: { ...authority, user_id: subject },
    credential: 'credential-fixture',
  });
  const cookies = [`${browserCohortCookieName(true)}=${COHORT_ID}`, proof('/profile', subject)];
  const response = await start(navigation('?callbackPath=%2Fprofile', cookies));
  expect(response.status).toBe(303);
  expect(storeBrowserContinuation).toHaveBeenCalledWith(
    'synthetic-state',
    expect.objectContaining({ user_id: subject }),
    { kind: 'uts_start', facts: { expected_subject: subject } },
    600
  );

  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority: { ...authority, user_id: 'someone-else' },
    credential: 'credential-fixture',
  });
  expect((await start(navigation('?callbackPath=%2Fprofile', cookies))).status).toBe(403);

  jest.mocked(findUserById).mockResolvedValue({ id: subject, is_admin: false } as never);
  expect((await start(navigation('?callbackPath=%2Fprofile', cookies))).status).toBe(403);
});

test('reauth stays independent of the cohort and its proof', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'staff';
  const subject = '2ad2e1dd-0a2b-4d71-8d33-6e6fb2a1c6f0';
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority: { ...authority, user_id: subject, family: 'uts' },
    credential: 'credential-fixture',
  });
  const reauth = credentialSessionRef(authority.generation);
  const response = await start(navigation(`?callbackPath=%2Fprofile&reauth=${reauth}`));
  expect(response.status).toBe(303);
});
