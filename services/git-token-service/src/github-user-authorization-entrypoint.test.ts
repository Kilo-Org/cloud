import { testSts } from './sts-test-fixture';
import { GitHubIdentityConflictError } from '@kilocode/db/github-identity';
import {
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  GITHUB_USER_ACCESS_TOKEN_AUDIENCE,
  signKiloToken,
} from '@kilocode/worker-utils';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { GITHUB_INSTALLATION_LOGIN_REPAIR_COOLDOWN_SECONDS } from '@kilocode/worker-utils/github-authorization';
import {
  GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { STS_GIT_TOKEN_SERVICE_ROUTES } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as GitHubEgressModule from './github-egress.js';
import type * as GitHubTokenServiceModule from './github-token-service.js';
import type * as InstallationLookupModule from './installation-lookup-service.js';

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

const serviceMocks = vi.hoisted(() => ({
  findManagedInstallationForRepo: vi.fn(),
  findRefreshCandidates: vi.fn(),
  updateAccountLogin: vi.fn(),
  getTokenForRepo: vi.fn(),
  getRepositoryOnlyToken: vi.fn(),
  selectUserAuthorization: vi.fn(),
  disconnectUserAuthorization: vi.fn(),
  getUserAccessToken: vi.fn(),
}));

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;

    constructor(_ctx: unknown, env: unknown) {
      this.env = env;
    }
  },
}));

vi.mock('./github-token-service.js', async importOriginal => {
  const actual = await importOriginal<typeof GitHubTokenServiceModule>();
  return {
    ...actual,
    GitHubTokenService: class extends actual.GitHubTokenService {
      getTokenForRepo = serviceMocks.getTokenForRepo;
      getRepositoryOnlyToken = serviceMocks.getRepositoryOnlyToken;
    },
  };
});

vi.mock('./installation-lookup-service.js', async importOriginal => ({
  ...(await importOriginal<typeof InstallationLookupModule>()),
  InstallationLookupService: class InstallationLookupService {
    findManagedInstallationForRepo = serviceMocks.findManagedInstallationForRepo;
    findRefreshCandidates = serviceMocks.findRefreshCandidates;
    updateAccountLogin = serviceMocks.updateAccountLogin;
  },
}));

vi.mock('./github-user-authorization-service.js', () => ({
  GitHubUserAuthorizationService: class GitHubUserAuthorizationService {
    selectUserAuthorization = serviceMocks.selectUserAuthorization;
    disconnectUserAuthorization = serviceMocks.disconnectUserAuthorization;
    getUserAccessToken = serviceMocks.getUserAccessToken;
  },
}));

vi.mock('./gitlab-lookup-service.js', () => ({
  GitLabLookupService: class GitLabLookupService {},
}));

vi.mock('./github-task-resources.js', () => ({
  GitHubTaskResources: class GitHubTaskResources {
    async issue(_owner: string, _repo: string) {
      return {
        revision: 1,
        scopeId: 'scope-1',
        repository: { id: 101, nodeId: 'R_1', owner: 'acme', name: 'repo' },
        taskRef: 'refs/heads/task',
      };
    }
  },
  GitHubTaskResourceError: class GitHubTaskResourceError extends Error {},
}));

const disconnectExpected = { authorizationId: null, credentialVersion: null };

import handler, { GitTokenRPCEntrypoint } from './index.js';
import { GitHubSessionCapabilityCodec } from './github-session-capability.js';
import {
  GitHubRepositoryPermissionsUnavailableError,
  GitHubTokenService,
} from './github-token-service.js';

function createService(): GitTokenRPCEntrypoint {
  return new GitTokenRPCEntrypoint(
    {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    } as ExecutionContext,
    {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_CLIENT_ID: 'synthetic-client',
      STS: testSts({ GITHUB_APP_CLIENT_SECRET: 'synthetic-secret' }),
      GITHUB_APP_SLUG: 'kiloconnect',
      GITHUB_APP_BOT_USER_ID: '240665456',
    } as CloudflareEnv
  );
}

