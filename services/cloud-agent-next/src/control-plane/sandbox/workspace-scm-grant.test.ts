import { ENVIRONMENT_LIMITS } from '@kilocode/cloud-agent-profile';
import { describe, expect, it } from 'vitest';
import { ScmCapabilityIssueError } from '../../scm-broker/failure.js';
import {
  issueWorkspaceScmGrant,
  workspaceScmGrantSchema,
  workspaceScmIssueFailure,
  workspaceScmTargets,
} from './workspace-scm-grant.js';

function githubEnv(
  answers: Record<string, string | null> = {}
): Parameters<typeof issueWorkspaceScmGrant>[0]['env'] {
  return {
    GIT_TOKEN_SERVICE: {
      issueGitHubSessionCapability: async (params: { githubRepo: string }) => {
        const reason = answers[params.githubRepo];
        return reason === null
          ? {
              success: true,
              capability: `kgh2.${params.githubRepo}`,
              installationId: 1,
              accountLogin: 'acme',
              appType: 'standard',
              source: 'installation',
            }
          : { success: false, reason };
      },
    },
  } as unknown as Parameters<typeof issueWorkspaceScmGrant>[0]['env'];
}

/** Issues a grant for these GitHub repositories, with the broker's answer for each. */
async function issuanceFailure(answers: Record<string, string | null>): Promise<unknown> {
  const names = Object.keys(answers);
  const targets = workspaceScmTargets({
    git: { url: `https://github.com/${names[0]}`, platform: 'github' },
    roots: names.map(name => ({
      directory: `/workspace/${name.split('/')[1]}`,
      repoFullName: name,
      git: { url: `https://github.com/${name}`, platform: 'github' },
    })),
  });
  const env = githubEnv(answers);
  return issueWorkspaceScmGrant({
    env,
    owner: {
      workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
      allocationId: 'allocation-1',
      sandboxId: 'sbx-1',
      userId: 'user-1',
      provider: 'cloudflare-containers',
      outboundContainerId: 'oc_1',
    },
    targets,
    existing: null,
    now: 1_000,
    expiresAt: 2_000,
    deadlineAt: Date.now() + 5_000,
  }).then(
    () => null,
    (error: unknown) => error
  );
}

describe('workspace SCM grant provider contract', () => {
  it('accepts every managed repository provider and refuses retired providers', async () => {
    for (const provider of ['aws-ec2', 'cloudflare-containers'] as const) {
      const grant = await issueWorkspaceScmGrant({
        env: githubEnv({ 'o/r': null }),
        owner: {
          workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
          allocationId: 'allocation-1',
          sandboxId: 'sbx-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          userId: 'user-1',
          provider,
          outboundContainerId: 'oc_1',
        },
        targets: workspaceScmTargets({
          git: { url: 'https://github.com/o/r', platform: 'github' },
        }),
        existing: null,
        now: 1_000,
        expiresAt: 2_000,
        deadlineAt: Date.now() + 5_000,
      });
      expect(workspaceScmGrantSchema.safeParse(grant).success).toBe(true);
      for (const retired of ['cloudflare', 'vercel']) {
        expect(workspaceScmGrantSchema.safeParse({ ...grant, provider: retired }).success).toBe(
          false
        );
      }
    }
  });

  it('holds at most one fewer additional repository than an environment may hold', async () => {
    const grant = await issueWorkspaceScmGrant({
      env: githubEnv({ 'o/r': null }),
      owner: {
        workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
        allocationId: 'allocation-1',
        sandboxId: 'sbx-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        userId: 'user-1',
        provider: 'cloudflare-containers',
        outboundContainerId: 'oc_1',
      },
      targets: workspaceScmTargets({
        git: { url: 'https://github.com/o/r', platform: 'github' },
      }),
      existing: null,
      now: 1_000,
      expiresAt: 2_000,
      deadlineAt: Date.now() + 5_000,
    });
    const additional = { repository: grant.repository, scm: grant.scm };
    expect(
      workspaceScmGrantSchema.safeParse({
        ...grant,
        additionalRepositories: Array.from(
          { length: ENVIRONMENT_LIMITS.MAX_REPOSITORIES - 1 },
          () => additional
        ),
      }).success
    ).toBe(true);
    expect(
      workspaceScmGrantSchema.safeParse({
        ...grant,
        additionalRepositories: Array.from(
          { length: ENVIRONMENT_LIMITS.MAX_REPOSITORIES },
          () => additional
        ),
      }).success
    ).toBe(false);
  });

  it('refuses more total repositories than an environment may hold before any broker call', async () => {
    const targets = workspaceScmTargets({
      git: { url: 'https://github.com/acme/repo-0', platform: 'github' },
      roots: Array.from({ length: ENVIRONMENT_LIMITS.MAX_REPOSITORIES }, (_, index) => ({
        directory: `/workspace/repo-${index + 1}`,
        repoFullName: `acme/repo-${index + 1}`,
        git: { url: `https://github.com/acme/repo-${index + 1}`, platform: 'github' as const },
      })),
    });
    await expect(
      issueWorkspaceScmGrant({
        env: githubEnv(),
        owner: {
          workspaceId: 'worktree_11111111-1111-4111-8111-111111111111',
          allocationId: 'allocation-1',
          sandboxId: 'sbx-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          userId: 'user-1',
          provider: 'cloudflare-containers',
          outboundContainerId: 'oc_1',
        },
        targets,
        existing: null,
        now: 1_000,
        expiresAt: 2_000,
        deadlineAt: Date.now() + 5_000,
      })
    ).rejects.toThrow('Invalid workspace repositories');
  });
});

