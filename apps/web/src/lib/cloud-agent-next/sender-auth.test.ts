import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import type * as StsTokens from '@kilocode/web-shared/lib/sts-service-tokens';
import type * as LegacyCredential from '@kilocode/web-shared/lib/internal-api-secret';
import type * as Trpc from './cloud-agent-client';
import type * as Internal from './cloud-agent-internal-api';
import type * as ReviewBilling from '@/lib/code-reviews/compute-billing';
import type * as ContainerBilling from '@/lib/cloud-agent/compute-billing-mode';

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(),
  stsServiceTokenFrom: jest.fn(),
  stsCallerToken: jest.fn(),
  stsTokenFailure: jest.fn(() => ({ errorName: 'FixtureMintFailure' })),
}));
jest.mock('@kilocode/web-shared/lib/internal-api-secret', () => ({
  readInternalApiSecret: jest.fn(),
}));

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
    CLOUD_AGENT_NEXT_API_URL: base,
    CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH: 'sts',
    CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH: 'sts',
    ...overrides,
  });
  jest.resetModules();
  const mint = jest.mocked(
    jest.requireMock<typeof StsTokens>('@kilocode/web-shared/lib/sts-service-tokens').stsCallerToken
  );
  mint.mockImplementation(async (_environment, request: ServiceTokenRequest) => request.scope);
  const credentialFailure = jest.mocked(
    jest.requireMock<typeof StsTokens>('@kilocode/web-shared/lib/sts-service-tokens')
      .stsTokenFailure
  );
  credentialFailure.mockImplementation(() => ({ errorName: 'FixtureMintFailure' }));
  const legacyRead = jest.mocked(
    jest.requireMock<typeof LegacyCredential>('@kilocode/web-shared/lib/internal-api-secret')
      .readInternalApiSecret
  );
  legacyRead.mockResolvedValue('legacy-fixture');
  const fetch = jest.spyOn(globalThis, 'fetch');
  const { CloudAgentNextClient } = jest.requireActual<typeof Trpc>('./cloud-agent-client');
  const internal = jest.requireActual<typeof Internal>('./cloud-agent-internal-api');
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
  const prepare = (client: Trpc.CloudAgentNextClient) =>
    client.prepareSession({
      prompt: 'fixture',
      mode: 'code',
      model: 'fixture-model',
      githubRepo: 'owner/repo',
    });
  const send = (client: Trpc.CloudAgentNextClient) =>
    client.sendMessage({
      cloudAgentSessionId: sessionId,
      messageId: 'msg_fixture',
      payload: { type: 'prompt', prompt: 'fixture', mode: 'code', model: 'fixture-model' },
    });

  const sendMessage = (client: Trpc.CloudAgentNextClient) =>
    client.sendMessage({
      cloudAgentSessionId: sessionId,
      payload: { type: 'prompt', prompt: 'fixture', mode: 'code', model: 'fixture-model' },
    });
  const initiate = (client: Trpc.CloudAgentNextClient) =>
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
    (client: Trpc.CloudAgentNextClient) => Promise<unknown>,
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

  it('does not mint bypass when the caller does not request it', async () => {
    const { mint, fetch, CloudAgentNextClient } = harness();
    fetch.mockResolvedValue(Response.json({ result: { data: {} } }));
    await prepare(new CloudAgentNextClient(userBearer, { delegatedAuthority: true }));
    const request = wireRequest(fetch);
    expect(request.headers.get(skipHeader)).toBeNull();
    expect(request.headers.get(bypassHeader)).toBeNull();
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '', 'legacy', 'typo'])(
    'pins confirmed production senders to sts under %j',
    async value => {
      const { mint, legacyRead, fetch, CloudAgentNextClient, internal } = harness({
        CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH: value,
        CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH: value,
      });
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
    }
  );

  it('mints the exact prepare scope from the pinned local STS issuer to the pinned loopback Worker in development', async () => {
    const { mint, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    });
    fetch.mockResolvedValue(Response.json({ result: { data: {} } }));
    await prepare(new CloudAgentNextClient(userBearer, { delegatedAuthority: true }));
    const request = wireRequest(fetch);
    expect(`${new URL(request.url).origin}${new URL(request.url).pathname}`).toBe(
      'http://localhost:8794/trpc/prepareSession'
    );
    expect(request.redirect).toBe('error');
    expect(request.headers.get(actionHeader)).toBe('Bearer cloud-agent-next:session.prepare');
    expect(request.headers.get('x-internal-api-key')).toBeNull();
    // The isolated dev-stack grant: the local `web` identity at exactly
    // LOCAL_STS_ISSUER holds cloud-agent-next:session.prepare (the hosted
    // staging policy and the production grant stay untouched).
    expect(mint.mock.calls).toEqual([
      ['development', { audience: 'cloud-agent-next', scope: 'cloud-agent-next:session.prepare' }],
    ]);
    expect(legacyRead).not.toHaveBeenCalled();
  });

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

  it('keeps the base local STS error for an internal caller', async () => {
    const { mint, credentialFailure, legacyRead, fetch, internal } = harness({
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

    await expect(internal.closeCloudAgentOrgStreams('user-fixture', 'org-fixture')).rejects.toThrow(
      'No STS service token for cloud-agent-next:streams.close; try again'
    );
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
    mint.mockReturnValue(new Promise<string>(() => undefined));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const observed: unknown[] = [];
    const pending = send(new CloudAgentNextClient(userBearer, { skipBalanceCheck: true })).catch(
      error => observed.push(error)
    );
    await jest.advanceTimersByTimeAsync(0);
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

  it.each([
    [
      'any Worker other than the pinned loopback origin',
      'http://localhost:8825',
      'http://localhost:9999',
    ],
    [
      'any STS origin other than the pinned local issuer',
      'http://localhost:8790',
      'http://localhost:8794',
    ],
    ['a 127.0.0.1 spelling of the local issuer', 'http://127.0.0.1:8825', 'http://localhost:8794'],
  ])('refuses development STS to %s', async (_label, stsUrl, workerUrl) => {
    const { mint, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: stsUrl,
      CLOUD_AGENT_NEXT_API_URL: workerUrl,
    });
    await expect(new CloudAgentNextClient(userBearer).health()).rejects.toThrow();
    expect(mint).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses the local STS path when Vercel env labels are set, even to development', async () => {
    const { mint, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL: undefined,
      VERCEL_ENV: 'development',
      VERCEL_TARGET_ENV: 'development',
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    });
    await expect(new CloudAgentNextClient(userBearer).health()).rejects.toThrow();
    expect(mint).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses the local STS path on Vercel (VERCEL=1) even with both env labels absent', async () => {
    const { mint, legacyRead, fetch, CloudAgentNextClient } = harness({
      VERCEL: '1',
      VERCEL_ENV: undefined,
      VERCEL_TARGET_ENV: undefined,
      STS_URL: 'http://localhost:8825',
      CLOUD_AGENT_NEXT_API_URL: 'http://localhost:8794',
    });
    await expect(new CloudAgentNextClient(userBearer).health()).rejects.toThrow();
    expect(mint).not.toHaveBeenCalled();
    expect(mint).not.toHaveBeenCalled();
    expect(legacyRead).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps tRPC legacy independently of the HTTP switch', async () => {
    const { mint, fetch, CloudAgentNextClient } = harness({
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
      CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH: undefined,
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

  it('keeps internal HTTP legacy independently of tRPC', async () => {
    const { mint, fetch, internal } = harness({
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
      CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH: undefined,
    });
    fetch.mockResolvedValue(new Response(null, { status: 204 }));
    await internal.closeCloudAgentOrgStreams('user-fixture', 'org-fixture');
    const request = wireRequest(fetch);
    expect(request.redirect).toBe('follow');
    expect(request.headers.get('x-internal-api-key')).toBe('legacy-fixture');
    expect(request.headers.get(actionHeader)).toBeNull();
    expect(mint).not.toHaveBeenCalled();
  });

  it.each([
    { VERCEL_ENV: 'preview' },
    { VERCEL_TARGET_ENV: 'staging' },
    {
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
      CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH: 'typo',
      CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH: 'typo',
    },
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

  it.each(['legacy', 'sts'])('refuses an unpinned native destination in %s mode', sender => {
    const { fetch, CloudAgentNextClient } = harness({
      CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH: sender,
      CLOUD_AGENT_NEXT_API_URL: 'https://cloud-agent-next.example.test',
    });
    expect(() => new CloudAgentNextClient(userBearer, { forwardedUtsBearer: true })).toThrow(
      'Cloud Agent is unavailable'
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['legacy', 'sts'])(
    'never follows a native user-bearer redirect in %s mode',
    async sender => {
      const nativeFetch = globalThis.fetch;
      const { fetch, mint, legacyRead, CloudAgentNextClient } = harness({
        CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH: sender,
      });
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
    }
  );
});

const billingReads = [
  [
    'Code Review',
    () =>
      jest
        .requireActual<typeof ReviewBilling>('@/lib/code-reviews/compute-billing')
        .isCodeReviewComputeBillingEnabled({ type: 'org', id: 'org-fixture' }),
    { enabled: true },
    true,
  ],
  [
    'personal container',
    () =>
      jest
        .requireActual<typeof ContainerBilling>('@/lib/cloud-agent/compute-billing-mode')
        .readPersonalContainersBillingMode('user-fixture', 'standard-3'),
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

  it('keeps the legacy body behavior and does not mint a credential', async () => {
    jest.useFakeTimers();
    const { mint, fetch } = harness({
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
      CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH: undefined,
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
    expect(wireRequest(fetch).redirect).toBe('follow');
    expect(mint).not.toHaveBeenCalled();
  });
});

type RestCall = (internal: typeof Internal) => Promise<unknown>;
const organizationId = 'org-fixture';
const userId = 'user-fixture';
const build = { organizationId, credentialId: 'fixture', buildGeneration: 'fixture' };

describe('Cloud Agent Next internal HTTP sender', () => {
  it.each([
    [
      'GET',
      '/internal/code-review/billing/org/org-fixture',
      'code-review-billing.read',
      () =>
        jest
          .requireActual<typeof ReviewBilling>('@/lib/code-reviews/compute-billing')
          .isCodeReviewComputeBillingEnabled({ type: 'org', id: organizationId }),
      { enabled: true },
    ],
    [
      'GET',
      '/internal/containers/billing/user/user-fixture/standard-3',
      'container-billing.read',
      () =>
        jest
          .requireActual<typeof ContainerBilling>('@/lib/cloud-agent/compute-billing-mode')
          .readPersonalContainersBillingMode(userId, 'standard-3'),
      { billingMode: 'shadow' },
    ],
    [
      'GET',
      '/internal/byoc/vercel-enrollment/org-fixture',
      'byoc-enrollment.read',
      internal => internal.getVercelComputeEnrollment(organizationId),
      { enrolled: true },
    ],
    [
      'GET',
      '/internal/byoc/vercel-enrollment/user/user-fixture',
      'byoc-enrollment.read',
      internal => internal.getVercelComputeEnrollmentForUser(userId),
      { enrolled: true },
    ],
    [
      'GET',
      '/internal/byoc/vercel-runtime-identity',
      'byoc-runtime-identity.read',
      internal => internal.getVercelRuntimeIdentity(),
      { wrapperVersion: 'v1', releasedAt: '2026-12-01', digest: 'fixture' },
    ],
    [
      'POST',
      '/internal/byoc/vercel-snapshot-build/start',
      'byoc-snapshot-build.start',
      internal => internal.startVercelSnapshotBuild(build),
      {},
    ],
    [
      'POST',
      '/internal/byoc/vercel-snapshot-build/cleanup',
      'byoc-snapshot-build.cleanup',
      internal => internal.cleanupVercelSnapshotBuild(build),
      {},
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
