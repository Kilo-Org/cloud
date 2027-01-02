import { describe, expect, it } from '@jest/globals';
import {
  addRepository,
  entryToRepository,
  memberKey,
  removeRepository,
  repositoryKey,
  repositoriesForEnvironment,
  sameRepositories,
} from './environment-repositories';

const web = { platform: 'github', fullName: 'Acme/Web' } as const;
const api = { platform: 'github', fullName: 'acme/api' } as const;
const bitbucket = {
  platform: 'bitbucket',
  fullName: 'team/old-name',
  workspaceUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
  repositoryUuid: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB',
} as const;

describe('environment repository list', () => {
  it.each([
    ['https://gitlab.com/Group/Tool.git', 'Group/Tool'],
    ['https://gitlab.example.com/gitlab/Group/Tool.git', 'gitlab/Group/Tool'],
  ])('preserves the GitLab project path from the clone URL: %s', (cloneUrl, projectPath) => {
    const entry = {
      platform: 'gitlab' as const,
      repoFullName: 'group/tool',
      gitlabCloneUrl: cloneUrl,
    };
    const repository = { platform: 'gitlab', projectPath };
    expect(entryToRepository(entry)).toEqual(repository);
    expect(repositoriesForEnvironment({ repositories: [entry] })).toEqual([repository]);
    expect(
      repositoriesForEnvironment({
        ...entry,
        bitbucketWorkspaceUuid: null,
        bitbucketRepositoryUuid: null,
      })
    ).toEqual([repository]);
  });

  it('loads the same editor list for older and newer environments', () => {
    const legacy = {
      platform: 'github' as const,
      repoFullName: 'Acme/Web',
      gitlabCloneUrl: null,
      bitbucketWorkspaceUuid: null,
      bitbucketRepositoryUuid: null,
    };
    expect(repositoriesForEnvironment(legacy)).toEqual([web]);
    expect(
      repositoriesForEnvironment({
        repositories: [{ platform: 'github', repoFullName: 'Acme/Web' }],
      })
    ).toEqual([web]);
    expect(repositoriesForEnvironment({ ...legacy, platform: 'gitlab' })).toEqual([
      { platform: 'gitlab', projectPath: 'Acme/Web' },
    ]);
    expect(
      repositoriesForEnvironment({
        ...legacy,
        platform: 'bitbucket',
        repoFullName: bitbucket.fullName,
        bitbucketWorkspaceUuid: bitbucket.workspaceUuid,
        bitbucketRepositoryUuid: bitbucket.repositoryUuid,
      })
    ).toEqual([bitbucket]);
  });

  it('identifies repositories without case or whitespace, and Bitbucket by UUID pair', () => {
    expect(repositoryKey(web)).toBe(repositoryKey({ platform: 'github', fullName: 'acme/web' }));
    expect(repositoryKey(web)).toBe(
      repositoryKey({ platform: 'github', fullName: '  Acme/Web  ' })
    );
    expect(repositoryKey(web)).not.toBe(
      repositoryKey({ platform: 'gitlab', projectPath: 'acme/web' })
    );
    expect(repositoryKey(bitbucket)).toBe(
      repositoryKey({ ...bitbucket, fullName: 'team/new-name' })
    );
  });

  it('dedupes GitLab repositories by lowercased project path across host and case', () => {
    const first = { platform: 'gitlab', projectPath: 'Group/Tool' } as const;
    const second = { platform: 'gitlab', projectPath: 'group/tool' } as const;
    expect(repositoryKey(first)).toBe(repositoryKey(second));
    expect(repositoryKey({ platform: 'gitlab', projectPath: 'gitlab/Group/Tool' })).not.toBe(
      repositoryKey(first)
    );
    expect(addRepository([first], second)).toEqual([first]);
    expect(
      memberKey({
        platform: 'gitlab',
        repoFullName: 'group/stale',
        gitlabCloneUrl: 'https://gitlab.com/Group/Tool.git',
        bitbucketWorkspaceUuid: null,
        bitbucketRepositoryUuid: null,
      })
    ).toBe(repositoryKey(first));
  });

  it('derives the GitLab project path from the clone URL even when the saved name is stale', () => {
    expect(
      entryToRepository({
        platform: 'gitlab',
        repoFullName: '  group/tool  ',
        gitlabCloneUrl: 'https://gitlab.com/Group/Tool.git',
      })
    ).toEqual({ platform: 'gitlab', projectPath: 'Group/Tool' });
    // A stale name with fewer segments must not truncate the clone URL's path.
    expect(
      entryToRepository({
        platform: 'gitlab',
        repoFullName: 'group/project',
        gitlabCloneUrl: 'https://gitlab.com/group/sub/project.git',
      })
    ).toEqual({ platform: 'gitlab', projectPath: 'group/sub/project' });
    // A stale name that happens to be a path suffix must not act as the base path.
    expect(
      entryToRepository({
        platform: 'gitlab',
        repoFullName: 'sub/project',
        gitlabCloneUrl: 'https://gitlab.com/group/sub/project.git',
      })
    ).toEqual({ platform: 'gitlab', projectPath: 'group/sub/project' });
    expect(
      entryToRepository({
        platform: 'gitlab',
        repoFullName: 'sub/project',
        gitlabCloneUrl: 'https://gitlab.example.com/group/sub/project.git',
      })
    ).toEqual({ platform: 'gitlab', projectPath: 'group/sub/project' });
    // A stale name with more segments still prefers the clone URL's path.
    expect(
      entryToRepository({
        platform: 'gitlab',
        repoFullName: 'group/sub/project',
        gitlabCloneUrl: 'https://gitlab.com/group/project.git',
      })
    ).toEqual({ platform: 'gitlab', projectPath: 'group/project' });
  });

  it('adds a repository once and keeps the order', () => {
    const list = addRepository(addRepository([web], api), { ...web, fullName: 'acme/WEB' });
    expect(list).toEqual([web, api]);
  });

  it('removes a repository by identity', () => {
    expect(removeRepository([web, api], { platform: 'github', fullName: 'ACME/web' })).toEqual([
      api,
    ]);
  });

  it('compares two lists by identity and order', () => {
    expect(sameRepositories([web, api], [{ ...web, fullName: 'acme/web' }, api])).toBe(true);
    expect(sameRepositories([web, api], [api, web])).toBe(false);
    expect(sameRepositories([web], [web, api])).toBe(false);
  });

  it('turns a stored entry into the input shape of each platform', () => {
    expect(entryToRepository({ platform: 'github', repoFullName: 'acme/web' })).toEqual({
      platform: 'github',
      fullName: 'acme/web',
    });
    expect(
      entryToRepository({
        platform: 'gitlab',
        repoFullName: 'group/project',
        gitlabCloneUrl: 'https://gitlab.com/group/project.git',
      })
    ).toEqual({ platform: 'gitlab', projectPath: 'group/project' });
    expect(
      entryToRepository({
        platform: 'bitbucket',
        repoFullName: 'team/repo',
        bitbucketWorkspaceUuid: 'w',
        bitbucketRepositoryUuid: 'r',
      })
    ).toEqual({
      platform: 'bitbucket',
      fullName: 'team/repo',
      workspaceUuid: 'w',
      repositoryUuid: 'r',
    });
  });
});
