import { describe, expect, it, vi } from 'vitest';
import {
  STALE_ALARM_GRACE_MS,
  isStalePastAlarm,
  scheduleAlarmAt,
  shouldReplaceAlarm,
  type AlarmStorage,
} from './durable-object-alarm.js';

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
});
