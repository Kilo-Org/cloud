import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { newSessionID, personal, testEnv } from '../../test/helpers';
import { getPresenceStub } from './SessionPresenceDO';

type Watch = {
  tenant: { type: 'user' | 'organization'; id: string };
  sessionID: string;
  expiresAt: number;
};

type Internals = {
  alarmAt: number | null | undefined;
  alarmEpoch: number;
  watches: Watch[];
  schedule(): Promise<void>;
};

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
};

const presenceStub = () =>
  getPresenceStub(testEnv, personal(`presence-alarm-${crypto.randomUUID()}`).userID);

const configureDeadline = (presence: Internals, deadline: number | null) => {
  const principal = personal('presence-watch');
  presence.watches =
    deadline === null
      ? []
      : [{ tenant: principal.tenant, sessionID: newSessionID(), expiresAt: deadline }];
};

const numericTime = (at: number | Date) => (typeof at === 'number' ? at : at.getTime());

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SessionPresenceDO alarm schedule resilience', () => {
  it('reconciles the same deadline again after a transient setAlarm rejection', async () => {
    const stub = presenceStub();
    await runInDurableObject(stub, async (instance, state) => {
      const presence = instance as unknown as Internals;
      const deadline = Date.now() + 120_000;
      configureDeadline(presence, deadline);
      const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
      const setAlarm = vi
        .spyOn(state.storage, 'setAlarm')
        .mockImplementation(originalSetAlarm)
        .mockRejectedValueOnce(new Error('Injected transient setAlarm failure'));

      await expect(presence.schedule()).rejects.toThrow('Injected transient setAlarm failure');
      expect(presence.alarmAt).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();

      await presence.schedule();
      expect(setAlarm).toHaveBeenCalledTimes(2);
      expect(presence.alarmAt).toBe(deadline);
      expect(await state.storage.getAlarm()).toBe(deadline);

      await presence.schedule();
      expect(setAlarm).toHaveBeenCalledTimes(2);
    });
  });

  it('deletes a previously confirmed alarm again after a transient deleteAlarm rejection', async () => {
    const stub = presenceStub();
    await runInDurableObject(stub, async (instance, state) => {
      const presence = instance as unknown as Internals;
      const deadline = Date.now() + 120_000;
      configureDeadline(presence, deadline);
      await presence.schedule();
      expect(await state.storage.getAlarm()).toBe(deadline);

      const originalDeleteAlarm = state.storage.deleteAlarm.bind(state.storage);
      const deleteAlarm = vi
        .spyOn(state.storage, 'deleteAlarm')
        .mockImplementation(originalDeleteAlarm)
        .mockRejectedValueOnce(new Error('Injected transient deleteAlarm failure'));
      configureDeadline(presence, null);

      await expect(presence.schedule()).rejects.toThrow('Injected transient deleteAlarm failure');
      expect(presence.alarmAt).toBeUndefined();
      expect(await state.storage.getAlarm()).toBe(deadline);

      await presence.schedule();
      expect(deleteAlarm).toHaveBeenCalledTimes(2);
      expect(presence.alarmAt).toBeNull();
      expect(await state.storage.getAlarm()).toBeNull();

      await presence.schedule();
      expect(deleteAlarm).toHaveBeenCalledTimes(2);
    });
  });

  it('does not trust the cache after an ambiguous deadline transition failure', async () => {
    const stub = presenceStub();
    await runInDurableObject(stub, async (instance, state) => {
      const presence = instance as unknown as Internals;
      const firstDeadline = Date.now() + 120_000;
      const secondDeadline = firstDeadline + 60_000;
      configureDeadline(presence, firstDeadline);
      await presence.schedule();
      expect(presence.alarmAt).toBe(firstDeadline);

      const originalSetAlarm = state.storage.setAlarm.bind(state.storage);
      const setAlarm = vi
        .spyOn(state.storage, 'setAlarm')
        .mockImplementation(originalSetAlarm)
        .mockImplementationOnce(async at => {
          await originalSetAlarm(at);
          throw new Error('Injected ambiguous setAlarm failure');
        });
      configureDeadline(presence, secondDeadline);

      await expect(presence.schedule()).rejects.toThrow('Injected ambiguous setAlarm failure');
      expect(presence.alarmAt).toBeUndefined();
      expect(await state.storage.getAlarm()).toBe(secondDeadline);

      await presence.schedule();
      expect(setAlarm).toHaveBeenCalledTimes(2);
      expect(presence.alarmAt).toBe(secondDeadline);
      expect(await state.storage.getAlarm()).toBe(secondDeadline);
    });
  });

  it('serializes concurrent schedules and recomputes the deadline before writing', async () => {
    const stub = presenceStub();
    await runInDurableObject(stub, async (instance, state) => {
      const presence = instance as unknown as Internals;
      const firstDeadline = Date.now() + 120_000;
      const secondDeadline = firstDeadline + 60_000;
      configureDeadline(presence, firstDeadline);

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

      const first = presence.schedule();
      await started;
      configureDeadline(presence, secondDeadline);
      const second = presence.schedule();
      await Promise.resolve();
      await Promise.resolve();

      expect(calls).toEqual([firstDeadline]);
      expect(setAlarm).toHaveBeenCalledTimes(1);

      gate.resolve();
      await Promise.all([first, second]);
      expect(calls).toEqual([firstDeadline, secondDeadline]);
      expect(setAlarm).toHaveBeenCalledTimes(2);
      expect(presence.alarmAt).toBe(secondDeadline);
      expect(await state.storage.getAlarm()).toBe(secondDeadline);
    });
  });

  it('continues a queued schedule after an earlier in-flight storage rejection', async () => {
    const stub = presenceStub();
    await runInDurableObject(stub, async (instance, state) => {
      const presence = instance as unknown as Internals;
      const firstDeadline = Date.now() + 120_000;
      const secondDeadline = firstDeadline + 60_000;
      configureDeadline(presence, firstDeadline);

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

      const first = presence.schedule();
      const firstExpectation = expect(first).rejects.toThrow('Injected earlier setAlarm failure');
      await started;
      configureDeadline(presence, secondDeadline);
      const second = presence.schedule();
      await Promise.resolve();
      await Promise.resolve();

      expect(calls).toEqual([firstDeadline]);
      expect(setAlarm).toHaveBeenCalledTimes(1);

      gate.resolve();
      await firstExpectation;
      await second;
      expect(calls).toEqual([firstDeadline, secondDeadline]);
      expect(setAlarm).toHaveBeenCalledTimes(2);
      expect(presence.alarmAt).toBe(secondDeadline);
      expect(await state.storage.getAlarm()).toBe(secondDeadline);
    });
  });

  it('fences an in-flight pre-alarm write from poisoning the cache after alarm starts', async () => {
    const stub = presenceStub();
    await runInDurableObject(stub, async (instance, state) => {
      const presence = instance as unknown as Internals;
      const deadline = Date.now() + 120_000;
      configureDeadline(presence, deadline);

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

      const first = presence.schedule();
      await started;
      configureDeadline(presence, deadline + 60_000);

      const alarm = instance.alarm();
      expect(presence.alarmEpoch).toBe(1);
      expect(presence.alarmAt).toBeNull();

      gate.resolve();
      await first;
      await alarm;
      expect(calls).toEqual([deadline, deadline + 60_000]);
      expect(setAlarm).toHaveBeenCalledTimes(2);
      expect(presence.alarmAt).toBe(deadline + 60_000);
      expect(await state.storage.getAlarm()).toBe(deadline + 60_000);
    });
  });

  it('deletes a stale in-flight alarm when alarm starts and remaining deadlines clear', async () => {
    const stub = presenceStub();
    await runInDurableObject(stub, async (instance, state) => {
      const presence = instance as unknown as Internals;
      const deadline = Date.now() + 120_000;
      configureDeadline(presence, deadline);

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

      const first = presence.schedule();
      await started;
      configureDeadline(presence, null);

      const alarm = instance.alarm();
      expect(presence.alarmEpoch).toBe(1);
      expect(presence.alarmAt).toBeNull();

      gate.resolve();
      await first;
      await alarm;
      expect(setAlarm).toHaveBeenCalledTimes(1);
      expect(deleteAlarm).toHaveBeenCalledTimes(1);
      expect(presence.alarmAt).toBeNull();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });
});
