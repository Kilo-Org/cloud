import {
  STS_GIT_TOKEN_SERVICE_AUDIENCE,
  STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT,
  STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ,
  STS_ISSUERS,
} from '@kilocode/sts-contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubTokenService } from './github-token-service.js';
import { HostedWorkspaceGitHubRepositories } from './hosted-workspace-github-repositories.js';
import { GitTokenRPCEntrypoint } from './index.js';
import {
  GitHubInstallationAccessDeniedError,
  InstallationLookupService,
} from './installation-lookup-service.js';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class {
    constructor(
      protected ctx: ExecutionContext,
      protected env: CloudflareEnv
    ) {}
  },
}));

const READ = STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ.scope;
const CLOUD_AGENT = STS_GIT_TOKEN_SERVICE_RPC_CLOUD_AGENT.scope;
const AGENT = 'cloud-agent-next';
const SECURITY_WORKLOADS = ['security-auto-analysis', 'cloudflare-security-sync'] as const;
const KID = 'git-token-rpc-test';
const integrationId = '00000000-0000-4000-8000-000000000001';
const userId = 'test-user';
const integrationParams = { userId, integrationId };
const repoParams = { userId, githubRepo: 'owner/repo' };
const hostedParams = {
  ...integrationParams,
  organizationId: '00000000-0000-4000-8000-000000000002',
  primaryRepo: repoParams.githubRepo,
  page: 1,
};

let signingKey: CryptoKey;
let jwks: { keys: (JsonWebKey & { kid: string })[] };
const fetchJwks = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === `${STS_ISSUERS.production}/.well-known/jwks.json`) return Response.json(jwks);
  if (url === `${STS_ISSUERS.development}/.well-known/jwks.json`) {
    return new Response(null, { status: 503 });
  }
  throw new Error('Unexpected fetch');
});

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('Expected an Ed25519 key pair');
  signingKey = pair.privateKey;
  const publicKey = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (!('x' in publicKey) || typeof publicKey.x !== 'string') {
    throw new Error('Expected an Ed25519 public JWK');
  }
  jwks = {
    keys: [{ kty: 'OKP', crv: 'Ed25519', x: publicKey.x, kid: KID, alg: 'EdDSA', use: 'sig' }],
  };
  vi.stubGlobal('fetch', fetchJwks);
});

afterAll(() => vi.unstubAllGlobals());

