import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import AppleProvider from 'next-auth/providers/apple';
import { decode, encode } from 'next-auth/jwt';
import { POST as nextAuthCallback } from '@/app/api/auth/[...nextauth]/route';
import { nextAuthHttpHandler } from '@/lib/user/next-auth-options';
import {
  consumeWorkOsProvenanceReceipt,
  LEGACY_BROWSER_CONFIRM_PATH,
  LEGACY_OAUTH_PKCE_COOKIE,
  legacyBrowserAttempt,
  legacyBrowserFactsSchema,
  legacyOAuthAttemptOptions,
  parkLegacyBrowserVerification,
  pendingLegacyBrowserProof,
  withLegacyBrowserAttempt,
  workosProvenanceProofHash,
  type LegacyBrowserFacts,
} from './legacy-browser-attempt';
import {
  deleteBrowserContinuation,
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
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import { WEB_OAUTH_AND_WORKOS_PROVIDERS } from '@kilocode/web-shared/lib/auth/constants';

jest.mock('@/lib/user/next-auth-options', () => ({ nextAuthHttpHandler: jest.fn() }));
jest.mock('@/lib/auth/web-sign-in-device', () => ({
  withWebSignInDevice: (_request: NextRequest, run: () => Promise<Response>) => run(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  consumeBrowserContinuation: jest.fn(),
  deleteBrowserContinuation: jest.fn(),
  readBrowserAuthority: jest.fn(),
  readBrowserContinuation: jest.fn(),
  recoverBrowserAuthority: jest.fn(),
  releaseBrowserAuthority: jest.fn(),
  reserveBrowserAuthority: jest.fn(),
  replaceOAuthStartWithVerification: jest.fn(),
  storeBrowserContinuation: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getBrowserSessionState: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    appOrigin: 'https://app.example.test',
    environment: 'development',
  }),
}));
jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/tokens'),
  readNextAuthSecret: async () => 'synthetic-cohort-secret',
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

