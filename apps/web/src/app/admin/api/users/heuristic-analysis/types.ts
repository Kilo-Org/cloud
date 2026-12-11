import type { MicrodollarUsageView } from '@kilocode/db/schema';

export type ApiResponse = GroupedDataResponse | PaginatedRawDataResponse;
export type UsageForTableDisplay = MicrodollarUsageView & {
  is_ja4_whitelisted: boolean;
};

export type TimeDimension = 'day' | 'week' | 'month';
export type GroupByDimension = TimeDimension | 'model' | 'feature';

export const TIME_WINDOW_OPTIONS = ['7d', '30d', '90d', 'all'] as const;
export type TimeWindow = (typeof TIME_WINDOW_OPTIONS)[number];
export const DEFAULT_TIME_WINDOW: TimeWindow = '7d';

export type GroupedData = {
  /** The group's value per requested dimension; null when the row has none. */
  groups: Partial<Record<GroupByDimension, string | null>>;
  count: number;
  costDollars: number;
  inputTokens: number;
  outputTokens: number;
};

export type RawPaginationMetadata = {
  page: number;
  limit: number;
  hasMore: boolean;
};

export type PaginatedRawDataResponse = {
  data: UsageForTableDisplay[];
  pagination: RawPaginationMetadata;
  classificationPerformed?: boolean;
};

export type GroupedDataResponse = {
  data: GroupedData[];
  /** True when the groups exceeded the server cap and only the first ones were returned. */
  truncated: boolean;
  /** Exclusive end, as an ISO string, of the built usage the groups cover; null when nothing is built. */
  usageThrough: string | null;
  classificationPerformed?: boolean;
};

export type HeuristicAnalysisResponse =
  | { error: string }
  | GroupedDataResponse
  | PaginatedRawDataResponse;
