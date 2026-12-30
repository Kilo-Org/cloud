export const MODELS_TABLE_VIEWPORT_HEIGHT = 560;
/** Matches the `h-12` minimum height of `TableRow`; rows with extra content can be taller. */
export const MODELS_TABLE_ROW_HEIGHT = 48;
export const MODELS_TABLE_OVERSCAN_ROWS = 8;
export const MODELS_TABLE_ROW_HEIGHT_CACHE_MAX_ENTRIES = 1024;
export const MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS = 5 * 60 * 1000;

export type ModelsTableRowHeightCacheEntry = {
  height: number;
  measuredAt: number;
};

export type ModelsTableRowHeightCache = Map<string, ModelsTableRowHeightCacheEntry>;

export type ModelsTableLayout = {
  start: number;
  end: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
  totalHeight: number;
};

function normalizeRowHeight(height: number) {
  if (!Number.isFinite(height) || height <= 0) return MODELS_TABLE_ROW_HEIGHT;
  return height;
}

export function computeModelsTableLayout(
  rowHeights: readonly number[],
  scrollTop: number,
  viewportHeight = MODELS_TABLE_VIEWPORT_HEIGHT,
  overscanRows = MODELS_TABLE_OVERSCAN_ROWS
): ModelsTableLayout {
  const count = rowHeights.length;
  if (count === 0) {
    return { start: 0, end: 0, topSpacerHeight: 0, bottomSpacerHeight: 0, totalHeight: 0 };
  }
  let totalHeight = 0;
  for (let index = 0; index < count; index += 1) {
    totalHeight += normalizeRowHeight(rowHeights[index]);
  }
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const viewportBottom = clampedScrollTop + viewportHeight;
  let firstVisibleRow = count;
  let lastVisibleRow = 0;
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const height = normalizeRowHeight(rowHeights[index]);
    const nextOffset = offset + height;
    if (firstVisibleRow === count && nextOffset > clampedScrollTop) {
      firstVisibleRow = index;
    }
    if (offset < viewportBottom) lastVisibleRow = index + 1;
    offset = nextOffset;
  }
  const start = Math.max(0, firstVisibleRow - overscanRows);
  const end = Math.min(count, Math.max(lastVisibleRow, start + 1) + overscanRows);
  let prefixToEnd = 0;
  let topSpacerHeight = 0;
  for (let index = 0; index < end; index += 1) {
    if (index === start) topSpacerHeight = prefixToEnd;
    prefixToEnd += normalizeRowHeight(rowHeights[index]);
  }
  return {
    start,
    end,
    topSpacerHeight,
    bottomSpacerHeight: totalHeight - prefixToEnd,
    totalHeight,
  };
}

export function pruneModelsTableRowHeightCache(
  cache: ModelsTableRowHeightCache,
  now: number,
  maxEntries = MODELS_TABLE_ROW_HEIGHT_CACHE_MAX_ENTRIES,
  ttlMs = MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS
) {
  let changed = false;
  for (const [modelId, entry] of cache) {
    if (now - entry.measuredAt > ttlMs) {
      cache.delete(modelId);
      changed = true;
    }
  }
  while (cache.size > maxEntries) {
    const oldestModelId = cache.keys().next().value;
    if (oldestModelId === undefined) break;
    cache.delete(oldestModelId);
    changed = true;
  }
  return changed;
}

export function updateModelsTableRowHeights(
  cache: ModelsTableRowHeightCache,
  measurements: Iterable<readonly [string, number]>,
  now: number,
  maxEntries = MODELS_TABLE_ROW_HEIGHT_CACHE_MAX_ENTRIES,
  ttlMs = MODELS_TABLE_ROW_HEIGHT_CACHE_TTL_MS
) {
  let changed = pruneModelsTableRowHeightCache(cache, now, maxEntries, ttlMs);
  for (const [modelId, height] of measurements) {
    if (!Number.isFinite(height) || height <= 0) continue;
    const normalizedHeight = Math.max(MODELS_TABLE_ROW_HEIGHT, Math.round(height * 100) / 100);
    const previous = cache.get(modelId);
    cache.delete(modelId);
    cache.set(modelId, { height: normalizedHeight, measuredAt: now });
    if (previous?.height !== normalizedHeight) changed = true;
  }
  if (cache.size > maxEntries) {
    changed = pruneModelsTableRowHeightCache(cache, now, maxEntries, ttlMs) || changed;
  }
  return changed;
}

export function readRenderedRowHeight(element: Element): number | null {
  if (typeof element.getBoundingClientRect !== 'function') return null;
  const height = element.getBoundingClientRect()?.height;
  if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return null;
  return height;
}
