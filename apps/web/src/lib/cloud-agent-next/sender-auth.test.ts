import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import type * as StsTokensType from '@kilocode/web-shared/lib/sts-service-tokens';
import type * as LegacyCredentialType from '@kilocode/web-shared/lib/internal-api-secret';
import type * as TrpcType from './cloud-agent-client';
import type * as InternalType from './cloud-agent-internal-api';
import type * as ReviewBillingType from '@/lib/code-reviews/compute-billing';
import type * as ContainerBillingType from '@/lib/cloud-agent/compute-billing-mode';

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(),
  stsServiceTokenFrom: jest.fn(),
  stsCallerToken: jest.fn(),
  stsTokenFailure: jest.fn(() => ({ errorName: 'FixtureMintFailure' })),
}));
jest.mock('@kilocode/web-shared/lib/internal-api-secret', () => ({
  readInternalApiSecret: jest.fn(),
}));

let StsTokens: typeof StsTokensType;
let LegacyCredential: typeof LegacyCredentialType;
let CloudAgentNextClient: typeof TrpcType.CloudAgentNextClient;
let internal: typeof InternalType;
let ReviewBilling: typeof ReviewBillingType;
let ContainerBilling: typeof ContainerBillingType;

beforeAll(async () => {
  [
    StsTokens,
    LegacyCredential,
    { CloudAgentNextClient },
    internal,
    ReviewBilling,
    ContainerBilling,
  ] = await Promise.all([
    import('@kilocode/web-shared/lib/sts-service-tokens'),
    import('@kilocode/web-shared/lib/internal-api-secret'),
    import('./cloud-agent-client'),
    import('./cloud-agent-internal-api'),
    import('@/lib/code-reviews/compute-billing'),
    import('@/lib/cloud-agent/compute-billing-mode'),
  ]);
});

const base = 'https://cloud-agent-next.kilosessions.ai';
const sessionId = 'session-fixture';
const userBearer = 'customer-fixture';
const actionHeader = 'x-kilo-service-authorization';
const bypassHeader = 'x-kilo-balance-bypass-authorization';
const skipHeader = 'x-skip-balance-check';

function harness(overrides: Record<string, string | undefined> = {}) {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    KILO_STS_WORKLOAD: 'web',
    KILO_PORT_OFFSET: undefined,
    CLOUD_AGENT_NEXT_API_URL: base,
    ...overrides,
  });
  const mint = jest.mocked(StsTokens.stsCallerToken);
  mint.mockReset();
  mint.mockImplementation(async (_environment, request: ServiceTokenRequest) => request.scope);
  const credentialFailure = jest.mocked(StsTokens.stsTokenFailure);
  credentialFailure.mockReset();
  credentialFailure.mockImplementation(() => ({ errorName: 'FixtureMintFailure' }));
  const legacyRead = jest.mocked(LegacyCredential.readInternalApiSecret);
  legacyRead.mockReset();
  legacyRead.mockResolvedValue('legacy-fixture');
  const fetch = jest.spyOn(globalThis, 'fetch');
  return { mint, credentialFailure, legacyRead, fetch, CloudAgentNextClient, internal };
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function wireRequest(fetch: jest.SpiedFunction<typeof globalThis.fetch>) {
  expect(fetch).toHaveBeenCalledTimes(1);
  const [input, init] = fetch.mock.calls[0]!;
  return new Request(input, init);
}

