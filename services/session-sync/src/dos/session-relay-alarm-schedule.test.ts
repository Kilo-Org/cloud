import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { newSessionID, personal, testEnv } from '../../test/helpers';
import { getRelayStub } from './SessionRelayDO';

type Internals = {
  alarmAt: number | null | undefined;
  alarmEpoch: number;
  socketsHydrated: boolean;
  earliestSocketExpAt: number | null;
  earliestViewerExpAt: number | null;
  earliestReauthAt: number | null;
  nextCommandExpiryAt: number | null | undefined;
  nextReceiptExpiryAt: number | null | undefined;
  nextRateExpiryAt: number | null | undefined;
  hasWatches: boolean | undefined;
  schedule(): Promise<void>;
};

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
};

const relayStub = () =>
  getRelayStub(testEnv, personal(`relay-alarm-${crypto.randomUUID()}`).tenant, newSessionID());

const configureDeadline = (relay: Internals, deadline: number | null) => {
  relay.socketsHydrated = true;
  relay.earliestSocketExpAt = null;
  relay.earliestViewerExpAt = deadline;
  relay.earliestReauthAt = null;
  relay.nextCommandExpiryAt = null;
  relay.nextReceiptExpiryAt = null;
  relay.nextRateExpiryAt = null;
  relay.hasWatches = false;
};

