/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked module and the module under test are required after the mock registers. */
import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as GitLabHelpers from './gitlab-integration-helpers';
import type {
  getGitLabInstanceUrlForOrganization,
  getGitLabInstanceUrlForUser,
} from './gitlab-integration-helpers';
import type * as Subject from './environment-repository-input';

jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => {
  const actual = jest.requireActual<typeof GitLabHelpers>(
    '@/lib/cloud-agent/gitlab-integration-helpers'
  );
  return {
    ...actual,
    getGitLabInstanceUrlForUser: jest.fn(),
    getGitLabInstanceUrlForOrganization: jest.fn(),
  };
});

const helpers = require('@/lib/cloud-agent/gitlab-integration-helpers') as {
  getGitLabInstanceUrlForUser: typeof getGitLabInstanceUrlForUser;
  getGitLabInstanceUrlForOrganization: typeof getGitLabInstanceUrlForOrganization;
};
const subject = require('@/lib/cloud-agent/environment-repository-input') as typeof Subject;

const getUserInstanceUrl = jest.mocked(helpers.getGitLabInstanceUrlForUser);
const getOrganizationInstanceUrl = jest.mocked(helpers.getGitLabInstanceUrlForOrganization);

describe('toEnvironmentRepositoryEntries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getUserInstanceUrl.mockResolvedValue('https://gitlab.com');
    getOrganizationInstanceUrl.mockResolvedValue('https://gitlab.com');
  });

  test('resolves a personal GitLab instance URL once for a multi-repository batch', async () => {
    getUserInstanceUrl.mockResolvedValue('https://git.example:8443/gitlab');

    const entries = await subject.toEnvironmentRepositoryEntries(
      [
        { platform: 'github', fullName: 'acme/widgets' },
        { platform: 'gitlab', projectPath: 'Group/Tool' },
        { platform: 'gitlab', projectPath: 'group/sub/repo' },
      ],
      'user-1',
      undefined
    );

    expect(getUserInstanceUrl).toHaveBeenCalledTimes(1);
    expect(getUserInstanceUrl).toHaveBeenCalledWith('user-1');
    expect(getOrganizationInstanceUrl).not.toHaveBeenCalled();
    expect(entries).toEqual([
      { platform: 'github', repoFullName: 'acme/widgets' },
      {
        platform: 'gitlab',
        repoFullName: 'Group/Tool',
        gitlabCloneUrl: 'https://git.example:8443/gitlab/Group/Tool.git',
      },
      {
        platform: 'gitlab',
        repoFullName: 'group/sub/repo',
        gitlabCloneUrl: 'https://git.example:8443/gitlab/group/sub/repo.git',
      },
    ]);
  });

  test('resolves an organization GitLab instance URL once for a multi-repository batch', async () => {
    getOrganizationInstanceUrl.mockResolvedValue('https://gitlab.example.com');

    const entries = await subject.toEnvironmentRepositoryEntries(
      [
        { platform: 'gitlab', projectPath: 'group/one' },
        { platform: 'gitlab', projectPath: 'group/two' },
      ],
      'user-1',
      'org-1'
    );

    expect(getOrganizationInstanceUrl).toHaveBeenCalledTimes(1);
    expect(getOrganizationInstanceUrl).toHaveBeenCalledWith('org-1');
    expect(getUserInstanceUrl).not.toHaveBeenCalled();
    expect(entries).toEqual([
      {
        platform: 'gitlab',
        repoFullName: 'group/one',
        gitlabCloneUrl: 'https://gitlab.example.com/group/one.git',
      },
      {
        platform: 'gitlab',
        repoFullName: 'group/two',
        gitlabCloneUrl: 'https://gitlab.example.com/group/two.git',
      },
    ]);
  });

  test('performs no GitLab instance lookup when the batch has no GitLab repositories', async () => {
    const entries = await subject.toEnvironmentRepositoryEntries(
      [
        { platform: 'github', fullName: 'acme/widgets' },
        {
          platform: 'bitbucket',
          fullName: 'acme/gadgets',
          workspaceUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          repositoryUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        },
      ],
      'user-1',
      undefined
    );

    expect(getUserInstanceUrl).not.toHaveBeenCalled();
    expect(getOrganizationInstanceUrl).not.toHaveBeenCalled();
    expect(entries).toEqual([
      { platform: 'github', repoFullName: 'acme/widgets' },
      {
        platform: 'bitbucket',
        repoFullName: 'acme/gadgets',
        bitbucketWorkspaceUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        bitbucketRepositoryUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    ]);
  });

  test('rejects an invalid GitLab project path with BAD_REQUEST', async () => {
    await expect(
      subject.toEnvironmentRepositoryEntries(
        [{ platform: 'gitlab', projectPath: 'group/../evil' }],
        'user-1',
        undefined
      )
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(getUserInstanceUrl).toHaveBeenCalledTimes(1);
  });
});

describe('environmentRepositoryListSchema', () => {
  const repositories = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      platform: 'github' as const,
      fullName: `acme/repo-${index}`,
    }));

  test('accepts the maximum of 100 repositories', () => {
    expect(subject.environmentRepositoryListSchema.safeParse(repositories(100)).success).toBe(true);
  });

  test('rejects 101 repositories', () => {
    expect(subject.environmentRepositoryListSchema.safeParse(repositories(101)).success).toBe(
      false
    );
  });
});
