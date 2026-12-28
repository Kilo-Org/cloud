import { useSyncExternalStore } from 'react';

import { timestampMs } from '@kilocode/app-shared/utils';

import { getNowTicker } from '@/lib/hooks/now-ticker-store';
import { RELATIVE_TIME_UNITS } from '@/lib/relative-time-units';

/**
 * How often a relative-time label is re-read while its surface stays open.
 * Minute granularity is the finest a `timeAgo` label resolves above the
 * "just now" bucket, and one interval value means every relative-time surface
 * shares one ticker: two screens subscribing through `useRelativeTimeNow` read
 * the identical instant, so a list row and a detail row never disagree at a
 * bucket edge.
 */
const RELATIVE_TIME_TICK_MS = 60_000;
/** Matches the shared ticker interval of the live session rows. */
const RELATIVE_TIME_BUCKET_TICK_MS = 10_000;

/**
 * Snap `nowMs` down to the boundary of the relative-time bucket `timeAgo`
 * would format for `anchorMs`. Two instants inside the same bucket produce
 * the same label, so a store snapshot built from this value only changes when
 * the rendered label does. The unit table is shared with the formatter so the
 * two always agree on the bucket edges.
 */
export function quantizeRelativeTimeNow(nowMs: number, anchorMs: number): number {
  const elapsed = Math.max(0, nowMs - anchorMs);
  for (const { seconds } of RELATIVE_TIME_UNITS) {
    const unitMs = seconds * 1000;
    if (elapsed >= unitMs) {
      return anchorMs + Math.floor(elapsed / unitMs) * unitMs;
    }
  }
  return anchorMs;
}

const noopUnsubscribe = () => undefined;
function noopSubscribe(): () => void {
  return noopUnsubscribe;
}

export function useNowTicker(intervalMs: number): number {
  const ticker = getNowTicker(intervalMs);
  return useSyncExternalStore(ticker.subscribe, ticker.getSnapshot);
}

/**
 * The clock for a relative-time label. Pass the returned instant to
 * `timeAgo(date, locale, now)` instead of letting the formatter read
 * `Date.now()`: React Compiler memoizes render expressions against their traced
 * inputs, so an untracked clock is cached with the row's unchanged props and the
 * on-screen text freezes (see `timeAgo` in `@/lib/utils`).
 */
export function useRelativeTimeNow(): number {
  return useNowTicker(RELATIVE_TIME_TICK_MS);
}

type RelativeTimeBucketNowOptions = {
  /**
   * Re-read the clock on every tick instead of snapping it to the relative-time
   * bucket. A surface that also formats a device-setting-derived clock time (a
   * scheduled wake reads the device time zone and 12/24-hour setting while it
   * formats) needs a tick to re-derive that label within one interval even when
   * the relative-time label has not crossed a bucket boundary.
   */
  refreshOnTick?: boolean;
};

/**
 * The clock for one row's relative-time label, quantized to the row's active
 * unit boundary. The row still shares the 10-second ticker, but its snapshot
 * only changes when the label would, so sub-minute ticks do not re-render or
 * re-run the `Intl` and accessibility derivations. A missing or unparsable
 * timestamp returns `undefined` without subscribing to the ticker, unless
 * `refreshOnTick` keeps a live clock for a device-formatted time.
 */
export function useRelativeTimeBucketNow(
  timestamp: string | null | undefined,
  options?: RelativeTimeBucketNowOptions
): number | undefined {
  const parsed = timestamp == null ? null : timestampMs(timestamp);
  const refreshOnTick = options?.refreshOnTick === true;
  const ticker =
    parsed === null && !refreshOnTick ? null : getNowTicker(RELATIVE_TIME_BUCKET_TICK_MS);
  const getSnapshot = () => {
    if (ticker === null) {
      return undefined;
    }
    const nowMs = ticker.getSnapshot();
    if (refreshOnTick || parsed === null) {
      return nowMs;
    }
    return quantizeRelativeTimeNow(nowMs, parsed);
  };
  return useSyncExternalStore(ticker ? ticker.subscribe : noopSubscribe, getSnapshot);
}
