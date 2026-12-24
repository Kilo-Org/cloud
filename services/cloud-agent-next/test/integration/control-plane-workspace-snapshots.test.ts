import {
  abortAllDurableObjects,
  evictAllDurableObjects,
  reset,
  runInDurableObject,
} from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/logger.js';
import type {
  SnapshotCaptureResult,
  WorkspaceSnapshotCaptureRequest,
} from '../../src/sandbox-control/snapshots.js';
import {
  readWorkspaceSnapshotAllocation,
  WORKSPACE_SNAPSHOT_IDLE_MS,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { fakeRuntimeProxyOrigin } from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { readRoute, writeRoute } from '../../src/control-plane/sandbox/routes.js';
import { cloudWakeups } from '../../src/control-plane/session/sqlite-schema.js';
import { eq } from 'drizzle-orm';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import { CLOUD_WAKEUP_MIN_SLEEP_MS } from '../../src/shared/cloud-wakeup.js';
import { waitFor } from './wait-for.js';
import {
  sandboxDb,
  seedAllocation,
  rearm,
  failSocketWrites,
  setEnv,
} from './helpers/sandbox-control.js';
import { setTimers } from './helpers/sandbox-seams.js';
import {
  USER,
  KILO,
  WAKEUP_ORG,
  OTHER_ORG,
  stored,
  prompt,
  authorizeWakeups,
  requestWakeupReply,
  requestWakeup,
  scheduleWakeup,
  setup,
} from './helpers/control-plane-workspace-snapshots-test-helpers.js';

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
    const destroyed: string[] = [];
    const test = await setup({
      retainedWorkspace: {
        available: async () => retained,
        target: async () =>
          retained
            ? {
                generation: 'synthetic-generation',
                allocationId: 'eeeeeeee-ffff-4000-8111-222222222222',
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

  it('lets a new sibling restore the workspace and attaches later siblings with provenance', async () => {
    const test = await setup();
    const capturedAt = Date.now() - 60_000;
    test.controls.capture = async () => ({
      ...stored(),
      capturedAt,
    });
    await test.checkpoint();
    const sourceAllocationId = (await test.sandbox.getAllocationState()).allocationId;
    await test.cold();
    const sibling = await test.registerSibling();
    await sibling.session.send(prompt('new-chat'));
    const { wrapper, frame } = await test.connect(1);
    expect(test.launchOptions[1]?.snapshot?.snapshotId).toBe('session-snapshot');
    await waitFor(async () => {
      const attempts = await sibling.session.getPreparationAttempts();
      expect(attempts.flatMap(attempt => attempt.steps)).toContainEqual(
        expect.objectContaining({
          latestDetail: 'Using workspace snapshot',
          snapshotCapturedAt: capturedAt,
        })
      );
    });
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      workspaceId: test.workspaceId,
      sourceAllocationId,
    });
    wrapper.send({ type: 'session.ready', sessionId: sibling.id });
    await waitFor(async () => {
      const route = await sibling.session.getSession();
      expect(route.type === 'found' && route.messages[0]?.state).toBe('accepted');
    });
    const later = await test.attachSibling(wrapper);
    expect(
      later.frame && 'spec' in later.frame && later.frame.spec.workspaceSnapshot
    ).toMatchObject({ workspaceId: test.workspaceId, sourceAllocationId });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('restores the workspace without readmitting a deleted sibling native identity', async () => {
    const test = await setup({ confirmRestore: true });
    const original = await test.start();
    const sibling = await test.attachSibling(original);
    const directory = test.registration.spec.directory;
    const originProof = await fakeRuntimeProxyOrigin(test.sandboxId);
    const deletedMember = {
      ownerId: USER,
      sessionId: sibling.id,
      kiloSessionId: sibling.registration.spec.kiloSessionId,
      directory,
      originProof,
    };
    const survivingMember = {
      ownerId: USER,
      sessionId: test.sessionId,
      kiloSessionId: KILO,
      directory,
      originProof,
    };
    const priorFence = await test.sandbox.getRuntimeCredentialProxyFence(deletedMember);
    expect(priorFence?.allocationId).toBe(test.launchEnvs[0].CONTROL_PLANE_ALLOCATION_ID);

    await test.idle(original);
    await test.alarm();
    const checkpoint = await test.snapshot();
    expect(checkpoint?.sourceAllocationId).toBe(priorFence?.allocationId);
    await sibling.session.deleteSession();
    expect(await sibling.session.getSession()).toEqual({ type: 'session-not-found' });
    expect(await test.snapshot()).toEqual(checkpoint);
    await test.cold();

    await test.session.send(prompt('resume-survivor'));
    const { wrapper, frame } = await test.connect(1);
    expect(test.launchOptions[1]?.snapshot?.snapshotId).toBe(checkpoint?.snapshotId);
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      workspaceId: test.workspaceId,
      sourceAllocationId: checkpoint?.sourceAllocationId,
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('resume-survivor', 'accepted');

    const survivingFence = await test.sandbox.getRuntimeCredentialProxyFence(survivingMember);
    expect(survivingFence?.allocationId).toBe(test.launchEnvs[1].CONTROL_PLANE_ALLOCATION_ID);
    expect(survivingFence?.allocationId).not.toBe(priorFence?.allocationId);
    expect(await test.sandbox.getRuntimeCredentialProxyFence(deletedMember)).toBeNull();
    expect(
      await test.sandbox.getRuntimeCredentialProxyFence({
        ...survivingMember,
        kiloSessionId: deletedMember.kiloSessionId,
      })
    ).toBeNull();
    test.wrappers.forEach(current => current.close());
  });

  it('removes the checkpoint and cancels a pending capture on workspace deletion', async () => {
    const test = await setup();
    const wrapper = await test.checkpoint();
    await test.sandbox.abort({ sessionId: test.sessionId });
    const capture = Promise.withResolvers<WorkspaceSnapshotCaptureRequest>();
    const held = Promise.withResolvers<SnapshotCaptureResult>();
    test.controls.capture = binding => {
      capture.resolve(binding);
      return held.promise;
    };
    await test.idle(wrapper);
    await test.alarm(false);
    await waitFor(() => expect(test.captures).toHaveLength(2));
    const binding = await capture.promise;

    try {
      const reservedCaptureId = await runInDurableObject(
        test.sandbox,
        (_instance, ctx) => readWorkspaceSnapshotAllocation(sandboxDb(ctx))?.captureId
      );
      expect(reservedCaptureId).toBe(binding.captureId);
      expect(
        await test.sandbox.deleteWorktreeResources({
          worktreeId: test.workspaceId,
          kiloUserId: USER,
          organizationId: test.registration.credentials.orgId,
          location: { sandboxId: test.sandboxId, provider: 'cloudflare-containers' },
          sessionIds: [KILO],
        })
      ).toMatchObject({ deleted: true });
      expect(binding.signal.aborted).toBe(true);
      expect(await test.snapshot()).toBeUndefined();
    } finally {
      held.resolve({ ...stored(), snapshotId: 'late-upload' });
    }
    await test.alarm();
    expect(await test.snapshot()).toBeUndefined();
    test.wrappers.forEach(current => current.close());
  });

  it.each(['answer', 'terminal', 'preparation', 'membership'] as const)(
    'fences a held capture before %s without another heartbeat',
    async mutation => {
      const test = await setup();
      const wrapper = await test.start();
      const held = Promise.withResolvers<SnapshotCaptureResult>();
      test.controls.capture = () => held.promise;
      await test.idle(wrapper);
      await test.alarm(false);
      await waitFor(() => expect(test.captures).toHaveLength(1));
      if (mutation === 'answer') {
        await test.sandbox.answer({
          sessionId: test.sessionId,
          reply: { action: 'answer', questionId: 'q-1', answers: [['yes']] },
        });
      } else if (mutation === 'terminal') {
        const generationBefore = await runInDurableObject(
          test.sandbox,
          (_instance, ctx) =>
            readWorkspaceSnapshotAllocation(sandboxDb(ctx))?.invalidationGeneration ?? 0
        );
        const request = test.sandbox.terminal({
          session: {
            sessionId: test.sessionId,
            kiloSessionId: KILO,
            directory: test.registration.spec.directory,
          },
          operation: 'create',
          payload: { operationId: crypto.randomUUID() },
        });
        const frame = await wrapper.nextSkipping([
          'worktree.snapshot',
          'worktree.summary',
          'session.prompt',
        ]);
        expect(frame?.type).toBe('terminal.create');
        if (frame?.type !== 'terminal.create') throw new Error('Missing terminal frame');
        wrapper.send({ type: 'terminal.result', requestId: frame.requestId, ok: true, result: {} });
        await request;
        const generationAfter = await runInDurableObject(
          test.sandbox,
          (_instance, ctx) =>
            readWorkspaceSnapshotAllocation(sandboxDb(ctx))?.invalidationGeneration ?? 0
        );
        expect(generationAfter - generationBefore).toBe(1);
      } else if (mutation === 'preparation') {
        await test.sandbox.prepare({
          spec: test.registration.spec,
          credentials: test.registration.credentials,
          sandboxSelection: test.registration.sandboxSelection,
        });
      } else {
        await test.sandbox.release({ sessionId: test.sessionId });
      }
      held.resolve(stored());
      await test.alarm();
      expect(await test.snapshot()).toBeUndefined();
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

  it('blocks capture for a terminal without extending the original idle shutdown deadline', async () => {
    const test = await setup();
    const wrapper = await test.start();
    await test.idle(wrapper);
    wrapper.send({ type: 'heartbeat', active: false, degraded: false, workspaceBusy: true });
    await waitFor(async () => {
      const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
      expect(disk?.idleConnectionId).toBeUndefined();
    });
    await test.alarm();
    expect(test.captures).toHaveLength(0);
    await runInDurableObject(test.sandbox, async (instance, ctx) => {
      const state = await instance.getAllocationState();
      const { inactivityTimeoutMs } = await instance.getStatusSnapshot();
      if (inactivityTimeoutMs === null) throw new Error('Missing inactivity timeout');
      seedAllocation(ctx, { ...state, lastActivityAt: Date.now() - inactivityTimeoutMs - 1 });
    });
    wrapper.send({ type: 'heartbeat', active: false, degraded: false, workspaceBusy: true });
    await waitFor(async () =>
      expect((await test.sandbox.getAllocationState()).kind).toBe('stopped')
    );
    expect(test.captures).toHaveLength(0);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each([
    { name: 'listed organization', orgIds: ` ${OTHER_ORG} , ${WAKEUP_ORG} `, enabled: true },
    { name: 'unlisted organization', orgIds: OTHER_ORG, enabled: false },
    { name: 'personal chat', orgIds: WAKEUP_ORG, personal: true, enabled: false },
    { name: 'unset list', enabled: false },
    { name: 'empty list', orgIds: '  ', enabled: false },
    { name: 'invalid entry', orgIds: `${WAKEUP_ORG},not-a-uuid`, enabled: false },
    { name: 'wildcard', orgIds: '*', enabled: false },
  ])('gates wakeup setup and admission for $name', async ({ enabled, ...wakeupRollout }) => {
    const test = await setup({ cloudWakeups: true, wakeupRollout });
    try {
      await test.session.send(prompt('m1'));
      const { wrapper, frame } = await test.connect();
      if (!frame || !('spec' in frame)) throw new Error('Missing route spec');
      expect(frame.spec.cloudWakeup).toBe(enabled ? 'snapshot' : undefined);
      if (!enabled)
        expect(frame.spec.permission).toMatchObject({
          schedule_wakeup: 'deny',
          cancel_wakeup: 'deny',
        });
      wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
      await test.messageState('m1', 'accepted');
      await authorizeWakeups(test);
      const command = {
        action: 'schedule',
        callId: 'rollout',
        delay: '2m',
        prompt: 'wake up',
      } as const;
      const result = await requestWakeupReply(wrapper, test, command);
      if (enabled) {
        expect(result).toMatchObject({ ok: true, wakeup: { state: 'pending' } });
        expect(await test.session.getWakeup()).toMatchObject({ state: 'pending' });
      } else {
        expect(result).toEqual({
          ok: false,
          error: 'Cloud wakeups are unavailable for this chat.',
        });
        expect(
          await test.session.changeWakeup(command, {
            sandboxId: test.sandboxId,
            kiloSessionId: KILO,
            directory: test.registration.spec.directory,
            capability: 'snapshot',
          })
        ).toEqual({ ok: false, error: 'Cloud wakeups are not enabled for this chat.' });
        expect(await test.session.getWakeup()).toBeNull();
      }
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('projects canonical wakeup state only to wrappers that advertised the capability', async () => {
    const test = await setup({ cloudWakeups: true, cloudWakeupState: true });
    try {
      await authorizeWakeups(test);
      const scheduled = await test.session.changeWakeup(
        {
          action: 'schedule',
          callId: 'canonical-pending',
          delay: '20s',
          prompt: 'private wakeup prompt',
        },
        {
          sandboxId: test.sandboxId,
          kiloSessionId: KILO,
          directory: test.registration.spec.directory,
          capability: 'snapshot',
        }
      );
      if (!scheduled.ok) throw new Error(scheduled.error);
      await test.session.send(prompt('m1'));
      const { wrapper, frame } = await test.connect();
      if (!frame || !('spec' in frame)) throw new Error('Missing route spec');
      expect(frame.spec.cloudWakeupState).toEqual({
        id: scheduled.wakeup.id,
        state: 'pending',
      });
      expect(JSON.stringify(frame.spec.cloudWakeupState)).not.toContain('private wakeup prompt');
      wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
      await test.messageState('m1', 'accepted');
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('projects canonical ended wakeup state but omits it for legacy wrappers', async () => {
    const capable = await setup({ cloudWakeups: true, cloudWakeupState: true });
    try {
      await authorizeWakeups(capable);
      const scheduled = await capable.session.changeWakeup(
        {
          action: 'schedule',
          callId: 'canonical-ended',
          delay: '20s',
          prompt: 'wake up',
        },
        {
          sandboxId: capable.sandboxId,
          kiloSessionId: KILO,
          directory: capable.registration.spec.directory,
          capability: 'snapshot',
        }
      );
      if (!scheduled.ok) throw new Error(scheduled.error);
      await runInDurableObject(capable.session, instance => {
        expect(instance['wakeups'].cancel(scheduled.wakeup.id)).toMatchObject({
          ok: true,
          wakeup: { state: 'cancelled' },
        });
      });
      await capable.session.send(prompt('m1'));
      const { wrapper, frame } = await capable.connect();
      if (!frame || !('spec' in frame)) throw new Error('Missing route spec');
      expect(frame.spec.cloudWakeupState).toEqual({
        id: scheduled.wakeup.id,
        state: 'cancelled',
      });
      wrapper.send({ type: 'session.ready', sessionId: capable.sessionId });
      await capable.messageState('m1', 'accepted');

      const legacy = await setup({ cloudWakeups: true });
      try {
        await authorizeWakeups(legacy);
        const legacyWakeup = await legacy.session.changeWakeup(
          {
            action: 'schedule',
            callId: 'legacy-pending',
            delay: '20s',
            prompt: 'wake up',
          },
          {
            sandboxId: legacy.sandboxId,
            kiloSessionId: KILO,
            directory: legacy.registration.spec.directory,
            capability: 'snapshot',
          }
        );
        if (!legacyWakeup.ok) throw new Error(legacyWakeup.error);
        await legacy.session.send(prompt('m1'));
        const connected = await legacy.connect();
        if (!connected.frame || !('spec' in connected.frame)) throw new Error('Missing route spec');
        expect(connected.frame.spec.cloudWakeupState).toBeUndefined();
        connected.wrapper.send({ type: 'session.ready', sessionId: legacy.sessionId });
        await legacy.messageState('m1', 'accepted');
      } finally {
        legacy.wrappers.forEach(candidate => candidate.close());
      }
    } finally {
      capable.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('omits canonical wakeup state when wakeup eligibility is denied', async () => {
    const test = await setup({ cloudWakeups: true, cloudWakeupState: true });
    try {
      await authorizeWakeups(test);
      const scheduled = await test.session.changeWakeup(
        {
          action: 'schedule',
          callId: 'denied-canonical',
          delay: '20s',
          prompt: 'wake up',
        },
        {
          sandboxId: test.sandboxId,
          kiloSessionId: KILO,
          directory: test.registration.spec.directory,
          capability: 'snapshot',
        }
      );
      if (!scheduled.ok) throw new Error(scheduled.error);
      await runInDurableObject(test.sandbox, instance => {
        setEnv(instance, { CLOUD_WAKEUP_ORG_IDS: '' });
      });
      await test.session.send(prompt('m1'));
      const { wrapper, frame } = await test.connect();
      if (!frame || !('spec' in frame)) throw new Error('Missing route spec');
      expect(frame.spec.cloudWakeup).toBeUndefined();
      expect(frame.spec.cloudWakeupState).toBeUndefined();
      wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
      await test.messageState('m1', 'accepted');
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('ignores a pending wakeup after its organization is removed', async () => {
    const test = await setup({ cloudWakeups: true });
    const wrapper = await test.start();
    try {
      await authorizeWakeups(test);
      const wakeup = await scheduleWakeup(wrapper, test, 'before-disable', '20m');
      await runInDurableObject(test.sandbox, instance => {
        setEnv(instance, { CLOUD_WAKEUP_ORG_IDS: '' });
        setTimers(instance, {
          workspaceSnapshotIdleMs: 2 * CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs,
        });
      });
      await test.idle(wrapper, CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs + 1_000);
      await test.alarm();
      expect(test.captures).toHaveLength(0);
      expect((await test.sandbox.getAllocationState()).kind).toBe('connected');

      await runInDurableObject(test.session, async (instance, ctx) => {
        instance.env.CLOUD_WAKEUP_ORG_IDS = '';
        sandboxDb(ctx)
          .update(cloudWakeups)
          .set({ nextAttemptAt: Date.now() - 1 })
          .where(eq(cloudWakeups.id, wakeup.id))
          .run();
        await instance.alarm();
      });
      expect(await test.session.getWakeup()).toBeNull();
      const state = await test.session.getSession();
      expect(state.type === 'found' && state.messages.map(message => message.messageId)).toEqual([
        'm1',
      ]);
      await runInDurableObject(test.session, instance => {
        instance.env.CLOUD_WAKEUP_ORG_IDS = WAKEUP_ORG;
      });
      expect(await test.session.getWakeup()).toMatchObject({ id: wakeup.id, state: 'cancelled' });
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it.each([
    { autoCommit: true, condenseOnComplete: false },
    { autoCommit: false, condenseOnComplete: true },
  ])(
    'keeps a wakeup through a follow-up and admits its replacement once (%j)',
    async finalization => {
      const test = await setup({ cloudWakeups: true });
      const wrapper = await test.start();
      await authorizeWakeups(test);
      const received = vi.fn();
      wrapper.onFrame(received);
      const scheduled = await scheduleWakeup(wrapper, test, 'first', '20s');
      const sibling = await test.attachSibling(wrapper);
      await sibling.session.stop();
      await test.session.send({ ...prompt('follow-up'), finalization });
      await test.messageState('follow-up', 'accepted');
      expect(received).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'session.prompt',
          sessionId: test.sessionId,
          payload: expect.objectContaining({
            messageId: 'follow-up',
            wakeup: { instruction: expect.stringContaining(scheduled.id) },
          }),
        })
      );
      expect(await test.session.getWakeup()).toMatchObject({
        id: scheduled.id,
        state: 'pending',
      });
      await test.session.changeWakeup({ action: 'cancel', id: scheduled.id });
      expect(await test.session.getWakeup()).toMatchObject({
        id: scheduled.id,
        state: 'cancelled',
      });
      const next = await scheduleWakeup(wrapper, test, 'second', '20s');
      await runInDurableObject(test.session, async (instance, ctx) => {
        sandboxDb(ctx)
          .update(cloudWakeups)
          .set({ nextAttemptAt: Date.now() - 1 })
          .where(eq(cloudWakeups.id, next.id))
          .run();
        await instance.alarm();
        await instance.alarm();
      });
      expect(await test.session.getWakeup()).toMatchObject({ id: next.id, state: 'fired' });
      await waitFor(() =>
        expect(received).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'session.prompt',
            sessionId: test.sessionId,
            payload: expect.objectContaining({
              turn: { type: 'prompt', prompt: 'wake up' },
              wakeup: { firing: true, instruction: null },
              finalization,
            }),
          })
        )
      );
      const state = await test.session.getSession();
      if (state.type !== 'found') throw new Error('session missing');
      expect(state.messages).toHaveLength(3);
      test.wrappers.forEach(candidate => candidate.close());
    }
  );

  it.each(['stored', 'failed', 'too-close'] as const)(
    'only stops before the normal idle deadline after a fresh wakeup capture (%s)',
    async outcome => {
      const test = await setup({ cloudWakeups: true });
      const wrapper = await test.start();
      await test.attachSibling(wrapper);
      await authorizeWakeups(test);
      await runInDurableObject(test.sandbox, instance => {
        setTimers(instance, {
          workspaceSnapshotIdleMs: 2 * CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs,
        });
      });
      const wakeup = await scheduleWakeup(
        wrapper,
        test,
        'capture',
        outcome === 'too-close' ? '10m' : '20m'
      );
      expect(wakeup.mode).toBe('sleep');
      if (outcome === 'too-close')
        await waitFor(() =>
          expect(wakeup.dueAt - Date.now()).toBeLessThan(CLOUD_WAKEUP_MIN_SLEEP_MS)
        );
      if (outcome === 'failed')
        test.controls.capture = async () => ({ status: 'failed', reason: 'snapshot_failed' });
      await test.idle(wrapper, CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs + 1_000);
      await test.alarm();
      expect(test.captures).toHaveLength(outcome === 'too-close' ? 0 : 1);
      if (outcome === 'stored') {
        await waitFor(async () =>
          expect((await test.sandbox.getAllocationState()).kind).toBe('stopped')
        );
        expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
      } else {
        expect((await test.sandbox.getAllocationState()).kind).toBe('connected');
        expect(await test.snapshot()).toBeUndefined();
      }
      test.wrappers.forEach(candidate => candidate.close());
    }
  );

  it('holds an idle workspace for a short wakeup until it is cancelled', async () => {
    const test = await setup({ cloudWakeups: true });
    const wrapper = await test.start();
    try {
      const sibling = await test.attachSibling(wrapper);
      await authorizeWakeups(test);
      await authorizeWakeups(sibling);
      await runInDurableObject(test.sandbox, instance => {
        setTimers(instance, {
          workspaceSnapshotIdleMs: 2 * CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs,
        });
      });
      const long = await scheduleWakeup(wrapper, sibling, 'long', '20m');
      const short = await scheduleWakeup(wrapper, test, 'short', '2m');
      expect(long.mode).toBe('sleep');
      expect(short.mode).toBe('stay-awake');
      await test.idle(wrapper, CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs + 1_000);
      await test.alarm();
      expect(test.captures).toHaveLength(0);
      expect((await test.sandbox.getAllocationState()).kind).toBe('connected');

      const received = vi.fn();
      wrapper.onFrame(received);
      expect(await requestWakeup(wrapper, test, { action: 'cancel', id: short.id })).toMatchObject({
        state: 'cancelled',
      });
      await waitFor(() =>
        expect(received).toHaveBeenCalledWith({
          type: 'wakeup.end',
          sessionId: test.sessionId,
          id: short.id,
        })
      );
      expect(await sibling.session.getWakeup()).toMatchObject({ id: long.id, state: 'pending' });
      await test.alarm();
      await waitFor(async () =>
        expect((await test.sandbox.getAllocationState()).kind).toBe('stopped')
      );
      expect(test.captures).toHaveLength(1);
      expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('does not capture while a sibling remains active', async () => {
    const test = await setup();
    const wrapper = await test.start();
    await test.attachSibling(wrapper);
    await test.idle(wrapper);
    wrapper.heartbeat(true);
    await waitFor(async () =>
      expect((await test.sandbox.getAllocationState()).lastActivityAt).toBeGreaterThan(
        Date.now() - 10_000
      )
    );
    await test.alarm();
    expect(test.captures).toHaveLength(0);
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(1);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each([{ standalone: true }])(
    'starts without image lookup when private snapshots are ineligible: %j',
    async options => {
      const test = await setup(options);
      test.controls.currentImage = () => new Promise(() => undefined);
      await test.start();
      expect(test.controls.imageLookups).toBe(0);
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );
});
