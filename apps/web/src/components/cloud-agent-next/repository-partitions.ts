import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';

export type RepositoryPartitions = {
  githubRepoGroups: Record<string, RepositoryOption[]>;
  hasMultipleGitHubAccounts: boolean;
  gitlabRepos: RepositoryOption[];
  bitbucketRepos: RepositoryOption[];
  otherRepos: RepositoryOption[];
  filteredUnifiedRepos: RepositoryOption[];
};

export function repositoryOptionKey(repo: RepositoryOption): string {
  return `${repo.platform ?? 'other'}:${repo.platformIntegrationId ?? ''}:${repo.id}`;
}

export function partitionRepositories(
  unifiedRepositories: RepositoryOption[],
  recentRepos: RepositoryOption[]
): RepositoryPartitions {
  const recentKeys = new Set(recentRepos.map(repositoryOptionKey));
  const githubRepoGroups = Object.create(null) as Record<string, RepositoryOption[]>;
  const gitlabRepos: RepositoryOption[] = [];
  const bitbucketRepos: RepositoryOption[] = [];
  const otherRepos: RepositoryOption[] = [];
  const filteredUnifiedRepos: RepositoryOption[] = [];

  for (const repo of unifiedRepositories) {
    if (recentKeys.has(repositoryOptionKey(repo))) continue;

    filteredUnifiedRepos.push(repo);

    if (repo.platform === 'github') {
      const account = repo.platformAccountLogin ?? 'GitHub';
      const group = githubRepoGroups[account];
      if (group) {
        group.push(repo);
      } else {
        githubRepoGroups[account] = [repo];
      }
    } else if (repo.platform === 'gitlab') {
      gitlabRepos.push(repo);
    } else if (repo.platform === 'bitbucket') {
      bitbucketRepos.push(repo);
    } else {
      otherRepos.push(repo);
    }
  }

  return {
    githubRepoGroups,
    hasMultipleGitHubAccounts: Object.keys(githubRepoGroups).length > 1,
    gitlabRepos,
    bitbucketRepos,
    otherRepos,
    filteredUnifiedRepos,
  };
}
