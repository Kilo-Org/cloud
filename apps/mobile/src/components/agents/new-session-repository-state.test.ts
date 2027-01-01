/* eslint-disable max-lines -- one suite per repository-state helper: provider status, grouping, and branch state share the same fixtures */
import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  dedupeRepositoriesByPlatformAndFullName,
  getNewSessionBranchState,
  getSelectedBranchOverride,
  type NewSessionRepository,
  type RepositoryGroup,
  repositoryIdentityKey,
  resetSelectedBranchOverrides,
  resolveBitbucketStatus,
  resolveProviderStatus,
  resolveRepositoryGroups,
  setSelectedBranchOverride,
  subscribeNewSessionBranchState,
} from './new-session-repository-state';

describe('resolveProviderStatus', () => {
  it('returns loading while the provider query is loading', () => {
    expect(
      resolveProviderStatus({
        isLoading: true,
        isError: false,
        integrationInstalled: true,
        repositoryCount: 5,
      })
    ).toBe('loading');
  });

  it('returns loading while the provider query has produced no data yet', () => {
    expect(
      resolveProviderStatus({
        isLoading: false,
        isError: false,
        integrationInstalled: undefined,
        repositoryCount: 0,
      })
    ).toBe('loading');
  });

  it('returns error when the query failed with no cached repos', () => {
    expect(
      resolveProviderStatus({
        isLoading: false,
        isError: true,
        integrationInstalled: undefined,
        repositoryCount: 0,
      })
    ).toBe('error');
  });

  it('keeps cached repos visible after a background refetch error', () => {
    // Cached rows and the integration flag come from the same query data, so a
    // background refetch error that keeps its rows keeps a defined
    // `integrationInstalled` too; `undefined` is reserved for "no data yet".
    expect(
      resolveProviderStatus({
        isLoading: false,
        isError: true,
        integrationInstalled: true,
        repositoryCount: 3,
      })
    ).toBe('repos');
  });

  it('returns connect when the provider is not installed', () => {
    expect(
      resolveProviderStatus({
        isLoading: false,
        isError: false,
        integrationInstalled: false,
        repositoryCount: 0,
      })
    ).toBe('connect');
  });

  it('returns unavailable when an installation exists but cannot list repositories', () => {
    expect(
      resolveProviderStatus({
        isLoading: false,
        isError: false,
        integrationInstalled: false,
        repositoryCount: 0,
        unavailableReason: 'suspended',
      })
    ).toBe('unavailable');
  });

  it('returns connected-empty when installed but no repos are visible', () => {
    expect(
      resolveProviderStatus({
        isLoading: false,
        isError: false,
        integrationInstalled: true,
        repositoryCount: 0,
      })
    ).toBe('connected-empty');
  });

  it('returns repos when installed with repos visible', () => {
    expect(
      resolveProviderStatus({
        isLoading: false,
        isError: false,
        integrationInstalled: true,
        repositoryCount: 3,
      })
    ).toBe('repos');
  });
});

describe('resolveBitbucketStatus', () => {
  it('returns loading while the query is loading', () => {
    expect(
      resolveBitbucketStatus({
        isLoading: true,
        isError: false,
        status: undefined,
        repositoryCount: 0,
      })
    ).toBe('loading');
  });

  it('returns connect for a not_connected status', () => {
    expect(
      resolveBitbucketStatus({
        isLoading: false,
        isError: false,
        status: 'not_connected',
        repositoryCount: 0,
      })
    ).toBe('connect');
  });

  it('returns error for temporarily_unavailable', () => {
    expect(
      resolveBitbucketStatus({
        isLoading: false,
        isError: false,
        status: 'temporarily_unavailable',
        repositoryCount: 0,
      })
    ).toBe('error');
  });

  it('returns connected-empty when available with no repos', () => {
    expect(
      resolveBitbucketStatus({
        isLoading: false,
        isError: false,
        status: 'available',
        repositoryCount: 0,
      })
    ).toBe('connected-empty');
  });

  it('returns repos when available with repos', () => {
    expect(
      resolveBitbucketStatus({
        isLoading: false,
        isError: false,
        status: 'available',
        repositoryCount: 2,
      })
    ).toBe('repos');
  });
});

