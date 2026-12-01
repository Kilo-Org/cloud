import { createHash, createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import AppleProvider from 'next-auth/providers/apple';
import { decode, encode } from 'next-auth/jwt';
import {
  LEGACY_BROWSER_CONFIRM_PATH,
  LEGACY_OAUTH_PKCE_COOKIE,
  legacyBrowserAttempt,
  legacyOAuthAttemptOptions,
  parkLegacyBrowserVerification,
  pendingLegacyBrowserProof,
  withLegacyBrowserAttempt,
  type LegacyBrowserFacts,
} from './legacy-browser-attempt';
import {
  readBrowserAuthority,
  readBrowserContinuation,
  recoverBrowserAuthority,
  releaseBrowserAuthority,
  reserveBrowserAuthority,
  replaceOAuthStartWithVerification,
  storeBrowserContinuation,
  type BrowserAuthority,
  type BrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  browserCohortBucket,
  browserCohortCookieName,
  browserCohortLaunchCookieName,
  readBrowserCohortLaunch,
} from './browser-session-cohort';
import { MOVE_ACCOUNT_PATH } from './guided-migration-config';
import { PENDING_LINK_COOKIE } from './pending-link';

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
  readBrowserContinuation: jest.fn(),
  recoverBrowserAuthority: jest.fn(),
  releaseBrowserAuthority: jest.fn(),
  reserveBrowserAuthority: jest.fn(),
  replaceOAuthStartWithVerification: jest.fn(),
  storeBrowserContinuation: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({ appOrigin: 'https://app.example.test', environment: 'staging' }),
}));
jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/tokens'),
  readNextAuthSecret: async () => 'synthetic-cohort-secret',
}));
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

const app = 'https://app.example.test';
const authorization = 'https://issuer.example.test/authorize';
const secret = 'synthetic-signed-cookie-fixture';
const authority = {
  binding_hash: 'binding-fixture',
  generation: 'd1d235bd-0ca4-46b0-bc85-074fcacbb2f3',
  reservation_hash: null,
  reservation_action: null,
  reservation_expires_at: null,
  reservation_rotated: false,
} as BrowserAuthority;
const base = {
  providers: [AppleProvider({ clientId: 'synthetic', clientSecret: 'synthetic' })],
  cookies: {
    pkceCodeVerifier: {
      name: LEGACY_OAUTH_PKCE_COOKIE,
      options: { sameSite: 'none' as const, secure: true },
    },
  },
};

let stored: Map<string, BrowserContinuation>;
beforeEach(() => {
  jest.resetAllMocks();
  stored = new Map();
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.UTS_BROWSER_COHORT_KEY = 'synthetic-cohort-secret';
  delete process.env.UTS_BROWSER_SESSION_COHORT;
  delete process.env.UTS_GUIDED_ACCOUNT_MIGRATION;
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority });
  jest
    .mocked(storeBrowserContinuation)
    .mockImplementation(async (key, original, init, lifetime = 120) => {
      stored.set(key, {
        proof_hash: 'fixture',
        binding_hash: original.binding_hash,
        generation: original.generation,
        user_id: null,
        captcha_guid: null,
        facts: null,
        expires_at: new Date(Date.now() + lifetime * 1000).toISOString(),
        ...init,
      });
    });
  jest.mocked(readBrowserContinuation).mockImplementation(async (key, kind) => {
    const pending = stored.get(key);
    return pending?.kind === kind && Date.parse(pending.expires_at) > Date.now()
      ? pending
      : undefined;
  });
  jest
    .mocked(replaceOAuthStartWithVerification)
    .mockImplementation(async (key, proof, expected, facts) => {
      const row = stored.get(key);
      if (row?.binding_hash !== expected.binding_hash || row.generation !== expected.generation)
        return false;
      stored.delete(key);
      stored.set(proof, { ...row, kind: 'legacy_sign_in', facts });
      return true;
    });
});

function request(path: string, headers: Record<string, string> = {}, body?: URLSearchParams) {
  return new NextRequest(`${app}/api/auth/${path}`, {
    method: body === undefined && !path.startsWith('signin/') ? 'GET' : 'POST',
    headers: { origin: app, ...headers },
    body,
  });
}

