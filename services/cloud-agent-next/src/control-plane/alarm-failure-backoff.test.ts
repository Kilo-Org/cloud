import { describe, expect, it } from 'vitest';
import {
  ALARM_FAILURE_BACKOFF_MS,
  nextAlarmAfterFailure,
  type AlarmCandidate,
} from './alarm-failure-backoff.js';

describe('nextAlarmAfterFailure', () => {
  const now = 1_700_000_000_000;
  const failed = new Set(['backend']);

  it('keeps a healthy deadline instead of backing off the global minimum', () => {
    const candidates: AlarmCandidate[] = [
      { obligation: 'backend', at: now - 100 },
      { obligation: 'wakeup', at: now + 1_000 },
    ];

    expect(nextAlarmAfterFailure(candidates, failed, now)).toBe(now + 1_000);
  });

  it('backs off a due instant when only the failed obligation remains', () => {
    const candidates: AlarmCandidate[] = [{ obligation: 'backend', at: now - 100 }];

    expect(nextAlarmAfterFailure(candidates, failed, now)).toBe(
      now + ALARM_FAILURE_BACKOFF_MS
    );
  });

  it('leaves a failed obligation future deadline intact', () => {
    const candidates: AlarmCandidate[] = [{ obligation: 'backend', at: now + 250 }];

    expect(nextAlarmAfterFailure(candidates, failed, now)).toBe(now + 250);
  });

  it('does not change a due instant when its obligation did not fail', () => {
    const candidates: AlarmCandidate[] = [{ obligation: 'wakeup', at: now - 100 }];

    expect(nextAlarmAfterFailure(candidates, failed, now)).toBe(now - 100);
  });

  it('ignores absent candidates', () => {
    expect(
      nextAlarmAfterFailure(
        [
          { obligation: 'backend', at: null },
          { obligation: 'wakeup', at: now + 500 },
        ],
        failed,
        now
      )
    ).toBe(now + 500);
    expect(nextAlarmAfterFailure([], failed, now)).toBeNull();
  });
});
