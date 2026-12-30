import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import {
  USAGE_QUEUE_DEPTH_PATH,
  USAGE_WRITER_COUNTS_PATH,
  UsageQueueDepthSchema,
  UsageWriterCountsSchema,
  UsageWriterObservationSchema,
} from '@kilocode/app-shared/observability';
import { getDeferredRedisClient } from '@kilocode/web-shared/lib/redis';
import { USAGE_BACKFILL_HEALTH_KEY } from '@kilocode/web-shared/lib/redis-keys';
import { fetchO11yJson, O11yRequestError } from '@/lib/o11y-client';
import type { BackfillTelemetry } from '@/lib/usage-backfill-telemetry';

const MINUTE = 60_000;
const MAX_AGE = 90_000;
// The last sample in the next UTC minute can arrive up to MAX_AGE later.
const HISTORY_TTL_MS = 2 * MINUTE + MAX_AGE;
const STOP_BACKLOG = 10_000;
const RECOVERY_BACKLOG = 5_000;
export const INGEST_PROBE_BUDGET_MS = 8_000;
const RETRY_DELAY_MS = 200;
const minute = (ms: number) => Math.floor(ms / MINUTE);
const Health = z.object({
  observedAtMs: z.int().nonnegative(),
  backlog: z.int().nonnegative().nullable(),
  writer: UsageWriterCountsSchema.nullable(),
  hold: z
    .enum([
      'queue_unavailable',
      'ingest_stale',
      'queue_backlog_critical',
      'writer_unavailable',
      'writer_no_recent_success',
      'writer_overloaded',
      'writer_persistence_errors',
      'ingest_recovering',
    ])
    .nullable(),
  healthySinceMs: z.int().nonnegative().nullable(),
});
type Health = z.infer<typeof Health>;

function readHealth(raw: string | null): Health | null {
  if (raw === null || raw.startsWith('probing:')) return null;
  try {
    const health = Health.parse(JSON.parse(raw));
    if (health.hold === null || health.healthySinceMs !== null) {
      if (
        !health.writer?.recentSuccesses ||
        health.backlog === null ||
        health.backlog >= STOP_BACKLOG
      )
        return null;
    }
    return health;
  } catch {
    // Replace an obsolete snapshot only through the normal cold-start hold.
    return null;
  }
}

function overloaded(writer: Health['writer']) {
  if (!writer || !writer.rejected) return false;
  const attempts = writer.rejected + writer.failed + writer.estimatedSuccesses;
  return writer.rejected * 100 >= attempts;
}

// Only retry a failed monitoring read. A valid response, even a stop, is final.
async function monitor<T>(
  source: 'queue' | 'writer',
  deadline: number,
  telemetry: BackfillTelemetry,
  read: (signal: AbortSignal) => Promise<T>
) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const signal = AbortSignal.timeout(remaining);
    try {
      const data = await read(signal);
      if (Date.now() < deadline) return data;
      telemetry.log('ingest_monitor_error', { source, attempt, timeout: true, retry: false });
      return null;
    } catch (error) {
      const status = error instanceof O11yRequestError ? error.status : null;
      const transient = status === 408 || status === 429 || (status !== null && status >= 500);
      const retry =
        transient && !signal.aborted && attempt === 1 && Date.now() + RETRY_DELAY_MS < deadline;
      telemetry.log('ingest_monitor_error', {
        source,
        attempt,
        status,
        timeout: signal.aborted,
        retry,
      });
      if (!retry) return null;
      await sleep(RETRY_DELAY_MS);
    }
  }
  return null;
}

