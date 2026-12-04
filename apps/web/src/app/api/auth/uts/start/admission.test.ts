jest.mock('@kilocode/web-shared/lib/uts-bff/browser-signin-ramp', () => {
  const actual = jest.requireActual<typeof RampModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp'
  );
  return {
    ...actual,
    readBrowserSignInStage: jest.fn(),
    hasVerifiedUtsBrowser: jest.fn(),
    internalAccountEligible: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(async () => null),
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
  };
});

import { NextRequest } from 'next/server';
import {
  hasVerifiedUtsBrowser,
  internalAccountEligible,
  readBrowserSignInStage,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { credentialSessionRef } from '@kilocode/web-shared/lib/uts-bff/credential-issuer';
import {
  readBrowserAuthority,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as RampModule from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import type * as AuthorityModule from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { GET } from './route';

const stage = jest.mocked(readBrowserSignInStage);
const verified = jest.mocked(hasVerifiedUtsBrowser);
const internal = jest.mocked(internalAccountEligible);
const authority = jest.mocked(readBrowserAuthority);
const APP = 'http://localhost:3000';
const GENERATION = '0f0e0d0c-0000-4000-8000-000000000000';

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
  internal.mockReset();
  authority.mockReset();
  authority.mockResolvedValue({
    kind: 'unbound',
  });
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

describe('start admission at an invalid stage', () => {
  test('refuses a browser without a verified UTS session with a retryable 503', async () => {
    stage.mockResolvedValue({ kind: 'invalid' });
    verified.mockResolvedValue(false);
    const response = await GET(start());
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get('location')).toBeNull();
  });

  test('passes admission for a verified UTS reauth, which then answers at the body', async () => {
    stage.mockResolvedValue({ kind: 'invalid' });
    verified.mockResolvedValue(true);
    const response = await GET(
      start('/api/auth/uts/start?callbackPath=%2Fprofile&reauth=whatever')
    );
    // The body's reauth validation runs (no matching authority here), proving the invalid-stage
    // admission refused nothing for the verified UTS reauth.
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain('A new sign-in is unavailable');
  });
});

describe('start admission for an internal reauth', () => {
  test('refuses a non-internal reauth before any flow and leaves the session untouched', async () => {
    stage.mockResolvedValue({ kind: 'internal' });
    verified.mockResolvedValue(true);
    internal.mockResolvedValue(false);
    authority.mockResolvedValue({
      kind: 'current',
      credential: 'credential',
      authority: {
        family: 'uts',
        user_id: 'user-1',
        generation: GENERATION,
      } as unknown as BrowserAuthority,
    });
    const response = await GET(
      start(
        `/api/auth/uts/start?callbackPath=%2Fprofile&reauth=${encodeURIComponent(
          credentialSessionRef(GENERATION)
        )}`,
        `kilo-web-authority-${GENERATION}=credential`
      )
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('cannot start a new sign-in');
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(internal).toHaveBeenCalled();
  });
});
