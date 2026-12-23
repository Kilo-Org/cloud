import { randomUUID } from 'node:crypto';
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
import { fetchO11yJson } from '@/lib/o11y-client';
import type { BackfillTelemetry } from '@/lib/usage-backfill-telemetry';

const MINUTE = 60_000;
const MAX_AGE = 90_000;
const STOP_BACKLOG = 10_000;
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
    return Health.parse(JSON.parse(raw));
  } catch {
    // Replace an obsolete snapshot only through the normal cold-start hold.
    return null;
  }
}

function pressure(writer: Health['writer']) {
  if (!writer) return null;
  if (writer.failed > 0) return 'writer_persistence_errors';
  if (writer.rejected >= 10) return 'writer_overloaded';
  return null;
}

// A repeated probe can stop an active run or break recovery, but cannot count a
// second writer window, refresh the bucket timestamp or release a hold.
async function observe(previous: Health | null): Promise<Health> {
  const signal = AbortSignal.timeout(8_000);
  const queue = await fetchO11yJson({
    path: USAGE_QUEUE_DEPTH_PATH,
    schema: UsageQueueDepthSchema,
    signal,
    errorMessage: 'Cannot read usage queue',
    parseErrorMessage: 'Invalid usage queue depth',
  }).catch(() => null);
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
    return backlog >= 5_000 && previous.healthySinceMs !== null
      ? { ...previous, healthySinceMs: null, backlog }
      : previous;
  }
  const adjacent =
    previous &&
    bucket === minute(previous.observedAtMs) + 1 &&
    observedAtMs - previous.observedAtMs < MAX_AGE
      ? previous
      : null;
  const counts = await fetchO11yJson({
    path: USAGE_WRITER_COUNTS_PATH,
    schema: UsageWriterObservationSchema,
    signal,
    errorMessage: 'Cannot read usage writer',
    parseErrorMessage: 'Invalid usage writer counts',
  }).catch(() => null);
  const writer =
    counts && minute(counts.observedAtMs) === bucket && counts.observedAtMs <= Date.now()
      ? counts.writer
      : null;
  const trouble = pressure(writer);
  const healthy = backlog < 5_000 && writer && writer.recentSuccesses > 0 && !trouble;
  const healthySinceMs = healthy ? (adjacent?.healthySinceMs ?? observedAtMs) : null;
  let hold: Health['hold'] = null;
  if (trouble && pressure(adjacent?.writer ?? null)) hold = trouble;
  else if (!writer || !writer.recentSuccesses) hold = 'writer_unavailable';
  else if (
    adjacent?.hold !== null &&
    (healthySinceMs === null || observedAtMs - healthySinceMs < 2 * MINUTE)
  ) {
    hold = 'ingest_recovering';
  }
  return { observedAtMs, backlog, writer, hold, healthySinceMs };
}

// The cron lock is best effort. Only the latest probe can publish a decision.
const SAVE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', 120)
return 1`;

export async function ingestSafety(telemetry: BackfillTelemetry) {
  telemetry.context.phase = 'ingest';
  let health: Health | undefined;
  try {
    const redis = await getDeferredRedisClient();
    // Atomically consume the previous pass before observing. If this probe dies
    // or can't save a hold, the next run sees the marker and starts recovery.
    const token = `probing:${randomUUID()}`;
    const raw = await redis.set(USAGE_BACKFILL_HEALTH_KEY, token, { get: true, ex: 120 });
    const previous = readHealth(raw);
    health = await observe(previous);
    const saved = await redis.eval(
      SAVE,
      [USAGE_BACKFILL_HEALTH_KEY],
      [token, JSON.stringify(health)]
    );
    if (Number(saved) !== 1) throw new Error('Concurrent usage health update');
    const ageMs = Date.now() - health.observedAtMs;
    const stop = ageMs < 0 || ageMs >= MAX_AGE ? 'ingest_stale' : health.hold;
    telemetry.log('ingest', { ...health, ageMs, stop, recovered: !stop && previous?.hold != null });
    return { stop, expiresAt: health.observedAtMs + MAX_AGE };
  } catch {
    telemetry.log('ingest', { ...health, stop: 'ingest_unavailable' });
    return { stop: 'ingest_unavailable' } as const;
  }
}