type Provider = Exclude<LegacyBrowserFacts['account']['provider'], 'email' | 'fake-login'>;
function verifiedFacts(provider: Provider): LegacyBrowserFacts {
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
    returnPath: '/users/after-sign-in',
  };
}

const pair = (cookie: string) => cookie.split(';')[0];
const name = (cookie: string) => cookie.split('=')[0];

async function start(
  provider: Provider,
  state: string,
  returnTo = '/users/after-sign-in',
  mode: 'issue' | 'reauth' = 'issue',
  cookie?: string
) {
  const response = await withLegacyBrowserAttempt(
    request(
      `signin/${provider}`,
      cookie ? { cookie } : {},
      new URLSearchParams({ callbackUrl: returnTo })
    ),
    ['signin', provider],
    async (attempt, secure = false) => {
      if (!attempt) throw new Error('No checked framework attempt');
      const options = legacyOAuthAttemptOptions(base, attempt, secure);
      const stateCookie = options.cookies?.state;
      const pkce = options.cookies?.pkceCodeVerifier;
      if (!stateCookie || !pkce) throw new Error('Missing attempt cookie options');
      const headers = new Headers();
      for (const option of provider === 'apple' ? [stateCookie, pkce] : [stateCookie]) {
        const sealed = await encode({
          secret,
          salt: option.name,
          token: { value: state, provider },
        });
        headers.append(
          'set-cookie',
          `${option.name}=${sealed}; Path=/; HttpOnly; Secure; SameSite=${option.options.sameSite}; Max-Age=${option.options.maxAge}`
        );
      }
      if (provider === 'apple') {
        expect(options.providers[0]).toMatchObject({ checks: ['pkce', 'state'] });
        expect(base.providers[0]).toMatchObject({ checks: ['pkce'] });
        expect(stateCookie.name).toMatch(/^__Host-kilo-web-oauth-.*-state$/);
        expect(stateCookie.options).toMatchObject({
          sameSite: 'none',
          secure: true,
          httpOnly: true,
          path: '/',
          maxAge: 600,
        });
        expect(options.cookies?.callbackUrl?.options.sameSite).toBe('lax');
      } else expect(stateCookie.options.sameSite).toBe('lax');
      return Response.json({ url: `${authorization}?state=${state}` }, { headers });
    },
    mode
  );
  expect(response.status).toBe(200);
  return response;
}

function finish(
  provider: Provider,
  state: string,
  cookie: string,
  verified = true,
  mode: 'issue' | 'reauth' = 'issue'
) {
  const params = new URLSearchParams({ state, code: 'synthetic-code' });
  const bounced =
    provider === 'apple'
      ? request(
          'callback/apple',
          { cookie, origin: 'https://issuer.example.test', 'sec-fetch-site': 'cross-site' },
          params
        )
      : request(`callback/${provider}?${params}`, { cookie });
  return withLegacyBrowserAttempt(
    bounced,
    ['callback', provider],
    async (attempt, secure = false) => {
      if (!attempt || !verified)
        return new Response(null, { status: 302, headers: { location: '/api/auth/error' } });
      const options = legacyOAuthAttemptOptions(base, attempt, secure);
      const stateName = options.cookies?.state?.name;
      if (!stateName) throw new Error('Missing selected check');
      const stateValue = bounced.cookies.get(stateName)?.value;
      const check = await decode({ secret, salt: stateName, token: stateValue }).catch(() => null);
      if (check?.value !== state || check.provider !== provider)
        return new Response(null, { status: 403 });
      if (provider === 'apple') {
        const pkceName = options.cookies?.pkceCodeVerifier?.name;
        if (!pkceName) throw new Error('Missing selected PKCE check');
        const pkce = await decode({
          secret,
          salt: pkceName,
          token: bounced.cookies.get(pkceName)?.value,
        }).catch(() => null);
        if (pkce?.value !== state || pkce.provider !== provider)
          return new Response(null, { status: 403 });
      }
      expect(legacyBrowserAttempt()?.savedStart).toMatchObject({
        binding_hash: authority.binding_hash,
        generation: authority.generation,
      });
      const location = await parkLegacyBrowserVerification(verifiedFacts(provider), null, null);
      return new Response(null, { status: 302, headers: location === null ? {} : { location } });
    },
    mode
  );
}