const github = (fullName: string): NewSessionRepository => ({
  platform: 'github',
  fullName,
  isPrivate: false,
});
const gitlab = (fullName: string): NewSessionRepository => ({
  platform: 'gitlab',
  fullName,
  isPrivate: false,
});

describe('dedupeRepositoriesByPlatformAndFullName', () => {
  it('keeps the same fullName on two platforms as two rows', () => {
    const deduped = dedupeRepositoriesByPlatformAndFullName([
      github('owner/repo'),
      gitlab('owner/repo'),
    ]);
    expect(deduped).toHaveLength(2);
    expect(deduped.map(repo => repo.platform)).toEqual(['github', 'gitlab']);
  });

  it('collapses duplicate rows that share platform and fullName', () => {
    const deduped = dedupeRepositoriesByPlatformAndFullName([
      github('owner/repo'),
      github('owner/repo'),
    ]);
    expect(deduped).toHaveLength(1);
  });

  it('collapses duplicates that differ only by fullName casing', () => {
    const deduped = dedupeRepositoriesByPlatformAndFullName([
      github('Owner/Repo'),
      github('owner/repo'),
    ]);
    expect(deduped).toHaveLength(1);
  });
});

const group = (
  key: RepositoryGroup['key'],
  overrides: Partial<RepositoryGroup> = {}
): RepositoryGroup => ({
  key,
  status: 'repos',
  repositories: [],
  ...overrides,
});

describe('resolveRepositoryGroups', () => {
  const githubRow: NewSessionRepository = {
    platform: 'github',
    fullName: 'owner/repo',
    isPrivate: false,
  };

  it('hides the Bitbucket group when no organization is set', () => {
    const { groups } = resolveRepositoryGroups({
      organizationId: undefined,
      github: group('github', { repositories: [githubRow] }),
      gitlab: group('gitlab', { status: 'connect' }),
      bitbucket: group('bitbucket'),
      recents: [],
    });
    expect(groups.map(g => g.key)).toEqual(
      CODE_REVIEW_PLATFORMS.filter(platform => platform !== 'bitbucket')
    );
  });

  it('orders provider groups in CODE_REVIEW_PLATFORMS order', () => {
    const { groups } = resolveRepositoryGroups({
      organizationId: 'org-1',
      github: group('github'),
      gitlab: group('gitlab'),
      bitbucket: group('bitbucket'),
      recents: [],
    });
    expect(groups.map(g => g.key)).toEqual([...CODE_REVIEW_PLATFORMS]);
  });

  it('keeps GitHub rows when the GitLab group errors', () => {
    const { groups } = resolveRepositoryGroups({
      organizationId: 'org-1',
      github: group('github', { status: 'repos', repositories: [githubRow] }),
      gitlab: group('gitlab', { status: 'error' }),
      bitbucket: group('bitbucket', { status: 'connect' }),
      recents: [],
    });
    const githubGroup = groups.find(g => g.key === 'github');
    const gitlabGroup = groups.find(g => g.key === 'gitlab');
    expect(githubGroup?.status).toBe('repos');
    expect(githubGroup?.repositories).toEqual([githubRow]);
    expect(gitlabGroup?.status).toBe('error');
  });

  it('carries a partial-list notice into the provider group', () => {
    const { groups } = resolveRepositoryGroups({
      organizationId: 'org-1',
      github: group('github', { repositories: [githubRow], notice: 'partial' }),
      gitlab: group('gitlab', { status: 'connect' }),
      bitbucket: group('bitbucket', { status: 'connect' }),
      recents: [],
    });
    expect(groups.find(g => g.key === 'github')?.notice).toBe('partial');
    expect(groups.find(g => g.key === 'gitlab')?.notice).toBeUndefined();
  });
});

