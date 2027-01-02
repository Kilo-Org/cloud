import { evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { logger } from '../../src/logger.js';
import {
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshotAllocation,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { readRoute } from '../../src/control-plane/sandbox/routes.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import { waitFor } from './wait-for.js';
import { sandboxDb, seedAllocation } from './helpers/sandbox-control.js';
import { prompt, setup } from './helpers/control-plane-workspace-snapshots-test-helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await evictAllDurableObjects();
  await reset();
});

describe('idle workspace disk checkpoint (tail and recovery) (part 4)', () => {
  it('keeps re-arming in the future while a create attempt owns an expired deadline', async () => {
    const test = await setup();
    await test.cold();
    // A snapshot launch that times out and then retries its stop keeps the
    // create attempt in flight for minutes after its deadline. The allocation
    // stays `creating` and not connected, and every alarm-path re-arm used to
    // land on that expired deadline, so the alarm fired again at once.
    // The next create waits in the provider, so the attempt stays in flight.
    let releaseCreate: () => void = () => {};
    let creating = false;
    const createHeld = new Promise<void>(resolve => {
      releaseCreate = resolve;
    });
    test.controls.beforeCreate = async () => {
      creating = true;
      await createHeld;
    };
    try {
      await test.session.send(prompt('m2'));
      await waitFor(() => expect(creating).toBe(true));
      await runInDurableObject(test.sandbox, async (instance, ctx) => {
        const state = await instance.getAllocationState();
        expect(state.kind).toBe('creating');
        seedAllocation(ctx, {
          ...state,
          createDeadlineAt: Date.now() - 60_000,
          providerRef: 'mem_expired-deadline',
        });
        // Without the attempt's billing admission deadline, only the expired create deadline
        // is due.
        ctx.storage.kv.delete('native_billing_admission_deadline');
      });
      for (let cycle = 0; cycle < 3; cycle += 1) {
        // The alarm helper waits for the capture, whose re-arm runs last.
        await test.alarm();
        const armed = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          ctx.storage.getAlarm()
        );
        if (armed === null) throw new Error('the alarm was left unset');
        expect(armed).toBeGreaterThanOrEqual(
          Date.now() + CONTROL_PLANE_TIMERS.sandbox.providerCreateMs - 1_000
        );
        expect((await test.sandbox.getAllocationState()).kind).toBe('creating');
      }
    } finally {
      releaseCreate();
    }
  });

  it.each([
    {
      name: 'expired',
      launch: {
        startSource: 'repository' as const,
        snapshotFailed: true as const,
        snapshotFailureReason: 'expired' as const,
      },
    },
    {
      name: 'missing',
      launch: {
        startSource: 'repository' as const,
        snapshotFailed: true as const,
        snapshotFailureReason: 'missing' as const,
      },
    },
    {
      name: 'image mismatch',
      launch: {
        startSource: 'repository' as const,
        snapshotFailed: true as const,
        snapshotFailureReason: 'image_mismatch' as const,
      },
    },
    {
      name: 'provenance',
      launch: {
        startSource: 'repository' as const,
        snapshotFailed: true as const,
        snapshotFailureReason: 'provenance' as const,
      },
    },
    {
      name: 'provider ignored the snapshot',
      launch: { startSource: 'image' as const },
    },
  ])('fails a permanent snapshot start ($name) without an image relaunch', async ({ launch }) => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    test.controls.launch = async () => launch;
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(2);
    await test.expectRestoreFailure();
    expect(test.launchOptions[1]?.snapshot?.snapshotId).toBe('session-snapshot');
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('does not repeatedly retry a failed capture during the same idle period', async () => {
    const test = await setup();
    const wrapper = await test.start();
    test.controls.capture = async () => {
      throw new Error('capture unavailable');
    };
    await test.idle(wrapper);
    await test.alarm();
    await test.alarm();
    expect(test.captures).toHaveLength(1);
    expect(await test.snapshot()).toBeUndefined();
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('retains a tail after a wrapper preparation failure and removes it on Start fresh', async () => {
    const test = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await test.checkpoint();
    const capturedAt = (await test.snapshot())?.capturedAt;
    if (capturedAt === undefined) throw new Error('Missing checkpoint');
    await test.cold();
    await test.session.send(prompt('m2'));
    const { wrapper, frame } = await test.connect(1);
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      workspaceId: test.workspaceId,
    });
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toBeNull();
    wrapper.send({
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
    expect(fields.mock.calls.map(call => call[0])).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        subtype: 'workspace_snapshot_start_failed',
      })
    );
    // No image relaunch and no descriptor deletion.
    await test.expectRestoreFailure();
    expect(test.launchEnvs).toHaveLength(2);
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect(await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })).toEqual({
      capturedAt,
    });
    expect((await test.sandbox.getAllocationState()).kind).toBe('connected');

    expect(await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId })).toEqual({
      success: true,
    });
    expect(await test.snapshot()).toBeUndefined();
    // The sandbox that failed the restore is not adopted by the next start.
    expect(['stopping', 'stopped']).toContain((await test.sandbox.getAllocationState()).kind);
    const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
      readWorkspaceSnapshotAllocation(sandboxDb(ctx))
    );
    expect(disk?.invalidationGeneration).toBeGreaterThan(0);
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toBeNull();
    // Idempotent explicit action.
    expect(await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId })).toEqual({
      success: true,
    });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('writes restoration recovery for one preparation attempt', async () => {
    const test = await setup();
    await test.checkpoint();
    const capturedAt = (await test.snapshot())?.capturedAt;
    if (capturedAt === undefined) throw new Error('Missing checkpoint');
    await test.cold();
    await test.session.send(prompt('m2'));
    const { wrapper } = await test.connect(1);
    const launch = test.launchEnvs[1];
    if (launch === undefined) throw new Error('Missing restore launch');
    // Another connection of the same allocation supersedes this wrapper's.
    await runInDurableObject(test.sandbox, async (instance, ctx) => {
      const state = await instance.getAllocationState();
      expect(state.allocationId).toBe(launch.CONTROL_PLANE_ALLOCATION_ID);
      seedAllocation(ctx, { ...state, connectionId: crypto.randomUUID() });
    });

    const fields = vi.spyOn(logger, 'withFields');
    wrapper.send({
      type: 'session.failed',
      sessionId: test.sessionId,
      reason: 'workspace_setup_failed',
      step: 'restore',
    });
    await waitFor(() =>
      expect(
        fields.mock.calls.filter(
          call =>
            call[0].sessionId === test.sessionId &&
            call[0].reason === 'workspace_setup_failed' &&
            call[0].step === 'restore'
        )
      ).toHaveLength(1)
    );
    expect(
      await runInDurableObject(
        test.sandbox,
        (_instance, ctx) => readWorkspaceSnapshotAllocation(sandboxDb(ctx))?.recovery
      )
    ).toBeUndefined();
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toBeNull();
    expect(
      await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      )
    ).toMatchObject({ state: 'preparing' });

    const replacement = await FakeWrapper.connect({
      sandboxId: test.sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(replacement);
    expect(
      await replacement.hello({
        wrapperId: 'wrapper-replacement',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        workspaceSnapshots: true,
      })
    ).toMatchObject({ type: 'welcome' });
    replacement.send({
      type: 'session.failed',
      sessionId: test.sessionId,
      reason: 'workspace_setup_failed',
      step: 'restore',
    });
    await waitFor(async () => {
      expect(
        await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
      ).toEqual({ capturedAt });
    });
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(2);
    test.wrappers.forEach(item => item.close());
  });

  it('withdraws Start fresh after a newer capture, so removal keeps it', async () => {
    const test = await setup();
    const wrapper = await test.checkpoint();
    await runInDurableObject(test.sandbox, (_instance, ctx) => {
      const disk = readWorkspaceSnapshotAllocation(sandboxDb(ctx));
      if (disk === undefined) throw new Error('Missing snapshot allocation');
      writeWorkspaceSnapshotAllocation(sandboxDb(ctx), {
        ...disk,
        recovery: { allocationId: disk.allocationId, reason: 'expired', failedAt: Date.now() },
      });
    });
    wrapper.heartbeat(true);
    await waitFor(async () => {
      const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotAllocation(sandboxDb(ctx))
      );
      expect(disk?.invalidationGeneration).toBeGreaterThan(0);
    });
    wrapper.heartbeat(false);
    await test.idle(wrapper);
    await test.alarm();
    expect(test.captures).toHaveLength(2);
    await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId });
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect((await test.sandbox.getAllocationState()).kind).toBe('connected');
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('does not read or remove another workspace through an unknown session', async () => {
    const test = await setup();
    await test.checkpoint();
    const unknownSessionId = `workspace_${crypto.randomUUID()}`;
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: unknownSessionId })
    ).toBeNull();
    expect(await test.sandbox.removeWorkspaceSnapshot({ sessionId: unknownSessionId })).toEqual({
      success: true,
    });
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    test.wrappers.forEach(wrapper => wrapper.close());
  });
});
