import { describe, expect, it } from 'vitest';
import {
  ALARM_FAILURE_BACKOFF_MS,
  nextAlarmAfterFailure,
  pruneExpiredBackoff,
  type AlarmCandidate,
} from './alarm-failure-backoff.js';

const now = 1_700_000_000_000;
const candidate = (
  obligation: string,
  at: number | null
): AlarmCandidate<string> => ({ obligations: [obligation], at });

describe('nextAlarmAfterFailure', () => {
  it('keeps a healthy deadline instead of backing off the global minimum', () => {
    const candidates = [candidate('backend', now - 100), candidate('wakeup', now + 1_000)];
    const backoff = new Map([['backend', now + ALARM_FAILURE_BACKOFF_MS]]);

    expect(nextAlarmAfterFailure(candidates, backoff, now)).toBe(now + 1_000);
  });

  it('backs off a due instant when only the failed obligation remains', () => {
    const candidates = [candidate('backend', now - 100)];
    const backoff = new Map([['backend', now + ALARM_FAILURE_BACKOFF_MS]]);

    expect(nextAlarmAfterFailure(candidates, backoff, now)).toBe(
      now + ALARM_FAILURE_BACKOFF_MS
    );
  });

  it('honors a pending retry on an intervening healthy alarm', () => {
    const backoff = new Map([['backend', now + ALARM_FAILURE_BACKOFF_MS]]);

    expect(
      nextAlarmAfterFailure([candidate('backend', now)], backoff, now)
    ).toBe(now + ALARM_FAILURE_BACKOFF_MS);
    expect(backoff.get('backend')).toBe(now + ALARM_FAILURE_BACKOFF_MS);
  });

  it('does not shorten a routine re-arm with a pending retry', () => {
    const backoff = new Map([['backend', now + ALARM_FAILURE_BACKOFF_MS]]);

    expect(
      nextAlarmAfterFailure([candidate('backend', now + 10_000)], backoff, now)
    ).toBe(now + 10_000);
  });

  it('does not change a due instant when its obligation did not fail', () => {
    expect(
      nextAlarmAfterFailure([candidate('wakeup', now - 100)], new Map(), now)
    ).toBe(now - 100);
  });

  it('clamps every obligation that shares a deadline', () => {
    const candidates: AlarmCandidate<string>[] = [
      { obligations: ['tick', 'restore', 'provider'], at: now - 100 },
    ];
    const backoff = new Map([['restore', now + ALARM_FAILURE_BACKOFF_MS]]);

    expect(nextAlarmAfterFailure(candidates, backoff, now)).toBe(
      now + ALARM_FAILURE_BACKOFF_MS
    );
  });

  it('ignores absent candidates', () => {
    expect(
      nextAlarmAfterFailure(
        [candidate('backend', null), candidate('wakeup', now + 500)],
        new Map([['backend', now + ALARM_FAILURE_BACKOFF_MS]]),
        now
      )
    ).toBe(now + 500);
    expect(nextAlarmAfterFailure([], new Map(), now)).toBeNull();
  });
});

describe('pruneExpiredBackoff', () => {
  it('drops only elapsed retry instants', () => {
    const backoff = new Map([
      ['elapsed', now],
      ['pending', now + 1],
    ]);

    pruneExpiredBackoff(backoff, now);

    expect([...backoff]).toEqual([['pending', now + 1]]);
  });
});
