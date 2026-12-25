import { useSyncExternalStore } from 'react';

import { timestampMs } from '@kilocode/app-shared/utils';

import { getNowTicker } from '@/lib/hooks/now-ticker-store';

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

const RELATIVE_TIME_UNITS_MS = [
  365 * 24 * 60 * 60 * 1000,
  30 * 24 * 60 * 60 * 1000,
  24 * 60 * 60 * 1000,
  60 * 60 * 1000,
  60 * 1000,
] as const;

/**
 * Snap `nowMs` down to the boundary of the relative-time bucket `timeAgo`
 * would format for `anchorMs`. Two instants inside the same bucket produce
 * the same label, so a store snapshot built from this value only changes when
 * the rendered label does.
 */
export function quantizeRelativeTimeNow(nowMs: number, anchorMs: number): number {
  const elapsed = Math.max(0, nowMs - anchorMs);
  for (const unitMs of RELATIVE_TIME_UNITS_MS) {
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

/**
 * The clock for one row's relative-time label, quantized to the row's active
 * unit boundary. The row still shares the 10-second ticker, but its snapshot
 * only changes when the label would, so sub-minute ticks do not re-render or
 * re-run the `Intl` and accessibility derivations. A missing or unparsable
 * timestamp returns `undefined` without subscribing to the ticker.
 */
export function useRelativeTimeBucketNow(timestamp: string | null | undefined): number | undefined {
  const parsed = timestamp == null ? null : timestampMs(timestamp);
  const ticker = parsed === null ? null : getNowTicker(RELATIVE_TIME_BUCKET_TICK_MS);
  const getSnapshot = () => {
    if (ticker === null || parsed === null) {
      return undefined;
    }
    return quantizeRelativeTimeNow(ticker.getSnapshot(), parsed);
  };
  return useSyncExternalStore(ticker ? ticker.subscribe : noopSubscribe, getSnapshot);
}
