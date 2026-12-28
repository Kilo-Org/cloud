import { describe, expect, it } from 'vitest';
import { exchangeRetryAfter, newExchangeWindows } from '../../src/exchange/limits';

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

  it('keeps at most 10,000 windows a limit and admits a new key by evicting the oldest unspent', () => {
    const windows = newExchangeWindows();
    for (let index = 0; index < 10_000; index += 1) {
      expect(exchangeRetryAfter(windows, 'subject', `sid-${index}`, 0)).toBeNull();
    }
    // A new key is admitted instead of waiting on the full map, evicting the oldest unspent window.
    expect(exchangeRetryAfter(windows, 'subject', 'sid-churn', 0)).toBeNull();
    expect(windows.subject.size).toBe(10_000);
    expect(windows.subject.has('sid-0')).toBe(false);
    expect(windows.subject.has('sid-churn')).toBe(true);
    // The new key's window rolls over a minute after it opened.
    expect(exchangeRetryAfter(windows, 'subject', 'sid-churn', 60_000)).toBeNull();
    expect(windows.subject.has('sid-0')).toBe(false);
  });
});