test.each(['old first', 'old last'])(
  'Apple signed state/PKCE and completion proofs survive both starts: %s',
  async order => {
    const oldState = 'old-synthetic-state';
    const newState = 'new-synthetic-state';
    const old = await start('apple', oldState, `${app}/old?callbackPath=%2Fprofile`);
    const next = await start('apple', newState, '/new');
    const jar = new Map<string, string>();
    for (const response of order === 'old first' ? [old, next] : [next, old]) {
      for (const header of response.headers.getSetCookie()) jar.set(name(header), pair(header));
    }
    expect(jar.size).toBe(4);
    expect([...stored.values()].map(row => row.facts)).toEqual([
      {
        id: expect.any(String),
        provider: 'apple',
        mode: 'issue',
        returnPath: '/old?callbackPath=%2Fprofile',
      },
      { id: expect.any(String), provider: 'apple', mode: 'issue', returnPath: '/new' },
    ]);
    const cookie = [...jar.values()].join('; ');
    const proofs = await Promise.all([
      finish('apple', oldState, cookie),
      finish('apple', newState, cookie),
    ]);
    expect(proofs.map(reply => reply.status)).toEqual([302, 302]);
    expect(name(proofs[0].headers.getSetCookie()[0])).not.toBe(
      name(proofs[1].headers.getSetCookie()[0])
    );
    for (const reply of order === 'old first' ? proofs : [...proofs].reverse()) {
      const header = reply.headers.getSetCookie()[0];
      expect(header).toContain('Max-Age=120; HttpOnly; SameSite=Lax; Secure');
      jar.set(name(header), pair(header));
    }
    for (const reply of proofs) {
      const location = new URL(reply.headers.get('location') ?? '', app);
      expect(location.pathname).toBe(LEGACY_BROWSER_CONFIRM_PATH);
      expect(
        pendingLegacyBrowserProof(
          [...jar.values()].join('; '),
          true,
          authority.generation,
          location.searchParams.get('attempt')
        )
      ).toBe(pair(reply.headers.getSetCookie()[0]).split('=')[1]);
    }
    const replay = await finish('apple', oldState, cookie);
    expect(replay.status).toBe(503);
    expect(replay.headers.getSetCookie()).toEqual([]);
    expect(replaceOAuthStartWithVerification).toHaveBeenCalledTimes(2);
    expect([...stored.values()].map(row => row.facts)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ returnPath: '/old?callbackPath=%2Fprofile' }),
        expect.objectContaining({ returnPath: '/new' }),
      ])
    );
  }
);

test('Apple refuses expired, mismatched and duplicated state without parking', async () => {
  const first = await start('apple', 'first-synthetic-state');
  const second = await start('apple', 'second-synthetic-state');
  const cookies = (reply: Response) => reply.headers.getSetCookie().map(pair).join('; ');
  expect((await finish('apple', 'first-synthetic-state', cookies(second))).status).toBe(503);
  expect(
    (await finish('apple', 'first-synthetic-state', `${cookies(first)}; ${cookies(first)}`)).status
  ).toBe(503);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000);
  try {
    expect((await finish('apple', 'first-synthetic-state', cookies(first))).status).toBe(503);
  } finally {
    clock.mockRestore();
  }
  expect(replaceOAuthStartWithVerification).not.toHaveBeenCalled();
});

test.each([
  'google',
  'gitlab',
  'anaconda',
  'claude',
  'github',
  'discord',
  'linkedin',
  'workos',
] as const)('%s parks only after its own framework check', async provider => {
  const state = 'valid-synthetic-state';
  const started = await start(provider, state);
  const cookie = started.headers.getSetCookie().map(pair).join('; ');
  expect((await finish(provider, state, cookie, false)).headers.get('location')).toBe(
    '/api/auth/error'
  );
  expect(replaceOAuthStartWithVerification).not.toHaveBeenCalled();
  expect((await finish('apple', state, cookie)).status).toBe(503);
  expect((await finish(provider, state, cookie)).headers.get('location')).toContain(
    `${LEGACY_BROWSER_CONFIRM_PATH}?attempt=`
  );
  expect(replaceOAuthStartWithVerification).toHaveBeenCalledTimes(1);
});

