import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import type * as UtsContractsModule from '@kilocode/uts-contracts';
import {
  KILO_API_AUDIENCE,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_BOT_TOKEN_PATH,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  DEBUG_CLI_API_DESTINATION,
  DEBUG_CLI_GATEWAY_DESTINATION,
  fetchBenchmarkDestinationToken,
  fetchBenchmarkUserToken,
  invalidateBenchmarkBotTokenCache,
  type BenchmarkBotTokenEnv,
} from './benchmark-token';
import { fetchExecutableBenchmarkModelCatalog } from './executable-models';
import {
  UTS_MINT_STS_REQUEST,
  UTS_TEST_ISSUER,
  UTS_TEST_MINT_URL,
  mintingStsBinding,
  utsBotTokenAnswer,
} from './test-support/uts-bot-token';

const account = DEFAULT_BENCHMARK_USER_ID;
const org = DEFAULT_BENCHMARK_ORG_ID;

function fixture() {
  const binding = mintingStsBinding({});
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    KILO_CLI_API_URL: 'http://localhost:3000',
    STS: binding,
  } satisfies BenchmarkBotTokenEnv;
  return { env, mintTokens: binding.mintTokens };
}

describe('direct benchmark catalog bot mint', () => {
  it.each([
    [KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE],
    [KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE],
  ] as const)('mints one %s credential via the Worker binding and UTS', async (audience, scope) => {
    const { env, mintTokens } = fixture();
    const response = utsBotTokenAnswer(audience, scope);
    const wire = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(response));
    expect(await fetchBenchmarkUserToken(env, account, org, audience, wire)).toBe(
      response.access_token
    );
    expect(mintTokens).toHaveBeenCalledWith({ tokens: [UTS_MINT_STS_REQUEST] }, expect.any(String));
    expect(wire).toHaveBeenCalledTimes(1);
    const [input, options] = wire.mock.calls[0];
    expect(input).toEqual(new URL(UTS_TEST_MINT_URL));
    expect(options).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: { authorization: 'Bearer uts-sts-fixture' },
    });
    expect(options?.body).toBe(JSON.stringify({ account, audience, scope }));
  });

  it('refuses unfenced identities and destinations before accessing either credential', async () => {
    const { env, mintTokens } = fixture();
    const wire = vi.fn<typeof fetch>();
    for (const [runtime, userId, organizationId] of [
      [env, 'bot-internal-other', org],
      [env, account, '00000000-0000-4000-8000-000000000000'],
      [{ ...env, KILO_CLI_API_URL: 'https://catalog.example.test' }, account, org],
    ] as const) {
      await expect(
        fetchBenchmarkUserToken(runtime, userId, organizationId, KILO_GATEWAY_AUDIENCE, wire)
      ).rejects.toThrow();
    }
    expect(wire).not.toHaveBeenCalled();
    expect(mintTokens).not.toHaveBeenCalled();
  });

  it('never retries after an STS failure, redirect, bad response or policy-org mismatch', async () => {
    const { env } = fixture();
    const wire = vi.fn<typeof fetch>();
    await expect(
      fetchBenchmarkUserToken({ ...env, STS: undefined }, account, org, KILO_GATEWAY_AUDIENCE, wire)
    ).rejects.toThrow('sts_binding_missing');
    expect(wire).not.toHaveBeenCalled();
    const good = utsBotTokenAnswer(KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE);
    const wrongOrg = utsBotTokenAnswer(
      KILO_GATEWAY_AUDIENCE,
      KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
      { org: 'other' }
    );
    for (const response of [
      Response.redirect('https://example.test/other', 307),
      new Response('invalid-json'),
      new Response('denied', { status: 403 }),
      Response.json({ ...good, scope: 'kilo-gateway:inference' }),
      Response.json({ ...good, expires_in: 601 }),
      Response.json(wrongOrg),
    ]) {
      wire.mockReset().mockResolvedValueOnce(response);
      await expect(
        fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire)
      ).rejects.toThrow('Benchmark UTS mint');
      expect(wire).toHaveBeenCalledTimes(1);
      expect(wire.mock.calls[0][0]).toEqual(new URL(UTS_TEST_MINT_URL));
    }
  });

  it('refuses tokens with delegation, session, or invalid lifetime claims', async () => {
    const { env } = fixture();
    const now = Math.floor(Date.now() / 1000);
    const invalidClaims: Array<Record<string, unknown>> = [
      { act: { sub: 'cloud-agent-next' } },
      { sid: '00000000-0000-4000-8000-000000000002' },
      { auth_time: now },
      { amr: ['password'] },
      { iat: now, exp: now + 601 },
      { iat: now, exp: now },
      { iat: undefined },
      { exp: undefined },
    ];
    for (const claims of invalidClaims) {
      const wire = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json(
            utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE, claims)
          )
        );
      await expect(
        fetchBenchmarkUserToken(env, account, org, KILO_API_AUDIENCE, wire)
      ).rejects.toThrow('Benchmark UTS mint returned unexpected response');
      expect(wire).toHaveBeenCalledTimes(1);
    }
  });

  it('accepts forward-compatible claims and uppercase organization identifiers', async () => {
    const { env } = fixture();
    const answer = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE, {
      future_claim: 'kept',
      org: org.toUpperCase(),
    });
    const wire = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(answer));
    expect(await fetchBenchmarkUserToken(env, account, org, KILO_API_AUDIENCE, wire)).toBe(
      answer.access_token
    );
  });

  it('sends only the API catalog token to the exact organization path and stops on a redirect', async () => {
    const { env } = fixture();
    const minted = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
    const wire = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(minted))
      .mockResolvedValueOnce(Response.redirect('https://example.test/catalog', 307));
    await expect(
      fetchExecutableBenchmarkModelCatalog(
        env,
        {
          benchmarkUserId: account,
          benchmarkOrgId: org,
        },
        wire
      )
    ).rejects.toThrow('HTTP 307');
    expect(wire).toHaveBeenCalledTimes(2);
    expect(wire.mock.calls[1][0]).toEqual(
      new URL(`http://localhost:3000/api/organizations/${org}/models`)
    );
    expect(wire.mock.calls[1][1]).toMatchObject({
      redirect: 'manual',
      headers: { authorization: `Bearer ${minted.access_token}`, 'X-KiloCode-OrganizationId': org },
    });
  });

  it('mints one credential per debug destination with exactly its audience and scope', async () => {
    const { env } = fixture();
    const gateway = utsBotTokenAnswer(KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_INFERENCE_SCOPE);
    const api = utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_AUTO_ROUTING_READ_SCOPE);
    const wire = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(gateway))
      .mockResolvedValueOnce(Response.json(api));
    expect(
      await fetchBenchmarkDestinationToken(env, account, org, DEBUG_CLI_GATEWAY_DESTINATION, wire)
    ).toBe(gateway.access_token);
    expect(
      await fetchBenchmarkDestinationToken(env, account, org, DEBUG_CLI_API_DESTINATION, wire)
    ).toBe(api.access_token);
    expect(wire.mock.calls.map(([, options]) => JSON.parse(options?.body as string))).toEqual([
      { account, audience: KILO_GATEWAY_AUDIENCE, scope: KILO_GATEWAY_INFERENCE_SCOPE },
      { account, audience: KILO_API_AUDIENCE, scope: KILO_API_AUTO_ROUTING_READ_SCOPE },
    ]);
    for (const [, options] of wire.mock.calls) {
      expect(options?.headers).toMatchObject({ authorization: 'Bearer uts-sts-fixture' });
    }
    expect(wire).toHaveBeenCalledTimes(2);
  });

  it('surfaces a destination policy refusal without a two-audience retry', async () => {
    const { env } = fixture();
    const wire = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('denied', { status: 403 }));
    await expect(
      fetchBenchmarkDestinationToken(env, account, org, DEBUG_CLI_API_DESTINATION, wire)
    ).rejects.toThrow('Benchmark UTS mint failed: HTTP 403');
    expect(wire).toHaveBeenCalledTimes(1);
    expect(wire.mock.calls[0][0]).toEqual(new URL(UTS_TEST_MINT_URL));
  });

  it('resolves the development issuer from the container host URL', async () => {
    const { env } = fixture();
    const wire = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(utsBotTokenAnswer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE))
      );
    await fetchBenchmarkUserToken(
      { ...env, KILO_CLI_API_URL: 'http://host.docker.internal:3000' },
      account,
      org,
      KILO_API_AUDIENCE,
      wire
    );
    expect(wire.mock.calls[0][0]).toEqual(new URL(UTS_TEST_MINT_URL));
  });

  it('derives the fixture issuer and mint URL from the canonical development endpoints', async () => {
    expect(UTS_TEST_ISSUER).toBe(UTS_ENDPOINTS.development.issuer);
    expect(UTS_TEST_MINT_URL).toBe(`${UTS_ENDPOINTS.development.issuer}${UTS_BOT_TOKEN_PATH}`);

    const customIssuer = 'https://uts-dev.example.test';
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof UtsContractsModule>();
      return {
        ...actual,
        UTS_ENDPOINTS: {
          ...actual.UTS_ENDPOINTS,
          development: {
            ...actual.UTS_ENDPOINTS.development,
            issuer: customIssuer,
          },
        },
      };
    });
    try {
      const [mockedFixture, mockedToken] = await Promise.all([
        import('./test-support/uts-bot-token'),
        import('./benchmark-token'),
      ]);
      expect(mockedFixture.UTS_TEST_ISSUER).toBe(customIssuer);
      expect(mockedFixture.UTS_TEST_MINT_URL).toBe(`${customIssuer}${UTS_BOT_TOKEN_PATH}`);

      const answer = mockedFixture.utsBotTokenAnswer(
        KILO_API_AUDIENCE,
        KILO_API_BENCHMARK_CATALOG_SCOPE
      );
      const wire = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(answer));
      const { env } = fixture();
      expect(
        await mockedToken.fetchBenchmarkUserToken(env, account, org, KILO_API_AUDIENCE, wire)
      ).toBe(answer.access_token);
      expect(wire.mock.calls[0][0]).toEqual(new URL(mockedFixture.UTS_TEST_MINT_URL));
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });
});

