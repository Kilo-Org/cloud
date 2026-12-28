import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { RELAY_INTERVAL_MS, RELAY_MAX_BACKOFF_MS } from '../../src/audit/relay-schedule';
import { STALE_ALARM_GRACE_MS } from '../../src/dos/alarm';
import { getAuditRelayStub } from '../../src/dos/stubs';
import type { UtsAuditRelayDO } from '../../src/dos/UtsAuditRelayDO';
import type { Env } from '../../src/env';
import { AUDIT_RELAY_START_DEADLINE_MS, startRelays } from '../../src/scheduled';
import { config, env } from './test-env';

describe('the cron starting the relays', () => {
  it('logs not_started for every shard whose relay object refuses', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // Objects named for another environment than the Worker's refuse to run.
      await startRelays(env, { ...config, environment: 'production' });
      const notStarted = errors.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.startsWith('{"event":"uts.audit_relay.not_started"'))
        .map(line => JSON.parse(line));
      expect(notStarted).toEqual(
        Array.from({ length: 8 }, (_, shard) => ({
          event: 'uts.audit_relay.not_started',
          shard,
          error: 'refused',
        }))
      );
    } finally {
      errors.mockRestore();
    }
  });

  it('calls each shard once and leaves retries to the runtime', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const transient = Object.assign(new Error('lost response'), { retryable: true });
    const failed = vi.fn(async () => {
      throw transient;
    });
    const armed = vi.fn(async () => true);
    const getByName = vi.fn((name: string) => ({
      ensureStarted: name === 'development:audit-relay:0' ? failed : armed,
    }));
    const target = {
      ...env,
      UTS_AUDIT_RELAY_DO: { getByName } as unknown as Env['UTS_AUDIT_RELAY_DO'],
    };
    try {
      vi.useFakeTimers({ now: Date.now() });
      await startRelays(target, config);
    } finally {
      vi.useRealTimers();
      errors.mockRestore();
    }
    expect(getByName).toHaveBeenCalledTimes(8);
    expect(getByName).toHaveBeenLastCalledWith('development:audit-relay:7', {
      locationHint: 'weur',
      retry: { timeoutMs: AUDIT_RELAY_START_DEADLINE_MS },
    });
    expect(failed).toHaveBeenCalledTimes(1);
    expect(armed).toHaveBeenCalledTimes(7);
  });

  it('logs a stalled shard as TimeoutError at the deadline without starving healthy shards', async () => {
    const NOW = Date.now();
    vi.useFakeTimers({ now: NOW });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const entered = Promise.withResolvers<void>();
    const stalled = vi.fn(async () => {
      entered.resolve();
      return await new Promise<never>(() => undefined);
    });
    const armed = vi.fn(async () => true);
    const options: Array<DurableObjectNamespaceGetDurableObjectOptions | undefined> = [];
    const getByName = vi.fn(
      (name: string, getOptions?: DurableObjectNamespaceGetDurableObjectOptions) => {
        options.push(getOptions);
        return { ensureStarted: name === 'development:audit-relay:5' ? stalled : armed };
      }
    );
    const target = {
      ...env,
      UTS_AUDIT_RELAY_DO: { getByName } as unknown as Env['UTS_AUDIT_RELAY_DO'],
    };
    try {
      let settled = false;
      const pending = startRelays(target, config).then(() => {
        settled = true;
      });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(AUDIT_RELAY_START_DEADLINE_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(armed).toHaveBeenCalledTimes(7);
      expect(options).toEqual(
        Array.from({ length: 8 }, () => ({
          locationHint: 'weur',
          retry: { timeoutMs: AUDIT_RELAY_START_DEADLINE_MS },
        }))
      );
      const notStarted = errors.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.startsWith('{"event":"uts.audit_relay.not_started"'))
        .map(line => JSON.parse(line));
      expect(notStarted).toEqual([
        { event: 'uts.audit_relay.not_started', shard: 5, error: 'TimeoutError' },
      ]);
    } finally {
      errors.mockRestore();
      vi.useRealTimers();
    }
  });

  it('logs nothing when every relay object starts', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await startRelays(env, config);
      expect(
        errors.mock.calls.filter(([line]) => String(line).includes('uts.audit_relay.not_started'))
      ).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe('audit relay objects', () => {
  it('keep one alarm armed however often ensureStarted runs', async () => {
    const stub = getAuditRelayStub(env, config, 0);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await stub.ensureStarted()).toBe(true);
      // The first alarm is due at once; its run fails (no database here) and arms the next one.
      const armed = await vi.waitFor(async () => {
        const alarm = await runInDurableObject(stub, (_instance, state) =>
          state.storage.getAlarm()
        );
        expect(alarm).toBeGreaterThan(Date.now());
        return alarm;
      });
      expect(await stub.ensureStarted()).toBe(true);
      const after = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
      expect(after).toBe(armed);
    } finally {
      errors.mockRestore();
    }
  });

  it('does not arm a second alarm while a run is still in progress', async () => {
    const stub = getAuditRelayStub(env, config, 5);
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      const resume = Promise.withResolvers<void>();
      const get = state.storage.get.bind(state.storage);
      const pending = vi.spyOn(state.storage, 'get').mockImplementationOnce(async (...args) => {
        await resume.promise;
        return await get(...args);
      });
      const run = instance.alarm();
      try {
        expect(await instance.ensureStarted()).toBe(true);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        resume.resolve();
        pending.mockRestore();
        await run;
      }
      expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
    });
  });

  it('refuse an object not created under an audit relay name', async () => {
    const stub = env.UTS_AUDIT_RELAY_DO.getByName('development:audit-relay:9');
    expect(await stub.ensureStarted()).toBe(false);
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeNull();
    const other = env.UTS_AUDIT_RELAY_DO.getByName('production:audit-relay:1');
    expect(await other.ensureStarted()).toBe(false);
  });

  it('keep relaying when an alarm wakes them by an id that carries no name', async () => {
    const named = getAuditRelayStub(env, config, 3);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await runInDurableObject(named, async (_instance, state) => {
        await state.storage.deleteAlarm();
        await state.storage.deleteAll();
      });
      await runInDurableObject(named, (_instance, state) => state.abort('test restart')).catch(
        () => undefined
      );
      // An alarm after an eviction or a deploy starts the object from its id alone, as a raw id
      // does: the id names no object name.
      const raw = env.UTS_AUDIT_RELAY_DO.get(
        env.UTS_AUDIT_RELAY_DO.idFromString(named.id.toString())
      );
      const alarm = await runInDurableObject(raw, async (instance: UtsAuditRelayDO, state) => {
        expect(state.id.name).toBeUndefined();
        await instance.alarm();
        return await state.storage.getAlarm();
      });
      expect(alarm).toBeGreaterThan(Date.now());
      const lines = errors.mock.calls.map(([line]) => String(line));
      expect(lines.filter(line => line.includes('uts.audit_relay.refused'))).toEqual([]);
      expect(lines.some(line => line.startsWith('{"event":"uts.audit_relay.failed"'))).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });

  it('back off after each failed run, doubling to the cap, across a restart before every run', async () => {
    // The test pool has no identity store (its Hyperdrive binding names a closed port), so every
    // run fails before it reads; an unknown failure counts as retryable.
    // An aborted object breaks the stub that reached it, so every call takes a new stub.
    const stub = () => getAuditRelayStub(env, config, 6);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // An earlier test may have armed this object, and its own alarm may have failed already.
      await runInDurableObject(stub(), async (_instance, state) => {
        await state.storage.deleteAlarm();
        await state.storage.deleteAll();
      });
      const delays: number[] = [];
      for (let run = 0; run < 6; run += 1) {
        // A fresh instance each time, as after an eviction between alarms: only storage remains.
        await runInDurableObject(stub(), (_instance, state) => state.abort('test restart')).catch(
          () => undefined
        );
        delays.push(
          await runInDurableObject(stub(), async (instance: UtsAuditRelayDO, state) => {
            const before = Date.now();
            await instance.alarm();
            const alarm = await state.storage.getAlarm();
            return Math.round(((alarm ?? 0) - before) / 1_000) * 1_000;
          })
        );
      }
      expect(delays).toEqual([
        RELAY_INTERVAL_MS,
        RELAY_INTERVAL_MS * 2,
        RELAY_INTERVAL_MS * 4,
        RELAY_INTERVAL_MS * 8,
        RELAY_MAX_BACKOFF_MS,
        RELAY_MAX_BACKOFF_MS,
      ]);
      const failed = errors.mock.calls
        .map(([line]) => String(line))
        .filter(line => line.startsWith('{"event":"uts.audit_relay.failed"'))
        .map(line => JSON.parse(line))
        .filter(line => line.stream === 'uts:development:6');
      expect(failed.map(line => line.failedRuns)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(failed[0]).toMatchObject({ stream: 'uts:development:6', failure: 'retryable' });
      expect(
        await runInDurableObject(stub(), (_instance, state) => state.storage.get('failed-runs'))
      ).toBe(6);
    } finally {
      errors.mockRestore();
    }
  });

  it('overwrites a stale past alarm on ensureStarted while keeping a recently due alarm', async () => {
    const shardStub = () => getAuditRelayStub(env, config, 4);
    await runInDurableObject(shardStub(), (_instance, state) => state.abort('test restart')).catch(
      () => undefined
    );
    await runInDurableObject(shardStub(), async (instance, state) => {
      await state.storage.deleteAlarm();
      const recentPast = Date.now() - 1_000;
      const getAlarmSpy = vi.spyOn(state.storage, 'getAlarm').mockResolvedValueOnce(recentPast);
      const setAlarmSpy = vi.spyOn(state.storage, 'setAlarm').mockResolvedValue(undefined);
      try {
        expect(await instance.ensureStarted()).toBe(true);
        expect(setAlarmSpy).not.toHaveBeenCalled();

        const stalePast = Date.now() - STALE_ALARM_GRACE_MS - 1_000;
        getAlarmSpy.mockResolvedValueOnce(stalePast);
        const before = Date.now();
        expect(await instance.ensureStarted()).toBe(true);
        expect(setAlarmSpy).toHaveBeenCalledTimes(1);
        expect(Number(setAlarmSpy.mock.calls[0]?.[0])).toBeGreaterThanOrEqual(before);
      } finally {
        getAlarmSpy.mockRestore();
        setAlarmSpy.mockRestore();
      }
    });
  });
});
