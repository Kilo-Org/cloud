import { isFavoriteOption } from '@kilocode/app-shared/model-variants';
import type { ModelOption } from './model-option';

export type { ModelOption };

export type ModelOptionGroup = {
  id: string;
  heading: string;
  models: ModelOption[];
};

export const NO_FAVORITES: ReadonlySet<string> = new Set();

export const MODEL_OPTION_ROW_HEIGHT = 56;
export const MODEL_OPTION_HEADING_HEIGHT = 32;
export const MODEL_OPTION_OVERSCAN = 5;

export type IndexedModelOption = {
  model: ModelOption;
  keywords: string[];
  searchText: string;
  normalizedSearchText: string;
};

export type ModelOptionEntry = IndexedModelOption & {
  isFavorite: boolean;
};

export type ModelOptionEntryGroup = {
  id: string;
  heading: string;
  entries: ModelOptionEntry[];
};

export type ModelListLayoutEntry =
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
      model: ModelOption;
      keywords: string[];
      searchText: string;
      isFavorite: boolean;
      top: number;
      height: number;
    };

export type ModelListLayout = {
  entries: ModelListLayoutEntry[];
  totalHeight: number;
};

export type VirtualWindowRange = {
  start: number;
  end: number;
};

type Partition<T> = {
  id: string;
  heading: string;
  items: T[];
};

function partitionModelOptions<T>(
  items: T[],
  getModel: (item: T) => ModelOption,
  isFavorite: (item: T) => boolean,
  preferredModels: ReadonlyArray<string>
): Partition<T>[] {
  const groups: Partition<T>[] = [];
  const favorites: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    if (isFavorite(item)) favorites.push(item);
    else rest.push(item);
  }
  if (favorites.length > 0) {
    groups.push({ id: 'favorites', heading: 'Favorites', items: favorites });
  }

  const groupIndexes = new Map<string, number>();
  const ungrouped: T[] = [];

  for (const item of rest) {
    const model = getModel(item);
    if (!model.providerGroup) {
      ungrouped.push(item);
      continue;
    }

    const groupId = `provider:${model.providerGroup.id}`;
    const existingIndex = groupIndexes.get(groupId);
    if (existingIndex !== undefined) {
      groups[existingIndex].items.push(item);
      continue;
    }

    groupIndexes.set(groupId, groups.length);
    groups.push({ id: groupId, heading: model.providerGroup.label, items: [item] });
  }

  if (ungrouped.length === 0) return groups;

  const preferred: T[] = [];
  const others: T[] = [];
  for (const item of ungrouped) {
    if (preferredModels.includes(getModel(item).id)) preferred.push(item);
    else others.push(item);
  }
  preferred.sort(
    (left, right) =>
      preferredModels.indexOf(getModel(left).id) - preferredModels.indexOf(getModel(right).id)
  );
  others.sort((left, right) => getModel(left).name.localeCompare(getModel(right).name));

  if (preferred.length > 0) {
    groups.push({ id: 'recommended', heading: 'Recommended', items: preferred });
  }
  if (others.length > 0) {
    groups.push({ id: 'all-models', heading: 'All Models', items: others });
  }
  return groups;
}

export function buildModelOptionGroups(
  models: ModelOption[],
  preferredModels: ReadonlyArray<string>,
  favoriteIds: ReadonlySet<string> = NO_FAVORITES
): ModelOptionGroup[] {
  const groups = partitionModelOptions(
    models,
    model => model,
    model => isFavoriteOption(model, favoriteIds),
    preferredModels
  );
  return groups.map(group => ({
    id: group.id,
    heading: group.heading,
    models: group.items,
  }));
}

export function getModelOptionKeywords(model: ModelOption): string[] {
  return Array.from(
    new Set(
      [
        model.name,
        model.displayId ?? (model.providerGroup ? undefined : model.id),
        model.providerGroup?.id,
        model.providerGroup?.label,
        ...(model.searchTerms ?? []),
      ].filter((term): term is string => Boolean(term))
    )
  );
}

/**
 * Precompute each model's search keywords, lowercased search text, and
 * separator-normalized search text once for a catalog. Rows and filters then
 * reuse this index instead of rebuilding keyword arrays on every render.
 */
export function createModelSearchIndex(models: ModelOption[]): IndexedModelOption[] {
  return models.map(model => {
    const keywords = getModelOptionKeywords(model);
    const searchText = keywords.join(' ').toLowerCase();
    return {
      model,
      keywords,
      searchText,
      normalizedSearchText: normalizeSearchText(searchText),
    };
  });
}

