import {
  DEFAULT_SESSION_SORT,
  type TimestampSessionSortBy,
  timestampSessionSortBySchema,
} from '@kilocode/session-ingest-contracts';

/**
 * The timestamp fields the mobile agent-sessions list/search helpers support as
 * `orderBy`. `activity` is intentionally excluded: the mobile client re-sorts
 * and date-groups loaded pages with `getAgentSessionTimestamp`, which only
 * knows `created_at` and `updated_at`.
 */
export type AgentSessionSortBy = TimestampSessionSortBy;

export const DEFAULT_AGENT_SESSION_SORT: AgentSessionSortBy = DEFAULT_SESSION_SORT;

/**
 * Order used by the two session-list pages (live and history). They offer no
 * sort control, so both order by creation time. Home and the Share gate keep
 * `updated_at` — they pass it explicitly.
 */
export const SESSION_LIST_SORT: AgentSessionSortBy = 'created_at';

/**
 * Coerce arbitrary persisted/legacy/unknown input into a known sort value.
 * Anything that isn't a recognized field falls back to the default so a bad
 * SecureStore record can never crash the list.
 */
export function parseAgentSessionSortBy(value: unknown): AgentSessionSortBy {
  const result = timestampSessionSortBySchema.safeParse(value);
  return result.success ? result.data : DEFAULT_AGENT_SESSION_SORT;
}

type AgentSessionTimestamps = { created_at: string; updated_at: string };

/**
 * Pick which timestamp string drives ordering and relative-time display
 * for the given sort. Defensive fallback to `updated_at` for a non-`SortBy`
 * input so callers that interpolate from a wider value type can't break the
 * row's meta label.
 */
export function getAgentSessionTimestamp(
  session: AgentSessionTimestamps,
  sortBy: AgentSessionSortBy
): string {
  if (sortBy === 'created_at') {
    return session.created_at;
  }
  return session.updated_at;
}