describe('workspace SCM issuance failures', () => {
  it.each([
    [
      'a GitHub repository the installation does not cover',
      new ScmCapabilityIssueError('github', 'repository_not_installed'),
      { code: 'repository_access_denied', retryable: false, reason: 'repository_not_installed' },
    ],
    [
      'no GitHub installation for the repository',
      new ScmCapabilityIssueError('github', 'no_installation_found'),
      { code: 'repository_access_denied', retryable: false, reason: 'no_installation_found' },
    ],
    [
      'two eligible GitHub installations, which the account can already use',
      new ScmCapabilityIssueError(
        'github',
        'no_installation_found',
        'ambiguous_eligible_installations'
      ),
      {
        code: 'repository_credential_unavailable',
        retryable: true,
        reason: 'ambiguous_github_installation',
      },
    ],
    [
      'a GitLab project without an integration',
      new ScmCapabilityIssueError('gitlab', 'no_integration_found'),
      { code: 'repository_access_denied', retryable: false, reason: 'scm_capability_denied' },
    ],
    [
      'a broker outage',
      new ScmCapabilityIssueError('github', 'service_unavailable'),
      {
        code: 'repository_credential_unavailable',
        retryable: true,
        reason: 'scm_capability_unavailable',
      },
    ],
  ])('maps %s', (_case, error, failure) => {
    expect(workspaceScmIssueFailure(error)).toEqual(failure);
  });
});

describe('workspace SCM issuance with several repositories', () => {
  it.each([
    ['the launch repository', { 'o/r': 'service_unavailable', 'o/s': 'repository_not_installed' }],
    [
      'an earlier additional repository',
      { 'o/r': null, 'o/s': 'service_unavailable', 'o/t': 'repository_not_installed' },
    ],
  ])(
    'reports a final refusal over a transient failure of %s',
    async (_case, answers: Record<string, string | null>) => {
      expect(workspaceScmIssueFailure(await issuanceFailure(answers))).toEqual({
        code: 'repository_access_denied',
        retryable: false,
        reason: 'repository_not_installed',
      });
    }
  );

  it('reports a transient failure when no repository is refused', async () => {
    expect(
      workspaceScmIssueFailure(await issuanceFailure({ 'o/r': null, 'o/s': 'service_unavailable' }))
    ).toMatchObject({ retryable: true, reason: 'scm_capability_unavailable' });
  });
});
