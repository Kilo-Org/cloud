import { useRef, useSyncExternalStore } from 'react';

import { timestampMs } from '@kilocode/app-shared/utils';

import { calendarDayStartMs } from '@/lib/device-calendar-day';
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
export function quantizeRelativeTimeNow(
  nowMs: number,
  anchorMs: number,
  calendarDayTimeZone?: string
): number {
  const elapsed = Math.max(0, nowMs - anchorMs);
  if (calendarDayTimeZone !== undefined) {
    const dayMs = 24 * 60 * 60 * 1000;
    const monthMs = 30 * dayMs;
    if (elapsed >= dayMs && elapsed < monthMs) {
      // In this window the sectioned row reads calendar days, not elapsed
      // units, so the snapshot must roll over at local midnight. Keep the
      // quantized instant inside the current local day and at least 24 hours
      // past the anchor so both branches of `calendarDayRelativeLabel` stay
      // the same as for the live clock.
      const dayStart = calendarDayStartMs(new Date(nowMs), calendarDayTimeZone);
      if (Number.isFinite(dayStart)) {
        return Math.min(nowMs, Math.max(dayStart, anchorMs + dayMs));
      }
    }
  }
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
  /**
   * When set, the 24-hour to 30-day window counts calendar days in this zone
   * (matching `calendarDayRelativeLabel`) and its snapshot rolls over at local
   * midnight instead of the anchor's own time of day.
   */
  calendarDayTimeZone?: string;
  /**
   * Called with the quantized snapshot; when it returns `true` the row is
   * rendering a device-format clock (which follows the device's time zone and
   * 12/24-hour setting), so return the live tick instead of the bucket snapshot
   * to keep that clock current.
   */
  needsLiveClock?: (quantizedNowMs: number) => boolean;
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
  const calendarDayTimeZone = options?.calendarDayTimeZone;
  const needsLiveClock = options?.needsLiveClock;
  const liveClockCacheRef = useRef<{
    quantized: number;
    callback: (quantizedNowMs: number) => boolean;
    result: boolean;
  } | null>(null);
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
    const quantized = quantizeRelativeTimeNow(nowMs, parsed, calendarDayTimeZone);
    if (needsLiveClock === undefined) {
      return quantized;
    }
    const cached = liveClockCacheRef.current;
    if (cached?.callback === needsLiveClock && cached.quantized === quantized) {
      return cached.result ? nowMs : quantized;
    }
    const result = needsLiveClock(quantized);
    liveClockCacheRef.current = { quantized, callback: needsLiveClock, result };
    return result ? nowMs : quantized;
  };
  return useSyncExternalStore(ticker ? ticker.subscribe : noopSubscribe, getSnapshot);
}
