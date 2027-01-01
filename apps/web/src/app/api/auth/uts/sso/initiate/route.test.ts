jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionStateWithAuthority: jest.fn(),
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
    createBrowserBindingWithContinuation: jest.fn(),
    readBrowserAuthority: jest.fn(),
    recoverBrowserAuthority: jest.fn(),
    staleBrowserAuthorityCookies: jest.fn(),
    storeBrowserContinuation: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/sts-service-tokens'
  );
  return { ...actual, stsServiceTokenWithin: jest.fn() };
});
jest.mock('@/lib/auth/uts-browser-start-rate-limit', () => ({
  isUtsBrowserStartRateLimited: jest.fn(async () => false),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual<typeof BrowserSessionModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  );
  return {
    ...actual,
    startBrowserSignIn: jest.fn((...args: Parameters<typeof actual.startBrowserSignIn>) =>
      actual.startBrowserSignIn(...args)
    ),
  };
});
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getBrowserSessionStateWithAuthority } from '@kilocode/web-shared/lib/user/server';
import { stsServiceTokenWithin } from '@kilocode/web-shared/lib/sts-service-tokens';
import {
  browserReservationIsLive,
  createBrowserBindingWithContinuation,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as AuthorityModule from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as BrowserSessionModule from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { startBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isUtsBrowserStartRateLimited } from '@/lib/auth/uts-browser-start-rate-limit';
import { GET } from './route';

const state = jest.mocked(getBrowserSessionStateWithAuthority);
const authorityRead = jest.mocked(readBrowserAuthority);
const staleCookies = jest.mocked(staleBrowserAuthorityCookies);
const binding = jest.mocked(createBrowserBindingWithContinuation);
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
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};

beforeAll(() => {
  process.env.VERCEL_ENV = 'development';
  delete process.env.VERCEL;
  delete process.env.VERCEL_TARGET_ENV;
});

