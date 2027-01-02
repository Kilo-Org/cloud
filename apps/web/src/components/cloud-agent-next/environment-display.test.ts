import { describe, expect, it } from '@jest/globals';
import type { EnvironmentSummary } from '@kilocode/cloud-agent-profile';
import { additionalEnvironmentMembers, memberMatchesRepository } from './environment-display';

/** A V1 summary: one repository in the identity scalars. */
type V1Summary = Extract<EnvironmentSummary, { platform: string }>;

function summary(partial: Partial<V1Summary>): EnvironmentSummary {
  return {
    id: 'environment',
    name: 'Environment',
    platform: 'github',
    repoFullName: 'acme/widgets',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
    createdAt: '2026-10-21T00:00:00.000Z',
    updatedAt: '2026-10-21T00:00:00.000Z',
    plainVarCount: 0,
    secretCount: 0,
    commandCount: 0,
    sandboxAllocation: null,
    configurationRevision: 1,
    ...partial,
  };
}

describe('additionalEnvironmentMembers', () => {
  const v1 = summary({ id: 'v1' });
  const v2: EnvironmentSummary = {
    id: 'v2',
    name: 'Group',
    repositories: [
      { platform: 'github', repoFullName: 'acme/api' },
      { platform: 'github', repoFullName: 'acme/widgets' },
      {
        platform: 'gitlab',
        repoFullName: 'group/project',
        gitlabCloneUrl: 'https://gitlab.com/group/project.git',
      },
    ],
    createdAt: '2026-10-21T00:00:00.000Z',
    updatedAt: '2026-10-21T00:00:00.000Z',
    plainVarCount: 0,
    secretCount: 0,
    commandCount: 0,
    sandboxAllocation: null,
    configurationRevision: 1,
  };
  const widgets = { platform: 'github', fullName: 'acme/widgets' } as const;

  it('lists no repositories for a single-repository environment', () => {
    expect(additionalEnvironmentMembers(v1, widgets)).toEqual([]);
    expect(
      additionalEnvironmentMembers(
        summary({
          id: 'gitlab-single',
          platform: 'gitlab',
          repoFullName: 'group/project',
          gitlabCloneUrl: 'https://gitlab.com/group/project.git',
        }),
        { platform: 'gitlab', projectPath: 'group/project' }
      )
    ).toEqual([]);
  });

  it('lists only the repositories beyond the selected one', () => {
    expect(additionalEnvironmentMembers(v2, widgets).map(member => member.repoFullName)).toEqual([
      'acme/api',
      'group/project',
    ]);
    expect(
      additionalEnvironmentMembers(v2, { platform: 'github', fullName: 'Acme/API' }).map(
        member => member.repoFullName
      )
    ).toEqual(['acme/widgets', 'group/project']);
  });

  it('lists every repository when the selected one is absent', () => {
    expect(
      additionalEnvironmentMembers(v2, { platform: 'github', fullName: 'acme/other' })
    ).toHaveLength(3);
  });

  it('matches a Bitbucket member by UUID pair regardless of its name', () => {
    const workspaceUuid = '11111111-1111-4111-8111-111111111111';
    const repositoryUuid = '22222222-2222-4222-8222-222222222222';
    const bitbucketEnvironment: EnvironmentSummary = {
      id: 'bitbucket-group',
      name: 'Group',
      repositories: [
        {
          platform: 'bitbucket',
          repoFullName: 'acme/renamed-widgets',
          bitbucketWorkspaceUuid: workspaceUuid,
          bitbucketRepositoryUuid: repositoryUuid,
        },
        {
          platform: 'bitbucket',
          repoFullName: 'acme/api',
          bitbucketWorkspaceUuid: '33333333-3333-4333-8333-333333333333',
          bitbucketRepositoryUuid: '44444444-4444-4444-8444-444444444444',
        },
      ],
      createdAt: '2026-10-21T00:00:00.000Z',
      updatedAt: '2026-10-21T00:00:00.000Z',
      plainVarCount: 0,
      secretCount: 0,
      commandCount: 0,
      sandboxAllocation: null,
      configurationRevision: 1,
    };
    const selected = {
      platform: 'bitbucket' as const,
      fullName: 'acme/widgets',
      workspaceUuid,
      repositoryUuid,
    };

    expect(additionalEnvironmentMembers(bitbucketEnvironment, selected)).toEqual([
      {
        platform: 'bitbucket',
        repoFullName: 'acme/api',
        gitlabCloneUrl: null,
        bitbucketWorkspaceUuid: '33333333-3333-4333-8333-333333333333',
        bitbucketRepositoryUuid: '44444444-4444-4444-8444-444444444444',
      },
    ]);
  });
});

