import { NextRequest } from 'next/server';
import {
  assignBrowserSessionCohort,
  browserCohortAttemptId,
  mintBrowserCohortLaunch,
} from '@/lib/auth/browser-session-cohort';
import {
  readBrowserAuthority,
  storeBrowserContinuation,
  storeBrowserCohortStart,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { credentialSessionRef } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import { GET as start } from './route';

const APP = 'https://app.example.test';
const SECRET = 'synthetic-cohort-secret';
const SUBJECT = 'oauth/github:cohort-setup';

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
  storeBrowserCohortStart: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));

const authority = {
  binding_hash: 'binding-fixture',
  generation: 'd1d235bd-0ca4-46b0-bc85-074fcacbb2f3',
  user_id: SUBJECT,
  family: 'nextauth',
  state: 'live',
  reservation_hash: null,
  reservation_action: null,
  reservation_expires_at: null,
  reservation_rotated: false,
} as unknown as BrowserAuthority;

function signedCohortCookie(): { id: string; cookie: string } {
  const assignment = assignBrowserSessionCohort({
    stage: 'all',
    secure: true,
    cookieHeader: null,
    keys: { active: SECRET },
    staff: false,
    holder: false,
  });
  if (assignment.id === null || assignment.setCookie === undefined) {
    throw new Error('expected an assigned browser');
  }
  return { id: assignment.id, cookie: assignment.setCookie.split(';')[0] ?? '' };
}

function proof(input: {
  returnPath: string;
  subject: string;
  requiresStaff?: boolean;
  cohortId: string;
  attempt?: string;
  provider?: string | null;
}) {
  const attempt = input.attempt ?? browserCohortAttemptId();
  const cookie = mintBrowserCohortLaunch({
    secure: true,
    secret: SECRET,
    attempt,
    cohortId: input.cohortId,
    subject: input.subject,
    requiresStaff: input.requiresStaff ?? false,
    provider: input.provider ?? null,
    returnPath: input.returnPath,
  }).split(';')[0];
  return { attempt, cookie: cookie ?? '' };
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
  jest.mocked(storeBrowserCohortStart).mockResolvedValue(true);
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.UTS_BROWSER_COHORT_KEY = SECRET;
  delete process.env.UTS_BROWSER_SESSION_COHORT;
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  jest
    .mocked(getUserFromSessionForCredentialIssuance)
    .mockResolvedValue({ user: { id: SUBJECT } } as never);
  live();
});

afterEach(() => {
  delete process.env.UTS_BROWSER_SESSIONS;
  delete process.env.UTS_BROWSER_SESSION_COHORT;
  delete process.env.UTS_BROWSER_COHORT_KEY;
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
  expect(getUserFromSessionForCredentialIssuance).not.toHaveBeenCalled();
});

test.each(['staff', 'canary'])(
  'a %s stage refuses a fresh launch without the attempt proof',
  async stage => {
    process.env.UTS_BROWSER_SESSION_COHORT = stage;
    expect((await start(navigation('?callbackPath=%2Fprofile'))).status).toBe(403);
    const { id, cookie } = signedCohortCookie();
    const launched = proof({ returnPath: '/profile', subject: SUBJECT, cohortId: id });
    expect(
      (await start(navigation(`?callbackPath=%2Fprofile&attempt=${launched.attempt}`))).status
    ).toBe(403);
    expect((await start(navigation('?callbackPath=%2Fprofile', [cookie]))).status).toBe(403);
    expect(storeBrowserContinuation).not.toHaveBeenCalled();
  }
);

test('a proof for another browser, path, attempt or duplicated path is refused', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  const { id, cookie } = signedCohortCookie();
  const foreign = signedCohortCookie();
  const valid = proof({ returnPath: '/profile', subject: SUBJECT, cohortId: id });
  const cases: Array<[string, string[]]> = [
    [`?callbackPath=%2Fprofile&attempt=${valid.attempt}`, [foreign.cookie, valid.cookie]],
    [`?callbackPath=%2Fprivate&attempt=${valid.attempt}`, [cookie, valid.cookie]],
    [`?callbackPath=%2Fprofile&attempt=${browserCohortAttemptId()}`, [cookie, valid.cookie]],
    [`?callbackPath=%2Fprofile`, [cookie, valid.cookie]],
    [
      `?callbackPath=%2Fprofile&callbackPath=%2Fprivate&attempt=${valid.attempt}`,
      [cookie, valid.cookie],
    ],
  ];
  for (const [query, cookies] of cases) {
    expect((await start(navigation(query, cookies))).status).toBe(403);
  }
  expect(storeBrowserContinuation).not.toHaveBeenCalled();
});

