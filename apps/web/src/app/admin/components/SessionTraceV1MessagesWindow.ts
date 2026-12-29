export const V1_TRACE_ROW_STRIDE = 160;
export const V1_TRACE_OVERSCAN = 4;
export const V1_TRACE_VIEWPORT_HEIGHT = 640;
export const V1_TRACE_HEIGHT_CACHE_MAX_ENTRIES = 5000;
export const V1_TRACE_HEIGHT_CACHE_TTL_MS = 5 * 60 * 1000;

export type V1TraceMessageWindow = {
  start: number;
  end: number;
};

export type V1TraceMessageLayoutWindow = V1TraceMessageWindow & {
  topOffset: number;
  bottomOffset: number;
  totalHeight: number;
};

function sanitizeCount(itemCount: number): number {
  return Number.isFinite(itemCount) ? Math.max(0, Math.floor(itemCount)) : 0;
}

function sanitizeHeight(height: number | undefined, fallback: number): number {
  return typeof height === 'number' && Number.isFinite(height) && height > 0 ? height : fallback;
}

/**
 * Return the half-open range of V1 trace messages to mount for a viewport,
 * including overscan rows above and below. The window stays bounded by the
 * viewport height and overscan regardless of the transcript length.
 */
export function computeV1TraceMessageWindow(
  itemCount: number,
  scrollTop: number,
  viewportHeight: number = V1_TRACE_VIEWPORT_HEIGHT,
  rowStride: number = V1_TRACE_ROW_STRIDE,
  overscan: number = V1_TRACE_OVERSCAN
): V1TraceMessageWindow {
  const count = sanitizeCount(itemCount);
  if (count === 0) return { start: 0, end: 0 };

  const stride = Number.isFinite(rowStride) && rowStride > 0 ? rowStride : V1_TRACE_ROW_STRIDE;
  const safeScrollTop = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
  const safeViewportHeight = Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0;
  const safeOverscan = Number.isFinite(overscan) ? Math.max(0, Math.floor(overscan)) : 0;

  const totalHeight = count * stride;
  const maxScrollTop = Math.max(0, totalHeight - safeViewportHeight);
  const clampedScrollTop = Math.min(safeScrollTop, maxScrollTop);
  const firstVisible = Math.floor(clampedScrollTop / stride);
  const visibleRows = Math.ceil(safeViewportHeight / stride);

  const start = Math.max(0, firstVisible - safeOverscan);
  const end = Math.min(count, firstVisible + visibleRows + safeOverscan);
  return { start, end };
}

/**
 * Build cumulative row offsets for variable-height messages. Unmeasured rows
 * fall back to the fixed stride so the transcript always has a stable height.
 */
export function buildV1TraceRowOffsets(
  itemCount: number,
  getRowHeight: (index: number) => number | undefined,
  fallbackHeight: number = V1_TRACE_ROW_STRIDE
): number[] {
  const count = sanitizeCount(itemCount);
  const fallback =
    Number.isFinite(fallbackHeight) && fallbackHeight > 0 ? fallbackHeight : V1_TRACE_ROW_STRIDE;
  const offsets = new Array<number>(count + 1);
  offsets[0] = 0;
  for (let index = 0; index < count; index += 1) {
    const height = sanitizeHeight(getRowHeight(index), fallback);
    offsets[index + 1] = (offsets[index] ?? 0) + height;
  }
  return offsets;
}

/**
 * Find the index of the row that contains the given vertical offset.
 */
export function findV1TraceRowIndexAtOffset(offsets: readonly number[], offset: number): number {
  const count = Math.max(0, offsets.length - 1);
  if (count === 0) return 0;
  const safeOffset = Number.isFinite(offset) ? Math.max(0, offset) : 0;

  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((offsets[mid] ?? 0) <= safeOffset) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return Math.max(0, Math.min(count - 1, low - 1));
}

/**
 * Compute the visible window and spacer offsets from cumulative row offsets.
 * Row heights can vary, so the window is found by binary search instead of
 * assuming a uniform stride.
 */
export function computeV1TraceMessageWindowFromOffsets(
  offsets: readonly number[],
  scrollTop: number,
  viewportHeight: number = V1_TRACE_VIEWPORT_HEIGHT,
  overscan: number = V1_TRACE_OVERSCAN
): V1TraceMessageLayoutWindow {
  const count = Math.max(0, offsets.length - 1);
  if (count === 0) {
    return { start: 0, end: 0, topOffset: 0, bottomOffset: 0, totalHeight: 0 };
  }

  const totalHeight = offsets[count] ?? 0;
  const safeScrollTop = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
  const safeViewportHeight = Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0;
  const safeOverscan = Number.isFinite(overscan) ? Math.max(0, Math.floor(overscan)) : 0;

  const maxScrollTop = Math.max(0, totalHeight - safeViewportHeight);
  const clampedScrollTop = Math.min(safeScrollTop, maxScrollTop);
  const firstVisible = findV1TraceRowIndexAtOffset(offsets, clampedScrollTop);

  const viewportBottom = clampedScrollTop + safeViewportHeight;
  let low = firstVisible + 1;
  let high = count;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((offsets[mid] ?? totalHeight) < viewportBottom) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const lastVisibleExclusive = Math.max(firstVisible + 1, low);

  const start = Math.max(0, firstVisible - safeOverscan);
  const end = Math.min(count, lastVisibleExclusive + safeOverscan);
  return {
    start,
    end,
    topOffset: offsets[start] ?? 0,
    bottomOffset: Math.max(0, totalHeight - (offsets[end] ?? totalHeight)),
    totalHeight,
  };
}

type RowHeightCacheEntry = {
  height: number;
  updatedAt: number;
};

/**
 * Bounded, TTL-expiring row height cache. Least recently used entries are
 * evicted when the maximum size is exceeded and `clear()` invalidates the
 * cache when the transcript changes.
 */
export class V1TraceRowHeightCache {
  private readonly entries = new Map<string, RowHeightCacheEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(
    maxEntries: number = V1_TRACE_HEIGHT_CACHE_MAX_ENTRIES,
    ttlMs: number = V1_TRACE_HEIGHT_CACHE_TTL_MS
  ) {
    this.maxEntries = Number.isFinite(maxEntries) ? Math.max(1, Math.floor(maxEntries)) : 1;
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : V1_TRACE_HEIGHT_CACHE_TTL_MS;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string, now: number = Date.now()): number | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.isExpired(entry, now)) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, { height: entry.height, updatedAt: now });
    return entry.height;
  }

  set(key: string, height: number, now: number = Date.now()): boolean {
    if (!Number.isFinite(height) || height <= 0) return false;
    const existing = this.entries.get(key);
    const hadLiveEntry = existing !== undefined && !this.isExpired(existing, now);
    const changed = !hadLiveEntry || Math.abs((existing?.height ?? 0) - height) > 0.5;

    if (existing) this.entries.delete(key);
    this.entries.set(key, { height, updatedAt: now });
    this.prune(now);
    return changed;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  private isExpired(entry: RowHeightCacheEntry, now: number): boolean {
    return this.ttlMs > 0 && now - entry.updatedAt > this.ttlMs;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && !this.isExpired(entry, now)) break;
      this.entries.delete(key);
    }
  }
}