const originalBrowserEnv = {
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};
let stored: Map<string, BrowserContinuation>;
beforeEach(() => {
  jest.resetAllMocks();
  stored = new Map();
  process.env.VERCEL = '1';
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_TARGET_ENV = 'preview';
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
      return true;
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

afterAll(() => {
  if (originalBrowserEnv.VERCEL === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = originalBrowserEnv.VERCEL;
  if (originalBrowserEnv.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = originalBrowserEnv.VERCEL_ENV;
  if (originalBrowserEnv.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = originalBrowserEnv.VERCEL_TARGET_ENV;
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
      // A WorkOS proof parks only with both verified ids; parking strips
      // them from the main row onto the sibling provenance receipt.
      ...(provider === 'workos'
        ? { organization_id: 'workos-org', connection_id: 'conn-123' }
        : {}),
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
  mode: 'issue' | 'reauth' | 'link' = 'issue'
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

test('legacy browser facts accept every derived Web OAuth provider and reject anthropic', () => {
  const facts = {
    account: {
      google_user_email: 'fixture@example.test',
      google_user_name: 'Fixture',
      google_user_image_url: '',
      hosted_domain: null,
      provider_account_id: 'provider-account-fixture',
    },
    verifiedEmail: true,
    githubMailboxProof: null,
    returnPath: '/users/after-sign-in',
  };
  for (const provider of WEB_OAUTH_AND_WORKOS_PROVIDERS) {
    expect(
      legacyBrowserFactsSchema.safeParse({
        ...facts,
        account: { ...facts.account, provider },
      }).success
    ).toBe(true);
  }
  expect(
    legacyBrowserFactsSchema.safeParse({
      ...facts,
      account: { ...facts.account, provider: 'anthropic' },
    }).success
  ).toBe(false);
});

test('a stored signup OAuth attempt is unavailable without a session', async () => {
  const state = 'retired-signup-state';
  const started = await start('github', state);
  const [row] = [...stored.values()];
  row.facts = { ...(row.facts as Record<string, unknown>), mode: 'signup' };
  const callback = await finish(
    'github',
    state,
    started.headers.getSetCookie().map(pair).join('; '),
    true,
    'link'
  );
  expect(callback.status).toBe(503);
  expect(callback.headers.get('location')).toBeNull();
  expect(callback.headers.getSetCookie()).toEqual([]);
});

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

test('Apple dispatches a saved link without the original rollout cookie or Web session', async () => {
  const state = 'cross-site-link-state';
  const started = await start('apple', state);
  for (const row of stored.values()) {
    row.facts = { ...(row.facts as object), mode: 'link', linkFingerprint: 'a'.repeat(64) };
  }
  jest.mocked(nextAuthHttpHandler).mockImplementation(async (_request, _context, options) => {
    const attempt = legacyBrowserAttempt();
    expect(attempt).toMatchObject({ mode: 'link', linkFingerprint: 'a'.repeat(64) });
    expect(options).toBeDefined();
    return Response.redirect(app);
  });
  const cookies = started.headers.getSetCookie().map(pair);
  const invoke = (cookie: string) =>
    nextAuthCallback(
      request(
        'callback/apple',
        { cookie, origin: 'https://issuer.example.test', 'sec-fetch-site': 'cross-site' },
        new URLSearchParams({ state, code: 'synthetic-code' })
      ),
      { params: Promise.resolve({ nextauth: ['callback', 'apple'] }) }
    );
  expect((await invoke(cookies.join('; '))).status).toBe(302);
  expect((await invoke(cookies.filter(value => value.includes('-state=')).join('; '))).status).toBe(
    503
  );
  expect(nextAuthHttpHandler).toHaveBeenCalledTimes(1);
});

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

test.each([
  ['/organizations/new?from=fallback', '/organizations/new?from=fallback'],
  ['https://other.example/signed-in', '/users/after-sign-in'],
])(
  'a scoped credentials fallback parks a safe return path (%s)',
  async (callbackUrl, returnPath) => {
    jest.mocked(readBrowserAuthority).mockResolvedValue({
      kind: 'ended',
      authority: { ...authority, state: 'ended' },
    });
    jest.mocked(reserveBrowserAuthority).mockResolvedValue(true);
    const facts = verifiedFacts('apple');
    const response = await withLegacyBrowserAttempt(
      request('callback/fake-login', {}, new URLSearchParams({ callbackUrl })),
      ['callback', 'fake-login'],
      async () => {
        const location = await parkLegacyBrowserVerification(
          { ...facts, account: { ...facts.account, provider: 'fake-login' } },
          null,
          null
        );
        return new Response(null, { status: 302, headers: location === null ? {} : { location } });
      },
      'reauth'
    );
    expect(response.headers.get('location')).toMatch(/^\/users\/sign_in\/finish\?attempt=/);
    expect([...stored.values()][0]?.facts).toMatchObject({ scopedReauth: true, returnPath });
  }
);

test.each<[string, URLSearchParams, string | undefined]>([
  [
    'a same-origin callback',
    new URLSearchParams({ callbackUrl: '/profile?tab=keys' }),
    '/profile?tab=keys',
  ],
  [
    'a cross-origin callback',
    new URLSearchParams({ callbackUrl: 'https://other.example/signed-in' }),
    '/users/after-sign-in',
  ],
  [
    'a duplicated callback',
    new URLSearchParams([
      ['callbackUrl', '/profile'],
      ['callbackUrl', '/other'],
    ]),
    undefined,
  ],
])('a magic link issue attempt carries the return path of %s', async (_case, body, returnPath) => {
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority });
  jest.mocked(reserveBrowserAuthority).mockResolvedValue(true);
  let seen: string | undefined = 'not-run';
  const response = await withLegacyBrowserAttempt(
    request('callback/email', {}, body),
    ['callback', 'email'],
    async () => {
      seen = legacyBrowserAttempt()?.returnPath;
      return Response.json({ url: '/users/after-sign-in' });
    },
    'issue'
  );
  expect(response.status).toBe(200);
  expect(seen).toBe(returnPath);
});

test('a parked WorkOS proof carries only the merge-base account keys', async () => {
  const state = 'workos-parked-keys-state';
  const started = await start('workos', state, '/users/after-sign-in');
  const cookieHeader = [
    'binding-marker=fixture',
    ...started.headers.getSetCookie().map(value => value.split(';')[0]),
  ].join('; ');
  const facts = verifiedFacts('workos');
  const params = new URLSearchParams({ state, code: 'synthetic-code' });
  const response = await withLegacyBrowserAttempt(
    request(`callback/workos?${params}`, { cookie: cookieHeader }),
    ['callback', 'workos'],
    async () => {
      const location = await parkLegacyBrowserVerification(
        {
          ...facts,
          account: {
            ...facts.account,
            organization_id: 'workos-org',
            connection_id: 'conn-123',
          },
        },
        null,
        null
      );
      return new Response(null, { status: 302, headers: location === null ? {} : { location } });
    }
  );
  expect(response.headers.get('location')).toMatch(/^\/users\/sign_in\/finish\?attempt=/);
  const rows = [...stored.values()].filter(row => row.kind === 'legacy_sign_in');
  const parked = rows.find(
    row => (row.facts as { account?: unknown } | null)?.account !== undefined
  );
  const parkedAccount = legacyBrowserFactsSchema.parse(parked?.facts).account;
  expect(parkedAccount).toEqual({
    provider: 'workos',
    provider_account_id: 'provider-subject-fixture',
    google_user_email: 'fixture@example.test',
    google_user_name: 'Fixture',
    google_user_image_url: '',
    hosted_domain: null,
  });
  expect(parkedAccount).not.toHaveProperty('organization_id');
  expect(parkedAccount).not.toHaveProperty('connection_id');
  // The sibling provenance receipt carries exactly the verified ids, keyed
  // by the domain-separated hash of the main proof's stored hash.
  const receiptRow = rows.find(
    row => (row.facts as { organizationId?: unknown } | null)?.organizationId !== undefined
  );
  expect(receiptRow?.facts).toEqual({ organizationId: 'workos-org', connectionId: 'conn-123' });
  const [receiptKey] = [...stored.entries()].find(([, row]) => row === receiptRow) ?? [];
  const mainProof = pair(response.headers.getSetCookie()[0] ?? '').split('=')[1] ?? '';
  expect(receiptKey).toBe(
    workosProvenanceProofHash(createHash('sha256').update(mainProof).digest('hex'))
  );
});

test('consumeWorkOsProvenanceReceipt returns the verified ids only for the bound generation', async () => {
  const proofHash = createHash('sha256').update('main-proof-fixture').digest('hex');
  const sibling = {
    proof_hash: workosProvenanceProofHash(proofHash),
    binding_hash: authority.binding_hash,
    generation: authority.generation,
    kind: 'legacy_sign_in',
    user_id: null,
    captcha_guid: null,
    facts: { organizationId: 'workos-org', connectionId: 'conn-123' },
    expires_at: new Date(Date.now() + 120_000).toISOString(),
  } satisfies BrowserContinuation;
  jest.mocked(deleteBrowserContinuation).mockResolvedValue(sibling);

  await expect(
    consumeWorkOsProvenanceReceipt(proofHash, authority.binding_hash, authority.generation)
  ).resolves.toEqual({ organizationId: 'workos-org', connectionId: 'conn-123' });
  expect(deleteBrowserContinuation).toHaveBeenCalledWith(
    workosProvenanceProofHash(proofHash),
    authority.binding_hash,
    authority.generation,
    'legacy_sign_in'
  );

  // The row guard rejects a receipt bound to another generation.
  jest.mocked(deleteBrowserContinuation).mockResolvedValue({
    ...sibling,
    generation: 'd1d235bd-0ca4-46b0-bc85-074fcacbb2f4',
  });
  await expect(
    consumeWorkOsProvenanceReceipt(proofHash, authority.binding_hash, authority.generation)
  ).resolves.toBeNull();
  jest.mocked(deleteBrowserContinuation).mockResolvedValue({ ...sibling, facts: { nope: 1 } });
  await expect(
    consumeWorkOsProvenanceReceipt(proofHash, authority.binding_hash, authority.generation)
  ).resolves.toBeNull();
  jest.mocked(deleteBrowserContinuation).mockResolvedValue(undefined);
  await expect(
    consumeWorkOsProvenanceReceipt(proofHash, authority.binding_hash, authority.generation)
  ).resolves.toBeNull();
});

test('a WorkOS proof without both verified ids is never parked', async () => {
  const state = 'workos-unverified-park-state';
  const started = await start('workos', state, '/users/after-sign-in');
  const cookieHeader = [
    'binding-marker=fixture',
    ...started.headers.getSetCookie().map(value => value.split(';')[0]),
  ].join('; ');
  const facts = verifiedFacts('workos');
  const params = new URLSearchParams({ state, code: 'synthetic-code' });
  const response = await withLegacyBrowserAttempt(
    request(`callback/workos?${params}`, { cookie: cookieHeader }),
    ['callback', 'workos'],
    async () => {
      const location = await parkLegacyBrowserVerification(
        { ...facts, account: { ...facts.account, organization_id: null } },
        null,
        null
      );
      return new Response(null, { status: 302, headers: location === null ? {} : { location } });
    }
  );
  expect(response.headers.get('location')).toBeNull();
  expect([...stored.values()].some(row => row.kind === 'legacy_sign_in')).toBe(false);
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

// The browser kept a live NextAuth generation whose session was revoked elsewhere (a rotated
// pepper): the app answers it as signed out, so the sign-in page offers a provider again.
const staleGeneration = '5b8f0f8e-7a43-4b4e-9b1c-3f2d6f1e9a01';
const stale = {
  ...authority,
  generation: staleGeneration,
  state: 'live',
  family: 'nextauth',
  user_id: 'synthetic-user',
  credential_hash: 'synthetic-credential-hash',
} as const;
const staleCookie = `__Host-kilo-web-authority-${staleGeneration}=synthetic-stale`;
const staleClear = `__Host-kilo-web-authority-${staleGeneration}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;

test('a reauth ends a signed-out NextAuth generation, then a Google sign-in finishes', async () => {
  const selected = { kind: 'current', authority: stale, credential: 'synthetic-stale' } as const;
  const ended = { ...authority, state: 'ended' } as const;
  jest.mocked(readBrowserAuthority).mockResolvedValue(selected);
  jest.mocked(getBrowserSessionState).mockResolvedValue({ status: 'signed_out' });
  jest
    .mocked(recoverBrowserAuthority)
    .mockResolvedValue({ authority: ended, setCookies: [staleClear] });

  const state = 'stale-google-synthetic-state';
  const started = await start('google', state, '/profile', 'reauth', staleCookie);
  expect(started.headers.getSetCookie()).toEqual([expect.stringContaining('-state='), staleClear]);
  expect(recoverBrowserAuthority).toHaveBeenCalledWith(selected, staleCookie, true);
  expect([...stored.values()]).toEqual([
    expect.objectContaining({
      kind: 'oauth_start',
      generation: ended.generation,
      facts: expect.objectContaining({ provider: 'google', mode: 'reauth' }),
    }),
  ]);

  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'ended', authority: ended });
  const stateCookie = started.headers.getSetCookie().filter(header => header.includes('-state='));
  const finished = await finish('google', state, stateCookie.map(pair).join('; '), true, 'reauth');
  expect(finished.status).toBe(302);
  expect(finished.headers.get('location')).toContain(`${LEGACY_BROWSER_CONFIRM_PATH}?attempt=`);
  expect([...stored.values()].find(row => row.kind === 'legacy_sign_in')?.facts).toEqual(
    expect.objectContaining({ scopedReauth: true, returnPath: '/profile' })
  );
});

test.each([
  ['a session that still answers', 'nextauth', { status: 'signed_in' }],
  ['an unchecked session', 'nextauth', { status: 'unavailable', retryAfterSeconds: null }],
  ['a UTS generation', 'uts', { status: 'signed_out' }],
] as const)('a reauth never replaces %s', async (_case, family, sessionState) => {
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'current',
    authority: { ...stale, family },
    credential: 'synthetic-stale',
  });
  jest
    .mocked(getBrowserSessionState)
    .mockResolvedValue(
      sessionState.status === 'signed_in'
        ? { status: 'signed_in', family, expires: '2027-01-01T00:00:00.000Z', isNewUser: false }
        : sessionState
    );
  const handle = jest.fn(async () => Response.redirect(authorization));
  const response = await withLegacyBrowserAttempt(
    request('signin/google', { cookie: staleCookie }),
    ['signin', 'google'],
    handle,
    'reauth'
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    url: `${app}/users/sign_in?error=SIGN-IN-UNFINISHED`,
  });
  expect(handle).not.toHaveBeenCalled();
  expect(recoverBrowserAuthority).not.toHaveBeenCalled();
  expect(storeBrowserContinuation).not.toHaveBeenCalled();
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
