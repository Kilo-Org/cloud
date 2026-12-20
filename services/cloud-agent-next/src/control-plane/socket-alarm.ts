import { shouldReplaceAlarm } from '@kilocode/worker-utils';

export const MAINTENANCE_ALARM_AT_KEY = 'maintenance_alarm_at';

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
    if (next !== null && shouldReplaceAlarm(existing, next)) await storage.setAlarm(next);
  }
  return true;
}