test('missing correlation and unexpected raw session issuance emit no cookies', async () => {
  const uncorrelatedStart = await withLegacyBrowserAttempt(
    request('signin/github'),
    ['signin', 'github'],
    async () => Response.redirect(authorization)
  );
  expect(uncorrelatedStart.status).toBe(503);
  expect(uncorrelatedStart.headers.getSetCookie()).toEqual([]);
  expect(storeBrowserContinuation).not.toHaveBeenCalled();

  const started = await start('github', 'valid-synthetic-state');
  const issued = await withLegacyBrowserAttempt(
    request('callback/github?state=valid-synthetic-state', {
      cookie: started.headers.getSetCookie().map(pair).join('; '),
    }),
    ['callback', 'github'],
    async () =>
      new Response(null, {
        status: 302,
        headers: { 'set-cookie': 'next-auth.session-token=fixture; Path=/; HttpOnly' },
      })
  );
  expect(issued.status).toBe(503);
  expect(issued.headers.getSetCookie()).toEqual([]);
});

test('an inconsistent reservation refuses the provider start before calling the framework', async () => {
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({
    kind: 'initial',
    authority: { ...authority, reservation_action: 'issue' },
  });
  const handle = jest.fn(async () => Response.redirect(authorization));
  const response = await withLegacyBrowserAttempt(
    request('signin/apple'),
    ['signin', 'apple'],
    handle
  );
  expect(response.status).toBe(503);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(handle).not.toHaveBeenCalled();
  expect(storeBrowserContinuation).not.toHaveBeenCalled();
});

test('switch-off accepts only an ended generation and its own Apple attempt', async () => {
  const handle = jest.fn(async () => Response.redirect(authorization));
  const oldState = 'first-synthetic-state';
  const old = await start('apple', oldState, '/old');
  expect(
    (await withLegacyBrowserAttempt(request('signin/apple'), ['signin', 'apple'], handle, 'reauth'))
      .status
  ).toBe(503);
  expect(handle).not.toHaveBeenCalled();
  const ended = { ...authority, state: 'ended' } as const;
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'ended', authority: ended });
  expect(
    (
      await finish(
        'apple',
        oldState,
        old.headers.getSetCookie().map(pair).join('; '),
        true,
        'reauth'
      )
    ).status
  ).toBe(503);

  const state = 'reauth-synthetic-state';
  const fresh = await start('apple', state, 'https://other.example/private', 'reauth');
  const finished = await finish(
    'apple',
    state,
    fresh.headers.getSetCookie().map(pair).join('; '),
    true,
    'reauth'
  );
  expect(finished.headers.get('location')).toContain(`${LEGACY_BROWSER_CONFIRM_PATH}?attempt=`);
  expect([...stored.values()].find(row => row.kind === 'legacy_sign_in')?.facts).toEqual(
    expect.objectContaining({ returnPath: '/users/after-sign-in', scopedReauth: true })
  );
});

