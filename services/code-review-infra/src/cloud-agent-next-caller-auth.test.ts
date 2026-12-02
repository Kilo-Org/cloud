import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCloudAgentNextCaller } from './cloud-agent-next-caller-auth';
import type { Env } from './types';

const base = 'https://cloud-agent.example.test';
const output = { cloudAgentSessionId: 'cloud-agent-1', kiloSessionId: 'kilo-1' };
const input = { prompt: 'fixture', mode: 'code', model: 'fixture-model' };
const customerHeaders = {
  Authorization: 'Bearer customer-fixture',
  'x-skip-balance-check': 'true',
};

function harness(mode?: string, bind = true) {
  const bindingFetch = vi.fn(async (_request: Request) =>
    Response.json({ result: { data: output } })
  );
  const urlFetch = vi.fn(async () => Response.json({ result: { data: output } }));
  const secretRead = vi.fn(() => 'internal-key-fixture');
  vi.stubGlobal('fetch', urlFetch);
  const env = {
    CLOUD_AGENT_NEXT_URL: base,
    CLOUD_AGENT_NEXT_CALLER_AUTH: mode,
    CLOUD_AGENT_NEXT: bind ? { fetch: bindingFetch } : undefined,
    get INTERNAL_API_SECRET() {
      return secretRead();
    },
  } as unknown as Env;
  return { env, secretRead, urlFetch, bindingFetch };
}

afterEach(() => vi.unstubAllGlobals());

describe('Cloud Agent Next caller transport', () => {
  it.each([undefined, '', 'legacy'])('keeps the URL and legacy key under %j', async mode => {
    const { env, secretRead, urlFetch, bindingFetch } = harness(mode);
    const { client, credential } = createCloudAgentNextCaller(env);
    await expect(
      client.prepareSession({ ...customerHeaders, ...(await credential()) }, input)
    ).resolves.toEqual(output);
    expect(bindingFetch).not.toHaveBeenCalled();
    expect(secretRead).toHaveBeenCalledOnce();
    expect(urlFetch).toHaveBeenCalledExactlyOnceWith(`${base}/trpc/prepareSession`, {
      method: 'POST',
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
      client.prepareSession({ ...customerHeaders, ...(await credential()) }, input)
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
    const headers = { ...customerHeaders, ...(await credential()) };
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
      expect(request.headers.has('x-kilo-service-authorization')).toBe(false);
      expect(request.headers.has('x-kilo-balance-bypass-authorization')).toBe(false);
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
      client.prepareSession({ ...customerHeaders, ...(await credential()) }, input)
    ).rejects.toThrow('307');
    expect(bindingFetch).toHaveBeenCalledOnce();
    expect(urlFetch).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();
  });

  it.each([
    ['binding', false],
    ['unknown', true],
  ] as const)('sends nothing under misconfigured %s', (mode, bind) => {
    const { env, secretRead, urlFetch, bindingFetch } = harness(mode, bind);
    expect(() => createCloudAgentNextCaller(env)).toThrow();
    expect(secretRead).not.toHaveBeenCalled();
    expect(urlFetch).not.toHaveBeenCalled();
    expect(bindingFetch).not.toHaveBeenCalled();
  });
});
