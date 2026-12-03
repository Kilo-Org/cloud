import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
} from '@kilocode/auto-routing-contracts';
import {
  KILO_API_AUDIENCE,
  KILO_API_AUTO_ROUTING_READ_SCOPE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_BOT_TOKEN_MINT_SCOPE,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  DEBUG_CLI_API_DESTINATION,
  DEBUG_CLI_GATEWAY_DESTINATION,
  fetchBenchmarkDestinationToken,
  fetchBenchmarkUserToken,
  UNSPLIT_CLI_TOKEN,
  UnsplitCliTokenRetired,
  type BenchmarkBotTokenEnv,
} from './benchmark-token';
import { fetchExecutableBenchmarkModelCatalog } from './executable-models';

const issuer = 'http://localhost:8800';
const account = DEFAULT_BENCHMARK_USER_ID;
const org = DEFAULT_BENCHMARK_ORG_ID;
const workload = 'auto-routing-benchmark';
const stsRequest = { audience: 'uts', scope: UTS_BOT_TOKEN_MINT_SCOPE };

function fixture(source?: string) {
  const bundle = vi.fn(async () => ({
    status: 'ok' as const,
    workload: 'auto-routing-benchmark',
    environment: 'production' as const,
    etag: '"auto-routing-benchmark-fixture"',
    stale: false,
    fetchedAt: '2026-12-02T00:00:00.000Z',
    secrets: { BOT_TOKEN_MINT_SECRET: { value: 'legacy-mint-fixture', version: 1 } },
    missing: [],
  }));
  const mintTokens = vi.fn<NonNullable<BenchmarkBotTokenEnv['STS']>['mintTokens']>(async () => ({
    status: 'ok',
    tokens: [
      {
        ...stsRequest,
        status: 'issued',
        jti: 'fixture',
        token: 'sts-fixture',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      },
    ],
  }));
  const env = {
    BENCHMARK_BOT_TOKEN_SOURCE: source,
    KILO_CLI_API_URL: 'http://localhost:3000',
    KILO_WEB_API_BASE_URL: 'http://localhost:3100',
    STS: { mintTokens, getBundle: bundle },
  } satisfies BenchmarkBotTokenEnv;
  return { env, mintTokens, bundle };
}

function answer(audience: string, scope: string, claims: Record<string, unknown> = {}) {
  const payload = Buffer.from(
    JSON.stringify({
      iss: issuer,
      aud: audience,
      scope,
      sub: account,
      org,
      client_id: workload,
      req: workload,
      bot_user: true,
      ...claims,
    })
  ).toString('base64url');
  return {
    access_token: `fixture.${payload}.fixture`,
    token_type: 'Bearer',
    expires_in: 600,
    audience,
    scope,
  };
}