test('a winning legacy recovery settles all responses but issues only on a saved start or proof', async () => {
  const selected = {
    kind: 'recoverable',
    authority: { ...authority, state: 'live' },
    retirement: 'expired',
  } as const;
  const successor = {
    ...authority,
    state: 'ended',
    generation: '411f13f8-14b7-46db-935c-fa8db56784d3',
  } as const;
  const cookieName = `__Host-kilo-web-authority-${authority.generation}`;
  const cookie = `${cookieName}=old`;
  const clear = `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
  jest.mocked(readBrowserAuthority).mockResolvedValue(selected);
  const signin = request('signin/github', { cookie });
  const unexpectedIssue = 'next-auth.session-token=synthetic; Path=/; HttpOnly';
  const handle = jest.fn(async () => new Response(null, { status: 403 }));
  jest.mocked(recoverBrowserAuthority).mockResolvedValueOnce(undefined);
  const lost = await withLegacyBrowserAttempt(signin, ['signin', 'github'], handle);
  expect(lost.status).toBe(503);
  expect(lost.headers.getSetCookie()).toEqual([]);
  expect(handle).not.toHaveBeenCalled();
  jest
    .mocked(recoverBrowserAuthority)
    .mockResolvedValue({ authority: successor, setCookies: [clear] });
  const failed = await withLegacyBrowserAttempt(
    request('signin/github', { cookie }),
    ['signin', 'github'],
    async () => new Response(null, { status: 403, headers: { 'set-cookie': unexpectedIssue } })
  );
  expect(failed.status).toBe(403);
  expect(failed.headers.getSetCookie()).toEqual([clear]);
  expect(storeBrowserContinuation).not.toHaveBeenCalled();

  const thrown = await withLegacyBrowserAttempt(signin, ['signin', 'github'], async () => {
    throw new Error('synthetic framework failure');
  });
  expect(thrown.status).toBe(503);
  expect(thrown.headers.getSetCookie()).toEqual([clear]);
  const malformed = await withLegacyBrowserAttempt(
    signin,
    ['signin', 'github'],
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://[', 'set-cookie': unexpectedIssue },
      })
  );
  expect(malformed.status).toBe(503);
  expect(malformed.headers.getSetCookie()).toEqual([clear]);

  jest.mocked(storeBrowserContinuation).mockRejectedValueOnce(new Error('synthetic proof failure'));
  const unsaved = await withLegacyBrowserAttempt(
    signin,
    ['signin', 'github'],
    async (attempt, secure = false) => {
      if (!attempt) throw new Error('Missing synthetic attempt');
      const state = legacyOAuthAttemptOptions(base, attempt, secure).cookies?.state?.name;
      return Response.json(
        { url: `${authorization}?state=failed-synthetic-state` },
        {
          headers: { 'set-cookie': `${state}=synthetic; Path=/; Secure; HttpOnly` },
        }
      );
    }
  );
  expect(storeBrowserContinuation).toHaveBeenCalledTimes(1);
  expect(unsaved.status).toBe(503);
  expect(unsaved.headers.getSetCookie()).toEqual([clear]);
  const accepted = await start('github', 'recovered-synthetic-state', '/profile', 'issue', cookie);
  expect(accepted.headers.getSetCookie()).toEqual([expect.stringContaining('-state='), clear]);
  expect(recoverBrowserAuthority).toHaveBeenCalledWith(selected, cookie, true);
  expect([...stored.values()][0]?.generation).toBe(successor.generation);

  jest.mocked(reserveBrowserAuthority).mockResolvedValue(true);
  jest.mocked(releaseBrowserAuthority).mockResolvedValue(undefined);
  const credentialRefusal = await withLegacyBrowserAttempt(
    request('callback/email', { cookie }, new URLSearchParams({ token: 'synthetic' })),
    ['callback', 'email'],
    async () => new Response(null, { status: 403, headers: { 'set-cookie': unexpectedIssue } })
  );
  expect(credentialRefusal.status).toBe(503);
  expect(credentialRefusal.headers.getSetCookie()).toEqual([clear]);
  const email = await withLegacyBrowserAttempt(
    request('callback/email', { cookie }, new URLSearchParams({ token: 'synthetic' })),
    ['callback', 'email'],
    async () => {
      const github = verifiedFacts('github');
      const location = await parkLegacyBrowserVerification(
        { ...github, account: { ...github.account, provider: 'email' } },
        null,
        null
      );
      return new Response(null, { status: 302, headers: { location: location ?? '/refused' } });
    }
  );
  expect(email.status).toBe(302);
  expect(email.headers.get('location')).toContain(`${LEGACY_BROWSER_CONFIRM_PATH}?attempt=`);
  expect(email.headers.getSetCookie()).toEqual([
    expect.stringContaining(`kilo-web-sign-in-proof-${successor.generation}-`),
    clear,
  ]);
});

test.each([true, false])(
  'legacy re-clears the same old cookie after a lost recovery reply (handoff=%s)',
  async accepted => {
    const binding = 'b'.repeat(43);
    const bindingHash = createHash('sha256').update(binding).digest('hex');
    const oldName = `__Host-kilo-web-authority-${authority.generation}`;
    const cookie = `__Host-kilo-web-binding-${bindingHash}=${binding}; ${oldName}=old; next-auth.session-token=untagged`;
    const clear = `${oldName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
    const expired = { ...authority, binding_hash: bindingHash, state: 'live' } as const;
    const ended = {
      ...expired,
      generation: '37515db4-17a0-4687-9284-773b42f91114',
      state: 'ended',
    } as const;
    jest
      .mocked(readBrowserAuthority)
      .mockResolvedValueOnce({ kind: 'recoverable', authority: expired, retirement: 'expired' })
      .mockResolvedValueOnce({ kind: 'ended', authority: ended });
    jest
      .mocked(recoverBrowserAuthority)
      .mockResolvedValueOnce({ authority: ended, setCookies: [clear] });
    const ordinaryCookie = 'next-auth.callback-url=fixture; Path=/; HttpOnly';
    const refusal = () =>
      withLegacyBrowserAttempt(
        request('signin/github', { cookie }),
        ['signin', 'github'],
        async () => new Response(null, { status: 403, headers: { 'set-cookie': ordinaryCookie } })
      );
    const lost = await refusal();
    expect(lost.status).toBe(403);
    expect(lost.headers.getSetCookie()).toEqual([clear]);
    const retry = accepted
      ? await start('github', 'retry-synthetic-state', '/profile', 'issue', cookie)
      : await refusal();
    expect(retry.status).toBe(accepted ? 200 : 403);
    expect(retry.headers.getSetCookie()).toEqual([
      accepted ? expect.stringContaining('-state=') : ordinaryCookie,
      clear,
    ]);
    expect(jest.mocked(readBrowserAuthority).mock.calls).toEqual([
      [cookie, true],
      [cookie, true],
    ]);
    expect(recoverBrowserAuthority).toHaveBeenCalledTimes(1);
  }
);

const cohortId = (inside: boolean) => {
  for (let counter = 0; ; counter += 1) {
    const id = createHash('sha256').update(`cohort-${counter}`).digest('base64url');
    if (browserCohortBucket(id) < 10 === inside) return id;
  }
};
const cohortCookie = (inside = true) => {
  const id = cohortId(inside);
  return `${browserCohortCookieName(true)}=${id}.${createHmac('sha256', 'synthetic-cohort-secret')
    .update(`kilo-web browser cohort v1:${id}`)
    .digest('base64url')}`;
};
const launchCookie = (response: Response) =>
  response.headers.getSetCookie().find(value => value.startsWith('__Host-kilo-web-cohort-start-'));
const attemptOf = (cookie: string) => cookie.split('=')[0]?.replace('__Host-kilo-web-cohort-start-', '') ?? '';

test('a cohort stage starts an eligible OAuth sign-in through UTS once, with a bound proof', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  const handle = jest.fn(async () => Response.redirect(authorization));
  const response = await withLegacyBrowserAttempt(
    request(
      'signin/google',
      {},
      new URLSearchParams({ callbackUrl: '/users/after-sign-in?callbackPath=%2Fprofile' })
    ),
    ['signin', 'google'],
    handle
  );
  expect(response.status).toBe(200);
  expect(handle).not.toHaveBeenCalled();
  expect(storeBrowserContinuation).not.toHaveBeenCalled();
  const body = (await response.json()) as { url: string };
  const target = new URL(body.url, app);
  expect(target.pathname).toBe('/api/auth/uts/start');
  expect(target.searchParams.getAll('callbackPath')).toEqual([
    '/users/after-sign-in?callbackPath=%2Fprofile',
  ]);
  const assigned = response.headers
    .getSetCookie()
    .find(value => value.startsWith('__Host-kilo-web-cohort='));
  const launch = launchCookie(response);
  if (assigned === undefined || launch === undefined) throw new Error('Missing routing cookies');
  const attempt = target.searchParams.get('attempt') ?? '';
  expect(attempt).toBe(attemptOf(launch));
  expect(
    readBrowserCohortLaunch({
      secure: true,
      secret: 'synthetic-cohort-secret',
      cookieHeader: launch.split(';')[0] ?? '',
      attempt,
    })
  ).toEqual({
    attempt,
    cohortId: assigned.split(';')[0]?.split('=')[1]?.split('.')[0],
    subject: null,
    provider: 'google',
    returnPath: '/users/after-sign-in?callbackPath=%2Fprofile',
  });
});

