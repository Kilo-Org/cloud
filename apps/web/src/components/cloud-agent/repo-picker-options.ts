import {
  computeVirtualWindowRange,
  resolveModelListScrollWindow,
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

export type RepositoryLayoutEntry =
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

export type RepositoryListLayout = {
  entries: RepositoryLayoutEntry[];
  totalHeight: number;
};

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

type RepositoryGroupLayout = {
  group: RepositoryGroup;
  startIndex: number;
  heading: string | null;
  headingTop: number | null;
  optionsTop: number;
};

function repositoryEntryAt(
  groupLayouts: RepositoryGroupLayout[],
  index: number
): RepositoryLayoutEntry {
  for (const layout of groupLayouts) {
    const hasHeading = layout.heading !== null;
    const groupEntryCount = (hasHeading ? 1 : 0) + layout.group.entries.length;
    const localIndex = index - layout.startIndex;
    if (localIndex < 0 || localIndex >= groupEntryCount) continue;

    if (layout.heading !== null && layout.headingTop !== null && localIndex === 0) {
      return {
        type: 'heading',
        key: `heading:${layout.group.id}`,
        groupId: layout.group.id,
        heading: layout.heading,
        top: layout.headingTop,
        height: REPOSITORY_HEADING_HEIGHT,
      };
    }

    const optionIndex = localIndex - (hasHeading ? 1 : 0);
    const repository = layout.group.entries[optionIndex];
    return {
      type: 'option',
      key: `option:${layout.group.id}:${repository.platform}:${repository.id}:${repository.fullName}`,
      groupId: layout.group.id,
      repository,
      top: layout.optionsTop + optionIndex * REPOSITORY_ROW_HEIGHT,
      height: REPOSITORY_ROW_HEIGHT,
    };
  }
  throw new RangeError(`Repository layout index ${index} is out of range`);
}

function virtualIndex(property: string, length: number): number {
  if (property === '') return -1;
  const index = Number(property);
  return Number.isInteger(index) && index >= 0 && String(index) === property && index < length
    ? index
    : -1;
}

/**
 * Describe a repository list layout without materializing an entry object for
 * every row. The returned `entries` array is a lazy view that only builds
 * entries for the indexes callers actually read, so mounting a virtual window
 * costs work proportional to the window instead of the full catalog.
 */
export function buildRepositoryListLayout(groups: RepositoryGroup[]): RepositoryListLayout {
  const groupLayouts: RepositoryGroupLayout[] = [];
  let entryCount = 0;
  let top = 0;
  for (const group of groups) {
    const startIndex = entryCount;
    const heading = group.heading ?? null;
    const headingTop = heading !== null ? top : null;
    if (headingTop !== null) {
      top += REPOSITORY_HEADING_HEIGHT;
      entryCount += 1;
    }
    const optionsTop = top;
    top += group.entries.length * REPOSITORY_ROW_HEIGHT;
    entryCount += group.entries.length;
    groupLayouts.push({ group, startIndex, heading, headingTop, optionsTop });
  }

  const entries = new Proxy([] as RepositoryLayoutEntry[], {
    get(target, property, receiver) {
      if (property === 'length') return entryCount;
      if (typeof property === 'string') {
        const index = virtualIndex(property, entryCount);
        if (index !== -1) return repositoryEntryAt(groupLayouts, index);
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

export function computeRepositoryWindow(
  layout: RepositoryListLayout,
  scrollTop: number,
  viewportHeight: number = REPOSITORY_VIEWPORT_HEIGHT,
  overscan: number = REPOSITORY_OVERSCAN
): VirtualWindowRange {
  return computeVirtualWindowRange(layout.entries, scrollTop, viewportHeight, overscan);
}

export function resolveRepositoryScrollWindow(
  layout: RepositoryListLayout,
  scrollTop: number,
  viewportHeight: number,
  renderedRange: VirtualWindowRange
): { range: VirtualWindowRange; changed: boolean } {
  return resolveModelListScrollWindow(layout.entries, scrollTop, viewportHeight, 0, renderedRange);
}
