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

export type RepositoryPlatform = 'github' | 'gitlab';

export type RepositoryOption = {
  id: number;
  fullName: string;
  private: boolean;
  platform: RepositoryPlatform;
};

export const REPOSITORY_ROW_HEIGHT = 32;
export const REPOSITORY_HEADING_HEIGHT = 28;
export const REPOSITORY_OVERSCAN = 5;
export const REPOSITORY_VIEWPORT_HEIGHT = 256;

export type IndexedRepository = {
  repository: RepositoryOption;
  searchText: string;
  normalizedSearchTexts: readonly [string, string];
};

export type RepositoryGroup = {
  id: string;
  heading?: string;
  entries: RepositoryOption[];
};

export type RepositoryLayoutEntry = GroupedVirtualLayoutEntry<RepositoryOption>;
export type RepositoryListLayout = GroupedVirtualLayout<RepositoryLayoutEntry>;

export function parseRepositoryKey(value: string): {
  platform: RepositoryPlatform;
  fullName: string;
} {
  const separator = value.indexOf(':');
  const platform = value.slice(0, separator);
  return {
    platform: platform === 'gitlab' ? 'gitlab' : 'github',
    fullName: separator === -1 ? value : value.slice(separator + 1),
  };
}

/**
 * Precompute each repository's search text once for a catalog so filtering
 * does not repeatedly lowercase and rebuild strings on every keystroke.
 */
export function createRepositorySearchIndex(repositories: RepositoryOption[]): IndexedRepository[] {
  return repositories.map(repository => {
    const searchText =
      `${repository.platform}:${repository.fullName} ${repository.fullName} ${repository.platform}`.toLowerCase();
    return {
      repository,
      searchText,
      normalizedSearchTexts: [
        normalizeSearchText(`${repository.platform}:${repository.fullName}`),
        normalizeSearchText(`${repository.fullName} ${repository.platform}`),
      ],
    };
  });
}

export function filterRepositorySearchIndex(
  entries: IndexedRepository[],
  query: string
): RepositoryOption[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return entries.map(entry => entry.repository);

  const queries = tokens.map(token => ({
    token,
    normalizedToken: normalizeSearchText(token),
  }));
  const matches: RepositoryOption[] = [];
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
    if (matched) matches.push(entry.repository);
  }
  return matches;
}

export function groupRepositories(
  repositories: RepositoryOption[],
  hasMultiplePlatforms: boolean
): RepositoryGroup[] {
  if (!hasMultiplePlatforms) {
    return [{ id: 'all', entries: repositories }];
  }
  const groups: RepositoryGroup[] = [];
  for (const platform of ['github', 'gitlab'] as const) {
    const entries = repositories.filter(repository => repository.platform === platform);
    if (entries.length === 0) continue;
    groups.push({
      id: platform,
      heading: platform === 'github' ? 'GitHub' : 'GitLab',
      entries,
    });
  }
  return groups;
}

/**
 * Describe a repository list layout without materializing an entry object for
 * every row. The returned `entries` array is a lazy view that only builds
 * entries for the indexes callers actually read, so mounting a virtual window
 * costs work proportional to the window instead of the full catalog.
 */
export function buildRepositoryListLayout(groups: RepositoryGroup[]): RepositoryListLayout {
  return buildGroupedVirtualLayout<RepositoryGroup, RepositoryOption>({
    groups,
    getHeading: group => group.heading,
    getItems: group => group.entries,
    headingHeight: REPOSITORY_HEADING_HEIGHT,
    rowHeight: REPOSITORY_ROW_HEIGHT,
    getGroupId: group => group.id,
    getOptionKey: (groupId, repository) =>
      `option:${groupId}:${repository.platform}:${repository.id}:${repository.fullName}`,
    outOfRangeMessage: index => `Repository layout index ${index} is out of range`,
  });
}

export function computeRepositoryWindow(
  layout: RepositoryListLayout,
  scrollTop: number,
  viewportHeight: number = REPOSITORY_VIEWPORT_HEIGHT,
  overscan: number = REPOSITORY_OVERSCAN
): VirtualWindowRange {
  return computeGroupedLayoutWindow(layout, scrollTop, viewportHeight, overscan);
}

export function resolveRepositoryScrollWindow(
  layout: RepositoryListLayout,
  scrollTop: number,
  viewportHeight: number,
  renderedRange: VirtualWindowRange
): { range: VirtualWindowRange; changed: boolean } {
  return resolveGroupedLayoutScrollWindow(layout, scrollTop, viewportHeight, renderedRange);
}
