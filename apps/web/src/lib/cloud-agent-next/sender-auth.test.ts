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
  stsTokenFailure: () => ({ errorName: 'FixtureMintFailure' }),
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
    jest.requireMock<typeof StsTokens>('@kilocode/web-shared/lib/sts-service-tokens')
      .stsServiceToken
  );
  mint.mockImplementation(async (_environment, request: ServiceTokenRequest) => request.scope);
  const legacyRead = jest.mocked(
    jest.requireMock<typeof LegacyCredential>('@kilocode/web-shared/lib/internal-api-secret')
      .readInternalApiSecret
  );
  legacyRead.mockResolvedValue('legacy-fixture');
  const fetch = jest.spyOn(globalThis, 'fetch');
  const { CloudAgentNextClient } = jest.requireActual<typeof Trpc>('./cloud-agent-client');
  const internal = jest.requireActual<typeof Internal>('./cloud-agent-internal-api');
  return { mint, legacyRead, fetch, CloudAgentNextClient, internal };
}

afterEach(() => {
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

  it.each([
    ['prepareSession', prepare, 'session.prepare', true],
    ['cleanupSession', client => client.cleanupSession(sessionId), 'session.cleanup', false],
    [
      'initiateFromKilocodeSessionV2',
      client => client.initiateFromPreparedSession({ cloudAgentSessionId: sessionId }),
      null,
      true,
    ],
    [
      'sendMessageV2',
      client =>
        client.sendMessage({
          cloudAgentSessionId: sessionId,
          payload: { type: 'prompt', prompt: 'fixture', mode: 'code', model: 'fixture-model' },
        }),
      null,
      true,
    ],
    ['health', client => client.health(), null, false],
  ] satisfies [
    string,
    (client: Trpc.CloudAgentNextClient) => Promise<unknown>,
    string | null,
    boolean,
  ][])(
    'separates user, service action and bypass on %s',
    async (procedure, send, action, bypass) => {
      const { mint, legacyRead, fetch, CloudAgentNextClient } = harness();
      fetch.mockResolvedValue(
        Response.json({ result: { data: { cloudAgentSessionId: sessionId } } })
      );
      await send(new CloudAgentNextClient(userBearer, { skipBalanceCheck: true }));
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
    await prepare(new CloudAgentNextClient(userBearer));
    const request = wireRequest(fetch);
    expect(request.headers.get(skipHeader)).toBeNull();
    expect(request.headers.get(bypassHeader)).toBeNull();
    expect(mint).toHaveBeenCalledTimes(1);
  });

  it('keeps tRPC legacy independently of the HTTP switch', async () => {
    const { mint, fetch, CloudAgentNextClient } = harness({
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
    const { mint, fetch, internal } = harness({ CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH: undefined });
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
    { CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH: 'typo', CLOUD_AGENT_NEXT_INTERNAL_SENDER_AUTH: 'typo' },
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
      prepare(new CloudAgentNextClient(userBearer, { skipBalanceCheck: true }))
    ).rejects.toThrow('No STS service token');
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
