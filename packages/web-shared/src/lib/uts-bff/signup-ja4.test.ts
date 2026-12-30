import { STS_UTS_SIGNUP_JA4_WRITE } from '@kilocode/sts-contracts';
import {
  KILO_WEB_CLIENT_ID,
  UTS_ENDPOINTS,
  UTS_SIGNUP_JA4_PATH,
  firstPartyClient,
  type UtsSignupJa4Request,
} from '@kilocode/uts-contracts';
import { registerSignupJa4, startSignupJa4, type SignupJa4Setup } from './signup-ja4';

const STATE = 'a'.repeat(43);
const CHALLENGE = 'b'.repeat(43);
const JA4 = 't13d1516h2_8daaf6cafe';
const PRODUCTION_RUNTIME = {
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
};
const STAGING_RUNTIME = {
  VERCEL: '1',
  VERCEL_ENV: 'preview',
  VERCEL_TARGET_ENV: 'staging',
};
const DEVELOPMENT_RUNTIME = {
  VERCEL_ENV: 'development',
};

function setupFor(environment: SignupJa4Setup['environment']): SignupJa4Setup {
  const webClient = firstPartyClient(KILO_WEB_CLIENT_ID);
  const redirectUri =
    webClient?.kind === 'confidential_web' ? webClient.redirectUris[environment][0] : undefined;
  if (redirectUri === undefined) {
    throw new Error(`no registered kilo-web callback for ${environment}`);
  }
  return {
    environment,
    issuer: UTS_ENDPOINTS[environment].issuer,
    redirectUri,
  };
}

function authorizeUrl(setup: SignupJa4Setup, overrides: Record<string, string> = {}): string {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: 'kilo-web',
    redirect_uri: setup.redirectUri,
    scope: 'uts:browser-session.read',
    state: STATE,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    ...overrides,
  });
  return `${setup.issuer}/authorize?${query}`;
}

function browserRequest(headers: Record<string, string>): Request {
  return new Request('http://localhost:3000/api/auth/uts/start', { headers });
}

function standIns() {
  const mint = jest.fn(async () => 'fixture-sts-token');
  const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(
    async () => new Response(null, { status: 204 })
  );
  return { mint, fetchImpl };
}

function sentBody(fetchImpl: jest.Mock<Promise<Response>, Parameters<typeof fetch>>): {
  url: string;
  init: RequestInit;
  body: UtsSignupJa4Request;
} {
  const [input, init] = fetchImpl.mock.calls[0] ?? [];
  if (typeof init?.body !== 'string') throw new Error('expected JSON string body');
  return {
    url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    init: init ?? {},
    body: JSON.parse(init.body) as UtsSignupJa4Request,
  };
}

