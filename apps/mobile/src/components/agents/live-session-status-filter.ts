import {
  GLANCEABLE_STATUS_KIND_RANK,
  glanceableStatusKind,
  type GlanceableStatusKind,
} from '@kilocode/app-shared/glanceable-agents-snapshot';

/**
 * Read the `status` route parameter as one status kind. Returns null for an
 * absent, empty, or unknown value. A repeated value uses the first entry,
 * matching standard query-parameter handling. Membership comes from the shared
 * rank order, so the filter accepts exactly the kinds the card ranks.
 */
export function parseStatusFilterKind(
  value: string | string[] | undefined
): GlanceableStatusKind | null {
  const raw = Array.isArray(value) ? value[0] : value;
  return GLANCEABLE_STATUS_KIND_RANK.find(kind => kind === raw) ?? null;
}

/**
 * Keep only the sessions that show one status kind. A null kind is "no filter",
 * and returns the same array, so the unfiltered list keeps its identity and the
 * screen's memos stay stable.
 */
export function filterSessionsByStatusKind<T extends { status: string }>(
  sessions: T[],
  kind: GlanceableStatusKind | null
): T[] {
  if (kind === null) {
    return sessions;
  }
  return sessions.filter(session => glanceableStatusKind(session.status) === kind);
}
