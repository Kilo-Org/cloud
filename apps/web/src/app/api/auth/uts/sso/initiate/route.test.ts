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
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => {
  const actual = jest.requireActual<typeof AuthorityModule>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  );
  return {
    ...actual,
    browserReservationIsLive: jest.fn(),
    createBrowserBinding: jest.fn(),
    readBrowserAuthority: jest.fn(),
    recoverBrowserAuthority: jest.fn(),
    staleBrowserAuthorityCookies: jest.fn(),
    storeBrowserContinuation: jest.fn(),
  };
});

import { NextRequest } from 'next/server';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  readBrowserSignInStage,
  startIsAdmitted,
} from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import {
  browserReservationIsLive,
  createBrowserBinding,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as RampModule from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import type * as AuthorityModule from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { GET } from './route';

const stage = jest.mocked(readBrowserSignInStage);
const admitted = jest.mocked(startIsAdmitted);
const state = jest.mocked(getBrowserSessionState);
const authorityRead = jest.mocked(readBrowserAuthority);
const staleCookies = jest.mocked(staleBrowserAuthorityCookies);
const binding = jest.mocked(createBrowserBinding);
const reservationLive = jest.mocked(browserReservationIsLive);
const recover = jest.mocked(recoverBrowserAuthority);
const store = jest.mocked(storeBrowserContinuation);
const APP = 'http://localhost:3000';
const ISSUER = 'http://localhost:8800';
const CONNECTION = 'conn_01E4ZCR3C56J083X43JQXF3JK5';
const AUTHORITY = {
  binding_hash: 'b'.repeat(64),
  generation: '00000000-0000-4000-8000-000000000001',
  state: 'initial',
  user_id: null,
} as BrowserAuthority;

/** An ended generation whose last end was a browser start: `/start?recover=1` reconciles it. */
const ENDED = {
  ...AUTHORITY,
  state: 'ended',
  last_end_hash: 'uts-browser-start-recovery',
} as BrowserAuthority;

const prior = {
  UTS_BROWSER_SESSIONS: process.env.UTS_BROWSER_SESSIONS,
  UTS_SSO_IDP_INITIATE: process.env.UTS_SSO_IDP_INITIATE,
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};

beforeAll(() => {
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.UTS_SSO_IDP_INITIATE = 'on';
  process.env.VERCEL_ENV = 'development';
  delete process.env.VERCEL;
  delete process.env.VERCEL_TARGET_ENV;
});

afterAll(() => {
  if (prior.UTS_BROWSER_SESSIONS === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = prior.UTS_BROWSER_SESSIONS;
  if (prior.UTS_SSO_IDP_INITIATE === undefined) delete process.env.UTS_SSO_IDP_INITIATE;
  else process.env.UTS_SSO_IDP_INITIATE = prior.UTS_SSO_IDP_INITIATE;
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
  authorityRead.mockReset();
  authorityRead.mockResolvedValue({ kind: 'initial', authority: AUTHORITY });
  staleCookies.mockReset();
  staleCookies.mockReturnValue([]);
  binding.mockReset();
  binding.mockResolvedValue('kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax');
  reservationLive.mockReset();
  reservationLive.mockReturnValue(false);
  recover.mockReset();
  recover.mockResolvedValue(undefined);
  store.mockReset();
  store.mockResolvedValue(undefined);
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

function signedIn(family: 'uts' | 'nextauth') {
  state.mockResolvedValue({
    status: 'signed_in',
    family,
    expires: new Date(Date.now() + 60_000).toISOString(),
    isNewUser: false,
  });
}

describe('a signed-out browser', () => {
  test('starts the named connection, stores its continuation, and redirects to UTS', async () => {
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe(ISSUER);
    expect(location.pathname).toBe('/authorize');
    expect(location.searchParams.get('client_id')).toBe('kilo-web');
    expect(location.searchParams.get('connection_id')).toBe(CONNECTION);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(response.headers.getSetCookie()).toHaveLength(1);
    // The callback accepts only a continuation this start stored for the browser's authority.
    expect(store).toHaveBeenCalledWith(
      location.searchParams.get('state'),
      AUTHORITY,
      { kind: 'uts_start' },
      600
    );
    expect(staleCookies).toHaveBeenCalled();
  });

  test('expires a stale authority cookie on the start it serves', async () => {
    staleCookies.mockReturnValue(['kilo-web-authority-old=; Path=/; Max-Age=0']);
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()).toContain('kilo-web-authority-old=; Path=/; Max-Age=0');
  });

  test('answers 503 when the continuation cannot be stored', async () => {
    store.mockRejectedValue(new Error('browser continuation failed'));
    const response = await GET(initiate());
    expect(response.status).toBe(503);
    expect(response.headers.get('location')).toBeNull();
  });

  test('recovers an ended start binding with an ordinary sign-in, not a signed recovery', async () => {
    authorityRead.mockResolvedValue({ kind: 'ended', authority: ENDED });
    recover.mockResolvedValue({
      authority: AUTHORITY,
      setCookies: ['kilo-web-authority-new=credential; Path=/'],
    });
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/authorize');
    expect(location.searchParams.get('connection_id')).toBe(CONNECTION);
    // A tile click is never an explicit reauth: no recovery request rides in the transaction.
    expect(location.searchParams.get('recovery_request')).toBeNull();
    expect(recover).toHaveBeenCalledWith(
      { kind: 'ended', authority: ENDED },
      null,
      false,
      location.searchParams.get('state')
    );
    expect(store).not.toHaveBeenCalled();
    expect(response.headers.getSetCookie()).toContain(
      'kilo-web-authority-new=credential; Path=/'
    );
  });

  test('mints a browser binding first when the browser is unbound', async () => {
    authorityRead.mockResolvedValue({ kind: 'unbound' });
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      `${APP}/api/auth/uts/sso/initiate?connection_id=${CONNECTION}`
    );
    expect(response.headers.getSetCookie()).toEqual([
      'kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax',
    ]);
    expect(store).not.toHaveBeenCalled();
  });

  test('never starts a transaction while another tab holds a live reservation', async () => {
    reservationLive.mockReturnValue(true);
    const response = await GET(initiate());
    expect(response.status).toBe(503);
    expect(store).not.toHaveBeenCalled();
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
    ['with a prototype key', `connection_id=${CONNECTION}&__proto__=x`],
    ['with a constructor key', `connection_id=${CONNECTION}&constructor=x`],
  ])('falls back to the sign-in page for a %s query', async (_name, query) => {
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

  test('sends a deployment without UTS browser sign-in to the Enterprise SSO page', async () => {
    delete process.env.UTS_BROWSER_SESSIONS;
    try {
      const response = await GET(initiate());
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(`${APP_URL}/users/sign_in?sso=true`);
      expect(response.headers.getSetCookie()).toEqual([]);
    } finally {
      process.env.UTS_BROWSER_SESSIONS = 'on';
    }
  });

  test('sends a deployment without the IdP initiate switch to the Enterprise SSO page', async () => {
    delete process.env.UTS_SSO_IDP_INITIATE;
    try {
      const response = await GET(initiate());
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(`${APP_URL}/users/sign_in?sso=true`);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(state).not.toHaveBeenCalled();
      expect(store).not.toHaveBeenCalled();
    } finally {
      process.env.UTS_SSO_IDP_INITIATE = 'on';
    }
  });
});

describe('a signed-in browser', () => {
  test.each(['uts', 'nextauth'] as const)(
    'keeps its %s session and starts nothing',
    async family => {
      signedIn(family);
      const response = await GET(initiate());
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(`${APP}/`);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(admitted).not.toHaveBeenCalled();
      expect(store).not.toHaveBeenCalled();
    }
  );

  test('still starts nothing when the connection is malformed', async () => {
    signedIn('uts');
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
