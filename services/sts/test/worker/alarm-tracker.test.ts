import { describe, expect, it } from 'vitest';
import { AlarmTracker } from '../../src/audit/log';

/**
 * Local strict-FIFO async storage stub: each getAlarm/setAlarm runs to
 * completion before the next queued operation, matching serialized Durable
 * Object storage ordering and deterministically exposing overlapping
 * read-modify-write races without timers or real infrastructure.
 */
function createStrictFifoAlarmStorage(initial: number | null = null) {
  let alarm = initial;
  let getCalls = 0;
  let setCalls = 0;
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
    counts: () => ({ getCalls, setCalls }),
    getAlarm: () => {
      getCalls += 1;
      return enqueue(() => alarm);
    },
    setAlarm: (scheduledTime: number | Date) => {
      setCalls += 1;
      return enqueue(() => {
        alarm = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
      });
    },
  };
}

type StrictFifoAlarmStorage = ReturnType<typeof createStrictFifoAlarmStorage>;

/**
 * Strict-FIFO storage whose next setAlarm blocks until released, allowing a
 * test to hold an in-flight write open while issuing another tracker call.
 */
function createGatedAlarmStorage(initial: number | null = null) {
  const base = createStrictFifoAlarmStorage(initial);
  // Resolves when setAlarm starts; release is assigned per gate below.
  let signalEntered: (() => void) | undefined;
  const setEntered = new Promise<void>(resolve => {
    signalEntered = resolve;
  });
  let releaseGate: (() => void) | undefined;
  let blockNextSet = false;

  return {
    peek: base.peek,
    counts: base.counts,
    async getAlarm() {
      return await base.getAlarm();
    },
    async setAlarm(scheduledTime: number | Date) {
      if (blockNextSet) {
        blockNextSet = false;
        const gate = new Promise<void>(resolve => {
          releaseGate = resolve;
        });
        signalEntered?.();
        await gate;
      }
      await base.setAlarm(scheduledTime);
    },
    blockSet() {
      blockNextSet = true;
      return setEntered;
    },
    releaseSet() {
      releaseGate?.();
    },
  };
}

function asStorage(storage: unknown): DurableObjectStorage {
  return storage as DurableObjectStorage;
}

function flush(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

describe('AlarmTracker', () => {
  it('serializes concurrent scheduleAt calls so far-future never overwrites near-term', async () => {
    const storage = createStrictFifoAlarmStorage();
    const tracker = new AlarmTracker(asStorage(storage));
    const now = Date.now();
    const nearTerm = now + 10_000;
    const farFuture = now + 120_000;

    await Promise.all([tracker.scheduleAt(nearTerm), tracker.scheduleAt(farFuture)]);
    expect(storage.peek()).toBe(nearTerm);
  });

  it('does not short-circuit on a stale cached alarm while replaceAt is in flight', async () => {
    const storage = createGatedAlarmStorage();
    const tracker = new AlarmTracker(asStorage(storage));
    const now = Date.now();
    const nearTerm = now + 10_000;
    const farFuture = now + 120_000;

    await tracker.scheduleAt(nearTerm);
    expect(storage.peek()).toBe(nearTerm);

    const blocked = storage.blockSet();
    const replace = tracker.replaceAt(farFuture);
    await blocked;
    const schedule = tracker.scheduleAt(nearTerm);
    storage.releaseSet();

    await Promise.all([replace, schedule]);
    expect(storage.peek()).toBe(nearTerm);
  });

  it('does not repopulate stale cache when clear runs while a schedule is awaiting storage', async () => {
    const storage = createGatedAlarmStorage();
    const tracker = new AlarmTracker(asStorage(storage));
    const now = Date.now();
    const nearTerm = now + 10_000;
    const laterFuture = now + 120_000;

    const blocked = storage.blockSet();
    const pending = tracker.scheduleAt(nearTerm);
    await blocked;
    tracker.clear();
    storage.releaseSet();
    await pending;

    await tracker.scheduleAt(laterFuture);
    // The post-clear schedule must query storage again instead of trusting stale cache.
    expect(storage.counts().getCalls).toBe(2);
  });

  it('rejects only the failing caller after a transient storage error and keeps working', async () => {
    const base = createStrictFifoAlarmStorage();
    let failSet = true;
    const storage = {
      getAlarm: base.getAlarm,
      async setAlarm(scheduledTime: number | Date) {
        if (failSet) {
          failSet = false;
          throw new Error('injected transient storage failure');
        }
        await base.setAlarm(scheduledTime);
      },
    };
    const tracker = new AlarmTracker(asStorage(storage));
    const now = Date.now();

    await expect(tracker.scheduleAt(now + 10_000)).rejects.toThrow(
      'injected transient storage failure'
    );
    const next = tracker.scheduleAt(now + 20_000);
    const alsoQueued = tracker.scheduleAt(now + 30_000);
    await expect(next).resolves.toBeUndefined();
    await expect(alsoQueued).resolves.toBeUndefined();
    expect(base.peek()).toBe(now + 20_000);
  });

  it('keeps the steady-state future cache fast path at zero storage calls', async () => {
    const storage = createStrictFifoAlarmStorage();
    const tracker = new AlarmTracker(asStorage(storage));
    const now = Date.now();

    await tracker.scheduleAt(now + 60_000);
    expect(storage.counts()).toEqual({ getCalls: 1, setCalls: 1 });

    await tracker.scheduleAt(now + 120_000);
    await flush();
    expect(storage.counts()).toEqual({ getCalls: 1, setCalls: 1 });
    expect(storage.peek()).toBe(now + 60_000);
  });

  it('serializes replaceAt failure recovery so subsequent queued schedules run', async () => {
    const base = createStrictFifoAlarmStorage();
    let failSet = true;
    const storage = {
      getAlarm: base.getAlarm,
      async setAlarm(scheduledTime: number | Date) {
        if (failSet) {
          failSet = false;
          throw new Error('injected transient replace failure');
        }
        await base.setAlarm(scheduledTime);
      },
    };
    const tracker = new AlarmTracker(asStorage(storage));
    const now = Date.now();

    const failing = tracker.replaceAt(now + 90_000);
    const queued = tracker.scheduleAt(now + 15_000);
    await expect(failing).rejects.toThrow('injected transient replace failure');
    await expect(queued).resolves.toBeUndefined();
    expect(base.peek()).toBe(now + 15_000);
  });
});
