import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import {
  computeVirtualWindowRange,
  resolveModelListScrollWindow,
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

type GroupLayout = {
  group: RepositoryPickerGroup;
  startIndex: number;
  heading: string | null;
  headingTop: number | null;
  optionsTop: number;
};

function pickerEntryAt(groupLayouts: GroupLayout[], index: number): RepositoryPickerLayoutEntry {
  for (const layout of groupLayouts) {
    const hasHeading = layout.heading !== null;
    const groupEntryCount = (hasHeading ? 1 : 0) + layout.group.repositories.length;
    const localIndex = index - layout.startIndex;
    if (localIndex < 0 || localIndex >= groupEntryCount) continue;

    if (layout.heading !== null && layout.headingTop !== null && localIndex === 0) {
      return {
        type: 'heading',
        key: `heading:${layout.group.id}`,
        groupId: layout.group.id,
        heading: layout.heading,
        top: layout.headingTop,
        height: REPOSITORY_PICKER_HEADING_HEIGHT,
      };
    }

    const optionIndex = localIndex - (hasHeading ? 1 : 0);
    const repository = layout.group.repositories[optionIndex];
    return {
      type: 'option',
      key: `option:${layout.group.id}:${repositoryOptionKey(repository)}`,
      groupId: layout.group.id,
      repository,
      top: layout.optionsTop + optionIndex * REPOSITORY_PICKER_ROW_HEIGHT,
      height: REPOSITORY_PICKER_ROW_HEIGHT,
    };
  }
  throw new RangeError(`Repository picker layout index ${index} is out of range`);
}

function virtualIndex(property: string, length: number): number {
  if (property === '') return -1;
  const index = Number(property);
  return Number.isInteger(index) && index >= 0 && String(index) === property && index < length
    ? index
    : -1;
}

/**
 * Describe the picker list without materializing an entry object for every
 * row. Callers reading a window only pay for the entries they actually mount.
 */
export function buildRepositoryPickerLayout(
  groups: RepositoryPickerGroup[]
): RepositoryPickerLayout {
  const groupLayouts: GroupLayout[] = [];
  let entryCount = 0;
  let top = 0;
  for (const group of groups) {
    const startIndex = entryCount;
    const heading = group.heading ?? null;
    const headingTop = heading !== null ? top : null;
    if (headingTop !== null) {
      top += REPOSITORY_PICKER_HEADING_HEIGHT;
      entryCount += 1;
    }
    const optionsTop = top;
    top += group.repositories.length * REPOSITORY_PICKER_ROW_HEIGHT;
    entryCount += group.repositories.length;
    groupLayouts.push({ group, startIndex, heading, headingTop, optionsTop });
  }

  const entries = new Proxy([] as RepositoryPickerLayoutEntry[], {
    get(target, property, receiver) {
      if (property === 'length') return entryCount;
      if (typeof property === 'string') {
        const index = virtualIndex(property, entryCount);
        if (index !== -1) return pickerEntryAt(groupLayouts, index);
      }
      return Reflect.get(target, property, receiver);
    },
    has(target, property) {
      if (property === 'length') return true;
      if (typeof property === 'string' && virtualIndex(property, entryCount) !== -1) return true;
      return Reflect.has(target, property);
    },
  });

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
