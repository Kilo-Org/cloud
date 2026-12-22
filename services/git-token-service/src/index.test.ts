import { testSts } from './sts-test-fixture';
import { RPC_TEST_PROPS, RPC_TEST_STS_ENV, withCloudAgentRpcTokens } from './rpc-test-auth';
import { STS_GIT_TOKEN_SERVICE_ROUTES, STS_ISSUERS } from '@kilocode/sts-contracts';
import { createUtsFixture, type UtsFixture } from '@kilocode/worker-uts-auth/testing';
import {
  readGitAssertionSigningKey,
  signGitUserAssertion,
} from '@kilocode/worker-utils/git-token-assertion';
import {
  GIT_TOKEN_USER_ASSERTION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import { signKiloToken } from '@kilocode/worker-utils';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as GitLabCredentialBrokerHandlerModule from './gitlab-credential-broker-handler.js';
import type * as GitLabLookupServiceModule from './gitlab-lookup-service.js';
import type * as GitHubTokenServiceModule from './github-token-service.js';
import type * as InstallationLookupServiceModule from './installation-lookup-service.js';
import type * as GitHubEgressModule from './github-egress.js';

const serviceMocks = vi.hoisted(() => ({
  findInstallationId: vi.fn(),
  findManagedInstallationForRepo: vi.fn(),
  findInstallationForRepositoryId: vi.fn(),
  findRefreshCandidates: vi.fn(),
  updateAccountLogin: vi.fn(),
  assertActiveAssociationForInstallation: vi.fn(),
  findActiveAssociationById: vi.fn(),
  getToken: vi.fn(),
  getTokenForRepo: vi.fn(),
  getRepositoryOnlyToken: vi.fn(),
  getTokenForRepositoryIds: vi.fn(),
  getRepositoryOnlyTokenForRepositoryIds: vi.fn(),
  refreshInstallationAccountLoginIfDue: vi.fn(),
  selectUserAuthorization: vi.fn(),
  findGitLabIntegration: vi.fn(),
  findAuthorizedGitLabIntegrations: vi.fn(),
  getGitLabToken: vi.fn(),
  resolveGitLabCredential: vi.fn(),
  hasGitLabProjectCredentialCandidates: vi.fn(),
  gitLabCredentialBrokerRequestArguments: [] as Array<{
    actor: { userId: string; orgId?: string };
    selector: {
      credential: 'integration' | 'project-exact';
      integrationId: string;
      projectId?: string;
    };
    workflowGrantId: string | undefined;
    options:
      | { includeIdentity?: boolean; unenrolledFallback?: boolean; enrollment?: boolean }
      | undefined;
  }>,
  listBitbucketRepositories: vi.fn(),
  resolveBitbucketToken: vi.fn(),
  resolveBitbucketCapabilitySubject: vi.fn(),
  getBitbucketWorkspaceAuthorization: vi.fn(),
}));

const egressMocks = vi.hoisted(() => ({
  forInstallation: vi.fn(),
}));

vi.mock('./github-egress.js', async importOriginal => ({
  ...(await importOriginal<typeof GitHubEgressModule>()),
  createGitHubEgressRoutes: () => ({ forInstallation: egressMocks.forInstallation }),
}));

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;

    constructor(_ctx: unknown, env: unknown) {
      this.env = env;
    }
  },
}));

vi.mock('./github-token-service.js', async importOriginal => ({
  ...(await importOriginal<typeof GitHubTokenServiceModule>()),
  GitHubTokenService: class GitHubTokenService {
    getToken = serviceMocks.getToken;
    getTokenForRepo = serviceMocks.getTokenForRepo;
    getRepositoryOnlyToken = serviceMocks.getRepositoryOnlyToken;
    getTokenForRepositoryIds = serviceMocks.getTokenForRepositoryIds;
    getRepositoryOnlyTokenForRepositoryIds = serviceMocks.getRepositoryOnlyTokenForRepositoryIds;
    refreshInstallationAccountLoginIfDue = serviceMocks.refreshInstallationAccountLoginIfDue;
  },
}));

vi.mock('./installation-lookup-service.js', async importOriginal => ({
  ...(await importOriginal<typeof InstallationLookupServiceModule>()),
  InstallationLookupService: class InstallationLookupService {
    findInstallationId = serviceMocks.findInstallationId;
    findManagedInstallationForRepo = serviceMocks.findManagedInstallationForRepo;
    findInstallationForRepositoryId = serviceMocks.findInstallationForRepositoryId;
    findRefreshCandidates = serviceMocks.findRefreshCandidates;
    updateAccountLogin = serviceMocks.updateAccountLogin;
    assertActiveAssociationForInstallation = serviceMocks.assertActiveAssociationForInstallation;
    findActiveAssociationById = serviceMocks.findActiveAssociationById;
  },
}));

vi.mock('./github-user-authorization-service.js', () => ({
  GitHubUserAuthorizationService: class GitHubUserAuthorizationService {
    selectUserAuthorization = serviceMocks.selectUserAuthorization;
  },
}));

vi.mock('./gitlab-lookup-service.js', async importOriginal => {
  const actual = await importOriginal<typeof GitLabLookupServiceModule>();
  return {
    ...actual,
    GitLabLookupService: class GitLabLookupService {
      findGitLabIntegration = serviceMocks.findGitLabIntegration;
      findAuthorizedGitLabIntegrations = serviceMocks.findAuthorizedGitLabIntegrations;
    },
  };
});

vi.mock('./gitlab-credential-broker-handler.js', async importOriginal => {
  const actual = await importOriginal<typeof GitLabCredentialBrokerHandlerModule>();
  return {
    ...actual,
    createGitLabCredentialBroker: () => ({
      resolveCredential: serviceMocks.resolveGitLabCredential,
      hasProjectCredentialCandidates: serviceMocks.hasGitLabProjectCredentialCandidates,
    }),
    handleGitLabCredentialBrokerRequest: async (
      _env: CloudflareEnv,
      actor: { userId: string; orgId?: string },
      selector: { credential: 'integration' | 'project-exact'; integrationId: string },
      _ctx?: ExecutionContext,
      workflowGrantId?: string,
      options?: { includeIdentity?: boolean; unenrolledFallback?: boolean; enrollment?: boolean }
    ) => {
      serviceMocks.gitLabCredentialBrokerRequestArguments.push({
        actor,
        selector,
        workflowGrantId,
        options,
      });
      const result = await serviceMocks.resolveGitLabCredential(actor, selector);
      if (result.status !== 'available') return result;
      return {
        status: 'available',
        token: result.token,
        instanceUrl: result.instanceUrl,
        glabIsOAuth2: result.glabIsOAuth2,
      };
    },
  };
});

vi.mock('./bitbucket-runtime-token-resolver.js', () => ({
  listBitbucketRepositories: serviceMocks.listBitbucketRepositories,
  resolveBitbucketToken: serviceMocks.resolveBitbucketToken,
  resolveBitbucketCapabilitySubject: serviceMocks.resolveBitbucketCapabilitySubject,
}));

vi.mock('./bitbucket-workspace-access-token-authorization-service.js', () => ({
  BitbucketWorkspaceAccessTokenAuthorizationService: class BitbucketWorkspaceAccessTokenAuthorizationService {
    getAuthorization = serviceMocks.getBitbucketWorkspaceAuthorization;
  },
}));

import gitTokenServiceWorker, {
  GitTokenRPCEntrypoint,
  type IssueGitHubSessionCapabilityParams,
  type IssueGitLabSessionCapabilityParams,
  type RedeemGitHubSessionCapabilityParams,
  type RedeemGitLabSessionCapabilityParams,
} from './index.js';
import { GitHubTokenGenerationError } from './github-token-service.js';
import { GitHubInstallationAccessDeniedError } from './installation-lookup-service.js';
import { GitHubSessionCapabilityCodec } from './github-session-capability.js';
import { DrizzleQueryError } from 'drizzle-orm';

const privateQueryFailureText =
  /private-user-7f3a|synthetic-private-credential|private_db_user|platform_integrations/;

function privateQueryError(): DrizzleQueryError {
  return new DrizzleQueryError(
    'select id from platform_integrations where owned_by_user_id = $1 and access_token = $2',
    ['private-user-7f3a', 'synthetic-private-credential'],
    new Error('password authentication failed for user "private_db_user"')
  );
}

async function expectFixedRpcFailure(call: () => Promise<unknown>, operation: string) {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const rejection = await call().catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection).toMatchObject({ message: `${operation} failed` });
    expect((rejection as Error).cause).toBeUndefined();
    expect(consoleError).toHaveBeenCalledWith('[git-token-service] Unexpected RPC failure', {
      operation,
      errorClass: 'DrizzleQueryError',
    });
    expect(
      JSON.stringify([String(rejection), (rejection as Error).stack, consoleError.mock.calls])
    ).not.toMatch(privateQueryFailureText);
  } finally {
    consoleError.mockRestore();
  }
}

beforeEach(() => {
  egressMocks.forInstallation.mockReset().mockResolvedValue(null);
  serviceMocks.hasGitLabProjectCredentialCandidates.mockReset().mockResolvedValue(false);
  serviceMocks.resolveGitLabCredential.mockReset().mockImplementation(async (actor, selector) => {
    const latestIntegrationLookup = serviceMocks.findGitLabIntegration.mock.results.at(-1)?.value;
    const latestAuthorizedLookup =
      serviceMocks.findAuthorizedGitLabIntegrations.mock.results.at(-1)?.value;
    let integration = latestIntegrationLookup ? await latestIntegrationLookup : undefined;
    if (!integration?.success && latestAuthorizedLookup) {
      const authorized = await latestAuthorizedLookup;
      integration = authorized.success
        ? authorized.integrations.find(
            (candidate: { integrationId: string }) =>
              candidate.integrationId === selector.integrationId
          )
        : undefined;
    }
    if (!integration?.success && !integration?.integrationId) {
      integration = await serviceMocks.findGitLabIntegration(actor, selector.integrationId);
    }
    if (!integration?.success && !integration?.integrationId) {
      return { status: 'not_connected' };
    }
    const metadata = integration.metadata ?? {};
    const instanceUrl = metadata.gitlab_instance_url ?? 'https://gitlab.com';
    if (selector.credential === 'project-exact') {
      const token = metadata.project_tokens?.[selector.projectId]?.token;
      return token
        ? {
            status: 'available',
            token,
            instanceUrl,
            glabIsOAuth2: false,
            integrationId: integration.integrationId,
            source: { type: 'project', projectId: selector.projectId },
          }
        : { status: 'reconnect_required' };
    }
    const token = await serviceMocks.getGitLabToken(selector.integrationId, metadata, actor);
    if (!token.success) {
      return {
        status:
          token.reason === 'token_refresh_failed'
            ? 'temporarily_unavailable'
            : 'reconnect_required',
      };
    }
    return {
      status: 'available',
      token: token.token,
      instanceUrl: token.instanceUrl,
      glabIsOAuth2:
        integration.integrationType === 'oauth' ||
        (integration.integrationType !== 'pat' && metadata.auth_type === 'oauth'),
      integrationId: integration.integrationId,
      source: { type: 'integration' },
    };
  });
});

describe('Bitbucket repository-list HTTP authorization', () => {
  const jwtSecret = 'test-secret-that-is-at-least-32-characters';
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    WORKER_ENV: 'development',
    STS: testSts({ NEXTAUTH_SECRET: jwtSecret }),
  } as CloudflareEnv;

  beforeEach(() => {
    serviceMocks.listBitbucketRepositories.mockReset().mockResolvedValue({
      status: 'available',
      repositories: [],
    });
  });

  it('derives the owner from a purpose-bound token instead of request input', async () => {
    const { token } = await signKiloToken({
      userId: 'member-1',
      pepper: null,
      secret: jwtSecret,
      expiresInSeconds: 5 * 60,
      audience: 'git-token-service:bitbucket-repositories',
      extra: { organizationId: '123e4567-e89b-12d3-a456-426614174030' },
    });
    const executionCtx = { waitUntil: vi.fn() } as unknown as ExecutionContext;
    const response = await gitTokenServiceWorker.fetch(
      new Request('https://git-token-service.test/internal/bitbucket/repositories', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ orgId: '123e4567-e89b-12d3-a456-426614174099' }),
      }),
      env,
      executionCtx
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'available', repositories: [] });
    expect(serviceMocks.listBitbucketRepositories).toHaveBeenCalledWith(
      expect.anything(),
      {
        userId: 'member-1',
        orgId: '123e4567-e89b-12d3-a456-426614174030',
      },
      undefined,
      executionCtx
    );
  });

  it('requires an organization claim before repository lookup', async () => {
    const { token } = await signKiloToken({
      userId: 'member-1',
      pepper: null,
      secret: jwtSecret,
      expiresInSeconds: 5 * 60,
      audience: 'git-token-service:bitbucket-repositories',
    });
    const response = await gitTokenServiceWorker.fetch(
      new Request('https://git-token-service.test/internal/bitbucket/repositories', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }),
      env
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'organization_required' });
    expect(serviceMocks.listBitbucketRepositories).not.toHaveBeenCalled();
  });

  it('rejects a generic Kilo token without the repository-list audience', async () => {
    const { token } = await signKiloToken({
      userId: 'member-1',
      pepper: null,
      secret: jwtSecret,
      expiresInSeconds: 5 * 60,
    });
    const response = await gitTokenServiceWorker.fetch(
      new Request('https://git-token-service.test/internal/bitbucket/repositories', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }),
      env
    );

    expect(response.status).toBe(401);
    expect(serviceMocks.listBitbucketRepositories).not.toHaveBeenCalled();
  });
});

describe('Bitbucket workspace access-token release HTTP authorization', () => {
  const jwtSecret = 'test-secret-that-is-at-least-32-characters';
  const organizationId = '123e4567-e89b-12d3-a456-426614174030';
  const integrationId = '123e4567-e89b-12d3-a456-426614174012';
  const workspaceUuid = '123e4567-e89b-12d3-a456-426614174044';
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    WORKER_ENV: 'development',
    STS: testSts({ NEXTAUTH_SECRET: jwtSecret }),
  } as CloudflareEnv;
  const RELEASE_AUDIENCE = 'git-token-service:bitbucket-workspace-access-token';

  type ReleaseBody = {
    integrationId: string;
    workspaceUuid: string;
    workspaceSlug: string;
  };

  function releaseBody(overrides: Partial<ReleaseBody> = {}) {
    return { integrationId, workspaceUuid, workspaceSlug: 'acme', ...overrides };
  }

  async function postRelease(
    body: unknown,
    options: {
      audience?: string | null;
      extraClaims?: { organizationId?: string };
      path?: string;
    } = {}
  ): Promise<Response> {
    const { token } = await signKiloToken({
      userId: 'member-1',
      pepper: null,
      secret: jwtSecret,
      expiresInSeconds: 5 * 60,
      audience: options.audience === null ? undefined : (options.audience ?? RELEASE_AUDIENCE),
      extra: {
        organizationId: options.extraClaims?.organizationId ?? organizationId,
      },
    });
    return gitTokenServiceWorker.fetch(
      new Request(
        `https://git-token-service.test${
          options.path ?? '/internal/bitbucket/workspace-access-token'
        }`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        }
      ),
      env
    );
  }

  function availableAuthorization(
    overrides: Partial<{
      integrationId: string;
      workspace: { uuid: string; slug: string };
    }> = {}
  ) {
    return {
      status: 'available',
      token: 'at-released-token',
      organizationId,
      integrationId,
      credentialId: '123e4567-e89b-12d3-a456-426614174055',
      credentialVersion: 1,
      providerScopes: ['repository', 'pullrequest'],
      workspace: { uuid: workspaceUuid, slug: 'acme' },
      ...overrides,
    };
  }

  beforeEach(() => {
    serviceMocks.getBitbucketWorkspaceAuthorization.mockReset();
  });

  it('refuses a non-STS caller on the prefixed fallback route before dispatch', async () => {
    const response = await postRelease(releaseBody(), {
      path: '/internal/unenrolled/bitbucket/workspace-access-token',
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'unauthorized' });
    expect(serviceMocks.getBitbucketWorkspaceAuthorization).not.toHaveBeenCalled();
  });

  it('refuses a prefixed route outside the fallback allowlist before admission', async () => {
    const response = await postRelease(releaseBody(), {
      path: '/internal/unenrolled/bitbucket/repositories',
    });

    expect(response.status).toBe(404);
    expect(serviceMocks.getBitbucketWorkspaceAuthorization).not.toHaveBeenCalled();
    expect(serviceMocks.listBitbucketRepositories).not.toHaveBeenCalled();
  });

  it('releases the decrypted workspace token for the claimed organization', async () => {
    serviceMocks.getBitbucketWorkspaceAuthorization.mockResolvedValue(availableAuthorization());
    const response = await postRelease(releaseBody());

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      status: 'available',
      token: 'at-released-token',
      workspace: { uuid: workspaceUuid, slug: 'acme' },
    });
    expect(serviceMocks.getBitbucketWorkspaceAuthorization).toHaveBeenCalledWith({
      userId: 'member-1',
      orgId: organizationId,
      requireUnenrolled: true,
    });
  });

  it('derives the workspace identity echo from the integration, not from the request', async () => {
    serviceMocks.getBitbucketWorkspaceAuthorization.mockResolvedValue(availableAuthorization());
    const response = await postRelease(releaseBody({ workspaceSlug: 'spoofed' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('refuses a release when the integration identity does not match', async () => {
    serviceMocks.getBitbucketWorkspaceAuthorization.mockResolvedValue(
      availableAuthorization({ integrationId: '123e4567-e89b-12d3-a456-426614174099' })
    );
    const response = await postRelease(releaseBody());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('refuses a release when the workspace uuid does not match', async () => {
    serviceMocks.getBitbucketWorkspaceAuthorization.mockResolvedValue(
      availableAuthorization({
        workspace: { uuid: '999e4567-e89b-12d3-a456-426614174099', slug: 'acme' },
      })
    );
    const response = await postRelease(releaseBody());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'reconnect_required' });
  });

  it('passes the structured authorization failures through', async () => {
    for (const status of [
      'not_connected',
      'reconnect_required',
      'invalid_request',
      'temporarily_unavailable',
    ] as const) {
      serviceMocks.getBitbucketWorkspaceAuthorization.mockResolvedValue({ status });
      const response = await postRelease(releaseBody());

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ status });
    }
    expect(serviceMocks.getBitbucketWorkspaceAuthorization).toHaveBeenCalledTimes(4);
  });

  it('requires an organization claim before release', async () => {
    const response = await postRelease(releaseBody(), { extraClaims: { organizationId: '' } });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'organization_required' });
    expect(serviceMocks.getBitbucketWorkspaceAuthorization).not.toHaveBeenCalled();
  });

  it('rejects a generic Kilo token without the release audience', async () => {
    const response = await postRelease(releaseBody(), { audience: null });

    expect(response.status).toBe(401);
    expect(serviceMocks.getBitbucketWorkspaceAuthorization).not.toHaveBeenCalled();
  });

  it('rejects a release body without the workspace target fields', async () => {
    const response = await postRelease({ integrationId });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ status: 'invalid_request' });
    expect(serviceMocks.getBitbucketWorkspaceAuthorization).not.toHaveBeenCalled();
  });

  it('answers 405 for non-POST requests without releasing', async () => {
    const { token } = await signKiloToken({
      userId: 'member-1',
      pepper: null,
      secret: jwtSecret,
      expiresInSeconds: 5 * 60,
      audience: RELEASE_AUDIENCE,
      extra: { organizationId },
    });
    const response = await gitTokenServiceWorker.fetch(
      new Request('https://git-token-service.test/internal/bitbucket/workspace-access-token', {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      }),
      env
    );

    expect(response.status).toBe(405);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(serviceMocks.getBitbucketWorkspaceAuthorization).not.toHaveBeenCalled();
  });
});

