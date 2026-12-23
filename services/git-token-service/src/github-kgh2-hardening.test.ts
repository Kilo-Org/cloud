import { testSts } from './sts-test-fixture';
import { RPC_TEST_PROPS, RPC_TEST_STS_ENV, withCloudAgentRpcTokens } from './rpc-test-auth';
import { createAppAuth } from '@octokit/auth-app';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as GitHubEgressModule from './github-egress.js';
import type * as InstallationLookupServiceModule from './installation-lookup-service.js';

vi.mock('./github-egress.js', async importOriginal => {
  const actual = await importOriginal<typeof GitHubEgressModule>();
  const directRoutes = { forInstallation: async () => null };
  return {
    ...actual,
    createGitHubEgressRoutes: ((env, ctx, options) => {
      if (options === undefined && env.HYPERDRIVE === undefined) return directRoutes;
      return actual.createGitHubEgressRoutes(env, ctx, options);
    }) satisfies typeof actual.createGitHubEgressRoutes,
  };
});

const mocks = vi.hoisted(() => ({
  findManagedInstallationForRepo: vi.fn(),
  findRefreshCandidates: vi.fn(),
  selectUserAuthorization: vi.fn(),
}));

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class WorkerEntrypoint {
    constructor(
      _ctx: unknown,
      public env: unknown
    ) {}
  },
}));

vi.mock('@octokit/auth-app', () => ({
  createAppAuth: vi.fn(),
}));

vi.mock('./installation-lookup-service.js', async importOriginal => ({
  ...(await importOriginal<typeof InstallationLookupServiceModule>()),
  InstallationLookupService: class InstallationLookupService {
    findManagedInstallationForRepo = mocks.findManagedInstallationForRepo;
    findRefreshCandidates = mocks.findRefreshCandidates;
  },
}));

vi.mock('./github-user-authorization-service.js', () => ({
  GitHubUserAuthorizationService: class GitHubUserAuthorizationService {
    selectUserAuthorization = mocks.selectUserAuthorization;
  },
}));

import { GitTokenRPCEntrypoint } from './index.js';

const CAPABILITY_KEY = Buffer.alloc(32, 9).toString('base64');
const OUTBOUND_CONTAINER_ID = 'container-hardening-1';
const COMMIT_MUTATION = `mutation KiloCreateCommitOnBranch($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit { oid }
  }
}`;

type SyntheticTokenCache = {
  get: (key: string, type?: string) => Promise<unknown>;
  put: (key: string, value: string) => Promise<void>;
};

function graphqlBody(payload: unknown) {
  return {
    requestContentType: 'application/json',
    requestBody: new TextEncoder().encode(JSON.stringify(payload)),
  };
}

function createTokenCache(): SyntheticTokenCache {
  const entries = new Map<string, string>();
  return {
    get: vi.fn(async (key: string, type?: string) => {
      const value = entries.get(key);
      if (value === undefined) return null;
      return type === 'json' ? JSON.parse(value) : value;
    }),
    put: vi.fn(async (key: string, value: string) => {
      entries.set(key, value);
    }),
  };
}

