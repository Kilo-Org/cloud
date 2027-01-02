import { evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { logger } from '../../src/logger.js';
import type {
  ProviderLaunchOptions,
  ProviderLaunchResult,
} from '../../src/sandbox-control/provider.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotRaw,
  readWorkspaceSnapshotAllocation,
  selectWorkspaceSnapshot,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { readRoute } from '../../src/control-plane/sandbox/routes.js';
import { workspaceDiskSnapshots } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import { waitFor } from './wait-for.js';
import { sandboxDb } from './helpers/sandbox-control.js';
import { prompt, setup } from './helpers/control-plane-workspace-snapshots-test-helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await evictAllDurableObjects();
  await reset();
});

describe('idle workspace disk checkpoint (tail and recovery) (part 2)', () => {
  it('offers Start fresh for an unreadable checkpoint and removes it', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    await runInDurableObject(test.sandbox, (_instance, ctx) => {
      sandboxDb(ctx)
        .update(workspaceDiskSnapshots)
        .set({ data: { unreadable: true } })
        .run();
    });
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(1);
    expect(await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })).toEqual({
      capturedAt: null,
    });
    await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId });
    expect(
      await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readWorkspaceSnapshotRaw(sandboxDb(ctx), test.workspaceId)
      )
    ).toBeUndefined();
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toBeNull();
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('restores a workspace checkpoint on day 29 without renewing its age', async () => {
    const test = await setup({ confirmRestore: true });
    await test.checkpoint();
    await test.cold();
    const capturedAt = Date.now() - 29 * 24 * 60 * 60 * 1_000;
    await runInDurableObject(test.sandbox, (_instance, ctx) => {
      const snapshot = readWorkspaceSnapshot(sandboxDb(ctx), test.workspaceId);
      if (!snapshot) throw new Error('Missing checkpoint');
      sandboxDb(ctx)
        .update(workspaceDiskSnapshots)
        .set({ data: { ...snapshot, capturedAt } })
        .run();
    });
    await test.session.send(prompt('m2'));
    const { wrapper, frame } = await test.connect(1);
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      workspaceId: test.workspaceId,
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot', capturedAt });
    test.wrappers.forEach(connection => connection.close());
  });

  it('fails an expired checkpoint after 30 days without restoring or deleting it', async () => {
    const test = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await test.checkpoint();
    await test.cold();
    await runInDurableObject(test.sandbox, (_instance, ctx) => {
      const snapshot = readWorkspaceSnapshot(sandboxDb(ctx), test.workspaceId);
      sandboxDb(ctx)
        .update(workspaceDiskSnapshots)
        .set({ data: { ...snapshot, capturedAt: Date.now() - 31 * 24 * 60 * 60 * 1_000 } })
        .run();
    });
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(1);
    await test.expectRestoreFailure();
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect(fields.mock.calls.map(call => call[0])).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'workspace_snapshot_launch',
        reason: 'expired',
        sessionId: test.sessionId,
      })
    );
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each([
    {
      capturedMode: 'downloaded',
      selectedMode: 'downloaded',
      capturedImage: 'runtime-free',
      selectedImage: 'runtime-free',
      restores: true,
    },
    {
      capturedMode: 'downloaded',
      selectedMode: 'downloaded',
      capturedImage: 'all-in-one',
      selectedImage: 'all-in-one',
      restores: true,
    },
    {
      capturedMode: 'preinstalled',
      selectedMode: 'preinstalled',
      capturedImage: 'all-in-one',
      selectedImage: 'all-in-one',
      restores: true,
    },
    {
      capturedMode: 'downloaded',
      selectedMode: 'preinstalled',
      capturedImage: 'all-in-one',
      selectedImage: 'all-in-one',
      restores: false,
    },
    {
      capturedMode: 'preinstalled',
      selectedMode: 'downloaded',
      capturedImage: 'all-in-one',
      selectedImage: 'all-in-one',
      restores: false,
    },
    {
      capturedMode: 'downloaded',
      selectedMode: 'downloaded',
      capturedImage: 'runtime-free',
      selectedImage: 'all-in-one',
      restores: false,
    },
    {
      capturedMode: 'downloaded',
      selectedMode: 'downloaded',
      capturedImage: 'all-in-one',
      selectedImage: 'runtime-free',
      restores: false,
    },
  ])(
    'checks startup mode and image but not the runtime release: %j',
    async ({ capturedMode, selectedMode, capturedImage, selectedImage, restores }) => {
      const test = await setup();
      await test.checkpoint();
      const selected = await runInDurableObject(test.sandbox, (_instance, ctx) => {
        const disk = readWorkspaceSnapshotAllocation(sandboxDb(ctx));
        if (disk === undefined) throw new Error('Missing snapshot allocation');
        const snapshot = readWorkspaceSnapshot(sandboxDb(ctx), test.workspaceId);
        sandboxDb(ctx)
          .update(workspaceDiskSnapshots)
          .set({
            data: {
              ...snapshot,
              runtimeIdentity: JSON.stringify({
                mode: capturedMode,
                image: capturedImage,
                descriptor: 'old-release',
              }),
            },
          })
          .run();
        return selectWorkspaceSnapshot(
          sandboxDb(ctx),
          disk.owner,
          JSON.stringify({ mode: selectedMode, image: selectedImage, descriptor: 'new-release' }),
          'cloudflare-containers'
        );
      });
      expect(selected?.snapshotId).toBe(restores ? 'session-snapshot' : undefined);
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

  it('retries the same snapshot artifact on a transient provider failure, then fails without an image', async () => {
    const test = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await test.checkpoint();
    await test.cold();
    test.controls.launch = async () => ({
      startSource: 'repository',
      snapshotFailed: true,
      snapshotFailureReason: 'transient',
    });
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(3);
    await test.expectRestoreFailure(true);
    for (const options of test.launchOptions.slice(1)) {
      expect(options?.snapshot?.snapshotId).toBe('session-snapshot');
    }
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect(fields.mock.calls.map(call => call[0])).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        subtype: 'workspace_snapshot_start_failed',
      })
    );
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  /** The first snapshot attempt never reports; the second returns `retry`. */
  function hangFirstSnapshotAttempt(retry: ProviderLaunchResult) {
    let snapshotAttempts = 0;
    return async (options?: ProviderLaunchOptions): Promise<ProviderLaunchResult> => {
      if (options?.snapshot === undefined) return { startSource: 'image' };
      snapshotAttempts += 1;
      if (snapshotAttempts === 1) return new Promise<never>(() => {});
      return retry;
    };
  }

  it('gives the snapshot retry its own bound after the first attempt used the whole window', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    test.shortenNextCreateWindow(3_000);
    test.controls.launch = hangFirstSnapshotAttempt({ startSource: 'repository' });
    await test.session.send(prompt('m2'));
    const { wrapper, frame } = await test.connect(2);
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      workspaceId: test.workspaceId,
    });
    const [first, retry] = test.launchOptions.slice(1);
    const firstDeadline = first?.deadlineAt;
    const retryDeadline = retry?.deadlineAt;
    if (firstDeadline === undefined || retryDeadline === undefined)
      throw new Error('Missing launch deadlines');
    expect(retry?.snapshot?.snapshotId).toBe('session-snapshot');
    expect(retryDeadline).toBeGreaterThanOrEqual(firstDeadline + DEADLINE_MS.repositoryStartup);
    expect((await test.sandbox.getAllocationState()).createDeadlineAt).toBe(retryDeadline);
    expect(test.launchCommands[2]?.argv.join('\n')).toContain(
      String(retryDeadline + CONTROL_PLANE_TIMERS.sandbox.wrapperFirstConnectMs)
    );
    await waitFor(async () => {
      const attempts = await test.session.getPreparationAttempts();
      expect(attempts.flatMap(attempt => attempt.steps.map(step => step.latestDetail))).toContain(
        'Retrying the snapshot start'
      );
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    test.wrappers.forEach(socket => socket.close());
  });

  it('fails without a third attempt when the retry after a timed-out attempt also fails', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    test.shortenNextCreateWindow(3_000);
    test.controls.launch = hangFirstSnapshotAttempt({
      startSource: 'repository',
      snapshotFailed: true,
      snapshotFailureReason: 'transient',
    });
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(3);
    await test.expectRestoreFailure(true);
    test.wrappers.forEach(socket => socket.close());
  });
});
