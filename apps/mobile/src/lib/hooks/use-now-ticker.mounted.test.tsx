import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetNowTickersForTests } from '@/lib/hooks/now-ticker-store';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { quantizeRelativeTimeNow, useNowTicker, useRelativeTimeBucketNow } from './use-now-ticker';

const BASE_TIME = new Date('2026-01-01T00:00:00.000Z').getTime();

type RenderLog = { renders: number; now: number | null };

function Probe({ log }: { log: RenderLog }) {
  const now = useNowTicker(1000);
  log.renders += 1;
  log.now = now;
  return createElement('ProbeText', null, String(now));
}

type BucketRenderLog = { renders: number; now: number | undefined };

function BucketProbe({
  timestamp,
  log,
  refreshOnTick = false,
}: {
  timestamp: string | null | undefined;
  log: BucketRenderLog;
  refreshOnTick?: boolean;
}) {
  const now = useRelativeTimeBucketNow(timestamp, { refreshOnTick });
  log.renders += 1;
  log.now = now;
  return createElement('BucketProbeText', null, String(now));
}

describe('quantizeRelativeTimeNow', () => {
  it('snaps to the active relative-time unit boundary', () => {
    const anchor = BASE_TIME;
    const minute = 60_000;
    expect(quantizeRelativeTimeNow(anchor - 5_000, anchor)).toBe(anchor);
    expect(quantizeRelativeTimeNow(anchor + 59_999, anchor)).toBe(anchor);
    expect(quantizeRelativeTimeNow(anchor + minute, anchor)).toBe(anchor + minute);
    expect(quantizeRelativeTimeNow(anchor + 119_999, anchor)).toBe(anchor + minute);
    expect(quantizeRelativeTimeNow(anchor + 3_599_999, anchor)).toBe(anchor + 59 * minute);
    expect(quantizeRelativeTimeNow(anchor + 3_600_000, anchor)).toBe(anchor + 3_600_000);
    expect(quantizeRelativeTimeNow(anchor + 24 * 3_600_000, anchor)).toBe(anchor + 24 * 3_600_000);
  });

  it('snaps calendar-day labels to local midnight instead of the anchor time of day', () => {
    const anchor = Date.parse('2026-01-01T20:00:00.000Z');
    const now = Date.parse('2026-01-03T01:00:00.000Z');
    expect(quantizeRelativeTimeNow(now, anchor, 'UTC')).toBe(
      Date.parse('2026-01-03T00:00:00.000Z')
    );
  });
});

describe('useNowTicker mounted', () => {
  const cleanups: (() => void)[] = [];

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
  });

  afterEach(() => {
    act(() => {
      for (const cleanup of cleanups.splice(0)) {
        cleanup();
      }
    });
    resetNowTickersForTests();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('shares one timer and one snapshot across consumers and clears it on unmount', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const firstLog: RenderLog = { renders: 0, now: null };
    const secondLog: RenderLog = { renders: 0, now: null };

    const first = await renderWithProviders(createElement(Probe, { log: firstLog }));
    const second = await renderWithProviders(createElement(Probe, { log: secondLog }));
    cleanups.push(first.unmount, second.unmount);

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(firstLog.now).toBe(BASE_TIME);
    expect(secondLog.now).toBe(BASE_TIME);

    const firstRenders = firstLog.renders;
    const secondRenders = secondLog.renders;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    expect(firstLog.renders).toBeGreaterThan(firstRenders);
    expect(secondLog.renders).toBeGreaterThan(secondRenders);
    expect(firstLog.now).toBe(BASE_TIME + 1000);
    expect(secondLog.now).toBe(BASE_TIME + 1000);

    act(() => {
      first.unmount();
      second.unmount();
    });
    cleanups.splice(0);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it('re-renders a bucketed timestamp only when its relative-time bucket changes', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const log: BucketRenderLog = { renders: 0, now: undefined };
    const rendered = await renderWithProviders(
      createElement(BucketProbe, { timestamp: new Date(BASE_TIME).toISOString(), log })
    );
    cleanups.push(rendered.unmount);

    // The bucket is driven by the shared 10-second ticker, not a minute one:
    // five individual ticks inside the minute keep the snapshot unchanged.
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 10_000);
    expect(log.now).toBe(BASE_TIME);
    const rendersAtMount = log.renders;

    const tickInsideBucket = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(log.renders).toBe(rendersAtMount);
      expect(log.now).toBe(BASE_TIME);
    };

    await tickInsideBucket();
    await tickInsideBucket();
    await tickInsideBucket();
    await tickInsideBucket();
    await tickInsideBucket();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(log.renders).toBeGreaterThan(rendersAtMount);
    expect(log.now).toBe(BASE_TIME + 60_000);
  });

  it('refreshes every tick when asked to follow a device-formatted time', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const log: BucketRenderLog = { renders: 0, now: undefined };
    const rendered = await renderWithProviders(
      createElement(BucketProbe, { timestamp: null, log, refreshOnTick: true })
    );
    cleanups.push(rendered.unmount);

    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 10_000);
    expect(log.now).toBe(BASE_TIME);
    const rendersAtMount = log.renders;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(log.renders).toBeGreaterThan(rendersAtMount);
    expect(log.now).toBe(BASE_TIME + 10_000);
  });

  it('does not subscribe or tick for a missing or invalid timestamp', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const log: BucketRenderLog = { renders: 0, now: undefined };
    const rendered = await renderWithProviders(
      createElement(BucketProbe, { timestamp: 'not-a-timestamp', log })
    );
    cleanups.push(rendered.unmount);

    expect(log.now).toBeUndefined();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(log.renders).toBe(1);
    expect(setIntervalSpy).not.toHaveBeenCalledWith(expect.any(Function), 10_000);
  });
});
