import { describe, expect, it, vi } from 'vitest';

// Mock cloudflare:workers
vi.mock('cloudflare:workers', () => ({
  DurableObject: class FakeDurableObject {
    ctx: { storage: unknown };
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx as { storage: unknown };
      this.env = env;
    }
  },
}));

import { GmailPushIdempotency } from './idempotency';

function createFakeStorage() {
  const store = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    get: vi.fn((key: string) => Promise.resolve(store.get(key))),
    put: vi.fn((key: string, value: unknown) => {
      store.set(key, value);
      return Promise.resolve();
    }),
    delete: vi.fn((keys: string[]) => {
      for (const k of keys) store.delete(k);
      return Promise.resolve();
    }),
    list: vi.fn((opts?: { prefix?: string; limit?: number; startAfter?: string }) => {
      const result = new Map<string, unknown>();
      const sorted = [...store.entries()]
        .filter(([k]) => !opts?.prefix || k.startsWith(opts.prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      for (const [k, v] of sorted) {
        if (opts?.startAfter && k <= opts.startAfter) continue;
        result.set(k, v);
        if (opts?.limit && result.size >= opts.limit) break;
      }
      return Promise.resolve(result);
    }),
    getAlarm: vi.fn(() => Promise.resolve(alarm)),
    setAlarm: vi.fn((ts: number) => {
      alarm = ts;
      return Promise.resolve();
    }),
    _store: store,
    get _alarm() {
      return alarm;
    },
    set _alarm(ts: number | null) {
      alarm = ts;
    },
  };
}

function createInstance(storage = createFakeStorage()) {
  const ctx = { storage } as unknown;
  const instance = new GmailPushIdempotency(
    ctx as ConstructorParameters<typeof GmailPushIdempotency>[0],
    {} as ConstructorParameters<typeof GmailPushIdempotency>[1]
  );
  return { instance, storage };
}

describe('GmailPushIdempotency', () => {
  describe('checkAndMark', () => {
    it('returns false on first call (not a duplicate)', async () => {
      const { instance } = createInstance();
      const result = await instance.checkAndMark('msg-1');
      expect(result).toBe(false);
    });

    it('returns true on second call with same messageId (duplicate)', async () => {
      const { instance } = createInstance();
      await instance.checkAndMark('msg-2');
      const result = await instance.checkAndMark('msg-2');
      expect(result).toBe(true);
    });

    it('returns false for different messageIds', async () => {
      const { instance } = createInstance();
      await instance.checkAndMark('msg-3');
      const result = await instance.checkAndMark('msg-4');
      expect(result).toBe(false);
    });

    it('stores timestamp in storage', async () => {
      const { instance, storage } = createInstance();
      const before = Date.now();
      await instance.checkAndMark('msg-5');
      const stored = storage._store.get('msg:msg-5') as number;
      expect(stored).toBeGreaterThanOrEqual(before);
      expect(stored).toBeLessThanOrEqual(Date.now());
    });

    it('sets alarm on first mark', async () => {
      const { instance, storage } = createInstance();
      await instance.checkAndMark('msg-6');
      expect(storage.setAlarm).toHaveBeenCalled();
    });

    it('does not schedule a new alarm when one is already armed', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_700_000_000_000);
        const storage = createFakeStorage();
        storage._alarm = 1_700_003_600_000;
        const { instance } = createInstance(storage);

        await instance.checkAndMark('msg-existing-alarm');

        expect(storage.getAlarm).toHaveBeenCalledTimes(1);
        expect(storage.setAlarm).not.toHaveBeenCalled();
        expect(storage._alarm).toBe(1_700_003_600_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not overwrite pre-existing future or overdue alarms', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        for (const alarmTime of [now + 3_600_000, now - 1_000]) {
          const storage = createFakeStorage();
          storage._alarm = alarmTime;
          const { instance } = createInstance(storage);

          await instance.checkAndMark('msg-preserve');

          expect(storage.setAlarm).not.toHaveBeenCalled();
          expect(storage._alarm).toBe(alarmTime);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('coalesces concurrent marks into a single alarm read and write', async () => {
      const storage = createFakeStorage();
      const { instance } = createInstance(storage);

      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => instance.checkAndMark(`msg-burst-${i}`))
      );

      expect(results.every(r => r === false)).toBe(true);
      expect(storage.getAlarm).toHaveBeenCalledTimes(1);
      expect(storage.setAlarm).toHaveBeenCalledTimes(1);
    });

    it('schedules only one alarm across sequential marks', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_700_000_000_000);
        const storage = createFakeStorage();
        const { instance } = createInstance(storage);

        await instance.checkAndMark('msg-seq-0');
        await instance.checkAndMark('msg-seq-1');
        await instance.checkAndMark('msg-seq-2');

        expect(storage.setAlarm).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not touch alarm state for duplicate messageIds', async () => {
      const storage = createFakeStorage();
      const { instance } = createInstance(storage);
      await instance.checkAndMark('msg-dup');

      storage.setAlarm.mockClear();
      storage.getAlarm.mockClear();
      expect(await instance.checkAndMark('msg-dup')).toBe(true);
      expect(storage.getAlarm).not.toHaveBeenCalled();
      expect(storage.setAlarm).not.toHaveBeenCalled();
    });

    it('treats alarm scheduling failures as best-effort', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const failModes = [
          (storage: ReturnType<typeof createFakeStorage>) =>
            storage.getAlarm.mockRejectedValueOnce(new Error('transient storage failure')),
          (storage: ReturnType<typeof createFakeStorage>) =>
            storage.setAlarm.mockRejectedValueOnce(new Error('transient storage failure')),
        ];

        for (const [index, fail] of failModes.entries()) {
          const storage = createFakeStorage();
          fail(storage);
          const { instance } = createInstance(storage);

          expect(await instance.checkAndMark(`msg-alarm-fail-${index}`)).toBe(false);
          expect(storage._store.has(`msg:msg-alarm-fail-${index}`)).toBe(true);

          // The in-flight state is cleared so the next mark retries scheduling.
          expect(await instance.checkAndMark(`msg-alarm-retry-${index}`)).toBe(false);
          expect(storage._alarm).not.toBeNull();
        }

        expect(warn).toHaveBeenCalledTimes(failModes.length);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('alarm', () => {
    it('deletes entries older than 24h', async () => {
      const storage = createFakeStorage();
      const { instance } = createInstance(storage);
      const old = Date.now() - 86_400_000 - 1000;
      storage._store.set('msg:old-1', old);
      storage._store.set('msg:old-2', old);
      storage._store.set('msg:recent', Date.now());

      await instance.alarm();

      expect(storage.delete).toHaveBeenCalledWith(['msg:old-1', 'msg:old-2']);
    });

    it('re-arms alarm if entries remain after cleanup', async () => {
      const storage = createFakeStorage();
      const { instance } = createInstance(storage);
      storage._store.set('msg:old', Date.now() - 86_400_000 - 1000);
      storage._store.set('msg:recent', Date.now());

      await instance.alarm();

      expect(storage.setAlarm).toHaveBeenCalled();
    });

    it('does not re-arm alarm if all entries deleted', async () => {
      const storage = createFakeStorage();
      const { instance } = createInstance(storage);
      storage._store.set('msg:old', Date.now() - 86_400_000 - 1000);

      await instance.alarm();

      expect(storage.setAlarm).not.toHaveBeenCalled();
    });

    it('re-arms the alarm on the next mark after an empty sweep', async () => {
      const storage = createFakeStorage();
      const { instance } = createInstance(storage);
      storage._store.set('msg:old', Date.now() - 86_400_000 - 1000);
      await instance.alarm();
      expect(storage.setAlarm).not.toHaveBeenCalled();

      await instance.checkAndMark('msg-fresh');

      expect(storage.setAlarm).toHaveBeenCalledTimes(1);
    });

    it('fires hourly cleanup under steady traffic instead of starving it', async () => {
      vi.useFakeTimers();
      try {
        const start = 1_700_000_000_000;
        vi.setSystemTime(start);
        const storage = createFakeStorage();
        const { instance } = createInstance(storage);

        await instance.checkAndMark('first');
        expect(storage._alarm).toBe(start + 3_600_000);

        // One message every 30 minutes for 25 hours.
        for (let i = 1; i <= 50; i++) {
          vi.setSystemTime(start + i * 1_800_000);
          if (storage._alarm !== null && Date.now() >= storage._alarm) {
            // The runtime clears the fired alarm before invoking the handler.
            storage._alarm = null;
            await instance.alarm();
          }
          await instance.checkAndMark(`steady-${i}`);
        }

        expect(storage._store.has('msg:first')).toBe(false);
        expect(storage._store.has('msg:steady-50')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
