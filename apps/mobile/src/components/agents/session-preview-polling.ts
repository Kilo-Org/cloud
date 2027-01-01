import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

/** Cadence for the lightweight live row poll while the preview is visible. */
export const LIVE_PREVIEW_POLL_INTERVAL_MS = 2500;

type PreviewStatusOutput = inferRouterOutputs<MobileRouter>['cliSessionsV2']['getPreviewStatus'];

/**
 * The fields of the polled session row that can change its header or signal
 * that the transcript has new activity, derived from the API contract. Every
 * other field is either static or unrelated to the preview. Fields beyond
 * `status` stay optional so helpers accept partial rows.
 */
export type SessionPreviewLiveRow = Pick<PreviewStatusOutput, 'status'> &
  Partial<Omit<PreviewStatusOutput, 'status'>>;

const TERMINAL_SESSION_STATUSES = new Set([
  'completed',
  'failed',
  'stopped',
  'exited',
  'cancelled',
  'canceled',
  'error',
  'interrupted',
]);

/** A row with no status or a finished status will never advance again. */
export function isTerminalSessionStatus(status: string | null): boolean {
  if (status === null) {
    return true;
  }
  return TERMINAL_SESSION_STATUSES.has(status.trim().toLowerCase());
}

export function isTerminalLiveRow(row: Pick<SessionPreviewLiveRow, 'status'> | undefined): boolean {
  return row !== undefined && isTerminalSessionStatus(row.status);
}

/**
 * Stable identity for the row fields that can change the preview. A row poll
 * that returns the same key carries no new work for the transcript.
 *
 * `total_cost_microdollars` is intentionally excluded: the preview header reads
 * it directly from the polled row, so a cost-only update renders without any
 * transcript work.
 */
export function liveRowActivityKey(row: SessionPreviewLiveRow | undefined): string | null {
  if (row === undefined) {
    return null;
  }
  return JSON.stringify([
    row.status,
    row.status_updated_at ?? null,
    row.last_activity_at ?? null,
    row.updated_at ?? null,
  ]);
}

/** Non-live, hidden, terminal, and errored previews stop polling the row. */
export function liveRowPollInterval(options: {
  live: boolean;
  visible: boolean;
  row: SessionPreviewLiveRow | undefined;
  hasError?: boolean;
}): number | false {
  if (!options.live || !options.visible || options.hasError || isTerminalLiveRow(options.row)) {
    return false;
  }
  return LIVE_PREVIEW_POLL_INTERVAL_MS;
}

/** Outcome of comparing the next polled row key with the previous one. */
export type LiveRowActivityRefetchDecision = {
  nextKey: string | null;
  refetch: boolean;
};

/**
 * Decide whether a row poll should refetch the transcript. The first observed
 * visible row refetches once: the transcript may come from a fresh react-query
 * cache (shared with the gesture prefetch) or a read that raced the row read, so
 * establishing a silent baseline could miss newer activity — including a final
 * page when the row is already terminal and polling stops. Later updates refetch
 * only while the live preview is visible, including the transition into a
 * terminal state so the final transcript page lands once. Activity changes
 * observed while hidden stay pending until the preview becomes visible again.
 */
export function liveRowActivityRefetch(options: {
  previousKey: string | null;
  nextKey: string | null;
  live: boolean;
  visible: boolean;
}): LiveRowActivityRefetchDecision {
  if (!options.live) {
    return { nextKey: null, refetch: false };
  }
  if (options.nextKey === null) {
    return { nextKey: options.previousKey, refetch: false };
  }
  if (!options.visible) {
    return { nextKey: options.previousKey, refetch: false };
  }
  if (options.previousKey !== options.nextKey) {
    return { nextKey: options.nextKey, refetch: true };
  }
  return { nextKey: options.previousKey, refetch: false };
}
