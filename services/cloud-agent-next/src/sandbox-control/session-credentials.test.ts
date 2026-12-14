import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CURRENT_CAPABILITY_PREFIX } from '@kilocode/worker-utils/scm-capability-contract';
import { BITBUCKET_REVIEW_TARGET_ENV } from '../shared/bitbucket-review-target.js';
import {
  buildControlNetworkPolicy,
  grantGitSigning,
  prepareCredentialGrant,
  refreshScmCapability,
  sessionCredentialsPayloadFromGrant,
  persistedSessionCredentialGrantSchema,
  sessionCredentialGrantSchema,
  resolveSessionCredential,
  unanimousWorkspaceGitSigning,
  type CredentialGrantPreparation,
  type SessionCredentialGrant,
} from './session-credentials.js';
import { createControlPlaneCredential } from './managed-credential.js';
import { createGrantDiagnostic } from './grant-diagnostic.js';
import type * as ReviewRepositoryAssignment from '../session/review-repository-assignment.js';
import { DelegatedReviewRepositoryUnavailableError } from '../session/review-repository-assignment.js';

const assignmentCheck = vi.hoisted(() => vi.fn());
const pg = vi.hoisted(() => ({ getPgDb: vi.fn(() => ({})) }));

vi.mock('../db/pg.js', () => ({ getPgDb: pg.getPgDb }));
vi.mock('../session/review-repository-assignment.js', async importOriginal => ({
  ...(await importOriginal<typeof ReviewRepositoryAssignment>()),
  assertDelegatedReviewRepositoryAssigned: assignmentCheck,
}));

const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const kiloSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const facade = 'https://worker.example.com';

function localPreparation(): CredentialGrantPreparation {
  return {
    env: {
      WORKER_URL: facade,
      KILOCODE_BACKEND_BASE_URL: 'http://localhost:4300',
      KILO_OPENROUTER_BASE: 'http://localhost:4300/api/openrouter',
      KILO_SESSION_INGEST_URL: 'http://localhost:10100',
    } as CredentialGrantPreparation['env'],
    source: {
      userId: 'user-1',
      kiloSessionId,
      kiloToken: 'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln',
      repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
      scopeId: sessionId,
    },
    sessionId,
    sandboxId: 'ses-abcdef',
    provider: 'vercel',
    outboundContainerId: 'allocation-binding',
    containmentEnabled: true,
    directory: '/workspace/test',
    scopeId: sessionId,
    payload: {},
    now: 1_000,
  };
}

