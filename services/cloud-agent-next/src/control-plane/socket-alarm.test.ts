import { describe, expect, it } from 'vitest';
import { isStalePastAlarm, STALE_ALARM_GRACE_MS } from './socket-alarm.js';

describe('isStalePastAlarm', () => {
  const now = 10_000_000;

  it('treats an alarm older than the grace window as stale', () => {
    expect(isStalePastAlarm(now - STALE_ALARM_GRACE_MS - 1, now)).toBe(true);
    expect(isStalePastAlarm(now - STALE_ALARM_GRACE_MS, now)).toBe(true);
  });

  it('keeps a missing, future, or recently due alarm live', () => {
    expect(isStalePastAlarm(null, now)).toBe(false);
    expect(isStalePastAlarm(now - STALE_ALARM_GRACE_MS + 1, now)).toBe(false);
    expect(isStalePastAlarm(now, now)).toBe(false);
    expect(isStalePastAlarm(now + 1_000, now)).toBe(false);
  });
});
