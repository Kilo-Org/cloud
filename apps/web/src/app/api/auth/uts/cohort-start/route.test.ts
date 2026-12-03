import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import {
  readBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { browserCohortBucket, readBrowserCohortLaunch } from '@/lib/auth/browser-session-cohort';
import { GET as cohortStart } from './route';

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
  };
});

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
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
  user_id: null,
  family: null,
  state: 'live',
  reservation_hash: null,
  reservation_action: null,
  reservation_expires_at: null,
  reservation_rotated: false,
} as unknown as BrowserAuthority;

function navigation(query: string, cookie?: string) {
  return new NextRequest(`${APP}/api/auth/uts/cohort-start${query}`, {
    headers: {
      'sec-fetch-site': 'same-origin',
      ...(cookie === undefined ? {} : { cookie }),
    },
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.UTS_BROWSER_COHORT_KEY = SECRET;
  delete process.env.UTS_BROWSER_SESSION_COHORT;
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
  jest.mocked(findUserById).mockResolvedValue(undefined);
  jest
    .mocked(getUserFromSessionForCredentialIssuance)
    .mockResolvedValue({ user: { id: SUBJECT } } as never);
});

afterEach(() => {
  delete process.env.UTS_BROWSER_SESSIONS;
  delete process.env.UTS_BROWSER_SESSION_COHORT;
  delete process.env.UTS_BROWSER_COHORT_KEY;
});

test('with no stage it forwards to the start route unchanged', async () => {
  const response = await cohortStart(navigation('?callbackPath=%2Fprofile'));
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(
    `${APP}/api/auth/uts/start?callbackPath=%2Fprofile`
  );
  expect(response.headers.getSetCookie()).toEqual([]);
});

test.each(['canary', 'all'] as const)(
  'a selected non-staff browser at %s gets an attempt bound to its own account',
  async stage => {
    process.env.UTS_BROWSER_SESSION_COHORT = stage;
    jest.mocked(readBrowserAuthority).mockResolvedValue({
      kind: 'current',
      authority: { ...authority, user_id: SUBJECT, family: 'nextauth' },
      credential: 'credential-fixture',
    });
    const canaryId = Array.from({ length: 256 }, (_, index) =>
      index.toString(36).padStart(43, '0')
    ).find(id => browserCohortBucket(id) < 10);
    if (canaryId === undefined) throw new Error('Expected an eligible canary fixture');
    const mac = createHmac('sha256', SECRET)
      .update(`kilo-web browser cohort v1:${canaryId}`)
      .digest('base64url');
    const assignment = `__Host-kilo-web-cohort=${canaryId}.${mac}`;
    const response = await cohortStart(navigation('?callbackPath=%2Fprofile', assignment));
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/api/auth/uts/start');
    const attempt = location.searchParams.get('attempt') ?? '';
    expect(attempt).toHaveLength(43);
    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const launch = cookies.find(value =>
      value.startsWith(`__Host-kilo-web-cohort-start-${attempt}=`)
    );
    expect(launch).toBeDefined();
    expect(
      readBrowserCohortLaunch({
        secure: true,
        keys: { active: SECRET },
        cookieHeader: launch?.split(';')[0] ?? '',
        attempt,
      })
    ).toEqual({
      attempt,
      cohortId: canaryId,
      provider: null,
      returnPath: '/profile',
      subject: SUBJECT,
      requiresStaff: false,
    });
  }
);

test('an active stage does not mint launch proofs for signed-out browsers', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({ user: null } as never);
  const response = await cohortStart(navigation('?callbackPath=%2Fprofile'));
  expect(response.status).toBe(401);
  expect(response.headers.get('location')).toBeNull();
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
});

test('an unselected browser is refused, keeps its assignment and is not re-rolled', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'staff';
  const forged = `__Host-kilo-web-cohort=${'a'.repeat(43)}`;
  const first = await cohortStart(navigation('?callbackPath=%2F1', forged));
  expect(first.status).toBe(403);
  const cookies = first.headers.getSetCookie();
  expect(cookies.some(value => value.startsWith('__Host-kilo-web-cohort='))).toBe(true);
  expect(cookies.some(value => value.startsWith('__Host-kilo-web-cohort-start-'))).toBe(false);
  const assignment = cookies
    .find(value => value.startsWith('__Host-kilo-web-cohort='))
    ?.split(';')[0];
  const second = await cohortStart(navigation('?callbackPath=%2F2', assignment ?? ''));
  expect(second.status).toBe(403);
  expect(
    second.headers.getSetCookie().some(value => value.startsWith('__Host-kilo-web-cohort='))
  ).toBe(false);
});

test('a verified staff browser is launched for its own subject', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'staff';
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority: { ...authority, user_id: SUBJECT },
    credential: 'credential-fixture',
  });
  jest.mocked(findUserById).mockResolvedValue({ id: SUBJECT, is_admin: true } as never);
  const response = await cohortStart(navigation('?callbackPath=%2Fprofile'));
  expect(response.status).toBe(303);
  const attempt = new URL(response.headers.get('location') ?? '').searchParams.get('attempt') ?? '';
  const launch = response.headers
    .getSetCookie()
    .find(value => value.startsWith(`__Host-kilo-web-cohort-start-${attempt}=`));
  expect(
    readBrowserCohortLaunch({
      secure: true,
      keys: { active: SECRET },
      cookieHeader: launch?.split(';')[0] ?? '',
      attempt,
    })
  ).toMatchObject({ subject: SUBJECT, requiresStaff: true });
});

test('reauth, ambiguous paths and a missing cohort key are refused', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  expect((await cohortStart(navigation('?callbackPath=%2Fprofile&reauth=reference'))).status).toBe(
    403
  );
  expect(
    (await cohortStart(navigation('?callbackPath=%2Fprofile&callbackPath=%2Fprivate'))).status
  ).toBe(400);
  delete process.env.UTS_BROWSER_COHORT_KEY;
  expect((await cohortStart(navigation('?callbackPath=%2Fprofile'))).status).toBe(503);
});
