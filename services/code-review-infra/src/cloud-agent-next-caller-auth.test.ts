import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { createCloudAgentNextCaller } from './cloud-agent-next-caller-auth';
import type { Env } from './types';

const base = 'https://cloud-agent.example.test';
const PRODUCTION_URL = 'https://cloud-agent-next.kilosessions.ai';
const output = { cloudAgentSessionId: 'cloud-agent-1', kiloSessionId: 'kilo-1' };
const input = { prompt: 'fixture', mode: 'code', model: 'fixture-model' };
const customerHeaders = {
  Authorization: 'Bearer customer-fixture',
  'x-skip-balance-check': 'true',
};

const PREPARE_HEADER = 'x-kilo-service-authorization';
const BYPASS_HEADER = 'x-kilo-balance-bypass-authorization';

function minted(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(token => ({
      status: 'issued' as const,
      audience: token.audience,
      scope: token.scope,
      token: `token:${token.scope}`,
      jti: `jti:${token.scope}`,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

function harness(environment?: string, url = environment === 'production' ? PRODUCTION_URL : base) {
  const urlFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ result: { data: output } })
  );
  const secretRead = vi.fn(() => 'internal-key-fixture');
  const mint = vi.fn(async (request: MintRequest) => minted(request));
  vi.stubGlobal('fetch', urlFetch);
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    CLOUD_AGENT_NEXT_URL: url,
    ENVIRONMENT: environment,
    STS: { mintTokens: mint },
    get INTERNAL_API_SECRET() {
      return secretRead();
    },
  } as unknown as Env;
  return { env, secretRead, urlFetch, mint };
}

afterEach(() => vi.unstubAllGlobals());

describe('Cloud Agent Next caller transport', () => {
  it('uses the shared key and preserves the user headers in local development', async () => {
    const { env, secretRead, urlFetch, mint } = harness('development');
    const { client, credential } = createCloudAgentNextCaller(env);
    await expect(
      client.prepareSession({ ...customerHeaders, ...(await credential('prepare')) }, input)
    ).resolves.toEqual(output);
    expect(mint).not.toHaveBeenCalled();
    expect(secretRead).toHaveBeenCalledOnce();
    expect(urlFetch).toHaveBeenCalledExactlyOnceWith(`${base}/trpc/prepareSession`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        ...customerHeaders,
        'x-internal-api-key': 'internal-key-fixture',
      },
      body: JSON.stringify(input),
    });
  });

  it('refuses production requests if the mint binding is absent', () => {
    const { env, secretRead, urlFetch } = harness('production');
    delete env.STS;
    expect(() => createCloudAgentNextCaller(env)).toThrow(/STS service binding/);
    expect(urlFetch).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();
  });

  it('guards the production origin shared with the UTS resource-origin contract', () => {
    expect(CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN).toBe(PRODUCTION_URL);
    const { env } = harness('production', CLOUD_AGENT_NEXT_PRODUCTION_ORIGIN);
    expect(() => createCloudAgentNextCaller(env)).not.toThrow();
  });

  it('mints the prepare scope for prepareSession over HTTP', async () => {
    const { env, secretRead, urlFetch, mint } = harness('production');
    const { client, credential } = createCloudAgentNextCaller(env);
    await expect(
      client.prepareSession({ ...customerHeaders, ...(await credential('prepare')) }, input)
    ).resolves.toEqual(output);
    expect(secretRead).not.toHaveBeenCalled();
    expect(mint).toHaveBeenCalledExactlyOnceWith(
      { tokens: [{ audience: 'cloud-agent-next', scope: 'cloud-agent-next:session.prepare' }] },
      expect.any(String)
    );
    expect(urlFetch).toHaveBeenCalledExactlyOnceWith(`${PRODUCTION_URL}/trpc/prepareSession`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        ...customerHeaders,
        [PREPARE_HEADER]: 'Bearer token:cloud-agent-next:session.prepare',
      },
      body: JSON.stringify(input),
    });
  });

  it('mints the update scope for updateSession and the bypass scope for the skip header', async () => {
    const { env, urlFetch, mint } = harness('production');
    urlFetch.mockImplementation(async () =>
      Response.json({ result: { data: { ...output, executionId: 'execution-fixture' } } })
    );
    const { client, credential } = createCloudAgentNextCaller(env);
    const session = { cloudAgentSessionId: output.cloudAgentSessionId };

    await client.updateSession({ ...customerHeaders, ...(await credential('update')) }, session);
    await client.initiateFromPreparedSession(
      { ...customerHeaders, ...(await credential('balance')) },
      session
    );
    await client.sendMessageV2(
      { ...customerHeaders, ...(await credential('balance')) },
      { ...session, ...input }
    );

    // The held bypass token serves both skip requests: one mint per audience and scope.
    expect(
      mint.mock.calls.flatMap(([request]) => request.tokens.map(token => token.scope))
    ).toEqual(['cloud-agent-next:session.update', 'cloud-agent-next:balance.bypass']);
    const headers = urlFetch.mock.calls.map(([, init]) => init?.headers);
    expect(headers[0]).toMatchObject({
      [PREPARE_HEADER]: 'Bearer token:cloud-agent-next:session.update',
    });
    expect(headers[1]).toMatchObject({
      [BYPASS_HEADER]: 'Bearer token:cloud-agent-next:balance.bypass',
    });
    expect(headers[2]).toMatchObject({
      [BYPASS_HEADER]: 'Bearer token:cloud-agent-next:balance.bypass',
    });
    for (const header of headers) {
      expect(header).not.toHaveProperty('x-internal-api-key');
    }
  });
  it.each([
    'https://cloud-agent.example.test',
    'https://cloud-agent-next.kilosessions.ai.evil.test',
    'https://user:pass@cloud-agent-next.kilosessions.ai',
    'http://cloud-agent-next.kilosessions.ai',
  ])('refuses to mint for the production target %s', url => {
    const { env, mint, urlFetch } = harness('production', url);
    expect(() => createCloudAgentNextCaller(env)).toThrow(/CLOUD_AGENT_NEXT_URL/);
    expect(mint).not.toHaveBeenCalled();
    expect(urlFetch).not.toHaveBeenCalled();
  });
});
