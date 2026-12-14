import { reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { ALARM_FAILURE_BACKOFF_MS } from '../../src/control-plane/alarm-failure-backoff.js';
import type { ProviderAdapter } from '../../src/sandbox-control/provider.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import {
  alarmAt,
  countOpenSockets,
  defaultTimers,
  failFirstSocketSweep,
  maintenanceAlarmAt,
  observeAlarmWrites,
  readWorkspaceDeletionRetry,
  readRetainedDeletion,
  rearm,
  seedAlarm,
  seedAllocation,
  seedPendingWorkspaceStop,
  seedProcessSignal,
  seedRetainedDeletion,
  seedWorkspaceDeletionRetry,
  startConnectedSandbox,
  startSandbox,
} from './helpers/sandbox-control.js';
import { waitFor } from './wait-for.js';

/*
 * What one alarm run does, and the instant it arms next: the earliest instant any obligation owns.
 * A rearm keeps an earlier stored alarm, so each instant is read with nothing else armed.
 */

const SANDBOX_ID = 'sbx__alarm_order';
const SESSION = 'workspace_55555555-5555-5555-5555-555555555555';

function start() {
  return startConnectedSandbox(SANDBOX_ID, SESSION);
}

/** Clears the stored alarm, rearms from the stored state, and reads what was armed. */
function rearmFromScratch(stub: DurableObjectStub<SandboxControlV2>) {
  return runInDurableObject(stub, async (instance, state) => {
    await seedAlarm(state, null, undefined);
    await rearm(instance);
    return { alarm: await state.storage.getAlarm(), maintenance: maintenanceAlarmAt(state) };
  });
}