describe('GitLab credential broker HTTP authorization', () => {
  const jwtSecret = 'test-secret-that-is-at-least-32-characters';
  const integrationId = '123e4567-e89b-12d3-a456-426614174012';
  const gitLabPath = '/internal/gitlab/credentials';
  const gitLabGrantId = '0b6b2a43-4e55-4d9a-9d5e-9a0f4c7a1d11';
  const gitLabScope = 'git-token-service:gitlab.credentials.read';
  const env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    WORKER_ENV: 'development',
    STS: testSts({ NEXTAUTH_SECRET: jwtSecret }),
  } as CloudflareEnv;

  let uts: UtsFixture;
  let stsKey: CryptoKey;
  let stsJwks: { keys: Record<string, unknown>[] };
  let webSigningKey: Awaited<ReturnType<typeof readGitAssertionSigningKey>>;
  let webPublicJwk: Record<string, unknown>;

  const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

  beforeAll(async () => {
    const stsPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    if (!('privateKey' in stsPair)) throw new Error('no STS key pair');
    stsKey = stsPair.privateKey;
    const stsPublic = await crypto.subtle.exportKey('jwk', stsPair.publicKey);
    if (!('x' in stsPublic) || typeof stsPublic.x !== 'string') {
      throw new Error('no STS public key');
    }
    stsJwks = {
      keys: [
        {
          kty: 'OKP',
          crv: 'Ed25519',
          x: stsPublic.x,
          kid: 'sts-test-key',
          alg: 'EdDSA',
          use: 'sig',
        },
      ],
    };

    const webPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    if (!('privateKey' in webPair)) throw new Error('no web key pair');
    const webPrivate = await crypto.subtle.exportKey('jwk', webPair.privateKey);
    if (
      webPrivate instanceof ArrayBuffer ||
      typeof webPrivate.x !== 'string' ||
      typeof webPrivate.d !== 'string'
    ) {
      throw new Error('no web private key');
    }
    webPublicJwk = { kty: 'OKP', crv: 'Ed25519', kid: 'web-test-key', x: webPrivate.x };
    webSigningKey = await readGitAssertionSigningKey(
      JSON.stringify({ ...webPublicJwk, d: webPrivate.d })
    );
    uts = await createUtsFixture('development');
  });

  async function stsToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const encode = (part: object) => b64url(new TextEncoder().encode(JSON.stringify(part)));
    const route = STS_GIT_TOKEN_SERVICE_ROUTES[gitLabPath];
    const input = `${encode({ typ: 'at+jwt', kid: 'sts-test-key', alg: 'EdDSA' })}.${encode({
      iss: STS_ISSUERS.development,
      exp: now + 300,
      aud: route.audience,
      sub: 'service:web',
      client_id: 'web',
      iat: now,
      jti: crypto.randomUUID(),
      scope: route.scope,
      req: 'web',
      env: 'development',
    })}`;
    const signature = await crypto.subtle.sign('Ed25519', stsKey, new TextEncoder().encode(input));
    return `${input}.${b64url(new Uint8Array(signature))}`;
  }

  function workflowToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return uts.mint({
      aud: 'git-token-service',
      scope: gitLabScope,
      sub: 'user-1',
      client_id: 'kilo-web',
      sid: gitLabGrantId,
      act: { sub: 'web' },
      req: 'web',
      workflow_grant: true,
      iat: now,
      exp: now + 300,
    });
  }

  function authenticatedEnv(): CloudflareEnv {
    return {
      ...env,
      STS_ENVIRONMENT: 'development',
      STS_RESOURCE_ORIGIN: 'https://git-token-service.test',
      UTS_FEED: uts.feed,
      GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS: JSON.stringify({ keys: [webPublicJwk] }),
    } as unknown as CloudflareEnv;
  }

  async function postAuthenticated(
    body: object,
    options: { assertion?: string; enrollment?: true } = {}
  ): Promise<Response> {
    const bodyText = JSON.stringify(body);
    const assertion =
      options.assertion ??
      (await signGitUserAssertion(
        webSigningKey,
        { kiloUserId: 'user-1' },
        {
          route: gitLabPath,
          environment: 'development',
          ...(options.enrollment ? { enrollment: options.enrollment } : {}),
        },
        new Uint8Array(new TextEncoder().encode(bodyText))
      ));
    return gitTokenServiceWorker.fetch(
      new Request(`https://git-token-service.test${gitLabPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${await stsToken()}`,
          [GIT_TOKEN_USER_ASSERTION_HEADER]: assertion,
        },
        body: bodyText,
      }),
      authenticatedEnv()
    );
  }

  beforeEach(() => {
    serviceMocks.findGitLabIntegration.mockReset().mockResolvedValue({
      success: true,
      integrationId,
      integrationType: 'pat',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: {
        access_token: 'legacy-gitlab-token',
        auth_type: 'pat',
        gitlab_instance_url: 'https://gitlab.example.com',
      },
    });
    serviceMocks.getGitLabToken.mockReset().mockResolvedValue({
      success: true,
      token: 'legacy-gitlab-token',
      instanceUrl: 'https://gitlab.example.com',
    });
    serviceMocks.gitLabCredentialBrokerRequestArguments.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === `${STS_ISSUERS.development}/.well-known/jwks.json`) {
          return Response.json(stsJwks);
        }
        return new Response(null, { status: 404 });
      })
    );
  });

  it('derives the actor from a purpose-bound JWT and disables response caching', async () => {
    const { token } = await signKiloToken({
      userId: 'user-1',
      pepper: null,
      secret: jwtSecret,
      expiresInSeconds: 5 * 60,
      audience: 'git-token-service:gitlab-credentials',
    });
    const response = await gitTokenServiceWorker.fetch(
      new Request('https://git-token-service.test/internal/gitlab/credentials', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ credential: 'integration', integrationId }),
      }),
      env
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      status: 'available',
      token: 'legacy-gitlab-token',
      instanceUrl: 'https://gitlab.example.com',
      glabIsOAuth2: false,
    });
    expect(serviceMocks.findGitLabIntegration).toHaveBeenCalledWith(
      {
        userId: 'user-1',
      },
      integrationId
    );
    expect(serviceMocks.gitLabCredentialBrokerRequestArguments.at(-1)).toMatchObject({
      selector: { credential: 'integration', integrationId },
      workflowGrantId: undefined,
      options: { unenrolledFallback: false },
    });
  });

  it('forces the unenrolled fallback for a canonical STS project-exact request', async () => {
    serviceMocks.findGitLabIntegration.mockResolvedValue({
      success: true,
      integrationId,
      integrationType: 'pat',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: {
        access_token: 'legacy-gitlab-token',
        auth_type: 'pat',
        gitlab_instance_url: 'https://gitlab.example.com',
        project_tokens: { '42': { token: 'project-token-42' } },
      },
    });

    const response = await postAuthenticated({
      credential: 'project-exact',
      integrationId,
      projectId: '42',
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'available',
      token: 'project-token-42',
    });
    expect(serviceMocks.gitLabCredentialBrokerRequestArguments.at(-1)).toMatchObject({
      selector: { credential: 'project-exact', integrationId, projectId: '42' },
      workflowGrantId: undefined,
      options: { unenrolledFallback: true },
    });
  });

  it('keeps the fallback off for a signed enrollment project-exact request', async () => {
    serviceMocks.findGitLabIntegration.mockResolvedValue({
      success: true,
      integrationId,
      integrationType: 'pat',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: {
        access_token: 'legacy-gitlab-token',
        auth_type: 'pat',
        gitlab_instance_url: 'https://gitlab.example.com',
        project_tokens: { '42': { token: 'project-token-42' } },
        uts_forge_grant: { grant_id: gitLabGrantId },
      },
    });

    const response = await postAuthenticated(
      { credential: 'project-exact', integrationId, projectId: '42' },
      { enrollment: true }
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'available',
      token: 'project-token-42',
    });
    expect(serviceMocks.gitLabCredentialBrokerRequestArguments.at(-1)).toMatchObject({
      selector: { credential: 'project-exact', integrationId, projectId: '42' },
      workflowGrantId: undefined,
      options: { unenrolledFallback: false, enrollment: true },
    });
  });

  it('keeps the workflow grant and fallback off for a UTS project-exact request', async () => {
    serviceMocks.findGitLabIntegration.mockResolvedValue({
      success: true,
      integrationId,
      integrationType: 'pat',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: {
        access_token: 'legacy-gitlab-token',
        auth_type: 'pat',
        gitlab_instance_url: 'https://gitlab.example.com',
        project_tokens: { '42': { token: 'project-token-42' } },
      },
    });

    const response = await postAuthenticated(
      { credential: 'project-exact', integrationId, projectId: '42' },
      { assertion: await workflowToken() }
    );

    expect(response.status).toBe(200);
    expect(serviceMocks.gitLabCredentialBrokerRequestArguments.at(-1)).toMatchObject({
      selector: { credential: 'project-exact', integrationId, projectId: '42' },
      workflowGrantId: gitLabGrantId,
      options: { unenrolledFallback: false },
    });
  });

  it('leaves the unenrolled fallback off for an STS integration request', async () => {
    const response = await postAuthenticated({ credential: 'integration', integrationId });

    expect(response.status).toBe(200);
    expect(serviceMocks.gitLabCredentialBrokerRequestArguments.at(-1)).toMatchObject({
      selector: { credential: 'integration', integrationId },
      workflowGrantId: undefined,
      options: { unenrolledFallback: false },
    });
  });

  it('rejects a token without the GitLab broker audience', async () => {
    const { token } = await signKiloToken({
      userId: 'user-1',
      pepper: null,
      secret: jwtSecret,
      expiresInSeconds: 5 * 60,
    });
    const response = await gitTokenServiceWorker.fetch(
      new Request('https://git-token-service.test/internal/gitlab/credentials', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ credential: 'integration', integrationId }),
      }),
      env
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
  });
});

const rpcContext = {
  props: RPC_TEST_PROPS,
  waitUntil: () => undefined,
} as unknown as ExecutionContext;

function createService(overrides: Record<string, unknown> = {}): GitTokenRPCEntrypoint {
  return withCloudAgentRpcTokens(
    new GitTokenRPCEntrypoint(rpcContext, {
      ...RPC_TEST_STS_ENV,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GITHUB_APP_SLUG: 'kiloconnect',
      GITHUB_APP_CLIENT_ID: 'synthetic-app-id',
      STS: testSts({
        GITHUB_APP_CLIENT_SECRET: 'synthetic-app-secret',
        SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      }),
      GITHUB_APP_BOT_USER_ID: '240665456',
      ...overrides,
    } as unknown as CloudflareEnv)
  );
}

describe('GitTokenRPCEntrypoint.getToken', () => {
  beforeEach(() => {
    serviceMocks.assertActiveAssociationForInstallation.mockReset().mockResolvedValue(undefined);
    serviceMocks.getToken.mockReset().mockResolvedValue('installation-token');
  });

  it('checks the exact active association before returning a cached installation token', async () => {
    await expect(
      createService().getToken('123', 'lite', '00000000-0000-4000-8000-000000000002')
    ).resolves.toBe('installation-token');

    expect(serviceMocks.assertActiveAssociationForInstallation).toHaveBeenCalledWith(
      '123',
      'lite',
      '00000000-0000-4000-8000-000000000002',
      false
    );
    expect(serviceMocks.getToken).toHaveBeenCalledWith('123', 'lite', undefined, false);
  });

  it('forwards authentication recovery to the token service', async () => {
    await expect(createService().getToken('123', 'lite', undefined, true)).resolves.toBe(
      'installation-token'
    );

    expect(serviceMocks.assertActiveAssociationForInstallation).toHaveBeenCalledWith(
      '123',
      'lite',
      undefined,
      true
    );
    expect(serviceMocks.getToken).toHaveBeenCalledWith('123', 'lite', undefined, true);
  });

  it('does not redeem a cached installation token after association access is revoked', async () => {
    const accessDenied = new GitHubInstallationAccessDeniedError();
    serviceMocks.assertActiveAssociationForInstallation.mockRejectedValue(accessDenied);

    await expect(createService().getToken('123')).rejects.toBe(accessDenied);
    expect(serviceMocks.getToken).not.toHaveBeenCalled();
  });
});

describe('GitTokenRPCEntrypoint unexpected token RPC failures', () => {
  it.each([
    [
      'getToken',
      () => {
        serviceMocks.assertActiveAssociationForInstallation.mockRejectedValueOnce(
          privateQueryError()
        );
        return createService().getToken('123');
      },
    ],
    [
      'getTokenForIntegration',
      () => {
        serviceMocks.findActiveAssociationById.mockRejectedValueOnce(privateQueryError());
        return createService().getTokenForIntegration({
          integrationId: '00000000-0000-4000-8000-000000000002',
          userId: 'user-1',
        });
      },
    ],
    [
      'getGitLabToken',
      () => {
        serviceMocks.findGitLabIntegration.mockRejectedValueOnce(privateQueryError());
        return createService().getGitLabToken({ userId: 'user-1' });
      },
    ],
    [
      'getBitbucketToken',
      () => {
        serviceMocks.resolveBitbucketToken.mockRejectedValueOnce(privateQueryError());
        return createService().getBitbucketToken({
          userId: 'user-1',
          orgId: '123e4567-e89b-12d3-a456-426614174030',
          workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
          repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
          repositoryUrl: 'https://bitbucket.org/acme/widgets.git',
        });
      },
    ],
  ] as const)('rejects %s with a fixed label when a query fails', async (operation, call) => {
    await expectFixedRpcFailure(call, operation);
  });
});

describe('GitTokenRPCEntrypoint.getTokenForIntegration', () => {
  beforeEach(() => {
    serviceMocks.findActiveAssociationById.mockReset();
    serviceMocks.getToken.mockReset().mockResolvedValue('installation-token');
  });

  const integrationId = '00000000-0000-4000-8000-000000000002';
  const orgId = '00000000-0000-4000-8000-000000000003';

  it('returns a token only after resolving the active association for its owner', async () => {
    serviceMocks.findActiveAssociationById.mockResolvedValue({
      success: true,
      installationId: '123',
      githubAppType: 'lite',
    });
    await expect(
      createService().getTokenForIntegration({ integrationId, userId: 'user-1' })
    ).resolves.toEqual({ success: true, token: 'installation-token' });
    expect(serviceMocks.findActiveAssociationById).toHaveBeenCalledWith(integrationId, {
      userId: 'user-1',
    });
    expect(serviceMocks.getToken).toHaveBeenCalledWith('123', 'lite');
  });

  it('scopes an organization owner lookup to that organization', async () => {
    serviceMocks.findActiveAssociationById.mockResolvedValue({
      success: true,
      installationId: '123',
      githubAppType: 'standard',
    });
    await createService().getTokenForIntegration({ integrationId, userId: 'user-1', orgId });
    expect(serviceMocks.findActiveAssociationById).toHaveBeenCalledWith(integrationId, {
      userId: 'user-1',
      orgId,
    });
  });

  it('does not reach the token cache for a disconnected association', async () => {
    serviceMocks.findActiveAssociationById.mockResolvedValue({ success: false });
    await expect(
      createService().getTokenForIntegration({ integrationId, userId: 'user-1' })
    ).resolves.toEqual({ success: false, reason: 'unavailable' });
    expect(serviceMocks.getToken).not.toHaveBeenCalled();
  });

  it.each([
    ['a bare integration id', integrationId],
    ['a missing owner', { integrationId }],
    ['an empty owner', { integrationId, userId: '' }],
    ['a malformed organization', { integrationId, userId: 'user-1', orgId: 'org-1' }],
  ])('fails closed for %s', async (_label, params) => {
    await expect(createService().getTokenForIntegration(params as never)).resolves.toEqual({
      success: false,
      reason: 'unavailable',
    });
    expect(serviceMocks.findActiveAssociationById).not.toHaveBeenCalled();
    expect(serviceMocks.getToken).not.toHaveBeenCalled();
  });
});

