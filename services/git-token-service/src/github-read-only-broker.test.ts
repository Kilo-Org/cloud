import { generateKeyPairSync } from 'node:crypto';
import { getWorkerDb } from '@kilocode/db/client';
import { clearGitHubEgressRouteCacheForTest } from '@kilocode/worker-utils/github-egress-route';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitTokenRPCEntrypoint, type IssueGitHubSessionCapabilityParams } from './index.js';
import { GitHubSessionCapabilityCodec } from './github-session-capability.js';
import { RPC_TEST_PROPS, RPC_TEST_STS_ENV, withCloudAgentRpcTokens } from './rpc-test-auth.js';
import { testSts } from './sts-test-fixture.js';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    constructor(
      _ctx: unknown,
      readonly env: unknown
    ) {}
  },
}));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const INTEGRATION_ID = '00000000-0000-4000-8000-000000000002';
const REPOSITORY_ID = 42;
const TOKEN = 'synthetic-repository-read-token';
const PERMISSIONS = { contents: 'read', metadata: 'read' };
const CAPABILITY_KEY = Buffer.alloc(32, 5).toString('base64');
const privateKey = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;
const activeInstallation = {
  id: INTEGRATION_ID,
  platform_installation_id: '123',
  platform_account_login: 'example',
  github_app_type: 'standard',
  integration_status: 'active',
  owned_by_organization_id: ORG_ID,
  owned_by_user_id: null,
  repository_access: 'all',
  repositories: [],
  permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
};
const issueParams = {
  githubRepo: 'example/repository',
  userId: 'synthetic-user',
  orgId: ORG_ID,
  outboundContainerId: 'preflight-00000000-0000-4000-8000-000000000003',
  accessPurpose: 'workflow',
  allowUserAuthorization: false,
  readOnly: true,
} satisfies IssueGitHubSessionCapabilityParams;
const discoveryUrl = 'https://github.com/example/repository.git/info/refs?service=git-upload-pack';
const uploadUrl = 'https://github.com/example/repository.git/git-upload-pack';