function readAlarm(stub: DurableObjectStub<SandboxControlV2>) {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

/**
 * How far ahead a seeded instant sits: before the bound wrapper's heartbeat watchdog, and far
 * enough that the runtime does not deliver the alarm armed for it while the test still reads it.
 */
const FUTURE_MS = 10_000;

const stopPayload = { requestedAt: 1, stopEpoch: 1, attemptId: 'attempt-1' };

type Seed = (state: DurableObjectState, at: number, allocationId: string) => void;
const seeds: Record<string, Seed> = {
  'a workspace stop the chat has not acknowledged': (state, at) =>
    seedPendingWorkspaceStop(state, SESSION, stopPayload, at),
  'a retained disk still to destroy': (state, at) =>
    seedRetainedDeletion(state, { generation: 'gen-1', allocationId: null, retryAt: at }),
  'a process signal the wrapper has not confirmed': (state, at, allocationId) =>
    seedProcessSignal(state, 'proc-1', allocationId, at),
};

afterEach(async () => {
  await reset();
});

describe('the alarm instant', () => {
  it('is the heartbeat watchdog for a connected wrapper with nothing due sooner', async () => {
    const sandbox = await start();
    const { lastFrameAt } = await sandbox.stub.getAllocationState();
    const armed = await rearmFromScratch(sandbox.stub);
    const watchdog = (lastFrameAt ?? 0) + defaultTimers().heartbeatMs;
    expect(armed).toEqual({ alarm: watchdog, maintenance: watchdog });
  });

  it.each(Object.entries(seeds))('comes first for %s', async (_name, seed) => {
    const sandbox = await start();
    const soon = Date.now() + FUTURE_MS;
    await runInDurableObject(sandbox.stub, (_instance, state) =>
      seed(state, soon, sandbox.allocationId)
    );
    expect(await rearmFromScratch(sandbox.stub)).toEqual({ alarm: soon, maintenance: soon });
  });

  it.each([
    ['a workspace stop', 'a retained disk'],
    ['a retained disk', 'a workspace stop'],
  ])('is the earlier of %s and %s', async earlier => {
    const sandbox = await start();
    const now = Date.now();
    const stopAt = earlier === 'a workspace stop' ? now + FUTURE_MS : now + FUTURE_MS + 1;
    const retainedAt = earlier === 'a retained disk' ? now + FUTURE_MS : now + FUTURE_MS + 1;
    await runInDurableObject(sandbox.stub, (_instance, state) => {
      seedPendingWorkspaceStop(state, SESSION, stopPayload, stopAt);
      seedRetainedDeletion(state, { generation: 'gen-1', allocationId: null, retryAt: retainedAt });
    });
    expect(await rearmFromScratch(sandbox.stub)).toEqual({
      alarm: now + FUTURE_MS,
      maintenance: now + FUTURE_MS,
    });
  });
});

describe('one alarm run', () => {
  it('sends a due workspace stop again and forgets it once the chat takes it', async () => {
    const sandbox = await start();
    const { lastFrameAt } = await sandbox.stub.getAllocationState();
    const at = Date.now() + FUTURE_MS;
    await runInDurableObject(sandbox.stub, (_instance, state) =>
      seedPendingWorkspaceStop(state, SESSION, stopPayload, at)
    );
    await alarmAt(sandbox.stub, at);
    expect(sandbox.peer.workspaceStops).toEqual([{ sessionId: SESSION, payload: stopPayload }]);
    expect(await readAlarm(sandbox.stub)).toBe((lastFrameAt ?? 0) + defaultTimers().heartbeatMs);
  });

  it('moves a due workspace stop the chat does not take one notification deadline out', async () => {
    const sandbox = await start();
    sandbox.peer.workspaceStopOnline = false;
    const at = Date.now() + FUTURE_MS;
    await runInDurableObject(sandbox.stub, (_instance, state) =>
      seedPendingWorkspaceStop(state, SESSION, stopPayload, at)
    );
    // The failed send is retried until its deadline, so the clock has to move on from `at`.
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    try {
      await alarmAt(sandbox.stub, at);
      const armed = await readAlarm(sandbox.stub);
      const { sessionNotifyDeadlineMs } = defaultTimers();
      expect(armed).toBeGreaterThanOrEqual(at + sessionNotifyDeadlineMs);
      expect(armed).toBeLessThanOrEqual(Date.now() + sessionNotifyDeadlineMs);
    } finally {
      vi.useRealTimers();
    }
  });

  it('destroys a due retained disk, and leaves the alarm at the instant that was due', async () => {
    const sandbox = await start();
    const destroyed: string[] = [];
    const retainedWorkspace: NonNullable<ProviderAdapter['retainedWorkspace']> = {
      available: async () => true,
      target: async () => ({
        generation: 'gen-1',
        allocationId: 'eeeeeeee-ffff-4000-8111-222222222222',
        retained: true,
      }),
      destroy: async disk => {
        destroyed.push(disk.generation);
        return 'destroyed';
      },
    };
    // The DO holds this adapter, so the disk is seen from the next alarm on.
    Object.assign(sandbox.adapter, { retainedWorkspace });
    const retryAt = Date.now() + FUTURE_MS;
    await runInDurableObject(sandbox.stub, (_instance, state) =>
      seedRetainedDeletion(state, { generation: 'gen-1', allocationId: null, retryAt })
    );
    await alarmAt(sandbox.stub, retryAt + 1);
    expect(destroyed).toEqual(['gen-1']);
    expect(await runInDurableObject(sandbox.stub, (_i, state) => readRetainedDeletion(state))).toBe(
      undefined
    );
    // The allocation tick arms the alarm while the retry is still due, and every later arm in the
    // run keeps a due instant, so the alarm fires again at once.
    expect(await readAlarm(sandbox.stub)).toBe(retryAt);
  });

  it('runs the later obligations after one fails, and backs the failed one off', async () => {
    const sandbox = await start();
    const candidate = await failSweepBesideCandidate(sandbox);
    const at = Date.now() + defaultTimers().wrapperHelloMs + 1;
    await runInDurableObject(sandbox.stub, (_instance, state) =>
      seedPendingWorkspaceStop(state, SESSION, stopPayload, at)
    );

    await alarmAt(sandbox.stub, at);

    // The sweep failed, so the candidate past its hello deadline is still open; the stop after it
    // was still sent.
    expect(await countOpenSockets(sandbox.stub, 'unbound')).toBe(1);
    expect(sandbox.peer.workspaceStops).toHaveLength(1);
    // The candidate's hello deadline is due, but the sweep that owns it waits out the backoff.
    expect(await readAlarm(sandbox.stub)).toBe(at + ALARM_FAILURE_BACKOFF_MS);
    candidate.close();
  });

  it('skips the allocation tick while a create is in flight, and still rearms', async () => {
    // A provider create that never ends keeps the create in flight through the alarm.
    const sandbox = await startSandbox(SANDBOX_ID, SESSION, () => new Promise(() => {}));
    await waitFor(async () =>
      expect((await sandbox.stub.getAllocationState()).kind).toBe('creating')
    );
    const at = Date.now();
    // Only the create deadline is moved, so the routes' deadlines keep their real time.
    const creating = await runInDurableObject(sandbox.stub, async (instance, state) => {
      const current = await instance.getAllocationState();
      seedAllocation(state, { ...current, createDeadlineAt: at });
      return instance.getAllocationState();
    });

    // The clock stays at the alarm's instant, so the rearm after it computes the same instant.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await alarmAt(sandbox.stub, at + 1);
      const armed = await readAlarm(sandbox.stub);
      // The create deadline is due, yet the create in flight keeps the allocation as it was.
      expect(await sandbox.stub.getAllocationState()).toEqual(creating);
      // Not the due create deadline, which would fire the alarm again at once.
      expect(armed).toBeGreaterThan(at + 1);
      expect((await rearmFromScratch(sandbox.stub)).alarm).toBe(armed);
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves a due workspace deletion retry one backoff out before it arms the alarm', async () => {
    // With a create in flight the run skips the tick, so its closing arm is the only one.
    const sandbox = await startSandbox(SANDBOX_ID, SESSION, () => new Promise(() => {}));
    await waitFor(async () =>
      expect((await sandbox.stub.getAllocationState()).kind).toBe('creating')
    );
    const at = Date.now() + FUTURE_MS;
    // The retry each arm reads: an arm that read the due one would fire the alarm again at once.
    const retriesSeenByArms: (number | undefined)[] = [];
    await runInDurableObject(sandbox.stub, (_instance, state) => {
      seedWorkspaceDeletionRetry(state, at);
      observeAlarmWrites(state, () => retriesSeenByArms.push(readWorkspaceDeletionRetry(state)));
    });
    await alarmAt(sandbox.stub, at);
    expect(retriesSeenByArms).toEqual([at + ALARM_FAILURE_BACKOFF_MS]);
  });

  it('arms the alarm before it destroys a due retained disk', async () => {
    // With a create in flight the run skips the tick, so its closing arm is the only one.
    const sandbox = await startSandbox(SANDBOX_ID, SESSION, () => new Promise(() => {}));
    await waitFor(async () =>
      expect((await sandbox.stub.getAllocationState()).kind).toBe('creating')
    );
    const order: string[] = [];
    const retainedWorkspace: NonNullable<ProviderAdapter['retainedWorkspace']> = {
      available: async () => true,
      target: async () => ({
        generation: 'gen-1',
        allocationId: 'eeeeeeee-ffff-4000-8111-222222222222',
        retained: true,
      }),
      destroy: async disk => {
        order.push(`destroy ${disk.generation}`);
        return 'destroyed';
      },
    };
    Object.assign(sandbox.adapter, { retainedWorkspace });
    const retryAt = Date.now() + FUTURE_MS;
    await runInDurableObject(sandbox.stub, (_instance, state) => {
      seedRetainedDeletion(state, { generation: 'gen-1', allocationId: null, retryAt });
      observeAlarmWrites(state, () => order.push('arm'));
    });
    await alarmAt(sandbox.stub, retryAt);
    expect(order).toEqual(['arm', 'destroy gen-1']);
  });
});

/**
 * Connects a wrapper candidate beside the bound one, and makes the alarm's first sweep of the
 * untagged sockets throw: that sweep is the one that closes candidates past their hello deadline.
 */
async function failSweepBesideCandidate(sandbox: Awaited<ReturnType<typeof start>>) {
  const candidate = await FakeWrapper.connect({
    sandboxId: SANDBOX_ID,
    credential: sandbox.credential,
  });
  await runInDurableObject(sandbox.stub, (_instance, state) => failFirstSocketSweep(state));
  return candidate;
}
