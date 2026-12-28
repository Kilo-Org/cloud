/**
 * Retention policy for the session event log.
 *
 * Only disposable append-only rows are ever pruned; every authoritative entity
 * row (`message/`, `part/`, `terminal-message/`, status, session, commit,
 * conversation source, cloud status) stays. Scheduling is demand driven: the
 * `event_prune_next_at` deadline exists only while the log is over the window,
 * so a small or idle session arms no alarm at all.
 */

/** Prunable rows a session may keep; the sweep never deletes at or below it. */
export const EVENT_RETENTION_KEEP = 100_000;
/** Rows one sweep deletes, so one alarm pass stays inside SQLite limits. */
export const EVENT_RETENTION_BATCH = 5_000;
/** Delay before continuing a drain that still has rows outside the window. */
export const EVENT_PRUNE_BATCH_DELAY_MS = 5_000;
/** Retry delay after a failed sweep, so the alarm stays armed instead of stalling. */
export const EVENT_PRUNE_RETRY_MS = 60_000;

/** Next sweep deadline; a number only while a sweep is owed. */
export const EVENT_PRUNE_NEXT_AT_KEY = 'event_prune_next_at';
/** Cached count of prunable rows, stored in the same KV transaction as the rows. */
export const EVENT_PRUNABLE_COUNT_KEY = 'event_prunable_count';
/**
 * The highest mutation cursor a sweep has deleted. A feed cursor below it may have skipped
 * deleted rows, so the event feed reports it as expired.
 */
export const EVENT_PRUNED_THROUGH_KEY = 'event_pruned_through';

/** Whether a stored sweep deadline is due. */
export function eventPruneDue(nextAt: number | null | undefined, now: number): boolean {
  return typeof nextAt === 'number' && nextAt <= now;
}