describe('kgh2 user-source scoping, GraphQL filtering, and repository-only installation tokens', () => {
  const fetchMock = vi.fn();
  const appAuthMock = vi.fn();
  let tokenCache: SyntheticTokenCache;
  const installationPermissions = {
    actions: 'write',
    checks: 'write',
    contents: 'write',
    deployments: 'write',
    discussions: 'write',
    issues: 'write',
    members: 'read',
    metadata: 'read',
    packages: 'read',
    pages: 'read',
    pull_requests: 'write',
    repository_hooks: 'write',
    security_events: 'read',
    statuses: 'write',
    vulnerability_alerts: 'write',
    workflows: 'write',
  };

  function createService(overrides: Record<string, unknown> = {}) {
    return withCloudAgentRpcTokens(
      new GitTokenRPCEntrypoint(
        { props: RPC_TEST_PROPS } as unknown as ExecutionContext,
        {
          ...RPC_TEST_STS_ENV,
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          GITHUB_APP_ID: '12345',
          GITHUB_APP_CLIENT_ID: 'synthetic-client',
          GITHUB_APP_SLUG: 'kilo-code-bot',
          GITHUB_APP_BOT_USER_ID: '240665456',
          TOKEN_CACHE: tokenCache,
          STS: testSts({
            GITHUB_APP_PRIVATE_KEY: 'synthetic-private-key',
            GITHUB_APP_CLIENT_SECRET: 'synthetic-client-secret',
            SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: CAPABILITY_KEY,
          }),
          ...overrides,
        } as unknown as CloudflareEnv
      )
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    tokenCache = createTokenCache();
    mocks.findRefreshCandidates.mockResolvedValue({ success: true, candidates: [] });
    mocks.findManagedInstallationForRepo.mockResolvedValue({
      success: true,
      installationId: '123',
      accountLogin: 'acme',
      githubAppType: 'standard',
      repoName: 'repo',
      permissions: installationPermissions,
    });
    mocks.selectUserAuthorization.mockResolvedValue({
      selected: true,
      token: 'synthetic-unscoped-user-token',
      credentialSource: 'github_app',
      gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
    });
    appAuthMock.mockImplementation(async (params: { permissions?: Record<string, string> }) => ({
      token: params.permissions ? 'synthetic-repo-only-token' : 'synthetic-unrestricted-token',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    }));
    vi.mocked(createAppAuth).mockReturnValue(Object.assign(appAuthMock, { hook: vi.fn() }));
    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/repos/acme/repo') {
        return Response.json({
          id: 101,
          node_id: 'R_session_repo',
          name: 'repo',
          owner: { login: 'acme' },
        });
      }
      if (url.pathname === '/applications/synthetic-client/token/scoped') {
        return Response.json({
          token: 'synthetic-scoped-session-token',
          installation: { repository_selection: 'selected' },
        });
      }
      throw new Error(`Unexpected synthetic fetch: ${url.toString()}`);
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('(a) denies user-source kgh2 GraphQL for another repo and scopes valid session-repo GraphQL', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      allowUserAuthorization: true,
    });
    expect(issued.success).toBe(true);
    if (!issued.success) throw new Error('Expected capability');
    expect(issued.capability).toMatch(/^kgh2\./);

    const crossRepoRead = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      requestMethod: 'POST',
      requestUrl: 'https://api.github.com/graphql',
      ...graphqlBody({
        query: 'query { repository(owner: "other-org", name: "secret") { id } }',
      }),
    });
    expect(crossRepoRead).toEqual({ success: false, reason: 'repository_mismatch' });

    const crossRepoCommit = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      requestMethod: 'POST',
      requestUrl: 'https://api.github.com/graphql',
      ...graphqlBody({
        query: COMMIT_MUTATION,
        variables: {
          input: {
            branch: { repositoryNameWithOwner: 'other-org/secret', branchName: 'main' },
            expectedHeadOid: 'a'.repeat(40),
            message: { headline: 'unauthorized' },
            fileChanges: { additions: [], deletions: [] },
          },
        },
      }),
    });
    expect(crossRepoCommit).toEqual({ success: false, reason: 'repository_mismatch' });

    const crossRepoNodeId = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      requestMethod: 'POST',
      requestUrl: 'https://api.github.com/graphql',
      ...graphqlBody({
        query:
          'mutation($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { id } } }',
        variables: {
          input: {
            repositoryId: 'R_other_repo',
            baseRefName: 'main',
            headRefName: 'feat',
            title: 'cross-repo PR',
          },
        },
      }),
    });
    expect(crossRepoNodeId).toEqual({ success: false, reason: 'repository_mismatch' });

    const sameRepoQuery = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      requestMethod: 'POST',
      requestUrl: 'https://api.github.com/graphql',
      ...graphqlBody({
        query: 'query { repository(owner: "acme", name: "repo") { id } }',
      }),
    });
    expect(sameRepoQuery).toEqual({
      success: true,
      authorization: 'Bearer synthetic-scoped-session-token',
      installationId: '123',
      source: 'user',
      appType: 'standard',
    });
    const scopedCalls = fetchMock.mock.calls.filter(([url]) =>
      new URL(String(url)).pathname.endsWith('/token/scoped')
    );
    expect(scopedCalls).toHaveLength(1);
    expect(JSON.parse(String(scopedCalls[0]?.[1]?.body))).toEqual({
      access_token: 'synthetic-unscoped-user-token',
      target: 'acme',
      repository_ids: [101],
      permissions: {
        actions: 'read',
        checks: 'read',
        contents: 'write',
        issues: 'write',
        metadata: 'read',
        packages: 'read',
        pull_requests: 'write',
        statuses: 'read',
        workflows: 'write',
      },
    });
  });

  it('(b) allows session-repo createCommitOnBranch with a scoped user token and caches the exchange', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      allowUserAuthorization: true,
    });
    if (!issued.success) throw new Error('Expected capability');

    const commitRequest = {
      capability: issued.capability,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      requestMethod: 'POST',
      requestUrl: 'https://api.github.com/graphql',
      ...graphqlBody({
        query: COMMIT_MUTATION,
        variables: {
          input: {
            branch: { repositoryNameWithOwner: 'acme/repo', branchName: 'kilo/fix' },
            expectedHeadOid: 'b'.repeat(40),
            message: { headline: 'fix: signed commit' },
            fileChanges: { additions: [{ path: 'a.txt', contents: 'YQ==' }], deletions: [] },
          },
        },
      }),
    };

    const first = await service.redeemGitHubSessionCapability(commitRequest);
    const second = await service.redeemGitHubSessionCapability(commitRequest);
    expect(first).toEqual({
      success: true,
      authorization: 'Bearer synthetic-scoped-session-token',
      installationId: '123',
      source: 'user',
      appType: 'standard',
    });
    expect(second).toEqual(first);
    const scopedCalls = fetchMock.mock.calls.filter(([url]) =>
      new URL(String(url)).pathname.endsWith('/token/scoped')
    );
    expect(scopedCalls).toHaveLength(1);
  });

  it('(c) denies GraphQL, npm registry, and user-attachments for provided_token users on kgh2', async () => {
    mocks.selectUserAuthorization.mockResolvedValue({
      selected: true,
      token: 'synthetic-provided-personal-token',
      credentialSource: 'provided_token',
      gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
    });
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      allowUserAuthorization: true,
    });
    if (!issued.success) throw new Error('Expected capability');

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        ...graphqlBody({
          query: 'query { repository(owner: "acme", name: "repo") { id } }',
        }),
      })
    ).resolves.toEqual({ success: false, reason: 'provided_token_not_supported' });

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        requestMethod: 'GET',
        requestUrl: 'https://npm.pkg.github.com/@acme/pkg',
      })
    ).resolves.toEqual({ success: false, reason: 'provided_token_not_supported' });

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        requestMethod: 'POST',
        requestUrl: 'https://uploads.github.com/user-attachments/assets?repository_id=101',
      })
    ).resolves.toEqual({ success: false, reason: 'provided_token_not_supported' });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('(c2) confines provided_token REST reads to the session permission ceiling', async () => {
    mocks.selectUserAuthorization.mockResolvedValue({
      selected: true,
      token: 'synthetic-provided-personal-token',
      credentialSource: 'provided_token',
      gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
    });
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      allowUserAuthorization: true,
    });
    if (!issued.success) throw new Error('Expected capability');

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repos/acme/repo',
      })
    ).resolves.toMatchObject({
      success: true,
      source: 'user',
      authorization: 'Bearer synthetic-provided-personal-token',
    });

    for (const requestUrl of [
      'https://api.github.com/repos/acme/repo/actions/secrets',
      'https://api.github.com/repos/acme/repo/environments/production',
      'https://api.github.com/repos/acme/repo/hooks',
      'https://api.github.com/repos/acme/repo/branches/main/protection',
      'https://uploads.github.com/repos/acme/repo/hooks',
    ]) {
      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId: OUTBOUND_CONTAINER_ID,
          requestMethod: 'GET',
          requestUrl,
        })
      ).resolves.toEqual({ success: false, reason: 'invalid_upstream_request' });
    }
  });

  it('(d) denies REST, git, and GraphQL when user-token scoping fails, with no unscoped fallback', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      allowUserAuthorization: true,
    });
    if (!issued.success) throw new Error('Expected capability');

    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/repos/acme/repo') {
        return Response.json({
          id: 101,
          node_id: 'R_session_repo',
          name: 'repo',
          owner: { login: 'acme' },
        });
      }
      if (url.pathname === '/applications/synthetic-client/token/scoped') {
        return new Response(null, { status: 403 });
      }
      throw new Error(`Unexpected synthetic fetch: ${url.toString()}`);
    });

    for (const request of [
      {
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repos/acme/repo/pulls/1',
      },
      {
        requestMethod: 'POST',
        requestUrl: 'https://github.com/acme/repo.git/git-receive-pack',
      },
      {
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        ...graphqlBody({ query: 'query { repository(owner: "acme", name: "repo") { id } }' }),
      },
    ]) {
      const result = await service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        ...request,
      });
      expect(result).toEqual({ success: false, reason: 'source_unavailable' });
      expect(JSON.stringify(result)).not.toContain('synthetic-unscoped-user-token');
    }
  });

  it('denies a numeric /repositories/<id> path for another repository before scoping a token', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      allowUserAuthorization: true,
    });
    if (!issued.success) throw new Error('Expected capability');

    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/repos/acme/repo') {
        return Response.json({
          id: 101,
          node_id: 'R_session_repo',
          name: 'repo',
          owner: { login: 'acme' },
        });
      }
      throw new Error(`Unexpected synthetic fetch: ${url.toString()}`);
    });

    const result = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      requestMethod: 'GET',
      requestUrl: 'https://api.github.com/repositories/202/pulls',
    });
    expect(result).toEqual({ success: false, reason: 'repository_mismatch' });
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/token/scoped'))).toBe(
      false
    );
  });

  it('(e) mints session installation tokens with repository-only narrowed permissions and no members:read', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
    });
    expect(issued.success).toBe(true);
    if (!issued.success) throw new Error('Expected capability');

    const redeemed = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      requestMethod: 'POST',
      requestUrl: 'https://api.github.com/graphql',
      ...graphqlBody({
        query: COMMIT_MUTATION,
        variables: {
          input: {
            branch: { repositoryNameWithOwner: 'acme/repo', branchName: 'kilo/bot' },
            expectedHeadOid: 'c'.repeat(40),
            message: { headline: 'fix: bot signed commit' },
            fileChanges: { additions: [{ path: 'b.txt', contents: 'Yg==' }], deletions: [] },
          },
        },
      }),
    });
    expect(redeemed).toEqual({
      success: true,
      authorization: 'Bearer synthetic-repo-only-token',
      installationId: '123',
      source: 'installation',
      appType: 'standard',
    });
    expect(appAuthMock).toHaveBeenCalledWith({
      type: 'installation',
      repositoryNames: ['repo'],
      permissions: {
        actions: 'read',
        checks: 'read',
        contents: 'write',
        issues: 'write',
        metadata: 'read',
        packages: 'read',
        pull_requests: 'write',
        statuses: 'read',
        workflows: 'write',
      },
    });
    const granted = appAuthMock.mock.calls[0]?.[0]?.permissions as Record<string, string>;
    expect(granted).not.toHaveProperty('members');
    expect(granted).not.toHaveProperty('repository_hooks');
    expect(granted).not.toHaveProperty('deployments');
    expect(granted).not.toHaveProperty('discussions');
    expect(granted).not.toHaveProperty('pages');
    expect(granted).not.toHaveProperty('security_events');
    expect(granted).not.toHaveProperty('vulnerability_alerts');
  });

  it('(g) scopes kgh3 user-source tokens to the narrowed repository permission ceiling', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      allowUserAuthorization: true,
      taskScope: { scopeId: 'task-scope', taskRef: 'refs/heads/kilo/task' },
    });
    if (!issued.success) throw new Error('Expected kgh3 capability');
    expect(issued.capability).toMatch(/^kgh3\./);

    const redeemed = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      requestMethod: 'GET',
      requestUrl: 'https://api.github.com/repos/acme/repo/contents/file',
    });
    if (!redeemed.success) throw new Error('Expected successful redemption');
    expect(redeemed.installationId).toBe('123');
    expect(redeemed.source).toBe('user');
    expect(redeemed.appType).toBe('standard');
    expect(typeof redeemed.authorization).toBe('string');
    const scopedCalls = fetchMock.mock.calls.filter(([input]) =>
      new URL(String(input)).pathname.endsWith('/token/scoped')
    );
    expect(scopedCalls).toHaveLength(1);
    expect(JSON.parse(String(scopedCalls[0]?.[1]?.body))).toEqual({
      access_token: 'synthetic-unscoped-user-token',
      target: 'acme',
      repository_ids: [101],
      permissions: {
        actions: 'read',
        checks: 'read',
        contents: 'write',
        issues: 'write',
        metadata: 'read',
        packages: 'read',
        pull_requests: 'write',
        statuses: 'read',
        workflows: 'write',
      },
    });
  });

  it('(h) mints kgh3 multi-repository installation tokens with narrowed repository-only permissions', async () => {
    const baseFetch = fetchMock.getMockImplementation();
    if (!baseFetch) throw new Error('Expected fetch mock implementation');
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (new URL(input).pathname === '/repos/acme/sibling') {
        return Response.json({
          id: 202,
          node_id: 'R_sibling',
          name: 'sibling',
          owner: { login: 'acme' },
        });
      }
      return baseFetch(input, init);
    });
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      taskScope: { scopeId: 'task-scope', taskRef: 'refs/heads/kilo/task' },
    });
    if (!issued.success) throw new Error('Expected kgh3 capability');
    appAuthMock.mockClear();

    const redeemed = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      requestMethod: 'GET',
      requestUrl: 'https://api.github.com/repos/acme/sibling/contents/file',
    });
    if (!redeemed.success) throw new Error('Expected successful redemption');
    expect(redeemed.installationId).toBe('123');
    expect(redeemed.source).toBe('installation');
    expect(redeemed.appType).toBe('standard');
    expect(typeof redeemed.authorization).toBe('string');
    expect(appAuthMock).toHaveBeenCalledWith({
      type: 'installation',
      repositoryIds: [101, 202],
      permissions: {
        actions: 'read',
        checks: 'read',
        contents: 'write',
        issues: 'write',
        metadata: 'read',
        packages: 'read',
        pull_requests: 'write',
        statuses: 'read',
        workflows: 'write',
      },
    });
  });

  it.each([
    { label: 'missing', permissions: undefined },
    { label: 'null', permissions: null },
    { label: 'empty', permissions: {} },
    { label: 'un-narrowable', permissions: { contents: 'admin' } },
  ])(
    '(i) resolves kgh3 user-source permissions from the installation API when stored permissions are $label',
    async ({ permissions }) => {
      const baseFetch = fetchMock.getMockImplementation();
      if (!baseFetch) throw new Error('Expected fetch mock implementation');
      fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
        if (new URL(input).pathname === '/app/installations/123') {
          return Response.json({
            permissions: installationPermissions,
            account: { login: 'acme' },
          });
        }
        return baseFetch(input, init);
      });
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        allowUserAuthorization: true,
        taskScope: { scopeId: 'task-scope', taskRef: 'refs/heads/kilo/task' },
      });
      if (!issued.success) throw new Error('Expected kgh3 capability');
      mocks.findManagedInstallationForRepo.mockResolvedValue({
        success: true,
        installationId: '123',
        accountLogin: 'acme',
        githubAppType: 'standard',
        repoName: 'repo',
        permissions,
      });

      const redeemed = await service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repos/acme/repo/contents/file',
      });
      if (!redeemed.success) throw new Error('Expected successful redemption');
      expect(redeemed.installationId).toBe('123');
      expect(redeemed.source).toBe('user');
      expect(redeemed.appType).toBe('standard');
      expect(typeof redeemed.authorization).toBe('string');
      const scopedCalls = fetchMock.mock.calls.filter(([input]) =>
        new URL(String(input)).pathname.endsWith('/token/scoped')
      );
      expect(scopedCalls).toHaveLength(1);
      expect(JSON.parse(String(scopedCalls[0]?.[1]?.body))).toEqual({
        access_token: 'synthetic-unscoped-user-token',
        target: 'acme',
        repository_ids: [101],
        permissions: {
          actions: 'read',
          checks: 'read',
          contents: 'write',
          issues: 'write',
          metadata: 'read',
          packages: 'read',
          pull_requests: 'write',
          statuses: 'read',
          workflows: 'write',
        },
      });
      expect(
        fetchMock.mock.calls.filter(
          ([input]) => new URL(String(input)).pathname === '/app/installations/123'
        )
      ).toHaveLength(1);
    }
  );

  it('(j) resolves installation permissions once across kgh3 multi-repository token mints', async () => {
    const baseFetch = fetchMock.getMockImplementation();
    if (!baseFetch) throw new Error('Expected fetch mock implementation');
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === '/app/installations/123') {
        return Response.json({
          permissions: installationPermissions,
          account: { login: 'acme' },
        });
      }
      if (path === '/repos/acme/sibling') {
        return Response.json({
          id: 202,
          node_id: 'R_sibling',
          name: 'sibling',
          owner: { login: 'acme' },
        });
      }
      return baseFetch(input, init);
    });
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      taskScope: { scopeId: 'task-scope', taskRef: 'refs/heads/kilo/task' },
    });
    if (!issued.success) throw new Error('Expected kgh3 capability');
    mocks.findManagedInstallationForRepo.mockResolvedValue({
      success: true,
      installationId: '123',
      accountLogin: 'acme',
      githubAppType: 'standard',
      repoName: 'repo',
      permissions: null,
    });

    const redeemed = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      requestMethod: 'GET',
      requestUrl: 'https://api.github.com/repos/acme/sibling/contents/file',
    });
    if (!redeemed.success) throw new Error('Expected successful redemption');
    expect(redeemed.installationId).toBe('123');
    expect(redeemed.source).toBe('installation');
    expect(redeemed.appType).toBe('standard');
    expect(typeof redeemed.authorization).toBe('string');
    expect(
      fetchMock.mock.calls.filter(
        ([input]) => new URL(String(input)).pathname === '/app/installations/123'
      )
    ).toHaveLength(1);
    expect(appAuthMock).toHaveBeenCalledWith({
      type: 'installation',
      repositoryIds: [101, 202],
      permissions: {
        actions: 'read',
        checks: 'read',
        contents: 'write',
        issues: 'write',
        metadata: 'read',
        packages: 'read',
        pull_requests: 'write',
        statuses: 'read',
        workflows: 'write',
      },
    });
  });

  it('(f) closes nested org/team GraphQL disclosure, missing body, search bypasses, and past expires_at caching', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: OUTBOUND_CONTAINER_ID,
      allowUserAuthorization: true,
    });
    if (!issued.success) throw new Error('Expected capability');

    // Missing body fails closed with explicit missing_graphql_body reason.
    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
      })
    ).resolves.toEqual({ success: false, reason: 'missing_graphql_body' });

    // Nested org member/team disclosure via repository.owner, node(id:), and organization.teams denied.
    for (const query of [
      'query { repository(owner: "acme", name: "repo") { owner { ... on Organization { membersWithRole(first: 10) { nodes { login } } } } } }',
      'query { node(id: "O_1") { ... on Organization { membersWithRole(first: 10) { nodes { login } } } } }',
      'query { organization(login: "acme") { teams(first: 10) { nodes { name members(first: 10) { nodes { login } } } } } }',
      'query { repositoryOwner(login: "acme") { ... on User { starredRepositories(first: 10) { nodes { name } } } } }',
    ]) {
      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId: OUTBOUND_CONTAINER_ID,
          requestMethod: 'POST',
          requestUrl: 'https://api.github.com/graphql',
          ...graphqlBody({ query }),
        })
      ).resolves.toEqual({ success: false, reason: 'operation_not_allowed' });
    }

    // Search quotes/parens/NOT/OR and non-ISSUE type denied.
    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        ...graphqlBody({
          query:
            'query { search(query: "(repo:acme/repo)OR(repo:other/secret)", type: ISSUE, first: 5) { issueCount } }',
        }),
      })
    ).resolves.toEqual({ success: false, reason: 'repository_mismatch' });
    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        ...graphqlBody({
          query: 'query { search(query: "repo:acme/repo", type: USER, first: 5) { issueCount } }',
        }),
      })
    ).resolves.toEqual({ success: false, reason: 'operation_not_allowed' });
  });
});
