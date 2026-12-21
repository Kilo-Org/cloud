import { STS_ISSUERS, type MintRequest } from '@kilocode/sts-contracts';
import { waitUntil } from '@vercel/functions';
import {
  decide,
  deliverUsageEventWireBody,
  signupDecide,
} from '@kilocode/web-shared/lib/bouncer/client';
import { installBouncerAuth } from '@kilocode/web-shared/lib/bouncer/sts-auth';
import { BouncerStsConfigError } from '@kilocode/web-shared/lib/bouncer/sts-auth-contract';
import { resetDeploymentStsIdentityCacheForTest } from '@kilocode/web-shared/lib/sts-deployment-identity';
import {
  BOUNCER_FIRST_MINT_JITTER_MS,
  BOUNCER_NOT_HELD_MEMORY_MS,
  connectBouncerSts,
  createBouncerTransportFor,
} from './sts-token-transport';

// The shipped wiring end to end in one process: `installBouncerAuth` loads the real transport,
// which mints through the real `createHttpServiceTokens` on the first request against
// a faked fetch, and the real Bouncer client sends the token.

let mockStsUrl: string = STS_ISSUERS.production;

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get STS_URL() {
    return mockStsUrl;
  },
  BOUNCER_URL: 'https://bouncer.kiloapps.io',
  INTERNAL_API_SECRET: 'env-only-secret',
}));

jest.mock('@vercel/functions', () => ({
  getCache: jest.fn(() => ({})),
  waitUntil: jest.fn(),
}));

const IDENTITY_TOKEN = 'exchanged-identity-token';
/** Whether the shared identity's readiness probe finds its exchanged Vercel token held. */
let mockExchangeHeld = true;
const mockReadinessGet = jest.fn(async () => mockExchangeHeld);
const mockIdentity = Object.assign(
  jest.fn(async () => IDENTITY_TOKEN),
  {
    invalidate: async () => true,
    isExchangedTokenHeld: mockReadinessGet,
  }
);
jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => mockIdentity),
}));
jest.mock('@vercel/oidc', () => ({
  getVercelOidcToken: jest.fn(async () => 'base-oidc-token'),
}));

const mockFetch = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
const realFetch = global.fetch;
const runtimeNames = ['VERCEL_ENV', 'VERCEL_TARGET_ENV', 'VERCEL_OIDC_TOKEN'] as const;
const savedRuntime = Object.fromEntries(runtimeNames.map(name => [name, process.env[name]]));

