import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import {
  computeVirtualWindowRange,
  resolveModelListScrollWindow,
  type VirtualWindowRange,
} from '../shared/model-combobox-options';
import { detectGitPlatform, extractRepoFromGitUrl } from './utils/git-utils';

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

export type RepositoryLookup = ReadonlyMap<string, readonly RepositoryOption[]>;

/**
 * Build a case-insensitive repository lookup keyed by full name. Multiple
 * entries are retained for duplicate names across platforms or installations
 * so callers can detect and skip ambiguous matches.
 */
export function createRepositoryLookup(repositories: RepositoryOption[]): RepositoryLookup {
  const lookup = new Map<string, RepositoryOption[]>();
  for (const repo of repositories) {
    const key = repo.fullName.toLowerCase();
    const existing = lookup.get(key);
    if (existing) existing.push(repo);
    else lookup.set(key, [repo]);
  }
  return lookup;
}

export function findUnambiguousRepositoryByUrl(
  lookup: RepositoryLookup,
  url: string
): RepositoryOption | undefined {
  const repoName = extractRepoFromGitUrl(url);
  if (!repoName) return undefined;

  const platform = detectGitPlatform(url);
  const candidates = lookup.get(repoName.toLowerCase());
  if (!candidates) return undefined;

  const matches =
    platform === null ? candidates : candidates.filter(repo => repo.platform === platform);
  return matches.length === 1 ? matches[0] : undefined;
}

export const REPOSITORY_PICKER_ROW_HEIGHT = 32;
export const REPOSITORY_PICKER_HEADING_HEIGHT = 28;
export const REPOSITORY_PICKER_OVERSCAN = 5;
export const REPOSITORY_PICKER_VIEWPORT_HEIGHT = 256;

export type RepositoryPickerGroup = {
  id: string;
  heading?: string;
  repositories: RepositoryOption[];
};

export type RepositoryPickerLayoutEntry =
  | {
      type: 'heading';
      key: string;
      groupId: string;
      heading: string;
      top: number;
      height: number;
    }
  | {
      type: 'option';
      key: string;
      groupId: string;
      repository: RepositoryOption;
      top: number;
      height: number;
    };

export type RepositoryPickerLayout = {
  entries: RepositoryPickerLayoutEntry[];
  totalHeight: number;
};

function searchableRepositoryText(repo: RepositoryOption): string {
  return `${repo.fullName} ${repo.platformAccountLogin ?? ''} ${repo.githubAppType ?? ''} ${repo.platformIntegrationId ?? ''}`;
}

function normalizeSearchText(value: string): string {
  return value.replace(/[^\p{L}\p{N}]+/gu, '');
}

function isSubsequence(haystack: string, needle: string): boolean {
  let position = 0;
  for (const character of needle) {
    const match = haystack.indexOf(character, position);
    if (match === -1) return false;
    position = match + character.length;
  }
  return true;
}

export type RepositorySearchEntry = {
  repository: RepositoryOption;
  searchText: string;
  normalizedSearchTexts: readonly [string, string];
};

export function createRepositorySearchIndex(
  repositories: RepositoryOption[]
): RepositorySearchEntry[] {
  return repositories.map(repository => {
    const searchText = searchableRepositoryText(repository).toLowerCase();
    return {
      repository,
      searchText,
      normalizedSearchTexts: [
        normalizeSearchText(searchText),
        normalizeSearchText(`${repository.fullName} ${repository.platformAccountLogin ?? ''}`),
      ],
    };
  });
}

export function filterRepositorySearchIndex(
  entries: RepositorySearchEntry[],
  query: string
): Set<RepositoryOption> {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = new Set<RepositoryOption>();
  if (tokens.length === 0) {
    for (const entry of entries) matches.add(entry.repository);
    return matches;
  }

  const queries = tokens.map(token => ({
    token,
    normalizedToken: normalizeSearchText(token),
  }));
  for (const entry of entries) {
    let matched = true;
    for (const { token, normalizedToken } of queries) {
      if (entry.searchText.includes(token)) continue;
      if (
        normalizedToken.length === 0 ||
        !entry.normalizedSearchTexts.some(normalizedSearchText =>
          isSubsequence(normalizedSearchText, normalizedToken)
        )
      ) {
        matched = false;
        break;
      }
    }
    if (matched) matches.add(entry.repository);
  }
  return matches;
}

