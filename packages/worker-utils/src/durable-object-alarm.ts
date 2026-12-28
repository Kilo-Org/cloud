/**
 * Past-alarm grace window before a stored Durable Object alarm is treated as
 * abandoned by Cloudflare (after automatic retry exhaustion) and overwritten.
 * Five minutes stays well past Cloudflare's retry window so a live due alarm
 * is never pushed back.
 */
export const STALE_ALARM_GRACE_MS = 5 * 60 * 1000;

export function isStalePastAlarm(
  scheduled: number | null,
  now = Date.now(),
  graceMs = STALE_ALARM_GRACE_MS
): boolean {
  return scheduled !== null && scheduled <= now - graceMs;
}

export function shouldReplaceAlarm(
  scheduled: number | null,
  target: number,
  now = Date.now(),
  graceMs = STALE_ALARM_GRACE_MS
): boolean {
  return scheduled === null || scheduled > target || isStalePastAlarm(scheduled, now, graceMs);
}

export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
}

/**
 * Per-storage FIFO queue for alarm read-modify-write operations. Keeping the
 * tail promise always resolved ensures a transient rejection only rejects the
 * failing caller and never poisons later operations on the same storage.
 */
const alarmQueues = new WeakMap<AlarmStorage, Promise<void>>();

function serializeAlarmOperation<T>(
  storage: AlarmStorage,
  operation: () => Promise<T>
): Promise<T> {
  const previous = alarmQueues.get(storage) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(
    () => undefined,
    () => undefined
  );
  alarmQueues.set(storage, tail);
  void tail.then(() => {
    if (alarmQueues.get(storage) === tail) alarmQueues.delete(storage);
  });
  return result;
}

function clampAlarmTime(scheduledTime: number | Date): number {
  return scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
}

/**
 * Arms a Durable Object alarm at `target` if no alarm is currently set, if the
 * existing alarm is later than `target`, or if the existing alarm is a stale
 * past timestamp (older than `graceMs`). Returns the armed timestamp.
 *
 * Operations on the same storage are serialized so concurrent near-term and
 * far-future schedules cannot both observe stale state and let the far-future
 * write overwrite the near-term alarm. The default `now` is evaluated inside
 * the serialized turn.
 */
export function scheduleAlarmAt(
  storage: AlarmStorage,
  target: number,
  now?: number,
  graceMs = STALE_ALARM_GRACE_MS
): Promise<number> {
  return serializeAlarmOperation(storage, async () => {
    const effectiveNow = now ?? Date.now();
    const current = await storage.getAlarm();
    if (current === null || shouldReplaceAlarm(current, target, effectiveNow, graceMs)) {
      await storage.setAlarm(target);
      return target;
    }
    return current;
  });
}

/**
 * Unconditionally arms the storage alarm at `target` through the same
 * per-storage serialization queue, so explicit replacement cannot race a
 * concurrent `scheduleAlarmAt`. Returns the armed timestamp.
 */
export function replaceAlarmAt(storage: AlarmStorage, target: number | Date): Promise<number> {
  return serializeAlarmOperation(storage, async () => {
    const scheduledTime = clampAlarmTime(target);
    await storage.setAlarm(target);
    return scheduledTime;
  });
}