test('a valid attempt proof starts the launch with the selected provider', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  const { id, cookie } = signedCohortCookie();
  const launched = proof({
    returnPath: '/profile',
    subject: SUBJECT,
    cohortId: id,
    provider: 'google',
  });
  const response = await start(
    navigation(`?callbackPath=%2Fprofile&attempt=${launched.attempt}`, [cookie, launched.cookie])
  );
  expect(response.status).toBe(303);
  expect(storeBrowserCohortStart).toHaveBeenCalledWith(
    'synthetic-state',
    authority,
    { launch_cohort_id: id, selected_provider: 'google', expected_subject: SUBJECT },
    launched.attempt
  );
});

test.each(['staff', 'off'])(
  'a selected staff launch remains subject-bound with stage %s',
  async stage => {
    process.env.UTS_BROWSER_SESSION_COHORT = stage;
    const subject = SUBJECT;
    jest.mocked(findUserById).mockResolvedValue({ id: subject, is_admin: true } as never);
    jest.mocked(readBrowserAuthority).mockResolvedValue({
      kind: 'current',
      authority: { ...authority, user_id: subject },
      credential: 'credential-fixture',
    });
    const { id, cookie } = signedCohortCookie();
    const launched = proof({
      returnPath: '/profile',
      subject,
      cohortId: id,
      requiresStaff: true,
      provider: 'github',
    });
    const response = await start(
      navigation(`?callbackPath=%2Fprofile&attempt=${launched.attempt}`, [cookie, launched.cookie])
    );
    expect(response.status).toBe(303);
    expect(storeBrowserCohortStart).toHaveBeenCalledWith(
      'synthetic-state',
      expect.objectContaining({ user_id: subject }),
      { launch_cohort_id: id, expected_subject: subject, selected_provider: 'github' },
      launched.attempt
    );
    jest.mocked(readBrowserAuthority).mockResolvedValue({
      kind: 'current',
      authority: { ...authority, user_id: 'someone-else' },
      credential: 'credential-fixture',
    });
    expect(
      (
        await start(
          navigation(`?callbackPath=%2Fprofile&attempt=${launched.attempt}`, [
            cookie,
            launched.cookie,
          ])
        )
      ).status
    ).toBe(403);

    jest.mocked(readBrowserAuthority).mockResolvedValue({
      kind: 'current',
      authority: { ...authority, user_id: subject },
      credential: 'credential-fixture',
    });
    jest.mocked(findUserById).mockRejectedValueOnce(new Error('Synthetic staff lookup outage'));
    const unavailable = await start(
      navigation(`?callbackPath=%2Fprofile&attempt=${launched.attempt}`, [cookie, launched.cookie])
    );
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.getSetCookie()).toEqual([]);
    jest.mocked(findUserById).mockResolvedValue({ id: subject, is_admin: false } as never);
    expect(
      (
        await start(
          navigation(`?callbackPath=%2Fprofile&attempt=${launched.attempt}`, [
            cookie,
            launched.cookie,
          ])
        )
      ).status
    ).toBe(403);
  }
);

test('a non-staff proof survives a freeze but never substitutes for the current session', async () => {
  const { id, cookie } = signedCohortCookie();
  const launched = proof({ returnPath: '/profile', subject: SUBJECT, cohortId: id });
  const query = `?callbackPath=%2Fprofile&attempt=${launched.attempt}`;
  const cookies = [cookie, launched.cookie];
  jest
    .mocked(getUserFromSessionForCredentialIssuance)
    .mockResolvedValueOnce({ user: null } as never);
  expect((await start(navigation(query, cookies, { 'x-user-id': SUBJECT }))).status).toBe(403);
  expect(storeBrowserCohortStart).not.toHaveBeenCalled();
  expect((await start(navigation(query, cookies))).status).toBe(303);
  expect(findUserById).not.toHaveBeenCalled();
  expect(storeBrowserCohortStart).toHaveBeenCalledWith(
    'synthetic-state',
    authority,
    { launch_cohort_id: id, expected_subject: SUBJECT },
    launched.attempt
  );
});

test('during a freeze an attempted launch without its proof or key does not fall through', async () => {
  const attempt = browserCohortAttemptId();
  const request = navigation(`?callbackPath=%2Fprofile&attempt=${attempt}`);
  expect((await start(request)).status).toBe(403);
  delete process.env.UTS_BROWSER_COHORT_KEY;
  expect((await start(request)).status).toBe(503);
  expect(storeBrowserContinuation).not.toHaveBeenCalled();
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
  delete process.env.UTS_BROWSER_COHORT_KEY;
  const response = await start(
    navigation(`?callbackPath=%2Fprofile&reauth=${reauth}&attempt=unused`)
  );
  expect(response.status).toBe(303);
  expect(storeBrowserContinuation).toHaveBeenCalledWith(
    'recovery-state',
    expect.objectContaining({ user_id: subject }),
    { kind: 'uts_start', user_id: subject },
    600
  );
  expect(getUserFromSessionForCredentialIssuance).not.toHaveBeenCalled();
});

test('a stage without the cohort key fails closed', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  delete process.env.UTS_BROWSER_COHORT_KEY;
  expect((await start(navigation('?callbackPath=%2Fprofile'))).status).toBe(503);
});