type SearchableModelEntry = {
  searchText: string;
  normalizedSearchText?: string;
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

export function filterModelSearchIndex<T extends SearchableModelEntry>(
  entries: T[],
  query: string
): T[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return entries;

  const queries = tokens.map(token => ({
    token,
    normalizedToken: normalizeSearchText(token),
  }));
  return entries.filter(entry => {
    let normalizedSearchText: string | undefined;
    for (const { token, normalizedToken } of queries) {
      if (entry.searchText.includes(token)) continue;
      if (normalizedToken.length === 0) return false;
      normalizedSearchText ??= entry.normalizedSearchText ?? normalizeSearchText(entry.searchText);
      if (!isSubsequence(normalizedSearchText, normalizedToken)) return false;
    }
    return true;
  });
}

export function groupIndexedModelOptions(
  index: IndexedModelOption[],
  preferredModels: ReadonlyArray<string>,
  favoriteIds: ReadonlySet<string> = NO_FAVORITES
): ModelOptionEntryGroup[] {
  const entries = index.map(entry => ({
    ...entry,
    isFavorite: isFavoriteOption(entry.model, favoriteIds),
  }));
  const groups = partitionModelOptions(
    entries,
    entry => entry.model,
    entry => entry.isFavorite,
    preferredModels
  );
  return groups.map(group => ({
    id: group.id,
    heading: group.heading,
    entries: group.items,
  }));
}

export function buildModelListLayout(groups: ModelOptionEntryGroup[]): ModelListLayout {
  const entries: ModelListLayoutEntry[] = [];
  let top = 0;
  for (const group of groups) {
    entries.push({
      type: 'heading',
      key: `heading:${group.id}`,
      groupId: group.id,
      heading: group.heading,
      top,
      height: MODEL_OPTION_HEADING_HEIGHT,
    });
    top += MODEL_OPTION_HEADING_HEIGHT;
    for (const entry of group.entries) {
      entries.push({
        type: 'option',
        key: `option:${group.id}:${entry.model.id}`,
        groupId: group.id,
        model: entry.model,
        keywords: entry.keywords,
        searchText: entry.searchText,
        isFavorite: entry.isFavorite,
        top,
        height: MODEL_OPTION_ROW_HEIGHT,
      });
      top += MODEL_OPTION_ROW_HEIGHT;
    }
  }
  return { entries, totalHeight: top };
}

function firstEntryAtOrAfterOffset(
  entries: ReadonlyArray<{ top: number; height: number }>,
  offset: number
): number {
  let low = 0;
  let high = entries.length - 1;
  let result = entries.length;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const entry = entries[middle];
    if (entry.top + entry.height > offset) {
      result = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  return result;
}

function firstEntryAfterOffset(
  entries: ReadonlyArray<{ top: number; height: number }>,
  offset: number
): number {
  let low = 0;
  let high = entries.length - 1;
  let result = entries.length;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const entry = entries[middle];
    if (entry.top >= offset) {
      result = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  return result;
}

/**
 * Return the half-open index range of layout entries to mount for a viewport,
 * including overscan entries above and below. The range is always clamped to
 * the entry bounds and stays proportional to the viewport, not the catalog.
 */
export function computeVirtualWindowRange(
  entries: ReadonlyArray<{ top: number; height: number }>,
  scrollTop: number,
  viewportHeight: number,
  overscan: number = MODEL_OPTION_OVERSCAN
): VirtualWindowRange {
  if (entries.length === 0) return { start: 0, end: 0 };

  const lastEntry = entries[entries.length - 1];
  const totalHeight = lastEntry.top + lastEntry.height;
  const clampedViewportHeight = Math.max(0, viewportHeight);
  const maxScrollTop = Math.max(0, totalHeight - clampedViewportHeight);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const viewportBottom = clampedScrollTop + clampedViewportHeight;

  const firstVisible = firstEntryAtOrAfterOffset(entries, clampedScrollTop);
  const firstNotVisible = firstEntryAfterOffset(entries, viewportBottom);
  const visibleEnd = Math.max(firstNotVisible, firstVisible + 1);
  const clampedOverscan = Math.max(0, Math.floor(overscan));

  const start = Math.max(0, Math.min(firstVisible, entries.length - 1) - clampedOverscan);
  const end = Math.min(entries.length, visibleEnd + clampedOverscan);
  return { start, end };
}

/**
 * Evaluate a scroll offset against the latest layout and report whether the
 * virtualized index range differs from the range currently mounted. Lists use
 * this to skip React state updates when scrolling within the rendered window.
 */
export function resolveModelListScrollWindow(
  entries: ReadonlyArray<{ top: number; height: number }>,
  scrollTop: number,
  viewportHeight: number,
  pinnedOffset: number,
  renderedRange: VirtualWindowRange
): { range: VirtualWindowRange; changed: boolean } {
  const range = computeVirtualWindowRange(
    entries,
    Math.max(0, scrollTop - pinnedOffset),
    viewportHeight
  );
  return {
    range,
    changed: range.start !== renderedRange.start || range.end !== renderedRange.end,
  };
}
