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
    put: vi.fn((keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      if (typeof keyOrEntries === 'string') {
        store.set(keyOrEntries, value);
      } else {
        for (const [k, v] of Object.entries(keyOrEntries)) store.set(k, v);
      }
      return Promise.resolve();
    }),
    delete: vi.fn((keys: string[]) => {
      for (const k of keys) store.delete(k);
      return Promise.resolve();
    }),
    list: vi.fn(
      (opts?: {
        prefix?: string;
        limit?: number;
        start?: string;
        startAfter?: string;
        end?: string;
      }) => {
        const result = new Map<string, unknown>();
        const sorted = [...store.entries()]
          .filter(([k]) => !opts?.prefix || k.startsWith(opts.prefix))
          .sort(([a], [b]) => a.localeCompare(b));
        for (const [k, v] of sorted) {
          if (opts?.start && k < opts.start) continue;
          if (opts?.startAfter && k <= opts.startAfter) continue;
          if (opts?.end && k >= opts.end) continue;
          result.set(k, v);
          if (opts?.limit && result.size >= opts.limit) break;
        }
        return Promise.resolve(result);
      }
    ),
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
  const pending: Promise<unknown>[] = [];
  const waitUntil = vi.fn((promise: Promise<unknown>) => {
    pending.push(promise);
  });
  const ctx = { storage, waitUntil } as unknown;
  const instance = new GmailPushIdempotency(
    ctx as ConstructorParameters<typeof GmailPushIdempotency>[0],
    {} as ConstructorParameters<typeof GmailPushIdempotency>[1]
  );
  const flush = async () => {
    await Promise.all(pending.splice(0));
  };
  return { instance, storage, waitUntil, flush };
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

    it('sets alarm on first mark at the entry expiry', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        const { instance, storage, flush } = createInstance();
        await instance.checkAndMark('msg-6');
        await flush();
        expect(storage.setAlarm).toHaveBeenCalledWith(now + 86_400_000);
        expect(storage._alarm).toBe(now + 86_400_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('resolves before background alarm scheduling finishes', async () => {
      const storage = createFakeStorage();
      let releaseGetAlarm!: () => void;
      storage.getAlarm.mockImplementationOnce(
        () =>
          new Promise<number | null>(resolve => {
            releaseGetAlarm = () => resolve(null);
          })
      );
      const { instance, waitUntil, flush } = createInstance(storage);

      const result = await instance.checkAndMark('msg-background');

      expect(result).toBe(false);
      expect(storage._store.has('msg:msg-background')).toBe(true);
      expect(waitUntil).toHaveBeenCalledTimes(1);
      expect(storage.getAlarm).toHaveBeenCalledTimes(1);
      expect(storage.setAlarm).not.toHaveBeenCalled();

      releaseGetAlarm();
      await flush();
      expect(storage.setAlarm).toHaveBeenCalledTimes(1);
    });

    it('does not schedule a new alarm when one is already armed', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_700_000_000_000);
        const storage = createFakeStorage();
        storage._alarm = 1_700_003_600_000;
        const { instance, flush } = createInstance(storage);

        await instance.checkAndMark('msg-existing-alarm');
        await flush();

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
          const { instance, flush } = createInstance(storage);

          await instance.checkAndMark('msg-preserve');
          await flush();

          expect(storage.setAlarm).not.toHaveBeenCalled();
          expect(storage._alarm).toBe(alarmTime);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('moves a later existing alarm earlier to the entry expiry', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        const storage = createFakeStorage();
        storage._alarm = now + 200_000_000;
        const { instance, flush } = createInstance(storage);

        await instance.checkAndMark('msg-pull-earlier');
        await flush();

        expect(storage.setAlarm).toHaveBeenCalledWith(now + 86_400_000);
        expect(storage._alarm).toBe(now + 86_400_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('coalesces concurrent marks into a single alarm read and write', async () => {
      const storage = createFakeStorage();
      const { instance, flush } = createInstance(storage);

      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => instance.checkAndMark(`msg-burst-${i}`))
      );
      await flush();

      expect(results.every(r => r === false)).toBe(true);
      expect(storage.getAlarm).toHaveBeenCalledTimes(1);
      expect(storage.setAlarm).toHaveBeenCalledTimes(1);
    });

    it('pulls an in-flight later alarm earlier when cleanup finds an earlier expiry', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        const storage = createFakeStorage();
        const recent = now - 1000;
        storage._store.set('meta:legacy-msg-migrated-v1', 1);
        storage._store.set('msg:recent', recent);
        storage._store.set(`exp:${String(recent).padStart(16, '0')}:recent`, 'msg:recent');

        let releaseGetAlarm!: () => void;
        storage.getAlarm.mockImplementationOnce(
          () =>
            new Promise<number | null>(resolve => {
              releaseGetAlarm = () => resolve(null);
            })
        );

        const { instance, flush } = createInstance(storage);
        await instance.checkAndMark('msg-concurrent');

        // Hold the limit-1 remaining probe so the alarm is known to reach its
        // in-flight alarm check before checkAndMark's getAlarm resolves.
        const listImpl = storage.list.getMockImplementation();
        if (!listImpl) throw new Error('missing list mock implementation');
        let signalRemainingProbe!: () => void;
        const remainingProbeStarted = new Promise<void>(resolve => {
          signalRemainingProbe = resolve;
        });
        let releaseRemainingProbe!: () => void;
        let heldProbe = false;
        storage.list.mockImplementation(opts => {
          if (!heldProbe && opts?.prefix === 'exp:' && opts.limit === 1 && !opts.end) {
            heldProbe = true;
            signalRemainingProbe();
            return new Promise(resolve => {
              releaseRemainingProbe = () => resolve(listImpl(opts));
            });
          }
          return listImpl(opts);
        });

        const alarmPromise = instance.alarm();
        await remainingProbeStarted;
        releaseRemainingProbe();
        // Let alarm() resume past the remaining probe and await the in-flight check.
        for (let i = 0; i < 10; i++) await Promise.resolve();
        expect(storage.setAlarm).not.toHaveBeenCalled();

        releaseGetAlarm();
        await flush();
        await alarmPromise;

        expect(storage._alarm).toBe(recent + 86_400_000);
        expect(storage.setAlarm).toHaveBeenLastCalledWith(recent + 86_400_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('schedules only one alarm across sequential marks', async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_700_000_000_000);
        const storage = createFakeStorage();
        const { instance, flush } = createInstance(storage);

        await instance.checkAndMark('msg-seq-0');
        await instance.checkAndMark('msg-seq-1');
        await instance.checkAndMark('msg-seq-2');
        await flush();

        expect(storage.setAlarm).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not touch alarm state for duplicate messageIds', async () => {
      const storage = createFakeStorage();
      const { instance, flush } = createInstance(storage);
      await instance.checkAndMark('msg-dup');
      await flush();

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
          const { instance, flush } = createInstance(storage);

          expect(await instance.checkAndMark(`msg-alarm-fail-${index}`)).toBe(false);
          expect(storage._store.has(`msg:msg-alarm-fail-${index}`)).toBe(true);
          await flush();

          // The in-flight state is cleared so the next mark retries scheduling.
          expect(await instance.checkAndMark(`msg-alarm-retry-${index}`)).toBe(false);
          await flush();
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

      const expPrefix = `exp:${String(old).padStart(16, '0')}:`;
      expect(storage.delete).toHaveBeenCalledWith([
        'msg:old-1',
        `${expPrefix}old-1`,
        'msg:old-2',
        `${expPrefix}old-2`,
      ]);
      expect(storage._store.has('msg:old-1')).toBe(false);
      expect(storage._store.has('msg:old-2')).toBe(false);
    });

    it('re-arms alarm at the earliest remaining entry expiry after cleanup', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        const storage = createFakeStorage();
        const { instance } = createInstance(storage);
        storage._store.set('meta:legacy-msg-migrated-v1', 1);
        const old = now - 86_400_000 - 1000;
        const recent = now - 1000;
        storage._store.set('msg:old', old);
        storage._store.set(`exp:${String(old).padStart(16, '0')}:old`, 'msg:old');
        storage._store.set('msg:recent', recent);
        storage._store.set(`exp:${String(recent).padStart(16, '0')}:recent`, 'msg:recent');

        storage.list.mockClear();
        await instance.alarm();

        expect(storage.setAlarm).toHaveBeenCalledTimes(1);
        expect(storage.setAlarm).toHaveBeenCalledWith(recent + 86_400_000);
        expect(storage._alarm).toBe(recent + 86_400_000);
        // No additional storage read is issued beyond the bounded remaining probe.
        const probes = storage.list.mock.calls.filter(
          ([c]) => c?.prefix === 'exp:' && c?.limit === 1 && !c?.end
        );
        expect(probes).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('floors the next cleanup alarm at now + 1 for a due remaining entry', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        const cutoff = now - 86_400_000;
        vi.setSystemTime(now);
        const storage = createFakeStorage();
        const { instance } = createInstance(storage);
        storage._store.set('meta:legacy-msg-migrated-v1', 1);
        // Exact TTL boundary is retained by the sweep, so its expiry equals now.
        storage._store.set('msg:boundary', cutoff);
        storage._store.set(`exp:${String(cutoff).padStart(16, '0')}:boundary`, 'msg:boundary');

        await instance.alarm();

        expect(storage._store.has('msg:boundary')).toBe(true);
        expect(storage.setAlarm).toHaveBeenCalledWith(now + 1);
        expect(storage._alarm).toBe(now + 1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('deletes malformed exp keys so they cannot re-arm the alarm in a loop', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        const storage = createFakeStorage();
        const { instance } = createInstance(storage);
        storage._store.set('meta:legacy-msg-migrated-v1', 1);
        storage._store.set('msg:malformed', now);
        storage._store.set('exp:not-a-timestamp:malformed', 'msg:malformed');

        await instance.alarm();

        expect(storage._store.has('exp:not-a-timestamp:malformed')).toBe(false);
        expect(storage._store.has('msg:malformed')).toBe(true);
        expect(storage.setAlarm).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('skips and deletes malformed exp keys to arm at the next valid expiry', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        const storage = createFakeStorage();
        const { instance } = createInstance(storage);
        storage._store.set('meta:legacy-msg-migrated-v1', 1);
        const recent = now - 1000;
        storage._store.set('msg:recent', recent);
        storage._store.set(`exp:${String(recent).padStart(16, '0')}:recent`, 'msg:recent');
        storage._store.set('exp:000169991360000x:malformed', 'msg:malformed');

        await instance.alarm();

        expect(storage._store.has('exp:000169991360000x:malformed')).toBe(false);
        expect(storage.setAlarm).toHaveBeenCalledWith(recent + 86_400_000);
        expect(storage._alarm).toBe(recent + 86_400_000);
      } finally {
        vi.useRealTimers();
      }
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
      const { instance, flush } = createInstance(storage);
      storage._store.set('msg:old', Date.now() - 86_400_000 - 1000);
      await instance.alarm();
      expect(storage.setAlarm).not.toHaveBeenCalled();

      await instance.checkAndMark('msg-fresh');
      await flush();

      expect(storage.setAlarm).toHaveBeenCalledTimes(1);
    });

    it('writes an expiry-ordered index entry atomically with the message marker', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        vi.setSystemTime(now);
        const storage = createFakeStorage();
        const { instance, flush } = createInstance(storage);

        await instance.checkAndMark('id:with:colons');
        await flush();

        expect(storage._store.get('msg:id:with:colons')).toBe(now);
        expect(storage._store.get(`exp:${String(now).padStart(16, '0')}:id:with:colons`)).toBe(
          'msg:id:with:colons'
        );
        expect(storage.put).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sweeps only expired exp keys with a bounded range and retains unexpired keys', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        const cutoff = now - 86_400_000;
        vi.setSystemTime(now);
        const storage = createFakeStorage();
        const { instance } = createInstance(storage);

        // Mark the legacy migration as already done so only the indexed path runs.
        storage._store.set('meta:legacy-msg-migrated-v1', 1);
        const insert = (ts: number, id: string) => {
          const m = `msg:${id}`;
          storage._store.set(m, ts);
          storage._store.set(`exp:${String(ts).padStart(16, '0')}:${id}`, m);
        };

        insert(cutoff - 1, 'expired');
        // Enough expired entries to exercise KV_BATCH_LIMIT delete chunking.
        for (let i = 0; i < 100; i++) insert(cutoff - 2 - i, `expired-${i}`);
        // Exact TTL boundary and many unexpired entries must be retained.
        insert(cutoff, 'boundary');
        for (let i = 0; i < 200; i++) insert(now - i, `fresh-${i}`);

        storage.list.mockClear();
        await instance.alarm();

        expect(storage._store.has('msg:expired')).toBe(false);
        expect(storage._store.has(`exp:${String(cutoff - 1).padStart(16, '0')}:expired`)).toBe(
          false
        );
        for (let i = 0; i < 100; i++) {
          expect(storage._store.has(`msg:expired-${i}`)).toBe(false);
          expect(
            storage._store.has(`exp:${String(cutoff - 2 - i).padStart(16, '0')}:expired-${i}`)
          ).toBe(false);
        }
        expect(storage._store.has('msg:boundary')).toBe(true);
        expect(storage._store.has('exp:0001699913600000:boundary')).toBe(true);
        for (let i = 0; i < 200; i++) expect(storage._store.has(`msg:fresh-${i}`)).toBe(true);

        const listCalls = storage.list.mock.calls.map(c => c[0]);
        expect(listCalls.some(c => c?.prefix === 'msg:')).toBe(false);
        const sweepCalls = listCalls.filter(c => c?.prefix === 'exp:' && c?.end);
        expect(sweepCalls.length).toBeGreaterThan(0);
        for (const call of sweepCalls) {
          expect(call?.end).toBe(`exp:${String(cutoff).padStart(16, '0')}`);
        }
        // Remaining check uses a single-key bounded read.
        expect(listCalls.some(c => c?.prefix === 'exp:' && c?.limit === 1 && !c?.end)).toBe(true);
        // Cleanup respects the 128-key delete batch limit and deletes pairs together.
        expect(storage.delete.mock.calls.length).toBeGreaterThan(1);
        for (const call of storage.delete.mock.calls) {
          const keys = call[0] as string[];
          expect(keys.length).toBeLessThanOrEqual(128);
          expect(keys.length % 2).toBe(0);
          for (let i = 0; i < keys.length; i += 2) {
            const pair = [keys[i], keys[i + 1]];
            const msg = pair.find(k => k.startsWith('msg:'));
            const exp = pair.find(k => k.startsWith('exp:'));
            expect(msg).toBeDefined();
            expect(exp).toBeDefined();
            expect(exp?.endsWith(`:${msg?.slice('msg:'.length)}`)).toBe(true);
          }
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('deletes expired msg/exp pairs together during migration so reused ids stay marked', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        const cutoff = now - 86_400_000;
        const expiredTs = cutoff - 1;
        vi.setSystemTime(now);
        const storage = createFakeStorage();
        const { instance, flush } = createInstance(storage);

        // New-version entry that expired before the first alarm ran, with no
        // migration marker yet.
        storage._store.set('msg:reused', expiredTs);
        storage._store.set(`exp:${String(expiredTs).padStart(16, '0')}:reused`, 'msg:reused');

        await instance.alarm();

        expect(storage._store.has('msg:reused')).toBe(false);
        expect(storage._store.has(`exp:${String(expiredTs).padStart(16, '0')}:reused`)).toBe(false);

        // A duplicate arriving after expiry is re-marked with a fresh expiry index.
        expect(await instance.checkAndMark('reused')).toBe(false);
        await flush();
        expect(storage._store.has('msg:reused')).toBe(true);

        await instance.alarm();

        // The stale index entry must not have deleted the freshly written marker.
        expect(storage._store.has('msg:reused')).toBe(true);
        expect(await instance.checkAndMark('reused')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('migrates legacy msg keys once and never scans msg: again', async () => {
      vi.useFakeTimers();
      try {
        const now = 1_700_000_000_000;
        const cutoff = now - 86_400_000;
        vi.setSystemTime(now);
        const storage = createFakeStorage();
        const { instance } = createInstance(storage);

        storage._store.set('msg:legacy-old', cutoff - 1);
        storage._store.set('msg:legacy-fresh', now - 1000);

        await instance.alarm();

        expect(storage._store.has('msg:legacy-old')).toBe(false);
        expect(storage._store.has('msg:legacy-fresh')).toBe(true);
        expect(storage._store.get(`exp:${String(now - 1000).padStart(16, '0')}:legacy-fresh`)).toBe(
          'msg:legacy-fresh'
        );
        expect(storage._store.has('meta:legacy-msg-migrated-v1')).toBe(true);

        storage.list.mockClear();
        await instance.alarm();

        expect(storage.list.mock.calls.some(([c]) => c?.prefix === 'msg:')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('fires cleanup at expiry under steady traffic instead of starving it', async () => {
      vi.useFakeTimers();
      try {
        const start = 1_700_000_000_000;
        vi.setSystemTime(start);
        const storage = createFakeStorage();
        const { instance, flush } = createInstance(storage);

        await instance.checkAndMark('first');
        await flush();
        expect(storage._alarm).toBe(start + 86_400_000);

        // One message every 30 minutes for 25 hours.
        for (let i = 1; i <= 50; i++) {
          vi.setSystemTime(start + i * 1_800_000);
          if (storage._alarm !== null && Date.now() >= storage._alarm) {
            // The runtime clears the fired alarm before invoking the handler.
            storage._alarm = null;
            await instance.alarm();
          }
          await instance.checkAndMark(`steady-${i}`);
          await flush();
        }

        expect(storage._store.has('msg:first')).toBe(false);
        expect(storage._store.has('msg:steady-50')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
