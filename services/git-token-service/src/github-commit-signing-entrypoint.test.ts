import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testSts } from './sts-test-fixture';

const serviceMocks = vi.hoisted(() => ({
  signCommitForUser: vi.fn(),
  limit: vi.fn(),
}));

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;

    constructor(_ctx: unknown, env: unknown) {
      this.env = env;
    }
  },
}));

vi.mock('./github-token-service.js', () => ({
  GitHubTokenService: class GitHubTokenService {},
  GitHubRepositoryPermissionsUnavailableError: class GitHubRepositoryPermissionsUnavailableError extends Error {},
  GitHubTokenGenerationError: class GitHubTokenGenerationError extends Error {},
}));
vi.mock('./installation-lookup-service.js', () => ({
  InstallationLookupService: class InstallationLookupService {},
}));
vi.mock('./gitlab-lookup-service.js', () => ({
  GitLabLookupService: class GitLabLookupService {},
}));
vi.mock('./github-user-authorization-service.js', () => ({
  GitHubUserAuthorizationService: class GitHubUserAuthorizationService {
    signCommitForUser = serviceMocks.signCommitForUser;
  },
}));

import {
  GitCommitSigningRPCEntrypoint,
  GitTokenRPCEntrypoint,
  type GitCommitSigningResult,
} from './index.js';
import {
  GitHubSessionCapabilityCodec,
  GitHubSessionCapabilityError,
  type GitHubSessionCapabilitySubject,
} from './github-session-capability.js';

const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';
const AUTHORIZATION_ID = '11111111-1111-4111-8111-111111111111';
const CONNECTION_GENERATION = '22222222-2222-4222-8222-222222222222';
const EMAIL = '42+octocat@users.noreply.github.com';
const COMMIT = new TextEncoder().encode('tree 0123456789abcdef0123456789abcdef01234567\n\n');

const codec = new GitHubSessionCapabilityCodec(KEY);
const signing = {
  authorizationId: AUTHORIZATION_ID,
  githubUserId: '42',
  connectionGeneration: CONNECTION_GENERATION,
  signingKeyVersion: 3,
};

function subject(overrides: Partial<GitHubSessionCapabilitySubject> = {}) {
  return {
    userId: 'user-1',
    outboundContainerId: 'container-1',
    owner: 'acme',
    repo: 'widgets',
    source: 'user',
    identity: {
      installationId: '123',
      accountLogin: 'acme',
      appType: 'standard',
      gitAuthor: { name: 'octocat', email: EMAIL },
    },
    ...overrides,
  } satisfies GitHubSessionCapabilitySubject;
}

function createEntrypoint(): GitCommitSigningRPCEntrypoint {
  return new GitCommitSigningRPCEntrypoint(
    {} as ExecutionContext,
    {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: testSts({ SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: KEY }),
      COMMIT_SIGNING_RATE_LIMITER: { limit: serviceMocks.limit },
    } as never
  );
}

function sign(
  capability: string,
  outboundContainerId = 'container-1'
): Promise<GitCommitSigningResult> {
  return createEntrypoint().signGitCommit({
    capability,
    outboundContainerId,
    commitBytes: COMMIT,
  });
}

