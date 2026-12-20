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
 * Arms a Durable Object alarm at `target` if no alarm is currently set, if the
 * existing alarm is later than `target`, or if the existing alarm is a stale
 * past timestamp (older than `graceMs`). Returns the armed timestamp.
 */
export async function scheduleAlarmAt(
  storage: AlarmStorage,
  target: number,
  now = Date.now(),
  graceMs = STALE_ALARM_GRACE_MS
): Promise<number> {
  const current = await storage.getAlarm();
  if (current === null || shouldReplaceAlarm(current, target, now, graceMs)) {
    await storage.setAlarm(target);
    return target;
  }
  return current;
}