describe('registerSignupJa4', () => {
  test('posts the canonical digest for the exact transaction in the authorize URL', async () => {
    const setup = setupFor('production');
    const { mint, fetchImpl } = standIns();

    await registerSignupJa4(
      browserRequest({ 'x-vercel-ja4-digest': `  ${JA4.toUpperCase()}  ` }),
      authorizeUrl(setup),
      setup,
      { runtime: PRODUCTION_RUNTIME, mint, fetchImpl }
    );

    expect(mint).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledWith(
      STS_UTS_SIGNUP_JA4_WRITE,
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const sent = sentBody(fetchImpl);
    expect(sent.url).toBe(`${UTS_ENDPOINTS.production.issuer}${UTS_SIGNUP_JA4_PATH}`);
    expect(sent.init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer fixture-sts-token',
        'Content-Type': 'application/json',
      },
    });
    expect(sent.body).toEqual({ state: STATE, code_challenge: CHALLENGE, ja4: JA4 });
  });

  test('forwards from local development', async () => {
    const setup = setupFor('development');
    const { mint, fetchImpl } = standIns();
    await registerSignupJa4(
      browserRequest({ 'x-vercel-ja4-digest': JA4 }),
      authorizeUrl(setup),
      setup,
      { runtime: DEVELOPMENT_RUNTIME, mint, fetchImpl }
    );
    expect(mint).toHaveBeenCalledTimes(1);
    expect(sentBody(fetchImpl).url).toBe(`${setup.issuer}${UTS_SIGNUP_JA4_PATH}`);
  });

  test.each([
    [
      'an ordinary preview deployment',
      setupFor('production'),
      { ...PRODUCTION_RUNTIME, VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' },
    ],
    [
      'a production setup under the retired staging runtime',
      setupFor('production'),
      STAGING_RUNTIME,
    ],
    [
      'a development setup under the retired staging runtime',
      setupFor('development'),
      STAGING_RUNTIME,
    ],
    ['a development setup under a production runtime', setupFor('development'), PRODUCTION_RUNTIME],
  ])('does nothing in %s, without minting or fetching', async (_label, setup, runtime) => {
    const { mint, fetchImpl } = standIns();
    await registerSignupJa4(
      browserRequest({ 'x-vercel-ja4-digest': JA4 }),
      authorizeUrl(setup),
      setup,
      { runtime, mint, fetchImpl }
    );
    expect(mint).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each([
    ['missing', {}],
    ['blank', { 'x-vercel-ja4-digest': '   ' }],
    ['malformed', { 'x-vercel-ja4-digest': 'not a ja4!' }],
    ['over-long', { 'x-vercel-ja4-digest': 'a'.repeat(129) }],
    ['duplicated', { 'x-vercel-ja4-digest': `${JA4},${JA4}` }],
    ['duplicated with a space', { 'x-vercel-ja4-digest': `${JA4}, ${JA4}` }],
  ])('refuses a %s JA4 header without minting or fetching', async (_label, headers) => {
    const setup = setupFor('production');
    const { mint, fetchImpl } = standIns();
    await registerSignupJa4(browserRequest(headers), authorizeUrl(setup), setup, {
      runtime: PRODUCTION_RUNTIME,
      mint,
      fetchImpl,
    });
    expect(mint).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('refuses a duplicated header carried as two header values', async () => {
    const setup = setupFor('production');
    const { mint, fetchImpl } = standIns();
    const headers = new Headers();
    headers.append('x-vercel-ja4-digest', JA4);
    headers.append('x-vercel-ja4-digest', JA4);
    await registerSignupJa4(
      new Request('http://localhost:3000/api/auth/uts/start', { headers }),
      authorizeUrl(setup),
      setup,
      { runtime: PRODUCTION_RUNTIME, mint, fetchImpl }
    );
    expect(mint).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each([
    [
      'another issuer origin',
      (setup: SignupJa4Setup) => authorizeUrl({ ...setup, issuer: 'https://uts.example.test' }),
    ],
    [
      'another authorize path',
      (setup: SignupJa4Setup) => authorizeUrl(setup).replace('/authorize', '/other'),
    ],
    ['another client', (setup: SignupJa4Setup) => authorizeUrl(setup, { client_id: 'other' })],
    [
      'another callback',
      (setup: SignupJa4Setup) => authorizeUrl(setup, { redirect_uri: 'https://app.example/other' }),
    ],
    [
      'a plain challenge method',
      (setup: SignupJa4Setup) => authorizeUrl(setup, { code_challenge_method: 'plain' }),
    ],
    ['a short state', (setup: SignupJa4Setup) => authorizeUrl(setup, { state: 'a'.repeat(42) })],
    [
      'a padded challenge',
      (setup: SignupJa4Setup) => authorizeUrl(setup, { code_challenge: `${'b'.repeat(42)}=` }),
    ],
    ['a repeated state', (setup: SignupJa4Setup) => `${authorizeUrl(setup)}&state=${STATE}`],
    [
      'a repeated challenge',
      (setup: SignupJa4Setup) => `${authorizeUrl(setup)}&code_challenge=${CHALLENGE}`,
    ],
    ['an unparseable location', () => ':::not a url'],
  ])('refuses an authorize URL with %s', async (_label, locationOf) => {
    const setup = setupFor('production');
    const { mint, fetchImpl } = standIns();
    await registerSignupJa4(
      browserRequest({ 'x-vercel-ja4-digest': JA4 }),
      locationOf(setup),
      setup,
      { runtime: PRODUCTION_RUNTIME, mint, fetchImpl }
    );
    expect(mint).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each([404, 503])('resolves when UTS answers %s', async status => {
    const setup = setupFor('production');
    const { mint } = standIns();
    const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(
      async () => new Response(null, { status })
    );
    await expect(
      registerSignupJa4(
        browserRequest({ 'x-vercel-ja4-digest': JA4 }),
        authorizeUrl(setup),
        setup,
        {
          runtime: PRODUCTION_RUNTIME,
          mint,
          fetchImpl,
        }
      )
    ).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledTimes(1);
  });

  test('resolves when the UTS fetch rejects', async () => {
    const setup = setupFor('production');
    const { mint } = standIns();
    const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(async () => {
      throw new Error('network unavailable');
    });
    await expect(
      registerSignupJa4(
        browserRequest({ 'x-vercel-ja4-digest': JA4 }),
        authorizeUrl(setup),
        setup,
        {
          runtime: PRODUCTION_RUNTIME,
          mint,
          fetchImpl,
        }
      )
    ).resolves.toBeUndefined();
  });

  test('stops at the shared deadline when the mint never answers', async () => {
    const setup = setupFor('production');
    const mint = jest.fn<Promise<string>, []>(() => new Promise<string>(() => undefined));
    const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(
      async () => new Response(null, { status: 204 })
    );
    await expect(
      registerSignupJa4(
        browserRequest({ 'x-vercel-ja4-digest': JA4 }),
        authorizeUrl(setup),
        setup,
        {
          runtime: PRODUCTION_RUNTIME,
          mint,
          fetchImpl,
          deadlineMs: 20,
        }
      )
    ).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('stops at the shared deadline when the UTS fetch never answers', async () => {
    const setup = setupFor('production');
    const { mint } = standIns();
    const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        })
    );
    await expect(
      registerSignupJa4(
        browserRequest({ 'x-vercel-ja4-digest': JA4 }),
        authorizeUrl(setup),
        setup,
        {
          runtime: PRODUCTION_RUNTIME,
          mint,
          fetchImpl,
          deadlineMs: 20,
        }
      )
    ).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('skips nondefault development loopback callbacks that UTS registration does not bind', async () => {
    const setup = {
      ...setupFor('development'),
      redirectUri: 'http://localhost:3001/api/auth/uts/callback',
    };
    const { mint, fetchImpl } = standIns();
    await registerSignupJa4(
      browserRequest({ 'x-vercel-ja4-digest': JA4 }),
      authorizeUrl(setup),
      setup,
      { runtime: DEVELOPMENT_RUNTIME, mint, fetchImpl }
    );
    expect(mint).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('startSignupJa4 mints immediately but posts only on commit', async () => {
    const setup = setupFor('production');
    const mintGate = Promise.withResolvers<string>();
    const mint = jest.fn(() => mintGate.promise);
    const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(
      async () => new Response(null, { status: 204 })
    );
    const registration = startSignupJa4(
      browserRequest({ 'x-vercel-ja4-digest': JA4 }),
      authorizeUrl(setup),
      setup,
      { runtime: PRODUCTION_RUNTIME, mint, fetchImpl }
    );

    expect(mint).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();

    mintGate.resolve('fixture-sts-token');
    await registration.commit();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sentBody(fetchImpl).body).toEqual({ state: STATE, code_challenge: CHALLENGE, ja4: JA4 });
  });

  test('startSignupJa4 cancel aborts the mint and sends no UTS request', async () => {
    const setup = setupFor('production');
    let mintSignal: AbortSignal | undefined;
    const mint = jest.fn((_request: unknown, options: { signal: AbortSignal }) => {
      mintSignal = options.signal;
      return new Promise<string>(() => undefined);
    });
    const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(
      async () => new Response(null, { status: 204 })
    );
    const registration = startSignupJa4(
      browserRequest({ 'x-vercel-ja4-digest': JA4 }),
      authorizeUrl(setup),
      setup,
      { runtime: PRODUCTION_RUNTIME, mint, fetchImpl }
    );

    registration.cancel();
    await registration.commit();

    expect(mintSignal?.aborted).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('startSignupJa4 fails open without leaking the deadline timer when mint throws synchronously', async () => {
    jest.useFakeTimers();
    try {
      const setup = setupFor('production');
      const mint = jest.fn(() => {
        throw new Error('sync mint failure');
      });
      const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(
        async () => new Response(null, { status: 204 })
      );
      const registration = startSignupJa4(
        browserRequest({ 'x-vercel-ja4-digest': JA4 }),
        authorizeUrl(setup),
        setup,
        { runtime: PRODUCTION_RUNTIME, mint, fetchImpl, deadlineMs: 700 }
      );

      expect(jest.getTimerCount()).toBe(0);
      jest.advanceTimersByTime(700);
      await registration.commit();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('startSignupJa4 commit is idempotent', async () => {
    const setup = setupFor('production');
    const { mint, fetchImpl } = standIns();
    const registration = startSignupJa4(
      browserRequest({ 'x-vercel-ja4-digest': JA4 }),
      authorizeUrl(setup),
      setup,
      { runtime: PRODUCTION_RUNTIME, mint, fetchImpl }
    );

    await Promise.all([registration.commit(), registration.commit()]);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
