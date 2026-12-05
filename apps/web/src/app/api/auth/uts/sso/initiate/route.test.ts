jest.mock('@kilocode/web-shared/lib/uts-bff/browser-signin-ramp', () => {
  const actual = jest.requireActual<typeof RampModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp'
  );
  return {
    ...actual,
    readBrowserSignInStage: jest.fn(),
    startIsAdmitted: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  readFeatureFlagValue: jest.fn(),
  readFeatureFlagPayload: jest.fn(async () => ({ status: 'ok', payload: null })),
}));

import { NextRequest } from 'next/server';
import {
  readBrowserSignInStage,
  startIsAdmitted,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import type * as RampModule from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { GET } from './route';

const stage = jest.mocked(readBrowserSignInStage);
const admitted = jest.mocked(startIsAdmitted);
const state = jest.mocked(getBrowserSessionState);
const APP = 'http://localhost:3000';
const ISSUER = 'http://localhost:8800';
const CONNECTION = 'conn_01E4ZCR3C56J083X43JQXF3JK5';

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
  stage.mockResolvedValue({ kind: 'complete' });
  admitted.mockReset();
  admitted.mockResolvedValue(true);
  state.mockReset();
  state.mockResolvedValue({ status: 'signed_out' });
});

function initiate(
  query = `connection_id=${CONNECTION}`,
  init: { headers?: Record<string, string> } = {}
) {
  return new NextRequest(`${APP}/api/auth/uts/sso/initiate${query === '' ? '' : `?${query}`}`, {
    headers: {
      host: 'localhost:3000',
      // A tile click navigates from the identity provider's site.
      'sec-fetch-site': 'cross-site',
      ...init.headers,
    },
  });
}

describe('a signed-out browser', () => {
  test('starts the named connection and redirects to UTS with connection_id', async () => {
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe(ISSUER);
    expect(location.pathname).toBe('/authorize');
    expect(location.searchParams.get('client_id')).toBe('kilo-web');
    expect(location.searchParams.get('connection_id')).toBe(CONNECTION);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.getSetCookie()[0]).toContain('HttpOnly');
    expect(state).toHaveBeenCalled();
  });

  test('never starts a transaction for a speculative fetch', async () => {
    const response = await GET(initiate(undefined, { headers: { 'sec-purpose': 'prefetch' } }));
    expect(response.status).toBe(204);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(state).not.toHaveBeenCalled();
  });

  test('never starts a transaction for a HEAD request', async () => {
    const request = new NextRequest(
      `${APP}/api/auth/uts/sso/initiate?connection_id=${CONNECTION}`,
      {
        method: 'HEAD',
        headers: { host: 'localhost:3000' },
      }
    );
    const response = await GET(request);
    expect(response.status).toBe(204);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(state).not.toHaveBeenCalled();
  });

  test.each([
    ['missing', ''],
    ['malformed', 'connection_id=conn_'],
    ['not a connection', 'connection_id=organization'],
    ['repeated', `connection_id=${CONNECTION}&connection_id=${CONNECTION}`],
    ['with an unknown parameter', `connection_id=${CONNECTION}&organization_id=org_1`],
  ])('falls back to the sign-in page for a %s connection_id', async (_name, query) => {
    const response = await GET(initiate(query));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${APP}/users/sign_in?sso=true`);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(state).not.toHaveBeenCalled();
  });

  test('falls back to the sign-in page where this browser is not UTS', async () => {
    admitted.mockResolvedValue(false);
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${APP}/users/sign_in?sso=true`);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(admitted).toHaveBeenCalledWith(
      { kind: 'complete' },
      expect.objectContaining({ optIn: false })
    );
  });

  test('answers a retryable 503 when the sign-in state cannot be read', async () => {
    state.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: 12 });
    const response = await GET(initiate());
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('12');
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

describe('a signed-in browser', () => {
  test.each(['uts', 'nextauth'] as const)(
    'keeps its %s session and starts nothing',
    async family => {
      state.mockResolvedValue({
        status: 'signed_in',
        family,
        expires: new Date(Date.now() + 60_000).toISOString(),
        isNewUser: false,
      });
      const response = await GET(initiate());
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(`${APP}/`);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(admitted).not.toHaveBeenCalled();
    }
  );

  test('still starts nothing when the connection is malformed', async () => {
    state.mockResolvedValue({
      status: 'signed_in',
      family: 'uts',
      expires: new Date(Date.now() + 60_000).toISOString(),
      isNewUser: false,
    });
    const response = await GET(initiate('connection_id=conn_'));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${APP}/users/sign_in?sso=true`);
  });
});

describe('another origin', () => {
  test('refuses a request whose Host is not the app origin', async () => {
    const response = await GET(initiate(undefined, { headers: { host: 'evil.example' } }));
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(state).not.toHaveBeenCalled();
  });
});