afterAll(() => {
  if (prior.VERCEL === '1') process.env.VERCEL = '1';
  else delete process.env.VERCEL;
  if (prior.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = prior.VERCEL_ENV;
  if (prior.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = prior.VERCEL_TARGET_ENV;
});

beforeEach(() => {
  state.mockReset();
  state.mockResolvedValue({ state: { status: 'signed_out' } });
  authorityRead.mockReset();
  authorityRead.mockResolvedValue({ kind: 'initial', authority: AUTHORITY });
  staleCookies.mockReset();
  staleCookies.mockReturnValue([]);
  binding.mockReset();
  binding.mockResolvedValue({
    cookie: 'kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax',
  });
  reservationLive.mockReset();
  reservationLive.mockReturnValue(false);
  recover.mockReset();
  recover.mockResolvedValue(undefined);
  store.mockReset();
  store.mockResolvedValue(true);
  jest.mocked(isUtsBrowserStartRateLimited).mockReset();
  jest.mocked(isUtsBrowserStartRateLimited).mockResolvedValue(false);
  const actualBrowserSession = jest.requireActual<typeof BrowserSessionModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  );
  jest
    .mocked(startBrowserSignIn)
    .mockReset()
    .mockImplementation((...args) => actualBrowserSession.startBrowserSignIn(...args));
  jest.mocked(captureException).mockClear();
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
    state: {
      status: 'signed_in',
      family,
      expires: new Date(Date.now() + 60_000).toISOString(),
      isNewUser: false,
    },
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
    const html = await response.text();
    expect(html).toContain('Could not start the sign-in. Reload this page to try again.');
    expect(html).toContain(`href="${APP}/users/sign_in?sso=true"`);
    expect(response.headers.get('content-type')).toContain('text/html');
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
    expect(response.headers.getSetCookie()).toContain('kilo-web-authority-new=credential; Path=/');
  });

  test('recovers an ended start binding even while another tab holds a live reservation', async () => {
    authorityRead.mockResolvedValue({ kind: 'ended', authority: ENDED });
    reservationLive.mockReturnValue(true);
    recover.mockResolvedValue({
      authority: AUTHORITY,
      setCookies: ['kilo-web-authority-new=credential; Path=/'],
    });
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/authorize');
    expect(reservationLive).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledWith(
      { kind: 'ended', authority: ENDED },
      null,
      false,
      location.searchParams.get('state')
    );
    expect(store).not.toHaveBeenCalled();
  });

  test('answers 503 when the ended binding recovery is refused', async () => {
    authorityRead.mockResolvedValue({ kind: 'ended', authority: ENDED });
    staleCookies.mockReturnValue(['kilo-web-authority-old=; Path=/; Max-Age=0']);
    recover.mockResolvedValue(undefined);
    const response = await GET(initiate());
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toContain('kilo-web-authority-old=; Path=/; Max-Age=0');
    expect(store).not.toHaveBeenCalled();
  });

  test('starts a cookie-less unbound browser without parsing stale cookies', async () => {
    authorityRead.mockResolvedValue({ kind: 'unbound' });
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe(ISSUER);
    expect(authorityRead).toHaveBeenCalled();
    expect(staleCookies).not.toHaveBeenCalled();
    expect(binding).toHaveBeenCalledWith(false, location.searchParams.get('state'), 600);
    expect(store).not.toHaveBeenCalled();
  });

  test('mints a browser binding and starts the same request when the browser is unbound', async () => {
    authorityRead.mockResolvedValue({ kind: 'unbound' });
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe(ISSUER);
    expect(location.pathname).toBe('/authorize');
    expect(location.searchParams.get('connection_id')).toBe(CONNECTION);
    const cookies = response.headers.getSetCookie();
    expect(cookies[0]).toMatch(/^kilo-web-tx-/);
    expect(cookies[1]).toBe('kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax');
    // Binding and continuation are written atomically in one CTE, never as two round trips.
    expect(binding).toHaveBeenCalledWith(false, location.searchParams.get('state'), 600);
    expect(store).not.toHaveBeenCalled();
  });

  test('replaces a stale authority with one atomic binding and continuation write', async () => {
    authorityRead.mockResolvedValue({ kind: 'stale' });
    staleCookies.mockReturnValue(['kilo-web-authority-old=; Path=/; Max-Age=0']);
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    const cookies = response.headers.getSetCookie();
    expect(cookies).toContain('kilo-web-authority-old=; Path=/; Max-Age=0');
    expect(cookies).toContain('kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax');
    expect(binding).toHaveBeenCalledWith(false, location.searchParams.get('state'), 600);
    expect(store).not.toHaveBeenCalled();
  });

  test('does not emit a binding cookie when the atomic binding insert fails', async () => {
    authorityRead.mockResolvedValue({ kind: 'unbound' });
    binding.mockRejectedValue(new Error('browser binding failed'));
    const response = await GET(initiate());
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(store).not.toHaveBeenCalled();
  });

  test('reuses the authority snapshot from the session check without a second read', async () => {
    state.mockResolvedValue({
      state: { status: 'signed_out' },
      authorityRead: { kind: 'initial', authority: AUTHORITY },
    });
    const response = await GET(initiate(undefined, { headers: { cookie: 'kilo-web-session=a' } }));
    expect(response.status).toBe(303);
    expect(authorityRead).not.toHaveBeenCalled();
    expect(store).toHaveBeenCalled();
  });

  test('reuses a missing-credential authority snapshot and stores under it', async () => {
    state.mockResolvedValue({
      state: { status: 'signed_out' },
      authorityRead: { kind: 'missing_credential', authority: AUTHORITY },
    });
    const response = await GET(initiate(undefined, { headers: { cookie: 'kilo-web-session=a' } }));
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(authorityRead).not.toHaveBeenCalled();
    expect(store).toHaveBeenCalledWith(
      location.searchParams.get('state'),
      AUTHORITY,
      { kind: 'uts_start' },
      600
    );
  });

  test('starts under a missing-credential authority even with a live reservation', async () => {
    state.mockResolvedValue({
      state: { status: 'signed_out' },
      authorityRead: { kind: 'missing_credential', authority: AUTHORITY },
    });
    reservationLive.mockReturnValue(true);
    const response = await GET(initiate(undefined, { headers: { cookie: 'kilo-web-session=a' } }));
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(recover).not.toHaveBeenCalled();
    expect(binding).not.toHaveBeenCalled();
    expect(store).toHaveBeenCalledWith(
      location.searchParams.get('state'),
      AUTHORITY,
      { kind: 'uts_start' },
      600
    );
  });

  test('runs no session check without a UTS or NextAuth session cookie', async () => {
    await GET(initiate(undefined, { headers: { cookie: 'kilo-web-binding-x=only-binding' } }));
    expect(state).not.toHaveBeenCalled();
    expect(authorityRead).toHaveBeenCalled();
  });

  test('checks the session state for a scoped authority cookie alone', async () => {
    signedIn('uts');
    const cookie = `kilo-web-authority-${AUTHORITY.generation}=credential`;
    const response = await GET(initiate(undefined, { headers: { cookie } }));
    expect(state).toHaveBeenCalled();
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${APP}/`);
    expect(store).not.toHaveBeenCalled();
  });

  test('never starts a transaction while another tab holds a live reservation', async () => {
    reservationLive.mockReturnValue(true);
    const response = await GET(initiate());
    expect(response.status).toBe(503);
    expect(store).not.toHaveBeenCalled();
  });

  test('mints a fresh binding even while a reservation is live', async () => {
    authorityRead.mockResolvedValue({ kind: 'unbound' });
    reservationLive.mockReturnValue(true);
    const response = await GET(initiate());
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(reservationLive).not.toHaveBeenCalled();
    expect(binding).toHaveBeenCalledWith(false, location.searchParams.get('state'), 600);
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

  test('answers a retryable 503 when the sign-in state cannot be read', async () => {
    state.mockResolvedValue({ state: { status: 'unavailable', retryAfterSeconds: 12 } });
    const response = await GET(initiate(undefined, { headers: { cookie: 'kilo-web-session=a' } }));
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('12');
    const html = await response.text();
    expect(html).toContain('Could not check your sign-in. Reload this page to try again.');
    expect(html).toContain('Try again');
    expect(html).toContain('Wait 12 seconds, then try again.');
    expect(html).toContain(`href="/api/auth/uts/sso/initiate?connection_id=${CONNECTION}"`);
    expect(html).toContain(`href="${APP}/users/sign_in?sso=true"`);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('sends a deployment without UTS browser sign-in to the Enterprise SSO page', async () => {
    const saved = {
      vercel: process.env.VERCEL,
      environment: process.env.VERCEL_ENV,
      target: process.env.VERCEL_TARGET_ENV,
    };
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
    try {
      const response = await GET(initiate());
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(`${APP_URL}/users/sign_in?sso=true`);
      expect(response.headers.getSetCookie()).toEqual([]);
    } finally {
      if (saved.vercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = saved.vercel;
      if (saved.environment === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = saved.environment;
      if (saved.target === undefined) delete process.env.VERCEL_TARGET_ENV;
      else process.env.VERCEL_TARGET_ENV = saved.target;
    }
  });
});

describe('a signed-in browser', () => {
  test.each(['uts', 'nextauth'] as const)(
    'keeps its %s session and starts nothing',
    async family => {
      signedIn(family);
      const cookie = family === 'uts' ? 'kilo-web-session=a' : 'next-auth.session-token=a';
      const response = await GET(initiate(undefined, { headers: { cookie } }));
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(`${APP}/`);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(store).not.toHaveBeenCalled();
    }
  );

  test('still starts nothing when the connection is malformed', async () => {
    signedIn('uts');
    const response = await GET(
      initiate('connection_id=conn_', { headers: { cookie: 'kilo-web-session=a' } })
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${APP}/users/sign_in?sso=true`);
  });
});

