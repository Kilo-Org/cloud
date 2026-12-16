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
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  DEBUG_CLI_API_DESTINATION,
  DEBUG_CLI_GATEWAY_DESTINATION,
  fetchBenchmarkDestinationToken,
  fetchBenchmarkUserToken,
  type BenchmarkBotTokenEnv,
} from './benchmark-token';
import { fetchExecutableBenchmarkModelCatalog } from './executable-models';
import {
  UTS_MINT_STS_REQUEST,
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
});