test('a canary browser keeps its stable bucket and pins the legacy route before issuance', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'canary';
  const outside = await start(
    'github',
    'outside-synthetic-state',
    '/users/after-sign-in',
    'issue',
    cohortCookie(false)
  );
  expect(
    outside.headers.getSetCookie().some(value => value.startsWith('__Host-kilo-web-cohort='))
  ).toBe(false);
  expect([...stored.values()].map(row => row.facts)).toEqual([
    expect.objectContaining({ provider: 'github', cohort: 'legacy' }),
  ]);
  const inside = await start(
    'github',
    'inside-synthetic-state',
    '/users/after-sign-in',
    'issue',
    cohortCookie(true)
  );
  expect(inside.status).toBe(200);
  expect([...stored.values()].map(row => row.facts)).toEqual([
    expect.objectContaining({ provider: 'github', cohort: 'legacy' }),
  ]);
});

test('a legacy callback refuses an attempt the cohort routed to UTS', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'canary';
  const started = await start(
    'github',
    'pinned-synthetic-state',
    '/users/after-sign-in',
    'issue',
    cohortCookie(false)
  );
  const cookie = started.headers.getSetCookie().map(pair).join('; ');
  const pending = [...stored.values()].find(row => row.kind === 'oauth_start');
  if (!pending) throw new Error('Missing pinned attempt');
  pending.facts = { ...(pending.facts as Record<string, unknown>), cohort: 'uts' };
  expect((await finish('github', 'pinned-synthetic-state', cookie)).status).toBe(503);
  expect(replaceOAuthStartWithVerification).not.toHaveBeenCalled();
});

