import {
  countGlanceableApprovals,
  countGlanceableSessions,
  type GlanceableAgentsSnapshot,
  type GlanceableSessionRow,
  newestGlanceableResult,
  oldestNeedsInputSince,
  soonestScheduledAt,
} from '@kilocode/app-shared/glanceable-agents-snapshot';

/**
 * What the aggregate surfaces need to know about the sessions this device
 * follows with a session card. `glanceable-ios/session-follow.ts` owns the cards
 * and registers itself here at import. This module imports only app-shared
 * types and pure helpers, so the publisher's and the aggregate sink's test
 * graphs stay free of ActivityKit and the token graph, and Android (which
 * follows nothing) reads the empty default.
 */

/** Live followed cards by status kind; `needsApproval` counts permission waits. */
export type FollowedSessionCounts = {
  running: number;
  needsInput: number;
  needsApproval: number;
  idle: number;
  scheduled: number;
};

export type FollowedSessionsSource = {
  ids(): Iterable<string>;
  counts(): FollowedSessionCounts;
};

const EMPTY_SOURCE: FollowedSessionsSource = {
  ids: () => [],
  counts: () => ({ running: 0, needsInput: 0, needsApproval: 0, idle: 0, scheduled: 0 }),
};

let source: FollowedSessionsSource = EMPTY_SOURCE;

export function setFollowedSessionsSource(next: FollowedSessionsSource | null): void {
  source = next ?? EMPTY_SOURCE;
}

export function getFollowedSessionIds(): ReadonlySet<string> {
  return new Set(source.ids());
}

export function getFollowedSessionCounts(): FollowedSessionCounts {
  return source.counts();
}

/** One tray row the aggregate card can leave out by session id. */
export type FollowableSessionRow = GlanceableSessionRow & {
  id?: string;
  connectionId?: string | null;
  cloudAgentSessionId?: string | null;
};

let snapshotRows: { scopeKey: string; rows: readonly FollowableSessionRow[] } | null = null;

/**
 * Keep the tray rows the publisher built its last snapshot from, so the
 * aggregate card can rebuild its times from the sessions it still counts.
 */
export function rememberSnapshotRows(
  scopeKey: string,
  rows: readonly FollowableSessionRow[]
): void {
  snapshotRows = { scopeKey, rows };
}

/**
 * The rows remembered for `snapshot`, only when their row-derived aggregates
 * describe it. A record kept under a different scope key is never returned, and
 * matching active counts are not enough: the approval count, wait anchor, wake
 * time, and newest-result fact must match too. Other snapshot paths
 * (background/persisted delivery, a follow republish, or a stale transform) can
 * reuse active counts from a different set of rows, and returning those would
 * derive stale times and approval counts for the aggregate card.
 */
export function getSnapshotRows(
  snapshot: GlanceableAgentsSnapshot
): readonly FollowableSessionRow[] | null {
  if (snapshotRows === null || snapshotRows.scopeKey !== snapshot.scopeKey) {
    return null;
  }
  const rows = snapshotRows.rows;
  const counts = countGlanceableSessions(rows);
  const newest = newestGlanceableResult(rows);
  const describes =
    counts.running === snapshot.running &&
    counts.needsInput === snapshot.needsInput &&
    counts.idle === snapshot.idle &&
    counts.scheduled === snapshot.scheduled &&
    countGlanceableApprovals(rows) === snapshot.needsApproval &&
    oldestNeedsInputSince(rows) === snapshot.needsInputSince &&
    soonestScheduledAt(rows) === snapshot.scheduledAt &&
    (newest?.kind ?? null) === snapshot.newestResultKind &&
    (newest?.at ?? null) === snapshot.newestResultAt;
  return describes ? rows : null;
}
