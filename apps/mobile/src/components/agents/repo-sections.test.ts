import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';
import { describe, expect, it } from 'vitest';

import { REPO_PLATFORM_LABEL_KEYS, type RepoOption } from '@/lib/picker-bridge';
import { buildRepoSections } from './repo-sections';

const github = (fullName: string): RepoOption => ({
  platform: 'github',
  fullName,
  isPrivate: false,
});

const gitlab = (fullName: string): RepoOption => ({
  platform: 'gitlab',
  fullName,
  isPrivate: false,
});

describe('buildRepoSections', () => {
  it('passes Bitbucket rows through with their workspace and repository UUIDs intact', () => {
    const bitbucket: RepoOption = {
      platform: 'bitbucket',
      fullName: 'workspace/repo',
      isPrivate: true,
      workspaceUuid: '00000000-0000-4000-8000-000000000001',
      repositoryUuid: '00000000-0000-4000-8000-000000000002',
    };

    const sections = buildRepoSections({ repositories: [bitbucket], recents: [] });
    const row = sections.find(section => section.key === 'bitbucket')?.repos[0];

    expect(row).toBe(bitbucket);
    expect(row?.workspaceUuid).toBe(bitbucket.workspaceUuid);
    expect(row?.repositoryUuid).toBe(bitbucket.repositoryUuid);
  });

  it('leads with recents and excludes a recent row only from its own provider section', () => {
    const recentGithub = github('Owner/Repo');
    const gitlabSameName = gitlab('Owner/Repo');
    const otherGithub = github('Owner/Other');

    const sections = buildRepoSections({
      repositories: [otherGithub, gitlabSameName, recentGithub],
      recents: [recentGithub],
    });

    expect(sections[0]).toEqual({
      key: 'recents',
      titleKey: 'agentChat.newSession.recentlyUsed',
      repos: [recentGithub],
    });
    const providerKeys = sections.slice(1).map(section => section.key);
    expect(providerKeys).toEqual(
      CODE_REVIEW_PLATFORMS.filter(platform => platform !== 'bitbucket')
    );
    const githubSection = sections.find(section => section.key === 'github');
    const gitlabSection = sections.find(section => section.key === 'gitlab');
    expect(githubSection?.repos).toEqual([otherGithub]);
    expect(gitlabSection?.repos).toEqual([gitlabSameName]);
    expect(githubSection?.titleKey).toBe(REPO_PLATFORM_LABEL_KEYS.github);
    expect(gitlabSection?.titleKey).toBe(REPO_PLATFORM_LABEL_KEYS.gitlab);
  });

  it('omits empty provider and recents sections while preserving provider order', () => {
    const sections = buildRepoSections({
      repositories: [gitlab('group/project'), github('org/repo')],
      recents: [],
    });

    expect(sections.map(section => section.key)).toEqual(['github', 'gitlab']);
    expect(sections.some(section => section.key === 'bitbucket')).toBe(false);
    expect(sections.some(section => section.key === 'recents')).toBe(false);
  });
});