describe('contained runtime organization projection', () => {
  it.each(['cloudflare', 'cloudflare-containers', 'vercel'] as const)(
    'projects the session org only through kilo for %s grants',
    async provider => {
      const input = localPreparation();
      input.provider = provider;
      input.source.orgId = 'org-session';

      const { grant, payload } = await prepareCredentialGrant(input);

      expect(grant.orgId).toBe('org-session');
      expect(payload.kilo.organizationId).toBe(grant.orgId);
      // The wrapper derives the runtime env from kilo.organizationId.
      expect(payload.env).not.toHaveProperty('KILOCODE_ORGANIZATION_ID');
    }
  );

  it('does not add an organization to a personal grant', async () => {
    const { grant, payload } = await prepareCredentialGrant(localPreparation());

    expect(grant).not.toHaveProperty('orgId');
    expect(payload.kilo).not.toHaveProperty('organizationId');
    expect(payload.env).not.toHaveProperty('KILOCODE_ORGANIZATION_ID');
  });

  it('prepares UTS inference without a stored API bearer and refuses a sibling chat', async () => {
    const input = localPreparation();
    delete input.source.kiloToken;
    input.source.runtimeCredentialKind = 'uts-inference';
    const { grant, payload } = await prepareCredentialGrant(input);

    expect(grant.kilo).not.toHaveProperty('token');
    expect(payload.kilo.token).toBe(grant.kilo.alias);
    await expect(
      prepareCredentialGrant({
        ...input,
        existing: grant,
        sessionId: 'workspace_22222222-2222-4222-8222-222222222222',
        source: { ...input.source, kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbb' },
      })
    ).rejects.toThrow();
  });
});

describe('Bitbucket review target projection', () => {
  it.each(['code-review', 'cloud-agent-web'])(
    'only projects the target from trusted review metadata for %s',
    async createdOnPlatform => {
      const input = localPreparation();
      const gitUrl = 'https://bitbucket.org/o/r.git';
      const reviewTarget = { pullRequestId: 42, expectedHeadSha: 'a'.repeat(40) };
      input.source.orgId = 'org-1';
      input.source.createdOnPlatform = createdOnPlatform;
      input.source.repository = {
        type: 'bitbucket',
        url: gitUrl,
        workspaceUuid: '33333333-3333-4333-8333-333333333333',
        repositoryUuid: '44444444-4444-4444-8444-444444444444',
        reviewTarget,
      };
      input.payload.env = { [BITBUCKET_REVIEW_TARGET_ENV]: 'not-trusted' };
      Object.assign(input.env, {
        GIT_TOKEN_SERVICE: {
          issueBitbucketSessionCapability: vi.fn().mockResolvedValue({
            success: true,
            capability: `${CURRENT_CAPABILITY_PREFIX.bitbucket}synthetic`,
            gitUrl,
          }),
        },
      });

      const { payload } = await prepareCredentialGrant(input);

      expect(payload.env?.[BITBUCKET_REVIEW_TARGET_ENV]).toBe(
        createdOnPlatform === 'code-review' ? JSON.stringify(reviewTarget) : undefined
      );
    }
  );
});

describe('Vercel credentials with private control-plane upstreams', () => {
  it('keeps loopback upstreams behind the HTTPS runtime facade', async () => {
    const input = localPreparation();
    const { grant } = await prepareCredentialGrant(input);
    const proxy = grant.kilo.runtimeProxy;
    if (!proxy) throw new Error('Missing runtime proxy');
    proxy.members.push({ sessionId, kiloSessionId, handle: 'test-session-handle' });

    const payload = sessionCredentialsPayloadFromGrant(grant, sessionId);
    expect(payload.proxy?.targets).toEqual({
      backendBaseUrl: facade,
      providerBaseUrl: facade,
      sessionIngestBaseUrl: facade,
    });
    expect(JSON.stringify(payload)).not.toContain('localhost');
    expect(JSON.stringify(payload)).not.toContain(input.source.kiloToken);
    const policy = buildControlNetworkPolicy([grant]);
    expect(policy.allow['worker.example.com'].length).toBeGreaterThan(0);
    expect(Object.keys(policy.allow)).toEqual([
      'session-sync.kiloapps.io',
      'worker.example.com',
      '*',
    ]);
    expect(JSON.stringify(policy)).not.toContain('localhost');
  });

  it('rejects a public HTTP upstream', async () => {
    const input = localPreparation();
    input.env.KILOCODE_BACKEND_BASE_URL = 'http://backend.example.com';
    await expect(prepareCredentialGrant(input)).rejects.toThrow();
  });

  it('rejects an HTTP sandbox-facing facade', async () => {
    const input = localPreparation();
    input.env.WORKER_URL = 'http://worker.example.com';
    await expect(prepareCredentialGrant(input)).rejects.toThrow();
  });
});

async function boundVercelGrant() {
  const { grant } = await prepareCredentialGrant(localPreparation());
  grant.repository = {
    type: 'github',
    repo: 'acme/widgets',
    authentication: 'managed',
    allowUserAuthorization: true,
  };
  grant.outboundContainerId = 'allocation-binding';
  grant.scm = {
    purpose: 'github',
    alias: createControlPlaneCredential(grant.sandboxId, 'github'),
    gitUrl: 'https://github.com/acme/widgets.git',
    githubAppType: 'standard',
    capability: {
      credential: 'kgh2.synthetic',
      outboundContainerId: 'allocation-binding',
      issuedAt: 1000,
      expiresAt: 2000,
    },
  };
  return grant;
}

describe('prepared Vercel capability grants', () => {
  it('accepts bound capabilities and rejects native-token rows', async () => {
    const grant = await boundVercelGrant();
    expect(sessionCredentialGrantSchema.safeParse(grant).success).toBe(true);
    const native = structuredClone(grant);
    delete native.scm!.capability;
    native.scm!.nativeToken = 'synthetic-native-token';
    expect(persistedSessionCredentialGrantSchema.safeParse(native).success).toBe(false);
  });

  it.each([
    'mixed',
    'wrong-prefix',
    'absent-binding',
    'wrong-binding',
    'invalid-alias',
    'explicit-capability',
  ])('rejects invalid persisted grants: %s', async kind => {
    const grant = await boundVercelGrant();
    if (kind === 'mixed') grant.scm!.nativeToken = 'synthetic-native-token';
    if (kind === 'wrong-prefix') grant.scm!.capability!.credential = 'kgl2.synthetic';
    if (kind === 'absent-binding') delete grant.outboundContainerId;
    if (kind === 'wrong-binding') grant.scm!.capability!.outboundContainerId = 'foreign';
    if (kind === 'invalid-alias')
      grant.scm!.alias = createControlPlaneCredential('sbx-foreign', 'github');
    if (kind === 'explicit-capability' && grant.repository?.type === 'github')
      grant.repository.authentication = 'explicit';
    expect(persistedSessionCredentialGrantSchema.safeParse(grant).success).toBe(false);
  });

  it('keeps cleanup-only rows readable but rejects their live use', async () => {
    const grant = await boundVercelGrant();
    delete grant.kilo.runtimeProxy;
    expect(persistedSessionCredentialGrantSchema.safeParse(grant).success).toBe(true);
    expect(sessionCredentialGrantSchema.safeParse(grant).success).toBe(false);
  });

  it.each(['cloudflare', 'cloudflare-containers', 'vercel'] as const)(
    'uses configured GitHub fallback for %s issuance and renewal',
    async provider => {
      for (const allowUserAuthorization of [true, false]) {
        const input = localPreparation();
        input.provider = provider;
        input.source.createdOnPlatform = allowUserAuthorization ? 'cloud-agent-web' : 'automation';
        input.source.repository = {
          type: 'github',
          repo: 'acme/widgets',
        };
        const issue = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(async () => ({
          success: true,
          capability: 'kgh2.refreshed',
          source: allowUserAuthorization ? 'user' : 'installation',
          installationId: '123',
          appType: 'standard',
          gitAuthor: { name: 'Kilo', email: 'bot@example.com' },
        }));
        Object.assign(input.env, { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } });
        const { grant } = await prepareCredentialGrant(input);
        expect(issue).toHaveBeenLastCalledWith({
          userId: 'user-1',
          outboundContainerId: 'allocation-binding',
          githubRepo: 'acme/widgets',
          accessPurpose: 'workflow',
          allowUserAuthorization,
        });
        const resolved = await resolveSessionCredential({
          env: input.env,
          grant,
          credential: grant.scm!.alias!,
          url: 'https://api.github.com/graphql',
          method: 'POST',
          outboundContainerId: 'allocation-binding',
          now: grant.scm!.capability!.expiresAt + 1,
        });
        expect(resolved?.credential).toBe('kgh2.refreshed');
        expect(issue).toHaveBeenCalledTimes(2);
        expect(issue.mock.calls[0]).toEqual(issue.mock.calls[1]);
        expect(resolved?.grant.repository).toEqual(grant.repository);
        expect(resolved?.grant.scm?.alias).toBe(grant.scm?.alias);
        issue.mockResolvedValueOnce({ success: false, reason: 'user_authorization_denied' });
        expect(
          await resolveSessionCredential({
            env: input.env,
            grant,
            credential: grant.scm!.alias!,
            url: 'https://github.com/acme/widgets.git',
            method: 'GET',
            outboundContainerId: 'allocation-binding',
            now: grant.scm!.capability!.expiresAt + 1,
          })
        ).toBeNull();
      }
    }
  );

  it('composes SCM forwarding without exposing the bound capability', async () => {
    const grant = await boundVercelGrant();
    grant.preparedAt = Date.now();
    grant.expiresAt = grant.preparedAt + 60_000;
    const policy = buildControlNetworkPolicy([grant], undefined, localPreparation().env);
    expect(policy.allow['github.com']).toEqual([
      { forwardURL: `${facade}/scm/vercel/${grant.sandboxId}` },
    ]);
    expect(JSON.stringify(policy)).not.toContain(grant.scm!.capability!.credential);
    expect(JSON.stringify(policy)).not.toContain(grant.scm!.alias!);
  });
});

