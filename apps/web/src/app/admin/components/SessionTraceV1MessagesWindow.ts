export const V1_TRACE_ROW_STRIDE = 160;
export const V1_TRACE_OVERSCAN = 4;
export const V1_TRACE_VIEWPORT_HEIGHT = 640;

export type V1TraceMessageWindow = {
  start: number;
  end: number;
};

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
  const count = Number.isFinite(itemCount) ? Math.max(0, Math.floor(itemCount)) : 0;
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
