import type { AlarmStorage } from './durable-object-alarm.js';

/**
 * Local strict-FIFO async storage stub: every getAlarm/setAlarm enters one queue
 * and each operation runs to completion before the next starts, matching
 * serialized Durable Object storage ordering. Deterministic microtask turning
 * exposes overlapping read-modify-write races without timers.
 */
export function createStrictFifoAlarmStorage(initial: number | null = null) {
  let alarm = initial;
  let getCalls = 0;
  let setCalls = 0;
  const queue: Array<() => Promise<void>> = [];
  let draining = false;

  async function drain(): Promise<void> {
    if (draining) return;
    draining = true;
    while (queue.length > 0) {
      const operation = queue.shift();
      if (!operation) break;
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
  } satisfies AlarmStorage & {
    peek: () => number | null;
    counts: () => { getCalls: number; setCalls: number };
  };
}

/**
 * Strict-FIFO storage whose next setAlarm blocks until released. Lets tests
 * hold an in-flight write open while issuing another call deterministically.
 */
export function createGatedFifoAlarmStorage(initial: number | null = null) {
  const base = createStrictFifoAlarmStorage(initial);
  let releaseSet: (() => void) | undefined;
  let setEntered: (() => void) | undefined;
  const entered = new Promise<void>(resolve => {
    setEntered = resolve;
  });
  let blockNextSet = false;

  const storage: AlarmStorage & {
    counts: () => { getCalls: number; setCalls: number };
    blockSet: () => Promise<void>;
    releaseSet: () => void;
    peek: () => number | null;
  } = {
    peek: base.peek,
    counts: base.counts,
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