describe('managed read-only GitHub capability at the broker RPC boundary', () => {
  const readInstallations = vi.fn<() => Promise<unknown[]>>();
  const mint = vi.fn<() => Response>();
  const repository = vi.fn<() => Response>();
  const upstream = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

  function installationTokenRequests() {
    return upstream.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([, init]) => {
        if (typeof init?.body !== 'string') throw new Error('Missing token request body');
        return JSON.parse(init.body) as unknown;
      });
  }

  function installationTokenResponse(fields: Record<string, unknown> = {}) {
    return Response.json(
      {
        token: TOKEN,
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        permissions: PERMISSIONS,
        repository_selection: 'selected',
        repositories: [{ id: REPOSITORY_ID, name: 'repository' }],
        ...fields,
      },
      { status: 201 }
    );
  }

  function createBroker(tokenCache?: Pick<KVNamespace, 'get' | 'put'>) {
    return withCloudAgentRpcTokens(
      new GitTokenRPCEntrypoint(
        { props: RPC_TEST_PROPS } as ExecutionContext,
        {
          ...RPC_TEST_STS_ENV,
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          HYPERDRIVE: { connectionString: 'postgres://test' },
          GITHUB_APP_ID: '12345',
          STS: testSts({
            GITHUB_APP_PRIVATE_KEY: privateKey,
            SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: CAPABILITY_KEY,
          }),
          GITHUB_APP_SLUG: 'synthetic-app',
          GITHUB_APP_BOT_USER_ID: '123',
          ...(tokenCache === undefined ? {} : { TOKEN_CACHE: tokenCache }),
        } as unknown as CloudflareEnv
      )
    );
  }

  async function issue(broker: GitTokenRPCEntrypoint) {
    const result = await broker.issueGitHubSessionCapability(issueParams);
    expect(result).toMatchObject({
      success: true,
      readOnly: true,
      repositoryId: REPOSITORY_ID,
      integrationId: INTEGRATION_ID,
      ownedByOrganizationId: ORG_ID,
      source: 'installation',
    });
    if (!result.success) throw new Error(result.reason);
    return result.capability;
  }

  function redeem(
    broker: GitTokenRPCEntrypoint,
    capability: string,
    requestMethod: string,
    requestUrl: string
  ) {
    return broker.redeemGitHubSessionCapability({
      capability,
      outboundContainerId: issueParams.outboundContainerId,
      requestMethod,
      requestUrl,
    });
  }

  beforeEach(() => {
    clearGitHubEgressRouteCacheForTest();
    readInstallations.mockReset().mockResolvedValue([activeInstallation]);
    mint.mockReset().mockImplementation(installationTokenResponse);
    repository.mockReset().mockImplementation(() =>
      Response.json({
        id: REPOSITORY_ID,
        full_name: 'example/repository',
      })
    );
    vi.mocked(getWorkerDb).mockReturnValue({
      select: (selection: object) => {
        const builder = {
          from: () => builder,
          leftJoin: () => builder,
          innerJoin: () => builder,
          where: () => builder,
          orderBy: () => builder,
          limit: () => builder,
          then: (resolve: (value: unknown[]) => unknown) =>
            ('readAt' in selection ? Promise.resolve([]) : readInstallations()).then(resolve),
        };
        return builder;
      },
    } as never);
    upstream.mockClear().mockImplementation(async (url, init) => {
      expect(init?.redirect).toBe('manual');
      switch (url) {
        case 'https://api.github.com/app/installations/123/access_tokens':
          return mint();
        case 'https://api.github.com/repos/example/repository':
          expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${TOKEN}`);
          return repository();
        default:
          throw new Error('Unexpected test upstream');
      }
    });
    vi.stubGlobal('fetch', upstream);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('discovers support without organization lookup, provider I/O, or minting', () => {
    expect(createBroker().supportsReadOnlyGitHubSessionCapability()).toBe(true);
    expect(readInstallations).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('pins the exact managed integration and repository, then mints only by that ID on redemption and reissue', async () => {
    const broker = createBroker();
    const capability = await issue(broker);
    expect(capability).toMatch(/^kgh2\./);
    expect(new GitHubSessionCapabilityCodec(CAPABILITY_KEY).decode(capability)).toMatchObject({
      readOnly: true,
      accessPurpose: 'workflow',
      integrationId: INTEGRATION_ID,
      repositoryId: REPOSITORY_ID,
      source: 'installation',
    });

    for (const [method, url] of [
      ['GET', discoveryUrl],
      ['POST', uploadUrl],
    ]) {
      await expect(redeem(broker, capability, method, url)).resolves.toMatchObject({
        success: true,
        readOnly: true,
        source: 'installation',
        authorization: `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`,
      });
    }
    await expect(
      broker.issueGitHubSessionCapability({
        ...issueParams,
        expectedIntegrationId: INTEGRATION_ID,
        repositoryId: REPOSITORY_ID,
      })
    ).resolves.toMatchObject({ success: true, readOnly: true, repositoryId: REPOSITORY_ID });
    expect(installationTokenRequests()).toEqual([
      { repositories: ['repository'], permissions: PERMISSIONS },
      { repository_ids: [REPOSITORY_ID], permissions: PERMISSIONS },
      { repository_ids: [REPOSITORY_ID], permissions: PERMISSIONS },
      { repository_ids: [REPOSITORY_ID], permissions: PERMISSIONS },
    ]);
  });

  it('denies every non-upload-pack route without contacting upstream or forwarding anonymously', async () => {
    const broker = createBroker();
    const capability = await issue(broker);
    upstream.mockClear();
    readInstallations.mockClear();
    for (const [method, url] of [
      ['GET', 'https://github.com/example/other.git/info/refs?service=git-upload-pack'],
      ['POST', 'https://github.com/example/repository.git/git-receive-pack'],
      ['GET', 'https://github.com/example/repository.git/info/refs?service=git-receive-pack'],
      ['GET', `${discoveryUrl}&service=git-upload-pack`],
      ['POST', `${uploadUrl}?`],
      ['GET', 'https://github.com/example/repository/info/refs?service=git-upload-pack'],
      ['GET', 'https://github.com/example/repository.git/info/refs'],
      ['POST', 'https://github.com/example/repository.git/info/lfs/objects/batch'],
      ['GET', 'https://api.github.com/repos/example/repository'],
      ['PUT', 'https://api.github.com/repos/example/repository/contents/file'],
      ['POST', 'https://api.github.com/graphql'],
      ['GET', 'https://codeload.github.com/example/repository/zip/refs/heads/main'],
    ]) {
      await expect(redeem(broker, capability, method, url)).resolves.toMatchObject({
        success: false,
      });
    }
    expect(upstream).not.toHaveBeenCalled();
    expect(readInstallations).not.toHaveBeenCalled();
  });

  it.each<Partial<IssueGitHubSessionCapabilityParams>>([
    { orgId: undefined },
    { accessPurpose: undefined },
    { accessPurpose: 'agent' },
    { allowUserAuthorization: true },
    { taskScope: { scopeId: 'test-scope', taskRef: 'refs/heads/kilo/test' } },
    { readOnly: false as never },
    { repositoryId: 0 },
  ])('rejects incompatible read-only inputs before lookup: %j', async overrides => {
    await expect(
      createBroker().issueGitHubSessionCapability({ ...issueParams, ...overrides })
    ).resolves.toEqual({ success: false, reason: 'capability_configuration_error' });
    expect(readInstallations).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it('rejects a personal or ambiguous association and never tries a credential fallback', async () => {
    readInstallations
      .mockResolvedValueOnce([
        {
          ...activeInstallation,
          owned_by_organization_id: null,
          owned_by_user_id: issueParams.userId,
        },
      ])
      .mockResolvedValueOnce([
        activeInstallation,
        { ...activeInstallation, id: ORG_ID, platform_installation_id: '456' },
      ]);
    const broker = createBroker();
    await expect(broker.issueGitHubSessionCapability(issueParams)).resolves.toEqual({
      success: false,
      reason: 'integration_mismatch',
    });
    await expect(broker.issueGitHubSessionCapability(issueParams)).resolves.toEqual({
      success: false,
      reason: 'no_installation_found',
      rejectionProvenance: 'ambiguous_eligible_installations',
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    { permissions: { contents: 'write', metadata: 'read' } },
    { permissions: { ...PERMISSIONS, issues: 'read' } },
    { permissions: { metadata: 'read' } },
    { repository_selection: 'all' },
    { repositories: undefined },
    {
      repositories: [
        { id: REPOSITORY_ID, name: 'repository' },
        { id: 99, name: 'other' },
      ],
    },
  ])(
    'refuses installation tokens that do not prove the exact permission and repository scope: %j',
    async fields => {
      mint.mockImplementationOnce(() => installationTokenResponse(fields));
      await expect(createBroker().issueGitHubSessionCapability(issueParams)).resolves.toEqual({
        success: false,
        reason: 'repository_permissions_unavailable',
      });
      expect(mint).toHaveBeenCalledOnce();
      expect(repository).not.toHaveBeenCalled();
    }
  );

  it('isolates the read-only cache and renews with the same narrow scope when stale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const initialNow = Date.now();
    const cachedToken = { token: TOKEN, expiresAt: initialNow + 60 * 60 * 1000 };
    const cache = {
      get: vi.fn((key: string) =>
        key.endsWith(':read-only:v1')
          ? cachedToken
          : {
              token: 'synthetic-write-token',
              expiresAt: cachedToken.expiresAt,
            }
      ),
      put: vi.fn(),
    };
    const broker = createBroker(cache as unknown as Pick<KVNamespace, 'get' | 'put'>);
    const capability = await issue(broker);
    expect(mint).toHaveBeenCalledOnce();
    expect(cache.put).toHaveBeenCalledWith(
      'gh-token:123:standard:repository-id:42:read-only:v1',
      expect.any(String),
      expect.any(Object)
    );
    // A fresh isolate (new cache binding object) reads the shared KV entry.
    const otherCache = {
      get: vi.fn((key: string) =>
        key.endsWith(':read-only:v1')
          ? cachedToken
          : {
              token: 'synthetic-write-token',
              expiresAt: cachedToken.expiresAt,
            }
      ),
      put: vi.fn(),
    };
    const otherBroker = createBroker(otherCache as unknown as Pick<KVNamespace, 'get' | 'put'>);
    await expect(redeem(otherBroker, capability, 'GET', discoveryUrl)).resolves.toMatchObject({
      success: true,
      readOnly: true,
    });
    expect(otherCache.get).toHaveBeenCalledExactlyOnceWith(
      'gh-token:123:standard:repository-id:42:read-only:v1',
      'json'
    );
    expect(mint).toHaveBeenCalledOnce();

    vi.setSystemTime(initialNow + 61_000);
    cachedToken.expiresAt = Date.now();
    await expect(redeem(otherBroker, capability, 'POST', uploadUrl)).resolves.toMatchObject({
      success: true,
      readOnly: true,
    });
    expect(mint).toHaveBeenCalledTimes(2);
    expect(installationTokenRequests().at(-1)).toEqual({
      repository_ids: [REPOSITORY_ID],
      permissions: PERMISSIONS,
    });
  });

  it('rejects provider redirects and a public/replaced name that resolves to another repository ID', async () => {
    const broker = createBroker();
    const capability = await issue(broker);
    const redirect = () =>
      new Response(null, {
        status: 302,
        headers: { Location: 'https://api.github.com/repos/example/other-repository' },
      });
    mint.mockImplementationOnce(redirect);
    await expect(redeem(broker, capability, 'GET', discoveryUrl)).resolves.toEqual({
      success: false,
      reason: 'source_unavailable',
    });
    repository.mockImplementationOnce(redirect);
    await expect(redeem(broker, capability, 'GET', discoveryUrl)).resolves.toEqual({
      success: false,
      reason: 'source_unavailable',
    });
    repository.mockImplementationOnce(() =>
      Response.json({ id: 99, full_name: 'example/repository' })
    );
    await expect(redeem(broker, capability, 'GET', discoveryUrl)).resolves.toEqual({
      success: false,
      reason: 'repository_mismatch',
    });
    expect(upstream.mock.calls.map(([url]) => url)).not.toContain(
      'https://api.github.com/repos/example/other-repository'
    );
  });

  it('rejects container, integration and installation changes without minting a new token', async () => {
    const broker = createBroker();
    const capability = await issue(broker);
    upstream.mockClear();
    await expect(
      broker.redeemGitHubSessionCapability({
        capability,
        outboundContainerId: 'other-container',
        requestMethod: 'GET',
        requestUrl: discoveryUrl,
      })
    ).resolves.toEqual({ success: false, reason: 'container_mismatch' });
    readInstallations.mockResolvedValue([{ ...activeInstallation, id: ORG_ID }]);
    await expect(redeem(broker, capability, 'GET', discoveryUrl)).resolves.toEqual({
      success: false,
      reason: 'integration_mismatch',
    });
    readInstallations.mockResolvedValue([
      { ...activeInstallation, platform_installation_id: '456' },
    ]);
    await expect(redeem(broker, capability, 'GET', discoveryUrl)).resolves.toEqual({
      success: false,
      reason: 'identity_mismatch',
    });
    expect(upstream).not.toHaveBeenCalled();
  });
});