describe('memberMatchesRepository', () => {
  const bitbucketMember = {
    platform: 'bitbucket' as const,
    repoFullName: 'acme/renamed-widgets',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: '11111111-1111-4111-8111-111111111111',
    bitbucketRepositoryUuid: '22222222-2222-4222-8222-222222222222',
  };
  const bitbucketRepository = {
    platform: 'bitbucket' as const,
    fullName: 'acme/widgets',
    workspaceUuid: '11111111-1111-4111-8111-111111111111',
    repositoryUuid: '22222222-2222-4222-8222-222222222222',
  };

  it('matches Bitbucket UUIDs case-insensitively after a rename', () => {
    expect(memberMatchesRepository(bitbucketMember, bitbucketRepository)).toBe(true);
    expect(
      memberMatchesRepository(bitbucketMember, {
        platform: 'bitbucket',
        fullName: 'acme/widgets',
        workspaceUuid: '11111111-1111-4111-8111-111111111111'.toUpperCase(),
        repositoryUuid: '22222222-2222-4222-8222-222222222222'.toUpperCase(),
      })
    ).toBe(true);
  });

  it('rejects mismatched Bitbucket UUIDs or platforms', () => {
    expect(
      memberMatchesRepository(bitbucketMember, {
        platform: 'bitbucket',
        fullName: 'acme/renamed-widgets',
        workspaceUuid: '33333333-3333-4333-8333-333333333333',
        repositoryUuid: '22222222-2222-4222-8222-222222222222',
      })
    ).toBe(false);
    expect(
      memberMatchesRepository(bitbucketMember, {
        platform: 'bitbucket',
        fullName: 'acme/renamed-widgets',
        workspaceUuid: '11111111-1111-4111-8111-111111111111',
        repositoryUuid: '44444444-4444-4444-8444-444444444444',
      })
    ).toBe(false);
    expect(
      memberMatchesRepository(
        { ...bitbucketMember, bitbucketWorkspaceUuid: null },
        bitbucketRepository
      )
    ).toBe(false);
    expect(
      memberMatchesRepository(bitbucketMember, {
        platform: 'github',
        fullName: 'acme/renamed-widgets',
      })
    ).toBe(false);
  });

  it('matches GitHub and GitLab names as stored', () => {
    expect(
      memberMatchesRepository(
        {
          ...bitbucketMember,
          platform: 'github',
          repoFullName: '  Acme/Widgets  ',
          bitbucketWorkspaceUuid: null,
          bitbucketRepositoryUuid: null,
        },
        { platform: 'github', fullName: 'acme/widgets' }
      )
    ).toBe(true);
    const githubMember = {
      platform: 'github' as const,
      repoFullName: 'acme/widgets',
      gitlabCloneUrl: null,
      bitbucketWorkspaceUuid: null,
      bitbucketRepositoryUuid: null,
    };
    expect(
      memberMatchesRepository(githubMember, { platform: 'github', fullName: 'Acme/Widgets' })
    ).toBe(true);
    expect(
      memberMatchesRepository(
        {
          ...githubMember,
          platform: 'gitlab',
          repoFullName: 'group/project',
          gitlabCloneUrl: 'https://gitlab.com/group/project.git',
        },
        { platform: 'gitlab', projectPath: 'Group/Project' }
      )
    ).toBe(true);
    expect(
      memberMatchesRepository(githubMember, { platform: 'gitlab', projectPath: 'acme/widgets' })
    ).toBe(false);
  });

  it('derives the GitLab member path from its clone URL for comparison', () => {
    expect(
      memberMatchesRepository(
        {
          platform: 'gitlab',
          repoFullName: '  group/stale-name  ',
          gitlabCloneUrl: 'https://GitLab.com/Group/Project.git',
          bitbucketWorkspaceUuid: null,
          bitbucketRepositoryUuid: null,
        },
        { platform: 'gitlab', projectPath: '  group/project  ' }
      )
    ).toBe(true);
    expect(
      memberMatchesRepository(
        {
          platform: 'gitlab',
          repoFullName: 'group/project',
          gitlabCloneUrl: 'https://gitlab.example.com/group/project.git',
          bitbucketWorkspaceUuid: null,
          bitbucketRepositoryUuid: null,
        },
        { platform: 'gitlab', projectPath: 'group/project' }
      )
    ).toBe(true);
  });
});
