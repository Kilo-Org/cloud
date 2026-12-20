import { describe, expect, it } from 'vitest';
import { exchangeRetryAfter, newExchangeWindows } from '../../src/exchange/limits';
import { type Window, windowRetryAfter } from '../../src/windows';

function countMapIterations<T>(map: Map<string, T>) {
  let yields = 0;
  const iterate = map[Symbol.iterator];
  map[Symbol.iterator] = function* () {
    for (const entry of iterate.call(map)) {
      yields += 1;
      yield entry;
    }
  } as (typeof map)[typeof Symbol.iterator];
  return {
    reset: () => {
      yields = 0;
    },
    count: () => yields,
  };
}

describe('exchange limits', () => {
  it('allows 60 a minute per sid and 600 per caller, then names the seconds to the window end', () => {
    const windows = newExchangeWindows();
    const start = 1_000_000;
    for (let index = 0; index < 60; index += 1) {
      expect(exchangeRetryAfter(windows, 'subject', 'sid-a', start + index)).toBeNull();
    }
    expect(exchangeRetryAfter(windows, 'subject', 'sid-a', start + 30_000)).toBe(30);
    expect(exchangeRetryAfter(windows, 'subject', 'sid-a', start + 59_999)).toBe(1);
    expect(exchangeRetryAfter(windows, 'subject', 'sid-b', start + 59_999)).toBeNull();
    // A new window opens a minute after the first exchange.
    expect(exchangeRetryAfter(windows, 'subject', 'sid-a', start + 60_000)).toBeNull();

    for (let index = 0; index < 600; index += 1) {
      expect(exchangeRetryAfter(windows, 'caller', 'kilo-mcp', start)).toBeNull();
    }
    expect(exchangeRetryAfter(windows, 'caller', 'kilo-mcp', start)).toBe(60);
    // The two limits keep separate windows, so a sid named like a caller is not limited by it.
    expect(exchangeRetryAfter(windows, 'subject', 'kilo-mcp', start)).toBeNull();
  });

  it('keeps at most 10,000 windows a limit without evicting a live window', () => {
    const windows = newExchangeWindows();
    for (let index = 0; index < 10_000; index += 1) {
      expect(exchangeRetryAfter(windows, 'subject', `sid-${index}`, 0)).toBeNull();
    }
    // A new key waits instead of resetting a live victim's count.
    expect(exchangeRetryAfter(windows, 'subject', 'sid-churn', 0)).toBe(60);
    expect(windows.subject.size).toBe(10_000);
    expect(windows.subject.has('sid-0')).toBe(true);
    expect(windows.subject.has('sid-churn')).toBe(false);
    // Once the live windows expire, the new key is admitted and the expired ones are pruned.
    expect(exchangeRetryAfter(windows, 'subject', 'sid-churn', 60_000)).toBeNull();
    expect(windows.subject.has('sid-0')).toBe(false);
  });

  it('prunes only expired windows from the front while saturated', () => {
    const windows = newExchangeWindows();
    for (let index = 0; index < 10_000; index += 1) {
      expect(exchangeRetryAfter(windows, 'subject', `sid-${index}`, index)).toBeNull();
    }
    expect(exchangeRetryAfter(windows, 'subject', 'sid-churn', 65_000)).toBeNull();
    expect(windows.subject.has('sid-0')).toBe(false);
    expect(windows.subject.has('sid-5000')).toBe(false);
    expect(windows.subject.has('sid-5001')).toBe(true);
    expect(windows.subject.size).toBe(5_000);
  });

  it('computes the exact earliest expiry for non-monotonic timestamps and caches it', () => {
    const windows = newExchangeWindows();
    for (let index = 0; index < 10_000; index += 1) {
      expect(exchangeRetryAfter(windows, 'subject', `sid-${index}`, 20_000 - index)).toBeNull();
    }
    // sid-9999 started at 10,001 and is the earliest live window to end.
    expect(exchangeRetryAfter(windows, 'subject', 'sid-new', 20_000)).toBe(51);
    expect(windows.subject.size).toBe(10_000);
    expect(exchangeRetryAfter(windows, 'subject', 'sid-new', 20_001)).toBe(50);
  });

  it('scans a prepopulated out-of-order map and heals once remaining entries are ordered', () => {
    const open = new Map<string, Window>();
    open.set('sid-out-of-order', { startedAt: 100, count: 1 });
    for (let index = 1; index < 10_000; index += 1) {
      open.set(`sid-${index}`, { startedAt: index, count: 1 });
    }
    expect(windowRetryAfter(open, 60, 'sid-new', 10_000)).toBe(51);
    // The out-of-order entry and every window started by 5,000 have expired; the remainder is
    // ordered, so saturated capacity checks return to the O(1) front sweep.
    expect(windowRetryAfter(open, 60, 'sid-new', 65_000)).toBeNull();
    expect(open.size).toBe(5_000);
    for (let index = 0; index < 5_000; index += 1) {
      expect(windowRetryAfter(open, 60, `refill-${index}`, 65_000)).toBeNull();
    }
    const iterations = countMapIterations(open);
    iterations.reset();
    expect(windowRetryAfter(open, 60, 'sid-newer', 65_000)).toBe(1);
    expect(iterations.count()).toBe(1);
  });

  it('checks saturated capacity in O(1) map steps instead of scanning every window', () => {
    const windows = newExchangeWindows();
    for (let index = 0; index < 10_000; index += 1) {
      expect(exchangeRetryAfter(windows, 'subject', `sid-${index}`, 0)).toBeNull();
    }
    const iterations = countMapIterations(windows.subject);
    iterations.reset();
    expect(exchangeRetryAfter(windows, 'subject', 'sid-new', 0)).toBe(60);
    expect(iterations.count()).toBe(1);
    iterations.reset();
    expect(exchangeRetryAfter(windows, 'subject', 'sid-new', 0)).toBe(60);
    expect(iterations.count()).toBe(1);
  });
});
