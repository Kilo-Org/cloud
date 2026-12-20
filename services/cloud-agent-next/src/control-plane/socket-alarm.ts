export const MAINTENANCE_ALARM_AT_KEY = 'maintenance_alarm_at';

/**
 * Grace window past which a stored past alarm is treated as abandoned (e.g.
 * after Cloudflare exhausted automatic alarm retries) and overwritten. Five
 * minutes stays well past Cloudflare's retry window so a live due alarm is
 * never pushed back.
 */
export const STALE_ALARM_GRACE_MS = 5 * 60 * 1000;

export function isStalePastAlarm(scheduled: number | null, now = Date.now()): boolean {
  return scheduled !== null && scheduled <= now - STALE_ALARM_GRACE_MS;
}

export function firstAlarmAt(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  return right === null ? left : Math.min(left, right);
}

export function saveMaintenanceAlarmAt(storage: DurableObjectStorage, at: number | null): void {
  if (storage.kv.get(MAINTENANCE_ALARM_AT_KEY) !== at) {
    storage.kv.put(MAINTENANCE_ALARM_AT_KEY, at);
  }
}

export async function runSocketOnlyAlarm(
  storage: DurableObjectStorage,
  socketAlarmAt: () => number | null,
  recheck: () => Promise<void>
): Promise<boolean> {
  const now = Date.now();
  const socketAt = socketAlarmAt();
  if (socketAt === null || socketAt > now) return false;
  const maintenanceAt = storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY);
  // An old alarm with no persisted maintenance deadline still gets a full pass.
  if (maintenanceAt === undefined || (maintenanceAt !== null && maintenanceAt <= now)) return false;
  try {
    await recheck();
  } finally {
    const existing = await storage.getAlarm();
    const next = firstAlarmAt(
      storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY) ?? null,
      socketAlarmAt()
    );
    if (next !== null && (existing === null || next < existing)) await storage.setAlarm(next);
  }
  return true;
}