// A repeated probe can stop an active run or break recovery, but cannot count a
// second writer window, refresh the bucket timestamp or release a hold.
async function observe(
  previous: Health | null,
  deadline: number,
  telemetry: BackfillTelemetry
): Promise<Health> {
  const queue = await monitor('queue', deadline, telemetry, signal =>
    fetchO11yJson({
      path: USAGE_QUEUE_DEPTH_PATH,
      schema: UsageQueueDepthSchema,
      signal,
      errorMessage: 'Cannot read usage queue',
      parseErrorMessage: 'Invalid usage queue depth',
    })
  );
  const now = Date.now();
  const backlog = queue?.backlog ?? null;
  const stale =
    queue &&
    (queue.observedAtMs > now ||
      now - queue.observedAtMs >= MAX_AGE ||
      (previous && queue.observedAtMs < previous.observedAtMs));
  const observedAtMs = !queue || stale ? now : queue.observedAtMs;
  if (backlog === null || backlog >= STOP_BACKLOG || stale) {
    const hold =
      backlog === null
        ? 'queue_unavailable'
        : backlog >= STOP_BACKLOG
          ? 'queue_backlog_critical'
          : 'ingest_stale';
    return { observedAtMs, backlog, writer: null, hold, healthySinceMs: null };
  }
  const bucket = minute(observedAtMs);
  if (previous && bucket === minute(previous.observedAtMs)) {
    // A queue-only repeat still relies on the original writer evidence.
    if (now - previous.observedAtMs >= MAX_AGE) {
      return { ...previous, hold: 'ingest_stale', healthySinceMs: null };
    }
    return backlog >= RECOVERY_BACKLOG && previous.healthySinceMs !== null
      ? { ...previous, healthySinceMs: null, backlog }
      : previous;
  }
  const counts = await monitor('writer', deadline, telemetry, signal =>
    fetchO11yJson({
      path: USAGE_WRITER_COUNTS_PATH,
      schema: UsageWriterObservationSchema,
      signal,
      errorMessage: 'Cannot read usage writer',
      parseErrorMessage: 'Invalid usage writer counts',
    })
  );
  if (!counts)
    return {
      observedAtMs,
      backlog,
      writer: null,
      hold: 'writer_unavailable',
      healthySinceMs: null,
    };
  const checkedAt = Date.now();
  const evidenceAtMs = Math.min(observedAtMs, counts.observedAtMs);
  if (
    minute(counts.observedAtMs) !== bucket ||
    counts.observedAtMs > checkedAt ||
    checkedAt - evidenceAtMs >= MAX_AGE
  ) {
    return { observedAtMs, backlog, writer: null, hold: 'ingest_stale', healthySinceMs: null };
  }
  // Writer windows follow UTC minutes, even when cron probes are nearly two
  // minutes apart. Only the current queue and writer evidence authorizes copying.
  const adjacent = previous && bucket === minute(previous.observedAtMs) + 1 ? previous : null;
  const { writer } = counts;
  const healthy =
    backlog < RECOVERY_BACKLOG &&
    writer.recentSuccesses > 0 &&
    !writer.failed &&
    !overloaded(writer);
  const healthySinceMs = healthy ? (adjacent?.healthySinceMs ?? evidenceAtMs) : null;
  let hold: Health['hold'] = null;
  if (writer.failed && adjacent?.writer?.failed) hold = 'writer_persistence_errors';
  else if (overloaded(writer) && overloaded(adjacent?.writer ?? null)) hold = 'writer_overloaded';
  else if (!writer.recentSuccesses) hold = 'writer_no_recent_success';
  else if (adjacent?.hold !== null && (!healthy || adjacent?.healthySinceMs == null)) {
    hold = 'ingest_recovering';
  }
  return {
    observedAtMs: evidenceAtMs,
    backlog,
    writer,
    hold,
    healthySinceMs,
  };
}

// The cron lock is best effort. Only the latest probe can publish a decision.
const SAVE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1`;

export async function ingestSafety(telemetry: BackfillTelemetry, runDeadline: number) {
  // Do not consume a pass and publish a false outage for a truncated end-of-run probe.
  const deadline = Date.now() + INGEST_PROBE_BUDGET_MS;
  if (deadline > runDeadline) return { stop: 'budget' } as const;
  telemetry.context.phase = 'ingest';
  let health: Health | undefined;
  try {
    const redis = await getDeferredRedisClient();
    // Atomically consume the previous pass before observing. If this probe dies
    // or can't save a hold, the next run sees the marker and starts recovery.
    const token = `probing:${randomUUID()}`;
    const raw = await redis.set(USAGE_BACKFILL_HEALTH_KEY, token, { get: true, ex: 120 });
    const previous = readHealth(raw);
    health = await observe(previous, deadline, telemetry);
    const save = async (expected: string, next: Health) => {
      const value = JSON.stringify(next);
      const saved = await redis.eval(
        SAVE,
        [USAGE_BACKFILL_HEALTH_KEY],
        [expected, value, HISTORY_TTL_MS]
      );
      if (Number(saved) !== 1) throw new Error('Concurrent usage health update');
      return value;
    };
    const saved = await save(token, health);
    const ageMs = Date.now() - health.observedAtMs;
    const stop = ageMs < 0 || ageMs >= MAX_AGE ? 'ingest_stale' : health.hold;
    if (stop === 'ingest_stale' && (health.hold === null || health.healthySinceMs !== null)) {
      // Expiry during the save must also break recovery, unless a newer probe took over.
      health = { ...health, hold: stop, healthySinceMs: null };
      await save(saved, health);
    }
    telemetry.log('ingest', { ...health, ageMs, stop, recovered: !stop && previous?.hold != null });
    return { stop, expiresAt: health.observedAtMs + MAX_AGE };
  } catch {
    telemetry.log('ingest', { ...health, stop: 'ingest_unavailable' });
    return { stop: 'ingest_unavailable' } as const;
  }
}
