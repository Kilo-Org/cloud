import { NextRequest } from 'next/server';
import {
  LEGACY_BROWSER_CONFIRM_PATH,
  LEGACY_OAUTH_PKCE_COOKIE,
  legacyBrowserAttempt,
  parkLegacyBrowserVerification,
  withLegacyBrowserAttempt,
  type LegacyBrowserFacts,
} from './legacy-browser-attempt';
import {
  readBrowserAuthority,
  readBrowserContinuation,
  replaceOAuthStartWithVerification,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const mockFrameworkCookie = jest.fn<string | undefined, [string]>();

jest.mock('next/headers', () => ({
  cookies: () => ({
    get(name: string) {
      const value = mockFrameworkCookie(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: jest.fn(),
  readBrowserContinuation: jest.fn(),
  replaceOAuthStartWithVerification: jest.fn(),
  storeBrowserContinuation: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({ appOrigin: 'https://app.example.test', environment: 'staging' }),
}));

const app = 'https://app.example.test';
const authorization = 'https://issuer.example.test/authorize';
const sealedPkce = 'sealed.pkce.fixture';
const checkedState = 'checked-state-fixture';
const authority = {
  binding_hash: 'binding-fixture',
  generation: 'd1d235bd-0ca4-46b0-bc85-074fcacbb2f3',
  reservation_hash: null,
} as BrowserAuthority;

function request(path: string, headers: Record<string, string> = {}, body?: URLSearchParams) {
  return new NextRequest(`${app}/api/auth/${path}`, {
    method: body === undefined && !path.startsWith('signin/') ? 'GET' : 'POST',
    headers: { origin: app, ...headers },
    body,
  });
}

function providerStart(location: string, setCookie?: string, json = false): Response {
  const headers = new Headers();
  if (setCookie) headers.set('set-cookie', setCookie);
  if (json) return Response.json({ url: location }, { headers });
  headers.set('location', location);
  return new Response(null, { status: 302, headers });
}

function verifiedFacts(provider: LegacyBrowserFacts['account']['provider']): LegacyBrowserFacts {
  return {
    account: {
      provider,
      provider_account_id: 'provider-subject-fixture',
      google_user_email: 'fixture@example.test',
      google_user_name: 'Fixture',
      google_user_image_url: '',
      hosted_domain: null,
    },
    verifiedEmail: true,
    githubMailboxProof: null,
    returnPath: '/profile',
  };
}

function afterFrameworkVerification(provider: LegacyBrowserFacts['account']['provider']) {
  return async () => {
    const location = await parkLegacyBrowserVerification(verifiedFacts(provider), null, null);
    return new Response(null, {
      status: 302,
      headers: { location: location ?? '/users/sign_in?error=SIGN-IN-UNFINISHED' },
    });
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority });
  jest.mocked(replaceOAuthStartWithVerification).mockResolvedValue(true);
});

function startWasSavedFor(provider: string): string {
  const [key] = jest.mocked(storeBrowserContinuation).mock.calls[0];
  jest.mocked(readBrowserContinuation).mockImplementation(async supplied =>
    supplied === key
      ? {
          proof_hash: 'stored-digest-fixture',
          binding_hash: authority.binding_hash,
          generation: authority.generation,
          kind: 'oauth_start',
          facts: provider,
          user_id: null,
          captcha_guid: null,
          expires_at: '2026-12-31T00:00:00.000Z',
        }
      : undefined
  );
  return key;
}

test('Apple correlates the exact checked PKCE cookie without the Lax browser binder or a state parameter', async () => {
  const pkce = `${LEGACY_OAUTH_PKCE_COOKIE}=${sealedPkce}; Path=/; HttpOnly; Secure; SameSite=None`;
  const redirected = await withLegacyBrowserAttempt(
    request('signin/apple'),
    ['signin', 'apple'],
    async () =>
      providerStart(
        `${authorization}?code_challenge=fixture&code_challenge_method=S256`,
        pkce,
        true
      )
  );
  expect(redirected.headers.getSetCookie()).toEqual([pkce]);
  const correlation = startWasSavedFor('apple');
  expect(correlation).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(jest.mocked(storeBrowserContinuation).mock.calls)).not.toContain(
    sealedPkce
  );
  jest.mocked(readBrowserAuthority).mockClear();
  mockFrameworkCookie.mockImplementation(name =>
    name === LEGACY_OAUTH_PKCE_COOKIE ? sealedPkce : undefined
  );

  const response = await withLegacyBrowserAttempt(
    request(
      'callback/apple',
      {
        origin: 'https://issuer.example.test',
        cookie: `${LEGACY_OAUTH_PKCE_COOKIE}=${sealedPkce}`,
        'sec-fetch-site': 'cross-site',
      },
      new URLSearchParams({ code: 'fixture' })
    ),
    ['callback', 'apple'],
    afterFrameworkVerification('apple')
  );
  expect(response.headers.get('location')).toBe(LEGACY_BROWSER_CONFIRM_PATH);
  expect(jest.mocked(readBrowserAuthority)).not.toHaveBeenCalled();
  expect(readBrowserContinuation).toHaveBeenCalledWith(correlation, 'oauth_start');
  expect(replaceOAuthStartWithVerification).toHaveBeenCalledWith(
    correlation,
    expect.any(String),
    expect.objectContaining({
      binding_hash: authority.binding_hash,
      generation: authority.generation,
    }),
    verifiedFacts('apple'),
    null,
    null
  );
  expect(response.headers.getSetCookie()).toHaveLength(1);
  expect(response.headers.getSetCookie()[0]).toContain(
    'Max-Age=120; HttpOnly; SameSite=Lax; Secure'
  );
  expect(response.headers.getSetCookie()[0]).not.toContain(sealedPkce);
});

test.each(['unknown', 'duplicate', 'different-framework-value'])(
  'Apple does not park a %s PKCE cookie',
  async reason => {
    const pkce = `${LEGACY_OAUTH_PKCE_COOKIE}=${sealedPkce}`;
    await withLegacyBrowserAttempt(request('signin/apple'), ['signin', 'apple'], async () =>
      providerStart(
        `${authorization}?code_challenge=fixture&code_challenge_method=S256`,
        `${pkce}; Path=/; Secure`
      )
    );
    startWasSavedFor('apple');
    const cookie =
      reason === 'unknown'
        ? `${LEGACY_OAUTH_PKCE_COOKIE}=other.fixture`
        : reason === 'duplicate'
          ? `${pkce}; ${pkce}`
          : pkce;
    mockFrameworkCookie.mockReturnValue(reason === 'duplicate' ? sealedPkce : 'other.fixture');
    const response = await withLegacyBrowserAttempt(
      request(
        'callback/apple?state=not-a-fallback',
        { cookie },
        new URLSearchParams({ code: 'fixture' })
      ),
      ['callback', 'apple'],
      afterFrameworkVerification('apple')
    );
    expect(response.headers.get('location')).not.toBe(LEGACY_BROWSER_CONFIRM_PATH);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(replaceOAuthStartWithVerification).not.toHaveBeenCalled();
  }
);

test.each([
  'google',
  'gitlab',
  'anaconda',
  'claude',
  'github',
  'discord',
  'linkedin',
  'workos',
] as const)(
  '%s binds the checked state and parks only after framework verification',
  async provider => {
    const start = await withLegacyBrowserAttempt(
      request(`signin/${provider}`),
      ['signin', provider],
      async () => providerStart(`${authorization}?state=${checkedState}`)
    );
    expect(start.status).toBe(302);
    const correlation = startWasSavedFor(provider);
    expect(correlation).not.toBe(checkedState);
    const bounced = request(`callback/${provider}?state=${checkedState}`);
    const refused = await withLegacyBrowserAttempt(bounced, ['callback', provider], async () => {
      expect(legacyBrowserAttempt()?.savedStart?.correlation).toBe(correlation);
      return new Response(null, { status: 302, headers: { location: '/api/auth/error' } });
    });
    expect(refused.headers.getSetCookie()).toEqual([]);
    expect(replaceOAuthStartWithVerification).not.toHaveBeenCalled();
    const verified = await withLegacyBrowserAttempt(
      bounced,
      ['callback', provider],
      afterFrameworkVerification(provider)
    );
    expect(verified.headers.get('location')).toBe(LEGACY_BROWSER_CONFIRM_PATH);
  }
);

test('a state from another preset or a duplicate state cannot become a saved attempt', async () => {
  await withLegacyBrowserAttempt(request('signin/github'), ['signin', 'github'], async () =>
    providerStart(`${authorization}?state=${checkedState}`)
  );
  startWasSavedFor('github');
  for (const [provider, state] of [
    ['discord', checkedState],
    ['github', `${checkedState}&state=other`],
  ]) {
    await withLegacyBrowserAttempt(
      request(`callback/${provider}?state=${state}`),
      ['callback', provider],
      async () => {
        expect(legacyBrowserAttempt()?.savedStart).toBeNull();
        return new Response(null, { status: 302 });
      }
    );
  }
  expect(replaceOAuthStartWithVerification).not.toHaveBeenCalled();
});

test('missing correlation and unexpected raw session issuance emit no cookies', async () => {
  const unboundStart = await withLegacyBrowserAttempt(
    request('signin/github'),
    ['signin', 'github'],
    async () => providerStart(authorization, 'next-auth.csrf-token=fixture; Path=/')
  );
  expect(unboundStart.status).toBe(503);
  expect(unboundStart.headers.getSetCookie()).toEqual([]);
  expect(storeBrowserContinuation).not.toHaveBeenCalled();

  const issued = await withLegacyBrowserAttempt(
    request('callback/github'),
    ['callback', 'github'],
    async () => providerStart('/profile', 'next-auth.session-token=fixture; Path=/; HttpOnly')
  );
  expect(issued.status).toBe(503);
  expect(issued.headers.getSetCookie()).toEqual([]);
});