describe('GitTokenRPCEntrypoint.getCloudAgentAuthForRepo', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const path = new URL(input).pathname;
        if (path === '/repos/acme/repo')
          return Response.json({
            id: 101,
            node_id: 'R_repo',
            name: 'repo',
            owner: { login: 'acme' },
          });
        if (path.endsWith('/token/scoped'))
          return Response.json({
            token: 'scoped-user-token',
            installation: { repository_selection: 'selected' },
          });
        throw new Error('Unexpected synthetic request');
      })
    );
    vi.clearAllMocks();
    serviceMocks.findManagedInstallationForRepo.mockResolvedValue({
      success: true,
      installationId: '123',
      accountLogin: 'acme',
      githubAppType: 'standard',
      repoName: 'repo',
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    serviceMocks.getTokenForRepo.mockResolvedValue('installation-token');
    serviceMocks.getRepositoryOnlyToken.mockResolvedValue('repository-only-token');
    serviceMocks.selectUserAuthorization.mockResolvedValue({
      selected: true,
      token: 'user-token',
      gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
    });
  });

  it('uses installation identity when personal authorization is not allowed', async () => {
    const result = await createService().getCloudAgentAuthForRepo({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      allowUserAuthorization: false,
    });

    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      githubToken: 'repository-only-token',
      source: 'installation',
      gitAuthor: {
        name: 'kiloconnect[bot]',
        email: '240665456+kiloconnect[bot]@users.noreply.github.com',
      },
    });
  });

  it('preserves repository-only legacy authority while denying user attachment escalation', async () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    const service = new GitTokenRPCEntrypoint(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      } as ExecutionContext,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_SLUG: 'kiloconnect',
        GITHUB_APP_BOT_USER_ID: '240665456',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'user_1',
        STS: testSts({ SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: key }),
      } as unknown as CloudflareEnv
    );
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: 'allocation-1',
      allowUserAuthorization: true,
      permissionScope: 'repository',
    });
    if (!issued.success) throw new Error('Expected repository capability');
    expect(new GitHubSessionCapabilityCodec(key).decode(issued.capability)).toMatchObject({
      version: 2,
      source: 'installation',
      permissionScope: 'repository',
    });
    serviceMocks.getRepositoryOnlyToken.mockClear();
    for (const requestUrl of [
      'https://api.github.com/graphql',
      'https://api.github.com/repos/acme/repo/issues',
      'https://uploads.github.com/user-attachments/assets?repository_id=101',
    ]) {
      expect(
        await service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId: 'allocation-1',
          requestMethod: 'POST',
          requestUrl,
          ...(requestUrl.endsWith('/graphql')
            ? {
                requestContentType: 'application/json',
                requestBody: new TextEncoder().encode(
                  JSON.stringify({
                    query: 'query { repository(owner: "acme", name: "repo") { id } }',
                  })
                ),
              }
            : {}),
        })
      ).toMatchObject(
        requestUrl.includes('uploads.github.com')
          ? { success: false, reason: 'invalid_upstream_request' }
          : { success: true, source: 'installation', authorization: 'Bearer repository-only-token' }
      );
    }
    expect(serviceMocks.getRepositoryOnlyToken).toHaveBeenCalledTimes(2);
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });

  it('seals the personal signing tuple into a v2 capability and returns it once', async () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    const service = new GitTokenRPCEntrypoint(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      } as ExecutionContext,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_SLUG: 'kiloconnect',
        GITHUB_APP_BOT_USER_ID: '240665456',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'user_1',
        STS: testSts({ SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: key }),
      } as unknown as CloudflareEnv
    );
    serviceMocks.selectUserAuthorization.mockResolvedValueOnce({
      selected: true,
      token: 'user-token',
      credentialSource: 'github_app',
      gitAuthor: { name: 'octocat', email: '42+octocat@users.noreply.github.com' },
      gitSigning: {
        authorizationId: '11111111-1111-4111-8111-111111111111',
        githubUserId: '42',
        connectionGeneration: '22222222-2222-4222-8222-222222222222',
        signingKeyVersion: 3,
        publicKey: 'ssh-ed25519 AAAA',
        email: '42+octocat@users.noreply.github.com',
      },
    });

    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: 'allocation-1',
      allowUserAuthorization: true,
    });
    if (!issued.success) throw new Error('Expected a personal capability');
    expect(issued).toMatchObject({
      source: 'user',
    });
    expect(issued.gitSigning).toEqual({
      authorizationId: '11111111-1111-4111-8111-111111111111',
      connectionGeneration: '22222222-2222-4222-8222-222222222222',
      signingKeyVersion: 3,
      publicKey: 'ssh-ed25519 AAAA',
      email: '42+octocat@users.noreply.github.com',
    });
    expect(new GitHubSessionCapabilityCodec(key).decode(issued.capability)).toMatchObject({
      version: 2,
      source: 'user',
      signing: {
        authorizationId: '11111111-1111-4111-8111-111111111111',
        githubUserId: '42',
        connectionGeneration: '22222222-2222-4222-8222-222222222222',
        signingKeyVersion: 3,
      },
    });
    expect(serviceMocks.selectUserAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({ allowCommitSigning: true })
    );
  });

  it('never seals or returns signing for a task-scoped capability', async () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    const service = new GitTokenRPCEntrypoint(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      } as ExecutionContext,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_SLUG: 'kiloconnect',
        GITHUB_APP_BOT_USER_ID: '240665456',
        GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'user_1',
        STS: testSts({ SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: key }),
      } as unknown as CloudflareEnv
    );
    serviceMocks.selectUserAuthorization.mockResolvedValueOnce({
      selected: true,
      token: 'user-token',
      credentialSource: 'github_app',
      gitAuthor: { name: 'octocat', email: '42+octocat@users.noreply.github.com' },
      gitSigning: {
        authorizationId: '11111111-1111-4111-8111-111111111111',
        githubUserId: '42',
        connectionGeneration: '22222222-2222-4222-8222-222222222222',
        signingKeyVersion: 3,
        publicKey: 'ssh-ed25519 AAAA',
        email: '42+octocat@users.noreply.github.com',
      },
    });

    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: 'allocation-1',
      allowUserAuthorization: true,
      taskScope: { scopeId: 'scope-1', taskRef: 'refs/heads/task' },
    });
    if (!issued.success) throw new Error('Expected a task capability');
    expect(issued).not.toHaveProperty('gitSigning');
    const claims = new GitHubSessionCapabilityCodec(key).decode(issued.capability);
    expect(claims.version).toBe(3);
    expect(claims).not.toHaveProperty('signing');
    expect(serviceMocks.selectUserAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({ allowCommitSigning: false })
    );
  });

  it('withholds and does not seal signing the authorization decision did not grant', async () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    const service = new GitTokenRPCEntrypoint(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      } as ExecutionContext,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_SLUG: 'kiloconnect',
        GITHUB_APP_BOT_USER_ID: '240665456',
        STS: testSts({ SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: key }),
      } as unknown as CloudflareEnv
    );
    serviceMocks.selectUserAuthorization.mockResolvedValueOnce({
      selected: true,
      token: 'user-token',
      credentialSource: 'github_app',
      gitAuthor: { name: 'octocat', email: '42+octocat@users.noreply.github.com' },
    });
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: 'allocation-1',
      allowUserAuthorization: true,
    });
    if (!issued.success) throw new Error('Expected a personal capability');
    expect(issued).not.toHaveProperty('gitSigning');
    expect(new GitHubSessionCapabilityCodec(key).decode(issued.capability)).not.toHaveProperty(
      'signing'
    );
  });

  it('preserves recoverable permission lookup failures through native resolution and capability issuance', async () => {
    const service = new GitTokenRPCEntrypoint(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      } as ExecutionContext,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_SLUG: 'kiloconnect',
        GITHUB_APP_BOT_USER_ID: '240665456',
        STS: testSts({
          SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
        }),
      } as unknown as CloudflareEnv
    );
    const params = {
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId: 'allocation-1',
      allowUserAuthorization: true,
      permissionScope: 'repository',
    } as const;
    serviceMocks.getRepositoryOnlyToken.mockRejectedValueOnce(
      new GitHubRepositoryPermissionsUnavailableError()
    );
    expect(await service.issueGitHubSessionCapability(params)).toEqual({
      success: false,
      reason: 'repository_permissions_unavailable',
    });

    serviceMocks.getRepositoryOnlyToken.mockRejectedValueOnce(
      new GitHubRepositoryPermissionsUnavailableError()
    );
    expect(await service.getCloudAgentAuthForRepo(params)).toEqual({
      success: false,
      reason: 'repository_permissions_unavailable',
    });
    expect(await service.issueGitHubSessionCapability(params)).toMatchObject({ success: true });
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });

  it('defaults to installation identity when eligibility is omitted', async () => {
    const result = await createService().getCloudAgentAuthForRepo({
      githubRepo: 'acme/repo',
      userId: 'user_1',
    });

    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      githubToken: 'repository-only-token',
      source: 'installation',
    });
  });

  it('uses personal authorization only when it is explicitly allowed', async () => {
    const result = await createService().getCloudAgentAuthForRepo({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      allowUserAuthorization: true,
    });

    expect(serviceMocks.selectUserAuthorization).toHaveBeenCalledOnce();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      githubToken: 'user-token',
      source: 'user',
      gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
      commitCoAuthor: {
        name: 'kiloconnect[bot]',
        email: '240665456+kiloconnect[bot]@users.noreply.github.com',
      },
    });
  });

  it('preserves the legacy connected identity without depending on the scoped-token endpoint', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 403 }));
    await expect(
      createService().getCloudAgentAuthForRepo({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        allowUserAuthorization: true,
      })
    ).resolves.toMatchObject({ success: true, githubToken: 'user-token', source: 'user' });
    expect(fetch).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('repairs stale login metadata before resolving fenced Cloud Agent auth', async () => {
    const params = {
      githubRepo: 'acme/repo',
      userId: 'user_1',
      orgId: '00000000-0000-4000-8000-000000000001',
      expectedIntegrationId: '00000000-0000-4000-8000-000000000002',
      allowUserAuthorization: true,
    };
    serviceMocks.findManagedInstallationForRepo
      .mockResolvedValueOnce({ success: false, reason: 'integration_mismatch' })
      .mockResolvedValueOnce({
        success: true,
        installationId: '123',
        accountLogin: 'acme',
        githubAppType: 'standard',
        repoName: 'repo',
        permissions: { contents: 'write', pull_requests: 'write' },
      });
    serviceMocks.findRefreshCandidates.mockResolvedValue({
      success: true,
      candidates: [
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          integrationId: params.expectedIntegrationId,
          installationId: '123',
          accountLogin: 'old-acme',
          githubAppType: 'standard',
        },
      ],
    });
    vi.spyOn(
      GitHubTokenService.prototype,
      'refreshInstallationAccountLoginIfDue'
    ).mockResolvedValueOnce('acme');
    serviceMocks.updateAccountLogin.mockResolvedValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(createService().getCloudAgentAuthForRepo(params)).resolves.toMatchObject({
      success: true,
      source: 'user',
      githubToken: 'user-token',
    });
    expect(serviceMocks.findManagedInstallationForRepo).toHaveBeenCalledTimes(2);
    expect(serviceMocks.findRefreshCandidates).toHaveBeenCalledWith(params, 'managed');
    expect(serviceMocks.updateAccountLogin).toHaveBeenCalledWith(
      params.expectedIntegrationId,
      'acme'
    );
  });

  it.each([
    'no_user_authorization',
    'revoked',
    'refresh_failed',
    'insufficient_user_access',
    'credential_unreadable',
    'credential_configuration_error',
  ] as const)(
    'uses repository-scoped bot auth for initial selection when personal auth reports %s',
    async reason => {
      serviceMocks.selectUserAuthorization.mockResolvedValueOnce({ selected: false, reason });
      const result = await createService().getCloudAgentAuthForRepo({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        allowUserAuthorization: true,
      });
      expect(result).toMatchObject({
        success: true,
        source: 'installation',
        githubToken: 'repository-only-token',
        fallbackReason: reason,
      });
      expect(serviceMocks.getRepositoryOnlyToken).toHaveBeenCalledWith('123', 'repo', 'standard', {
        contents: 'write',
        pull_requests: 'write',
      });
      expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it('uses the lite bot without requiring personal authorization', async () => {
    serviceMocks.findManagedInstallationForRepo.mockResolvedValueOnce({
      success: true,
      installationId: '123',
      accountLogin: 'acme',
      githubAppType: 'lite',
      repoName: 'repo',
    });
    await expect(
      createService().getCloudAgentAuthForRepo({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        allowUserAuthorization: true,
      })
    ).resolves.toMatchObject({
      success: true,
      source: 'installation',
      fallbackReason: 'lite_installation',
    });
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });

  it('keeps using authorized bot access when installation permissions do not support personal authorization', async () => {
    serviceMocks.findManagedInstallationForRepo.mockResolvedValueOnce({
      success: true,
      installationId: '123',
      accountLogin: 'acme',
      githubAppType: 'standard',
      repoName: 'repo',
      permissions: { contents: 'read', pull_requests: 'read' },
    });
    await expect(
      createService().getCloudAgentAuthForRepo({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        allowUserAuthorization: true,
      })
    ).resolves.toMatchObject({
      success: true,
      source: 'installation',
      fallbackReason: 'insufficient_user_access',
    });
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });
});

