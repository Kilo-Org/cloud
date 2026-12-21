import { describe, expect, it, vi } from 'vitest';
import { MAINTENANCE_ALARM_AT_KEY, runSocketOnlyAlarm } from './socket-alarm.js';

function storageWith(alarm: number | null, maintenanceAt: number | null) {
  let alarmValue = alarm;
  const setAlarm = vi.fn(async (at: number) => {
    alarmValue = at;
  });
  const storage = {
    kv: {
      get: vi.fn((key: string) => (key === MAINTENANCE_ALARM_AT_KEY ? maintenanceAt : undefined)),
      put: vi.fn(),
    },
    getAlarm: vi.fn(async () => alarmValue),
    setAlarm,
  };
  return { storage: storage as unknown as DurableObjectStorage, setAlarm };
}

describe('runSocketOnlyAlarm', () => {
  it('replaces a stale past alarm with the next socket deadline', async () => {
    const now = Date.now();
    const nextAt = now + 60_000;
    const { storage, setAlarm } = storageWith(now - 10 * 60_000, null);
    let socketAt = now;
    const socketAlarmAt = () => {
      const current = socketAt;
      socketAt = nextAt;
      return current;
    };

    const ran = await runSocketOnlyAlarm(storage, socketAlarmAt, async () => {});

    expect(ran).toBe(true);
    expect(setAlarm).toHaveBeenCalledTimes(1);
    expect(setAlarm).toHaveBeenCalledWith(nextAt);
  });

  it('keeps a recently due alarm so its delivery is not delayed', async () => {
    const now = Date.now();
    const dueAt = now - 5_000;
    const nextAt = now + 60_000;
    const { storage, setAlarm } = storageWith(dueAt, null);
    let socketAt = now;
    const socketAlarmAt = () => {
      const current = socketAt;
      socketAt = nextAt;
      return current;
    };

    const ran = await runSocketOnlyAlarm(storage, socketAlarmAt, async () => {});

    expect(ran).toBe(true);
    expect(setAlarm).not.toHaveBeenCalled();
  });
});