test('a verified staff browser takes the staff cohort and a demoted one does not', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'staff';
  const staffId = '2ad2e1dd-0a2b-4d71-8d33-6e6fb2a1c6f0';
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority: { ...authority, user_id: staffId, family: 'nextauth' },
    credential: 'credential-fixture',
  });
  jest.mocked(findUserById).mockResolvedValue({ id: staffId, is_admin: true } as never);
  const handle = jest.fn(async () => Response.redirect(authorization));
  const response = await withLegacyBrowserAttempt(
    request(
      'signin/google',
      {},
      new URLSearchParams({ callbackUrl: '/users/after-sign-in', email: 'staff@example.test' })
    ),
    ['signin', 'google'],
    handle
  );
  expect(response.status).toBe(200);
  expect(handle).not.toHaveBeenCalled();
  expect(findUserById).toHaveBeenCalledWith(staffId);

  jest.mocked(findUserById).mockResolvedValue({ id: staffId, is_admin: false } as never);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority });
  const demoted = await start(
    'google',
    'demoted-synthetic-state',
    '/users/after-sign-in',
    'issue',
    cohortCookie(false)
  );
  expect(demoted.status).toBe(200);
  expect([...stored.values()].map(row => row.facts)).toEqual([
    expect.objectContaining({ provider: 'google', cohort: 'legacy', cohortId: expect.any(String) }),
  ]);
});

test('SSO sign-in stays legacy even when everyone is in the cohort', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  const started = await start('workos', 'sso-synthetic-state');
  expect(started.status).toBe(200);
  expect([...stored.values()].map(row => row.facts)).toEqual([
    expect.not.objectContaining({ cohort: expect.anything() }),
  ]);
});

test('a signup or guided return stays legacy even when everyone is in the cohort', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  const signup = await start(
    'google',
    'signup-synthetic-state',
    '/users/after-sign-in?signup=true'
  );
  expect(signup.status).toBe(200);
  process.env.UTS_GUIDED_ACCOUNT_MIGRATION = 'on';
  const guided = await start(
    'google',
    'guided-synthetic-state',
    `/users/after-sign-in?${new URLSearchParams({ callbackPath: MOVE_ACCOUNT_PATH })}`
  );
  expect(guided.status).toBe(200);
  if (guided.status !== 200) return;
  expect([...stored.values()].map(row => row.facts)).toEqual([
    expect.not.objectContaining({ cohort: expect.anything() }),
    expect.not.objectContaining({ cohort: expect.anything() }),
  ]);
});

test('a device request or a pending link keeps its legacy route', async () => {
  process.env.UTS_BROWSER_SESSION_COHORT = 'all';
  const deviceReturn = `/users/after-sign-in?${new URLSearchParams({ callbackPath: '/device-auth?code=ABCD' })}`;
  const device = await start('google', 'device-synthetic-state', deviceReturn);
  expect(device.status).toBe(200);
  const pending = await start(
    'google',
    'pending-synthetic-state',
    '/users/after-sign-in',
    'issue',
    `${PENDING_LINK_COOKIE}=fixture`
  );
  expect(pending.status).toBe(200);
  expect([...stored.values()].map(row => row.facts)).toEqual([
    expect.not.objectContaining({ cohort: expect.anything() }),
    expect.not.objectContaining({ cohort: expect.anything() }),
  ]);
});