describe('direct benchmark catalog bot mint', () => {
  it.each([
    [KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE],
    [KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE],
  ] as const)('mints one %s credential via the Worker binding and UTS', async (audience, scope) => {
    const { env, bundle, mintTokens } = fixture('uts');
    const response = answer(audience, scope);
    const wire = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(response));
    expect(await fetchBenchmarkUserToken(env, account, org, audience, wire)).toBe(
      response.access_token
    );
    expect(mintTokens).toHaveBeenCalledWith({ tokens: [stsRequest] });
    expect(bundle).not.toHaveBeenCalled();
    expect(wire).toHaveBeenCalledTimes(1);
    const [input, options] = wire.mock.calls[0];
    expect(input).toEqual(new URL('/internal/bot-tokens', issuer));
    expect(options).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: { authorization: 'Bearer sts-fixture' },
    });
    expect(options?.body).toBe(JSON.stringify({ account, audience, scope }));
  });

  it.each([
    [undefined, KILO_GATEWAY_AUDIENCE],
    ['legacy', KILO_API_AUDIENCE],
    ['uts', UNSPLIT_CLI_TOKEN],
  ] as const)('preserves the old mint for source %s and path %s', async (source, audience) => {
    const { env, bundle, mintTokens } = fixture(source);
    const wire = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ token: 'legacy-fixture', expiresAt: 'later' }));
    expect(await fetchBenchmarkUserToken(env, account, org, audience, wire)).toBe('legacy-fixture');
    expect(bundle).toHaveBeenCalledTimes(1);
    expect(mintTokens).not.toHaveBeenCalled();
    const [input, options] = wire.mock.calls[0];
    expect(input).toEqual(new URL('http://localhost:3100/api/internal/bot-token'));
    expect(options?.body).toBe(
      JSON.stringify({
        userId: account,
        organizationId: org,
        ...(audience === UNSPLIT_CLI_TOKEN ? {} : { audience }),
      })
    );
  });

  it('refuses unfenced identities and destinations before accessing either credential', async () => {
    const { env, bundle, mintTokens } = fixture('uts');
    const wire = vi.fn<typeof fetch>();
    for (const [runtime, userId, organizationId] of [
      [env, 'bot-internal-other', org],
      [env, account, '00000000-0000-4000-8000-000000000000'],
      [{ ...env, KILO_CLI_API_URL: 'https://catalog.example.test' }, account, org],
      [{ ...env, BENCHMARK_BOT_TOKEN_SOURCE: 'invalid' }, account, org],
    ] as const) {
      await expect(
        fetchBenchmarkUserToken(runtime, userId, organizationId, KILO_GATEWAY_AUDIENCE, wire)
      ).rejects.toThrow();
    }
    expect(wire).not.toHaveBeenCalled();
    expect(bundle).not.toHaveBeenCalled();
    expect(mintTokens).not.toHaveBeenCalled();
  });

  it('never retries via Web after an STS failure, redirect, bad response or policy-org mismatch', async () => {
    const { env, bundle } = fixture('uts');
    const wire = vi.fn<typeof fetch>();
    await expect(
      fetchBenchmarkUserToken({ ...env, STS: undefined }, account, org, KILO_GATEWAY_AUDIENCE, wire)
    ).rejects.toThrow('sts_binding_missing');
    expect(wire).not.toHaveBeenCalled();
    const good = answer(KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE);
    const wrongOrg = answer(KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE, {
      org: 'other',
    });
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
      expect(wire.mock.calls[0][0]).toEqual(new URL('/internal/bot-tokens', issuer));
    }
    expect(bundle).not.toHaveBeenCalled();
  });

  it('sends only the API catalog token to the exact organization path and stops on a redirect', async () => {
    const { env, bundle } = fixture('uts');
    const minted = answer(KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE);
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
    expect(bundle).not.toHaveBeenCalled();
  });

  it('retires the unsplit mint before reading a credential or calling a host', async () => {
    const { env, bundle, mintTokens } = fixture('uts');
    const wire = vi.fn<typeof fetch>();
    await expect(
      fetchBenchmarkUserToken(
        { ...env, BENCHMARK_UNSPLIT_CLI_TOKEN_ISSUER: 'uts' },
        account,
        org,
        UNSPLIT_CLI_TOKEN,
        wire
      )
    ).rejects.toBeInstanceOf(UnsplitCliTokenRetired);
    expect(wire).not.toHaveBeenCalled();
    expect(bundle).not.toHaveBeenCalled();
    expect(mintTokens).not.toHaveBeenCalled();
  });

  it('mints one credential per debug destination with exactly its audience and scope', async () => {
    const { env, bundle, mintTokens } = fixture('uts');
    const gateway = answer(KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_INFERENCE_SCOPE);
    const api = answer(KILO_API_AUDIENCE, KILO_API_AUTO_ROUTING_READ_SCOPE);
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
      expect(options?.headers).toMatchObject({ authorization: 'Bearer sts-fixture' });
    }
    expect(bundle).not.toHaveBeenCalled();
    expect(wire).toHaveBeenCalledTimes(2);
    expect(mintTokens.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('refuses a split destination off the UTS source before any host call', async () => {
    const { env, bundle, mintTokens } = fixture('legacy');
    const wire = vi.fn<typeof fetch>();
    await expect(
      fetchBenchmarkDestinationToken(env, account, org, DEBUG_CLI_GATEWAY_DESTINATION, wire)
    ).rejects.toThrow('BENCHMARK_BOT_TOKEN_SOURCE=uts');
    expect(wire).not.toHaveBeenCalled();
    expect(bundle).not.toHaveBeenCalled();
    expect(mintTokens).not.toHaveBeenCalled();
  });

  it('surfaces a destination policy refusal without a two-audience retry', async () => {
    const { env, bundle } = fixture('uts');
    const wire = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('denied', { status: 403 }));
    await expect(
      fetchBenchmarkDestinationToken(env, account, org, DEBUG_CLI_API_DESTINATION, wire)
    ).rejects.toThrow('Benchmark UTS mint failed: HTTP 403');
    expect(wire).toHaveBeenCalledTimes(1);
    expect(wire.mock.calls[0][0]).toEqual(new URL('/internal/bot-tokens', issuer));
    expect(bundle).not.toHaveBeenCalled();
  });
});
