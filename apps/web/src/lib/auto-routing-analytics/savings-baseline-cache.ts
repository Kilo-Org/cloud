import { AUTO_ROUTERS, type AutoRouter } from '@kilocode/auto-routing-contracts';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import type { SavingsBaselineFailure } from '@/routers/auto-routing-analytics-schemas';
import {
  getSavingsBaseline,
  SavingsBaselineError,
  type SavingsBaseline,
} from '@/lib/usage-analytics/savings-baseline';

/**
 * Why no baseline could be read: `spend` and `coverage` as in `SavingsBaselineError`, and
 * `benchmark` for any other failure, which is the benchmark read.
 */
export type { SavingsBaselineFailure };

/** A null router baseline means that router has no baseline, which is not a failure. */
export type SavingsBaselinesResult =
  | { status: 'ok'; baselines: Record<AutoRouter, SavingsBaseline | null> }
  | { status: 'unavailable'; reason: SavingsBaselineFailure };

type Baselines = Record<AutoRouter, SavingsBaseline | null>;

const BASELINE_TTL_MS = 60 * 60 * 1000;
const FAILURE_TTL_MS = 60 * 1000;

function failureReason(error: unknown): SavingsBaselineFailure {
  return error instanceof SavingsBaselineError ? error.code : 'benchmark';
}

function cacheForDay(day: string) {
  const reportEnd = new Date(`${day}T00:00:00.000Z`);
  const entry = {
    day,
    failure: 'benchmark' as SavingsBaselineFailure,
    // The `now` of the latest read, so the TTL and failure backoff follow the injected clock.
    nowMs: reportEnd.getTime(),
    get: createCachedFetch<Baselines | null>(
      async () => {
        const baselines = await Promise.all(
          AUTO_ROUTERS.map(router => getSavingsBaseline({ reportEnd, router }))
        );
        return Object.fromEntries(
          AUTO_ROUTERS.map((router, index) => [router, baselines[index] ?? null])
        ) as Baselines;
      },
      BASELINE_TTL_MS,
      null,
      {
        name: 'autoRoutingSavingsBaselines',
        failureBackoffMs: FAILURE_TTL_MS,
        now: (): number => entry.nowMs,
        onRefreshFailure: ({ error }) => {
          entry.failure = failureReason(error);
        },
      }
    ),
  };
  return entry;
}

let current: ReturnType<typeof cacheForDay> | null = null;

/**
 * The current Efficient and Frontier savings baselines: the previous 30 complete UTC days before
 * the UTC day of `now`, matched against the latest published benchmark. An in-process cache keyed
 * by that UTC day holds them; a read older than an hour is refreshed on demand by the next call,
 * and concurrent calls share one upstream read. A failed refresh is not retried for a minute;
 * meanwhile a baseline read earlier the same UTC day is served, otherwise the result is
 * `unavailable` with a typed reason and no upstream text. A new UTC day starts an empty cache, so
 * the previous day's baselines are never served. Billed amounts come from historical usage, while
 * every day of a report window is estimated against these same current baselines.
 */
export async function getCachedSavingsBaselines(now = new Date()): Promise<SavingsBaselinesResult> {
  const day = now.toISOString().slice(0, 10);
  if (current?.day !== day) current = cacheForDay(day);
  const entry = current;
  entry.nowMs = now.getTime();
  const baselines = await entry.get();
  return baselines ? { status: 'ok', baselines } : { status: 'unavailable', reason: entry.failure };
}