describe('Security Agent repository-ID grants', () => {
  it('mints every credential for the repository ID, also after the repository is renamed', async () => {
    const integrationId = '123e4567-e89b-42d3-a456-426614174099';
    const input = localPreparation();
    input.source.createdOnPlatform = 'security-remediation';
    input.source.repository = {
      type: 'github',
      repo: 'acme/widgets',
      githubIntegrationId: integrationId,
      githubRepositoryId: 4242,
    };
    const authorize = vi.fn();
    const issue = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(async () => ({
      success: true,
      capability: 'kgh2.repository-id',
      source: 'installation',
      installationId: '123',
      appType: 'standard',
      gitAuthor: { name: 'Kilo', email: 'bot@example.com' },
    }));
    Object.assign(input.env, {
      GIT_TOKEN_SERVICE: {
        authorizeCloudAgentGitHubRepo: authorize,
        issueGitHubSessionCapability: issue,
      },
    });
    const { grant } = await prepareCredentialGrant(input);

    // The repository is renamed mid-session: the re-issue must still bind to the same ID.
    const resolved = await resolveSessionCredential({
      env: input.env,
      grant,
      credential: grant.scm!.alias!,
      url: 'https://github.com/acme/widgets.git',
      method: 'GET',
      outboundContainerId: 'allocation-binding',
      now: grant.scm!.capability!.expiresAt + 1,
    });

    expect(resolved?.credential).toBe('kgh2.repository-id');
    expect(issue).toHaveBeenCalledTimes(2);
    for (const call of issue.mock.calls) {
      expect(call[0]).toMatchObject({ repositoryId: 4242, expectedIntegrationId: integrationId });
    }
    expect(authorize).not.toHaveBeenCalled();
  });

  it('leaves sessions without a repository ID unchanged', async () => {
    const input = localPreparation();
    input.source.createdOnPlatform = 'automation';
    input.source.repository = { type: 'github', repo: 'acme/widgets' };
    const issue = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(async () => ({
      success: true,
      capability: 'kgh2.name',
      source: 'installation',
      installationId: '123',
      appType: 'standard',
      gitAuthor: { name: 'Kilo', email: 'bot@example.com' },
    }));
    Object.assign(input.env, { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } });
    await prepareCredentialGrant(input);
    expect(issue.mock.calls[0]?.[0]).not.toHaveProperty('repositoryId');
  });
});

