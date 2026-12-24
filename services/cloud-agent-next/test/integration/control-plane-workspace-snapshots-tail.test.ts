import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { Hono } from 'hono';
import type { HonoContext } from '../../src/hono-context.js';
import type { Env } from '../../src/types.js';
import { registerStartupFailureRoute } from '../../src/sandbox-control/startup-failure.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/logger.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { ProviderStoppedError } from '../../src/sandbox-control/provider.js';
import { ProviderLifecycleError } from '../../src/sandbox-control/provider-failure.js';
import type {
  ProviderLaunchOptions,
  ProviderLaunchResult,
} from '../../src/sandbox-control/provider.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotRaw,
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshotAllocation,
  selectWorkspaceSnapshot,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { readRoute } from '../../src/control-plane/sandbox/routes.js';
import { workspaceDiskSnapshots } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import { waitFor } from './wait-for.js';
import { sandboxDb, seedAllocation, restart } from './helpers/sandbox-control.js';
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

  it('keeps the tail and queued message through DO eviction, bootstrap failure and fresh allocation', async () => {
    const test = await setup({ confirmRestore: true });
    await test.checkpoint();
    const tail = await test.snapshot();
    await test.cold();
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      expect(test.launchEnvs).toHaveLength(2);
      expect((await test.sandbox.getAllocationState()).kind).toBe('starting');
    });
    const launched = test.launchEnvs[1];
    const allocationId = launched.CONTROL_PLANE_ALLOCATION_ID;
    const artifact = test.launchOptions[1]?.snapshot;
    const app = new Hono<HonoContext>();
    registerStartupFailureRoute(app);
    const report = () =>
      app.request(
        `/sandbox-control/${test.sandboxId}/startup-failure`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${launched.SANDBOX_CONTROL_CREDENTIAL}` },
          body: JSON.stringify({ allocationId, code: 'workspace_restore_unavailable' }),
        },
        env as unknown as Env
      );
    await evictAllDurableObjects();
    await test.installAdapter();
    const pending = await runInDurableObject(test.sandbox, (_instance, ctx) =>
      readWorkspaceSnapshotAllocation(sandboxDb(ctx))
    );
    expect(pending?.restore).toMatchObject({ confirmed: false, attempt: 1, selected: tail });
    expect((await report()).status).toBe(204);
    await waitFor(() => expect(test.launchEnvs).toHaveLength(3));
    expect(test.stoppedRefs).toContain(`mem_${allocationId}`);
    expect(test.launchEnvs[2].CONTROL_PLANE_ALLOCATION_ID).not.toBe(allocationId);
    expect(test.launchEnvs[2].SANDBOX_CONTROL_CREDENTIAL).not.toBe(
      launched.SANDBOX_CONTROL_CREDENTIAL
    );
    expect(test.launchOptions[2]?.snapshot).toEqual(artifact);
    expect((await report()).status).toBe(409);
    const { wrapper, frame } = await test.connect(2);
    expect(frame && 'spec' in frame && frame.spec.workspaceSnapshot).toMatchObject({
      sourceAllocationId: tail?.sourceAllocationId,
    });
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each([
    { options: {}, hello: {}, missing: 'workspace snapshots' },
    {
      options: { confirmRestore: true },
      hello: { workspaceSnapshots: true },
      missing: 'the restore confirmation',
    },
  ])('rejects a restoring wrapper whose hello lacks $missing', async ({ options, hello }) => {
    const test = await setup(options);
    await test.checkpoint();
    await test.cold();
    await test.session.send(prompt('m2'));
    await waitFor(() => expect(test.launchEnvs).toHaveLength(2));
    const launched = test.launchEnvs[1];
    const wrapper = await FakeWrapper.connect({
      sandboxId: test.sandboxId,
      credential: launched.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(wrapper);
    try {
      expect(
        await wrapper.hello({
          wrapperId: 'unconfirmed-wrapper',
          allocationId: launched.CONTROL_PLANE_ALLOCATION_ID,
          ...hello,
        })
      ).toEqual({ type: 'shutdown', reason: 'hello_rejected' });
      expect(await wrapper.waitForClose()).toBe(1008);
      expect((await test.sandbox.getAllocationState()).kind).not.toBe('connected');
      // The restore cannot go on without that wrapper, so the disk records why it failed.
      await waitFor(async () => {
        const disk = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          readWorkspaceSnapshotAllocation(sandboxDb(ctx))
        );
        expect(disk?.recovery).toMatchObject({
          allocationId: launched.CONTROL_PLANE_ALLOCATION_ID,
          reason: 'unsupported',
        });
      });
    } finally {
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  });

  it('retries an unconfirmed restore when provider admission finds that the first task stopped', async () => {
    const test = await setup({ confirmRestore: true });
    await test.checkpoint();
    await test.cold();
    await test.session.send(prompt('m2'));
    await waitFor(async () => {
      expect(test.launchEnvs).toHaveLength(2);
      expect((await test.sandbox.getAllocationState()).kind).toBe('starting');
    });
    const first = test.launchEnvs[1];
    const firstId = first.CONTROL_PLANE_ALLOCATION_ID;
    test.controls.validateWrapperAdmission = async ref => {
      if (ref === `mem_${firstId}`) throw new ProviderStoppedError();
    };
    const stale = await FakeWrapper.connect({
      sandboxId: test.sandboxId,
      credential: first.SANDBOX_CONTROL_CREDENTIAL,
    });
    test.wrappers.push(stale);
    try {
      expect(
        await stale.hello({
          wrapperId: 'stopped-wrapper',
          allocationId: firstId,
          workspaceSnapshots: true,
          snapshotRestoreConfirmed: true,
        })
      ).toBeNull();
      expect(await stale.waitForClose()).toBe(1008);
      await waitFor(() => expect(test.launchEnvs).toHaveLength(3));
      expect(test.stoppedRefs).toContain(`mem_${firstId}`);
      expect(test.launchEnvs[2].CONTROL_PLANE_ALLOCATION_ID).not.toBe(firstId);
      expect(test.launchEnvs[2].SANDBOX_CONTROL_CREDENTIAL).not.toBe(
        first.SANDBOX_CONTROL_CREDENTIAL
      );
      expect(test.launchOptions[2]?.snapshot).toEqual(test.launchOptions[1]?.snapshot);
      const { wrapper } = await test.connect(2);
      wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
      await test.messageState('m2', 'accepted');
    } finally {
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  });

  it('retries workspace restore preflight on the same intent before submission', async () => {
    const test = await setup({ confirmRestore: true });
    await test.checkpoint();
    await test.cold();
    const stopped = [...test.stoppedRefs];
    const original = test.controls.launch;
    test.controls.launch = async () => {
      test.controls.launch = original;
      return {
        startSource: 'repository',
        snapshotFailed: true,
        snapshotFailureReason: 'transient',
        snapshotPreflightFailed: true,
      };
    };
    await test.session.send(prompt('m2'));
    await waitFor(() => expect(test.launchEnvs).toHaveLength(3));
    expect(test.launchEnvs[2]).toEqual(test.launchEnvs[1]);
    expect(test.launchOptions[2]?.snapshot).toEqual(test.launchOptions[1]?.snapshot);
    expect(test.stoppedRefs).toEqual(stopped);
    const { wrapper } = await test.connect(2);
    wrapper.send({ type: 'session.ready', sessionId: test.sessionId });
    await test.messageState('m2', 'accepted');
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each(['launch', 'reconciliation'] as const)(
    'preserves a permanent provider error during workspace restore %s',
    async stage => {
      const failure = new ProviderLifecycleError('byoc_aws_forbidden');
      let rejectReconciliation = false;
      const test = await setup({
        confirmRestore: true,
        reconcileLaunch: async () => {
          if (rejectReconciliation) throw failure;
          return { startSource: 'repository' };
        },
      });
      await test.checkpoint();
      const tail = await test.snapshot();
      await test.cold();
      if (stage === 'launch') {
        test.controls.launch = async () => {
          throw failure;
        };
      }
      await test.session.send(prompt('m2'));
      if (stage === 'reconciliation') {
        await waitFor(async () => {
          expect((await test.sandbox.getAllocationState()).kind).toBe('starting');
        });
        rejectReconciliation = true;
        await test.alarm();
      }
      await waitFor(async () => {
        const route = await runInDurableObject(test.sandbox, (_instance, ctx) =>
          readRoute(sandboxDb(ctx), test.sessionId)
        );
        expect(route).toMatchObject({ state: 'failed', reason: 'byoc_aws_forbidden' });
        expect((await test.sandbox.getAllocationState()).kind).toBe('stopped');
      });
      expect(test.launchEnvs).toHaveLength(2);
      expect(test.stoppedRefs).toContain(`mem_${test.launchEnvs[1].CONTROL_PLANE_ALLOCATION_ID}`);
      expect(await test.snapshot()).toEqual(tail);
    }
  );

  it('restores a tail without sending any command fields', async () => {
    const test = await setup({ startCommands: ['serve'] });
    await test.checkpoint();
    await test.cold();
    await test.session.send(prompt('m2'));
    const { frame } = await test.connect(1);
    if (!frame || !('spec' in frame)) throw new Error('Missing prepare frame');
    expect(frame.spec.workspaceSnapshot).toMatchObject({ workspaceId: test.workspaceId });
    expect(frame.spec).not.toHaveProperty('startCommands');
    expect(frame.spec).not.toHaveProperty('setupCommands');
    expect(frame.spec).not.toHaveProperty('environmentSetupCommandCount');
    expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it('gives an environment-less session disk restore the repository startup budget', async () => {
    const test = await setup();
    await test.checkpoint();
    await test.cold();
    const held = Promise.withResolvers<ProviderLaunchResult>();
    test.controls.launch = () => held.promise;
    await test.session.send(prompt('m2'));
    await waitFor(() => expect(test.launchOptions).toHaveLength(2));
    const state = await test.sandbox.getAllocationState();
    const budget = (state.createDeadlineAt ?? 0) - Date.now();
    held.resolve({ startSource: 'repository' });
    await test.connect(1);
    expect(budget).toBeGreaterThan(DEADLINE_MS.repositoryStartup - 10_000);
    expect(budget).toBeLessThanOrEqual(DEADLINE_MS.repositoryStartup);
    test.wrappers.forEach(wrapper => wrapper.close());
  });

  it.each([
    { key: 'workspaceId', reason: 'ownership_mismatch' },
    { key: 'directory', reason: 'ownership_mismatch' },
    { key: 'sandboxId', reason: 'ownership_mismatch' },
    { key: 'userId', reason: 'ownership_mismatch' },
    { key: 'orgId', reason: 'ownership_mismatch' },
    { key: 'runtimeIdentity', reason: 'runtime_mismatch' },
  ] as const)(
    'fails a checkpoint with mismatched %s without restoring or deleting it',
    async ({ key, reason }) => {
      const test = await setup();
      const fields = vi.spyOn(logger, 'withFields');
      await test.checkpoint();
      await test.cold();
      await runInDurableObject(test.sandbox, (_instance, ctx) => {
        const snapshot = readWorkspaceSnapshot(sandboxDb(ctx), test.workspaceId);
        sandboxDb(ctx)
          .update(workspaceDiskSnapshots)
          .set({
            data: {
              ...snapshot,
              [key]: key === 'workspaceId' ? `worktree_${crypto.randomUUID()}` : 'foreign',
            },
          })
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
      expect(await test.snapshot()).toMatchObject({ snapshotId: 'session-snapshot' });
      expect(fields.mock.calls.map(call => call[0])).toContainEqual(
        expect.objectContaining({
          diagnosticEvent: 'workspace_snapshot_launch',
          reason,
          sessionId: test.sessionId,
        })
      );
      const recovery = await test.sandbox.getWorkspaceSnapshotRecovery({
        sessionId: test.sessionId,
      });
      expect(recovery).toEqual({
        capturedAt: reason === 'ownership_mismatch' ? null : expect.any(Number),
      });
      await test.sandbox.removeWorkspaceSnapshot({ sessionId: test.sessionId });
      expect(await test.snapshot()).toBeUndefined();
      test.wrappers.forEach(wrapper => wrapper.close());
    }
  );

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
