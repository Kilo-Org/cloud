import { z } from 'zod';
import {
  USAGE_HEALTH_MAX_AGE_MS,
  UsageIngestHealthSchema,
  type UsageIngestHealth,
} from '@kilocode/app-shared/observability';

const MINUTE = 60_000;
export const CRITICAL_BACKLOG = 25_000;
export const UsageHealthStateSchema = z.object({
  previous: UsageIngestHealthSchema.nullable(),
  latest: UsageIngestHealthSchema,
});
type State = z.infer<typeof UsageHealthStateSchema>;
export type UsageObservation = Pick<UsageIngestHealth, 'observedAtMs' | 'backlog' | 'writer'>;

function writerPressure(writer: UsageObservation['writer']) {
  if (!writer) return null;
  if (writer.failed > 0) return 'writer_persistence_errors';
  if (writer.rejected >= 10) return 'writer_overloaded';
  return null;
}

// A duplicate tick may reveal more pressure, never extend freshness or contribute
// another minute. Keep the preceding bucket to recompute a crossing on retry.
function mergeRetry(first: UsageObservation, retry: UsageObservation): UsageObservation {
  const a = first.writer;
  const b = retry.writer;
  const peak = Math.max(first.backlog ?? 0, retry.backlog ?? 0);
  return {
    observedAtMs: Math.min(first.observedAtMs, retry.observedAtMs),
    backlog:
      peak < CRITICAL_BACKLOG && (first.backlog === null || retry.backlog === null) ? null : peak,
    writer:
      a && b
        ? {
            rejected: Math.max(a.rejected, b.rejected),
            failed: Math.max(a.failed, b.failed),
            recentSuccesses: Math.min(a.recentSuccesses, b.recentSuccesses),
          }
        : null,
  };
}

export function observeUsageHealth(
  state: State | null,
  sample: UsageObservation,
  now: number
): State | null {
  // The cron and DO can run on different hosts. A future clock must never
  // release a hold, but dropping a critical reading would leave an old pass live.
  if (sample.observedAtMs > now) {
    sample = { observedAtMs: now, backlog: sample.backlog, writer: null };
  }
  const last = state?.latest;
  const minute = Math.floor(sample.observedAtMs / MINUTE);
  const delta = last ? minute - Math.floor(last.observedAtMs / MINUTE) : 1;
  if (delta < 0 || now - sample.observedAtMs >= USAGE_HEALTH_MAX_AGE_MS) {
    return state;
  }
  const observation = last && delta === 0 ? mergeRetry(last, sample) : sample;
  const { observedAtMs, backlog, writer } = observation;
  const prior = delta === 0 ? state?.previous : delta === 1 ? last : null;
  const previous =
    prior && observedAtMs - prior.observedAtMs < USAGE_HEALTH_MAX_AGE_MS ? prior : null;
  const pressure = writerPressure(writer);
  const healthy =
    backlog !== null && backlog < 5_000 && writer && writer.recentSuccesses > 0 && !pressure;
  const healthySinceMs = healthy ? (previous?.healthySinceMs ?? observedAtMs) : null;
  let hold: UsageIngestHealth['hold'] = null;
  if (backlog === null) hold = 'queue_unavailable';
  else if (backlog >= CRITICAL_BACKLOG) hold = 'queue_backlog_critical';
  else if (backlog >= 10_000 && (previous?.backlog ?? 0) >= 10_000)
    hold = 'queue_backlog_sustained';
  else if (pressure && writerPressure(previous?.writer ?? null)) hold = pressure;
  else if (!writer || writer.recentSuccesses === 0) hold = 'writer_unavailable';
  else if (
    previous?.hold !== null &&
    (healthySinceMs === null || observedAtMs - healthySinceMs < 2 * MINUTE)
  ) {
    // Cold start and gaps also require proof of recovery. A pair of adjacent
    // samples alone spans only one minute, possibly less with cron jitter.
    hold = 'ingest_recovering';
  }
  return {
    previous,
    latest: {
      ...observation,
      hold,
      healthySinceMs,
      recovered: hold === null && previous?.hold != null,
    },
  };
}
