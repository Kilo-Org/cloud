import { describe, expect, it, vi } from 'vitest';
import {
  STALE_ALARM_GRACE_MS,
  isStalePastAlarm,
  replaceAlarmAt,
  scheduleAlarmAt,
  shouldReplaceAlarm,
  type AlarmStorage,
} from './durable-object-alarm.js';

/**
 * Local strict-FIFO async storage stub: every getAlarm/setAlarm enters one queue
 * and each operation runs to completion before the next starts, matching
 * serialized Durable Object storage ordering. Deterministic microtask turning
 * exposes overlapping read-modify-write races without timers.
 */
function createStrictFifoAlarmStorage(initial: number | null = null) {
  let alarm = initial;
  const queue: Array<() => Promise<void>> = [];
  let draining = false;

  async function drain(): Promise<void> {
    if (draining) return;
    draining = true;
    while (queue.length > 0) {
      const operation = queue.shift()!;
      await operation();
    }
    draining = false;
  }

  function enqueue<T>(operation: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      queue.push(async () => {
        try {
          resolve(operation());
        } catch (error) {
          reject(error);
        }
      });
      void drain();
    });
  }

  return {
    peek: () => alarm,
    getAlarm: () => enqueue(() => alarm),
    setAlarm: (scheduledTime: number | Date) =>
      enqueue(() => {
        alarm = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
      }),
  } satisfies AlarmStorage & { peek: () => number | null };
}

/**
 * Strict-FIFO storage whose next setAlarm blocks until released. Lets tests
 * hold an in-flight write open while issuing another call deterministically.
 */
function createGatedFifoAlarmStorage() {
  const base = createStrictFifoAlarmStorage(null);
  let releaseSet: (() => void) | undefined;
  let setEntered: (() => void) | undefined;
  const entered = new Promise<void>(resolve => {
    setEntered = resolve;
  });
  let blockNextSet = false;

  const storage: AlarmStorage & {
    blockSet: () => Promise<void>;
    releaseSet: () => void;
    peek: () => number | null;
  } = {
    peek: base.peek,
    async getAlarm() {
      return await base.getAlarm();
    },
    async setAlarm(scheduledTime: number | Date) {
      if (blockNextSet) {
        blockNextSet = false;
        const gate = new Promise<void>(resolve => {
          releaseSet = resolve;
        });
        setEntered?.();
        await gate;
      }
      await base.setAlarm(scheduledTime);
    },
    blockSet() {
      blockNextSet = true;
      return entered;
    },
    releaseSet() {
      releaseSet?.();
    },
  };
  return storage;
}

describe('durable-object-alarm', () => {
  const now = 1_800_000_000_000;

  it('treats null as non-stale and timestamps older than graceMs as stale', () => {
    expect(isStalePastAlarm(null, now)).toBe(false);
    expect(isStalePastAlarm(now - STALE_ALARM_GRACE_MS + 1, now)).toBe(false);
    expect(isStalePastAlarm(now - STALE_ALARM_GRACE_MS, now)).toBe(true);
    expect(isStalePastAlarm(now - STALE_ALARM_GRACE_MS - 60_000, now)).toBe(true);
  });

  it('replaces missing, later, and stale past alarms while keeping recent due or earlier future alarms', () => {
    const target = now + 30_000;
    expect(shouldReplaceAlarm(null, target, now)).toBe(true);
    expect(shouldReplaceAlarm(now + 60_000, target, now)).toBe(true);
    expect(shouldReplaceAlarm(now - STALE_ALARM_GRACE_MS - 1_000, target, now)).toBe(true);
    expect(shouldReplaceAlarm(now - 5_000, target, now)).toBe(false);
    expect(shouldReplaceAlarm(now + 10_000, target, now)).toBe(false);
  });

  it('scheduleAlarmAt overwrites a stale past alarm and returns target', async () => {
    const setAlarm = vi.fn(async () => {});
    const storage: AlarmStorage = {
      getAlarm: vi.fn(async () => now - STALE_ALARM_GRACE_MS - 1_000),
      setAlarm,
    };
    const target = now + 30_000;
    await expect(scheduleAlarmAt(storage, target, now)).resolves.toBe(target);
    expect(setAlarm).toHaveBeenCalledWith(target);
  });

  it('scheduleAlarmAt preserves a recently due alarm without starving it', async () => {
    const recentDue = now - 2_000;
    const setAlarm = vi.fn(async () => {});
    const storage: AlarmStorage = {
      getAlarm: vi.fn(async () => recentDue),
      setAlarm,
    };
    await expect(scheduleAlarmAt(storage, now + 30_000, now)).resolves.toBe(recentDue);
    expect(setAlarm).not.toHaveBeenCalled();
  });

  it('does not let a concurrent far-future schedule overwrite a near-term alarm', async () => {
    for (const order of ['near-first', 'far-first'] as const) {
      const storage = createStrictFifoAlarmStorage();
      const nearTerm = now + 10_000;
      const farFuture = now + 120_000;
      const calls =
        order === 'near-first'
          ? [scheduleAlarmAt(storage, nearTerm, now), scheduleAlarmAt(storage, farFuture, now)]
          : [scheduleAlarmAt(storage, farFuture, now), scheduleAlarmAt(storage, nearTerm, now)];

      await Promise.all(calls);
      expect(storage.peek(), order).toBe(nearTerm);
    }
  });

  it('preserves a near-term alarm scheduled while a replace is in flight', async () => {
    const storage = createGatedFifoAlarmStorage();
    const nearTerm = now + 10_000;
    const farFuture = now + 120_000;

    const blocked = storage.blockSet();
    const replace = replaceAlarmAt(storage, farFuture);
    await blocked;
    const schedule = scheduleAlarmAt(storage, nearTerm, now);
    storage.releaseSet();

    await Promise.all([replace, schedule]);
    expect(storage.peek()).toBe(nearTerm);
  });

  it('recovers after a transient storage rejection without poisoning the queue', async () => {
    const queued = createStrictFifoAlarmStorage();
    let failures = 1;
    const storage: AlarmStorage = {
      async getAlarm() {
        return await queued.getAlarm();
      },
      async setAlarm(scheduledTime) {
        if (failures > 0) {
          failures -= 1;
          throw new Error('injected storage rejection');
        }
        await queued.setAlarm(scheduledTime);
      },
    };

    await expect(scheduleAlarmAt(storage, now + 10_000, now)).rejects.toThrow(
      'injected storage rejection'
    );
    await expect(scheduleAlarmAt(storage, now + 20_000, now)).resolves.toBe(now + 20_000);
    expect(queued.peek()).toBe(now + 20_000);
  });
});