describe('another origin', () => {
  test('refuses a request whose Host is not the app origin', async () => {
    const response = await GET(initiate(undefined, { headers: { host: 'evil.example' } }));
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    const html403 = await response.text();
    expect(html403).toContain('Start the sign-in from the app.');
    expect(html403).toContain(`href="${APP}/users/sign_in?sso=true"`);
    expect(html403).toContain(`href="${APP}/"`);
    expect(state).not.toHaveBeenCalled();
  });
});

describe('Fetch Metadata', () => {
  test('admits a cross-site WorkOS document navigation', async () => {
    const response = await GET(
      initiate(undefined, {
        headers: { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' },
      })
    );
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location') ?? '').origin).toBe(ISSUER);
  });

  test('refuses an explicit subresource request before it writes anything', async () => {
    const response = await GET(
      initiate(undefined, {
        headers: { 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' },
      })
    );
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(state).not.toHaveBeenCalled();
    expect(authorityRead).not.toHaveBeenCalled();
    expect(binding).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });
});

describe('signup JA4 forwarding on /api/auth/uts/sso/initiate', () => {
  const JA4 = '  T13D1516H2_8DAAF6CAFE  ';
  const CANONICAL_JA4 = 't13d1516h2_8daaf6cafe';
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    jest.mocked(stsServiceTokenWithin).mockReset();
    jest.mocked(stsServiceTokenWithin).mockResolvedValue('sts-sso-ja4-token');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('forwards canonical JA4 with the exact transaction tuple on the final UTS redirect', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = jest.fn(async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const response = await GET(initiate(undefined, { headers: { 'x-vercel-ja4-digest': JA4 } }));
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe(ISSUER);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${ISSUER}/internal/signup-ja4`);
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe(
      'Bearer sts-sso-ja4-token'
    );
    const sentBody = calls[0]?.init?.body;
    expect(typeof sentBody).toBe('string');
    expect(JSON.parse(typeof sentBody === 'string' ? sentBody : '')).toEqual({
      state: location.searchParams.get('state'),
      code_challenge: location.searchParams.get('code_challenge'),
      ja4: CANONICAL_JA4,
    });
  });

  test('forwards on unbound start, skips without a JA4 digest or on signed-in paths, and fails open on 404', async () => {
    const calls: string[] = [];
    globalThis.fetch = jest.fn(async input => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    await GET(initiate(undefined));
    expect(calls).toHaveLength(0);

    authorityRead.mockResolvedValueOnce({ kind: 'unbound' });
    const unboundStart = await GET(
      initiate(undefined, { headers: { 'x-vercel-ja4-digest': JA4 } })
    );
    expect(unboundStart.status).toBe(303);
    expect(calls).toHaveLength(1);

    signedIn('uts');
    await GET(
      initiate(undefined, {
        headers: { 'x-vercel-ja4-digest': JA4, cookie: 'kilo-web-session=a' },
      })
    );
    expect(calls).toHaveLength(1);

    state.mockResolvedValue({ state: { status: 'signed_out' } });
    const failedOpen = await GET(initiate(undefined, { headers: { 'x-vercel-ja4-digest': JA4 } }));
    expect(failedOpen.status).toBe(303);
    expect(new URL(failedOpen.headers.get('location') ?? '').origin).toBe(ISSUER);
    expect(failedOpen.headers.getSetCookie().length).toBeGreaterThan(0);
    expect(calls).toHaveLength(2);
  });

  test('returns 429 before DB insert when uts-browser-start is limited, and fails open on unavailable', async () => {
    authorityRead.mockResolvedValueOnce({ kind: 'unbound' });
    jest.mocked(isUtsBrowserStartRateLimited).mockResolvedValueOnce(true);
    const limitedUnbound = await GET(initiate(undefined));
    expect(limitedUnbound.status).toBe(429);
    expect(binding).not.toHaveBeenCalled();

    authorityRead.mockResolvedValueOnce({ kind: 'initial', authority: AUTHORITY });
    jest.mocked(isUtsBrowserStartRateLimited).mockResolvedValueOnce(true);
    const limitedBound = await GET(initiate(undefined));
    expect(limitedBound.status).toBe(429);
    expect(store).not.toHaveBeenCalled();

    authorityRead.mockResolvedValueOnce({ kind: 'unbound' });
    jest.mocked(isUtsBrowserStartRateLimited).mockResolvedValueOnce(false);
    const failedOpen = await GET(initiate(undefined));
    expect(failedOpen.status).toBe(303);
    expect(binding).toHaveBeenCalledTimes(1);
  });

  test('returns 429 when storeBrowserContinuation rejects at the uts_start live cap', async () => {
    authorityRead.mockResolvedValueOnce({ kind: 'initial', authority: AUTHORITY });
    store.mockResolvedValueOnce(false);
    const response = await GET(initiate(undefined));
    expect(response.status).toBe(429);
    expect(store).toHaveBeenCalledTimes(1);
  });
});

describe('JA4 registration waits for the authority write outcome on initiate', () => {
  const JA4 = 't13d1516h2_8daaf6cafe';
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    jest.mocked(stsServiceTokenWithin).mockReset();
    jest.mocked(stsServiceTokenWithin).mockResolvedValue('sts-sso-ja4-token');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function flushEventLoop(): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
  }

  test.each(['create_binding', 'recover_authority', 'store_continuation'] as const)(
    '%s starts the JA4 fetch only after the DB write succeeds and waits for it',
    async operation => {
      const dbGate = Promise.withResolvers<unknown>();
      const ja4Gate = Promise.withResolvers<Response>();
      const fetchCalls: Array<{ url: string; body: string | null }> = [];
      globalThis.fetch = jest.fn(async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchCalls.push({
          url,
          body: typeof init?.body === 'string' ? init.body : null,
        });
        return ja4Gate.promise;
      }) as typeof fetch;

      if (operation === 'create_binding') {
        authorityRead.mockResolvedValue({ kind: 'unbound' });
        binding.mockReturnValue(
          dbGate.promise as unknown as ReturnType<typeof createBrowserBindingWithContinuation>
        );
      } else if (operation === 'recover_authority') {
        authorityRead.mockResolvedValue({ kind: 'ended', authority: ENDED });
        recover.mockReturnValue(
          dbGate.promise as unknown as ReturnType<typeof recoverBrowserAuthority>
        );
      } else {
        authorityRead.mockResolvedValue({ kind: 'initial', authority: AUTHORITY });
        store.mockReturnValue(
          dbGate.promise as unknown as ReturnType<typeof storeBrowserContinuation>
        );
      }

      const responsePromise = GET(initiate(undefined, { headers: { 'x-vercel-ja4-digest': JA4 } }));

      // While the database write is pending, no JA4 registration may be sent.
      await flushEventLoop();
      expect(fetchCalls).toHaveLength(0);

      if (operation === 'create_binding') {
        dbGate.resolve({ cookie: 'kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax' });
      } else if (operation === 'recover_authority') {
        dbGate.resolve({ authority: AUTHORITY, setCookies: [] });
      } else {
        dbGate.resolve(true);
      }
      await flushEventLoop();
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]?.url).toBe(`${ISSUER}/internal/signup-ja4`);
      const sentBody = JSON.parse(fetchCalls[0]?.body ?? '{}');
      expect(sentBody.ja4).toBe(JA4);
      // The request must not have produced a redirect while the JA4 fetch is pending.
      const pending = await Promise.race([
        responsePromise.then(() => 'settled' as const),
        flushEventLoop().then(() => 'pending' as const),
      ]);
      expect(pending).toBe('pending');

      ja4Gate.resolve(new Response(null, { status: 204 }));
      const response = await responsePromise;
      expect(response.status).toBe(303);
      const location = new URL(response.headers.get('location') ?? '');
      expect(sentBody.state).toBe(location.searchParams.get('state'));
      expect(sentBody.code_challenge).toBe(location.searchParams.get('code_challenge'));
      expect(fetchCalls).toHaveLength(1);
    }
  );

  test.each([
    ['create_binding', 503, 'reject'],
    ['recover_authority', 503, 'undefined'],
    ['store_continuation', 429, 'false'],
  ] as const)(
    'a %s refusal answers %s without starting JA4 registration',
    async (operation, expectedStatus, outcome) => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const dbGate = Promise.withResolvers<unknown>();
      const fetchCalls: string[] = [];
      if (operation === 'create_binding') {
        authorityRead.mockResolvedValue({ kind: 'unbound' });
        binding.mockReturnValue(
          dbGate.promise as unknown as ReturnType<typeof createBrowserBindingWithContinuation>
        );
      } else if (operation === 'recover_authority') {
        authorityRead.mockResolvedValue({ kind: 'ended', authority: ENDED });
        recover.mockReturnValue(
          dbGate.promise as unknown as ReturnType<typeof recoverBrowserAuthority>
        );
      } else {
        authorityRead.mockResolvedValue({ kind: 'initial', authority: AUTHORITY });
        store.mockReturnValue(
          dbGate.promise as unknown as ReturnType<typeof storeBrowserContinuation>
        );
      }
      globalThis.fetch = jest.fn(input => {
        fetchCalls.push(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        );
        return Promise.resolve(new Response(null, { status: 204 }));
      }) as typeof fetch;
      try {
        const responsePromise = GET(
          initiate(undefined, { headers: { 'x-vercel-ja4-digest': JA4 } })
        );
        await flushEventLoop();
        expect(fetchCalls).toHaveLength(0);

        if (outcome === 'reject') dbGate.reject(new Error('binding failed'));
        else if (outcome === 'undefined') dbGate.resolve(undefined);
        else dbGate.resolve(false);
        const response = await responsePromise;
        expect(response.status).toBe(expectedStatus);
        expect(response.headers.get('location')).toBeNull();
        expect(fetchCalls).toHaveLength(0);
        if (operation === 'create_binding') {
          expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
            tags: {
              route: '/api/auth/uts/sso/initiate',
              operation: 'create_binding',
              errorName: 'Error',
            },
          });
        }
      } finally {
        errorSpy.mockRestore();
      }
    }
  );
});

describe('unexpected error reporting on /api/auth/uts/sso/initiate', () => {
  function errorEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
    return spy.mock.calls.flatMap(call => {
      try {
        const parsed = JSON.parse(String(call[0]));
        return parsed?.event === 'uts.sso_initiate.error' ? [parsed] : [];
      } catch {
        return [];
      }
    });
  }

  test.each<[string, () => void | Promise<void>]>([
    ['read_authority', () => authorityRead.mockRejectedValueOnce(new Error('read secret'))],
    [
      'rate_limit',
      () => {
        authorityRead.mockResolvedValueOnce({ kind: 'unbound' });
        jest.mocked(isUtsBrowserStartRateLimited).mockRejectedValueOnce(new Error('rate secret'));
      },
    ],
    [
      'start_sign_in',
      () => {
        authorityRead.mockResolvedValueOnce({ kind: 'unbound' });
        jest.mocked(startBrowserSignIn).mockImplementationOnce(() => {
          throw new Error('start secret');
        });
      },
    ],
    [
      'create_binding',
      () => {
        authorityRead.mockResolvedValueOnce({ kind: 'unbound' });
        binding.mockRejectedValueOnce(new Error('binding secret'));
      },
    ],
    [
      'recover_authority',
      () => {
        authorityRead.mockResolvedValueOnce({ kind: 'ended', authority: ENDED });
        recover.mockRejectedValueOnce(new Error('recovery secret'));
      },
    ],
    [
      'store_continuation',
      () => {
        authorityRead.mockResolvedValueOnce({ kind: 'initial', authority: AUTHORITY });
        store.mockRejectedValueOnce(new Error('store secret'));
      },
    ],
  ])(
    'unexpected %s failure returns 503 and reports bounded error attribution',
    async (operation, arrange) => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await arrange();
        const response = await GET(initiate(undefined, { headers: { cookie: 'session=secret' } }));
        expect(response.status).toBe(503);
        const events = errorEvents(errorSpy);
        expect(events).toHaveLength(1);
        expect(events[0]).toEqual({
          event: 'uts.sso_initiate.error',
          route: '/api/auth/uts/sso/initiate',
          operation,
          errorName: 'Error',
        });
        const logged = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logged).not.toContain('secret');
        expect(logged).not.toContain(CONNECTION);
        expect(captureException).toHaveBeenCalledTimes(1);
        expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
          tags: { route: '/api/auth/uts/sso/initiate', operation, errorName: 'Error' },
        });
      } finally {
        errorSpy.mockRestore();
      }
    }
  );

  test('reports PostgreSQL SQLSTATE without leaking error messages or request values', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = Object.assign(new Error(`connection=${CONNECTION} database secret`), {
      cause: { code: '23505' },
    });
    try {
      authorityRead.mockResolvedValueOnce({ kind: 'unbound' });
      binding.mockRejectedValueOnce(failure);
      const response = await GET(initiate(undefined, { headers: { cookie: 'session=secret' } }));
      expect(response.status).toBe(503);
      const events = errorEvents(errorSpy);
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        event: 'uts.sso_initiate.error',
        route: '/api/auth/uts/sso/initiate',
        operation: 'create_binding',
        errorName: 'Error',
        errorCode: '23505',
      });
      const logged = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
      expect(logged).not.toContain('database secret');
      expect(logged).not.toContain(CONNECTION);
      expect(captureException).toHaveBeenCalledTimes(1);
      const [reportedError, options] = jest.mocked(captureException).mock.calls[0] ?? [];
      expect(reportedError).not.toBe(failure);
      expect(reportedError).toBeInstanceOf(Error);
      expect((reportedError as Error).message).toBe('UTS SSO initiate failed: create_binding');
      expect((reportedError as Error).name).toBe('Error');
      expect(options).toEqual({
        tags: {
          route: '/api/auth/uts/sso/initiate',
          operation: 'create_binding',
          errorName: 'Error',
          errorCode: '23505',
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  test.each([
    ['a non-Error throw', 'sensitive string throw', 'NonError'],
    [
      'a malformed error name',
      Object.assign(new Error('secret message'), { name: 'bad name secret=value' }),
      'Error',
    ],
  ])('reports %s with a bounded error name', async (_label, thrown, expectedName) => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      authorityRead.mockRejectedValueOnce(thrown);
      const response = await GET(initiate());
      expect(response.status).toBe(503);
      const events = errorEvents(errorSpy);
      expect(events).toHaveLength(1);
      expect(events[0]?.errorName).toBe(expectedName);
      expect(events[0]).not.toHaveProperty('errorCode');
      expect(captureException).toHaveBeenCalledTimes(1);
      const [reportedError, options] = jest.mocked(captureException).mock.calls[0] ?? [];
      expect(reportedError).not.toBe(thrown);
      expect(reportedError).toBeInstanceOf(Error);
      expect((reportedError as Error).message).toBe('UTS SSO initiate failed: read_authority');
      expect((reportedError as Error).name).toBe(expectedName);
      expect(options).toEqual({
        tags: {
          route: '/api/auth/uts/sso/initiate',
          operation: 'read_authority',
          errorName: expectedName,
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('canary markers in error fields and connection identifiers never reach logs or Sentry', async () => {
    const canary = 'CANARY_PII_MARKER_7f3a';
    const makeFailure = () => {
      const failure = new Error(`${canary} message`) as Error &
        Record<string, unknown> & {
          cause?: unknown;
        };
      failure.name = CONNECTION;
      failure.stack = `${canary} stack`;
      failure.cause = new Error(`${canary} cause`);
      failure.extra = canary;
      return failure;
    };

    for (const thrown of [makeFailure(), { canary, name: CONNECTION }]) {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      jest.mocked(captureException).mockClear();
      try {
        authorityRead.mockRejectedValueOnce(thrown);
        const response = await GET(initiate());
        expect(response.status).toBe(503);

        const logged = errorSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logged).not.toContain(canary);
        expect(logged).not.toContain(CONNECTION);
        const events = errorEvents(errorSpy);
        expect(events).toHaveLength(1);
        expect(events[0]?.errorName).toBe(thrown instanceof Error ? 'Error' : 'NonError');

        expect(captureException).toHaveBeenCalledTimes(1);
        const [reportedError, options] = jest.mocked(captureException).mock.calls[0] ?? [];
        expect(reportedError).not.toBe(thrown);
        expect(reportedError).toBeInstanceOf(Error);
        const reported = reportedError as Error;
        expect(reported.message).toBe('UTS SSO initiate failed: read_authority');
        expect(reported.name).toBe(thrown instanceof Error ? 'Error' : 'NonError');
        expect((reported as Error & { cause?: unknown }).cause).toBeUndefined();
        expect(
          Object.getOwnPropertyNames(reported).filter(
            key => !['stack', 'message', 'name'].includes(key)
          )
        ).toEqual([]);
        expect(options).toEqual({
          tags: {
            route: '/api/auth/uts/sso/initiate',
            operation: 'read_authority',
            errorName: thrown instanceof Error ? 'Error' : 'NonError',
          },
        });
        const captured = JSON.stringify({
          message: reported.message,
          name: reported.name,
          stack: reported.stack,
          options,
        });
        expect(captured).not.toContain(canary);
        expect(captured).not.toContain(CONNECTION);
      } finally {
        errorSpy.mockRestore();
      }
    }
  });

  test('expected 503 and 429 outcomes are not reported as unexpected errors', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      authorityRead.mockResolvedValueOnce({ kind: 'unavailable' });
      expect((await GET(initiate())).status).toBe(503);

      authorityRead.mockResolvedValueOnce({ kind: 'initial', authority: AUTHORITY });
      reservationLive.mockReturnValueOnce(true);
      expect((await GET(initiate())).status).toBe(503);

      authorityRead.mockResolvedValueOnce({ kind: 'ended', authority: ENDED });
      recover.mockResolvedValueOnce(undefined);
      expect((await GET(initiate())).status).toBe(503);

      authorityRead.mockResolvedValueOnce({ kind: 'unbound' });
      jest.mocked(isUtsBrowserStartRateLimited).mockResolvedValueOnce(true);
      expect((await GET(initiate())).status).toBe(429);

      authorityRead.mockResolvedValueOnce({ kind: 'initial', authority: AUTHORITY });
      store.mockResolvedValueOnce(false);
      expect((await GET(initiate())).status).toBe(429);

      expect(errorEvents(errorSpy)).toEqual([]);
      expect(captureException).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
