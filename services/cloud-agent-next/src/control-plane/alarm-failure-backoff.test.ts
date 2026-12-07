import { describe, expect, it } from 'vitest';
import {
  ALARM_FAILURE_BACKOFF_MS,
  nextAlarmAfterFailure,
} from './alarm-failure-backoff.js';

describe('nextAlarmAfterFailure', () => {
  const now = 1_700_000_000_000;

  it('backs off a due instant after an obligation fails', () => {
    expect(nextAlarmAfterFailure(now - 1_000, true, now)).toBe(
      now + ALARM_FAILURE_BACKOFF_MS
    );
    expect(nextAlarmAfterFailure(now, true, now)).toBe(now + ALARM_FAILURE_BACKOFF_MS);
  });

  it('keeps a future deadline from a non-failing obligation', () => {
    expect(nextAlarmAfterFailure(now + 250, true, now)).toBe(now + 250);
  });

  it('does not change the instant when no obligation failed', () => {
    expect(nextAlarmAfterFailure(now - 1_000, false, now)).toBe(now - 1_000);
  });

  it('leaves an empty schedule empty', () => {
    expect(nextAlarmAfterFailure(null, true, now)).toBeNull();
  });
});
