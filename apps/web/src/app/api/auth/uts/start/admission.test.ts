jest.mock('@kilocode/web-shared/lib/uts-bff/browser-signin-ramp', () => {
  const actual = jest.requireActual<typeof RampModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp'
  );
  return {
    ...actual,
    readBrowserSignInStage: jest.fn(),
    hasVerifiedUtsBrowser: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(),
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  readFeatureFlagValue: jest.fn(),
  readFeatureFlagPayload: jest.fn(async () => ({ status: 'ok', payload: null })),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => {
  const actual = jest.requireActual<typeof AuthorityModule>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  );
  return {
    ...actual,
    createBrowserBinding: jest.fn(
      async () => 'kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax'
    ),
    readBrowserAuthority: jest.fn(),
    staleBrowserAuthorityCookies: jest.fn(() => []),
    storeBrowserContinuation: jest.fn(),
  };
});

import { NextRequest } from 'next/server';
import {
  hasVerifiedUtsBrowser,
  readBrowserSignInStage,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import {
  getBrowserSessionState,
  getUserFromSessionForCredentialIssuance,
} from '@kilocode/web-shared/lib/user/server';
import {
  readBrowserAuthority,
  storeBrowserContinuation,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as RampModule from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import type * as AuthorityModule from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { GET } from './route';

const stage = jest.mocked(readBrowserSignInStage);
const verified = jest.mocked(hasVerifiedUtsBrowser);
const state = jest.mocked(getBrowserSessionState);
const auth = jest.mocked(getUserFromSessionForCredentialIssuance);
const store = jest.mocked(storeBrowserContinuation);
const authority = jest.mocked(readBrowserAuthority);
const APP = 'http://localhost:3000';

const prior = {
  UTS_BROWSER_SESSIONS: process.env.UTS_BROWSER_SESSIONS,
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};

beforeAll(() => {
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.VERCEL_ENV = 'development';
  delete process.env.VERCEL;
  delete process.env.VERCEL_TARGET_ENV;
});

afterAll(() => {
  if (prior.UTS_BROWSER_SESSIONS === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = prior.UTS_BROWSER_SESSIONS;
  if (prior.VERCEL === '1') process.env.VERCEL = '1';
  else delete process.env.VERCEL;
  if (prior.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = prior.VERCEL_ENV;
  if (prior.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = prior.VERCEL_TARGET_ENV;
});

beforeEach(() => {
  stage.mockReset();
  verified.mockReset();
  state.mockReset();
  state.mockResolvedValue({ status: 'signed_out' });
  auth.mockReset();
  auth.mockResolvedValue({ user: null } as never);
  store.mockReset();
  authority.mockReset();
  authority.mockResolvedValue({ kind: 'unbound' });
});

function start(path = '/api/auth/uts/start?callbackPath=%2Fprofile', cookie?: string) {
  return new NextRequest(`${APP}${path}`, {
    headers: {
      host: 'localhost:3000',
      'sec-fetch-site': 'same-origin',
      ...(cookie === undefined ? {} : { cookie }),
    },
  });
}

describe('ordinary start liveness', () => {
  test('a signed-in browser redirects to the app without writes', async () => {
    stage.mockResolvedValue({ kind: 'complete' });
    state.mockResolvedValue({
      status: 'signed_in',
      family: 'nextauth',
      expires: new Date(Date.now() + 60_000).toISOString(),
      isNewUser: false,
    });
    const response = await GET(
      start('/api/auth/uts/start?callbackPath=%2Fprofile', 'kilo-web-session=handle')
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${APP}/profile`);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('an unavailable read answers the retry page without writes', async () => {
    stage.mockResolvedValue({ kind: 'complete' });
    state.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: null });
    const response = await GET(start(undefined, 'kilo-web-session=handle'));
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('Could not check your sign-in');
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('the stage-0 opt-in converts a NextAuth-signed-in browser', async () => {
    stage.mockResolvedValue({ kind: 'internal' });
    state.mockResolvedValue({
      status: 'signed_in',
      family: 'nextauth',
      expires: new Date(Date.now() + 60_000).toISOString(),
      isNewUser: false,
    });
    auth.mockResolvedValue({
      user: { id: 'user-1', google_user_email: 'tester@kilocode.ai' },
      webSessionId: 'session-1',
    } as never);
    const response = await GET(
      start('/api/auth/uts/start?callbackPath=%2Fprofile&entry=internal', 'kilo-web-session=handle')
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      `${APP}/api/auth/uts/start?callbackPath=%2Fprofile&entry=internal`
    );
  });

  test('a signed-out browser starts a flow', async () => {
    stage.mockResolvedValue({ kind: 'complete' });
    const response = await GET(start(undefined, 'kilo-web-session=handle'));
    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });
});
describe('the stage-0 opt-in gate', () => {
  const signedIn = () =>
    state.mockResolvedValue({
      status: 'signed_in',
      family: 'nextauth',
      expires: new Date(Date.now() + 60_000).toISOString(),
      isNewUser: false,
    });

  test('a tester the internal stage admits starts a flow bound to their account', async () => {
    stage.mockResolvedValue({ kind: 'internal' });
    signedIn();
    auth.mockResolvedValue({
      user: { id: 'user-1', google_user_email: 'tester@kilocode.ai' },
      webSessionId: 'session-1',
    } as never);
    authority.mockResolvedValue({
      kind: 'current',
      authority: { family: 'nextauth', user_id: 'user-1' },
      credential: 'credential',
    } as unknown as BrowserAuthorityRead);
    const response = await GET(
      start('/api/auth/uts/start?callbackPath=%2Fprofile&entry=internal', 'kilo-web-session=handle')
    );
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location') ?? '').origin).toBe('http://localhost:8800');
    expect(store).toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      expect.objectContaining({
        kind: 'conversion',
        user_id: 'user-1',
        facts: { nextauth_web_session_id: 'session-1' },
      }),
      600
    );
  });

  test('a non-tester is returned to the app instead', async () => {
    stage.mockResolvedValue({ kind: 'internal' });
    signedIn();
    auth.mockResolvedValue({
      user: { id: 'user-2', google_user_email: 'x@example.com' },
      webSessionId: 'session-2',
    } as never);
    authority.mockResolvedValue({
      kind: 'current',
      authority: { family: 'nextauth', user_id: 'user-2' },
      credential: 'credential',
    } as unknown as BrowserAuthorityRead);
    const response = await GET(
      start('/api/auth/uts/start?callbackPath=%2Fprofile&entry=internal', 'kilo-web-session=handle')
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${APP}/profile`);
    expect(store).not.toHaveBeenCalled();
  });
});

describe('start admission at an invalid stage', () => {
  test('refuses a browser that is not UTS-bound with a retryable 503', async () => {
    stage.mockResolvedValue({ kind: 'invalid' });
    verified.mockResolvedValue(false);
    const response = await GET(start());
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get('location')).toBeNull();
  });

  test('admits a UTS-bound browser and starts its fresh sign-in', async () => {
    stage.mockResolvedValue({ kind: 'invalid' });
    verified.mockResolvedValue(true);
    const response = await GET(start());
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      `${APP}/api/auth/uts/start?callbackPath=%2Fprofile`
    );
    expect(response.headers.getSetCookie()).toHaveLength(1);
  });
});
