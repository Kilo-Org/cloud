import {
  abortAllDurableObjects,
  evictAllDurableObjects,
  reset,
  runInDurableObject,
} from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { logger } from '../../src/logger.js';
import type { SnapshotCaptureResult } from '../../src/sandbox-control/snapshots.js';
import {
  readWorkspaceSnapshotAllocation,
  WORKSPACE_SNAPSHOT_IDLE_MS,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { readRoute, writeRoute } from '../../src/control-plane/sandbox/routes.js';
import { waitFor } from './wait-for.js';
import { sandboxDb, rearm, failSocketWrites } from './helpers/sandbox-control.js';
import { stored, prompt, setup } from './helpers/control-plane-workspace-snapshots-test-helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await evictAllDurableObjects();
  await reset();
});

describe('idle workspace disk checkpoint', () => {
  it('uses one retained workspace allocation for two sibling turns despite an older checkpoint', async () => {
    const available = vi.fn(async () => false);
    const test = await setup({
      retainedWorkspace: {
        available,
        target: async () => ({
          generation: 'synthetic-generation',
          allocationId: 'eeeeeeee-ffff-4000-8111-222222222222',
          retained: true,
        }),
        destroy: async () => 'destroyed',
      },
    });
    const first = await test.checkpoint();
    const sibling = await test.attachSibling(first);
    const checkpoint = await test.snapshot();
    const previous = await test.sandbox.getAllocationState();
    await test.cold();

    available.mockClear();
    available.mockResolvedValue(true);
    await Promise.all([
      test.session.send(prompt('wake-first')),
      sibling.session.send(prompt('wake-sibling')),
    ]);
    const { wrapper, frame } = await test.connect(1);
    const second = await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary']);
    expect(
      [frame, second].map(item => item && 'spec' in item && item.spec.sessionId).sort()
    ).toEqual([test.sessionId, sibling.id].sort());

    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    wrapper.send({ type: 'session.ready', sessionId: sibling.id });
    await test.messageState('wake-first', 'accepted');
    await waitFor(async () => {
      const state = await sibling.session.getSession();
      expect(
        state.type === 'found' &&
          state.messages.find(message => message.messageId === 'wake-sibling')?.state
      ).toBe('accepted');
    });
    expect(available).toHaveBeenCalledTimes(1);
    expect(test.launchEnvs).toHaveLength(2);
    expect(test.launchOptions[1]?.snapshot).toBeUndefined();
    expect(test.controls.imageLookups).toBe(0);
    expect(await test.snapshot()).toEqual(checkpoint);
    expect((await test.sandbox.getAllocationState()).allocationId).not.toBe(previous.allocationId);
    test.wrappers.forEach(current => current.close());
  });

  it('restores a retained workspace from the last allocation that prepared it', async () => {
    const test = await setup({
      retainedWorkspace: {
        available: async () => true,
        target: async () => ({
          generation: 'synthetic-generation',
          allocationId: 'eeeeeeee-ffff-4000-8111-222222222222',
          retained: true,
        }),
        destroy: async () => 'destroyed',
      },
    });
    const goIdle = async (wrapper: FakeWrapper) => {
      wrapper.heartbeat(false);
      await waitFor(async () => {
        const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          readWorkspaceSnapshotAllocation(sandboxDb(ctx))
        );
        expect(disk?.idleConnectionId).toBeTruthy();
      });
    };
    const allocationId = async () => (await test.sandbox.getAllocationState()).allocationId;
    const restoreSource = (frame: Awaited<ReturnType<typeof test.connect>>['frame']) =>
      frame && 'spec' in frame ? frame.spec.workspaceSnapshot?.sourceAllocationId : undefined;

    const first = await test.start();
    const prepared = await allocationId();
    await goIdle(first);
    await test.cold();

    // This allocation connects but fails before the wrapper restamps the workspace.
    await test.session.send(prompt('m2'));
    const second = await test.connect(1);
    expect(restoreSource(second.frame)).toBe(prepared);
    second.wrapper.send({
      type: 'session.failed',
      sessionId: test.sessionId,
      reason: 'agent_unavailable',
    });
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route?.state).toBe('failed');
    });
    await test.messageState('m2', 'failed');
    await goIdle(second.wrapper);
    await test.cold();

    await test.session.send(prompt('m3'));
    const third = await test.connect(2);
    expect(restoreSource(third.frame)).toBe(prepared);
    third.wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m3', 'accepted');
    third.wrapper.send({
      type: 'session.outcome',
      sessionId: test.sessionId,
      status: 'completed',
      lastMessageId: 'm3',
    });
    await test.messageState('m3', 'completed');
    const reprepared = await allocationId();
    await goIdle(third.wrapper);
    await test.cold();

    await test.session.send(prompt('m4'));
    const fourth = await test.connect(3);
    expect(restoreSource(fourth.frame)).toBe(reprepared);
    test.wrappers.forEach(current => current.close());
  });

  it('offers Start fresh for a rejected retained workspace and starts the next allocation cold', async () => {
    let retained = true;
    let retainedAllocationId = '00000000-0000-4000-8000-000000000001';
    const destroyed: string[] = [];
    const test = await setup({
      retainedWorkspace: {
        available: async () => retained,
        target: async () =>
          retained
            ? {
                generation: 'synthetic-generation',
                allocationId: retainedAllocationId,
                retained: true,
              }
            : undefined,
        destroy: async disk => {
          destroyed.push(disk.generation);
          retained = false;
          return 'destroyed';
        },
      },
    });
    const disk = () =>
      runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
    const deletion = () =>
      runInDurableObject(test.sandbox, instance => instance['owners'].teardown.retained());

    const first = await test.start();
    const prepared = (await test.sandbox.getAllocationState()).allocationId;
    first.heartbeat(false);
    await waitFor(async () => expect((await disk())?.idleConnectionId).toBeTruthy());
    await test.cold();

    // The wrapper rejects the retained disk: its stamp does not prove the source.
    await test.session.send(prompt('m2'));
    const second = await test.connect(1);
    const secondAllocationId = test.launchEnvs[1]?.CONTROL_PLANE_ALLOCATION_ID;
    if (secondAllocationId === undefined) throw new Error('Missing second allocation id');
    retainedAllocationId = secondAllocationId;
    expect(
      second.frame && 'spec' in second.frame && second.frame.spec.workspaceSnapshot
    ).toMatchObject({ sourceAllocationId: prepared });
    second.wrapper.send({
      type: 'session.failed',
      sessionId: test.sessionId,
      reason: 'workspace_setup_failed',
      step: 'restore',
    });
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    await test.messageState('m2', 'failed');
    expect(await test.snapshot()).toBeUndefined();
    expect(await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })).toEqual({
      capturedAt: null,
    });

    expect(await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId })).toEqual({
      success: true,
    });
    // The stop can finish the deletion before this read, so accept a scheduled or a done deletion.
    expect((await deletion())?.generation ?? destroyed[0]).toBe('synthetic-generation');
    const discarded = await disk();
    expect(discarded?.restore).toBeUndefined();
    expect(discarded?.prepared).toBeUndefined();
    expect(discarded?.recovery).toBeUndefined();
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toBeNull();
    await waitFor(async () =>
      expect((await test.sandbox.getAllocationState()).kind).toBe('stopped')
    );
    await test.alarm(false);
    await waitFor(async () => {
      expect(destroyed).toEqual(['synthetic-generation']);
      expect(await deletion()).toBeUndefined();
    });

    await test.session.send(prompt('m3'));
    const third = await test.connect(2);
    expect(third.frame && 'spec' in third.frame && third.frame.spec.workspaceSnapshot).toBeFalsy();
    expect(test.launchOptions[2]?.snapshot).toBeUndefined();
    expect((await disk())?.restore).toBeUndefined();
    test.wrappers.forEach(current => current.close());
  });

  it('publishes accepted capture time and retains it during workspace activity without chat events', async () => {
    const test = await setup();
    const wrapper = await test.start();
    const sibling = await test.attachSibling(wrapper);
    const first = await test.statusStream();
    const second = await test.statusStream(sibling.session, sibling.id);
    const unrelated = await test.registerSibling();
    await seedRegistration(unrelated.session, {
      ...unrelated.registration,
      credentials: { ...unrelated.registration.credentials, orgId: 'other-org' },
    });
    const isolated = await test.statusStream(unrelated.session, unrelated.id);
    expect(first.snapshots.at(-1)?.workspaceSnapshot).toBeUndefined();
    const capturedAt = Date.parse('2026-10-24T21:32:19Z');
    test.controls.capture = async () => ({ ...stored(), capturedAt });
    const before = await test.session.getSession();
    await test.idle(wrapper);
    // Going idle records the idle connection and publishes nothing yet.
    await waitFor(async () => {
      const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
      expect(disk?.idleConnectionId).toBeTruthy();
    });
    const isolatedBeforeAlarm = isolated.snapshots.length;
    await test.alarm();
    await waitFor(() => {
      expect(first.snapshots.at(-1)?.workspaceSnapshot).toEqual({ capturedAt });
      expect(second.snapshots.at(-1)?.workspaceSnapshot).toEqual({ capturedAt });
      expect(isolated.snapshots.length).toBe(isolatedBeforeAlarm + 1);
    });
    expect(isolated.snapshots.slice(isolatedBeforeAlarm)).toHaveLength(1);
    expect(
      isolated.snapshots
        .slice(isolatedBeforeAlarm)
        .every(snapshot => snapshot.workspaceSnapshot === undefined)
    ).toBe(true);
    expect((await test.session.getSandboxStatus()).workspaceSnapshot).toEqual({ capturedAt });
    const after = await test.session.getSession();
    expect(after.type === 'found' && after.latestEventId).toBe(
      before.type === 'found' && before.latestEventId
    );
    const lateSibling = await test.registerSibling();
    const initial = await test.statusStream(lateSibling.session, lateSibling.id);
    expect(initial.snapshots[0].workspaceSnapshot).toEqual({ capturedAt });
    expect(await test.snapshot()).toMatchObject({ capturedAt });
    expect(test.captures).toHaveLength(1);
    const activityBeforeMutation = (await test.sandbox.getAllocationState()).lastActivityAt;
    wrapper.send({ type: 'heartbeat', active: false, workspaceBusy: true, degraded: false });
    await waitFor(async () => {
      const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
      expect(disk?.idleConnectionId).toBeUndefined();
    });
    expect(first.snapshots.at(-1)?.workspaceSnapshot).toEqual({ capturedAt });
    expect(second.snapshots.at(-1)?.workspaceSnapshot).toEqual({ capturedAt });
    expect(initial.snapshots.at(-1)?.workspaceSnapshot).toEqual({ capturedAt });
    expect(await test.snapshot()).toMatchObject({ capturedAt });
    expect((await test.sandbox.getAllocationState()).lastActivityAt).toBe(activityBeforeMutation);
    expect(test.captures).toHaveLength(1);
    await Promise.all([first, second, isolated, initial].map(stream => stream.close()));
    test.wrappers.forEach(wrapper => wrapper.close());
    await abortAllDurableObjects();
  });

  it.each([
    {
      options: { capability: false },
      event: 'workspace_snapshot_schedule',
      reason: 'not_capable',
      capable: false,
    },
    {
      options: {},
      event: 'workspace_snapshot_schedule',
      reason: 'scheduled',
      capable: true,
    },
  ])('reports the actual $reason gate and negotiated capability', async scenario => {
    const test = await setup(scenario.options);
    const fields = vi.spyOn(logger, 'withFields');
    const wrapper = await test.start();
    await test.idle(wrapper, 0);
    await runInDurableObject(test.sandbox, rearm);
    expect(fields.mock.calls.map(call => call[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_capability',
          sandboxId: test.registration.sandboxId,
          advertised: scenario.capable,
          accepted: scenario.capable,
        }),
        expect.objectContaining({
          diagnosticEvent: scenario.event,
          sandboxId: test.registration.sandboxId,
          reason: scenario.reason,
        }),
      ])
    );
    const scheduleLogs = () =>
      fields.mock.calls.filter(([entry]) => entry.diagnosticEvent === 'workspace_snapshot_schedule')
        .length;
    const count = scheduleLogs();
    await runInDurableObject(test.sandbox, async instance => {
      await rearm(instance);
      await rearm(instance);
    });
    expect(scheduleLogs()).toBe(count);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each(['cloud-agent-web', 'desktop', 'agent-manager'])(
    'captures %s after the one-minute idle delay, once per idle period',
    async origin => {
      const test = await setup({ origin });
      const wrapper = await test.start();
      await test.idle(wrapper, WORKSPACE_SNAPSHOT_IDLE_MS - 10_000);
      await test.alarm();
      expect(test.captures).toHaveLength(0);
      await test.idle(wrapper);
      await test.alarm();
      expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
      await test.alarm();
      expect(test.captures).toHaveLength(1);
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

  it.each([
    { capability: false },
    { capability: false, legacyHello: true },
    { standalone: true },
    { shared: true },
    { origin: 'code-review' },
    { origin: 'scheduled' },
  ])('excludes unsupported allocation %j', async options => {
    const test = await setup(options);
    const wrapper = await test.start();
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(0);
    expect(await test.snapshot()).toBeUndefined();
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('activity fences the old checkpoint without discarding it and restarts the delay', async () => {
    const test = await setup();
    const wrapper = await test.checkpoint();
    wrapper.heartbeat(true);
    await waitFor(async () => {
      expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
      const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
      expect(disk?.invalidationGeneration).toBeGreaterThan(0);
    });
    wrapper.heartbeat(false);
    await test.alarm();
    expect(test.captures).toHaveLength(1);
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(2);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each(['heartbeat', 'message', 'connection', 'allocation'] as const)(
    'fences a late capture after %s changes without blocking delivery',
    async change => {
      const test = await setup();
      const wrapper = await test.start();
      const held = Promise.withResolvers<SnapshotCaptureResult>();
      test.controls.capture = () => held.promise;
      await test.idle(wrapper);
      const alarm = test.alarm(false);
      await waitFor(() => expect(test.captures).toHaveLength(1));
      if (change === 'heartbeat') {
        wrapper.heartbeat(true);
        await waitFor(async () => {
          const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
            readWorkspaceSnapshotAllocation(sandboxDb(ctx))
          );
          expect(disk?.idleConnectionId).toBeUndefined();
        });
      } else if (change === 'message') {
        await test.session.send(prompt('m2'));
        await test.messageState('m2', 'accepted');
      } else if (change === 'connection') {
        const launch = test.launchEnvs[0];
        const next = await FakeWrapper.connect({
          sandboxId: test.registration.sandboxId,
          credential: launch.SANDBOX_CONTROL_CREDENTIAL,
        });
        test.wrappers.push(next);
        await next.hello({
          wrapperId: 'replacement',
          allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
          workspaceSnapshots: true,
        });
      } else await test.cold();
      held.resolve(stored());
      await alarm;
      await test.alarm();
      expect(await test.snapshot()).toBeUndefined();
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

  it('a new warm message fences an existing checkpoint but retains it', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.session.send(prompt('m2'));
    await test.messageState('m2', 'accepted');
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
      readWorkspaceSnapshotAllocation(sandboxDb(ctx))
    );
    expect(disk?.invalidationGeneration).toBeGreaterThan(0);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('keeps the workspace snapshot when its last session is released', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.sandbox.release({ sessionId: test.sessionId });
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('fences the checkpoint before a prompt write', async () => {
    const test = await setup();
    await test.checkpoint();
    await runInDurableObject(test.sandbox, async (instance, ctx) => {
      const restore = failSocketWrites(ctx);
      try {
        expect(
          await instance.deliver({ sessionId: test.sessionId, messages: [prompt('m2')] })
        ).toBe('not_ready');
      } finally {
        restore();
      }
    });
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
      readWorkspaceSnapshotAllocation(sandboxDb(ctx))
    );
    expect(disk?.invalidationGeneration).toBeGreaterThan(0);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('fences Stop without renewing compute, while an answer resumes activity', async () => {
    const test = await setup();
    await test.checkpoint();
    const lastActivityAt = (await test.sandbox.getAllocationState()).lastActivityAt;
    await test.sandbox.abort({ sessionId: test.sessionId });
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect((await test.sandbox.getAllocationState()).lastActivityAt).toBe(lastActivityAt);
    const mutationAt = await runInDurableObject(
      test.sandbox,
      (_instance, ctx) => readWorkspaceSnapshotAllocation(sandboxDb(ctx))?.lastMutationAt
    );
    expect(mutationAt).toBeGreaterThan(lastActivityAt ?? 0);
    await test.sandbox.answer({
      sessionId: test.sessionId,
      reply: { action: 'answer', questionId: 'q-resume', answers: [['yes']] },
    });
    expect((await test.sandbox.getAllocationState()).lastActivityAt).toBeGreaterThan(
      lastActivityAt ?? 0
    );
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('does not consume an idle period while its route is preparing', async () => {
    const test = await setup();
    const wrapper = await test.start();
    await test.idle(wrapper);
    await runInDurableObject(test.sandbox, async (_instance, doState) => {
      const route = await readRoute(sandboxDb(doState), test.sessionId);
      if (!route) throw new Error('Missing route');
      writeRoute(sandboxDb(doState), {
        ...route,
        state: 'preparing',
        attemptDeadlineAt: Date.now() + 60_000,
      });
    });
    await test.alarm();
    expect(
      await runInDurableObject(test.sandbox, (_instance, doState) => doState.storage.getAlarm())
    ).toBeGreaterThan(Date.now());
    expect(test.captures).toHaveLength(0);
    await runInDurableObject(test.sandbox, async (_instance, ctx) => {
      const route = await readRoute(sandboxDb(ctx), test.sessionId);
      if (!route) throw new Error('Missing route');
      writeRoute(sandboxDb(ctx), { ...route, state: 'ready' });
    });
    await test.alarm();
    expect(test.captures).toHaveLength(1);
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('does not republish an in-flight capture after Stop and another idle heartbeat', async () => {
    const test = await setup();
    const wrapper = await test.start();
    const held = Promise.withResolvers<SnapshotCaptureResult>();
    test.controls.capture = () => held.promise;
    await test.idle(wrapper);
    await test.alarm(false);
    await waitFor(() => expect(test.captures).toHaveLength(1));
    try {
      await test.session.stop();
      expect(
        await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary', 'session.prompt'])
      ).toMatchObject({ type: 'session.abort' });
      wrapper.heartbeat(false);
      await waitFor(async () => {
        const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          readWorkspaceSnapshotAllocation(sandboxDb(ctx))
        );
        expect(disk?.idleConnectionId).toBeTruthy();
      });
    } finally {
      held.resolve(stored());
    }
    await test.alarm();
    expect(await test.snapshot()).toBeUndefined();
    expect(test.captures).toHaveLength(1);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('captures siblings together and captures again after one sibling leaves', async () => {
    const test = await setup();
    const wrapper = await test.start();
    const sibling = await test.attachSibling(wrapper);
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(1);
    expect(await test.snapshot()).toMatchObject({ workspaceId: test.workspaceId });
    const activityBeforeRelease = (await test.sandbox.getAllocationState()).lastActivityAt;
    await test.sandbox.release({ sessionId: sibling.id });
    expect((await test.sandbox.getAllocationState()).lastActivityAt).toBe(activityBeforeRelease);
    expect(await test.snapshot()).toMatchObject({ workspaceId: test.workspaceId });
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(2);
    expect(await test.snapshot()).toMatchObject({ workspaceId: test.workspaceId });
    const surviving = await runInDurableObject(test.sandbox, (_instance, ctx) =>
      readRoute(sandboxDb(ctx), test.sessionId)
    );
    expect(surviving?.grant?.members.map(member => member.sessionId)).toEqual([test.sessionId]);
    test.wrappers.forEach(wrapper => wrapper.close());
  });
});
