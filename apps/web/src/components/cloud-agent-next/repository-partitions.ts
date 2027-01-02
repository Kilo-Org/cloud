import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import {
  buildGroupedVirtualLayout,
  computeGroupedLayoutWindow,
  resolveGroupedLayoutScrollWindow,
  type GroupedVirtualLayout,
  type GroupedVirtualLayoutEntry,
} from '../shared/grouped-virtual-layout';
import {
  isSubsequence,
  normalizeSearchText,
  type VirtualWindowRange,
} from '../shared/model-combobox-options';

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

/** A case-insensitive repository lookup keyed by lowercased full name. */
export type RepositoryLookup = ReadonlyMap<string, readonly RepositoryOption[]>;

/**
 * Derive a lookup from the current repository catalog. Duplicate full names
 * stay grouped so callers can detect ambiguity across integrations.
 */
export function createRepositoryLookup(
  repositories: readonly RepositoryOption[]
): RepositoryLookup {
  const lookup = new Map<string, RepositoryOption[]>();
  for (const repository of repositories) {
    const key = repository.fullName.toLowerCase();
    const existing = lookup.get(key);
    if (existing) existing.push(repository);
    else lookup.set(key, [repository]);
  }
  return lookup;
}

/** Find the single catalog repository matching a URL's name and optional platform. */
export function findUniqueRepository(
  lookup: RepositoryLookup,
  fullName: string,
  platform: RepositoryOption['platform'] | null
): RepositoryOption | undefined {
  const matches = lookup.get(fullName.toLowerCase());
  if (!matches) return undefined;
  let match: RepositoryOption | undefined;
  for (const repository of matches) {
    if (platform !== null && repository.platform !== platform) continue;
    if (match) return undefined;
    match = repository;
  }
  return match;
}

export type RepositoryPickerGroup = {
  id: string;
  heading?: string;
  repositories: RepositoryOption[];
};

/**
 * Order repository groups for the new-session picker: recently used first, then
 * per-account/platform groups when the catalog spans providers or accounts.
 */
export function buildRepositoryPickerGroups(
  partitions: RepositoryPartitions,
  recentRepositories: RepositoryOption[],
  hasMultiplePlatforms: boolean
): RepositoryPickerGroup[] {
  const groups: RepositoryPickerGroup[] = [];
  if (recentRepositories.length > 0) {
    groups.push({ id: 'recent', heading: 'Recently used', repositories: recentRepositories });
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
  } else {
    groups.push({ id: 'all', repositories: partitions.filteredUnifiedRepos });
  }

  return groups;
}

export type RepositorySearchIndexEntry = {
  repository: RepositoryOption;
  searchText: string;
  normalizedSearchTexts: readonly [string, string];
};

export type RepositorySearchIndex = {
  entries: RepositorySearchIndexEntry[];
  byRepository: ReadonlyMap<RepositoryOption, RepositorySearchIndexEntry>;
};

function searchTextForRepository(repository: RepositoryOption): string {
  return [
    repository.fullName,
    repository.platform ?? '',
    repository.platformAccountLogin ?? '',
    repository.githubAppType ?? '',
    repository.platformIntegrationId ?? '',
  ]
    .join(' ')
    .toLowerCase();
}

function createSearchIndexEntry(repository: RepositoryOption): RepositorySearchIndexEntry {
  const searchText = searchTextForRepository(repository);
  return {
    repository,
    searchText,
    normalizedSearchTexts: [
      normalizeSearchText(`${repository.platform ?? ''}:${repository.fullName}`.toLowerCase()),
      normalizeSearchText(repository.fullName.toLowerCase()),
    ],
  };
}

/** Precompute searchable text once for a repository catalog. */
export function createRepositorySearchIndex(
  repositories: readonly RepositoryOption[]
): RepositorySearchIndex {
  const entries = repositories.map(createSearchIndexEntry);
  const byRepository = new Map<RepositoryOption, RepositorySearchIndexEntry>();
  for (const entry of entries) byRepository.set(entry.repository, entry);
  return { entries, byRepository };
}

function searchEntryMatches(
  entry: RepositorySearchIndexEntry,
  queries: ReadonlyArray<{ token: string; normalizedToken: string }>
): boolean {
  for (const { token, normalizedToken } of queries) {
    if (entry.searchText.includes(token)) continue;
    if (
      normalizedToken.length === 0 ||
      !entry.normalizedSearchTexts.some(normalizedSearchText =>
        isSubsequence(normalizedSearchText, normalizedToken)
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Filter every repository in every group before layout/windowing so searches
 * include rows that are currently offscreen. Group order is preserved.
 */
export function filterRepositoryPickerGroups(
  groups: RepositoryPickerGroup[],
  index: RepositorySearchIndex,
  query: string
): RepositoryPickerGroup[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return groups;

  const queries = tokens.map(token => ({
    token,
    normalizedToken: normalizeSearchText(token),
  }));
  const filtered: RepositoryPickerGroup[] = [];
  for (const group of groups) {
    const repositories = group.repositories.filter(repository => {
      const entry = index.byRepository.get(repository);
      return entry !== undefined && searchEntryMatches(entry, queries);
    });
    if (repositories.length > 0) filtered.push({ ...group, repositories });
  }
  return filtered;
}

export const REPOSITORY_PICKER_ROW_HEIGHT = 32;
export const REPOSITORY_PICKER_HEADING_HEIGHT = 28;
export const REPOSITORY_PICKER_OVERSCAN = 5;
export const REPOSITORY_PICKER_VIEWPORT_HEIGHT = 256;

export type RepositoryPickerLayoutEntry = GroupedVirtualLayoutEntry<RepositoryOption>;
export type RepositoryPickerLayout = GroupedVirtualLayout<RepositoryPickerLayoutEntry>;

/**
 * Describe the picker list without materializing an entry object for every
 * row. Callers reading a window only pay for the entries they actually mount.
 */
export function buildRepositoryPickerLayout(
  groups: RepositoryPickerGroup[]
): RepositoryPickerLayout {
  return buildGroupedVirtualLayout<RepositoryPickerGroup, RepositoryOption>({
    groups,
    getHeading: group => group.heading,
    getItems: group => group.repositories,
    headingHeight: REPOSITORY_PICKER_HEADING_HEIGHT,
    rowHeight: REPOSITORY_PICKER_ROW_HEIGHT,
    getGroupId: group => group.id,
    getOptionKey: (groupId, repository) => `option:${groupId}:${repositoryOptionKey(repository)}`,
    outOfRangeMessage: index => `Repository picker layout index ${index} is out of range`,
  });
}

export function computeRepositoryPickerWindow(
  layout: RepositoryPickerLayout,
  scrollTop: number,
  viewportHeight: number = REPOSITORY_PICKER_VIEWPORT_HEIGHT,
  overscan: number = REPOSITORY_PICKER_OVERSCAN
): VirtualWindowRange {
  return computeGroupedLayoutWindow(layout, scrollTop, viewportHeight, overscan);
}

export function resolveRepositoryPickerScrollWindow(
  layout: RepositoryPickerLayout,
  scrollTop: number,
  viewportHeight: number,
  renderedRange: VirtualWindowRange
): { range: VirtualWindowRange; changed: boolean } {
  return resolveGroupedLayoutScrollWindow(layout, scrollTop, viewportHeight, renderedRange);
}