const bitbucket = (
  fullName: string,
  workspaceUuid: string,
  repositoryUuid: string
): NewSessionRepository => ({
  platform: 'bitbucket',
  fullName,
  isPrivate: true,
  workspaceUuid,
  repositoryUuid,
});

describe('repositoryIdentityKey', () => {
  it('separates the same fullName on two providers', () => {
    expect(repositoryIdentityKey(github('owner/repo'))).not.toBe(
      repositoryIdentityKey(gitlab('owner/repo'))
    );
  });

  it('separates two same-named Bitbucket rows with different uuids', () => {
    expect(repositoryIdentityKey(bitbucket('team/repo', 'ws-1', 'id-1'))).not.toBe(
      repositoryIdentityKey(bitbucket('team/repo', 'ws-2', 'id-2'))
    );
  });

  it('uses the canonical case- and whitespace-insensitive key for GitHub/GitLab paths', () => {
    expect(repositoryIdentityKey(github('Owner/Repo'))).toBe(
      repositoryIdentityKey(github('  owner/repo  '))
    );
    expect(repositoryIdentityKey(gitlab('Group/Tool'))).toBe(
      repositoryIdentityKey(gitlab('group/tool'))
    );
    expect(repositoryIdentityKey(github('Owner/Repo'))).not.toBe(
      repositoryIdentityKey(gitlab('Owner/Repo'))
    );
  });

  it('keys Bitbucket rows by lowercase UUID pair regardless of display name', () => {
    expect(repositoryIdentityKey(bitbucket('team/old-name', 'WS-1', 'ID-1'))).toBe(
      repositoryIdentityKey(bitbucket('team/new-name', 'ws-1', 'id-1'))
    );
  });
});

describe('new-session branch state', () => {
  beforeEach(() => {
    resetSelectedBranchOverrides();
  });

  it('reports no override until one is chosen, so the provider default is used', () => {
    expect(getSelectedBranchOverride(github('owner/repo'))).toBeNull();
    expect(getSelectedBranchOverride(null)).toBeNull();
  });

  it('returns the branch chosen for that repository', () => {
    setSelectedBranchOverride(github('owner/repo'), 'release/2.0');
    expect(getSelectedBranchOverride(github('owner/repo'))).toBe('release/2.0');
  });

  it('never lets a branch survive onto another repository', () => {
    setSelectedBranchOverride(github('owner/repo'), 'release/2.0');
    // Same name, other provider; other owner; other Bitbucket workspace.
    expect(getSelectedBranchOverride(gitlab('owner/repo'))).toBeNull();
    expect(getSelectedBranchOverride(github('other-owner/repo'))).toBeNull();
    setSelectedBranchOverride(bitbucket('team/repo', 'ws-1', 'id-1'), 'feature');
    expect(getSelectedBranchOverride(bitbucket('team/repo', 'ws-2', 'id-2'))).toBeNull();
  });

  it('drops the override when the default branch is chosen again', () => {
    const repository = github('owner/repo');
    setSelectedBranchOverride(repository, 'release/2.0');
    setSelectedBranchOverride(repository, null);
    expect(getSelectedBranchOverride(repository)).toBeNull();
  });

  it('clears every override on reset and notifies subscribers', () => {
    const listener = vi.fn(() => undefined);
    const unsubscribe = subscribeNewSessionBranchState(listener);
    setSelectedBranchOverride(github('owner/repo'), 'release/2.0');
    expect(listener).toHaveBeenCalledTimes(1);

    resetSelectedBranchOverrides();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(getSelectedBranchOverride(github('owner/repo'))).toBeNull();

    unsubscribe();
    setSelectedBranchOverride(github('owner/repo'), 'release/2.0');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('publishes a new snapshot object only when the state changes', () => {
    const first = getNewSessionBranchState();
    setSelectedBranchOverride(github('owner/repo'), 'release/2.0');
    const second = getNewSessionBranchState();
    expect(second).not.toBe(first);
    setSelectedBranchOverride(github('owner/repo'), 'release/2.0');
    expect(getNewSessionBranchState()).toBe(second);
  });
});
