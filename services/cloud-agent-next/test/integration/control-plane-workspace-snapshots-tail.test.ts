import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { Hono } from 'hono';
import type { HonoContext } from '../../src/hono-context.js';
import type { Env } from '../../src/types.js';
import { registerStartupFailureRoute } from '../../src/sandbox-control/startup-failure.js';
import { expect, it, vi } from 'vitest';
import { logger } from '../../src/logger.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { ProviderStoppedError } from '../../src/sandbox-control/provider.js';
import { ProviderLifecycleError } from '../../src/sandbox-control/provider-failure.js';
import type { ProviderLaunchResult } from '../../src/sandbox-control/provider.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { readRoute } from '../../src/control-plane/sandbox/routes.js';
import { workspaceDiskSnapshots } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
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
});