describe('GitTokenRPCEntrypoint Bitbucket session capability', () => {
  const subject = {
    integrationId: '123e4567-e89b-12d3-a456-426614174022',
    workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
    workspaceSlug: 'acme',
    repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
    repositoryFullName: 'acme/widgets',
    token: 'ATCT-runtime-token',
  };
  const oauthSubject = {
    ...subject,
    token: 'oauth-runtime-token',
    oauthCredentialId: '123e4567-e89b-12d3-a456-426614174023',
  };
  const issueParams = {
    userId: 'user-1',
    orgId: '123e4567-e89b-12d3-a456-426614174030',
    outboundContainerId: 'outbound-container-1',
    workspaceUuid: subject.workspaceUuid,
    repositoryUuid: subject.repositoryUuid,
    repositoryUrl: 'https://bitbucket.org/acme/widgets.git',
  };

  beforeEach(() => {
    serviceMocks.resolveBitbucketCapabilitySubject
      .mockReset()
      .mockResolvedValue({ success: true, subject });
  });

  async function issueCapability(
    overrides: Partial<typeof issueParams & { reviewScope: { pullRequestId?: number } }> = {}
  ): Promise<string> {
    const result = await createService().issueBitbucketSessionCapability({
      ...issueParams,
      ...overrides,
    });
    if (!result.success) throw new Error(`issue failed: ${result.reason}`);
    return result.capability;
  }

  it('issues an opaque capability and the canonical git URL', async () => {
    const result = await createService().issueBitbucketSessionCapability(issueParams);
    expect(result).toEqual({
      success: true,
      capability: expect.stringMatching(/^kbb1\./),
      gitUrl: 'https://bitbucket.org/acme/widgets.git',
    });
    if (result.success) {
      expect(result.capability).not.toContain(subject.token);
    }
  });

  it('propagates a resolution failure from issue', async () => {
    serviceMocks.resolveBitbucketCapabilitySubject
      .mockReset()
      .mockResolvedValue({ success: false, reason: 'reconnect_required' });
    await expect(createService().issueBitbucketSessionCapability(issueParams)).resolves.toEqual({
      success: false,
      reason: 'reconnect_required',
    });
  });

  it('redeems a valid capability into an injected Basic auth header', async () => {
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'POST',
        requestUrl: 'https://bitbucket.org/acme/widgets.git/git-upload-pack',
      })
    ).resolves.toEqual({
      success: true,
      headers: {
        authorization: `Basic ${Buffer.from('x-token-auth:ATCT-runtime-token').toString('base64')}`,
      },
    });
  });

  it('redeems the same OAuth capability after the access token refreshes', async () => {
    serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({
      success: true,
      subject: oauthSubject,
    });
    const capability = await issueCapability();
    serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({
      success: true,
      subject: { ...oauthSubject, token: 'oauth-refreshed-token' },
    });

    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'POST',
        requestUrl: 'https://bitbucket.org/acme/widgets.git/git-upload-pack',
      })
    ).resolves.toEqual({
      success: true,
      headers: {
        authorization: `Basic ${Buffer.from('x-token-auth:oauth-refreshed-token').toString('base64')}`,
      },
    });
    expect(serviceMocks.resolveBitbucketCapabilitySubject).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        userId: issueParams.userId,
        orgId: issueParams.orgId,
        expectedIntegrationId: oauthSubject.integrationId,
        workspaceUuid: oauthSubject.workspaceUuid,
        repositoryUuid: oauthSubject.repositoryUuid,
        repositoryUrl: issueParams.repositoryUrl,
      },
      undefined,
      expect.anything()
    );
  });

  it.each([
    [
      'a replaced OAuth credential',
      {
        ...oauthSubject,
        oauthCredentialId: '123e4567-e89b-12d3-a456-426614174024',
      },
    ],
    ['a missing OAuth credential identity', { ...oauthSubject, oauthCredentialId: undefined }],
    ['a workspace access token source', { ...subject, token: oauthSubject.token }],
  ])('rejects %s even when token bytes are unchanged', async (_description, currentSubject) => {
    serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({
      success: true,
      subject: oauthSubject,
    });
    const capability = await issueCapability();
    serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({
      success: true,
      subject: currentSubject,
    });

    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'POST',
        requestUrl: 'https://bitbucket.org/acme/widgets.git/git-upload-pack',
      })
    ).resolves.toEqual({ success: false, reason: 'source_unavailable' });
  });

  it.each(['not_connected', 'reconnect_required', 'integration_mismatch'])(
    'rejects OAuth redemption when the current source is %s',
    async reason => {
      serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({
        success: true,
        subject: oauthSubject,
      });
      const capability = await issueCapability();
      serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({ success: false, reason });

      await expect(
        createService().redeemBitbucketSessionCapability({
          capability,
          outboundContainerId: 'outbound-container-1',
          requestMethod: 'POST',
          requestUrl: 'https://bitbucket.org/acme/widgets.git/git-upload-pack',
        })
      ).resolves.toEqual({ success: false, reason: 'source_unavailable' });
    }
  );

  it.each([
    ['workspace access token', subject],
    ['OAuth', oauthSubject],
  ])('rejects %s redemption from a different container', async (_source, currentSubject) => {
    serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({
      success: true,
      subject: currentSubject,
    });
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'other-container',
        requestMethod: 'POST',
        requestUrl: 'https://bitbucket.org/acme/widgets.git/git-upload-pack',
      })
    ).resolves.toEqual({ success: false, reason: 'container_mismatch' });
  });

  it.each([
    ['workspace access token', subject],
    ['OAuth', oauthSubject],
  ])('rejects %s redemption for a different repository', async (_source, currentSubject) => {
    serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({
      success: true,
      subject: currentSubject,
    });
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'POST',
        requestUrl: 'https://bitbucket.org/acme/other.git/git-upload-pack',
      })
    ).resolves.toEqual({ success: false, reason: 'repository_mismatch' });
  });

  it('keeps legacy OAuth capabilities digest-bound after refresh', async () => {
    serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({
      success: true,
      subject: { ...subject, token: oauthSubject.token },
    });
    const capability = await issueCapability();
    const redeemParams = {
      capability,
      outboundContainerId: 'outbound-container-1',
      requestMethod: 'POST',
      requestUrl: 'https://bitbucket.org/acme/widgets.git/git-upload-pack',
    };
    serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({
      success: true,
      subject: oauthSubject,
    });

    await expect(createService().redeemBitbucketSessionCapability(redeemParams)).resolves.toEqual({
      success: true,
      headers: {
        authorization: `Basic ${Buffer.from(`x-token-auth:${oauthSubject.token}`).toString('base64')}`,
      },
    });
    serviceMocks.resolveBitbucketCapabilitySubject.mockResolvedValue({
      success: true,
      subject: { ...oauthSubject, token: 'oauth-refreshed-token' },
    });
    await expect(createService().redeemBitbucketSessionCapability(redeemParams)).resolves.toEqual({
      success: false,
      reason: 'source_unavailable',
    });
  });

  it('rejects workspace access token rotation after issue', async () => {
    const capability = await issueCapability();
    serviceMocks.resolveBitbucketCapabilitySubject
      .mockReset()
      .mockResolvedValue({ success: true, subject: { ...subject, token: 'ATCT-rotated' } });
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'POST',
        requestUrl: 'https://bitbucket.org/acme/widgets.git/git-upload-pack',
      })
    ).resolves.toEqual({ success: false, reason: 'source_unavailable' });
  });

  it.each([
    // Single-encoded traversal is caught by the raw check.
    ['https://bitbucket.org/acme/widgets.git/%2e%2e/git-upload-pack'],
    // Nested/double-encoded traversal survives the raw check and must be caught
    // by the iterative-decode recheck (mirrors the GitLab %252e%252e%252f case).
    ['https://bitbucket.org/acme/widgets.git/%252e%252e%252facme/other.git/git-upload-pack'],
    ['https://bitbucket.org/acme/widgets.git/objects/..%252f..%252fother/git-upload-pack'],
  ] as const)('rejects percent-encoded path traversal %s', async requestUrl => {
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'POST',
        requestUrl,
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_upstream_url' });
  });

  it('redeems a REST API request into a Bearer header', async () => {
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'GET',
        requestUrl: 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42',
      })
    ).resolves.toEqual({
      success: true,
      headers: { authorization: 'Bearer ATCT-runtime-token' },
    });
  });

  it('redeems a REST API sub-resource request into a Bearer header', async () => {
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'POST',
        requestUrl:
          'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42/comments',
      })
    ).resolves.toEqual({
      success: true,
      headers: { authorization: 'Bearer ATCT-runtime-token' },
    });
  });

  it.each([
    [
      'a different repository',
      'https://api.bitbucket.org/2.0/repositories/acme/other/pullrequests/42',
    ],
    [
      'a different workspace',
      'https://api.bitbucket.org/2.0/repositories/other/widgets/pullrequests/42',
    ],
    [
      'a repository name that is only a prefix of a path segment',
      'https://api.bitbucket.org/2.0/repositories/acme/widgetsextra/pullrequests/42',
    ],
  ] as const)('rejects a REST API request for %s', async (_description, requestUrl) => {
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'GET',
        requestUrl,
      })
    ).resolves.toEqual({ success: false, reason: 'repository_mismatch' });
  });

  it.each([
    ['http scheme', 'http://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42'],
    [
      'credentials in URL',
      'https://user:pass@api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42',
    ],
    ['fragment', 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42#frag'],
    [
      'path traversal',
      'https://api.bitbucket.org/2.0/repositories/acme/widgets/../other/pullrequests/42',
    ],
    ['encoded slash', 'https://api.bitbucket.org/2.0/repositories/acme%2fwidgets/pullrequests/42'],
    [
      'encoded traversal',
      'https://api.bitbucket.org/2.0/repositories/acme/widgets/%2e%2e/pullrequests/42',
    ],
  ] as const)('rejects a malformed REST API request URL (%s)', async (_description, requestUrl) => {
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'GET',
        requestUrl,
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_upstream_url' });
  });

  it.each([
    'https://evil.example/2.0/repositories/acme/widgets/pullrequests',
    'https://api.bitbucket.org:8443/2.0/repositories/acme/widgets/pullrequests',
    'https://192.0.2.1/2.0/repositories/acme/widgets/pullrequests',
  ])('rejects a REST API request to an unapproved origin: %s', async requestUrl => {
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'GET',
        requestUrl,
      })
    ).resolves.toEqual({ success: false, reason: 'upstream_origin_not_allowed' });
  });

  it('still redeems a git smart-HTTP request into Basic auth', async () => {
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'GET',
        requestUrl: 'https://bitbucket.org/acme/widgets.git/info/refs?service=git-upload-pack',
      })
    ).resolves.toEqual({
      success: true,
      headers: {
        authorization: `Basic ${Buffer.from('x-token-auth:ATCT-runtime-token').toString('base64')}`,
      },
    });
  });

  it('allows an encoded slash in a REST API query string', async () => {
    const capability = await issueCapability();
    // Mirrors bb pr current: the branch name lives in the q= filter, so a branch
    // with a slash arrives percent-encoded in the query, never in the path.
    const params = new URLSearchParams({
      q: 'source.branch.name = "feature/widgets" AND state = "OPEN"',
      pagelen: '50',
    });
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'GET',
        requestUrl: `https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests?${params.toString()}`,
      })
    ).resolves.toEqual({
      success: true,
      headers: { authorization: 'Bearer ATCT-runtime-token' },
    });
  });

  it('keeps unscoped capabilities allowed to create pull requests', async () => {
    const capability = await issueCapability();
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'POST',
        requestUrl: 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests',
      })
    ).resolves.toEqual({
      success: true,
      headers: { authorization: 'Bearer ATCT-runtime-token' },
    });
  });

  it('restricts a review-scoped capability to the bound pull request operations', async () => {
    const capability = await issueCapability({ reviewScope: { pullRequestId: 42 } });
    const allowed = [
      ['GET', 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42'],
      ['HEAD', 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42'],
      ['POST', 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42/comments'],
      [
        'PUT',
        'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42/comments/30',
      ],
      ['GET', 'https://bitbucket.org/acme/widgets.git/info/refs?service=git-upload-pack'],
      ['POST', 'https://bitbucket.org/acme/widgets.git/git-upload-pack'],
    ] as const;
    for (const [requestMethod, requestUrl] of allowed) {
      await expect(
        createService().redeemBitbucketSessionCapability({
          capability,
          outboundContainerId: 'outbound-container-1',
          requestMethod,
          requestUrl,
        })
      ).resolves.toMatchObject({ success: true });
    }
    const rejected = [
      ['POST', 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests'],
      ['POST', 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/43/comments'],
      [
        'PUT',
        'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42/comments/abc',
      ],
      ['DELETE', 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42'],
      ['GET', 'https://bitbucket.org/acme/widgets.git/info/refs?service=git-receive-pack'],
      ['POST', 'https://bitbucket.org/acme/widgets.git/git-receive-pack'],
    ] as const;
    for (const [requestMethod, requestUrl] of rejected) {
      await expect(
        createService().redeemBitbucketSessionCapability({
          capability,
          outboundContainerId: 'outbound-container-1',
          requestMethod,
          requestUrl,
        })
      ).resolves.toEqual({ success: false, reason: 'invalid_upstream_request' });
    }
  });

  it('allows review-scoped reads but rejects comment mutations without a PR id', async () => {
    const capability = await issueCapability({ reviewScope: {} });
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'GET',
        requestUrl: 'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42',
      })
    ).resolves.toMatchObject({ success: true });
    await expect(
      createService().redeemBitbucketSessionCapability({
        capability,
        outboundContainerId: 'outbound-container-1',
        requestMethod: 'POST',
        requestUrl:
          'https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42/comments',
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_upstream_request' });
  });
});

describe('GitTokenRPCEntrypoint Bitbucket runtime authorization', () => {
  it('requires an organization before invoking the reachable V1 resolver', async () => {
    serviceMocks.resolveBitbucketToken.mockReset();

    await expect(
      createService().getBitbucketToken({
        userId: 'user-1',
        workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
        repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
        repositoryUrl: 'https://bitbucket.org/acme/widgets.git',
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_request' });
    expect(serviceMocks.resolveBitbucketToken).not.toHaveBeenCalled();
  });

  it('returns only the opaque token from an integration-fenced V1 resolution', async () => {
    serviceMocks.resolveBitbucketToken.mockReset().mockResolvedValue({
      success: true,
      token: 'ATCT-runtime-token',
      integrationId: 'must-not-cross-rpc',
      credentialId: 'must-not-cross-rpc',
      credentialVersion: 7,
    });
    const params = {
      userId: 'user-1',
      orgId: '123e4567-e89b-12d3-a456-426614174030',
      workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
      repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
      repositoryUrl: 'https://bitbucket.org/acme/widgets.git',
      expectedIntegrationId: '123e4567-e89b-12d3-a456-426614174022',
    };

    await expect(createService().getBitbucketToken(params)).resolves.toEqual({
      success: true,
      token: 'ATCT-runtime-token',
    });
    expect(serviceMocks.resolveBitbucketToken).toHaveBeenCalledWith(
      expect.anything(),
      params,
      undefined,
      expect.anything()
    );
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('GitTokenRPCEntrypoint.getTokenForRepositoryId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('mints a token restricted to the repository ID without any repository name', async () => {
    serviceMocks.findInstallationForRepositoryId.mockResolvedValue({
      success: true,
      installationId: '123',
      accountLogin: 'owner',
      githubAppType: 'standard',
    });
    serviceMocks.getTokenForRepositoryIds.mockResolvedValue('id-scoped-token');
    const params = {
      repositoryId: 4242,
      userId: 'user-1',
      expectedIntegrationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    };

    await expect(createService().getTokenForRepositoryId(params)).resolves.toEqual({
      success: true,
      token: 'id-scoped-token',
      installationId: '123',
      accountLogin: 'owner',
      appType: 'standard',
    });
    expect(serviceMocks.findInstallationForRepositoryId).toHaveBeenCalledWith(params);
    expect(serviceMocks.getTokenForRepositoryIds).toHaveBeenCalledWith('123', [4242], 'standard');
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('refuses a repository ID outside the expected integration', async () => {
    serviceMocks.findInstallationForRepositoryId.mockResolvedValue({
      success: false,
      reason: 'integration_mismatch',
    });

    await expect(
      createService().getTokenForRepositoryId({
        repositoryId: 4242,
        userId: 'user-1',
        expectedIntegrationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      })
    ).resolves.toEqual({ success: false, reason: 'integration_mismatch' });
    expect(serviceMocks.getTokenForRepositoryIds).not.toHaveBeenCalled();
  });
});

describe('GitTokenRPCEntrypoint authority receipts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const receiptLine = (spy: { mock: { calls: unknown[][] } }): string | undefined =>
    spy.mock.calls
      .map(call => String(call[0]))
      .find(line => line.includes('"event":"authority_receipt"'));

  it('records an allowed repository-ID receipt without the token, the login or the repository name', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    serviceMocks.findInstallationForRepositoryId.mockResolvedValue({
      success: true,
      installationId: '123',
      accountLogin: 'private-owner',
      githubAppType: 'standard',
    });
    serviceMocks.getTokenForRepositoryIds.mockResolvedValue('ghs_private_token_value');

    await createService().getTokenForRepositoryId({
      repositoryId: 4242,
      userId: 'user-1',
      expectedIntegrationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });

    const line = receiptLine(log);
    expect(line).toBeDefined();
    const receipt = JSON.parse(line ?? '{}');
    expect(receipt).toMatchObject({
      event: 'authority_receipt',
      operation: 'getTokenForRepositoryId',
      outcome: 'allowed',
      workload: 'git-token-service',
      caller: 'worker-binding',
      repositoryId: 4242,
      permissionScope: 'repository',
    });
    expect(receipt.installationIdHash).toMatch(/^[0-9a-f]{16}$/);
    expect(receipt.installationIdHash).not.toBe('123');
    expect(receipt.durationMs).toBeGreaterThanOrEqual(0);
    expect(line).not.toContain('ghs_private_token_value');
    expect(line).not.toContain('private-owner');
  });

  it('records a denied receipt with the operation reason code', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    serviceMocks.findInstallationForRepositoryId.mockResolvedValue({
      success: false,
      reason: 'integration_mismatch',
    });

    await createService().getTokenForRepositoryId({
      repositoryId: 4242,
      userId: 'user-1',
      expectedIntegrationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });

    expect(JSON.parse(receiptLine(log) ?? '{}')).toMatchObject({
      event: 'authority_receipt',
      operation: 'getTokenForRepositoryId',
      outcome: 'denied',
      reason: 'integration_mismatch',
    });
  });

  it('records an error receipt when the operation throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    serviceMocks.assertActiveAssociationForInstallation.mockRejectedValue(
      new GitHubTokenGenerationError(403)
    );

    await expect(
      createService().getToken('123', 'standard', 'integration-1', true)
    ).rejects.toBeInstanceOf(GitHubTokenGenerationError);

    const receipt = JSON.parse(receiptLine(error) ?? '{}');
    expect(receipt).toMatchObject({
      event: 'authority_receipt',
      operation: 'getToken',
      outcome: 'error',
      workload: 'git-token-service',
    });
    expect(receipt.installationIdHash).toMatch(/^[0-9a-f]{16}$/);
    expect(receiptLine(error)).not.toContain('provider rejected the request');
  });
});

describe('GitTokenRPCEntrypoint.getRepositoryToken', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('checks the active association and mints a token restricted to the repository ID', async () => {
    serviceMocks.assertActiveAssociationForInstallation.mockResolvedValue(undefined);
    serviceMocks.getTokenForRepositoryIds.mockResolvedValue('repository-token');

    await expect(
      createService().getRepositoryToken('123', 'standard', 'integration-1', 4242)
    ).resolves.toBe('repository-token');
    expect(serviceMocks.assertActiveAssociationForInstallation).toHaveBeenCalledWith(
      '123',
      'standard',
      'integration-1'
    );
    expect(serviceMocks.getTokenForRepositoryIds).toHaveBeenCalledWith('123', [4242], 'standard');
    expect(serviceMocks.getToken).not.toHaveBeenCalled();
  });
});

describe('GitTokenRPCEntrypoint.getTokenForRepo', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('mints repository-scoped tokens after resolving an authorized installation', async () => {
    serviceMocks.findInstallationId.mockResolvedValue({
      success: true,
      installationId: '123',
      accountLogin: 'old-owner',
      githubAppType: 'lite',
    });
    serviceMocks.getTokenForRepo.mockResolvedValue('scoped-token');
    serviceMocks.getToken.mockResolvedValue('installation-wide-token');

    const result = await createService().getTokenForRepo({
      githubRepo: 'renamed-owner/repository',
      userId: 'user-1',
    });

    expect(result).toEqual({
      success: true,
      token: 'scoped-token',
      installationId: '123',
      accountLogin: 'old-owner',
      appType: 'lite',
    });
    expect(serviceMocks.getTokenForRepo).toHaveBeenCalledWith('123', 'repository', 'lite');
    expect(serviceMocks.getToken).not.toHaveBeenCalled();
  });

  it('repairs stale login metadata after a lookup miss before minting a token', async () => {
    serviceMocks.findInstallationId
      .mockResolvedValueOnce({ success: false, reason: 'no_installation_found' })
      .mockResolvedValueOnce({
        success: true,
        installationId: '123',
        accountLogin: 'renamed-owner',
        githubAppType: 'standard',
      });
    serviceMocks.findRefreshCandidates.mockResolvedValue({
      success: true,
      candidates: [
        {
          integrationId: 'integration-1',
          installationId: '123',
          accountLogin: 'old-owner',
          githubAppType: 'standard',
        },
      ],
    });
    serviceMocks.updateAccountLogin.mockResolvedValue(true);
    serviceMocks.refreshInstallationAccountLoginIfDue.mockResolvedValue('renamed-owner');
    serviceMocks.getTokenForRepo.mockResolvedValue('scoped-token');
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await createService().getTokenForRepo({
      githubRepo: 'renamed-owner/repository',
      userId: 'user-1',
    });

    expect(result).toMatchObject({ success: true, token: 'scoped-token' });
    expect(serviceMocks.updateAccountLogin).toHaveBeenCalledWith('integration-1', 'renamed-owner');
    expect(consoleLog).toHaveBeenCalledWith(
      JSON.stringify({
        message: 'Repaired GitHub installation account login after token lookup miss',
        integrationId: 'integration-1',
        installationId: '123',
        appType: 'standard',
      })
    );
    expect(JSON.stringify(consoleLog.mock.calls)).not.toContain('old-owner');
    expect(JSON.stringify(consoleLog.mock.calls)).not.toContain('renamed-owner');
    expect(serviceMocks.findInstallationId).toHaveBeenCalledTimes(2);
    expect(serviceMocks.getTokenForRepo).toHaveBeenCalledWith('123', 'repository', 'standard');
  });

  it('warns instead of reporting success when a repaired integration no longer exists', async () => {
    serviceMocks.findInstallationId.mockResolvedValue({
      success: false,
      reason: 'no_installation_found',
    });
    serviceMocks.findRefreshCandidates.mockResolvedValue({
      success: true,
      candidates: [
        {
          integrationId: 'integration-1',
          installationId: '123',
          accountLogin: 'old-owner',
          githubAppType: 'standard',
        },
      ],
    });
    serviceMocks.updateAccountLogin.mockResolvedValue(false);
    serviceMocks.refreshInstallationAccountLoginIfDue.mockResolvedValue('renamed-owner');
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await createService().getTokenForRepo({
      githubRepo: 'renamed-owner/repository',
      userId: 'user-1',
    });

    expect(result).toEqual({ success: false, reason: 'no_installation_found' });
    expect(
      consoleLog.mock.calls.filter(
        call => !String(call[0]).includes('"event":"internal_rpc_legacy_tokenless"')
      )
    ).toEqual([]);
    expect(consoleWarn).toHaveBeenCalledWith(
      JSON.stringify({
        message: 'GitHub installation login repair found no integration row to update',
        integrationId: 'integration-1',
        installationId: '123',
        appType: 'standard',
      })
    );
    expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain('old-owner');
    expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain('renamed-owner');
  });

  it('does not mint when refreshed metadata identifies a different repository owner', async () => {
    serviceMocks.findInstallationId.mockResolvedValue({
      success: false,
      reason: 'no_installation_found',
    });
    serviceMocks.findRefreshCandidates.mockResolvedValue({
      success: true,
      candidates: [
        {
          integrationId: 'integration-1',
          installationId: '123',
          accountLogin: 'old-owner',
          githubAppType: 'standard',
        },
      ],
    });
    serviceMocks.updateAccountLogin.mockResolvedValue(true);
    serviceMocks.refreshInstallationAccountLoginIfDue.mockResolvedValue('different-owner');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await createService().getTokenForRepo({
      githubRepo: 'requested-owner/repository',
      userId: 'user-1',
    });

    expect(result).toEqual({ success: false, reason: 'no_installation_found' });
    expect(serviceMocks.updateAccountLogin).toHaveBeenCalledWith(
      'integration-1',
      'different-owner'
    );
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('fails closed without metadata repair when exact owner selection is ambiguous', async () => {
    serviceMocks.findInstallationId.mockResolvedValue({
      success: false,
      reason: 'ambiguous_installation',
    });

    const result = await createService().getTokenForRepo({
      githubRepo: 'requested-owner/repository',
      userId: 'user-1',
    });

    expect(result).toEqual({ success: false, reason: 'no_installation_found' });
    expect(serviceMocks.findRefreshCandidates).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('does not mint a token for an invalid repository path', async () => {
    serviceMocks.findInstallationId.mockResolvedValue({
      success: false,
      reason: 'invalid_repo_format',
    });

    const result = await createService().getTokenForRepo({
      githubRepo: 'owner/repository/extra',
      userId: 'user-1',
    });

    expect(result).toEqual({ success: false, reason: 'invalid_repo_format' });
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('does not fall back to an installation-wide token when scoped minting fails', async () => {
    serviceMocks.findInstallationId.mockResolvedValue({
      success: true,
      installationId: '123',
      accountLogin: 'old-owner',
      githubAppType: 'standard',
    });
    serviceMocks.getTokenForRepo.mockRejectedValueOnce(new Error('repository not accessible'));

    await expect(
      createService().getTokenForRepo({ githubRepo: 'renamed-owner/repository', userId: 'user-1' })
    ).rejects.toThrow('getTokenForRepo failed');
    expect(serviceMocks.getToken).not.toHaveBeenCalled();
  });

  it('repairs stale login metadata within the expected integration fence', async () => {
    const params = {
      githubRepo: 'acme/repository',
      userId: 'user-1',
      orgId: '00000000-0000-4000-8000-000000000001',
      expectedIntegrationId: '00000000-0000-4000-8000-000000000002',
    };
    serviceMocks.findInstallationId
      .mockResolvedValueOnce({ success: false, reason: 'integration_mismatch' })
      .mockResolvedValueOnce({
        success: true,
        installationId: '123',
        accountLogin: 'acme',
        githubAppType: 'standard',
      });
    serviceMocks.findRefreshCandidates.mockResolvedValue({
      success: true,
      candidates: [
        {
          integrationId: params.expectedIntegrationId,
          installationId: '123',
          accountLogin: 'old-acme',
          githubAppType: 'standard',
        },
      ],
    });
    serviceMocks.refreshInstallationAccountLoginIfDue.mockResolvedValue('acme');
    serviceMocks.updateAccountLogin.mockResolvedValue(true);
    serviceMocks.getTokenForRepo.mockResolvedValue('scoped-token');
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(createService().getTokenForRepo(params)).resolves.toMatchObject({
      success: true,
      token: 'scoped-token',
    });
    expect(serviceMocks.findInstallationId).toHaveBeenCalledTimes(2);
    expect(serviceMocks.findRefreshCandidates).toHaveBeenCalledWith(params, 'generic');
    expect(serviceMocks.updateAccountLogin).toHaveBeenCalledWith(
      params.expectedIntegrationId,
      'acme'
    );
  });
});

describe.each([
  'getTokenForRepo',
  'getCloudAgentAuthForRepo',
  'issueGitHubSessionCapability',
] as const)('GitHub credential failures through %s', method => {
  // The same container id the other suites issue redemption with, present on
  // every GitHub credential call so each method reaches its lookup gate.
  const params = {
    githubRepo: 'acme/repo',
    userId: 'user_1',
    outboundContainerId: 'outbound-container-1',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    const installation = {
      success: true,
      installationId: '123',
      accountLogin: 'acme',
      githubAppType: 'standard',
      repoName: 'repo',
      permissions: { contents: 'write', pull_requests: 'write' },
      ownedByOrganizationId: null,
    };
    serviceMocks.findInstallationId.mockReset().mockResolvedValue(installation);
    serviceMocks.findManagedInstallationForRepo.mockReset().mockResolvedValue(installation);
    serviceMocks.findRefreshCandidates
      .mockReset()
      .mockResolvedValue({ success: true, candidates: [] });
    serviceMocks.getTokenForRepo.mockReset().mockResolvedValue('installation-token');
    serviceMocks.getRepositoryOnlyToken.mockReset().mockResolvedValue('installation-token');
  });

  it.each([
    [404, 'no_installation_found'],
    [403, 'repository_not_installed'],
    [422, 'repository_not_installed'],
  ] as const)(
    'returns the structured %s token failure without a token or capability',
    async (status, reason) => {
      const tokenMock =
        method === 'getTokenForRepo'
          ? serviceMocks.getTokenForRepo
          : serviceMocks.getRepositoryOnlyToken;
      tokenMock.mockRejectedValueOnce(
        new GitHubTokenGenerationError(
          status,
          reason,
          status === 404 ? 'installation_token_http404' : undefined
        )
      );

      await expect(createService()[method](params)).resolves.toEqual({
        success: false,
        reason,
        ...(method !== 'getTokenForRepo' && status === 404
          ? { rejectionProvenance: 'installation_token_http404' }
          : {}),
      });
      expect(tokenMock).toHaveBeenCalledOnce();
      expect(serviceMocks.getToken).not.toHaveBeenCalled();
      expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
    }
  );

  it.each([
    'no_installation_found',
    'invalid_repo_format',
    'invalid_org_id',
    'integration_mismatch',
  ] as const)('preserves the %s lookup gate before token issuance', async reason => {
    serviceMocks.findInstallationId.mockResolvedValue({ success: false, reason });
    serviceMocks.findManagedInstallationForRepo.mockResolvedValue({ success: false, reason });

    await expect(createService()[method](params)).resolves.toEqual({
      success: false,
      reason,
      ...(method !== 'getTokenForRepo' && reason === 'no_installation_found'
        ? { rejectionProvenance: 'managed_lookup_miss' }
        : {}),
    });
    expect(serviceMocks.findManagedInstallationForRepo).toHaveBeenCalledTimes(
      method === 'getTokenForRepo' ? 0 : reason === 'no_installation_found' ? 2 : 1
    );
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.getToken).not.toHaveBeenCalled();
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });

  it('does not turn a database lookup exception into a missing installation', async () => {
    serviceMocks.findInstallationId.mockRejectedValueOnce(privateQueryError());
    serviceMocks.findManagedInstallationForRepo.mockRejectedValueOnce(privateQueryError());

    await expectFixedRpcFailure(() => createService()[method](params), method);
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.getToken).not.toHaveBeenCalled();
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });

  it('retains final ambiguity without attempting login repair', async () => {
    serviceMocks.findInstallationId.mockResolvedValue({
      success: false,
      reason: 'ambiguous_installation',
    });
    serviceMocks.findManagedInstallationForRepo.mockResolvedValue({
      success: false,
      reason: 'ambiguous_installation',
    });
    await expect(createService()[method](params)).resolves.toEqual({
      success: false,
      reason: 'no_installation_found',
      ...(method !== 'getTokenForRepo'
        ? { rejectionProvenance: 'ambiguous_eligible_installations' }
        : {}),
    });
    expect(serviceMocks.findRefreshCandidates).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it.each([429, 500, undefined])(
    'leaves unclassified %s token failures as exceptions',
    async status => {
      const error = new GitHubTokenGenerationError(status);
      const tokenMock =
        method === 'getTokenForRepo'
          ? serviceMocks.getTokenForRepo
          : serviceMocks.getRepositoryOnlyToken;
      tokenMock.mockRejectedValueOnce(error);

      await expect(createService()[method](params)).rejects.toBe(error);
      expect(tokenMock).toHaveBeenCalledOnce();
      expect(serviceMocks.getToken).not.toHaveBeenCalled();
    }
  );

  it('handles an unclassified installation-token 403 for capability issuance only', async () => {
    const error = new GitHubTokenGenerationError(403);
    const tokenMock =
      method === 'getTokenForRepo'
        ? serviceMocks.getTokenForRepo
        : serviceMocks.getRepositoryOnlyToken;
    tokenMock.mockRejectedValueOnce(error);

    const result = createService()[method](params);
    if (method === 'issueGitHubSessionCapability') {
      await expect(result).resolves.toEqual({
        success: false,
        reason: 'github_installation_token_rejected',
      });
    } else {
      await expect(result).rejects.toBe(error);
    }
    expect(tokenMock).toHaveBeenCalledOnce();
    expect(serviceMocks.getToken).not.toHaveBeenCalled();
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });

  it('names an IP allow-list installation-token denial for capability issuance only', async () => {
    const error = new GitHubTokenGenerationError(403, undefined, undefined, 'ip_allow_list');
    const tokenMock =
      method === 'getTokenForRepo'
        ? serviceMocks.getTokenForRepo
        : serviceMocks.getRepositoryOnlyToken;
    tokenMock.mockRejectedValueOnce(error);

    const result = createService()[method](params);
    if (method === 'issueGitHubSessionCapability') {
      await expect(result).resolves.toEqual({
        success: false,
        reason: 'github_ip_allow_list',
      });
    } else {
      await expect(result).rejects.toBe(error);
    }
    expect(tokenMock).toHaveBeenCalledOnce();
    expect(serviceMocks.getToken).not.toHaveBeenCalled();
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });

  it('keeps a classified non-IP 403 on the generic capability rejection', async () => {
    const error = new GitHubTokenGenerationError(403, undefined, undefined, 'forbidden');
    const tokenMock =
      method === 'getTokenForRepo'
        ? serviceMocks.getTokenForRepo
        : serviceMocks.getRepositoryOnlyToken;
    tokenMock.mockRejectedValueOnce(error);

    const result = createService()[method](params);
    if (method === 'issueGitHubSessionCapability') {
      await expect(result).resolves.toEqual({
        success: false,
        reason: 'github_installation_token_rejected',
      });
    } else {
      await expect(result).rejects.toBe(error);
    }
  });
});

const outboundContainerId = 'outbound-container-1';

describe('GitTokenRPCEntrypoint GitHub session capability RPCs', () => {
  const taskScope = { scopeId: 'task-scope', taskRef: 'refs/heads/kilo/task' };
  const repository = {
    id: 101,
    node_id: 'R_fixture_a',
    name: 'repo',
    owner: { login: 'acme' },
    default_branch: 'main',
  };
  const pull = {
    node_id: 'PR_fixture',
    number: 42,
    head: { ref: 'kilo/task', repo: { id: 101 } },
    base: { repo: { id: 101 } },
  };
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === '/repos/acme/repo') return Response.json(repository);
        if (url.pathname.endsWith('/token/scoped'))
          return Response.json({
            token: 'scoped-user-token',
            installation: { repository_selection: 'selected' },
          });
        if (url.pathname === '/repos/acme/repo/branches/kilo%2Ftask')
          return Response.json({ protected: false });
        if (url.pathname === '/repos/acme/repo/rules/branches/kilo%2Ftask')
          return Response.json([]);
        if (url.pathname === '/repos/acme/repo/pulls/42') return Response.json(pull);
        if (url.pathname === '/repos/acme/repo/issues/comments/123')
          return Response.json({ issue_url: 'https://api.github.com/repos/acme/repo/issues/42' });
        throw new Error('Unexpected synthetic GitHub request');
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
      ownedByOrganizationId: null,
    });
    serviceMocks.getTokenForRepo.mockResolvedValue('installation-token');
    serviceMocks.getRepositoryOnlyToken.mockResolvedValue('installation-token');
    serviceMocks.selectUserAuthorization.mockReset().mockResolvedValue({
      selected: true,
      token: 'user-token',
      gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
    });
  });

  it.each([false, true])(
    'retains provided credentials only for legacy capabilities (task=%s)',
    async task => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        allowUserAuthorization: true,
        ...(task ? { taskScope } : {}),
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      const selection = await serviceMocks.selectUserAuthorization.mock.results.at(-1)?.value;
      if (!selection?.selected) throw new Error('Expected a selected user identity');
      serviceMocks.selectUserAuthorization.mockResolvedValue({
        ...selection,
        credentialSource: 'provided_token',
        token: 'synthetic-replacement-provided-token',
      });
      vi.mocked(fetch).mockClear();
      const result = await service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repos/acme/repo',
      });
      if (task) {
        expect(result).toEqual({ success: false, reason: 'provided_token_not_supported' });
      } else {
        expect(result).toMatchObject({
          success: true,
          source: 'user',
          authorization: 'Bearer synthetic-replacement-provided-token',
        });
      }
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it('keeps an OAuth user task issuance off the egress and on the direct transport', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      allowUserAuthorization: true,
      taskScope,
    });

    expect(issued).toMatchObject({ success: true, source: 'user' });
    expect(egressMocks.forInstallation).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(fetch)
        .mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)))
    ).toContain('https://api.github.com/repos/acme/repo');
  });

  it('keeps an OAuth user redemption and its scoped-token exchange direct', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      allowUserAuthorization: true,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    vi.mocked(fetch).mockClear();
    egressMocks.forInstallation.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repos/acme/repo',
      })
    ).resolves.toMatchObject({
      success: true,
      source: 'user',
      authorization: 'Bearer scoped-user-token',
    });
    expect(egressMocks.forInstallation).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(fetch)
        .mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)))
        .some(url => url.endsWith('/applications/synthetic-app-id/token/scoped'))
    ).toBe(true);
  });

  it('rejects a provided token for a legacy user-attachment request', async () => {
    serviceMocks.selectUserAuthorization.mockResolvedValue({
      selected: true,
      token: 'synthetic-provided-token',
      credentialSource: 'provided_token',
      gitAuthor: { name: 'octocat', email: 'octocat@example.com' },
    });
    // A stored capability from an earlier version: user source and a repository ID.
    const capability = new GitHubSessionCapabilityCodec(
      Buffer.alloc(32, 7).toString('base64')
    ).issue({
      userId: 'user_1',
      outboundContainerId,
      owner: 'acme',
      repo: 'repo',
      repositoryId: 101,
      source: 'user',
      identity: {
        installationId: '123',
        accountLogin: 'acme',
        appType: 'standard',
        gitAuthor: { name: 'octocat', email: 'octocat@example.com' },
        commitCoAuthor: {
          name: 'fixture-connect[bot]',
          email: '100000001+fixture-connect[bot]@users.noreply.github.com',
        },
      },
    });
    const service = createService({
      GITHUB_APP_SLUG: 'fixture-connect',
      GITHUB_APP_BOT_USER_ID: '100000001',
    });
    vi.mocked(fetch).mockClear();
    egressMocks.forInstallation.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability,
        outboundContainerId,
        requestMethod: 'POST',
        requestUrl: 'https://uploads.github.com/user-attachments/assets?repository_id=101',
      })
    ).resolves.toEqual({ success: false, reason: 'provided_token_not_supported' });
    expect(egressMocks.forInstallation).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('issues and redeems a repository-ID capability by that ID, even after a rename', async () => {
    serviceMocks.findInstallationForRepositoryId.mockResolvedValue({
      success: true,
      installationId: '123',
      accountLogin: 'acme',
      githubAppType: 'standard',
      permissions: { contents: 'write', pull_requests: 'write' },
    });
    serviceMocks.getRepositoryOnlyTokenForRepositoryIds.mockResolvedValue('repository-id-token');
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      expectedIntegrationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      repositoryId: 4242,
    });
    if (!issued.success) throw new Error('Expected successful issuance');

    // The repository is renamed: a lookup by its old name no longer finds it.
    serviceMocks.findManagedInstallationForRepo.mockResolvedValue({
      success: false,
      reason: 'no_installation_found',
    });
    const result = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId,
      requestMethod: 'GET',
      requestUrl: 'https://api.github.com/repos/acme/repo',
    });

    expect(result).toMatchObject({ success: true, source: 'installation' });
    expect(serviceMocks.findInstallationForRepositoryId).toHaveBeenLastCalledWith(
      expect.objectContaining({ repositoryId: 4242 })
    );
    expect(serviceMocks.getRepositoryOnlyTokenForRepositoryIds).toHaveBeenLastCalledWith(
      '123',
      [4242],
      'standard',
      {
        contents: 'write',
        pull_requests: 'write',
      }
    );
    expect(serviceMocks.findManagedInstallationForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepositoryIds).not.toHaveBeenCalled();
  });

  it('refuses a repository ID together with user authorization or a task scope', async () => {
    const service = createService();
    const base = {
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      expectedIntegrationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      repositoryId: 4242,
    };
    await expect(
      service.issueGitHubSessionCapability({ ...base, allowUserAuthorization: true })
    ).resolves.toEqual({ success: false, reason: 'capability_configuration_error' });
    await expect(service.issueGitHubSessionCapability({ ...base, taskScope })).resolves.toEqual({
      success: false,
      reason: 'capability_configuration_error',
    });
  });

  it('rejects provided credentials for task issuance and preserves legacy issuance', async () => {
    serviceMocks.selectUserAuthorization.mockResolvedValue({
      selected: true,
      credentialSource: 'provided_token',
      token: 'provided-credential',
      gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
    });
    const service = createService();
    const params = { githubRepo: 'acme/repo', userId: 'user_1', allowUserAuthorization: true };
    await expect(
      service.issueGitHubSessionCapability({ ...params, outboundContainerId, taskScope })
    ).resolves.toEqual({ success: false, reason: 'provided_token_not_supported' });
    await expect(service.getCloudAgentAuthForRepo(params)).resolves.toMatchObject({
      success: true,
      githubToken: 'provided-credential',
      source: 'user',
    });
    const legacy = await service.issueGitHubSessionCapability({ ...params, outboundContainerId });
    expect(legacy).toMatchObject({ success: true });
    if (!legacy.success) throw new Error('Expected legacy capability');
    expect(legacy.capability).toMatch(/^kgh2\./);
    await expect(
      service.redeemGitHubSessionCapability({
        capability: legacy.capability,
        outboundContainerId,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        requestContentType: 'application/json',
        requestBody: new TextEncoder().encode(
          JSON.stringify({ query: 'query { repository(owner: "acme", name: "repo") { id } }' })
        ),
      })
    ).resolves.toEqual({ success: false, reason: 'provided_token_not_supported' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['revoked', 'different-account', 'wrong-container'])(
    'preserves legacy source and container checks: %s',
    async failure => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        allowUserAuthorization: true,
      });
      if (!issued.success) throw new Error('Expected legacy issuance');
      serviceMocks.getTokenForRepo.mockClear();
      if (failure === 'revoked')
        serviceMocks.selectUserAuthorization.mockResolvedValue({
          selected: false,
          reason: 'revoked',
        });
      if (failure === 'different-account')
        serviceMocks.selectUserAuthorization.mockResolvedValue({
          selected: true,
          token: 'other-user-token',
          gitAuthor: { name: 'other', email: 'other@example.com' },
        });
      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId:
            failure === 'wrong-container' ? 'other-container' : outboundContainerId,
          requestMethod: 'POST',
          requestUrl: 'https://api.github.com/graphql',
        })
      ).resolves.toEqual({
        success: false,
        reason:
          failure === 'revoked'
            ? 'source_unavailable'
            : failure === 'different-account'
              ? 'identity_mismatch'
              : 'container_mismatch',
      });
      expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['GET', 'https://api.github.com/repos/personal-user/private/contents/file', undefined],
    ['GET', 'https://api.github.com/repos/personal-user/private/zipball/main', undefined],
    ['POST', 'https://github.com/personal-user/private.git/git-upload-pack', undefined],
    [
      'POST',
      'https://api.github.com/graphql',
      {
        query: '{repository(owner:"personal-user",name:"private"){name}}',
      },
    ],
  ] as const)(
    'does not use a connected identity for personal private reads from an org session: %s %s',
    async (requestMethod, requestUrl, body) => {
      const originalFetch = fetch;
      const probe = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (
          new URL(input instanceof Request ? input.url : input).pathname ===
          '/repos/personal-user/private'
        ) {
          return new Headers(init?.headers).has('authorization')
            ? Response.json({
                id: 999,
                node_id: 'R_personal',
                name: 'private',
                private: true,
                owner: { login: 'personal-user' },
              })
            : new Response(null, { status: 404 });
        }
        return originalFetch(input, init);
      });
      vi.stubGlobal('fetch', probe);
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        allowUserAuthorization: true,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod,
          requestUrl,
          ...(body
            ? {
                requestContentType: 'application/json',
                requestBody: new TextEncoder().encode(JSON.stringify(body)),
              }
            : {}),
        })
      ).resolves.toMatchObject({ success: false, reason: 'repository_mismatch' });
      const foreign = probe.mock.calls.filter(
        ([url]) =>
          new URL(url instanceof Request ? url.url : url).pathname ===
          '/repos/personal-user/private'
      );
      expect(foreign).toHaveLength(1);
      expect(new Headers(foreign[0][1]?.headers).has('authorization')).toBe(false);
    }
  );

  it.each([
    ['GET', 'https://api.github.com/repos/acme/repo'],
    ['POST', 'https://api.github.com/graphql'],
    ['GET', 'https://npm.pkg.github.com/@acme%2fdesign'],
  ])(
    'retains legacy installation request authorization: %s %s',
    async (requestMethod, requestUrl) => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
      });
      if (!issued.success) throw new Error('Expected legacy issuance');
      expect(issued.capability).toMatch(/^kgh2\./);
      serviceMocks.findManagedInstallationForRepo.mockClear();
      serviceMocks.getRepositoryOnlyToken.mockClear();
      serviceMocks.selectUserAuthorization.mockClear();
      vi.mocked(fetch).mockClear();
      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod,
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
      ).resolves.toMatchObject({
        success: true,
        source: 'installation',
        authorization: 'Bearer installation-token',
      });
      expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
      expect(serviceMocks.findManagedInstallationForRepo).toHaveBeenCalled();
    }
  );

  it('denies attachment uploads for an installation-only legacy capability without selecting a user authorization', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected legacy issuance');
    expect(issued).toMatchObject({ source: 'installation' });
    expect(issued.capability).toMatch(/^kgh2\./);
    serviceMocks.selectUserAuthorization.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'POST',
        requestUrl: 'https://uploads.github.com/user-attachments/assets?repository_id=101',
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_upstream_request' });
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });

  it.each([
    ['https://api.github.com/repositories/101/pulls', { success: true, source: 'installation' }],
    [
      'https://api.github.com/repositories/202/pulls',
      { success: false, reason: 'repository_mismatch' },
    ],
  ])(
    'verifies an installation numeric repository path through the GitHub egress: %s',
    async (requestUrl, expected) => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
      });
      if (!issued.success) throw new Error('Expected legacy issuance');
      expect(issued).toMatchObject({ source: 'installation' });
      const egressFetch = vi.fn(async () => Response.json({ id: 101, full_name: 'acme/repo' }));
      egressMocks.forInstallation.mockResolvedValue(egressFetch);
      vi.mocked(fetch).mockClear();

      const result = await service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl,
      });

      expect(result).toMatchObject(expected);
      expect(egressMocks.forInstallation).toHaveBeenCalledWith('123');
      expect(egressFetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/acme/repo',
        expect.objectContaining({ redirect: 'manual' })
      );
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['R_fixture_a', { success: true, source: 'installation' }],
    ['R_other_repo', { success: false, reason: 'repository_mismatch' }],
  ])(
    'verifies an installation GraphQL repository node ID through the GitHub egress: %s',
    async (repositoryNodeId, expected) => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
      });
      if (!issued.success) throw new Error('Expected legacy issuance');
      expect(issued).toMatchObject({ source: 'installation' });
      const egressFetch = vi.fn(async () => Response.json(repository));
      egressMocks.forInstallation.mockResolvedValue(egressFetch);
      vi.mocked(fetch).mockClear();

      const result = await service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        requestContentType: 'application/json',
        requestBody: new TextEncoder().encode(
          JSON.stringify({
            query: 'mutation($input: CreateRefInput!) { createRef(input: $input) { ref { id } } }',
            variables: {
              input: {
                repositoryId: repositoryNodeId,
                name: 'refs/heads/new',
                oid: 'a'.repeat(40),
              },
            },
          })
        ),
      });

      expect(result).toMatchObject(expected);
      expect(egressMocks.forInstallation).toHaveBeenCalledWith('123');
      expect(egressFetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/acme/repo',
        expect.objectContaining({ redirect: 'manual' })
      );
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it('fails closed when the installation egress cannot be resolved for a numeric repository path', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected legacy issuance');
    egressMocks.forInstallation.mockRejectedValue(new Error('egress unavailable'));
    vi.mocked(fetch).mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repositories/101/pulls',
      })
    ).resolves.toEqual({ success: false, reason: 'source_unavailable' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('issues an opaque GitHub capability while preserving non-secret attribution metadata', async () => {
    const result = await createService().issueGitHubSessionCapability({
      githubRepo: 'Acme/Repo',
      userId: 'user_1',
      outboundContainerId,
      allowUserAuthorization: true,
      taskScope,
    });

    expect(result).toMatchObject({
      success: true,
      source: 'user',
      installationId: '123',
      accountLogin: 'acme',
      appType: 'standard',
      gitAuthor: { name: 'octocat' },
    });
    if (!result.success) throw new Error('Expected successful issuance');
    expect(result.capability).toMatch(/^kgh3\./);
    expect(JSON.stringify(result)).not.toContain('user-token');
    expect(result).not.toHaveProperty('githubToken');
  });

  it('does not expose an installation token in an installation-source issuance result', async () => {
    const result = await createService().issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
    });

    expect(result).toMatchObject({ success: true, source: 'installation' });
    if (!result.success) throw new Error('Expected successful issuance');
    expect(JSON.stringify(result)).not.toContain('installation-token');
    expect(result.capability).not.toContain('installation-token');
    expect(result).not.toHaveProperty('githubToken');
    expect(result).not.toHaveProperty('token');
  });

  it('preserves an expected integration fence through capability redemption', async () => {
    const expectedIntegrationId = '00000000-0000-4000-8000-000000000002';
    const orgId = '00000000-0000-4000-8000-000000000001';
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      orgId,
      expectedIntegrationId,
      outboundContainerId,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    expect(serviceMocks.findManagedInstallationForRepo).toHaveBeenLastCalledWith({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      orgId,
      expectedIntegrationId,
      outboundContainerId,
      taskScope,
    });
    serviceMocks.findManagedInstallationForRepo.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://github.com/acme/repo.git/info/refs?service=git-upload-pack',
      })
    ).resolves.toMatchObject({ success: true });
    expect(serviceMocks.findManagedInstallationForRepo).toHaveBeenLastCalledWith({
      userId: 'user_1',
      accessPurpose: 'workflow',
      orgId,
      expectedIntegrationId,
      githubRepo: 'acme/repo',
    });
  });

  it.each([false, true])(
    'seals agent purpose and rechecks the pinned role at redemption (user auth=%s)',
    async allowUserAuthorization => {
      const service = createService();
      const expectedIntegrationId = '00000000-0000-4000-8000-000000000002';
      const issued = await service.issueGitHubSessionCapability({
        userId: 'oauth/github-actor',
        orgId: '00000000-0000-4000-8000-000000000001',
        githubRepo: 'acme/repo',
        expectedIntegrationId,
        accessPurpose: 'agent',
        outboundContainerId,
        allowUserAuthorization,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      serviceMocks.findManagedInstallationForRepo.mockResolvedValue({
        success: false,
        reason: 'integration_mismatch',
      });
      serviceMocks.findRefreshCandidates.mockResolvedValue({ success: true, candidates: [] });
      serviceMocks.getTokenForRepo.mockClear();
      serviceMocks.selectUserAuthorization.mockClear();
      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod: 'GET',
          requestUrl: 'https://api.github.com/repos/acme/repo',
        })
      ).resolves.toMatchObject({ success: false, reason: 'integration_mismatch' });
      expect(serviceMocks.findManagedInstallationForRepo).toHaveBeenLastCalledWith(
        expect.objectContaining({
          accessPurpose: 'agent',
          expectedIntegrationId,
          userId: 'oauth/github-actor',
        })
      );
      expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
      expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
    }
  );

  it('returns integration_mismatch when repair cannot restore a capability fence', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      orgId: '00000000-0000-4000-8000-000000000001',
      expectedIntegrationId: '00000000-0000-4000-8000-000000000002',
      outboundContainerId,
      allowUserAuthorization: true,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.getTokenForRepo.mockClear();
    serviceMocks.findManagedInstallationForRepo.mockClear();
    serviceMocks.findManagedInstallationForRepo.mockResolvedValue({
      success: false,
      reason: 'integration_mismatch',
    });
    serviceMocks.findRefreshCandidates.mockResolvedValue({ success: true, candidates: [] });

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://github.com/acme/repo.git/info/refs?service=git-upload-pack',
      })
    ).resolves.toEqual({ success: false, reason: 'integration_mismatch' });
    expect(serviceMocks.findManagedInstallationForRepo).toHaveBeenCalledTimes(2);
    expect(serviceMocks.findRefreshCandidates).toHaveBeenCalledWith(
      {
        userId: 'user_1',
        accessPurpose: 'workflow',
        orgId: '00000000-0000-4000-8000-000000000001',
        expectedIntegrationId: '00000000-0000-4000-8000-000000000002',
        githubRepo: 'acme/repo',
      },
      'managed'
    );
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('returns a sanitized declared failure when capability key configuration is invalid', async () => {
    const service = withCloudAgentRpcTokens(
      new GitTokenRPCEntrypoint(rpcContext, {
        ...RPC_TEST_STS_ENV,
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        GITHUB_APP_SLUG: 'kiloconnect',
        GITHUB_APP_BOT_USER_ID: '240665456',
        STS: testSts({ SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: 'not-a-valid-key' }),
      } as unknown as CloudflareEnv)
    );

    await expect(
      service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        taskScope,
      })
    ).resolves.toEqual({ success: false, reason: 'capability_configuration_error' });
  });

  it('does not redeem a capability from another outbound container or resolve authorization', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findManagedInstallationForRepo.mockClear();
    serviceMocks.getTokenForRepo.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId: 'another-outbound-container',
        requestMethod: 'GET',
        requestUrl: 'https://github.com/acme/repo.git/info/refs?service=git-upload-pack',
      })
    ).resolves.toEqual({ success: false, reason: 'container_mismatch' });
    expect(serviceMocks.findManagedInstallationForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('does not redeem a bound capability without an outbound container or resolve authorization', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findManagedInstallationForRepo.mockClear();
    serviceMocks.getTokenForRepo.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        requestMethod: 'GET',
        requestUrl: 'https://github.com/acme/repo.git/info/refs?service=git-upload-pack',
      } as RedeemGitHubSessionCapabilityParams)
    ).resolves.toEqual({ success: false, reason: 'container_mismatch' });
    expect(serviceMocks.findManagedInstallationForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('rejects issuance without a container binding before any credential lookup', async () => {
    const service = createService();
    // A pre-tightening caller sends the wire shape without the container id.
    const legacyParams = { githubRepo: 'acme/repo', userId: 'user_1' };

    await expect(
      service.issueGitHubSessionCapability(legacyParams as IssueGitHubSessionCapabilityParams)
    ).resolves.toEqual({ success: false, reason: 'capability_configuration_error' });
    expect(serviceMocks.findManagedInstallationForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();

    await expect(
      service.issueGitHubSessionCapability({ ...legacyParams, outboundContainerId: '' })
    ).resolves.toEqual({ success: false, reason: 'capability_configuration_error' });
    expect(serviceMocks.findManagedInstallationForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('rejects a legacy unbound capability before any credential lookup', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findManagedInstallationForRepo.mockClear();
    serviceMocks.getTokenForRepo.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: `kgh1.${issued.capability.slice('kgh2.'.length)}`,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repos/acme/repo/pulls/42',
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_capability' });
    expect(serviceMocks.findManagedInstallationForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('rejects tampered capabilities before resolving any upstream authorization', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findManagedInstallationForRepo.mockClear();
    serviceMocks.getTokenForRepo.mockClear();

    const changedOffset = issued.capability.lastIndexOf('.') + 4;
    const changedCharacter = issued.capability[changedOffset] === 'A' ? 'B' : 'A';
    const tamperedCapability = `${issued.capability.slice(0, changedOffset)}${changedCharacter}${issued.capability.slice(changedOffset + 1)}`;
    await expect(
      service.redeemGitHubSessionCapability({
        capability: tamperedCapability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://github.com/acme/repo.git/info/refs?service=git-upload-pack',
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_capability' });
    expect(serviceMocks.findManagedInstallationForRepo).not.toHaveBeenCalled();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', 'https://github.com/Acme/Repo.git/info/refs?service=git-upload-pack'],
    ['GET', 'https://github.com/acme/repo.git/info/refs?service=git-receive-pack'],
    ['POST', 'https://github.com/acme/repo.git/git-upload-pack'],
    ['POST', 'https://github.com/acme/repo.git/git-receive-pack'],
  ] as const)(
    'redeems an installation-pinned capability for %s Git URL %s',
    async (requestMethod, requestUrl) => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'Acme/Repo',
        userId: 'user_1',
        outboundContainerId,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      serviceMocks.getRepositoryOnlyToken.mockClear();

      const redemption = await service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod,
        requestUrl,
        ...(requestUrl.endsWith('/git-receive-pack')
          ? {
              requestContentType: 'application/x-git-receive-pack-request',
              requestBody: new TextEncoder().encode('synthetic git push'),
            }
          : {}),
      });

      expect(redemption).toEqual({
        success: true,
        authorization: `Basic ${Buffer.from('x-access-token:installation-token').toString('base64')}`,
        installationId: '123',
        source: 'installation',
        appType: 'standard',
      });
      expect(redemption).not.toHaveProperty('githubToken');
      expect(redemption).not.toHaveProperty('token');
      expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
      expect(serviceMocks.getRepositoryOnlyToken).toHaveBeenCalledOnce();
    }
  );

  it('returns a sanitized failure when installation token generation fails during redemption', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.getRepositoryOnlyToken.mockRejectedValueOnce(
      new Error('provider rejected installation token: raw-provider-detail')
    );

    const redemption = await service.redeemGitHubSessionCapability({
      capability: issued.capability,
      outboundContainerId,
      requestMethod: 'GET',
      requestUrl: 'https://github.com/acme/repo.git/info/refs?service=git-upload-pack',
    });

    expect(redemption).toEqual({ success: false, reason: 'source_unavailable' });
    expect(JSON.stringify(redemption)).not.toContain('raw-provider-detail');
    expect(JSON.stringify(redemption)).not.toContain('provider rejected');
  });

  it.each([false, true])(
    'denies attachment uploads for task capabilities (user auth=%s)',
    async allowUserAuthorization => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        allowUserAuthorization,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected task issuance');
      serviceMocks.getTokenForRepo.mockClear();
      serviceMocks.selectUserAuthorization.mockClear();
      vi.mocked(fetch).mockClear();
      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod: 'POST',
          requestUrl: 'https://uploads.github.com/user-attachments/assets?repository_id=101',
        })
      ).resolves.toEqual({ success: false, reason: 'upstream_host_not_allowed' });
      expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
      expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['POST', 'https://api.github.com/repos/acme/repo/issues/42/comments'],
    ['PATCH', 'https://api.github.com/repos/acme/repo/issues/comments/123'],
  ] as const)(
    'redeems a user-pinned capability for review API request %s %s',
    async (requestMethod, requestUrl) => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        allowUserAuthorization: true,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      serviceMocks.selectUserAuthorization.mockClear();
      serviceMocks.selectUserAuthorization.mockResolvedValueOnce({
        selected: true,
        token: 'refreshed-user-token',
        gitAuthor: { name: 'octocat', email: '1+octocat@users.noreply.github.com' },
      });

      const redemption = await service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod,
        requestUrl,
        requestContentType: 'application/json',
        requestBody: new TextEncoder().encode(JSON.stringify({ body: 'Synthetic comment' })),
      });

      expect(redemption).toEqual({
        success: true,
        authorization: 'Bearer scoped-user-token',
        installationId: '123',
        source: 'user',
        appType: 'standard',
      });
      expect(redemption).not.toHaveProperty('githubToken');
      expect(redemption).not.toHaveProperty('token');
      expect(serviceMocks.selectUserAuthorization).toHaveBeenCalledOnce();
    }
  );

  it('redeems a user-pinned capability for its pull-request REST diff endpoint', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      allowUserAuthorization: true,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.selectUserAuthorization.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repos/acme/repo/pulls/42',
      })
    ).resolves.toEqual({
      success: true,
      authorization: 'Bearer scoped-user-token',
      installationId: '123',
      source: 'user',
      appType: 'standard',
    });
    expect(serviceMocks.selectUserAuthorization).toHaveBeenCalledOnce();
  });

  it.each(['batch', 'upload', 'locks-verify'])(
    'keeps container binding without adding branch restrictions for LFS %s redemption',
    async operation => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        allowUserAuthorization: true,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      const object = { oid: 'a'.repeat(64), size: 17 };
      const prefix = 'https://github.com/acme/repo.git/info/lfs';
      const ref = { name: taskScope.taskRef };
      const request = {
        capability: issued.capability,
        outboundContainerId,
        requestMethod: operation === 'upload' ? 'PUT' : 'POST',
        requestUrl:
          operation === 'upload'
            ? `${prefix}/kilo-upload/${object.oid}?${new URLSearchParams({ size: '17', ref: ref.name }).toString()}`
            : `${prefix}/${operation === 'batch' ? 'objects/batch' : 'locks/verify'}`,
        requestContentType: operation === 'upload' ? 'text/plain' : 'application/vnd.git-lfs+json',
        ...(operation === 'upload'
          ? {}
          : {
              requestBody: new TextEncoder().encode(
                JSON.stringify(
                  operation === 'batch' ? { operation: 'upload', ref, objects: [object] } : { ref }
                )
              ),
            }),
      };
      await expect(service.redeemGitHubSessionCapability(request)).resolves.toMatchObject({
        success: true,
      });
      await expect(
        service.redeemGitHubSessionCapability({ ...request, outboundContainerId: 'other' })
      ).resolves.toEqual({ success: false, reason: 'container_mismatch' });
      const originalFetch = fetch;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string, init?: RequestInit) => {
          if (new URL(input).pathname === '/repos/acme/repo/branches/kilo%2Ftask')
            return Response.json({ protected: true });
          return originalFetch(input, init);
        })
      );
      await expect(service.redeemGitHubSessionCapability(request)).resolves.toMatchObject({
        success: true,
      });
    }
  );

  it.each([
    ['POST', 'https://api.github.com/graphql'],
    ['GET', 'https://api.github.com/user/repos'],
    ['DELETE', 'https://api.github.com/repos/acme/other/issues/42/comments/1'],
    ['GET', 'https://npm.pkg.github.com/@acme%2fdesign'],
    ['GET', 'https://npm.pkg.github.com/download/@acme/design/1.0.0/package.tgz'],
    ['POST', 'https://uploads.github.com/repos/acme/other/releases/1/assets?name=asset.zip'],
  ] as const)(
    'denies a selected-user capability for unscoped GitHub request %s %s',
    async (requestMethod, requestUrl) => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        allowUserAuthorization: true,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      expect(issued.source).toBe('user');
      serviceMocks.selectUserAuthorization.mockClear();

      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod,
          requestUrl,
        })
      ).resolves.toMatchObject({ success: false });
      expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
    }
  );

  const taskGraphqlRequest = {
    requestContentType: 'application/json',
    requestBody: new TextEncoder().encode(
      JSON.stringify({ query: '{repository(owner:"acme",name:"repo"){name}}' })
    ),
  };

  it('redeems GraphQL for a selected-user capability with the user token', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      allowUserAuthorization: true,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    expect(issued.source).toBe('user');
    serviceMocks.selectUserAuthorization.mockClear();
    serviceMocks.getTokenForRepo.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        ...taskGraphqlRequest,
      })
    ).resolves.toEqual({
      success: true,
      authorization: 'Bearer scoped-user-token',
      installationId: '123',
      source: 'user',
      appType: 'standard',
    });
    expect(serviceMocks.selectUserAuthorization).toHaveBeenCalledOnce();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('redeems GraphQL for an installation-source capability with the installation token', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    expect(issued.source).toBe('installation');
    serviceMocks.selectUserAuthorization.mockClear();
    serviceMocks.getRepositoryOnlyToken.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        ...taskGraphqlRequest,
      })
    ).resolves.toEqual({
      success: true,
      authorization: 'Bearer installation-token',
      installationId: '123',
      source: 'installation',
      appType: 'standard',
    });
    expect(serviceMocks.getRepositoryOnlyToken).toHaveBeenCalledOnce();
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });

  it('refuses GraphQL for a selected-user capability whose pin no longer resolves', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      allowUserAuthorization: true,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.selectUserAuthorization.mockClear();
    serviceMocks.selectUserAuthorization.mockResolvedValueOnce({
      selected: false,
      reason: 'no_user_authorization',
    });
    serviceMocks.getTokenForRepo.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        ...taskGraphqlRequest,
      })
    ).resolves.toEqual({ success: false, reason: 'source_unavailable' });
    expect(serviceMocks.selectUserAuthorization).toHaveBeenCalledOnce();
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('refuses GraphQL for a selected-user capability when the installation integration no longer matches', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      allowUserAuthorization: true,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findManagedInstallationForRepo.mockResolvedValueOnce({
      success: false,
      reason: 'integration_mismatch',
    });
    serviceMocks.findRefreshCandidates.mockResolvedValueOnce({ success: true, candidates: [] });
    serviceMocks.getTokenForRepo.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/graphql',
        ...taskGraphqlRequest,
      })
    ).resolves.toEqual({ success: false, reason: 'integration_mismatch' });
    expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
  });

  it('forwards a Git request for another repository anonymously', async () => {
    const originalFetch = fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) =>
        new URL(input).pathname === '/repos/foreign/public'
          ? Response.json({
              id: 202,
              node_id: 'R_public',
              name: 'public',
              owner: { login: 'foreign' },
              private: false,
            })
          : originalFetch(input, init)
      )
    );
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.selectUserAuthorization.mockClear();
    serviceMocks.getRepositoryOnlyToken.mockClear();

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://github.com/foreign/public.git/info/refs?service=git-upload-pack',
      })
    ).resolves.toEqual({
      success: true,
      authorization: null,
      installationId: '123',
      source: 'installation',
      appType: 'standard',
    });
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
    expect(serviceMocks.getRepositoryOnlyToken).toHaveBeenCalledOnce();
  });

  it.each([
    ['GET', 'https://api.github.com/user/repos', 'repository_mismatch'],
    [
      'DELETE',
      'https://api.github.com/repos/acme/other/issues/42/comments/1',
      'operation_not_allowed',
    ],
    [
      'POST',
      'https://uploads.github.com/repos/acme/other/releases/1/assets?name=asset.zip',
      'upstream_host_not_allowed',
    ],
    ['GET', 'https://npm.pkg.github.com/@other%2fdesign', 'upstream_host_not_allowed'],
    ['OPTIONS', 'https://api.github.com/repos/acme/repo/pulls/42', 'operation_not_allowed'],
    ['GET', 'https://github.com/acme/repo2/archive/main.tar.gz', 'repository_mismatch'],
    ['GET', 'https://github.com/acme/other/issues', 'repository_mismatch'],
  ] as const)(
    'applies the task policy to selected-user request %s %s',
    async (requestMethod, requestUrl, reason) => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        allowUserAuthorization: true,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      expect(issued.source).toBe('user');
      serviceMocks.selectUserAuthorization.mockClear();

      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod,
          requestUrl,
        })
      ).resolves.toEqual({ success: false, reason });
      expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'GET',
      'http://github.com/acme/repo.git/info/refs?service=git-upload-pack',
      'invalid_upstream_url',
    ],
    [
      'GET',
      'https://attacker@github.com/acme/repo.git/info/refs?service=git-upload-pack',
      'invalid_upstream_url',
    ],
    [
      'GET',
      'https://github.com.evil.example/acme/repo.git/info/refs?service=git-upload-pack',
      'upstream_host_not_allowed',
    ],
    [
      'GET',
      'https://gitlab.com/acme/repo.git/info/refs?service=git-upload-pack',
      'upstream_host_not_allowed',
    ],
    ['GET', 'https://api.github.com:8443/user/repos', 'upstream_host_not_allowed'],
    ['GET', 'https://192.0.2.1/acme/repo.git/info/refs', 'upstream_host_not_allowed'],
    ['GET', 'https://api.github.com/user/repos#fragment', 'invalid_upstream_url'],
    ['GET', 'http://npm.pkg.github.com/@acme%2fdesign', 'invalid_upstream_url'],
    ['GET', 'https://attacker@npm.pkg.github.com/@acme%2fdesign', 'invalid_upstream_url'],
    ['GET', 'https://npm.pkg.github.com/@acme%2fdesign#fragment', 'invalid_upstream_url'],
    ['GET', 'https://npm.pkg.github.com:8443/@acme%2fdesign', 'upstream_host_not_allowed'],
    ['GET', 'https://npm.pkg.github.com.evil.example/@acme%2fdesign', 'upstream_host_not_allowed'],
  ] as const)(
    'rejects unsafe upstream request %s %s without forwarding authorization',
    async (requestMethod, requestUrl, reason) => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      serviceMocks.getTokenForRepo.mockClear();

      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod,
          requestUrl,
        })
      ).resolves.toEqual({ success: false, reason });
      expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'GET',
      'http://github.com/acme/repo.git/info/refs?service=git-upload-pack',
      'invalid_upstream_url',
    ],
    [
      'GET',
      'https://attacker@github.com/acme/repo.git/info/refs?service=git-upload-pack',
      'invalid_upstream_url',
    ],
    ['GET', 'https://api.github.com/repos/acme/repo#fragment', 'invalid_upstream_url'],
    ['GET', 'https://api.github.com/repos/acme/repo/%252e%252e/other', 'invalid_upstream_url'],
    ['GET', 'https://github.com/acme/repo.git/info%5Crefs', 'invalid_upstream_url'],
    ['GET', 'https://api.github.com:8443/repos/acme/repo', 'upstream_host_not_allowed'],
    ['GET', 'https://github.com.evil.example/acme/repo.git/info/refs', 'upstream_host_not_allowed'],
  ] as const)(
    'rejects unsafe upstream request %s %s for a task capability',
    async (requestMethod, requestUrl, reason) => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      serviceMocks.getTokenForRepositoryIds.mockClear();

      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod,
          requestUrl,
        })
      ).resolves.toEqual({ success: false, reason });
      expect(serviceMocks.getTokenForRepositoryIds).not.toHaveBeenCalled();
    }
  );

  it.each([
    'https://github.com.evil.example/graphql',
    'https://npm.pkg.github.com.evil.example/@acme%2fdesign',
  ])(
    'rejects unsafe selected-user destination %s before resolving authorization',
    async requestUrl => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        allowUserAuthorization: true,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      expect(issued.source).toBe('user');
      serviceMocks.selectUserAuthorization.mockClear();

      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod: 'POST',
          requestUrl,
        })
      ).resolves.toEqual({ success: false, reason: 'upstream_host_not_allowed' });
      expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
    }
  );

  it('issues a task-scoped bot capability when initial personal authorization is missing', async () => {
    serviceMocks.selectUserAuthorization.mockResolvedValueOnce({
      selected: false,
      reason: 'no_user_authorization',
    });
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      allowUserAuthorization: true,
      taskScope,
    });
    expect(issued).toMatchObject({
      success: true,
      source: 'installation',
      fallbackReason: 'no_user_authorization',
      taskGrant: { repository: { id: 101, owner: 'acme', name: 'repo' } },
    });
    if (!issued.success) throw new Error('Expected scoped bot issuance');
    expect(issued.capability).toMatch(/^kgh3\./);
    serviceMocks.selectUserAuthorization.mockClear();
    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/repos/acme/repo/issues',
        requestContentType: 'application/json',
        requestBody: new TextEncoder().encode('{"title":"Issue"}'),
      })
    ).resolves.toMatchObject({ success: true, source: 'installation' });
    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'POST',
        requestUrl: 'https://api.github.com/repos/acme/other/issues',
        requestContentType: 'application/json',
        requestBody: new TextEncoder().encode('{"title":"Issue"}'),
      })
    ).resolves.toEqual({ success: false, reason: 'repository_mismatch' });
    expect(serviceMocks.selectUserAuthorization).not.toHaveBeenCalled();
  });

  it.each(['no_user_authorization', 'revoked', 'refresh_failed'])(
    'rejects user-source redemption without bot fallback after %s',
    async reason => {
      const service = createService();
      const issued = await service.issueGitHubSessionCapability({
        githubRepo: 'acme/repo',
        userId: 'user_1',
        outboundContainerId,
        allowUserAuthorization: true,
        taskScope,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      serviceMocks.selectUserAuthorization.mockResolvedValueOnce({
        selected: false,
        reason,
      });
      serviceMocks.getTokenForRepo.mockClear();

      await expect(
        service.redeemGitHubSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod: 'GET',
          requestUrl: 'https://api.github.com/repos/acme/repo/pulls/42',
        })
      ).resolves.toEqual({ success: false, reason: 'source_unavailable' });
      expect(serviceMocks.getTokenForRepo).not.toHaveBeenCalled();
    }
  );

  it('rejects a user capability if selected attribution identity changes before redemption', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      allowUserAuthorization: true,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.selectUserAuthorization.mockResolvedValueOnce({
      selected: true,
      token: 'refreshed-other-user-token',
      gitAuthor: { name: 'another-user', email: '2+another-user@users.noreply.github.com' },
    });

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://api.github.com/repos/acme/repo/pulls/42',
      })
    ).resolves.toEqual({ success: false, reason: 'identity_mismatch' });
  });

  it('rejects an installation capability if the resolved installation identity changes', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findManagedInstallationForRepo.mockResolvedValueOnce({
      success: true,
      installationId: '456',
      accountLogin: 'acme',
      githubAppType: 'standard',
      repoName: 'repo',
      permissions: { contents: 'write', pull_requests: 'write' },
    });

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://github.com/acme/repo.git/info/refs?service=git-upload-pack',
      })
    ).resolves.toEqual({ success: false, reason: 'identity_mismatch' });
  });

  it('requires the outbound handler to redeem redirected requests again before forwarding auth', async () => {
    const service = createService();
    const issued = await service.issueGitHubSessionCapability({
      githubRepo: 'acme/repo',
      userId: 'user_1',
      outboundContainerId,
      taskScope,
    });
    if (!issued.success) throw new Error('Expected successful issuance');

    await expect(
      service.redeemGitHubSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://redirect.example.com/acme/repo.git/info/refs?service=git-upload-pack',
      })
    ).resolves.toEqual({ success: false, reason: 'upstream_host_not_allowed' });
  });
});

