import { EVENT_RETENTION_BATCH, EVENT_RETENTION_KEEP } from './event-queries.js';

/** A caught-up session sweeps its event log once a day. */
export const EVENT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1_000;
/** A sweep that hit its batch budget continues after this delay instead of a day. */
export const EVENT_PRUNE_CONTINUE_MS = 60_000;
/** Batches one alarm pass may delete before it yields the alarm to other work. */
export const EVENT_PRUNE_MAX_BATCHES = 10;

/** Last caught-up sweep; absent while a backlog is still draining. */
export const EVENT_PRUNE_AT_KEY = 'control_plane_event_prune_at';
/** Next continuation of a sweep that did not catch up; absent once it does. */
export const EVENT_PRUNE_CONTINUE_AT_KEY = 'control_plane_event_prune_continue_at';

/** One sweep's progress: batches run and the last batch's delete count. */
export type EventPruneSweep = { batches: number; lastBatchRemoved: number };

/** What the next alarm must do: a daily cooldown, or a short continuation. */
export type EventPruneSchedule = { pruneAt: number | null; continueAt: number | null };

/**
 * Run retention batches until one comes back short (caught up) or the pass
 * budget is spent. `prune` is `SessionEventQueries.pruneBeyondRetention`.
 */
export function sweepEventRetention(
  prune: (keep: number, batch: number) => { removed: number },
  options: { keep?: number; batch?: number; maxBatches?: number } = {}
): EventPruneSweep {
  const keep = options.keep ?? EVENT_RETENTION_KEEP;
  const batch = options.batch ?? EVENT_RETENTION_BATCH;
  const maxBatches = options.maxBatches ?? EVENT_PRUNE_MAX_BATCHES;
  let lastBatchRemoved = 0;
  let batches = 0;
  while (batches < maxBatches) {
    const { removed } = prune(keep, batch);
    batches += 1;
    lastBatchRemoved = removed;
    if (removed < batch) break;
  }
  return { batches, lastBatchRemoved };
}

/**
 * Whether an alarm pass should sweep. A scheduled continuation owns the pace
 * until it is due; otherwise the daily run does, and a sweep that never caught
 * up has no daily instant to wait for yet.
 */
export function eventPruneDue(input: {
  lastPruneAt: number | undefined;
  continueAt: number | undefined;
  now: number;
}): boolean {
  if (input.continueAt !== undefined) return input.continueAt <= input.now;
  return (
    input.lastPruneAt === undefined ||
    input.now - input.lastPruneAt >= EVENT_PRUNE_INTERVAL_MS
  );
}

/**
 * A sweep that caught up starts the daily cooldown. One that filled its last
 * batch still has a backlog: the cooldown is omitted and a short continuation
 * keeps the session draining instead of growing until tomorrow.
 */
export function nextEventPruneSchedule(
  now: number,
  sweep: EventPruneSweep,
  batch = EVENT_RETENTION_BATCH
): EventPruneSchedule {
  return sweep.lastBatchRemoved < batch
    ? { pruneAt: now, continueAt: null }
    : { pruneAt: null, continueAt: now + EVENT_PRUNE_CONTINUE_MS };
}