function setRuntime(values: Partial<Record<(typeof runtimeNames)[number], string>>): void {
  for (const name of runtimeNames) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function urlOf(input: Parameters<typeof fetch>[0]): string {
  return input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
}

function bouncerCalls(): Headers[] {
  return mockFetch.mock.calls
    .filter(([input]) => urlOf(input).startsWith('https://bouncer.kiloapps.io/'))
    .map(([, init]) => new Headers(init?.headers));
}

function stsCalls(): MintRequest[] {
  return mockFetch.mock.calls
    .filter(([input]) => urlOf(input) === `${STS_ISSUERS.production}/v1/token`)
    .map(([, init]) => JSON.parse(init?.body as string) as MintRequest);
}

function expectNoBouncerSend(): void {
  expect(
    bouncerCalls().map(headers => ({
      bearer: headers.has('authorization'),
      legacy: headers.has('x-internal-api-key'),
    }))
  ).toEqual([]);
}

async function drainBackgroundMints(): Promise<void> {
  // A route's read can register more work as it settles, including sibling-scope mints.
  const work = jest.mocked(waitUntil).mock.calls;
  let drained = 0;
  while (drained < work.length) {
    const pending = work.slice(drained);
    drained = work.length;
    await Promise.allSettled(pending.map(([promise]) => promise));
  }
}

beforeEach(() => {
  mockStsUrl = STS_ISSUERS.production;
  mockExchangeHeld = true;
  // The shared deployment identity is process-wide now: rebuild it per test so this test's
  // probe and identity stand-ins apply.
  resetDeploymentStsIdentityCacheForTest();
  setRuntime({
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  global.fetch = mockFetch as unknown as typeof fetch;
  mockFetch.mockImplementation(async (input, init) => {
    const url = urlOf(input);
    if (url === `${STS_ISSUERS.production}/v1/token`) {
      const request = JSON.parse(init?.body as string) as MintRequest;
      return Response.json({
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }, index) => ({
          status: 'issued',
          audience,
          scope,
          token: `sts-${scope.slice('bouncer:'.length)}-token`,
          jti: `jti-${index}`,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      });
    }
    return Response.json({ enforced: false, spendWatch: false, flags: [] });
  });
  installBouncerAuth('kilocode-ai-gateway');
});

afterEach(async () => {
  await drainBackgroundMints();
  global.fetch = realFetch;
  globalThis.__kilocodeBouncerAuth = undefined;
  setRuntime(savedRuntime);
  jest.clearAllMocks();
});

describe('the installed Bouncer auth with the real transport', () => {
  it('mints the decide token with the Vercel identity, primes usage.write, and authenticates with it', async () => {
    await expect(
      decide({ requestId: 'r-1', tier: 'anonymous', ip: '203.0.113.7' }, { timeoutMs: 1_000 })
    ).resolves.toEqual({ enforced: false, spendWatch: false, flags: [] });

    // Cold decide primes usage.write in the background, so the best-effort usage event after
    // inference finds its token held instead of cold-minting it then.
    await Promise.allSettled(jest.mocked(waitUntil).mock.calls.map(([promise]) => promise));
    expect(stsCalls()).toEqual([
      { tokens: [{ audience: 'bouncer', scope: 'bouncer:decide' }] },
      { tokens: [{ audience: 'bouncer', scope: 'bouncer:usage.write' }] },
    ]);
    const stsInit = mockFetch.mock.calls.find(
      ([input]) => urlOf(input) === `${STS_ISSUERS.production}/v1/token`
    )?.[1];
    expect(new Headers(stsInit?.headers).get('authorization')).toBe(`Bearer ${IDENTITY_TOKEN}`);
    // Held before the mint, so the mint went out without the first-exchange jitter.
    expect(mockReadinessGet).toHaveBeenCalled();

    const [headers] = bouncerCalls();
    expect(headers.get('authorization')).toBe('Bearer sts-decide-token');
    expect(headers.get('x-internal-api-key')).toBeNull();
    expect(headers.get('x-kilo-caller')).toBe('kilocode-ai-gateway');

    // Later decide calls read the held token: no second mint. The usage event finds the token
    // decide primed, so it sends with that token alone and mints nothing.
    await decide({ requestId: 'r-2', tier: 'anonymous', ip: '203.0.113.7' }, { timeoutMs: 1_000 });
    expect(stsCalls()).toHaveLength(2);
    await deliverUsageEventWireBody({ requestId: 'r-2' });
    expect(stsCalls()).toHaveLength(2);
    expect(stsCalls()[1]).toEqual({
      tokens: [{ audience: 'bouncer', scope: 'bouncer:usage.write' }],
    });
    expect(bouncerCalls()[1].get('authorization')).toBe('Bearer sts-decide-token');
    expect(bouncerCalls()[2].get('authorization')).toBe('Bearer sts-usage.write-token');
    expect(stsCalls().flatMap(call => call.tokens.map(token => token.scope))).not.toContain(
      'bouncer:signup.decide'
    );
  });

  it('on a cold instance without a startup read, skips the first-mint jitter and sends the decide token alone', async () => {
    mockExchangeHeld = false;
    // A 1 s first-mint jitter, four times the 250 ms token wait.
    const random = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      await decide(
        { requestId: 'r-10', tier: 'anonymous', ip: '203.0.113.7' },
        { timeoutMs: 1_000 }
      );
      const [headers] = bouncerCalls();
      expect(headers.get('authorization')).toBe('Bearer sts-decide-token');
      expect(headers.get('x-internal-api-key')).toBeNull();
    } finally {
      random.mockRestore();
    }
  });

  it('does not send a decide when a cold exchange exceeds the STS token wait', async () => {
    mockExchangeHeld = false;
    const exchange = Promise.withResolvers<string>();
    mockIdentity.mockReturnValueOnce(exchange.promise);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const request = { requestId: 'r-cold', tier: 'anonymous', ip: '203.0.113.7' } as const;
      // Hold the exchange open until decide finishes its own wait.
      const verdict = await decide(request, { timeoutMs: 1_000 });
      expect(mockIdentity).toHaveBeenCalledTimes(1);
      expect(stsCalls()).toEqual([]);
      expectNoBouncerSend();
      expect(verdict).toBeNull();
      expect(log).toHaveBeenCalledWith('[bouncer] request failed', {
        path: '/api/v1/decide',
        status: null,
        error: 'sts_token_unavailable',
      });

      exchange.resolve(IDENTITY_TOKEN);
      mockExchangeHeld = true;
      await drainBackgroundMints();
      await expect(
        decide({ ...request, requestId: 'r-warm' }, { timeoutMs: 1_000 })
      ).resolves.toEqual({ enforced: false, spendWatch: false, flags: [] });
      expect(bouncerCalls()).toHaveLength(1);
      const [headers] = bouncerCalls();
      expect(headers.get('authorization')).toBe('Bearer sts-decide-token');
      expect(headers.has('x-internal-api-key')).toBe(false);
    } finally {
      exchange.resolve(IDENTITY_TOKEN);
      mockExchangeHeld = true;
      log.mockRestore();
    }
  });

  it('does not send a decide when the STS mint answers unavailable', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({ status: 'unavailable', retryAfterSeconds: 1 }, { status: 503 })
    );
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const verdict = await decide(
        { requestId: 'r-unavailable', tier: 'anonymous', ip: '203.0.113.7' },
        { timeoutMs: 1_000 }
      );
      expect(stsCalls()).toEqual([{ tokens: [{ audience: 'bouncer', scope: 'bouncer:decide' }] }]);
      expectNoBouncerSend();
      expect(verdict).toBeNull();
      expect(log).toHaveBeenCalledWith('[bouncer] request failed', {
        path: '/api/v1/decide',
        status: null,
        error: 'sts_token_unavailable',
      });
    } finally {
      log.mockRestore();
    }
  });

  it.each([600, 1_200])(
    'gets a signup its token inside 1,500 ms behind a %i ms exchange, with no jitter',
    async exchangeMs => {
      installBouncerAuth('kilocode-app');
      mockExchangeHeld = false;
      mockIdentity.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, exchangeMs));
        return IDENTITY_TOKEN;
      });
      // A jitter would be 1.8 s: past the signup wait on its own.
      const random = jest.spyOn(Math, 'random').mockReturnValue(0.9);
      try {
        const started = Date.now();
        await signupDecide({ operationId: 'signup:operation-sts', ip: '203.0.113.7' });
        const elapsed = Date.now() - started;
        const [headers] = bouncerCalls();
        expect(headers.get('authorization')).toBe('Bearer sts-signup.decide-token');
        expect(headers.get('x-internal-api-key')).toBeNull();
        expect(elapsed).toBeLessThan(1_500);
        expect(elapsed).toBeLessThan(exchangeMs + 300);
      } finally {
        random.mockRestore();
      }
    }
  );

  it('reads no token at install, even with an OIDC token in the environment', async () => {
    setRuntime({
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      VERCEL_OIDC_TOKEN: 'startup-oidc-token',
    });
    installBouncerAuth('kilocode-ai-gateway');
    await Promise.allSettled(jest.mocked(waitUntil).mock.calls.map(([promise]) => promise));
    expect(stsCalls()).toEqual([]);
    expect(mockIdentity).not.toHaveBeenCalled();
  });

  it('adds no per-row token wait to an outbox drain while the token is being minted', async () => {
    const stsAnswers = mockFetch.getMockImplementation();
    if (stsAnswers === undefined) throw new Error('no fetch stand-in');
    // STS answers only after 400 ms, longer than any token wait.
    mockFetch.mockImplementation(async (input, init) => {
      if (urlOf(input) === `${STS_ISSUERS.production}/v1/token`) {
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      return await stsAnswers(input, init);
    });
    const started = Date.now();
    const results = [];
    for (let row = 0; row < 3; row += 1) {
      results.push(await deliverUsageEventWireBody({ requestId: `r-outbox-${row}` }));
    }
    // Three rows, all returning in under one token wait, without contacting the receiver.
    expect(Date.now() - started).toBeLessThan(200);
    expectNoBouncerSend();
    expect(results).toEqual(
      Array.from({ length: 3 }, () => ({
        delivered: false,
        permanent: false,
        status: null,
        error: 'sts_token_unavailable',
      }))
    );
    await drainBackgroundMints();
    await expect(deliverUsageEventWireBody({ requestId: 'r-outbox-0' })).resolves.toEqual({
      delivered: true,
      status: 200,
    });
    expect(bouncerCalls()).toHaveLength(1);
    const [headers] = bouncerCalls();
    const scope = stsCalls()[0]?.tokens[0]?.scope;
    expect(scope).toBe('bouncer:usage.write');
    expect(headers.get('authorization')).toBe(
      `Bearer sts-${scope?.slice('bouncer:'.length)}-token`
    );
    expect(headers.has('x-internal-api-key')).toBe(false);
  });

  it('does not send an outbox delivery while its token is not held yet, and lets the outbox retry', async () => {
    const stsAnswers = mockFetch.getMockImplementation();
    if (stsAnswers === undefined) throw new Error('no fetch stand-in');
    const releaseMint = Promise.withResolvers<void>();
    mockFetch.mockImplementation(async (input, init) => {
      if (urlOf(input) === `${STS_ISSUERS.production}/v1/token`) {
        await releaseMint.promise;
      }
      return await stsAnswers(input, init);
    });
    try {
      await expect(deliverUsageEventWireBody({ requestId: 'r-3' })).resolves.toEqual({
        delivered: false,
        permanent: false,
        status: null,
        error: 'sts_token_unavailable',
      });
      expectNoBouncerSend();
    } finally {
      releaseMint.resolve();
    }
  });

  it('never presents its identity to the STS of another environment', async () => {
    mockStsUrl = 'https://sts.example.test';
    // The deployment starts with these settings: install again, as instrumentation would.
    installBouncerAuth('kilocode-ai-gateway');
    await decide({ requestId: 'r-4', tier: 'anonymous', ip: '203.0.113.7' }, { timeoutMs: 1_000 });
    expect(stsCalls()).toEqual([]);
    expect(mockIdentity).not.toHaveBeenCalled();
    expectNoBouncerSend();
  });

  it.each([
    ['a preview', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }],
    ['staging', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }],
  ])(
    'makes no STS or Bouncer call from %s deployment, even with production STS_URL',
    async (_name, runtime) => {
      setRuntime(runtime);
      mockStsUrl = STS_ISSUERS.production;
      installBouncerAuth('kilocode-ai-gateway');
      await expect(
        decide({ requestId: 'r-6', tier: 'anonymous', ip: '203.0.113.7' }, { timeoutMs: 1_000 })
      ).resolves.toBeNull();
      // Bouncer is production-only: the client takes the unconfigured path before any header read.
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockIdentity).not.toHaveBeenCalled();
    }
  );
});

