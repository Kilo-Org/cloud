import { evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { logger } from '../../src/logger.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import type { ProviderLaunchResult } from '../../src/sandbox-control/provider.js';
import { readWorkspaceSnapshot } from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { readRoute } from '../../src/control-plane/sandbox/routes.js';
import { workspaceDiskSnapshots } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { waitFor } from './wait-for.js';
import { sandboxDb, restart } from './helpers/sandbox-control.js';
import { installFakeProvider } from './helpers/sandbox-seams.js';
import { prompt, setup } from './helpers/control-plane-workspace-snapshots-test-helpers.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await evictAllDurableObjects();
  await reset();
});

describe('idle workspace disk checkpoint (tail and recovery)', () => {
  it('fails a tail start when the current image lookup cannot resolve and keeps the queued turn', async () => {
    const test = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await test.checkpoint();
    await test.cold();
    test.controls.currentImage = () => new Promise(() => undefined);
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(1);
    await test.expectRestoreFailure(true);
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect(fields.mock.calls.map(call => call[0])).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'workspace_snapshot_launch',
        reason: 'image_unavailable',
      })
    );
    const state = await test.session.getSession();
    expect(
      state.type === 'found' && state.messages.some(message => message.messageId === 'm2')
    ).toBe(true);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('restores a tail captured from an earlier base image with the current image identity', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    await runInDurableObject(test.sandbox, (_instance, ctx) => {
      const descriptor = readWorkspaceSnapshot(sandboxDb(ctx), test.workspaceId);
      sandboxDb(ctx)
        .update(workspaceDiskSnapshots)
        .set({ data: { ...descriptor, baseImage: 'old-image:0' } })
        .run();
    });
    await test.session.send(prompt('m2'));
    const { wrapper } = await test.connect(1);
    expect(test.launchOptions[1]?.snapshot).toMatchObject({
      kind: 'workspace',
      provider: 'cloudflare-containers',
      snapshotId: 'session-snapshot',
      currentBaseImage: 'image:1',
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('retires standalone metadata without stopping an unrelated live allocation', async () => {
    const test = await setup();
    await test.start();
    const state = await test.sandbox.getAllocationState();
    await runInDurableObject(test.sandbox, async (instance, ctx) => {
      ctx.storage.kv.put('session_disk_snapshot:v1', { snapshotId: 'old-private' });
      ctx.storage.kv.put('session_disk_allocation:v1', { allocationId: 'old' });
      const reinstall = (fresh: SandboxControlV2) => installFakeProvider(fresh, test.adapter);
      const fresh = await restart(instance, ctx, reinstall);
      expect(ctx.storage.kv.get('session_disk_snapshot:v1')).toBeUndefined();
      expect(ctx.storage.kv.get('session_disk_allocation:v1')).toBeUndefined();
      await restart(fresh, ctx, reinstall);
    });
    expect((await test.sandbox.getAllocationState()).allocationId).toBe(state.allocationId);
    expect((await test.sandbox.getAllocationState()).kind).toBe('connected');
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('captures registered workspaces outside the old /workspace/app directory', async () => {
    const test = await setup({
      directory: '/workspace/snapshot-org/snapshot-user/worktrees/registered',
    });
    await test.checkpoint();
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('waits for actual repository launch confirmation before preparing an early hello', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    const held = Promise.withResolvers<ProviderLaunchResult>();
    test.controls.launch = () => held.promise;
    await test.session.send(prompt('m2'));
    await waitFor(() => expect(test.launchEnvs).toHaveLength(2));
    const launch = test.launchEnvs[1];
    const wrapper = await FakeWrapper.connect({
      sandboxId: test.registration.sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(wrapper);
    expect(
      await wrapper.hello({
        wrapperId: 'early',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        workspaceSnapshots: true,
      })
    ).toMatchObject({ type: 'welcome' });
    expect(await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary'], 30)).toBeNull();
    held.resolve({ startSource: 'repository' });
    const frame = await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary']);
    expect(frame?.type).toBe('session.prepare');
    expect(Boolean(frame && 'spec' in frame && frame.spec.workspaceSnapshot)).toBe(true);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('fails and stops an early hello when the snapshot start fails permanently', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    const held = Promise.withResolvers<ProviderLaunchResult>();
    test.controls.launch = () => held.promise;
    await test.session.send(prompt('m2'));
    await waitFor(() => expect(test.launchEnvs).toHaveLength(2));
    const launch = test.launchEnvs[1];
    const wrapper = await FakeWrapper.connect({
      sandboxId: test.registration.sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(wrapper);
    await wrapper.hello({
      wrapperId: 'early',
      allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
      workspaceSnapshots: true,
    });
    held.resolve({
      startSource: 'repository',
      snapshotFailed: true,
      snapshotFailureReason: 'expired',
    });
    await waitFor(async () => {
      const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
        readRoute(sandboxDb(ctx), test.sessionId)
      );
      expect(route).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    });
    expect(test.launchEnvs).toHaveLength(2);
    expect((await test.sandbox.getAllocationState()).kind).not.toBe('connected');
    expect(
      await test.sandbox.getWorkspaceSnapshotRecovery({ sessionId: test.sessionId })
    ).toMatchObject({ capturedAt: expect.any(Number) });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('waits for actual image launch confirmation before preparing an early hello', async () => {
    const test = await setup();
    const held = Promise.withResolvers<ProviderLaunchResult>();
    test.controls.launch = () => held.promise;
    await test.session.send(prompt('m1'));
    await waitFor(() => expect(test.launchEnvs).toHaveLength(1));
    const launch = test.launchEnvs[0];
    const wrapper = await FakeWrapper.connect({
      sandboxId: test.registration.sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(wrapper);
    expect(
      await wrapper.hello({
        wrapperId: 'early',
        allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        workspaceSnapshots: true,
      })
    ).toMatchObject({ type: 'welcome' });
    expect(await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary'], 30)).toBeNull();
    held.resolve({ startSource: 'image' });
    const frame = await wrapper.nextSkipping(['worktree.snapshot', 'worktree.summary']);
    expect(frame?.type).toBe('session.prepare');
    expect(Boolean(frame && 'spec' in frame && frame.spec.workspaceSnapshot)).toBe(false);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('restores the same cold session and passes only confirmed provenance', async () => {
    const test = await setup();
    const fields = vi.spyOn(logger, 'withFields');
    await test.checkpoint();
    const sourceAllocationId = (await test.sandbox.getAllocationState()).allocationId;
    await test.cold();
    await test.session.send(prompt('m2'));
    const { wrapper, frame } = await test.connect(1);
    expect(test.launchOptions[1]?.snapshot).toMatchObject({
      kind: 'workspace',
      provider: 'cloudflare-containers',
      snapshotId: 'session-snapshot',
      currentBaseImage: 'image:1',
    });
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toEqual({
      sourceAllocationId,
      workspaceId: test.workspaceId,
      directory: test.registration.spec.directory,
    });
    const restoredAllocationId = (await test.sandbox.getAllocationState()).allocationId;
    wrapper.send({
      type: 'session.restore_attempt',
      sessionId: test.sessionId,
      attempt: 1,
      durationMs: 54,
      downloadMs: 20,
      importMs: 30,
      outcome: 'restored',
      willRetry: false,
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    expect(fields.mock.calls.map(call => call[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_launch',
          reason: 'tracking_initialized',
          sessionId: test.sessionId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_captured',
          sessionId: test.sessionId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_selection',
          reason: 'selected',
          sessionId: test.sessionId,
          sourceAllocationId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_launch',
          reason: 'selected',
          sessionId: test.sessionId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_restore',
          reason: 'confirmed',
          workspaceId: test.workspaceId,
          sourceAllocationId,
        }),
        expect.objectContaining({
          diagnosticEvent: 'snapshot_restore_attempt_finished',
          stage: 'wrapper_restore',
          snapshotKind: 'session',
          sessionId: test.sessionId,
          allocationId: restoredAllocationId,
          attemptId: expect.any(String),
          durationMs: 54,
          downloadMs: 20,
          importMs: 30,
          outcome: 'restored',
          willRetry: false,
        }),
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_fenced',
          reason: 'prompt',
          sessionId: test.sessionId,
        }),
      ])
    );
    test.wrappers.forEach(wrapper => wrapper.close());
  });
});
