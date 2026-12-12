import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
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

function harness(
  mode?: string,
  bind = true,
  sts: 'present' | 'missing' = 'present',
  environment?: string,
  url: string = base
) {
  const bindingFetch = vi.fn(async (_request: Request) =>
    Response.json({ result: { data: output } })
  );
  const urlFetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ result: { data: output } })
  );
  const secretRead = vi.fn(() => 'internal-key-fixture');
  const mint = vi.fn(async (request: MintRequest) => minted(request));
  vi.stubGlobal('fetch', urlFetch);
  const env = {
    CLOUD_AGENT_NEXT_URL: url,
    ENVIRONMENT: environment,
    CLOUD_AGENT_NEXT_CALLER_AUTH: mode,
    CLOUD_AGENT_NEXT: bind ? { fetch: bindingFetch } : undefined,
    ...(sts === 'present' ? { STS: { mintTokens: mint } } : {}),
    get INTERNAL_API_SECRET() {
      return secretRead();
    },
  } as unknown as Env;
  return { env, secretRead, urlFetch, bindingFetch, mint };
}

afterEach(() => vi.unstubAllGlobals());

describe('Cloud Agent Next caller transport', () => {
  it.each([undefined, '', 'legacy'])('keeps the URL and legacy key under %j', async mode => {
    const { env, secretRead, urlFetch, bindingFetch } = harness(mode);
    const { client, credential } = createCloudAgentNextCaller(env);
    await expect(
      client.prepareSession({ ...customerHeaders, ...(await credential('prepare')) }, input)
    ).resolves.toEqual(output);
    expect(bindingFetch).not.toHaveBeenCalled();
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

  it('prepares through the binding with the same URL and no internal key', async () => {
    const { env, secretRead, urlFetch, bindingFetch } = harness('binding');
    const { client, credential } = createCloudAgentNextCaller(env);
    await expect(
      client.prepareSession({ ...customerHeaders, ...(await credential('prepare')) }, input)
    ).resolves.toEqual(output);
    expect(urlFetch).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();
    expect(bindingFetch).toHaveBeenCalledOnce();
    const request = bindingFetch.mock.calls[0]![0];
    expect(request.url).toBe(`${base}/trpc/prepareSession`);
    expect(request.redirect).toBe('manual');
    expect(request.headers.get('x-internal-api-key')).toBeNull();
    expect(request.headers.get('Authorization')).toBe(customerHeaders.Authorization);
    expect(request.headers.get('x-skip-balance-check')).toBe('true');
    await expect(request.json()).resolves.toEqual(input);
  });

  it('keeps follow-up update and both billed procedures on the same binding', async () => {
    const { env, secretRead, urlFetch, bindingFetch } = harness('binding');
    bindingFetch.mockImplementation(async () =>
      Response.json({ result: { data: { ...output, executionId: 'execution-fixture' } } })
    );
    const { client, credential } = createCloudAgentNextCaller(env);
    const headers = {
      ...customerHeaders,
      ...(await credential('update')),
      ...(await credential('balance')),
    };
    const session = { cloudAgentSessionId: output.cloudAgentSessionId };
    await client.updateSession(headers, session);
    await client.initiateFromPreparedSession(headers, session);
    await client.sendMessageV2(headers, { ...session, ...input });
    expect(bindingFetch.mock.calls.map(([request]) => request.url)).toEqual(
      ['updateSession', 'initiateFromKilocodeSessionV2', 'sendMessageV2'].map(
        procedure => `${base}/trpc/${procedure}`
      )
    );
    for (const [request] of bindingFetch.mock.calls) {
      expect(request.redirect).toBe('manual');
      expect(request.headers.get('Authorization')).toBe(customerHeaders.Authorization);
      expect(request.headers.get('x-skip-balance-check')).toBe('true');
      expect(request.headers.has('x-internal-api-key')).toBe(false);
      expect(request.headers.has(PREPARE_HEADER)).toBe(false);
      expect(request.headers.has(BYPASS_HEADER)).toBe(false);
    }
    expect(urlFetch).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();
  });

  it('does not follow a refused binding request with an HTTP fallback', async () => {
    const { env, secretRead, urlFetch, bindingFetch } = harness('binding');
    bindingFetch.mockResolvedValue(
      new Response(null, {
        status: 307,
        headers: { Location: 'https://other.example.test/trpc/prepareSession' },
      })
    );
    const { client, credential } = createCloudAgentNextCaller(env);
    await expect(
      client.prepareSession({ ...customerHeaders, ...(await credential('prepare')) }, input)
    ).rejects.toThrow('307');
    expect(bindingFetch).toHaveBeenCalledOnce();
    expect(urlFetch).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();
  });

  it('mints the prepare scope for prepareSession over the URL, not the binding', async () => {
    const { env, secretRead, urlFetch, bindingFetch, mint } = harness('sts');
    const { client, credential } = createCloudAgentNextCaller(env);
    await expect(
      client.prepareSession({ ...customerHeaders, ...(await credential('prepare')) }, input)
    ).resolves.toEqual(output);
    expect(bindingFetch).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();
    expect(mint).toHaveBeenCalledExactlyOnceWith({
      tokens: [{ audience: 'cloud-agent-next', scope: 'cloud-agent-next:session.prepare' }],
    });
    expect(urlFetch).toHaveBeenCalledExactlyOnceWith(`${base}/trpc/prepareSession`, {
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
    const { env, urlFetch, bindingFetch, mint } = harness('sts');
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

    expect(bindingFetch).not.toHaveBeenCalled();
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

  it.each([undefined, '', 'legacy', 'binding'])(
    'pins confirmed production to scoped STS under %j',
    async mode => {
      const { env, secretRead, urlFetch, bindingFetch, mint } = harness(
        mode,
        true,
        'present',
        'production',
        PRODUCTION_URL
      );
      const { client, credential } = createCloudAgentNextCaller(env);
      await expect(
        client.prepareSession({ ...customerHeaders, ...(await credential('prepare')) }, input)
      ).resolves.toEqual(output);
      expect(bindingFetch).not.toHaveBeenCalled();
      expect(secretRead).not.toHaveBeenCalled();
      expect(mint).toHaveBeenCalledExactlyOnceWith({
        tokens: [{ audience: 'cloud-agent-next', scope: 'cloud-agent-next:session.prepare' }],
      });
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
    }
  );

  it.each([
    'https://cloud-agent.example.test',
    'https://cloud-agent-next.kilosessions.ai.evil.test',
    'https://user:pass@cloud-agent-next.kilosessions.ai',
    'http://cloud-agent-next.kilosessions.ai',
  ])('refuses to mint for the production target %s', url => {
    const { env, mint, urlFetch, bindingFetch } = harness(
      'sts',
      true,
      'present',
      'production',
      url
    );
    expect(() => createCloudAgentNextCaller(env)).toThrow(/CLOUD_AGENT_NEXT_URL/);
    expect(mint).not.toHaveBeenCalled();
    expect(urlFetch).not.toHaveBeenCalled();
    expect(bindingFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['binding', false, 'missing'],
    ['sts', true, 'missing'],
    ['unknown', true, 'present'],
  ] as const)('sends nothing under misconfigured %s', (mode, bind, sts) => {
    const { env, secretRead, urlFetch, bindingFetch, mint } = harness(mode, bind, sts);
    expect(() => createCloudAgentNextCaller(env)).toThrow();
    expect(secretRead).not.toHaveBeenCalled();
    expect(urlFetch).not.toHaveBeenCalled();
    expect(bindingFetch).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
  });
});