describe('GitTokenRPCEntrypoint GitLab session capability RPCs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    serviceMocks.findGitLabIntegration.mockResolvedValue({
      success: true,
      integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
      integrationType: 'oauth',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: {
        access_token: 'gitlab-oauth-token',
        auth_type: 'oauth',
      },
    });
    serviceMocks.getGitLabToken.mockResolvedValue({
      success: true,
      token: 'gitlab-oauth-token',
      instanceUrl: 'https://gitlab.com',
    });
  });

  it.each([
    ['https://gitlab.com/acme/widgets.git', 'https://gitlab.com', 'gitlab.com', 'acme/widgets'],
    [
      'https://gitlab.example.com/acme/platform/widgets.git',
      'https://gitlab.example.com',
      'gitlab.example.com',
      'acme/platform/widgets',
    ],
  ])(
    'issues an opaque GitLab capability for %s',
    async (gitUrl, instanceUrl, instanceHost, projectPath) => {
      serviceMocks.findGitLabIntegration.mockResolvedValueOnce({
        success: true,
        integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
        integrationType: 'oauth',
        accountId: '42',
        accountLogin: 'octocat',
        metadata: {
          access_token: 'gitlab-oauth-token',
          auth_type: 'oauth',
          ...(instanceUrl !== 'https://gitlab.com' ? { gitlab_instance_url: instanceUrl } : {}),
        },
      });
      serviceMocks.getGitLabToken.mockResolvedValueOnce({
        success: true,
        token: 'gitlab-oauth-token',
        instanceUrl,
      });

      const result = await createService().issueGitLabSessionCapability({
        gitUrl,
        userId: 'user_1',
        outboundContainerId,
      });

      expect(result).toMatchObject({
        success: true,
        instanceOrigin: instanceUrl,
        instanceHost,
        projectPath,
        integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
        authType: 'oauth',
        identity: { accountId: '42', accountLogin: 'octocat' },
      });
      if (!result.success) throw new Error('Expected successful issuance');
      expect(result.capability).toMatch(/^kgl2\./);
      expect(JSON.stringify(result)).not.toContain('gitlab-oauth-token');
      expect(result).not.toHaveProperty('token');
    }
  );

  it('reports a missing GitLab integration identity distinctly from a missing token', async () => {
    serviceMocks.findGitLabIntegration.mockResolvedValue({
      success: true,
      integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
      integrationType: 'oauth',
      accountId: null,
      accountLogin: null,
      metadata: {
        access_token: 'gitlab-oauth-token',
        auth_type: 'oauth',
      },
    });

    await expect(
      createService().issueGitLabSessionCapability({
        gitUrl: 'https://gitlab.com/acme/widgets.git',
        userId: 'user_1',
        outboundContainerId,
      })
    ).resolves.toEqual({ success: false, reason: 'integration_identity_missing' });
  });

  it('does not redeem a capability from another outbound container or resolve its source', async () => {
    const service = createService();
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findGitLabIntegration.mockClear();
    serviceMocks.getGitLabToken.mockClear();

    await expect(
      service.redeemGitLabSessionCapability({
        capability: issued.capability,
        outboundContainerId: 'another-outbound-container',
        requestMethod: 'GET',
        requestUrl: 'https://gitlab.com/api/v4/projects',
      })
    ).resolves.toEqual({ success: false, reason: 'container_mismatch' });
    expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
    expect(serviceMocks.getGitLabToken).not.toHaveBeenCalled();
  });

  it('does not redeem a bound capability without an outbound container or resolve its source', async () => {
    const service = createService();
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findGitLabIntegration.mockClear();
    serviceMocks.getGitLabToken.mockClear();

    await expect(
      service.redeemGitLabSessionCapability({
        capability: issued.capability,
        requestMethod: 'GET',
        requestUrl: 'https://gitlab.com/api/v4/projects',
      } as RedeemGitLabSessionCapabilityParams)
    ).resolves.toEqual({ success: false, reason: 'container_mismatch' });
    expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
    expect(serviceMocks.getGitLabToken).not.toHaveBeenCalled();
  });

  it('keeps OAuth capabilities valid across refresh and rejects credential replacement', async () => {
    const getCredential = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'available',
        token: 'issued-encrypted-token',
        instanceUrl: 'https://gitlab.com',
        integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
        glabIsOAuth2: true,
        credentialId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145d',
        credentialVersion: 4,
        source: { type: 'integration' },
      })
      .mockResolvedValueOnce({
        status: 'available',
        token: 'refreshed-same-generation-token',
        instanceUrl: 'https://gitlab.com',
        integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
        glabIsOAuth2: true,
        credentialId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145d',
        credentialVersion: 3,
        source: { type: 'integration' },
      })
      .mockResolvedValueOnce({
        status: 'available',
        token: 'rotated-encrypted-token',
        instanceUrl: 'https://gitlab.com',
        integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
        glabIsOAuth2: true,
        credentialId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145e',
        credentialVersion: 1,
        source: { type: 'integration' },
      });
    const service = createService();
    Object.assign(service, {
      gitlabCredentialResolver: {
        resolveCredential: getCredential,
        hasProjectCredentialCandidates: vi.fn().mockResolvedValue(false),
      },
    });
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected successful issuance');

    const redemption = {
      capability: issued.capability,
      outboundContainerId,
      requestMethod: 'GET',
      requestUrl: 'https://gitlab.com/api/v4/projects/acme%2Fwidgets/issues',
    };
    await expect(service.redeemGitLabSessionCapability(redemption)).resolves.toEqual({
      success: true,
      headers: { authorization: 'Bearer refreshed-same-generation-token' },
    });
    await expect(
      service.redeemGitLabSessionCapability({
        ...redemption,
      })
    ).resolves.toEqual({ success: false, reason: 'source_unavailable' });
    expect(serviceMocks.getGitLabToken).not.toHaveBeenCalled();
  });

  it('rejects GitLab issuance without a container binding before any credential lookup', async () => {
    const service = createService();
    await expect(
      service.issueGitLabSessionCapability({
        gitUrl: 'https://gitlab.com/acme/widgets.git',
        userId: 'user_1',
      } as IssueGitLabSessionCapabilityParams)
    ).resolves.toEqual({ success: false, reason: 'capability_configuration_error' });
    expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
    expect(serviceMocks.getGitLabToken).not.toHaveBeenCalled();

    await expect(
      service.issueGitLabSessionCapability({
        gitUrl: 'https://gitlab.com/acme/widgets.git',
        userId: 'user_1',
        outboundContainerId: '',
      })
    ).resolves.toEqual({ success: false, reason: 'capability_configuration_error' });
    expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
    expect(serviceMocks.getGitLabToken).not.toHaveBeenCalled();
  });

  it('rejects a legacy unbound GitLab capability before any credential lookup', async () => {
    const service = createService();
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findGitLabIntegration.mockClear();
    serviceMocks.getGitLabToken.mockClear();

    await expect(
      service.redeemGitLabSessionCapability({
        capability: `kgl1.${issued.capability.slice('kgl2.'.length)}`,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/42/changes',
      })
    ).resolves.toEqual({ success: false, reason: 'invalid_capability' });
    expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
    expect(serviceMocks.getGitLabToken).not.toHaveBeenCalled();
  });

  it('issues an opaque project-source capability from a GitLab project response without exposing its token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          id: 42,
          name: 'widgets',
          path_with_namespace: 'acme/widgets',
          web_url: 'https://gitlab.com/acme/widgets',
        })
      )
    );
    serviceMocks.findAuthorizedGitLabIntegrations.mockResolvedValueOnce({
      success: true,
      integrations: [
        {
          integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
          metadata: {
            access_token: 'gitlab-oauth-token',
            auth_type: 'oauth',
            project_tokens: { '42': { token: 'project-access-token' } },
          },
        },
      ],
    });
    serviceMocks.findGitLabIntegration.mockResolvedValue({
      success: true,
      integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
      integrationType: 'oauth',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: {
        access_token: 'gitlab-oauth-token',
        auth_type: 'oauth',
        project_tokens: { '42': { token: 'project-access-token' } },
      },
    });
    serviceMocks.hasGitLabProjectCredentialCandidates.mockResolvedValueOnce(true);

    const result = await createService().issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
      createdOnPlatform: 'code-review',
    });

    expect(result).toMatchObject({
      success: true,
      source: {
        type: 'project',
        projectId: 42,
        tokenDigest: 'f30b0bf364d41460c0119e521d2af8ae7eeacca9745981678d58b07b13c94edf',
      },
      glabIsOAuth2: false,
    });
    if (!result.success) throw new Error('Expected successful issuance');
    expect(result.capability).toMatch(/^kgl2\./);
    expect(JSON.stringify(result)).not.toContain('project-access-token');
    expect(result).not.toHaveProperty('token');
  });

  it.each([
    [
      'GET',
      'https://gitlab.com/api/v4/projects/42/merge_requests/42/changes',
      {
        'PRIVATE-TOKEN': 'project-access-token',
      },
      null,
    ],
    [
      'GET',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/approval_rules',
      {
        'PRIVATE-TOKEN': 'project-access-token',
      },
      null,
    ],
    [
      'POST',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests',
      {
        'PRIVATE-TOKEN': 'project-access-token',
      },
      null,
    ],
    [
      'POST',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/7/discussions',
      {
        'PRIVATE-TOKEN': 'project-access-token',
      },
      null,
    ],
    [
      'DELETE',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/repository/branches/feature',
      {
        'PRIVATE-TOKEN': 'project-access-token',
      },
      null,
    ],
    [
      'GET',
      'https://gitlab.com/acme/widgets.git/info/refs?service=git-upload-pack',
      {
        authorization: `Basic ${Buffer.from('oauth2:project-access-token').toString('base64')}`,
      },
      null,
    ],
    ['POST', 'https://gitlab.com/api/graphql', null, 'invalid_upstream_request'],
    [
      'DELETE',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets',
      null,
      'invalid_upstream_request',
    ],
    ['PUT', 'https://gitlab.com/api/v4/projects/42', null, 'invalid_upstream_request'],
    [
      'POST',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/access_tokens',
      null,
      'invalid_upstream_request',
    ],
    [
      'GET',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/variables',
      null,
      'invalid_upstream_request',
    ],
    [
      'POST',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/hooks',
      null,
      'invalid_upstream_request',
    ],
    ['GET', 'https://gitlab.com/api/v4/user', null, 'invalid_upstream_request'],
    ['GET', 'https://gitlab.com/api/v4/projects', null, 'invalid_upstream_request'],
    ['GET', 'https://gitlab.com/api/v4/projects/acme%2Fother/issues', null, 'repository_mismatch'],
    ['GET', 'https://gitlab.com/api/v4/projects/99/issues', null, 'repository_mismatch'],
    [
      'GET',
      'https://gitlab.com/other/project.git/info/refs?service=git-upload-pack',
      null,
      'repository_mismatch',
    ],
  ] as const)(
    'applies project credential request policy for %s %s',
    async (requestMethod, requestUrl, headers, reason) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ id: 42 })));
      const projectIntegration = {
        success: true as const,
        integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
        integrationType: 'oauth',
        accountId: '42',
        accountLogin: 'octocat',
        metadata: {
          access_token: 'gitlab-oauth-token',
          auth_type: 'oauth' as const,
          project_tokens: { '42': { token: 'project-access-token' } },
        },
      };
      serviceMocks.findAuthorizedGitLabIntegrations.mockResolvedValueOnce({
        success: true,
        integrations: [projectIntegration],
      });
      serviceMocks.findGitLabIntegration.mockResolvedValue(projectIntegration);
      serviceMocks.hasGitLabProjectCredentialCandidates.mockResolvedValueOnce(true);
      const service = createService();
      const issued = await service.issueGitLabSessionCapability({
        gitUrl: 'https://gitlab.com/acme/widgets.git',
        userId: 'user_1',
        outboundContainerId,
        createdOnPlatform: 'code-review',
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      serviceMocks.getGitLabToken.mockClear();
      serviceMocks.findGitLabIntegration.mockClear();
      serviceMocks.resolveGitLabCredential.mockClear();

      await expect(
        service.redeemGitLabSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod,
          requestUrl,
        })
      ).resolves.toEqual(reason ? { success: false, reason } : { success: true, headers });
      if (reason) {
        expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
        expect(serviceMocks.resolveGitLabCredential).not.toHaveBeenCalled();
      }
      expect(serviceMocks.getGitLabToken).not.toHaveBeenCalled();
    }
  );

  it('fails closed when a project-source capability token is rotated', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ id: 42 })));
    const projectIntegration = {
      success: true as const,
      integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
      integrationType: 'oauth',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: {
        access_token: 'gitlab-oauth-token',
        auth_type: 'oauth' as const,
        project_tokens: { '42': { token: 'project-access-token' } },
      },
    };
    serviceMocks.findAuthorizedGitLabIntegrations.mockResolvedValueOnce({
      success: true,
      integrations: [projectIntegration],
    });
    serviceMocks.findGitLabIntegration.mockResolvedValue(projectIntegration);
    serviceMocks.hasGitLabProjectCredentialCandidates.mockResolvedValueOnce(true);
    const service = createService();
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
      createdOnPlatform: 'code-review',
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findGitLabIntegration.mockResolvedValueOnce({
      ...projectIntegration,
      metadata: {
        ...projectIntegration.metadata,
        project_tokens: { '42': { token: 'rotated-project-access-token' } },
      },
    });

    await expect(
      service.redeemGitLabSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://gitlab.com/api/v4/projects/42/merge_requests/42/changes',
      })
    ).resolves.toEqual({ success: false, reason: 'source_unavailable' });
  });

  it.each([
    [
      'GET',
      'https://gitlab.com/acme/widgets.git/info/refs?service=git-upload-pack',
      {
        authorization: `Basic ${Buffer.from('oauth2:refreshed-gitlab-pat').toString('base64')}`,
      },
    ],
    [
      'GET',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/42/changes',
      {
        authorization: 'Bearer refreshed-gitlab-pat',
      },
    ],
  ] as const)(
    'redeems an ordinary PAT-source capability server-side for %s %s',
    async (requestMethod, requestUrl, headers) => {
      serviceMocks.findGitLabIntegration.mockResolvedValue({
        success: true,
        integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
        integrationType: 'pat',
        accountId: '42',
        accountLogin: 'octocat',
        metadata: { access_token: 'gitlab-pat-token', auth_type: 'pat' },
      });
      serviceMocks.getGitLabToken.mockResolvedValueOnce({
        success: true,
        token: 'gitlab-pat-token',
        instanceUrl: 'https://gitlab.com',
      });
      const service = createService();
      const issued = await service.issueGitLabSessionCapability({
        gitUrl: 'https://gitlab.com/acme/widgets.git',
        userId: 'user_1',
        outboundContainerId,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      serviceMocks.getGitLabToken.mockResolvedValueOnce({
        success: true,
        token: 'refreshed-gitlab-pat',
        instanceUrl: 'https://gitlab.com',
      });

      await expect(
        service.redeemGitLabSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod,
          requestUrl,
        })
      ).resolves.toEqual({ success: true, headers });
    }
  );

  it.each([
    [
      'GET',
      'https://gitlab.example.com:8443/gitlab/acme/platform/widgets.git/info/refs?service=git-upload-pack',
      {
        authorization: `Basic ${Buffer.from('oauth2:refreshed-self-managed-token').toString('base64')}`,
      },
    ],
    [
      'GET',
      'https://gitlab.example.com:8443/gitlab/api/v4/projects/acme%2Fplatform%2Fwidgets/merge_requests/42/changes',
      {
        authorization: 'Bearer refreshed-self-managed-token',
      },
    ],
  ] as const)(
    'issues and redeems a nested self-managed GitLab capability for %s %s',
    async (requestMethod, requestUrl, headers) => {
      serviceMocks.findGitLabIntegration.mockResolvedValue({
        success: true,
        integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
        integrationType: 'oauth',
        accountId: '42',
        accountLogin: 'octocat',
        metadata: {
          access_token: 'self-managed-token',
          auth_type: 'oauth',
          gitlab_instance_url: 'https://gitlab.example.com:8443/gitlab',
        },
      });
      serviceMocks.getGitLabToken.mockResolvedValueOnce({
        success: true,
        token: 'self-managed-token',
        instanceUrl: 'https://gitlab.example.com:8443/gitlab',
      });
      const service = createService();
      const issued = await service.issueGitLabSessionCapability({
        gitUrl: 'https://gitlab.example.com:8443/gitlab/acme/platform/widgets.git',
        userId: 'user_1',
        outboundContainerId,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      serviceMocks.getGitLabToken.mockResolvedValueOnce({
        success: true,
        token: 'refreshed-self-managed-token',
        instanceUrl: 'https://gitlab.example.com:8443/gitlab',
      });

      await expect(
        service.redeemGitLabSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod,
          requestUrl,
        })
      ).resolves.toEqual({ success: true, headers });
    }
  );

  it.each([
    ['https://gitlab.example.com:8443/api/v4/projects/42/issues', 'upstream_origin_not_allowed'],
    [
      'https://gitlab.example.com:8443/acme/platform/widgets.git/info/refs?service=git-upload-pack',
      'upstream_origin_not_allowed',
    ],
    ['https://gitlab.example.com:8443/gitlab/%2e%2e%2fapi/v4/user', 'invalid_upstream_url'],
    ['https://gitlab.example.com:8443/gitlab/%252e%252e%252fapi/v4/user', 'invalid_upstream_url'],
  ] as const)('rejects self-managed base-path escape %s', async (requestUrl, reason) => {
    serviceMocks.findGitLabIntegration.mockResolvedValue({
      success: true,
      integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
      integrationType: 'oauth',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: {
        access_token: 'self-managed-token',
        auth_type: 'oauth',
        gitlab_instance_url: 'https://gitlab.example.com:8443/gitlab',
      },
    });
    serviceMocks.getGitLabToken.mockResolvedValueOnce({
      success: true,
      token: 'self-managed-token',
      instanceUrl: 'https://gitlab.example.com:8443/gitlab',
    });
    const service = createService();
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.example.com:8443/gitlab/acme/platform/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findGitLabIntegration.mockClear();

    await expect(
      service.redeemGitLabSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl,
      })
    ).resolves.toEqual({ success: false, reason });
    expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
  });

  it('rejects a self-managed sibling origin', async () => {
    const requestUrl =
      'https://sibling.example.com/acme/platform/widgets.git/info/refs?service=git-upload-pack';
    serviceMocks.findGitLabIntegration.mockResolvedValue({
      success: true,
      integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
      integrationType: 'oauth',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: {
        access_token: 'self-managed-token',
        auth_type: 'oauth',
        gitlab_instance_url: 'https://gitlab.example.com',
      },
    });
    serviceMocks.getGitLabToken.mockResolvedValueOnce({
      success: true,
      token: 'self-managed-token',
      instanceUrl: 'https://gitlab.example.com',
    });
    const service = createService();
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.example.com/acme/platform/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findGitLabIntegration.mockClear();

    await expect(
      service.redeemGitLabSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl,
      })
    ).resolves.toEqual({ success: false, reason: 'upstream_origin_not_allowed' });
    expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
  });

  it('returns a sanitized declared failure when the capability key is invalid', async () => {
    const service = withCloudAgentRpcTokens(
      new GitTokenRPCEntrypoint(rpcContext, {
        ...RPC_TEST_STS_ENV,
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: testSts({ SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: 'not-a-valid-key' }),
      } as unknown as CloudflareEnv)
    );

    await expect(
      service.issueGitLabSessionCapability({
        gitUrl: 'https://gitlab.com/acme/widgets.git',
        userId: 'user_1',
        outboundContainerId,
      })
    ).resolves.toEqual({ success: false, reason: 'capability_configuration_error' });
  });

  it('does not expose a PAT during issuance', async () => {
    serviceMocks.findGitLabIntegration.mockResolvedValue({
      success: true,
      integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
      integrationType: 'pat',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: { access_token: 'gitlab-pat-token', auth_type: 'pat' },
    });
    serviceMocks.getGitLabToken.mockResolvedValueOnce({
      success: true,
      token: 'gitlab-pat-token',
      instanceUrl: 'https://gitlab.com',
    });

    const result = await createService().issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });

    expect(result).toMatchObject({ success: true, authType: 'pat' });
    expect(JSON.stringify(result)).not.toContain('gitlab-pat-token');
  });

  it.each([
    ['GET', 'https://gitlab.com/acme/widgets.git/info/refs?service=git-upload-pack', 'Basic'],
    ['GET', 'https://gitlab.com/acme/widgets.git/info/refs?service=git-receive-pack', 'Basic'],
    ['POST', 'https://gitlab.com/acme/widgets.git/git-upload-pack', 'Basic'],
    ['POST', 'https://gitlab.com/acme/widgets.git/git-receive-pack', 'Basic'],
    ['POST', 'https://gitlab.com/acme/widgets.git/info/lfs/objects/batch', 'Basic'],
    ['POST', 'https://gitlab.com/acme/widgets.git/info/lfs/locks/verify', 'Basic'],
    ['GET', 'https://gitlab.com/acme/widgets.git/info/lfs/locks', 'Basic'],
    ['POST', 'https://gitlab.com/acme/widgets.git/info/lfs/locks', 'Basic'],
    ['POST', 'https://gitlab.com/acme/widgets.git/info/lfs/locks/123/unlock', 'Basic'],
    [
      'GET',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/repository/archive.tar.gz',
      'Bearer',
    ],
    [
      'GET',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/42/changes',
      'Bearer',
    ],
    ['POST', 'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/42/notes', 'Bearer'],
    [
      'PUT',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/42/notes/123',
      'Bearer',
    ],
    [
      'POST',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/42/discussions',
      'Bearer',
    ],
    ['GET', 'https://gitlab.com/api/v4/projects/acme%2Fwidgets', 'Bearer'],
    [
      'GET',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/42/versions',
      'Bearer',
    ],
    [
      'GET',
      'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/42/approval_state',
      'Bearer',
    ],
    ['DELETE', 'https://gitlab.com/api/v4/projects/acme%2Fwidgets/issues/1', 'Bearer'],
  ] as const)('redeems allowed GitLab request %s %s', async (requestMethod, requestUrl, scheme) => {
    const service = createService();
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findGitLabIntegration.mockClear();
    serviceMocks.getGitLabToken.mockResolvedValueOnce({
      success: true,
      token: 'refreshed-gitlab-token',
      instanceUrl: 'https://gitlab.com',
    });

    const result = await service.redeemGitLabSessionCapability({
      capability: issued.capability,
      outboundContainerId,
      requestMethod,
      requestUrl,
    });

    const authorization =
      scheme === 'Basic'
        ? `Basic ${Buffer.from('oauth2:refreshed-gitlab-token').toString('base64')}`
        : 'Bearer refreshed-gitlab-token';
    expect(result).toEqual({ success: true, headers: { authorization } });
    expect(serviceMocks.findGitLabIntegration).toHaveBeenCalledWith(
      {
        userId: 'user_1',
      },
      'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c'
    );
  });

  it.each([
    ['GET', 'https://gitlab.com/api/v4/projects?membership=true', 'invalid_upstream_request'],
    ['POST', 'https://gitlab.com/api/graphql', 'invalid_upstream_request'],
    ['GET', 'https://gitlab.com/api/v4/user', 'invalid_upstream_request'],
    ['GET', 'https://gitlab.com/api/v4/users/42', 'invalid_upstream_request'],
    ['DELETE', 'https://gitlab.com/api/v4/projects/acme%2Fother/issues/1', 'repository_mismatch'],
    ['GET', 'https://gitlab.com/api/v4/projects/42/merge_requests/7', 'repository_mismatch'],
    [
      'GET',
      'https://gitlab.com/other/project.git/info/refs?service=git-upload-pack',
      'repository_mismatch',
    ],
    ['GET', 'https://gitlab.com/acme/widgets', 'invalid_upstream_request'],
  ] as const)(
    'applies integration request policy for %s %s',
    async (requestMethod, requestUrl, reason) => {
      const service = createService();
      const issued = await service.issueGitLabSessionCapability({
        gitUrl: 'https://gitlab.com/acme/widgets.git',
        userId: 'user_1',
        outboundContainerId,
      });
      if (!issued.success) throw new Error('Expected successful issuance');
      serviceMocks.findGitLabIntegration.mockClear();
      serviceMocks.resolveGitLabCredential.mockClear();
      serviceMocks.getGitLabToken.mockClear();

      await expect(
        service.redeemGitLabSessionCapability({
          capability: issued.capability,
          outboundContainerId,
          requestMethod,
          requestUrl,
        })
      ).resolves.toEqual({ success: false, reason });
      expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
      expect(serviceMocks.resolveGitLabCredential).not.toHaveBeenCalled();
      expect(serviceMocks.getGitLabToken).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'GET',
      'https://other.example.com/acme/widgets.git/info/refs?service=git-upload-pack',
      'upstream_origin_not_allowed',
    ],
    ['GET', 'https://gitlab.com:8443/api/v4/projects', 'upstream_origin_not_allowed'],
    ['GET', 'http://gitlab.com/api/v4/projects', 'invalid_upstream_url'],
    ['GET', 'https://attacker@gitlab.com/api/v4/projects', 'invalid_upstream_url'],
    ['GET', 'https://gitlab.com/api/v4/projects#fragment', 'invalid_upstream_url'],
    ['GET', 'https://gitlab.com/../api/v4/projects', 'invalid_upstream_url'],
    [
      'GET',
      'https://gitlab.com/acme%5Cwidgets.git/info/refs?service=git-upload-pack',
      'invalid_upstream_url',
    ],
  ] as const)('rejects unsafe GitLab request %s %s', async (requestMethod, requestUrl, reason) => {
    const service = createService();
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findGitLabIntegration.mockClear();

    await expect(
      service.redeemGitLabSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod,
        requestUrl,
      })
    ).resolves.toEqual({ success: false, reason });
    expect(serviceMocks.findGitLabIntegration).not.toHaveBeenCalled();
  });

  it('fails closed if the pinned GitLab integration disappears', async () => {
    const service = createService();
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findGitLabIntegration.mockResolvedValueOnce({
      success: false,
      reason: 'no_integration_found',
    });
    serviceMocks.getGitLabToken.mockClear();

    await expect(
      service.redeemGitLabSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/42/changes',
      })
    ).resolves.toEqual({ success: false, reason: 'source_unavailable' });
    expect(serviceMocks.getGitLabToken).not.toHaveBeenCalled();
  });

  it('fails closed if the pinned GitLab integration source identity drifts', async () => {
    const service = createService();
    const issued = await service.issueGitLabSessionCapability({
      gitUrl: 'https://gitlab.com/acme/widgets.git',
      userId: 'user_1',
      outboundContainerId,
    });
    if (!issued.success) throw new Error('Expected successful issuance');
    serviceMocks.findGitLabIntegration.mockResolvedValueOnce({
      success: true,
      integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
      integrationType: 'pat',
      accountId: '42',
      accountLogin: 'octocat',
      metadata: { access_token: 'gitlab-pat-token', auth_type: 'pat' },
    });

    await expect(
      service.redeemGitLabSessionCapability({
        capability: issued.capability,
        outboundContainerId,
        requestMethod: 'GET',
        requestUrl: 'https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/42/changes',
      })
    ).resolves.toEqual({ success: false, reason: 'identity_mismatch' });
    expect(serviceMocks.getGitLabToken).toHaveBeenCalledOnce();
  });
});
