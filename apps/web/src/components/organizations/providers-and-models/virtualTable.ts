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

export type ModelsTableRowOffsets = {
  /** `offsets[index]` is the total height of the rows before `index`; length is `rowHeights.length + 1`. */
  offsets: number[];
  totalHeight: number;
};

function normalizeRowHeight(height: number) {
  if (!Number.isFinite(height) || height <= 0) return MODELS_TABLE_ROW_HEIGHT;
  return height;
}

export function buildModelsTableRowOffsets(rowHeights: readonly number[]): ModelsTableRowOffsets {
  const count = rowHeights.length;
  const offsets = new Array<number>(count + 1);
  let totalHeight = 0;
  offsets[0] = 0;
  for (let index = 0; index < count; index += 1) {
    totalHeight += normalizeRowHeight(rowHeights[index]);
    offsets[index + 1] = totalHeight;
  }
  return { offsets, totalHeight };
}

function findFirstRowEndingAfter(
  offsets: readonly number[],
  count: number,
  position: number
): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offsets[middle + 1] > position) high = middle;
    else low = middle + 1;
  }
  return low;
}

function findLastVisibleRow(offsets: readonly number[], count: number, bottom: number): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (offsets[middle] >= bottom) high = middle;
    else low = middle + 1;
  }
  return low;
}

export function computeModelsTableLayoutFromOffsets(
  { offsets, totalHeight }: ModelsTableRowOffsets,
  scrollTop: number,
  viewportHeight = MODELS_TABLE_VIEWPORT_HEIGHT,
  overscanRows = MODELS_TABLE_OVERSCAN_ROWS
): ModelsTableLayout {
  const count = offsets.length - 1;
  if (count <= 0) {
    return { start: 0, end: 0, topSpacerHeight: 0, bottomSpacerHeight: 0, totalHeight: 0 };
  }
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const viewportBottom = clampedScrollTop + viewportHeight;
  const firstVisibleRow = findFirstRowEndingAfter(offsets, count, clampedScrollTop);
  const lastVisibleRow = findLastVisibleRow(offsets, count, viewportBottom);
  const start = Math.max(0, firstVisibleRow - overscanRows);
  const end = Math.min(count, Math.max(lastVisibleRow, start + 1) + overscanRows);
  return {
    start,
    end,
    topSpacerHeight: end > start ? offsets[start] : 0,
    bottomSpacerHeight: totalHeight - offsets[end],
    totalHeight,
  };
}

export function computeModelsTableLayout(
  rowHeights: readonly number[],
  scrollTop: number,
  viewportHeight = MODELS_TABLE_VIEWPORT_HEIGHT,
  overscanRows = MODELS_TABLE_OVERSCAN_ROWS
): ModelsTableLayout {
  return computeModelsTableLayoutFromOffsets(
    buildModelsTableRowOffsets(rowHeights),
    scrollTop,
    viewportHeight,
    overscanRows
  );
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