const numericTime = (at: number | Date) => (typeof at === 'number' ? at : at.getTime());

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SessionRelayDO alarm schedule resilience', () => {
  it('reconciles the same deadline again after a transient setAlarm rejection', async () => {
    const stub = relayStub();
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const deadline = Date.now() + 120_000;
      configureDeadline(relay, deadline);
      const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
      const setAlarm = vi
        .spyOn(state.storage, 'setAlarm')
        .mockImplementation(originalSetAlarm)
        .mockRejectedValueOnce(new Error('Injected transient setAlarm failure'));

      await expect(relay.schedule()).rejects.toThrow('Injected transient setAlarm failure');
      expect(relay.alarmAt).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();

      await relay.schedule();
      expect(setAlarm).toHaveBeenCalledTimes(2);
      expect(relay.alarmAt).toBe(deadline);
      expect(await state.storage.getAlarm()).toBe(deadline);

      await relay.schedule();
      expect(setAlarm).toHaveBeenCalledTimes(2);
    });
  });

  it('deletes a previously confirmed alarm again after a transient deleteAlarm rejection', async () => {
    const stub = relayStub();
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const deadline = Date.now() + 120_000;
      configureDeadline(relay, deadline);
      await relay.schedule();
      expect(await state.storage.getAlarm()).toBe(deadline);

      const originalDeleteAlarm = state.storage.deleteAlarm.bind(state.storage);
      const deleteAlarm = vi
        .spyOn(state.storage, 'deleteAlarm')
        .mockImplementation(originalDeleteAlarm)
        .mockRejectedValueOnce(new Error('Injected transient deleteAlarm failure'));
      configureDeadline(relay, null);

      await expect(relay.schedule()).rejects.toThrow('Injected transient deleteAlarm failure');
      expect(relay.alarmAt).toBeUndefined();
      expect(await state.storage.getAlarm()).toBe(deadline);

      await relay.schedule();
      expect(deleteAlarm).toHaveBeenCalledTimes(2);
      expect(relay.alarmAt).toBeNull();
      expect(await state.storage.getAlarm()).toBeNull();

      await relay.schedule();
      expect(deleteAlarm).toHaveBeenCalledTimes(2);
    });
  });

  it('does not trust the cache after an ambiguous deadline transition failure', async () => {
    const stub = relayStub();
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const firstDeadline = Date.now() + 120_000;
      const secondDeadline = firstDeadline + 60_000;
      configureDeadline(relay, firstDeadline);
      await relay.schedule();
      expect(relay.alarmAt).toBe(firstDeadline);

      const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
      const setAlarm = vi
        .spyOn(state.storage, 'setAlarm')
        .mockImplementation(originalSetAlarm)
        .mockImplementationOnce(async at => {
          await originalSetAlarm(at);
          throw new Error('Injected ambiguous setAlarm failure');
        });
      configureDeadline(relay, secondDeadline);

      await expect(relay.schedule()).rejects.toThrow('Injected ambiguous setAlarm failure');
      expect(relay.alarmAt).toBeUndefined();
      expect(await state.storage.getAlarm()).toBe(secondDeadline);

      await relay.schedule();
      expect(setAlarm).toHaveBeenCalledTimes(2);
      expect(relay.alarmAt).toBe(secondDeadline);
      expect(await state.storage.getAlarm()).toBe(secondDeadline);
    });
  });

  it('serializes concurrent schedules and recomputes the deadline before writing', async () => {
    const stub = relayStub();
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const firstDeadline = Date.now() + 120_000;
      const secondDeadline = firstDeadline + 60_000;
      configureDeadline(relay, firstDeadline);

      const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
      const gate = deferred();
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => {
        markStarted = resolve;
      });
      const calls: number[] = [];
      const setAlarm = vi.spyOn(state.storage, 'setAlarm').mockImplementation(async at => {
        calls.push(numericTime(at));
        if (calls.length === 1) {
          markStarted();
          await gate.promise;
        }
        await originalSetAlarm(at);
      });

      const first = relay.schedule();
      await started;
      configureDeadline(relay, secondDeadline);
      const second = relay.schedule();
      await Promise.resolve();
      await Promise.resolve();

      expect(calls).toEqual([firstDeadline]);
      expect(setAlarm).toHaveBeenCalledTimes(1);
      expect(relay.alarmAt).toBeNull();

      gate.resolve();
      await Promise.all([first, second]);
      expect(calls).toEqual([firstDeadline, secondDeadline]);
      expect(setAlarm).toHaveBeenCalledTimes(2);
      expect(relay.alarmAt).toBe(secondDeadline);
      expect(await state.storage.getAlarm()).toBe(secondDeadline);
    });
  });

  it('continues a queued schedule after an earlier in-flight storage rejection', async () => {
    const stub = relayStub();
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const firstDeadline = Date.now() + 120_000;
      const secondDeadline = firstDeadline + 60_000;
      configureDeadline(relay, firstDeadline);

      const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
      const gate = deferred();
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => {
        markStarted = resolve;
      });
      const calls: number[] = [];
      const setAlarm = vi.spyOn(state.storage, 'setAlarm').mockImplementation(async at => {
        calls.push(numericTime(at));
        if (calls.length === 1) {
          markStarted();
          await gate.promise;
          throw new Error('Injected earlier setAlarm failure');
        }
        await originalSetAlarm(at);
      });

      const first = relay.schedule();
      const firstExpectation = expect(first).rejects.toThrow('Injected earlier setAlarm failure');
      await started;
      configureDeadline(relay, secondDeadline);
      const second = relay.schedule();
      await Promise.resolve();
      await Promise.resolve();

      expect(calls).toEqual([firstDeadline]);
      expect(setAlarm).toHaveBeenCalledTimes(1);

      gate.resolve();
      await firstExpectation;
      await second;
      expect(calls).toEqual([firstDeadline, secondDeadline]);
      expect(setAlarm).toHaveBeenCalledTimes(2);
      expect(relay.alarmAt).toBe(secondDeadline);
      expect(await state.storage.getAlarm()).toBe(secondDeadline);
    });
  });

  it('fences an in-flight pre-alarm write from poisoning the cache after alarm starts', async () => {
    const stub = relayStub();
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const deadline = Date.now() + 120_000;
      configureDeadline(relay, deadline);

      const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
      const gate = deferred();
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => {
        markStarted = resolve;
      });
      const calls: number[] = [];
      const setAlarm = vi.spyOn(state.storage, 'setAlarm').mockImplementation(async at => {
        calls.push(numericTime(at));
        if (calls.length === 1) {
          markStarted();
          await gate.promise;
        }
        await originalSetAlarm(at);
      });

      const first = relay.schedule();
      await started;

      const alarm = instance.alarm();
      expect(relay.alarmEpoch).toBe(1);
      expect(relay.alarmAt).toBeNull();

      gate.resolve();
      await first;
      await alarm;
      expect(calls).toEqual([deadline, deadline]);
      expect(setAlarm).toHaveBeenCalledTimes(2);
      expect(relay.alarmAt).toBe(deadline);
      expect(await state.storage.getAlarm()).toBe(deadline);
    });
  });

  it('deletes a stale in-flight alarm when alarm starts and remaining deadlines clear', async () => {
    const stub = relayStub();
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const deadline = Date.now() + 120_000;
      configureDeadline(relay, deadline);

      const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
      const originalDeleteAlarm = state.storage.deleteAlarm.bind(state.storage);
      const gate = deferred();
      let markStarted!: () => void;
      const started = new Promise<void>(resolve => {
        markStarted = resolve;
      });
      const setAlarm = vi.spyOn(state.storage, 'setAlarm').mockImplementation(async at => {
        markStarted();
        await gate.promise;
        await originalSetAlarm(at);
      });
      const deleteAlarm = vi
        .spyOn(state.storage, 'deleteAlarm')
        .mockImplementation(originalDeleteAlarm);

      const first = relay.schedule();
      await started;

      configureDeadline(relay, null);
      const alarm = instance.alarm();
      expect(relay.alarmEpoch).toBe(1);
      expect(relay.alarmAt).toBeNull();

      gate.resolve();
      await first;
      await alarm;
      expect(setAlarm).toHaveBeenCalledTimes(1);
      expect(deleteAlarm).toHaveBeenCalledTimes(1);
      expect(relay.alarmAt).toBeNull();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });
});
