import type { MicrodollarUsageView } from '@kilocode/db/schema';
import type { UsageCoverage } from '@/lib/usage-analytics/coverage';

export type ApiResponse = GroupedDataResponse | PaginatedRawDataResponse | SessionsResponse;
export type UsageForTableDisplay = MicrodollarUsageView & {
  is_ja4_whitelisted: boolean;
};

export const TIME_DIMENSIONS = ['day', 'week', 'month', 'total'] as const;
export type TimeDimension = (typeof TIME_DIMENSIONS)[number];
export const OTHER_DIMENSIONS = ['organization', 'model', 'feature'] as const;
export type OtherDimension = (typeof OTHER_DIMENSIONS)[number];
export type GroupByDimension = TimeDimension | OtherDimension;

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
  nextCursor: string | null;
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
  /** The built usage window the groups are read from; null when nothing is built. */
  coverage: UsageCoverage | null;
  classificationPerformed?: boolean;
};

/** One session's totals, for reconciling a charge turn by turn. */
export type SessionSummary = {
  /** Null groups the requests that carry no session id. */
  sessionId: string | null;
  firstAt: string;
  lastAt: string;
  count: number;
  costDollars: number;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheWriteTokens: number;
  /** Distinct served models, alphabetical. */
  models: string[];
  /** Distinct raw user agents, alphabetical. */
  userAgents: string[];
};

export type SessionsResponse = {
  data: SessionSummary[];
  /** True when the sessions exceeded the server cap and only the most recent were returned. */
  truncated: boolean;
};

export type HeuristicAnalysisResponse =
  | { error: string }
  | GroupedDataResponse
  | PaginatedRawDataResponse
  | SessionsResponse;