describe('createBouncerTransportFor', () => {
  const connect = jest.fn(() => ({
    tokens: {
      get: jest.fn(async () => 'token'),
      getHeld: jest.fn(() => ({ status: 'token' as const, token: 'token' })),
    },
    exchangeReady: async () => true,
    skipJitter: () => {},
  }));

  it('connects to production STS for a production deployment', () => {
    createBouncerTransportFor({
      runtime: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
      stsUrl: STS_ISSUERS.production,
      connect,
    });
    expect(connect).toHaveBeenLastCalledWith(STS_ISSUERS.production);
  });

  it('exposes the token client synchronous held read on the transport', () => {
    const transport = createBouncerTransportFor({
      runtime: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
      stsUrl: STS_ISSUERS.production,
      connect,
    });
    const ctx = { waitUntil: () => undefined };
    expect(transport.getHeld({ audience: 'bouncer', scope: 'bouncer:decide' }, ctx)).toEqual({
      status: 'token',
      token: 'token',
    });
    const tokens = connect.mock.results.at(-1)?.value.tokens;
    expect(tokens?.getHeld).toHaveBeenCalledWith(
      { audience: 'bouncer', scope: 'bouncer:decide' },
      ctx
    );
  });

  it.each([
    [{ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' }, 'https://sts.example.test'],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }, 'https://sts.example.test'],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }, STS_ISSUERS.production],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }, STS_ISSUERS.production],
  ])('refuses %j with STS_URL %s', (runtime, stsUrl) => {
    connect.mockClear();
    expect(() => createBouncerTransportFor({ runtime, stsUrl, connect })).toThrow(
      BouncerStsConfigError
    );
    expect(connect).not.toHaveBeenCalled();
  });

  it('refuses a deployment environment with no STS environment', () => {
    expect(() =>
      createBouncerTransportFor({
        runtime: { VERCEL_ENV: 'development', VERCEL_TARGET_ENV: 'development' },
        stsUrl: STS_ISSUERS.production,
        connect,
      })
    ).toThrow(BouncerStsConfigError);
  });
});

describe('connectBouncerSts', () => {
  const DECIDE = { audience: 'bouncer', scope: 'bouncer:decide' } as const;
  const ctx = { waitUntil: () => undefined };

  afterEach(() => {
    jest.useRealTimers();
  });

  function connection(options: {
    held: { value: boolean };
    status?: number;
    deny?: boolean;
    random?: () => number;
    lifetime?: number;
  }) {
    const mint = jest.fn<void, [boolean]>();
    const exchangeHeld = jest.fn(async () => options.held.value);
    const identity = jest.fn(async () => IDENTITY_TOKEN);
    const stsFetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      if (options.status === 503) {
        return Response.json({ status: 'unavailable', retryAfterSeconds: 1 }, { status: 503 });
      }
      return Response.json({
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) =>
          options.deny
            ? { status: 'denied', audience, scope, reason: 'audience_not_allowed' }
            : {
                status: 'issued',
                audience,
                scope,
                token: 'sts-token',
                jti: 'jti',
                expiresAt: Math.floor(Date.now() / 1000) + (options.lifetime ?? 300),
              }
        ),
      });
    });
    const connected = connectBouncerSts({
      stsIssuer: STS_ISSUERS.production,
      hooks: { mint },
      identity,
      exchangeHeld,
      fetch: stsFetch as unknown as typeof fetch,
      random: options.random ?? (() => 0.5),
    });
    return { connected, mint, exchangeHeld, identity, stsFetch };
  }

  it('runs one identity step and one jitter for every scope of a first mint', async () => {
    jest.useFakeTimers();
    const held = { value: false };
    const draws = [0.9, 0.1, 0.5];
    const { connected, identity, stsFetch } = connection({
      held,
      random: () => draws.shift() ?? 0,
    });
    const scopes = ['bouncer:decide', 'bouncer:usage.write', 'bouncer:signup.decide'] as const;
    let settled = 0;
    const reads = scopes.map(scope => {
      const read = connected.tokens.get({ audience: 'bouncer', scope }, ctx);
      void read.then(() => {
        settled += 1;
      });
      return read;
    });
    await jest.advanceTimersByTimeAsync(20);
    // Another instance's exchange lands in the Runtime Cache while this one is in its jitter.
    held.value = true;
    await jest.advanceTimersByTimeAsync(BOUNCER_NOT_HELD_MEMORY_MS);
    await expect(connected.exchangeReady()).resolves.toBe(false);
    // The one jitter is the first draw, 0.9 of the range; the others are never drawn.
    await jest.advanceTimersByTimeAsync(0.9 * BOUNCER_FIRST_MINT_JITTER_MS - 300);
    await expect(connected.exchangeReady()).resolves.toBe(false);
    expect(settled).toBe(0);
    expect(stsFetch).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(100);
    expect(stsFetch).toHaveBeenCalledTimes(3);
    // A read that joined another's attempt wakes when its answer lands (Node keeps the promise).
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(Promise.all(reads)).resolves.toEqual(['sts-token', 'sts-token', 'sts-token']);
    await expect(connected.exchangeReady()).resolves.toBe(true);
    expect(identity).toHaveBeenCalledTimes(1);
    expect(draws).toEqual([0.1, 0.5]);
    expect(stsFetch).toHaveBeenCalledTimes(3);
  });

  it('counts a mint from the parsed answer without cloning the response', async () => {
    jest.useFakeTimers();
    const mint = jest.fn<void, [boolean]>();
    const stsFetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      const response = Response.json({
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued',
          audience,
          scope,
          token: 'sts-token',
          jti: 'jti',
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      });
      Object.defineProperty(response, 'clone', {
        value: () => {
          throw new Error('clone must not be called');
        },
      });
      return response;
    });
    const connected = connectBouncerSts({
      stsIssuer: STS_ISSUERS.production,
      hooks: { mint },
      identity: jest.fn(async () => IDENTITY_TOKEN),
      exchangeHeld: async () => true,
      fetch: stsFetch as unknown as typeof fetch,
    });
    const token = connected.tokens.get(DECIDE, ctx);
    await jest.advanceTimersByTimeAsync(20);
    await expect(token).resolves.toBe('sts-token');
    expect(mint).toHaveBeenCalledWith(true);
    expect(mint).not.toHaveBeenCalledWith(false);
  });

  it('serves a short token while renewing before the serving margin', async () => {
    jest.useFakeTimers();
    const { connected, stsFetch } = connection({ held: { value: true }, lifetime: 90 });
    expect(connected.tokens.getHeld(DECIDE, ctx).status).toBe('not_held');
    await jest.advanceTimersByTimeAsync(56_000);
    expect(connected.tokens.getHeld(DECIDE, ctx).status).toBe('token');
    await jest.advanceTimersByTimeAsync(20);
    expect(stsFetch).toHaveBeenCalledTimes(2);
  });

  it('answers getHeld synchronously and renews a due token in the background', async () => {
    jest.useFakeTimers();
    const { connected, stsFetch } = connection({ held: { value: true } });
    // Cold: nothing held, and the probe starts the mint in the background under `waitUntil`.
    expect(connected.tokens.getHeld(DECIDE, ctx)).toEqual({ status: 'not_held' });
    await jest.advanceTimersByTimeAsync(20);
    expect(stsFetch).toHaveBeenCalledTimes(1);
    expect(connected.tokens.getHeld(DECIDE, ctx)).toEqual({
      status: 'token',
      token: 'sts-token',
    });
    expect(stsFetch).toHaveBeenCalledTimes(1);

    // Past the renewal point (80 % of 300 s) the held token still answers at once, and the
    // renewal runs in the background.
    await jest.advanceTimersByTimeAsync(241_000);
    expect(connected.tokens.getHeld(DECIDE, ctx)).toEqual({
      status: 'token',
      token: 'sts-token',
    });
    await jest.advanceTimersByTimeAsync(20);
    expect(stsFetch).toHaveBeenCalledTimes(2);
  });

  it('counts a 200 answer that denies the token as a failed mint', async () => {
    jest.useFakeTimers();
    const { connected, mint } = connection({ held: { value: true }, deny: true });
    const token = connected.tokens.get(DECIDE, ctx);
    void token.catch(() => undefined);
    await jest.advanceTimersByTimeAsync(20);
    await expect(token).rejects.toThrow();
    expect(mint).toHaveBeenCalledWith(false);
    expect(mint).not.toHaveBeenCalledWith(true);
  });

  it('ends a running first-mint jitter on skipJitter', async () => {
    jest.useFakeTimers();
    const { connected, stsFetch } = connection({ held: { value: false } });
    const token = connected.tokens.get(DECIDE, ctx);
    await jest.advanceTimersByTimeAsync(20);
    expect(stsFetch).not.toHaveBeenCalled();
    connected.skipJitter();
    await jest.advanceTimersByTimeAsync(20);
    await expect(token).resolves.toBe('sts-token');
    expect(stsFetch).toHaveBeenCalledTimes(1);
  });

  it('skips the next first-mint jitter after skipJitter, however long the exchange takes', async () => {
    jest.useFakeTimers();
    const { connected, identity, stsFetch } = connection({ held: { value: false } });
    identity.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 3_000));
      return IDENTITY_TOKEN;
    });
    connected.skipJitter();
    const token = connected.tokens.get(DECIDE, ctx);
    await jest.advanceTimersByTimeAsync(3_020);
    await expect(token).resolves.toBe('sts-token');
    expect(stsFetch).toHaveBeenCalledTimes(1);
  });

  it('spends a skip request on one mint: a later first mint jitters again', async () => {
    jest.useFakeTimers();
    const held = { value: false };
    const { connected, stsFetch } = connection({ held });
    connected.skipJitter();
    await expect(
      (async () => {
        const first = connected.tokens.get(DECIDE, ctx);
        await jest.advanceTimersByTimeAsync(20);
        return await first;
      })()
    ).resolves.toBe('sts-token');
    const second = connected.tokens.get({ audience: 'bouncer', scope: 'bouncer:usage.write' }, ctx);
    await jest.advanceTimersByTimeAsync(BOUNCER_NOT_HELD_MEMORY_MS + 20);
    // Half the jitter range (random 0.5) has not passed: the second mint still waits.
    expect(stsFetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(BOUNCER_FIRST_MINT_JITTER_MS / 2);
    await expect(second).resolves.toBe('sts-token');
    expect(stsFetch).toHaveBeenCalledTimes(2);
  });

  it('delays a first-exchange mint by the jitter and reports not ready meanwhile', async () => {
    jest.useFakeTimers();
    const held = { value: false };
    const { connected, mint, stsFetch } = connection({ held });
    const token = connected.tokens.get(DECIDE, ctx);
    // The identity step found no exchanged token, so this mint waits half the jitter range.
    await jest.advanceTimersByTimeAsync(20);
    held.value = true;
    await jest.advanceTimersByTimeAsync(BOUNCER_NOT_HELD_MEMORY_MS);
    await expect(connected.exchangeReady()).resolves.toBe(false);
    await jest.advanceTimersByTimeAsync(BOUNCER_FIRST_MINT_JITTER_MS / 2 - 300);
    expect(stsFetch).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(50);
    await expect(token).resolves.toBe('sts-token');
    expect(stsFetch).toHaveBeenCalledTimes(1);
    expect(mint).toHaveBeenCalledWith(true);
    await expect(connected.exchangeReady()).resolves.toBe(true);
  });

  it('sends a cold mint without waiting out a batch window', async () => {
    jest.useFakeTimers();
    const { connected, stsFetch } = connection({ held: { value: true } });
    const token = connected.tokens.get(DECIDE, ctx);
    // Half the general client's 10 ms batch window: a single-audience client never waits it out.
    await jest.advanceTimersByTimeAsync(5);
    expect(stsFetch).toHaveBeenCalledTimes(1);
    await expect(token).resolves.toBe('sts-token');
  });

  it('still sends concurrent first reads of every scope in one attempt, once their run ends', async () => {
    jest.useFakeTimers();
    const { connected, identity, stsFetch } = connection({ held: { value: true } });
    const reads = (['bouncer:decide', 'bouncer:usage.write'] as const).map(scope =>
      connected.tokens.get({ audience: 'bouncer', scope }, ctx)
    );
    await jest.advanceTimersByTimeAsync(5);
    await expect(Promise.all(reads)).resolves.toEqual(['sts-token', 'sts-token']);
    expect(identity).toHaveBeenCalledTimes(1);
    expect(stsFetch).toHaveBeenCalledTimes(2);
  });

  it('mints at once when the exchanged token was already held', async () => {
    jest.useFakeTimers();
    const { connected, stsFetch } = connection({ held: { value: true } });
    const token = connected.tokens.get(DECIDE, ctx);
    await jest.advanceTimersByTimeAsync(20);
    await expect(token).resolves.toBe('sts-token');
    expect(stsFetch).toHaveBeenCalledTimes(1);
  });

  it('runs one readiness check at a time and remembers a miss for the memory window', async () => {
    jest.useFakeTimers();
    const { connected, exchangeHeld } = connection({ held: { value: false } });
    const check = Promise.withResolvers<boolean>();
    exchangeHeld.mockReturnValueOnce(check.promise);
    const first = connected.exchangeReady();
    const second = connected.exchangeReady();
    expect(exchangeHeld).toHaveBeenCalledTimes(1);
    check.resolve(false);
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
    await jest.advanceTimersByTimeAsync(BOUNCER_NOT_HELD_MEMORY_MS - 1);
    await expect(connected.exchangeReady()).resolves.toBe(false);
    expect(exchangeHeld).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await connected.exchangeReady();
    expect(exchangeHeld).toHaveBeenCalledTimes(2);
  });

  it('reports a refused or failed STS answer to the mint hook', async () => {
    jest.useFakeTimers();
    const { connected, mint } = connection({ held: { value: true }, status: 503 });
    const token = connected.tokens.get(DECIDE, ctx);
    void token.catch(() => undefined);
    await jest.advanceTimersByTimeAsync(20);
    await expect(token).rejects.toThrow();
    expect(mint).toHaveBeenCalledWith(false);
    expect(mint).not.toHaveBeenCalledWith(true);
  });
});