describe('Git broker HTTP route boundaries', () => {
  const origin = 'https://git-token-service.example.test';
  const secret = 'fixture-git-token-route-signing';
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    WORKER_ENV: 'development',
    STS: testSts({ NEXTAUTH_SECRET: secret }),
  } as CloudflareEnv;

  it.each(Object.keys(STS_GIT_TOKEN_SERVICE_ROUTES))('%s refuses non-POST requests', async path => {
    const response = await handler.fetch(new Request(`${origin}${path}`), env);
    expect(response.status).toBe(405);
  });

  it.each(Object.keys(STS_GIT_TOKEN_SERVICE_ROUTES))(
    '%s refuses the broad service audience as user authority',
    async path => {
      const { token } = await signKiloToken({
        userId: 'fixture-user',
        secret,
        audience: 'git-token-service',
        expiresInSeconds: 300,
      });
      const response = await handler.fetch(
        new Request(`${origin}${path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: 'other-user', organizationId: 'other-org' }),
        }),
        env
      );
      expect(response.status).toBe(401);
    }
  );

  it.each(['/internal/gitlab/credentials/extra', '/internal/bitbucket', '/constructor'])(
    '%s is not an HTTP broker route',
    async path => {
      const response = await handler.fetch(
        new Request(`${origin}${path}`, { method: 'POST' }),
        env
      );
      expect(response.status).toBe(404);
    }
  );
});

describe('Cloud Agent create authorization after an installation lookup miss', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ['transient failure', 503, { detail: 'fixture-only-provider-response' }, 'incomplete'],
    ['unusable metadata', 200, { detail: 'fixture-only-provider-response' }, 'incomplete'],
    ['confirmed missing installation', 404, {}, 'denied'],
    ['confirmed lookup miss after refresh', 200, { account: { login: 'other-owner' } }, 'denied'],
  ] as const)(
    'preserves the outcome of %s during cooldown and can retry after expiry',
    async (_case, status, data, outcome) => {
      vi.clearAllMocks();
      const github = vi.fn(async () => Response.json(data, { status }));
      vi.stubGlobal('fetch', github);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const cache = new Map<string, { value: string; expiresAt: number }>();
      let now = 0;
      const env = {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_ID: '1',
        STS: testSts({
          GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        }),
        TOKEN_CACHE: {
          get: async (key: string) => {
            const entry = cache.get(key);
            return entry && now < entry.expiresAt ? entry.value : null;
          },
          put: async (key: string, value: string, options: { expirationTtl: number }) => {
            cache.set(key, { value, expiresAt: now + options.expirationTtl });
          },
        },
      } as unknown as CloudflareEnv;
      serviceMocks.findManagedInstallationForRepo.mockResolvedValue({
        success: false,
        reason: 'no_installation_found',
      });
      serviceMocks.findRefreshCandidates.mockResolvedValue({
        success: true,
        candidates: [
          {
            STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
            STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
            integrationId: 'integration-1',
            installationId: '123',
            accountLogin: 'other-owner',
            githubAppType: 'standard',
          },
        ],
      });
      const params = {
        githubRepo: 'example/repo',
        userId: 'user-1',
        accessPurpose: 'workflow',
      } as const;

      const authorize = () =>
        new GitTokenRPCEntrypoint({} as ExecutionContext, env).authorizeCloudAgentGitHubRepo(
          params
        );
      const reason =
        outcome === 'incomplete' ? 'installation_login_repair_incomplete' : 'no_installation_found';
      await expect(authorize()).resolves.toEqual({ success: false, reason });
      now = GITHUB_INSTALLATION_LOGIN_REPAIR_COOLDOWN_SECONDS - 1;
      await expect(authorize()).resolves.toEqual({ success: false, reason });

      expect(github).toHaveBeenCalledOnce();
      expect(JSON.stringify([warn.mock.calls, error.mock.calls])).not.toContain(
        'fixture-only-provider-response'
      );
      if (outcome === 'incomplete') {
        now++;
        github.mockResolvedValueOnce(Response.json({ account: { login: 'example' } }));
        serviceMocks.updateAccountLogin.mockResolvedValueOnce(true);
        serviceMocks.findManagedInstallationForRepo
          .mockResolvedValueOnce({ success: false, reason: 'no_installation_found' })
          .mockResolvedValueOnce({ success: true });
        vi.spyOn(console, 'log').mockImplementation(() => {});
        await expect(authorize()).resolves.toEqual({ success: true });
        expect(github).toHaveBeenCalledTimes(2);
        expect(serviceMocks.updateAccountLogin).toHaveBeenCalledExactlyOnceWith(
          'integration-1',
          'example'
        );
      }
    }
  );
});

describe('Cloud Agent create authorization parity with capability issuance', () => {
  const service = () =>
    new GitTokenRPCEntrypoint(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      } as ExecutionContext,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_SLUG: 'example-app',
        GITHUB_APP_BOT_USER_ID: '123',
        STS: testSts({
          SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
        }),
      } as unknown as CloudflareEnv
    );
  // Session create sends these fields for an unpinned repository; the grant adds the
  // allocation and, for interactive origins, personal authorization.
  const createCheck = {
    githubRepo: 'acme/repo',
    userId: 'user_1',
    accessPurpose: 'workflow',
  } as const;
  const grant = {
    ...createCheck,
    outboundContainerId: 'allocation-1',
    allowUserAuthorization: true,
  } as const;

  beforeEach(() => {
    vi.clearAllMocks();
    serviceMocks.findRefreshCandidates.mockResolvedValue({ success: true, candidates: [] });
    serviceMocks.selectUserAuthorization.mockResolvedValue({
      selected: true,
      token: 'user-token',
      gitAuthor: { name: 'Example User', email: 'user-1@example.com' },
    });
  });

  it('accepts a repository with an installation at create and at a personally authorized grant', async () => {
    serviceMocks.findManagedInstallationForRepo.mockResolvedValue({
      success: true,
      installationId: '123',
      accountLogin: 'acme',
      githubAppType: 'standard',
      repoName: 'repo',
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    const rpc = service();

    await expect(rpc.authorizeCloudAgentGitHubRepo(createCheck)).resolves.toEqual({
      success: true,
    });
    await expect(rpc.issueGitHubSessionCapability(grant)).resolves.toMatchObject({
      success: true,
      source: 'user',
    });
  });

  it.each([
    ['no_installation_found', 'no_installation_found'],
    ['ambiguous_installation', 'no_installation_found'],
    ['repository_not_installed', 'repository_not_installed'],
  ] as const)(
    'rejects a lookup that reports %s at create and at a personally authorized grant',
    async (lookupReason, reason) => {
      serviceMocks.findManagedInstallationForRepo.mockResolvedValue({
        success: false,
        reason: lookupReason,
      });
      const rpc = service();

      await expect(rpc.authorizeCloudAgentGitHubRepo(createCheck)).resolves.toEqual({
        success: false,
        reason,
      });
      await expect(rpc.issueGitHubSessionCapability(grant)).resolves.toMatchObject({
        success: false,
        reason,
      });
      expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
    }
  );
});

describe('fetch disconnect endpoint', () => {
  const jwtSecret = 'test-secret-that-is-at-least-32-characters';
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    WORKER_ENV: 'development',
    STS: testSts({ NEXTAUTH_SECRET: jwtSecret }),
  } as CloudflareEnv;
  const authorizationHeader = async (userId: string, audience?: string): Promise<string> => {
    const { token } = await signKiloToken({
      userId,
      secret: jwtSecret,
      expiresInSeconds: 5 * 60,
      ...(audience ? { audience } : {}),
    });
    return `Bearer ${token}`;
  };
  const modernAuthorizationHeader = async (
    userId: string,
    audience: string,
    expiresInSeconds = 5 * 60
  ): Promise<string> => {
    const { token } = await signModernKiloToken({
      userId,
      secret: jwtSecret,
      expiresInSeconds,
      audience,
      tokenPurpose: 'internal-service',
      credentialExchange: false,
    });
    return `Bearer ${token}`;
  };
  const rawAuthorizationHeader = (
    aud: unknown,
    claims: Record<string, unknown> & { exp?: number; version?: number; iat?: number } = {}
  ): string => {
    const now = Math.floor(Date.now() / 1000);
    const iat = 'iat' in claims ? claims.iat : now;
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        version: 3,
        kiloUserId: 'user_1',
        aud,
        exp: (iat ?? now) + 5 * 60,
        ...claims,
        iat,
      })
    ).toString('base64url');
    const token = `${header}.${payload}.${createHmac('sha256', jwtSecret)
      .update(`${header}.${payload}`)
      .digest('base64url')}`;
    return `Bearer ${token}`;
  };

  const disconnectWith = (authorization: string) =>
    handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          body: JSON.stringify(disconnectExpected),
          headers: { 'Content-Type': 'application/json', Authorization: authorization },
        }
      ),
      env
    );

  beforeEach(() => {
    vi.clearAllMocks();
    serviceMocks.disconnectUserAuthorization.mockResolvedValue(undefined);
  });

  it.each([new Headers({ Authorization: 'Bearer invalid' }), new Headers()])(
    'does not run disconnect before user authentication succeeds',
    async headers => {
      const response = await handler.fetch(
        new Request(
          'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
          {
            STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
            STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
            method: 'POST',
            body: JSON.stringify(disconnectExpected),
            headers,
          }
        ),
        env
      );

      expect(response.status).toBe(401);
      expect(serviceMocks.disconnectUserAuthorization).not.toHaveBeenCalled();
    }
  );

  it('rejects a token issued for the Bitbucket repository-list endpoint', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          body: JSON.stringify(disconnectExpected),
          headers: {
            'Content-Type': 'application/json',
            Authorization: await authorizationHeader('user_1', BITBUCKET_REPOSITORY_LIST_AUDIENCE),
          },
        }
      ),
      env
    );

    expect(response.status).toBe(401);
    expect(serviceMocks.disconnectUserAuthorization).not.toHaveBeenCalled();
  });

  it('accepts the legacy audience-less internal assertion', async () => {
    const response = await disconnectWith(await authorizationHeader('user_1'));

    expect(response.status).toBe(200);
    expect(serviceMocks.disconnectUserAuthorization).toHaveBeenCalledWith(
      'user_1',
      disconnectExpected
    );
  });

  it.each([
    [
      'a revoked audience-less user token',
      () =>
        signKiloToken({ userId: 'user_1', pepper: null, secret: jwtSecret, expiresInSeconds: 300 }),
    ],
    [
      'a user token with a pepper claim and the disconnect audience',
      () =>
        signKiloToken({
          userId: 'user_1',
          pepper: 'pepper-current',
          secret: jwtSecret,
          expiresInSeconds: 300,
          audience: GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
        }),
    ],
  ])('rejects %s', async (_name, sign) => {
    const { token } = await sign();
    const response = await disconnectWith(`Bearer ${token}`);

    expect(response.status).toBe(401);
    expect(serviceMocks.disconnectUserAuthorization).not.toHaveBeenCalled();
  });

  it.each([
    ['an audience-less assertion living longer than five minutes', undefined, { exp: 0 }],
    ['an audience-less assertion issued in the future', undefined, { iat: 120 }],
    [
      'an audience-less assertion with a purpose',
      undefined,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        tokenPurpose: 'delegated-workload',
      },
    ],
    ['an audience-less assertion without an issue time', undefined, { iat: null }],
    [
      'a disconnect-audience assertion living longer than five minutes',
      GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        exp: 0,
      },
    ],
    [
      'a claimless human-api token with the disconnect audience',
      GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        tokenPurpose: 'human-api',
      },
    ],
  ])('rejects %s', async (_name, aud, shape) => {
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {};
    if ('exp' in shape) claims.exp = now + 301;
    if ('iat' in shape) claims.iat = shape.iat === null ? undefined : now + Number(shape.iat);
    if ('tokenPurpose' in shape) claims.tokenPurpose = shape.tokenPurpose;
    if ('iat' in shape && shape.iat !== null) claims.exp = now + Number(shape.iat) + 300;
    const response = await disconnectWith(rawAuthorizationHeader(aud, claims));

    expect(response.status).toBe(401);
    expect(serviceMocks.disconnectUserAuthorization).not.toHaveBeenCalled();
  });

  it('accepts a modern internal-service token for the disconnect audience', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          body: JSON.stringify(disconnectExpected),
          headers: {
            'Content-Type': 'application/json',
            Authorization: await modernAuthorizationHeader(
              'user_1',
              GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE
            ),
          },
        }
      ),
      env
    );

    expect(response.status).toBe(200);
    expect(serviceMocks.disconnectUserAuthorization).toHaveBeenCalledWith(
      'user_1',
      disconnectExpected
    );
  });

  it('accepts the disconnect audience in a valid unique audience array', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          body: JSON.stringify(disconnectExpected),
          headers: {
            'Content-Type': 'application/json',
            Authorization: rawAuthorizationHeader([
              KILO_API_AUDIENCE,
              GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
            ]),
          },
        }
      ),
      env
    );

    expect(response.status).toBe(200);
    expect(serviceMocks.disconnectUserAuthorization).toHaveBeenCalledWith(
      'user_1',
      disconnectExpected
    );
  });

  it.each([
    KILO_API_AUDIENCE,
    KILO_GATEWAY_AUDIENCE,
    'git-token-service',
    GITHUB_USER_ACCESS_TOKEN_AUDIENCE,
    null,
    '',
    [
      'git-token-service:github-user-authorizations:disconnect',
      'git-token-service:github-user-authorizations:disconnect',
    ],
    ['git-token-service:github-user-authorizations:disconnect', ''],
  ])('rejects a non-matching or malformed disconnect audience %j', async aud => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          body: JSON.stringify(disconnectExpected),
          headers: {
            'Content-Type': 'application/json',
            Authorization: rawAuthorizationHeader(aud),
          },
        }
      ),
      env
    );

    expect(response.status).toBe(401);
    expect(serviceMocks.disconnectUserAuthorization).not.toHaveBeenCalled();
  });

  it.each([
    ['expired', rawAuthorizationHeader(GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE, { exp: 0 })],
    [
      'wrong-version',
      rawAuthorizationHeader(GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE, { version: 2 }),
    ],
    ['bad-signature', 'Bearer invalid'],
  ])('rejects %s tokens before disconnect', async (_name, authorization) => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          body: JSON.stringify(disconnectExpected),
          headers: { 'Content-Type': 'application/json', Authorization: authorization },
        }
      ),
      env
    );

    expect(response.status).toBe(401);
    expect(serviceMocks.disconnectUserAuthorization).not.toHaveBeenCalled();
  });

  it('returns a sanitized availability error when JWT secret resolution fails', async () => {
    const unavailableEnv = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...env,
      STS: testSts({}),
    } as CloudflareEnv;
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          body: JSON.stringify(disconnectExpected),
          headers: {
            'Content-Type': 'application/json',
            Authorization: await authorizationHeader('user_1'),
          },
        }
      ),
      unavailableEnv
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'authentication_unavailable' });
    expect(serviceMocks.disconnectUserAuthorization).not.toHaveBeenCalled();
  });

  it('exposes only the authenticated POST disconnect route', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          body: JSON.stringify(disconnectExpected),
          headers: {
            'Content-Type': 'application/json',
            Authorization: await authorizationHeader('user_1'),
          },
        }
      ),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ disconnected: true });
    expect(serviceMocks.disconnectUserAuthorization).toHaveBeenCalledWith(
      'user_1',
      disconnectExpected
    );

    const wrongMethod = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect'
      ),
      env
    );
    expect(wrongMethod.status).toBe(405);

    const unrelated = await handler.fetch(
      new Request('https://git-token-service.kilosessions.ai/getTokenForRepo', { method: 'POST' }),
      env
    );
    expect(unrelated.status).toBe(404);
  });

  it('rejects a request body that attempts to select another disconnect owner', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: await authorizationHeader('user_1'),
          },
          body: JSON.stringify({ ...disconnectExpected, kiloUserId: 'user_2' }),
        }
      ),
      env
    );

    expect(response.status).toBe(400);
    expect(serviceMocks.disconnectUserAuthorization).not.toHaveBeenCalled();
  });

  it('returns sanitized failures from disconnect orchestration', async () => {
    serviceMocks.disconnectUserAuthorization.mockRejectedValueOnce(new Error('ciphertext token'));
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          body: JSON.stringify(disconnectExpected),
          headers: {
            'Content-Type': 'application/json',
            Authorization: await authorizationHeader('user_1'),
          },
        }
      ),
      env
    );

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ error: 'disconnect_failed' });
  });

  it('reports a precondition mismatch as a conflict', async () => {
    serviceMocks.disconnectUserAuthorization.mockRejectedValueOnce(
      new GitHubIdentityConflictError()
    );
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/disconnect',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          body: JSON.stringify(disconnectExpected),
          headers: {
            'Content-Type': 'application/json',
            Authorization: await authorizationHeader('user_1'),
          },
        }
      ),
      env
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'connection_conflict' });
  });
});

describe('fetch user-access-token endpoint', () => {
  const jwtSecret = 'test-secret-that-is-at-least-32-characters';
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    WORKER_ENV: 'development',
    STS: testSts({ NEXTAUTH_SECRET: jwtSecret }),
  } as CloudflareEnv;
  const tokenFor = async (userId: string, audience?: string): Promise<string> => {
    const { token } = await signKiloToken({
      userId,
      pepper: null,
      secret: jwtSecret,
      expiresInSeconds: 60 * 60,
      ...(audience ? { audience } : {}),
    });
    return `Bearer ${token}`;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    serviceMocks.getUserAccessToken.mockResolvedValue({
      connected: false,
      reason: 'not_connected',
    });
  });

  it.each([false, true])(
    'emits App metadata only after tolerant consumers deploy: %s',
    async enabled => {
      const credential = {
        connected: true,
        token: 'synthetic-app-token',
        expiresAtEpochMs: Date.now() + 3600000,
        githubLogin: 'octocat',
        authorizationId: 'auth-1',
        credentialVersion: 1,
        credentialSource: 'github_app',
        refreshSupported: true,
      };
      serviceMocks.getUserAccessToken.mockResolvedValueOnce(credential);
      const response = await handler.fetch(
        new Request('https://git-token-service.example/internal/github-user-authorizations/token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: await tokenFor('user_1', GITHUB_USER_ACCESS_TOKEN_AUDIENCE),
          },
          body: JSON.stringify({ op: 'fetch' }),
        }),
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ...env,
          GITHUB_USER_TOKEN_SOURCE_METADATA_ENABLED: String(enabled),
        }
      );
      expect(response.status).toBe(200);
      const { credentialSource: _source, refreshSupported: _refresh, ...legacy } = credential;
      await expect(response.json()).resolves.toEqual(enabled ? credential : legacy);
    }
  );

  it.each([new Headers({ Authorization: 'Bearer invalid' }), new Headers()])(
    'does not run getUserAccessToken before user authentication succeeds (%s)',
    async headers => {
      const response = await handler.fetch(
        new Request(
          'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
          {
            STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
            STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
            method: 'POST',
            headers,
          }
        ),
        env
      );

      expect(response.status).toBe(401);
      expect(serviceMocks.getUserAccessToken).not.toHaveBeenCalled();
    }
  );

  it('rejects a generic Kilo token without the user-access-token audience', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: { Authorization: await tokenFor('user_1') },
          body: JSON.stringify({ op: 'fetch' }),
        }
      ),
      env
    );

    expect(response.status).toBe(401);
    expect(serviceMocks.getUserAccessToken).not.toHaveBeenCalled();
  });

  it('rejects a token issued for a different internal audience', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: {
            Authorization: await tokenFor('user_1', BITBUCKET_REPOSITORY_LIST_AUDIENCE),
          },
          body: JSON.stringify({ op: 'fetch' }),
        }
      ),
      env
    );

    expect(response.status).toBe(401);
    expect(serviceMocks.getUserAccessToken).not.toHaveBeenCalled();
  });

  it('rejects a token issued for the disconnect endpoint', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: {
            Authorization: await tokenFor('user_1', GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ op: 'fetch' }),
        }
      ),
      env
    );

    expect(response.status).toBe(401);
    expect(serviceMocks.getUserAccessToken).not.toHaveBeenCalled();
  });

  it('derives the actor from the verified JWT and ignores a body user id for fetch', async () => {
    serviceMocks.getUserAccessToken.mockResolvedValueOnce({
      connected: true,
      token: 'plaintext-user-token',
      expiresAtEpochMs: 1_700_000_000_000,
      githubLogin: 'octocat',
      authorizationId: 'authorization_1',
      credentialVersion: 2,
    });

    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: {
            Authorization: await tokenFor('user_1', GITHUB_USER_ACCESS_TOKEN_AUDIENCE),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ op: 'fetch', userId: 'user_2' }),
        }
      ),
      env
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      connected: true,
      token: 'plaintext-user-token',
      expiresAtEpochMs: 1_700_000_000_000,
      githubLogin: 'octocat',
      authorizationId: 'authorization_1',
      credentialVersion: 2,
    });
    expect(serviceMocks.getUserAccessToken).toHaveBeenCalledWith('user_1', { op: 'fetch' });
  });

  it('returns 400 when the request body is not valid JSON', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: {
            Authorization: await tokenFor('user_1', GITHUB_USER_ACCESS_TOKEN_AUDIENCE),
            'Content-Type': 'application/json',
          },
          body: '{not-json',
        }
      ),
      env
    );

    expect(response.status).toBe(400);
    expect(serviceMocks.getUserAccessToken).not.toHaveBeenCalled();
  });

  it('rejects malformed discriminated union bodies', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: {
            Authorization: await tokenFor('user_1', GITHUB_USER_ACCESS_TOKEN_AUDIENCE),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ op: 'rotate' }),
        }
      ),
      env
    );

    expect(response.status).toBe(400);
    expect(serviceMocks.getUserAccessToken).not.toHaveBeenCalled();
  });

  it('rejects non-POST methods', async () => {
    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'GET',
          headers: {
            Authorization: await tokenFor('user_1', GITHUB_USER_ACCESS_TOKEN_AUDIENCE),
          },
        }
      ),
      env
    );

    expect(response.status).toBe(405);
    expect(serviceMocks.getUserAccessToken).not.toHaveBeenCalled();
  });

  it('returns 404 for unrelated paths even with the user-access-token audience', async () => {
    const response = await handler.fetch(
      new Request('https://git-token-service.kilosessions.ai/getTokenForRepo', {
        method: 'POST',
        headers: {
          Authorization: await tokenFor('user_1', GITHUB_USER_ACCESS_TOKEN_AUDIENCE),
        },
      }),
      env
    );

    expect(response.status).toBe(404);
    expect(serviceMocks.getUserAccessToken).not.toHaveBeenCalled();
  });

  it('forwards rotate op and revokes generation via service when matching', async () => {
    serviceMocks.getUserAccessToken.mockResolvedValueOnce({
      connected: false,
      reason: 'revoked',
    });

    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: {
            Authorization: await tokenFor('user_1', GITHUB_USER_ACCESS_TOKEN_AUDIENCE),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            op: 'rotate',
            staleAuthorizationId: 'authorization_1',
            staleCredentialVersion: 1,
          }),
        }
      ),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ connected: false, reason: 'revoked' });
    expect(serviceMocks.getUserAccessToken).toHaveBeenCalledWith('user_1', {
      op: 'rotate',
      staleAuthorizationId: 'authorization_1',
      staleCredentialVersion: 1,
    });
  });

  it('forwards reportRejected op and reports the matching credential version as revoked', async () => {
    serviceMocks.getUserAccessToken.mockResolvedValueOnce({
      connected: false,
      reason: 'revoked',
    });

    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: {
            Authorization: await tokenFor('user_1', GITHUB_USER_ACCESS_TOKEN_AUDIENCE),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            op: 'reportRejected',
            authorizationId: 'authorization_1',
            credentialVersion: 3,
          }),
        }
      ),
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ connected: false, reason: 'revoked' });
    expect(serviceMocks.getUserAccessToken).toHaveBeenCalledWith('user_1', {
      op: 'reportRejected',
      authorizationId: 'authorization_1',
      credentialVersion: 3,
    });
  });

  it('maps a temporarily-unavailable service failure to a 503 response', async () => {
    serviceMocks.getUserAccessToken.mockRejectedValueOnce(
      Object.assign(new Error('temporarily_unavailable'), {})
    );

    const response = await handler.fetch(
      new Request(
        'https://git-token-service.kilosessions.ai/internal/github-user-authorizations/token',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: {
            Authorization: await tokenFor('user_1', GITHUB_USER_ACCESS_TOKEN_AUDIENCE),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ op: 'fetch' }),
        }
      ),
      env
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
  });
});