async function token(
  scope: string,
  workload = AGENT,
  environment: 'production' | 'development' = 'production',
  corruptSignature = false
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url');
  const input = `${encode({ typ: 'at+jwt', kid: KID, alg: 'EdDSA' })}.${encode({
    iss: STS_ISSUERS[environment],
    aud: STS_GIT_TOKEN_SERVICE_AUDIENCE,
    sub: `service:${workload}`,
    client_id: workload,
    req: workload,
    scope,
    env: environment,
    iat: now,
    exp: now + 300,
    jti: crypto.randomUUID(),
  })}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign('Ed25519', signingKey, new TextEncoder().encode(input))
  );
  if (corruptSignature) signature[0] ^= 1;
  return `${input}.${Buffer.from(signature).toString('base64url')}`;
}

function service(
  mode: string | undefined,
  props: unknown = { caller: AGENT },
  environment: 'production' | 'development' = 'production'
): GitTokenRPCEntrypoint {
  return new GitTokenRPCEntrypoint(
    { props, waitUntil: vi.fn() } as unknown as ExecutionContext,
    { GIT_TOKEN_RPC_AUTH_MODE: mode, STS_ENVIRONMENT: environment } as CloudflareEnv
  );
}

beforeEach(() => {
  fetchJwks.mockClear();
  vi.spyOn(InstallationLookupService.prototype, 'findActiveAssociationById').mockResolvedValue({
    success: true,
    installationId: '123',
    githubAppType: 'lite',
  });
  vi.spyOn(InstallationLookupService.prototype, 'findManagedInstallationForRepo').mockResolvedValue(
    {
      success: true,
      installationId: '123',
      githubAppType: 'lite',
      accountLogin: 'owner',
      repoName: 'repo',
      permissions: null,
      ownedByOrganizationId: null,
    }
  );
  vi.spyOn(GitHubTokenService.prototype, 'getToken').mockResolvedValue('test-installation-token');
});

afterEach(() => vi.restoreAllMocks());

async function expectDenied(
  rpc: GitTokenRPCEntrypoint,
  readAuth?: unknown,
  agentAuth?: unknown,
  repoReason: 'no_installation_found' | 'database_not_configured' = 'no_installation_found'
) {
  await expect(rpc.getTokenForIntegration(integrationParams, readAuth)).resolves.toEqual({
    success: false,
    reason: 'unavailable',
  });
  await expect(rpc.authorizeCloudAgentGitHubRepo(repoParams, agentAuth)).resolves.toEqual({
    success: false,
    reason: repoReason,
  });
  expect(InstallationLookupService.prototype.findActiveAssociationById).not.toHaveBeenCalled();
  expect(InstallationLookupService.prototype.findManagedInstallationForRepo).not.toHaveBeenCalled();
  expect(GitHubTokenService.prototype.getToken).not.toHaveBeenCalled();
}

async function expectAdmitted(rpc: GitTokenRPCEntrypoint, readAuth?: unknown, agentAuth?: unknown) {
  await expect(rpc.getTokenForIntegration(integrationParams, readAuth)).resolves.toEqual({
    success: true,
    token: 'test-installation-token',
  });
  await expect(rpc.authorizeCloudAgentGitHubRepo(repoParams, agentAuth)).resolves.toEqual({
    success: true,
  });
}

describe('GitTokenRPCEntrypoint STS admission', () => {
  it.each([
    'resolveCloudAgentAuthForRepo',
    'resolveRepositoryIdAuth',
    'redeemPinnedUserAuthorization',
  ])('keeps unchecked credential helper %s out of the RPC prototype', method => {
    expect(Reflect.has(GitTokenRPCEntrypoint.prototype, method)).toBe(false);
  });

  it.each(['expand', 'enforce'])('admits valid credentials in %s mode', async mode => {
    await expectAdmitted(service(mode), await token(READ), await token(CLOUD_AGENT));
  });

  it.each([undefined, 'expand'])('preserves tokenless callers in %j mode', async mode => {
    await expectAdmitted(service(mode));
    expect(fetchJwks).not.toHaveBeenCalled();
  });

  it('refuses tokenless callers under enforce, including string-returning methods', async () => {
    const rpc = service('enforce');
    await expectDenied(rpc);
    const assertAssociation = vi.spyOn(
      InstallationLookupService.prototype,
      'assertActiveAssociationForInstallation'
    );
    await expect(rpc.getToken('123')).rejects.toBeInstanceOf(GitHubInstallationAccessDeniedError);
    await expect(rpc.getRepositoryToken('123', 'lite', integrationId, 42)).rejects.toBeInstanceOf(
      GitHubInstallationAccessDeniedError
    );
    expect(assertAssociation).not.toHaveBeenCalled();
    expect(fetchJwks).not.toHaveBeenCalled();
  });

  it.each(SECURITY_WORKLOADS)(
    'limits %s to token reads even with a Cloud Agent scope',
    async workload => {
      const rpc = service('expand', { caller: workload });
      await expect(
        rpc.getTokenForIntegration(integrationParams, await token(READ, workload))
      ).resolves.toEqual({ success: true, token: 'test-installation-token' });
      const auth = await token(CLOUD_AGENT, workload);
      const list = vi.spyOn(HostedWorkspaceGitHubRepositories.prototype, 'list');
      await expect(rpc.authorizeCloudAgentGitHubRepo(repoParams, auth)).resolves.toEqual({
        success: false,
        reason: 'no_installation_found',
      });
      await expect(rpc.listHostedWorkspaceGitHubRepositories(hostedParams, auth)).resolves.toEqual({
        success: false,
        reason: 'access_denied',
      });
      expect(list).not.toHaveBeenCalled();
      expect(
        InstallationLookupService.prototype.findManagedInstallationForRepo
      ).not.toHaveBeenCalled();
    }
  );

  it.each(['expand', 'enforce'])(
    'does not fall back on invalid tokens, wrong scopes, or unlisted workloads in %s mode',
    async mode => {
      const rpc = service(mode);
      await expectDenied(rpc, null, 'not-a-token');
      await expectDenied(
        rpc,
        await token(READ, AGENT, 'production', true),
        await token(CLOUD_AGENT, AGENT, 'production', true)
      );
      await expectDenied(rpc, await token(CLOUD_AGENT), await token(READ));
      await expectDenied(rpc, await token(READ, 'web'), await token(CLOUD_AGENT, 'web'));
    }
  );

  it('requires the verified workload to match the caller in binding props and refuses missing props with tokens or enforce', async () => {
    const read = await token(READ);
    const agent = await token(CLOUD_AGENT);
    await expectDenied(service('expand', { caller: 'security-auto-analysis' }), read, agent);
    await expectDenied(service('expand', {}), read, agent);
    await expectDenied(service('enforce', {}), undefined, undefined);
    await expectAdmitted(service('expand', {}));
    await expectAdmitted(service('enforce', { caller: AGENT }), read, agent);
  });

  it.each(['', 'invalid'])('fails closed on mode %j with and without tokens', async mode => {
    const rpc = service(mode);
    await expectDenied(rpc, undefined, undefined, 'database_not_configured');
    await expectDenied(rpc, await token(READ), await token(CLOUD_AGENT), 'database_not_configured');
    await expect(rpc.getToken('123')).rejects.toThrow('getToken failed');
    await expect(rpc.getToken('123')).rejects.not.toBeInstanceOf(
      GitHubInstallationAccessDeniedError
    );
    expect(fetchJwks).not.toHaveBeenCalled();
  });

  it('fails closed with retryable reasons when STS JWKS is unavailable, even in expand mode', async () => {
    const rpc = service('expand', { caller: AGENT }, 'development');
    await expectDenied(
      rpc,
      await token(READ, AGENT, 'development'),
      await token(CLOUD_AGENT, AGENT, 'development'),
      'database_not_configured'
    );
    const devToken = await token(READ, AGENT, 'development');
    await expect(rpc.getToken('123', 'lite', integrationId, false, devToken)).rejects.toThrow(
      'getToken failed'
    );
    await expect(
      rpc.getToken('123', 'lite', integrationId, false, devToken)
    ).rejects.not.toBeInstanceOf(GitHubInstallationAccessDeniedError);
    const list = vi.spyOn(HostedWorkspaceGitHubRepositories.prototype, 'list');
    await expect(
      rpc.listHostedWorkspaceGitHubRepositories(
        hostedParams,
        await token(CLOUD_AGENT, AGENT, 'development')
      )
    ).resolves.toEqual({ success: false, reason: 'temporarily_unavailable' });
    expect(list).not.toHaveBeenCalled();
    expect(fetchJwks).toHaveBeenCalledWith(
      `${STS_ISSUERS.development}/.well-known/jwks.json`,
      expect.anything()
    );
  });

  it('refuses tokenless calls on all 17 RPC methods in enforce mode', async () => {
    const rpc = service('enforce');
    await expect(rpc.getTokenForRepo(repoParams)).resolves.toEqual({
      success: false,
      reason: 'no_installation_found',
    });
    await expect(
      rpc.getTokenForRepositoryId({
        repositoryId: 42,
        userId: 'user-1',
        expectedIntegrationId: integrationId,
      })
    ).resolves.toEqual({ success: false, reason: 'no_installation_found' });
    await expect(rpc.authorizeCloudAgentGitHubRepo(repoParams)).resolves.toEqual({
      success: false,
      reason: 'no_installation_found',
    });
    await expect(rpc.listHostedWorkspaceGitHubRepositories(hostedParams)).resolves.toEqual({
      success: false,
      reason: 'access_denied',
    });
    await expect(
      rpc.resolveHostedWorkspaceGitHubRepositories({
        ...hostedParams,
        additionalRepositoryIds: [42],
      })
    ).resolves.toEqual({ success: false, reason: 'access_denied' });
    await expect(rpc.getCloudAgentAuthForRepo(repoParams)).resolves.toEqual({
      success: false,
      reason: 'no_installation_found',
    });
    await expect(
      rpc.issueGitHubSessionCapability({ ...repoParams, outboundContainerId: 'ctr-1' })
    ).resolves.toEqual({ success: false, reason: 'no_installation_found' });
    await expect(
      rpc.redeemGitHubSessionCapability({
        capability: 'cap',
        outboundContainerId: 'ctr-1',
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repos/owner/repo',
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_capability' });
    await expect(rpc.getToken('123')).rejects.toBeInstanceOf(GitHubInstallationAccessDeniedError);
    await expect(rpc.getRepositoryToken('123', 'lite', integrationId, 42)).rejects.toBeInstanceOf(
      GitHubInstallationAccessDeniedError
    );
    await expect(rpc.getTokenForIntegration(integrationParams)).resolves.toEqual({
      success: false,
      reason: 'unavailable',
    });
    await expect(rpc.getGitLabToken({ userId: 'user-1' })).resolves.toEqual({
      success: false,
      reason: 'no_token',
    });
    await expect(
      rpc.getBitbucketToken({
        userId: 'user-1',
        orgId: 'org-1',
        workspaceUuid: '{ws}',
        repositoryUuid: '{repo}',
        repositoryUrl: 'https://bitbucket.org/ws/repo.git',
      })
    ).resolves.toEqual({
      success: false,
      reason: 'insufficient_permissions',
    });
    await expect(
      rpc.issueBitbucketSessionCapability({
        userId: 'user-1',
        orgId: 'org-1',
        outboundContainerId: 'ctr-1',
        workspaceUuid: '{ws}',
        repositoryUuid: '{repo}',
        repositoryUrl: 'https://bitbucket.org/ws/repo.git',
      })
    ).resolves.toEqual({ success: false, reason: 'insufficient_permissions' });
    await expect(
      rpc.redeemBitbucketSessionCapability({
        capability: 'cap',
        outboundContainerId: 'ctr-1',
        requestMethod: 'GET',
        requestUrl: 'https://api.bitbucket.org/2.0/repositories/ws/repo',
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_capability' });
    await expect(
      rpc.issueGitLabSessionCapability({
        userId: 'user-1',
        gitUrl: 'https://gitlab.com/group/project.git',
        outboundContainerId: 'ctr-1',
      })
    ).resolves.toEqual({ success: false, reason: 'no_token' });
    await expect(
      rpc.redeemGitLabSessionCapability({
        capability: 'cap',
        outboundContainerId: 'ctr-1',
        requestMethod: 'GET',
        requestUrl: 'https://gitlab.com/api/v4/projects/1',
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_capability' });
    expect(fetchJwks).not.toHaveBeenCalled();
  });
});