export function buildRepositoryPickerGroups(
  partitions: RepositoryPartitions,
  recentRepos: RepositoryOption[],
  hasMultiplePlatforms: boolean
): RepositoryPickerGroup[] {
  const groups: RepositoryPickerGroup[] = [];
  if (recentRepos.length > 0) {
    groups.push({ id: 'recent', heading: 'Recently used', repositories: recentRepos });
  }

  if (hasMultiplePlatforms || partitions.hasMultipleGitHubAccounts) {
    for (const [account, repositories] of Object.entries(partitions.githubRepoGroups)) {
      if (repositories.length > 0) {
        groups.push({ id: `github:${account}`, heading: account, repositories });
      }
    }
    if (partitions.gitlabRepos.length > 0) {
      groups.push({ id: 'gitlab', heading: 'GitLab', repositories: partitions.gitlabRepos });
    }
    if (partitions.bitbucketRepos.length > 0) {
      groups.push({
        id: 'bitbucket',
        heading: 'Bitbucket',
        repositories: partitions.bitbucketRepos,
      });
    }
    if (partitions.otherRepos.length > 0) {
      groups.push({ id: 'other', heading: 'Other', repositories: partitions.otherRepos });
    }
    return groups;
  }

  if (partitions.filteredUnifiedRepos.length > 0) {
    groups.push({ id: 'all', repositories: partitions.filteredUnifiedRepos });
  }
  return groups;
}

export function filterRepositoryPickerGroups(
  groups: RepositoryPickerGroup[],
  searchIndex: RepositorySearchEntry[],
  query: string
): RepositoryPickerGroup[] {
  if (query.trim().length === 0) return groups;
  const matches = filterRepositorySearchIndex(searchIndex, query);
  const filtered: RepositoryPickerGroup[] = [];
  for (const group of groups) {
    const repositories = group.repositories.filter(repo => matches.has(repo));
    if (repositories.length > 0) filtered.push({ ...group, repositories });
  }
  return filtered;
}

export function buildRepositoryPickerLayout(
  groups: RepositoryPickerGroup[]
): RepositoryPickerLayout {
  const entries: RepositoryPickerLayoutEntry[] = [];
  let top = 0;
  for (const group of groups) {
    if (group.heading) {
      entries.push({
        type: 'heading',
        key: `heading:${group.id}`,
        groupId: group.id,
        heading: group.heading,
        top,
        height: REPOSITORY_PICKER_HEADING_HEIGHT,
      });
      top += REPOSITORY_PICKER_HEADING_HEIGHT;
    }
    for (const repository of group.repositories) {
      entries.push({
        type: 'option',
        key: `option:${group.id}:${repositoryOptionKey(repository)}`,
        groupId: group.id,
        repository,
        top,
        height: REPOSITORY_PICKER_ROW_HEIGHT,
      });
      top += REPOSITORY_PICKER_ROW_HEIGHT;
    }
  }
  return { entries, totalHeight: top };
}

export function computeRepositoryPickerWindow(
  layout: RepositoryPickerLayout,
  scrollTop: number,
  viewportHeight: number = REPOSITORY_PICKER_VIEWPORT_HEIGHT,
  overscan: number = REPOSITORY_PICKER_OVERSCAN
): VirtualWindowRange {
  return computeVirtualWindowRange(layout.entries, scrollTop, viewportHeight, overscan);
}

export function resolveRepositoryPickerScrollWindow(
  layout: RepositoryPickerLayout,
  scrollTop: number,
  viewportHeight: number,
  renderedRange: VirtualWindowRange
): { range: VirtualWindowRange; changed: boolean } {
  return resolveModelListScrollWindow(layout.entries, scrollTop, viewportHeight, 0, renderedRange);
}