describe('Cloud Agent Next Web sender', () => {
  const prepare = (client: TrpcType.CloudAgentNextClient) =>
    client.prepareSession({
      prompt: 'fixture',
      mode: 'code',
      model: 'fixture-model',
      githubRepo: 'owner/repo',
    });
  const prepareImmediate = (client: TrpcType.CloudAgentNextClient) =>
    client.prepareSession({
      prompt: 'fixture',
      mode: 'code',
      model: 'fixture-model',
      githubRepo: 'owner/repo',
      autoInitiate: true,
    });
  const send = (client: TrpcType.CloudAgentNextClient) =>
    client.sendMessage({
      cloudAgentSessionId: sessionId,
      messageId: 'msg_fixture',
      payload: { type: 'prompt', prompt: 'fixture', mode: 'code', model: 'fixture-model' },
    });

  const sendMessage = (client: TrpcType.CloudAgentNextClient) =>
    client.sendMessage({
      cloudAgentSessionId: sessionId,
      payload: { type: 'prompt', prompt: 'fixture', mode: 'code', model: 'fixture-model' },
    });
  const initiate = (client: TrpcType.CloudAgentNextClient) =>
    client.initiateFromPreparedSession({ cloudAgentSessionId: sessionId });

  it.each([
    ['prepareSession', prepare, 'session.prepare', false, false],
    ['prepareSession', prepare, 'session.prepare', true, true],
    ['cleanupSession', client => client.cleanupSession(sessionId), 'session.cleanup', false, false],
    ['initiateFromKilocodeSessionV2', initiate, null, true, false],
    ['initiateFromKilocodeSessionV2', initiate, null, false, true],
    ['sendMessageV2', sendMessage, null, true, false],
    ['sendMessageV2', sendMessage, null, false, true],
    ['health', client => client.health(), null, false, false],
  ] satisfies [
    string,
    (client: TrpcType.CloudAgentNextClient) => Promise<unknown>,
    string | null,
    boolean,
    boolean,
  ][])(
    'separates user, service action and bypass on %s',
    async (procedure, send, action, bypass, delegatedAuthority) => {
      const { mint, legacyRead, fetch, CloudAgentNextClient } = harness();
      fetch.mockResolvedValue(
        Response.json({ result: { data: { cloudAgentSessionId: sessionId } } })
      );
      await send(
        new CloudAgentNextClient(userBearer, { skipBalanceCheck: true, delegatedAuthority })
      );
      const request = wireRequest(fetch);
      expect(`${new URL(request.url).origin}${new URL(request.url).pathname}`).toBe(
        `${base}/trpc/${procedure}`
      );
      expect(request.redirect).toBe('error');
      expect(request.headers.get('authorization')).toBe(`Bearer ${userBearer}`);
      expect(request.headers.get(actionHeader)).toBe(
        action ? `Bearer cloud-agent-next:${action}` : null
      );
      expect(request.headers.get(bypassHeader)).toBe(
        bypass ? 'Bearer cloud-agent-next:balance.bypass' : null
      );
      expect(request.headers.get(skipHeader)).toBe(bypass ? 'true' : null);
      expect(request.headers.get('x-internal-api-key')).toBeNull();
      expect(mint.mock.calls).toEqual(
        [...(action ? [action] : []), ...(bypass ? ['balance.bypass'] : [])].map(scope => [
          'production',
          { audience: 'cloud-agent-next', scope: `cloud-agent-next:${scope}` },
        ])
      );
      expect(legacyRead).not.toHaveBeenCalled();
    }
  );

  it('mints a balance-skip credential for a non-delegated prepareSession that initiates immediately', async () => {
    const { mint, fetch, CloudAgentNextClient } = harness();
    fetch.mockResolvedValue(
      Response.json({ result: { data: { cloudAgentSessionId: sessionId } } })
    );
    await prepareImmediate(new CloudAgentNextClient(userBearer, { skipBalanceCheck: true }));
    const request = wireRequest(fetch);
    expect(request.headers.get(actionHeader)).toBe('Bearer cloud-agent-next:session.prepare');
    expect(request.headers.get(bypassHeader)).toBe('Bearer cloud-agent-next:balance.bypass');
    expect(request.headers.get(skipHeader)).toBe('true');
    expect(mint.mock.calls).toEqual([
      ['production', { audience: 'cloud-agent-next', scope: 'cloud-agent-next:session.prepare' }],
      ['production', { audience: 'cloud-agent-next', scope: 'cloud-agent-next:balance.bypass' }],
    ]);
  });

  it.each([
    ['omitted', undefined],
    ['false', false],
  ] satisfies [string, boolean | undefined][])(
    'does not mint a balance-skip credential for a non-delegated split-flow prepareSession (%s autoInitiate)',
    async (_label, autoInitiate) => {
      const { mint, fetch, CloudAgentNextClient } = harness();
      fetch.mockResolvedValue(Response.json({ result: { data: {} } }));
      await new CloudAgentNextClient(userBearer, { skipBalanceCheck: true }).prepareSession({
        prompt: 'fixture',
        mode: 'code',
        model: 'fixture-model',
        githubRepo: 'owner/repo',
        ...(autoInitiate === undefined ? {} : { autoInitiate }),
      });
      const request = wireRequest(fetch);
      expect(request.headers.get(actionHeader)).toBe('Bearer cloud-agent-next:session.prepare');
      expect(request.headers.get(bypassHeader)).toBeNull();
      expect(request.headers.get(skipHeader)).toBeNull();
      expect(mint.mock.calls).toEqual([
        ['production', { audience: 'cloud-agent-next', scope: 'cloud-agent-next:session.prepare' }],
      ]);
    }
  );

  it('does not mint bypass when the caller does not request it', async () => {
    const { mint, fetch, CloudAgentNextClient } = harness();
    fetch.mockResolvedValue(Response.json({ result: { data: {} } }));
    await prepare(new CloudAgentNextClient(userBearer, { delegatedAuthority: true }));
    const request = wireRequest(fetch);
    expect(request.headers.get(skipHeader)).toBeNull();
    expect(request.headers.get(bypassHeader)).toBeNull();
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('uses scoped STS for both production senders', async () => {
    const { mint, legacyRead, fetch, CloudAgentNextClient, internal } = harness();
    fetch.mockResolvedValue(Response.json({ result: { data: {} } }));
    await prepare(new CloudAgentNextClient(userBearer));
    fetch.mockResolvedValue(new Response(null, { status: 204 }));
    await internal.closeCloudAgentOrgStreams('user-fixture', 'org-fixture');
    expect(mint.mock.calls).toEqual([
      ['production', { audience: 'cloud-agent-next', scope: 'cloud-agent-next:session.prepare' }],
      ['production', { audience: 'cloud-agent-next', scope: 'cloud-agent-next:streams.close' }],
    ]);
    const requests = fetch.mock.calls.map(([input, init]) => new Request(input, init));
    expect(requests.map(request => request.redirect)).toEqual(['error', 'error']);
    expect(requests.map(request => request.headers.get(actionHeader))).toEqual([
      'Bearer cloud-agent-next:session.prepare',
      'Bearer cloud-agent-next:streams.close',
    ]);
    for (const request of requests) expect(request.headers.get('x-internal-api-key')).toBeNull();
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it.each([
    ['http://localhost:8794', undefined],
    ['http://localhost:8994', '200'],
    ['http://127.0.0.1:8994', '200'],
  ])('mints the local prepare scope for %s with offset %s', async (origin, offset) => {
    const { mint, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: origin,
      KILO_PORT_OFFSET: offset,
    });
    fetch.mockResolvedValue(Response.json({ result: { data: {} } }));
    await prepare(new CloudAgentNextClient(userBearer, { delegatedAuthority: true }));
    const request = wireRequest(fetch);
    expect(`${new URL(request.url).origin}${new URL(request.url).pathname}`).toBe(
      `${origin}/trpc/prepareSession`
    );
    expect(request.redirect).toBe('error');
    expect(request.headers.get(actionHeader)).toBe('Bearer cloud-agent-next:session.prepare');
    expect(request.headers.get('x-internal-api-key')).toBeNull();
    expect(mint.mock.calls).toEqual([
      ['development', { audience: 'cloud-agent-next', scope: 'cloud-agent-next:session.prepare' }],
    ]);
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it.each([
    ['https://cloud-agent-next.example.test', undefined],
    ['http://localhost:9999', undefined],
    ['http://localhost:8794', '200'],
  ])(
    'refuses a noncanonical local tRPC destination %s with offset %s before reading credentials',
    async (url, offset) => {
      const { mint, legacyRead, fetch, CloudAgentNextClient } = harness({
        VERCEL: undefined,
        VERCEL_ENV: undefined,
        VERCEL_TARGET_ENV: undefined,
        STS_URL: 'http://localhost:8825',
        CLOUD_AGENT_NEXT_API_URL: url,
        KILO_PORT_OFFSET: offset,
      });
      await expect(prepare(new CloudAgentNextClient(userBearer))).rejects.toThrow();
      expect(mint).not.toHaveBeenCalled();
      expect(legacyRead).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it('answers an unavailable local prepare mint as retryable without contacting the Worker', async () => {
    const { mint, credentialFailure, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    });
    mint.mockRejectedValueOnce(new Error('fixture local mint failure'));
    credentialFailure.mockReturnValueOnce({
      errorName: 'ServiceTokenError',
      reason: 'unavailable',
    });

    await expect(prepare(new CloudAgentNextClient(userBearer))).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Cloud Agent is temporarily unavailable. Try again.',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('answers an unavailable local initiation mint as retryable without contacting the Worker', async () => {
    const { mint, credentialFailure, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    });
    mint.mockRejectedValueOnce(new Error('fixture local mint failure'));
    credentialFailure.mockReturnValueOnce({
      errorName: 'ServiceTokenError',
      reason: 'unavailable',
    });

    await expect(
      initiate(new CloudAgentNextClient(userBearer, { skipBalanceCheck: true }))
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Cloud Agent is temporarily unavailable. Try again.',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('answers an unavailable local send mint as retryable without contacting the Worker', async () => {
    const { mint, credentialFailure, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    });
    mint.mockRejectedValueOnce(new Error('fixture local mint failure'));
    credentialFailure.mockReturnValueOnce({
      errorName: 'ServiceTokenError',
      reason: 'unavailable',
    });

    await expect(
      send(new CloudAgentNextClient(userBearer, { skipBalanceCheck: true }))
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Cloud Agent is temporarily unavailable. Try again.',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('keeps a local send denial non-retryable', async () => {
    const { mint, credentialFailure, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    });
    mint.mockRejectedValueOnce(new Error('fixture local denial'));
    credentialFailure.mockReturnValueOnce({
      errorName: 'ServiceTokenError',
      reason: 'denied',
      deniedReason: 'scope_not_allowed',
    });

    await expect(
      send(new CloudAgentNextClient(userBearer, { skipBalanceCheck: true }))
    ).rejects.toMatchObject({
      cause: {
        name: 'ServiceSenderCredentialError',
        failure: { kind: 'refused', reason: 'scope_not_allowed' },
      },
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('answers a local send credential budget timeout as retryable without contacting the Worker', async () => {
    jest.useFakeTimers();
    const { mint, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    });
    const mintStarted = Promise.withResolvers<void>();
    mint.mockImplementation(() => {
      mintStarted.resolve();
      return new Promise<string>(() => undefined);
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const observed: unknown[] = [];
    const pending = send(new CloudAgentNextClient(userBearer, { skipBalanceCheck: true })).catch(
      error => observed.push(error)
    );
    await mintStarted.promise;
    await jest.advanceTimersByTimeAsync(8_000);
    await pending;

    expect(observed).toEqual([
      expect.objectContaining({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Cloud Agent is temporarily unavailable. Try again.',
      }),
    ]);
    expect(warn).toHaveBeenCalledWith('[cloud-agent] Send could not mint its service credential', {
      event: 'cloud_agent_send_credential_unavailable',
      endpoint: 'sendMessage',
      reason: 'timeout',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('answers a production send credential budget timeout as retryable', async () => {
    jest.useFakeTimers();
    const { mint, legacyRead, fetch, CloudAgentNextClient } = harness();
    mint.mockReturnValue(new Promise<string>(() => undefined));
    let observed: unknown;
    const pending = send(new CloudAgentNextClient(userBearer, { skipBalanceCheck: true })).catch(
      error => (observed = error)
    );
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(8_000);
    await pending;

    expect(observed).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Cloud Agent is temporarily unavailable. Try again.',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('keeps the credential budget timeout for session preparation', async () => {
    jest.useFakeTimers();
    const { mint, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    });
    mint.mockReturnValue(new Promise<string>(() => undefined));
    let observed: unknown;
    const pending = prepare(new CloudAgentNextClient(userBearer)).catch(
      error => (observed = error)
    );
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(8_000);
    await pending;

    expect(observed).toMatchObject({ cause: { name: 'ServiceFetchTimeoutError' } });
    expect(observed).not.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(fetch).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('keeps legacy tRPC headers in preview', async () => {
    const { mint, fetch, CloudAgentNextClient } = harness({
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    fetch.mockResolvedValue(Response.json({ result: { data: {} } }));
    await prepare(new CloudAgentNextClient(userBearer, { skipBalanceCheck: true }));
    const request = wireRequest(fetch);
    expect(request.redirect).toBe('follow');
    expect(request.headers.get('authorization')).toBe(`Bearer ${userBearer}`);
    expect(request.headers.get(skipHeader)).toBe('true');
    expect(request.headers.get('x-internal-api-key')).toBe('legacy-fixture');
    expect(request.headers.get(actionHeader)).toBeNull();
    expect(request.headers.get(bypassHeader)).toBeNull();
    expect(mint).not.toHaveBeenCalled();
  });

  it.each([
    { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' },
    {
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    },
  ])('keeps legacy HTTP headers outside production (%j)', async overrides => {
    const { mint, fetch, internal } = harness(overrides);
    fetch.mockResolvedValue(new Response(null, { status: 204 }));
    await internal.closeCloudAgentOrgStreams('user-fixture', 'org-fixture');
    const request = wireRequest(fetch);
    expect(request.redirect).toBe('follow');
    expect(request.headers.get('x-internal-api-key')).toBe('legacy-fixture');
    expect(request.headers.get(actionHeader)).toBeNull();
    expect(mint).not.toHaveBeenCalled();
  });

  it.each([
    { KILO_STS_WORKLOAD: 'ai-gateway' },
    { CLOUD_AGENT_NEXT_API_URL: 'https://cloud-agent-next.example.test' },
    { CLOUD_AGENT_NEXT_API_URL: 'https://cloud-agent-next.kilosessions.ai/not-the-origin' },
  ])('refuses before mint or fetch for %j', async overrides => {
    const { mint, legacyRead, fetch, CloudAgentNextClient, internal } = harness(overrides);
    await expect(new CloudAgentNextClient(userBearer).health()).rejects.toThrow();
    await expect(
      internal.closeCloudAgentOrgStreams('user-fixture', 'org-fixture')
    ).rejects.toThrow();
    expect(mint).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never falls back or sends a partially authorized request when bypass mint fails', async () => {
    const { mint, legacyRead, fetch, CloudAgentNextClient } = harness();
    mint.mockImplementation(async (_environment, request) => {
      if (request.scope === 'cloud-agent-next:balance.bypass')
        throw new Error('fixture mint failure');
      return request.scope;
    });
    await expect(
      prepare(
        new CloudAgentNextClient(userBearer, { skipBalanceCheck: true, delegatedAuthority: true })
      )
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Cloud Agent is temporarily unavailable. Try again.',
      cause: {
        cause: {
          name: 'ServiceSenderCredentialError',
          failure: { kind: 'unavailable', reason: 'mint_failed' },
        },
      },
    });
    expect(mint).toHaveBeenCalledTimes(2);
    expect(legacyRead).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not retry a receiver refusal with the shared key', async () => {
    const { fetch, internal, legacyRead } = harness();
    fetch.mockResolvedValue(new Response(null, { status: 401 }));
    await expect(internal.closeCloudAgentOrgStreams('user-fixture', 'org-fixture')).rejects.toThrow(
      '401'
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('does not forward either STS request when a loopback receiver redirects', async () => {
    const nativeFetch = globalThis.fetch;
    const { fetch, legacyRead, CloudAgentNextClient, internal } = harness();
    const paths: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url);
      response.writeHead(request.url === '/unexpected' ? 204 : 307, { location: '/unexpected' });
      response.end();
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('No loopback address');
      fetch.mockImplementation((input, init) => {
        const target = new URL(String(input));
        expect(target.origin).toBe(base);
        return nativeFetch(`http://127.0.0.1:${address.port}${target.pathname}`, init);
      });
      await expect(prepare(new CloudAgentNextClient(userBearer))).rejects.toThrow('fetch failed');
      await expect(
        internal.closeCloudAgentOrgStreams('user-fixture', 'org-fixture')
      ).rejects.toThrow('fetch failed');
      expect(paths).toEqual(['/trpc/prepareSession', '/internal/streams/close']);
      expect(legacyRead).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });

  it('refuses an unpinned native destination', () => {
    const { fetch, CloudAgentNextClient } = harness({
      CLOUD_AGENT_NEXT_API_URL: 'https://cloud-agent-next.example.test',
    });
    expect(() => new CloudAgentNextClient(userBearer, { forwardedUtsBearer: true })).toThrow(
      'Cloud Agent is unavailable'
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never follows a native user-bearer redirect', async () => {
    const nativeFetch = globalThis.fetch;
    const { fetch, mint, legacyRead, CloudAgentNextClient } = harness();
    const paths: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url);
      response.writeHead(request.url === '/unexpected' ? 204 : 307, { location: '/unexpected' });
      response.end();
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('No loopback address');
      fetch.mockImplementation((input, init) => {
        const target = new URL(String(input));
        expect(target.origin).toBe(base);
        return nativeFetch(`http://127.0.0.1:${address.port}${target.pathname}`, init);
      });
      const client = new CloudAgentNextClient(userBearer, { forwardedUtsBearer: true });
      await expect(client.getSession(sessionId)).rejects.toThrow('fetch failed');
      expect(paths).toEqual(['/trpc/getSession']);
      expect(legacyRead).not.toHaveBeenCalled();
      expect(mint).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });
});

const billingReads = [
  [
    'Code Review',
    () => ReviewBilling.isCodeReviewComputeBillingEnabled({ type: 'org', id: 'org-fixture' }),
    { enabled: true },
    true,
  ],
  [
    'personal container',
    () => ContainerBilling.readPersonalContainersBillingMode('user-fixture', 'standard-3'),
    { billingMode: 'shadow' },
    'shadow',
  ],
] as const;

describe.each(billingReads)('%s billing deadline', (_label, read, data, value) => {
  it('never fetches after the credential consumes the entire budget', async () => {
    jest.useFakeTimers();
    const { mint, fetch } = harness();
    const credential = Promise.withResolvers<string>();
    mint.mockReturnValue(credential.promise);
    const rejected = expect(read()).rejects.toMatchObject({ name: 'ServiceFetchTimeoutError' });
    await jest.advanceTimersByTimeAsync(8_000);
    await rejected;
    credential.resolve('late-fixture');
    await jest.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('times out and aborts headers at the original deadline after a slow mint', async () => {
    jest.useFakeTimers();
    const { mint, fetch } = harness();
    const credential = Promise.withResolvers<string>();
    mint.mockReturnValue(credential.promise);
    fetch.mockImplementation(() => new Promise(() => {}));
    let observed: unknown;
    const pending = read().catch(error => (observed = error));
    await jest.advanceTimersByTimeAsync(6_000);
    credential.resolve('fixture');
    await jest.advanceTimersByTimeAsync(1_999);
    const request = wireRequest(fetch);
    expect(observed).toBeUndefined();
    expect(request.signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(observed).toMatchObject({ name: 'ServiceFetchTimeoutError' });
    expect(request.signal.aborted).toBe(true);
    await pending;
  });

  it('bounds the body by what remains after mint and headers and cancels a stalled stream', async () => {
    jest.useFakeTimers();
    const { mint, fetch } = harness();
    const credential = Promise.withResolvers<string>();
    const headers = Promise.withResolvers<Response>();
    const cancel = jest.fn<() => void>();
    mint.mockReturnValue(credential.promise);
    fetch.mockReturnValue(headers.promise);
    let observed: unknown;
    const pending = read().catch(error => (observed = error));
    await jest.advanceTimersByTimeAsync(6_000);
    credential.resolve('fixture');
    await jest.advanceTimersByTimeAsync(1_000);
    headers.resolve(new Response(new ReadableStream({ cancel })));
    await jest.advanceTimersByTimeAsync(999);
    expect(observed).toBeUndefined();
    expect(cancel).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(observed).toMatchObject({ name: 'ServiceFetchTimeoutError', stage: 'response_body' });
    expect(cancel).toHaveBeenCalledTimes(1);
    await pending;
  });

  it('keeps the legacy billing credential and body behavior on the local stack', async () => {
    jest.useFakeTimers();
    const { mint, fetch } = harness({
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    });
    let body!: ReadableStreamDefaultController<Uint8Array>;
    fetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            body = controller;
          },
        })
      )
    );
    const pending = read();
    await jest.advanceTimersByTimeAsync(8_001);
    body.enqueue(new TextEncoder().encode(JSON.stringify(data)));
    body.close();
    await expect(pending).resolves.toBe(value);
    const request = wireRequest(fetch);
    expect(request.redirect).toBe('follow');
    expect(request.headers.get('x-internal-api-key')).toBe('legacy-fixture');
    expect(request.headers.get(actionHeader)).toBeNull();
    expect(mint).not.toHaveBeenCalled();
  });
});

type RestCall = (client: typeof InternalType) => Promise<unknown>;
const organizationId = 'org-fixture';
const userId = 'user-fixture';

describe('Cloud Agent Next internal HTTP sender', () => {
  it.each([
    [
      'GET',
      '/internal/code-review/billing/org/org-fixture',
      'code-review-billing.read',
      () => ReviewBilling.isCodeReviewComputeBillingEnabled({ type: 'org', id: organizationId }),
      { enabled: true },
    ],
    [
      'GET',
      '/internal/containers/billing/user/user-fixture/standard-3',
      'container-billing.read',
      () => ContainerBilling.readPersonalContainersBillingMode(userId, 'standard-3'),
      { billingMode: 'shadow' },
    ],
    [
      'POST',
      '/internal/streams/close',
      'streams.close',
      internal => internal.closeCloudAgentOrgStreams(userId, organizationId),
      {},
    ],
    [
      'POST',
      '/internal/widgets/approval-key',
      'widget-approval-key.read',
      internal =>
        internal.readCloudAgentWidgetApprovalKey({
          userId,
          organizationId,
          kiloSessionId: 'kilo-fixture',
          cloudAgentSessionId: sessionId,
        }),
      { approvalKey: 'a'.repeat(64) },
    ],
  ] satisfies [string, string, string, RestCall, object][])(
    'sends the one service credential on %s %s',
    async (method, path, scope, send, data) => {
      const h = harness();
      h.fetch.mockResolvedValue(Response.json(data));
      await send(h.internal);
      const request = wireRequest(h.fetch);
      expect(request.method).toBe(method);
      expect(request.url).toBe(`${base}${path}`);
      expect(request.redirect).toBe('error');
      expect(request.headers.get(actionHeader)).toBe(`Bearer cloud-agent-next:${scope}`);
      expect(request.headers.get('authorization')).toBeNull();
      expect(request.headers.get(bypassHeader)).toBeNull();
      expect(request.headers.get(skipHeader)).toBeNull();
      expect(request.headers.get('x-internal-api-key')).toBeNull();
      expect(h.mint.mock.calls).toEqual([
        ['production', { audience: 'cloud-agent-next', scope: `cloud-agent-next:${scope}` }],
      ]);
      expect(h.legacyRead).not.toHaveBeenCalled();
    }
  );
});