beforeEach(() => {
  serviceMocks.limit.mockReset();
  serviceMocks.limit.mockResolvedValue({ success: true });
  serviceMocks.signCommitForUser.mockReset();
  serviceMocks.signCommitForUser.mockResolvedValue({ ok: true, signature: 'signed-bytes' });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GitCommitSigningRPCEntrypoint.signGitCommit', () => {
  it('signs with identities read only from the sealed capability', async () => {
    const capability = codec.issue(subject({ signing }));
    await expect(sign(capability)).resolves.toEqual({
      success: true,
      signature: 'signed-bytes',
    });
    expect(serviceMocks.signCommitForUser).toHaveBeenCalledWith({
      kiloUserId: 'user-1',
      githubUserId: signing.githubUserId,
      authorizationId: signing.authorizationId,
      connectionGeneration: signing.connectionGeneration,
      signingKeyVersion: signing.signingKeyVersion,
      commitBytes: COMMIT,
    });
  });

  it('spends one account quota across sandboxes and never signs past it', async () => {
    serviceMocks.limit.mockResolvedValueOnce({ success: true });
    serviceMocks.limit.mockResolvedValueOnce({ success: false });
    const first = codec.issue(subject({ signing }));
    const second = codec.issue(subject({ signing, outboundContainerId: 'container-2' }));

    await expect(sign(first)).resolves.toMatchObject({ success: true });
    await expect(sign(second, 'container-2')).resolves.toEqual({
      success: false,
      reason: 'quota_exceeded',
    });
    expect(serviceMocks.limit.mock.calls).toEqual([[{ key: 'user-1' }], [{ key: 'user-1' }]]);
    expect(serviceMocks.signCommitForUser).toHaveBeenCalledOnce();
  });

  it('refuses a pre-key capability', async () => {
    const capability = codec.issue(subject());
    await expect(sign(capability)).resolves.toEqual({
      success: false,
      reason: 'signing_not_granted',
    });
    expect(serviceMocks.signCommitForUser).not.toHaveBeenCalled();
  });

  it('refuses a version 3 task capability and never seals signing into it', async () => {
    const capability = codec.issue(
      subject({
        signing,
        taskGrant: {
          revision: 1,
          scopeId: 'scope-1',
          repository: { id: 101, nodeId: 'R_1', owner: 'acme', name: 'widgets' },
          taskRef: 'refs/heads/task',
        },
      })
    );
    expect(codec.decode(capability)).not.toHaveProperty('signing');
    await expect(sign(capability)).resolves.toEqual({
      success: false,
      reason: 'task_capability_not_signable',
    });
  });

  it('refuses an installation capability', async () => {
    const capability = codec.issue(subject({ source: 'installation' }));
    await expect(sign(capability)).resolves.toEqual({
      success: false,
      reason: 'not_a_personal_capability',
    });
  });

  it('refuses a mismatched outbound container', async () => {
    const capability = codec.issue(subject({ signing }));
    await expect(sign(capability, 'another-container')).resolves.toEqual({
      success: false,
      reason: 'container_mismatch',
    });
  });

  it('refuses an expired capability', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
    const capability = codec.issue(subject({ signing }));
    vi.setSystemTime(new Date('2026-12-08T15:00:00Z'));
    await expect(sign(capability)).resolves.toEqual({
      success: false,
      reason: 'expired_capability',
    });
  });

  it('reports a stale grant from the database re-check', async () => {
    serviceMocks.signCommitForUser.mockResolvedValue({ ok: false, reason: 'stale_grant' });
    const capability = codec.issue(subject({ signing }));
    await expect(sign(capability)).resolves.toEqual({
      success: false,
      reason: 'stale_grant',
    });
  });

  it('reports a revoked authorization', async () => {
    serviceMocks.signCommitForUser.mockResolvedValue({ ok: false, reason: 'not_connected' });
    const capability = codec.issue(subject({ signing }));
    await expect(sign(capability)).resolves.toEqual({
      success: false,
      reason: 'not_connected',
    });
  });

  it('hides a storage error behind a fixed reason', async () => {
    serviceMocks.signCommitForUser.mockRejectedValue(
      new Error(
        'Failed query: select * from "user_github_app_tokens" where "kilo_user_id" = $1 params: user-1'
      )
    );
    const capability = codec.issue(subject({ signing }));
    await expect(sign(capability)).resolves.toEqual({
      success: false,
      reason: 'signing_unavailable',
    });
  });

  it('never seals signing into a repository-scoped grant', () => {
    expect(() =>
      codec.issue(subject({ signing, permissionScope: 'repository', source: 'installation' }))
    ).toThrow(GitHubSessionCapabilityError);
  });

  it('does not expose signGitCommit on GitTokenRPCEntrypoint', () => {
    expect(
      (GitTokenRPCEntrypoint.prototype as unknown as Record<string, unknown>).signGitCommit
    ).toBeUndefined();
  });
});