describe('minting STS test binding', () => {
  it.each([
    ['other-audience', UTS_MINT_STS_REQUEST.scope],
    [UTS_MINT_STS_REQUEST.audience, 'other-scope'],
  ])('rejects a %s / %s mint request', async (audience, scope) => {
    const { mintTokens } = fixture();
    await expect(mintTokens({ tokens: [{ audience, scope }] })).rejects.toThrow(
      `unexpected service token mint: audience=${audience} scope=${scope}`
    );
  });
});

describe('benchmark bot token cache', () => {
  const answer = utsBotTokenAnswer(KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE);

  it('reuses one minted token for repeated requests with the same destination', async () => {
    const { env, mintTokens } = fixture();
    const wire = vi.fn<typeof fetch>().mockResolvedValue(Response.json(answer));
    expect(await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire)).toBe(
      answer.access_token
    );
    expect(await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire)).toBe(
      answer.access_token
    );
    expect(wire).toHaveBeenCalledTimes(1);
    expect(mintTokens).toHaveBeenCalledTimes(1);
  });

  it('expires entries at the max TTL and never caches tokens already inside the expiry margin', async () => {
    const now = Date.parse('2026-12-19T12:00:00.000Z');
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(now);
      const { env } = fixture();
      const wire = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(answer))
        .mockResolvedValueOnce(Response.json(answer))
        .mockResolvedValueOnce(Response.json(answer));
      await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire);
      clock.mockReturnValue(now + 299_999);
      await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire);
      expect(wire).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 300_000);
      await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire);
      expect(wire).toHaveBeenCalledTimes(2);

      const shortLived = {
        ...utsBotTokenAnswer(KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE),
        expires_in: 30,
      };
      const shortWire = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(shortLived))
        .mockResolvedValueOnce(Response.json(shortLived));
      clock.mockReturnValue(now);
      await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, shortWire);
      await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, shortWire);
      expect(shortWire).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('clamps cached lifetime to a numeric JWT exp claim', async () => {
    const now = Date.parse('2026-12-19T12:00:00.000Z');
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(now);
      const { env } = fixture();
      const clamped = utsBotTokenAnswer(
        KILO_GATEWAY_AUDIENCE,
        KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
        { exp: Math.floor(now / 1000) + 100 }
      );
      const wire = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(clamped))
        .mockResolvedValueOnce(Response.json(clamped));
      await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire);
      clock.mockReturnValue(now + 39_999);
      await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire);
      expect(wire).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 40_000);
      await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire);
      expect(wire).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('bounds each cache with LRU eviction and isolates destinations', async () => {
    const { env } = fixture();
    const wire = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      const body = JSON.parse(init?.body as string) as { audience: string; scope: string };
      return Response.json(utsBotTokenAnswer(body.audience, body.scope));
    });
    const scope = (index: number) => `kilo-gateway:scope-${index}`;
    for (let index = 0; index < 16; index += 1) {
      await fetchBenchmarkDestinationToken(
        env,
        account,
        org,
        { audience: KILO_GATEWAY_AUDIENCE, scope: scope(index) },
        wire
      );
    }
    await fetchBenchmarkDestinationToken(
      env,
      account,
      org,
      { audience: KILO_GATEWAY_AUDIENCE, scope: scope(0) },
      wire
    );
    expect(wire).toHaveBeenCalledTimes(16);
    await fetchBenchmarkDestinationToken(
      env,
      account,
      org,
      { audience: KILO_GATEWAY_AUDIENCE, scope: scope(16) },
      wire
    );
    expect(wire).toHaveBeenCalledTimes(17);
    await fetchBenchmarkDestinationToken(
      env,
      account,
      org,
      { audience: KILO_GATEWAY_AUDIENCE, scope: scope(0) },
      wire
    );
    expect(wire).toHaveBeenCalledTimes(17);
    await fetchBenchmarkDestinationToken(
      env,
      account,
      org,
      { audience: KILO_GATEWAY_AUDIENCE, scope: scope(1) },
      wire
    );
    expect(wire).toHaveBeenCalledTimes(18);
  });

  it('does not share cached tokens across fetch implementations, STS bindings, or broker environments', async () => {
    const { env } = fixture();
    const firstWire = vi.fn<typeof fetch>().mockResolvedValue(Response.json(answer));
    const secondWire = vi.fn<typeof fetch>().mockResolvedValue(Response.json(answer));
    await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, firstWire);
    await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, secondWire);
    expect(firstWire).toHaveBeenCalledTimes(1);
    expect(secondWire).toHaveBeenCalledTimes(1);

    const other = fixture();
    const sharedWire = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(answer));
    await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, sharedWire);
    await fetchBenchmarkUserToken(other.env, account, org, KILO_GATEWAY_AUDIENCE, sharedWire);
    expect(sharedWire).toHaveBeenCalledTimes(2);

    const production = fixture();
    const devWire = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(answer));
    await fetchBenchmarkUserToken(production.env, account, org, KILO_GATEWAY_AUDIENCE, devWire);
    // The same binding and fetch implementation reject a second broker environment instead of
    // serving the production token from cache.
    await expect(
      fetchBenchmarkUserToken(
        { ...production.env, STS_ENVIRONMENT: 'development' },
        account,
        org,
        KILO_GATEWAY_AUDIENCE,
        devWire
      )
    ).rejects.toThrow('Benchmark UTS mint unavailable: token_unavailable');
    expect(devWire).toHaveBeenCalledTimes(1);
  });

  it('clears the cache on explicit invalidation and fences in-flight mints', async () => {
    const { env } = fixture();
    const wire = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(answer));
    await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire);
    invalidateBenchmarkBotTokenCache();
    await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, wire);
    expect(wire).toHaveBeenCalledTimes(2);

    let release!: (response: Response) => void;
    const gate = new Promise<Response>(resolve => {
      release = resolve;
    });
    let started!: () => void;
    const startedPromise = new Promise<void>(resolve => {
      started = resolve;
    });
    const inFlightWire = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => {
        started();
        return gate;
      })
      .mockResolvedValueOnce(Response.json(answer));
    const pending = fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, inFlightWire);
    await startedPromise;
    invalidateBenchmarkBotTokenCache();
    release(Response.json(answer));
    await pending;
    await fetchBenchmarkUserToken(env, account, org, KILO_GATEWAY_AUDIENCE, inFlightWire);
    expect(inFlightWire).toHaveBeenCalledTimes(2);
  });
});
