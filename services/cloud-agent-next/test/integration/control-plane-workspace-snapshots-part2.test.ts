import { evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import type {
  SnapshotCaptureResult,
  WorkspaceSnapshotCaptureRequest,
} from '../../src/sandbox-control/snapshots.js';
import { readWorkspaceSnapshotAllocation } from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { fakeRuntimeProxyOrigin } from './helpers/fake-credentials.js';
import { cloudWakeups } from '../../src/control-plane/session/sqlite-schema.js';
import { eq } from 'drizzle-orm';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import { CLOUD_WAKEUP_MIN_SLEEP_MS } from '../../src/shared/cloud-wakeup.js';
import { waitFor } from './wait-for.js';
import { sandboxDb, seedAllocation, setEnv } from './helpers/sandbox-control.js';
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

describe('idle workspace disk checkpoint (part 2)', () => {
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

  it('drops a stale stay-awake projection after a direct canonical cancellation', async () => {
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

      await runInDurableObject(test.session, instance => {
        expect(instance['wakeups'].cancel(short.id)).toMatchObject({
          ok: true,
          wakeup: { state: 'cancelled' },
        });
      });
      expect(await test.session.getWakeup()).toMatchObject({
        id: short.id,
        state: 'cancelled',
      });
      expect(await sibling.session.getWakeup()).toMatchObject({ id: long.id, state: 'pending' });

      await test.alarm();
      await waitFor(async () =>
        expect((await test.sandbox.getAllocationState()).kind).toBe('stopped')
      );
      expect(test.captures).toHaveLength(1);
    } finally {
      test.wrappers.forEach(candidate => candidate.close());
    }
  });

  it('drops a stale early-capture projection after a direct canonical cancellation', async () => {
    const test = await setup({ cloudWakeups: true });
    const wrapper = await test.start();
    try {
      await authorizeWakeups(test);
      await runInDurableObject(test.sandbox, instance => {
        setTimers(instance, {
          workspaceSnapshotIdleMs: 2 * CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs,
        });
      });
      const sleep = await scheduleWakeup(wrapper, test, 'sleep', '20m');
      expect(sleep.mode).toBe('sleep');
      await test.idle(wrapper, CONTROL_PLANE_TIMERS.sandbox.unattendedIdleMs + 1_000);

      await runInDurableObject(test.session, instance => {
        expect(instance['wakeups'].cancel(sleep.id)).toMatchObject({
          ok: true,
          wakeup: { state: 'cancelled' },
        });
      });

      await test.alarm();
      expect(test.captures).toHaveLength(0);
      expect((await test.sandbox.getAllocationState()).kind).toBe('connected');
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