describe('delegated Code Review grants', () => {
  beforeEach(() => {
    assignmentCheck.mockReset();
  });

  const integrationId = '123e4567-e89b-42d3-a456-426614174010';
  const repositoryId = 424242;

  function delegatedPreparation(): CredentialGrantPreparation {
    const input = localPreparation();
    Object.assign(input.env, { HYPERDRIVE: { connectionString: 'postgres://test.invalid/db' } });
    input.source.orgId = '123e4567-e89b-42d3-a456-426614174099';
    input.source.billingOrigin = 'code-review';
    input.source.repository = {
      type: 'github',
      repo: 'acme/widgets',
      githubIntegrationId: integrationId,
      githubAccessPurpose: 'agent',
      githubRepositoryId: repositoryId,
    };
    return input;
  }

  function delegatedIssue() {
    return vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(async () => ({
      success: true,
      capability: 'kgh2.delegated',
      source: 'installation',
      installationId: '123',
      appType: 'standard',
      gitAuthor: { name: 'Kilo', email: 'bot@example.com' },
    }));
  }

  it('issues a capability while the organization holds the review repository assignment', async () => {
    assignmentCheck.mockResolvedValueOnce(undefined);
    const issue = delegatedIssue();
    const input = delegatedPreparation();
    Object.assign(input.env, { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } });

    await prepareCredentialGrant(input);

    expect(assignmentCheck).toHaveBeenCalledWith(expect.anything(), {
      organizationId: input.source.orgId,
      expectedIntegrationId: integrationId,
      repositoryId,
    });
    expect(issue.mock.calls[0]?.[0]).toMatchObject({
      accessPurpose: 'agent',
      expectedIntegrationId: integrationId,
      repositoryId,
    });
  });

  it('refuses a saved delegated review input after the assignment is removed', async () => {
    assignmentCheck.mockRejectedValueOnce(
      new DelegatedReviewRepositoryUnavailableError('assignment_missing')
    );
    const issue = delegatedIssue();
    const input = delegatedPreparation();
    Object.assign(input.env, { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } });
    const diagnostic = createGrantDiagnostic();

    await expect(prepareCredentialGrant(input, diagnostic)).rejects.toMatchObject({
      name: 'ScmCapabilityIssueError',
      kind: 'denied',
    });

    expect(issue).not.toHaveBeenCalled();
    expect(diagnostic.snapshot()).toMatchObject({
      grantPhase: 'validation',
      grantFailureReason: 'review_repository_not_assigned',
    });
  });

  it('keeps a delegated review grant marked so the runtime resolver can re-check it', async () => {
    assignmentCheck.mockResolvedValue(undefined);
    const input = delegatedPreparation();
    const issue = delegatedIssue();
    Object.assign(input.env, { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } });

    const { grant } = await prepareCredentialGrant(input);

    expect(grant.delegatedCodeReview).toBe(true);
    assignmentCheck.mockRejectedValueOnce(
      new DelegatedReviewRepositoryUnavailableError('assignment_missing')
    );
    const cached = await resolveSessionCredential({
      env: input.env,
      grant,
      credential: grant.scm!.alias!,
      url: 'https://github.com/acme/widgets.git',
      method: 'GET',
      outboundContainerId: 'allocation-binding',
      now: input.now! + 1,
    });

    expect(cached).toBeNull();
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it('refuses to renew a delegated review capability after the assignment is removed', async () => {
    assignmentCheck.mockResolvedValue(undefined);
    const input = delegatedPreparation();
    const issue = delegatedIssue();
    Object.assign(input.env, { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } });
    const { grant } = await prepareCredentialGrant(input);

    assignmentCheck.mockRejectedValueOnce(
      new DelegatedReviewRepositoryUnavailableError('assignment_missing')
    );
    const renewed = await resolveSessionCredential({
      env: input.env,
      grant,
      credential: grant.scm!.alias!,
      url: 'https://github.com/acme/widgets.git',
      method: 'GET',
      outboundContainerId: 'allocation-binding',
      now: grant.scm!.capability!.expiresAt + 1,
    });

    expect(renewed).toBeNull();
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it('serves and renews a delegated review capability while the assignment holds', async () => {
    assignmentCheck.mockResolvedValue(undefined);
    const input = delegatedPreparation();
    const issue = delegatedIssue();
    Object.assign(input.env, { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } });
    const { grant } = await prepareCredentialGrant(input);

    const cached = await resolveSessionCredential({
      env: input.env,
      grant,
      credential: grant.scm!.alias!,
      url: 'https://github.com/acme/widgets.git',
      method: 'GET',
      outboundContainerId: 'allocation-binding',
      now: input.now! + 1,
    });
    const renewed = await resolveSessionCredential({
      env: input.env,
      grant,
      credential: grant.scm!.alias!,
      url: 'https://github.com/acme/widgets.git',
      method: 'GET',
      outboundContainerId: 'allocation-binding',
      now: grant.scm!.capability!.expiresAt + 1,
    });

    expect(cached?.credential).toBe('kgh2.delegated');
    expect(renewed?.credential).toBe('kgh2.delegated');
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it('does not check an assignment for a workflow review session', async () => {
    const input = localPreparation();
    input.source.orgId = '123e4567-e89b-42d3-a456-426614174099';
    input.source.billingOrigin = 'code-review';
    input.source.repository = {
      type: 'github',
      repo: 'acme/widgets',
      githubIntegrationId: integrationId,
    };
    const issue = delegatedIssue();
    const authorize = vi.fn().mockResolvedValue({ success: true });
    Object.assign(input.env, {
      GIT_TOKEN_SERVICE: {
        authorizeCloudAgentGitHubRepo: authorize,
        issueGitHubSessionCapability: issue,
      },
    });

    await prepareCredentialGrant(input);

    expect(assignmentCheck).not.toHaveBeenCalled();
    expect(issue).toHaveBeenCalledTimes(1);
  });
});

describe('mandatory credential containment', () => {
  it('rejects direct credential preparation', async () => {
    const input = localPreparation();
    input.containmentEnabled = false;
    await expect(prepareCredentialGrant(input)).rejects.toThrow();
  });

  it('keeps legacy direct grants readable but rejects execution and renewal', async () => {
    const input = localPreparation();
    const { grant } = await prepareCredentialGrant(input);
    grant.containmentEnabled = false;
    expect(persistedSessionCredentialGrantSchema.safeParse(grant).success).toBe(true);
    expect(sessionCredentialGrantSchema.safeParse(grant).success).toBe(false);
    expect(() => sessionCredentialsPayloadFromGrant(grant, sessionId)).toThrow();
    await expect(prepareCredentialGrant({ ...input, existing: grant })).rejects.toThrow();
  });
});

describe('hosted multi-repository grants', () => {
  const integrationId = '123e4567-e89b-42d3-a456-426614174022';
  const primary = { id: 101, fullName: 'acme/widgets' };
  const additional = { id: 102, fullName: 'acme/docs' };
  const primaryScope = {
    userId: 'user-1',
    organizationId: 'org-session',
    integrationId,
    primaryRepo: primary.fullName,
    additionalRepositoryIds: [additional.id],
  };

  function hostedPreparation() {
    const input = localPreparation();
    input.directory = '/workspace';
    input.source.orgId = primaryScope.organizationId;
    input.source.repository = {
      type: 'github',
      repo: primary.fullName,
      hostedRepositoryId: primary.id,
      githubIntegrationId: integrationId,
      githubAccessPurpose: 'workflow',
      allowUserAuthorization: false,
    };
    input.source.additionalHostedGitHubRepositories = [additional];
    const resolve = vi.fn().mockResolvedValue({ success: true, primary, additional: [additional] });
    const issue = vi.fn(async ({ githubRepo }: { githubRepo: string }) => ({
      success: true,
      capability: `kgh2.${githubRepo}`,
      source: 'installation',
      installationId: '123',
      appType: 'standard',
      gitAuthor: { name: 'Kilo', email: 'bot@example.com' },
    }));
    Object.assign(input.env, {
      GIT_TOKEN_SERVICE: {
        resolveHostedWorkspaceGitHubRepositories: resolve,
        issueGitHubSessionCapability: issue,
      },
    });
    return { input, resolve, issue };
  }

  it('checks the whole stable set on preparation and does not pass identity into runtime credentials', async () => {
    const { input, resolve, issue } = hostedPreparation();
    const { grant } = await prepareCredentialGrant(input);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(primaryScope);
    expect(issue.mock.calls.map(([request]) => request)).toEqual(
      [primary, additional].map(repository => ({
        userId: primaryScope.userId,
        orgId: primaryScope.organizationId,
        outboundContainerId: 'allocation-binding',
        githubRepo: repository.fullName,
        accessPurpose: 'workflow',
        allowUserAuthorization: false,
        expectedIntegrationId: integrationId,
      }))
    );
    const persisted = persistedSessionCredentialGrantSchema.parse(
      JSON.parse(JSON.stringify(grant))
    );
    expect(persisted.repository).toMatchObject({ hostedRepositoryId: primary.id });
    expect(persisted.additionalRepositories?.[0]?.repository).toMatchObject({
      hostedRepositoryId: additional.id,
    });
    const payload = sessionCredentialsPayloadFromGrant(grant, sessionId);
    expect(payload.git?.token).toBe(persisted.additionalRepositories?.[0]?.scm.alias);
    expect(JSON.stringify(payload)).not.toContain(integrationId);
    expect(JSON.stringify(payload)).not.toContain('hostedRepositoryId');
    expect(JSON.stringify(payload)).not.toContain('hostedRepositoryVerifiedAt');
    expect(JSON.stringify(payload)).not.toContain('kgh2.');
  });

  it('denies renamed members on recovery even when the warm authorization cache is fresh', async () => {
    const { input, resolve, issue } = hostedPreparation();
    const { grant } = await prepareCredentialGrant(input);
    issue.mockClear();
    resolve.mockResolvedValueOnce({
      success: true,
      primary,
      additional: [{ ...additional, fullName: 'acme/renamed' }],
    });
    await expect(prepareCredentialGrant({ ...input, existing: grant })).rejects.toMatchObject({
      repoFullName: additional.fullName,
      cause: new Error('repository_unavailable'),
    });
    expect(resolve).toHaveBeenLastCalledWith(primaryScope);
    expect(issue).not.toHaveBeenCalled();
  });

  it('reuses a recent positive check only for the selected repository and rejects a replacement ID after expiry', async () => {
    const { input, resolve, issue } = hostedPreparation();
    const { grant } = await prepareCredentialGrant(input);
    const persisted = persistedSessionCredentialGrantSchema.parse(
      JSON.parse(JSON.stringify(grant))
    );
    issue.mockClear();
    resolve.mockClear();
    const request = {
      env: input.env,
      grant: persisted,
      credential: grant.scm?.alias ?? '',
      url: `https://github.com/${additional.fullName}.git/info/refs?service=git-upload-pack`,
      method: 'GET',
      outboundContainerId: 'allocation-binding',
    };
    const warm = await resolveSessionCredential({ ...request, now: 30_999 });
    expect(warm).toMatchObject({
      credential: `kgh2.${additional.fullName}`,
    });
    if (!warm) throw new Error('Missing warm grant');
    expect(resolve).not.toHaveBeenCalled();

    resolve.mockResolvedValueOnce({ success: true, primary: additional, additional: [] });
    const renewed = await resolveSessionCredential({ ...request, grant: warm.grant, now: 31_000 });
    expect(renewed).toMatchObject({ credential: `kgh2.${additional.fullName}` });
    if (!renewed) throw new Error('Missing renewed grant');
    expect(resolve).toHaveBeenCalledExactlyOnceWith({
      ...primaryScope,
      primaryRepo: additional.fullName,
      additionalRepositoryIds: [],
    });
    await expect(
      resolveSessionCredential({ ...request, grant: renewed.grant, now: 31_001 })
    ).resolves.toMatchObject({ credential: `kgh2.${additional.fullName}` });
    expect(resolve).toHaveBeenCalledTimes(1);

    resolve.mockResolvedValueOnce({ success: false, reason: 'access_denied' });
    await expect(
      resolveSessionCredential({
        ...request,
        grant: renewed.grant,
        url: `https://github.com/${primary.fullName}.git/info/refs?service=git-upload-pack`,
        now: 31_001,
      })
    ).resolves.toBeNull();
    expect(resolve).toHaveBeenLastCalledWith({ ...primaryScope, additionalRepositoryIds: [] });

    resolve.mockResolvedValueOnce({
      success: true,
      primary: { ...additional, id: additional.id + 100 },
      additional: [],
    });
    await expect(
      resolveSessionCredential({ ...request, grant: renewed.grant, now: 61_000 })
    ).resolves.toBeNull();
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(issue).not.toHaveBeenCalled();
  });

  it('fails closed when the hosted authorization RPC is missing', async () => {
    const { input, issue } = hostedPreparation();
    Object.assign(input.env, { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } });
    await expect(prepareCredentialGrant(input)).rejects.toMatchObject({
      cause: new Error('temporarily_unavailable'),
    });
    expect(issue).not.toHaveBeenCalled();
  });

  it('reauthorizes before issuing a capability for a different container even inside the cache window', async () => {
    const { input, resolve, issue } = hostedPreparation();
    const { grant } = await prepareCredentialGrant(input);
    const outboundContainerId = 'new-allocation-binding';
    resolve.mockClear();
    issue.mockClear();
    resolve.mockResolvedValueOnce({ success: false, reason: 'access_denied' });
    await expect(
      resolveSessionCredential({
        env: input.env,
        grant: { ...grant, outboundContainerId },
        credential: grant.scm?.alias ?? '',
        url: `https://github.com/${additional.fullName}.git/info/refs?service=git-upload-pack`,
        method: 'GET',
        outboundContainerId,
        now: 1_001,
      })
    ).resolves.toBeNull();
    expect(resolve).toHaveBeenCalledExactlyOnceWith({
      ...primaryScope,
      primaryRepo: additional.fullName,
      additionalRepositoryIds: [],
    });
    expect(issue).not.toHaveBeenCalled();
  });

  it('retries a temporary authorization error but fails fast on a definitive denial', async () => {
    const { input, resolve, issue } = hostedPreparation();
    resolve.mockResolvedValueOnce({ success: false, reason: 'temporarily_unavailable' });
    await expect(prepareCredentialGrant(input)).resolves.toMatchObject({
      grant: { additionalRepositories: [expect.anything()] },
    });
    expect(resolve.mock.calls).toEqual([[primaryScope], [primaryScope]]);
    resolve.mockClear();
    issue.mockClear();
    resolve.mockResolvedValueOnce({ success: false, reason: 'access_denied' });
    await expect(prepareCredentialGrant(input)).rejects.toMatchObject({
      cause: new Error('access_denied'),
    });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(primaryScope);
    expect(issue).not.toHaveBeenCalled();
  });

  it('does not start a duplicate broker call when authorization reaches its deadline', async () => {
    vi.useFakeTimers();
    try {
      const { input, resolve, issue } = hostedPreparation();
      resolve.mockImplementation(() => new Promise(() => {}));
      const result = expect(prepareCredentialGrant(input)).rejects.toMatchObject({
        cause: new Error('temporarily_unavailable'),
      });
      await vi.advanceTimersByTimeAsync(23_000);
      await result;
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(issue).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['access_denied', 'repository_unavailable'] as const)(
    'preserves the hosted authorization failure reason %s in diagnostics',
    async reason => {
      const { input, resolve } = hostedPreparation();
      const diagnostic = createGrantDiagnostic();
      resolve.mockResolvedValueOnce({ success: false, reason });
      await expect(prepareCredentialGrant(input, diagnostic)).rejects.toThrow();
      expect(diagnostic.snapshot()).toMatchObject({
        grantPhase: 'broker_authorization',
        grantFailureReason: reason,
      });
    }
  );

  it('rejects a non-installation capability even after confirming access', async () => {
    const { input, issue } = hostedPreparation();
    issue.mockImplementationOnce(async () => ({
      success: true,
      capability: 'kgh2.user',
      source: 'user',
      installationId: '123',
      appType: 'standard',
      gitAuthor: { name: 'Kilo', email: 'bot@example.com' },
    }));
    await expect(prepareCredentialGrant(input)).rejects.toThrow(
      'SCM capability issuance is unavailable'
    );
    expect(issue).toHaveBeenCalledTimes(1);
  });
});

describe('EC2 managed SCM certificate scope', () => {
  const provider = 'aws-ec2';
  it('rejects a custom additional repository before issuing any capability', async () => {
    const input = localPreparation();
    input.provider = provider;
    input.source.repository = { type: 'github', repo: 'acme/widgets' };
    input.environment = {
      repositories: [
        {
          identity: { platform: 'github', repoFullName: 'acme/widgets' },
          repoFullName: 'acme/widgets',
          leaf: 'widgets',
        },
        {
          identity: {
            platform: 'gitlab',
            cloneUrl: 'https://custom.gitlab.example/group/repo.git',
          },
          repoFullName: 'group/repo',
          leaf: 'repo',
        },
      ],
    };
    const issue = vi.fn();
    input.env.GIT_TOKEN_SERVICE = {
      issueGitHubSessionCapability: issue,
    } as unknown as typeof input.env.GIT_TOKEN_SERVICE;
    await expect(prepareCredentialGrant(input)).rejects.toMatchObject({
      reason: 'byoc_aws_scm_host_unsupported',
    });
    expect(issue).not.toHaveBeenCalled();
  });
  it('rejects a custom managed GitLab host before credential issuance', async () => {
    const input = localPreparation();
    input.provider = provider;
    input.source.repository = {
      type: 'gitlab',
      url: 'https://custom.gitlab.example/acme/repo.git',
    };
    const issue = vi.fn();
    input.env.GIT_TOKEN_SERVICE = {
      issueGitLabSessionCapability: issue,
    } as unknown as typeof input.env.GIT_TOKEN_SERVICE;
    await expect(prepareCredentialGrant(input)).rejects.toMatchObject({
      reason: 'byoc_aws_scm_host_unsupported',
    });
    expect(issue).not.toHaveBeenCalled();
  });
});

describe('managed GitLab CLI environment', () => {
  function gitlabPreparation() {
    const input = localPreparation();
    input.source.repository = {
      type: 'gitlab',
      url: 'https://gitlab.example/acme/widgets.git',
    };
    input.payload.env = { GLAB_SEND_TELEMETRY: 'true' };
    const issue = vi.fn().mockResolvedValue({
      success: true,
      capability: 'kgl2.synthetic',
      instanceOrigin: 'https://gitlab.example',
      instanceHost: 'gitlab.example',
      projectPath: 'acme/widgets',
      integrationId: '33333333-3333-4333-8333-333333333333',
      authType: 'oauth',
      identity: { accountId: 'synthetic-account', accountLogin: null },
      glabIsOAuth2: true,
    });
    input.env.GIT_TOKEN_SERVICE = {
      issueGitLabSessionCapability: issue,
    } as unknown as typeof input.env.GIT_TOKEN_SERVICE;
    return { input, issue };
  }

  // glab sends its usage event to an instance-level endpoint the project-scoped
  // capability must refuse, so the grant disables that telemetry.
  it('disables the GitLab CLI telemetry over a profile value', async () => {
    const { input } = gitlabPreparation();
    const { payload } = await prepareCredentialGrant(input);

    expect(payload.env?.GITLAB_HOST).toBe('gitlab.example');
    expect(payload.env?.GLAB_SEND_TELEMETRY).toBe('false');
  });
});

describe('personal commit signing grants', () => {
  const identity = {
    authorizationId: '11111111-1111-4111-8111-111111111111',
    connectionGeneration: '22222222-2222-4222-8222-222222222222',
    signingKeyVersion: 3,
    publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample',
    email: 'user-1+user-1@users.noreply.github.com',
  };
  const signUrl = 'https://worker.example.com/api/git-sign';
  const sandboxId = 'ses-abcdef';
  const githubRepository = {
    type: 'github' as const,
    repo: 'acme/widgets',
    authentication: 'managed' as const,
    allowUserAuthorization: true,
  };

  function unsignedScm(scm: NonNullable<SessionCredentialGrant['scm']>) {
    const copy = { ...scm };
    delete copy.signing;
    return copy;
  }

  async function signedGrant(options: {
    provider?: 'vercel' | 'aws-ec2' | 'cloudflare';
    signing?: typeof identity | null;
    additional?: Array<{ signing?: typeof identity | null }>;
  }): Promise<SessionCredentialGrant> {
    const grant = await boundVercelGrant();
    if (options.provider) grant.provider = options.provider;
    const signing = options.signing === undefined ? identity : options.signing;
    grant.scm = { ...grant.scm!, ...(signing === null ? {} : { signing }) };
    if (options.additional) {
      grant.additionalRepositories = options.additional.map(member => {
        const scm = unsignedScm(grant.scm!);
        return {
          repository: githubRepository,
          scm:
            member.signing === undefined || member.signing === null
              ? scm
              : { ...scm, signing: member.signing },
        };
      });
    }
    return grant;
  }

  /** An SCM root whose capability expired, so a renewal must issue a new one. */
  function expiringScm(signing: typeof identity | null) {
    return {
      purpose: 'github' as const,
      alias: 'kcp2.synthetic',
      gitUrl: 'https://github.com/acme/widgets.git',
      githubAppType: 'standard' as const,
      capability: {
        credential: `${CURRENT_CAPABILITY_PREFIX.github}expired`,
        outboundContainerId: 'allocation-binding',
        issuedAt: 1_000,
        expiresAt: 2_000,
      },
      ...(signing === null ? {} : { signing }),
    };
  }

  it('reads one identity when every managed root agrees', async () => {
    const grant = await signedGrant({ additional: [{ signing: identity }] });
    expect(grantGitSigning(grant)).toEqual(identity);
  });

  it('refuses a grant with an unsigned or differently keyed root', async () => {
    expect(grantGitSigning(await signedGrant({ additional: [{ signing: null }] }))).toBeNull();
    expect(
      grantGitSigning(
        await signedGrant({
          additional: [{ signing: { ...identity, publicKey: 'ssh-ed25519 AAAAOther' } }],
        })
      )
    ).toBeNull();
  });

  it('keeps the identity for an AWS grant and refuses a provider with no egress proof', async () => {
    expect(grantGitSigning(await signedGrant({ provider: 'aws-ec2' }))).toEqual(identity);
    expect(grantGitSigning(await signedGrant({ provider: 'cloudflare' }))).toBeNull();
  });

  it('requires every live route to agree on the identity', async () => {
    const first = await signedGrant({});
    const same = await signedGrant({});
    const other = await signedGrant({ signing: { ...identity, signingKeyVersion: 4 } });
    const unsigned = await signedGrant({ signing: null });
    expect(unanimousWorkspaceGitSigning([first, same])).toEqual(identity);
    expect(unanimousWorkspaceGitSigning([first, other])).toBeNull();
    expect(unanimousWorkspaceGitSigning([first, unsigned])).toBeNull();
    expect(unanimousWorkspaceGitSigning([])).toBeNull();
  });

  it('projects signing only when the caller supplies it', async () => {
    const grant = await signedGrant({});
    expect(sessionCredentialsPayloadFromGrant(grant, sessionId).git?.signing).toBeUndefined();
    expect(
      sessionCredentialsPayloadFromGrant(grant, sessionId, {
        publicKey: identity.publicKey,
        email: identity.email,
        signUrl,
      }).git?.signing
    ).toEqual({ publicKey: identity.publicKey, email: identity.email, signUrl });
  });

  it('keeps the personal identity on a capability a personal authorization issued', async () => {
    const issue = vi.fn().mockResolvedValue({
      success: true,
      capability: `${CURRENT_CAPABILITY_PREFIX.github}synthetic`,
      installationId: '1',
      accountLogin: 'user-1',
      appType: 'standard',
      source: 'user',
      gitAuthor: { name: 'user-1', email: identity.email },
      gitSigning: identity,
    });
    const scm = await refreshScmCapability(
      { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } as never },
      { userId: 'user-1', sandboxId, provider: 'vercel' },
      githubRepository,
      'allocation-binding',
      1_000
    );
    expect(scm.signing).toEqual(identity);
  });

  it.each(['vercel', 'cloudflare-containers', 'aws-ec2'] as const)(
    'validates a prepared %s grant when the broker signing grant includes githubUserId',
    async provider => {
      const input = localPreparation();
      input.provider = provider;
      input.source.createdOnPlatform = 'cloud-agent-web';
      input.source.repository = { type: 'github', repo: 'acme/widgets' };
      const issue = vi.fn().mockResolvedValue({
        success: true,
        capability: `${CURRENT_CAPABILITY_PREFIX.github}synthetic`,
        installationId: '1',
        accountLogin: 'user-1',
        appType: 'standard',
        source: 'user',
        gitAuthor: { name: 'user-1', email: identity.email },
        gitSigning: { ...identity, githubUserId: '101' },
      });
      input.env.GIT_TOKEN_SERVICE = {
        issueGitHubSessionCapability: issue,
      } as unknown as typeof input.env.GIT_TOKEN_SERVICE;

      const { grant } = await prepareCredentialGrant(input);

      expect(grant.scm?.signing).toEqual(identity);
      expect(grantGitSigning(grant)).toEqual(identity);
    }
  );

  it('keeps the stored identity on a renewal that seals the same key', async () => {
    const issue = vi.fn().mockResolvedValue({
      success: true,
      capability: `${CURRENT_CAPABILITY_PREFIX.github}renewed`,
      installationId: '1',
      accountLogin: 'user-1',
      appType: 'standard',
      source: 'user',
      gitAuthor: { name: 'user-1', email: identity.email },
      gitSigning: identity,
    });
    const renewed = await refreshScmCapability(
      { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } as never },
      { userId: 'user-1', sandboxId, provider: 'vercel' },
      githubRepository,
      'allocation-binding',
      5_000,
      expiringScm(identity)
    );
    expect(renewed.signing).toEqual(identity);
    expect(renewed.capability?.credential).toBe(`${CURRENT_CAPABILITY_PREFIX.github}renewed`);
  });

  it('drops the identity on a renewal that seals a rotated key', async () => {
    const rotated = {
      ...identity,
      signingKeyVersion: identity.signingKeyVersion + 1,
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIRotated',
    };
    const issue = vi.fn().mockResolvedValue({
      success: true,
      capability: `${CURRENT_CAPABILITY_PREFIX.github}rotated`,
      installationId: '1',
      accountLogin: 'user-1',
      appType: 'standard',
      source: 'user',
      gitAuthor: { name: 'user-1', email: rotated.email },
      gitSigning: rotated,
    });
    const renewed = await refreshScmCapability(
      { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } as never },
      { userId: 'user-1', sandboxId, provider: 'vercel' },
      githubRepository,
      'allocation-binding',
      5_000,
      expiringScm(identity)
    );
    expect(renewed.signing).toBeUndefined();
    expect(renewed.capability?.credential).toBe(`${CURRENT_CAPABILITY_PREFIX.github}rotated`);
  });

  it('never adds signing authority to a renewal of an unsigned grant', async () => {
    const issue = vi.fn().mockResolvedValue({
      success: true,
      capability: `${CURRENT_CAPABILITY_PREFIX.github}unsigned`,
      installationId: '1',
      accountLogin: 'user-1',
      appType: 'standard',
      source: 'user',
      gitAuthor: { name: 'user-1', email: identity.email },
      gitSigning: identity,
    });
    const renewed = await refreshScmCapability(
      { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } as never },
      { userId: 'user-1', sandboxId, provider: 'vercel' },
      githubRepository,
      'allocation-binding',
      5_000,
      expiringScm(null)
    );
    expect(renewed.signing).toBeUndefined();
  });

  it('drops the identity for an installation authorization or a provider with no egress proof', async () => {
    const issue = vi.fn().mockResolvedValue({
      success: true,
      capability: `${CURRENT_CAPABILITY_PREFIX.github}synthetic`,
      installationId: '1',
      accountLogin: 'o-r',
      appType: 'standard',
      source: 'installation',
      gitAuthor: { name: 'o-r', email: 'bot@example.com' },
      gitSigning: identity,
    });
    const env = { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: issue } as never };
    const installation = await refreshScmCapability(
      env,
      { userId: 'user-1', sandboxId, provider: 'vercel' },
      githubRepository,
      'allocation-binding',
      1_000
    );
    expect(installation.signing).toBeUndefined();

    const personal = vi.fn().mockResolvedValue({
      success: true,
      capability: `${CURRENT_CAPABILITY_PREFIX.github}synthetic`,
      installationId: '1',
      accountLogin: 'user-1',
      appType: 'standard',
      source: 'user',
      gitAuthor: { name: 'user-1', email: identity.email },
      gitSigning: identity,
    });
    const unproven = await refreshScmCapability(
      { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: personal } as never },
      { userId: 'user-1', sandboxId, provider: 'cloudflare' },
      githubRepository,
      'allocation-binding',
      1_000
    );
    expect(unproven.signing).toBeUndefined();

    // An AWS sandbox keeps the identity: its stack proxy proves egress at signing time.
    const aws = await refreshScmCapability(
      { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: personal } as never },
      { userId: 'user-1', sandboxId, provider: 'aws-ec2' },
      githubRepository,
      'allocation-binding',
      1_000
    );
    expect(aws.signing).toEqual(identity);
  });
});
