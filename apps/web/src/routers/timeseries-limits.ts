import { TRPCError } from '@trpc/server';

/** Most points one timeseries answer may hold; a wide split over many buckets reaches it first. */
const MAX_TIMESERIES_ROWS = 50_000;

/** One row past the cap, so a full answer is told apart from a truncated one. */
export const TIMESERIES_QUERY_LIMIT = MAX_TIMESERIES_ROWS + 1;

/** Refuses an oversized series instead of charting a silently truncated one. */
export function assertTimeseriesRowLimit(rowCount: number): void {
  if (rowCount > MAX_TIMESERIES_ROWS) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Too many data points. Choose a shorter date range or a coarser granularity.',
    });
  }
}
