import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { expect, it } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { loadWorktreeDeletionJournal } from '../../src/control-plane/sandbox/worktree-deletion.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshot,
  writeWorkspaceSnapshotAllocation,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { parseControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import { type ProviderCreateIntent } from '../../src/sandbox-control/provider.js';
import {
  routes as routesTable,
  workspaceArtifactOrphans,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { createFakeCredentialBroker, installFakeSandboxEnv } from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { waitFor } from './wait-for.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
import {
  alarmAt,
  defaultTimers,
  readWorkspaceDeletionRetry,
  seedAllocation,
} from './helpers/sandbox-control.js';
import { installFakeProvider, setComputeAdmission, setTimers } from './helpers/sandbox-seams.js';
import {
  DIRECTORY,
  SANDBOX_ID,
  USER_ID,
  WORKSPACE_ID,
  admitted,
  adoptedStub,
  connect,
  kilo2ReleaseDescriptor,
  prepareSpec,
  prepareToReady,
  trackWrapper,
} from './sandbox-v1-workspace.helpers.js';

describe('sandbox v1 lifecycle and eviction (part 2)', () => {
  it.each(['explicit', 'idle'] as const)(
    'ends open terminals before a %s stop captures the durable disk',
    async kind => {
      const idleTimeoutMs = 1_800_000;
      const { stub, provider } = await adoptedStub({ idleTimeoutMs });
      const actions: string[] = [];
      Object.assign(provider.adapter, {
        workspaceSnapshots: {
          provider: 'cloudflare-containers',
          compatibleBase: async () => ({ currentBaseImage: 'image-test' }),
          capture: async () => {
            actions.push('capture');
            return {
              status: 'stored',
              snapshotId: 'fixture-terminal-snapshot',
              capturedAt: Date.now(),
              baseImage: 'image-test',
              durationMs: 1,
            };
          },
        },
        stop: async () => {
          actions.push('stop');
          return 'terminal';
        },
      });
      const { wrapper } = await prepareToReady(
        stub,
        provider,
        'wr_terminal_stop',
        true,
        prepareSpec,
        undefined,
        { sandboxTerminals: true }
      );
      // An open terminal with no input or output: the wrapper fences capture but is not active.
      wrapper.send({ type: 'heartbeat', active: false, degraded: false, workspaceBusy: true });
      await waitFor(async () =>
        runInDurableObject(stub, (_instance, state) => {
          const disk = readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }));
          expect(disk).toMatchObject({ prepared: true });
          expect(disk?.idleConnectionId).toBeUndefined();
        })
      );
      const ignored = ['heartbeat_ack', 'sandbox.process.credit'] as const;
      let explicit: Promise<{ stopRequested: boolean }> | undefined;
      if (kind === 'explicit') {
        explicit = stub.stopWorkspaceSandbox();
      } else {
        const idle = await stub.getAllocationState();
        await runInDurableObject(stub, (_instance, ctx) => {
          seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs - 5000 });
        });
        await alarmAt(stub);
      }
      const close = await wrapper.nextSkipping(ignored);
      expect(close).toMatchObject({ type: 'sandbox.terminal.close_all' });
      expect(actions).toEqual([]);
      if (close?.type !== 'sandbox.terminal.close_all') throw new Error('expected close_all');
      wrapper.send({ type: 'sandbox.result', requestId: close.requestId, ok: true, result: {} });
      wrapper.heartbeat(false, false, []);
      await waitFor(() => expect(actions).toEqual(['capture', 'stop']));
      if (explicit !== undefined) {
        await expect(explicit).resolves.toMatchObject({ stopRequested: true });
      }
      await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
      wrapper.close();
    }
  );

  it.each(['explicit', 'idle'] as const)(
    'ends terminals before an ephemeral %s stop releases compute',
    async kind => {
      const idleTimeoutMs = 1_800_000;
      const { stub, provider } = await adoptedStub({ idleTimeoutMs });
      const actions: string[] = [];
      const stop = provider.adapter.stop.bind(provider.adapter);
      provider.adapter.stop = async (...args) => {
        actions.push('provider_stop');
        return stop(...args);
      };
      const { wrapper } = await prepareToReady(
        stub,
        provider,
        'wr_ephemeral_terminal_stop',
        false,
        prepareSpec,
        undefined,
        { sandboxTerminals: true }
      );
      wrapper.heartbeat(false, false, []);
      const ignored = ['heartbeat_ack', 'sandbox.process.credit'] as const;
      let explicit: Promise<{ stopRequested: boolean }> | undefined;
      if (kind === 'explicit') {
        explicit = stub.stopWorkspaceSandbox();
      } else {
        const idle = await stub.getAllocationState();
        await runInDurableObject(stub, (_instance, ctx) => {
          seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs - 5000 });
        });
        await runInDurableObject(stub, instance => instance.alarm());
      }
      const close = await wrapper.nextSkipping(ignored);
      expect(close).toMatchObject({ type: 'sandbox.terminal.close_all' });
      if (close?.type !== 'sandbox.terminal.close_all') throw new Error('expected close_all');
      // The provider stop waits for the wrapper to finish ending every shell and delivering the exit.
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(actions).toEqual([]);
      wrapper.send({ type: 'sandbox.result', requestId: close.requestId, ok: true, result: {} });
      if (explicit !== undefined) {
        await expect(explicit).resolves.toMatchObject({ stopRequested: true });
      }
      await waitFor(() => expect(actions).toEqual(['provider_stop']));
      await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
      wrapper.close();
    }
  );

  it('does not commit an ephemeral stop when the wrapper reconnects while terminals close', async () => {
    const { stub, provider } = await adoptedStub();
    let providerStops = 0;
    provider.adapter.stop = async () => {
      providerStops += 1;
      return 'terminal';
    };
    const { wrapper, allocationId } = await prepareToReady(
      stub,
      provider,
      'wr_ephemeral_terminal_reconnect',
      false,
      prepareSpec,
      undefined,
      { sandboxTerminals: true }
    );
    wrapper.heartbeat(false, false, []);
    const ignored = ['heartbeat_ack', 'sandbox.process.credit'] as const;
    const explicit = stub.stopWorkspaceSandbox();
    const close = await wrapper.nextSkipping(ignored);
    expect(close).toMatchObject({ type: 'sandbox.terminal.close_all' });

    const reconnect = trackWrapper(
      await FakeWrapper.connect({
        sandboxId: SANDBOX_ID,
        credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
      })
    );
    await reconnect.hello({
      wrapperId: 'wr_ephemeral_terminal_reconnect_new',
      allocationId,
      sandboxV1: true,
      sandboxTerminals: true,
    });

    await expect(explicit).resolves.toMatchObject({
      stopRequested: false,
      error: { code: 'capture_failed' },
    });
    expect(providerStops).toBe(0);
    expect((await stub.getAllocationState()).kind).toBe('connected');
    wrapper.close();
    reconnect.close();
  });

  it.each(['explicit', 'idle'] as const)(
    'keeps the delete tombstone and cleanup retry while an ephemeral %s terminal stop waits',
    async kind => {
      const idleTimeoutMs = 1_800_000;
      const { stub, provider } = await adoptedStub({ idleTimeoutMs });
      let stopResult: 'retryable' | 'terminal' = 'retryable';
      provider.adapter.stop = async () => stopResult;
      const { wrapper } = await prepareToReady(
        stub,
        provider,
        'wr_ephemeral_terminal_delete',
        false,
        prepareSpec,
        undefined,
        { sandboxTerminals: true }
      );
      wrapper.heartbeat(false, false, []);
      const ignored = ['heartbeat_ack', 'sandbox.process.credit'] as const;
      let explicit: Promise<{ stopRequested: boolean }> | undefined;
      if (kind === 'explicit') {
        explicit = stub.stopWorkspaceSandbox();
      } else {
        const idle = await stub.getAllocationState();
        await runInDurableObject(stub, (_instance, ctx) => {
          seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs - 5000 });
        });
        await runInDurableObject(stub, instance => instance.alarm());
      }
      const close = await wrapper.nextSkipping(ignored);
      expect(close).toMatchObject({ type: 'sandbox.terminal.close_all' });
      if (close?.type !== 'sandbox.terminal.close_all') throw new Error('expected close_all');

      await expect(
        stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
      ).resolves.toEqual({ deleted: true, cleanup: 'pending' });
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
      // An idle stop seeded old activity; once the tombstone is written, the allocation's
      // fallback idle candidate is already due, so the runtime delivers that alarm at once and
      // the handler re-arms the deletion retry. Wait for that exact retry alarm.
      const waitForRetryAlarm = () =>
        waitFor(async () => {
          const { alarm, retryAt } = await runInDurableObject(stub, async (_instance, state) => ({
            alarm: await state.storage.getAlarm(),
            retryAt: readWorkspaceDeletionRetry(state),
          }));
          expect(retryAt).toBeDefined();
          expect(alarm).toBe(retryAt);
          expect(alarm!).toBeGreaterThan(Date.now());
        });
      await waitForRetryAlarm();

      wrapper.send({ type: 'sandbox.result', requestId: close.requestId, ok: true, result: {} });
      if (explicit !== undefined) {
        await expect(explicit).resolves.toMatchObject({ stopRequested: false });
      } else {
        await stub.stopWorkspaceSandbox();
      }
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
      await waitForRetryAlarm();

      stopResult = 'terminal';
      await alarmAt(stub);
      await waitFor(async () => {
        const journal = await runInDurableObject(stub, (_instance, state) =>
          loadWorktreeDeletionJournal(state.storage, WORKSPACE_ID)
        );
        expect(journal).toMatchObject({ resourcesCleaned: true, destroyed: true });
      });
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
      wrapper.close();
    }
  );

  it('captures before Stop and restores the saved disk on Wake despite a failed chat route', async () => {
    const idleTimeoutMs = 1_800_000;
    const { stub, provider } = await adoptedStub({ idleTimeoutMs });
    let duringCapture: (() => Promise<void>) | undefined;
    let stops = 0;
    let captures = 0;
    let succeed = false;
    Object.assign(provider.adapter, {
      environmentSnapshots: { provider: 'cloudflare-containers', phase: 'launch' },
      workspaceSnapshots: {
        provider: 'cloudflare-containers',
        compatibleBase: async () => ({ currentBaseImage: 'image-test' }),
        capture: async (_ref: string, request: { isCurrent(): Promise<boolean> }) => {
          captures += 1;
          if (!succeed) return { status: 'failed', reason: 'provider_unavailable' };
          await duringCapture?.();
          expect(await request.isCurrent()).toBe(true);
          return {
            status: 'stored',
            snapshotId: 'fixture-snapshot',
            capturedAt: Date.now(),
            baseImage: 'image-test',
            durationMs: 1,
          };
        },
      },
      stop: async () => {
        stops += 1;
        return 'terminal';
      },
    });
    const { wrapper, allocationId } = await prepareToReady(stub, provider, 'wr_durable', true);
    wrapper.heartbeat(false, false, []);
    await waitFor(async () =>
      runInDurableObject(stub, async (_instance, state) => {
        const disk = readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }));
        expect(disk).toMatchObject({ allocationId, prepared: true });
        expect(disk?.idleConnectionId).toBeTruthy();
      })
    );
    // Exercise the allocation alarm with the actual persisted idle deadline.
    const idle = await stub.getAllocationState();
    await runInDurableObject(stub, (_instance, ctx) => {
      seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs + 5000 });
    });
    await alarmAt(stub);
    expect(captures).toBe(0);
    await runInDurableObject(stub, (_instance, ctx) => {
      seedAllocation(ctx, { ...idle, lastActivityAt: Date.now() - idleTimeoutMs - 5000 });
    });
    // The idle stop captures first; the failed capture keeps the sandbox.
    await alarmAt(stub);
    expect(captures).toBeGreaterThan(0);
    expect(stops).toBe(0);
    await runInDurableObject(stub, async instance => {
      await expect(instance.stopWorkspaceSandbox()).resolves.toMatchObject({
        stopRequested: false,
        error: { code: 'capture_failed', retryable: true },
      });
      expect((await instance.getAllocationState()).kind).toBe('connected');
      expect(stops).toBe(0);
      succeed = true;
      duringCapture = async () => {
        await expect(
          instance.writeWorkspaceFile('during-capture', Buffer.from('data'))
        ).resolves.toMatchObject({
          ok: false,
          error: { code: 'workspace_stopping' },
        });
        expect((await instance.getAllocationState()).kind).toBe('connected');
        expect(stops).toBe(0);
      };
      await expect(instance.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    });
    await waitFor(() => expect(stops).toBe(1));
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toMatchObject({
        sourceAllocationId: allocationId,
        snapshotId: 'fixture-snapshot',
      });
      db.insert(routesTable)
        .values({
          session_id: 'chat-failed',
          spec: JSON.stringify({
            sessionId: 'chat-failed',
            kiloSessionId: 'chat-failed',
            directory: DIRECTORY,
            attemptId: 'fixture-failed',
          }),
          state: 'failed',
          attempt_id: 'fixture-failed',
          attempt_deadline_at: 0,
          reason: 'agent_restarted',
          updated_at: Date.now(),
        })
        .run();
    });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    wrapper.close();
    const wakeAt = Date.now();
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const next = await connect(provider, 1);
    expect(provider.launchOptions).toHaveLength(2);
    expect(provider.launchOptions[1]?.deadlineAt).toBeGreaterThanOrEqual(
      wakeAt + DEADLINE_MS.repositoryStartup
    );
    expect(provider.launchOptions[1]?.snapshot).toMatchObject({ snapshotId: 'fixture-snapshot' });
    await next.wrapper.hello({
      wrapperId: 'wr_restored',
      allocationId: next.allocationId,
      sandboxV1: true,
      workspaceSnapshots: true,
    });
    const prepare = await next.wrapper.nextSkipping([
      'heartbeat_ack',
      'sandbox.process.credit',
      'session.release',
    ]);
    expect(prepare).toMatchObject({
      type: 'sandbox.prepare',
      spec: {
        workspaceSnapshot: {
          workspaceId: WORKSPACE_ID,
          directory: DIRECTORY,
          sourceAllocationId: allocationId,
        },
      },
    });
    next.wrapper.close();
  });

  it('retries a verification timeout across eviction and wakes the verified retained root', async () => {
    const { stub, provider } = await adoptedStub();
    let retained = false;
    const verify: string[] = [];
    const retainedStops: string[] = [];
    let otherStops = 0;
    Object.assign(provider.adapter, {
      create: async (intent: ProviderCreateIntent) => ({
        providerRef: retained ? retainedStops[0]! : `mem_${intent.intentId}`,
      }),
      retainedWorkspace: {
        available: async (ref?: string) => retained && ref === retainedStops[0],
        verifyCurrentDisk: async (ref: string) => {
          verify.push(ref);
          if (verify.length === 1) return new Promise<boolean>(() => {});
          return true;
        },
        stopVerified: async (ref: string) => {
          retainedStops.push(ref);
          retained = true;
          return 'terminal';
        },
      },
      stop: async () => {
        otherStops++;
        return 'terminal';
      },
    });
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    const disconnected = await stub.getAllocationState();
    const reattachProvider = async (instance: SandboxControlV2) => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
        RUNTIME_RELEASE_DESCRIPTOR_KILO2: kilo2ReleaseDescriptor(),
      });
      installFakeProvider(instance, provider.adapter);
      setComputeAdmission(instance, admitted);
      setTimers(instance, { providerStopAttemptMs: 100, providerStopLadderMs: [60_000] });
    };
    await evictDurableObject(stub);
    const reconnectMs = defaultTimers().reconnectMs;
    const expired = await runInDurableObject(stub, async (instance, state) => {
      await reattachProvider(instance);
      const current = await instance.getAllocationState();
      expect(current.lastFrameAt).toBe(disconnected.lastFrameAt);
      // The stored alarm fires no later than the reconnect deadline.
      expect(await state.storage.getAlarm()).toBeLessThanOrEqual(
        current.lastFrameAt! + reconnectMs
      );
      return current;
    });
    await alarmAt(stub, expired.lastFrameAt! + reconnectMs - 1);
    expect(verify).toEqual([]);
    const lastFrameAt = Date.now() - reconnectMs;
    await runInDurableObject(stub, (_instance, state) => {
      seedAllocation(state, { ...expired, lastFrameAt });
    });
    await alarmAt(stub);
    const afterTimeout = await stub.getAllocationState();
    expect(afterTimeout.lastFrameAt).toBe(lastFrameAt);
    expect(verify).toEqual([disconnected.providerRef]);
    expect(retainedStops).toEqual([]);
    const retryAt = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.kv.get<{ nextAt: number }>('control_plane_workspace_reconnect_retry')!.nextAt
    );
    expect(retryAt).toBeGreaterThan(Date.now());
    // The handler arms the retry.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBe(retryAt);
    });
    expect(verify).toEqual([disconnected.providerRef]);
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'disk_recovery_pending' },
    });
    expect(provider.launchEnvs).toHaveLength(1);
    await evictDurableObject(stub);
    await runInDurableObject(stub, async (instance, state) => {
      await reattachProvider(instance);
      expect(await state.storage.getAlarm()).toBe(retryAt);
    });
    await alarmAt(stub, retryAt - 1);
    expect(verify).toEqual([disconnected.providerRef]);
    expect(retainedStops).toEqual([]);
    await alarmAt(stub, retryAt);
    expect(retainedStops).toEqual([disconnected.providerRef]);
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    expect(verify).toEqual([disconnected.providerRef, disconnected.providerRef]);
    expect(retainedStops).toEqual([disconnected.providerRef]);
    expect(otherStops).toBe(0);
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const resumed = await connect(provider, 1);
    await resumed.wrapper.hello({
      wrapperId: 'wr_retained',
      allocationId: resumed.allocationId,
      sandboxV1: true,
      workspaceSnapshots: true,
    });
    expect(
      await resumed.wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    ).toMatchObject({
      type: 'sandbox.prepare',
      spec: {
        workspaceSnapshot: {
          workspaceId: WORKSPACE_ID,
          sourceAllocationId: allocationId,
          directory: DIRECTORY,
        },
      },
    });
    expect((await stub.getAllocationState()).providerRef).toBe(disconnected.providerRef);
    resumed.wrapper.close();
  });

  it('explicit Stop resumes only the recorded EC2 stop after the stop ladder is exhausted', async () => {
    const { stub, provider } = await adoptedStub();
    const verify: string[] = [];
    const verifiedStops: string[] = [];
    const genericStops: Array<string | null> = [];
    let confirm = false;
    Object.assign(provider.adapter, {
      retainedWorkspace: {
        available: async () => false,
        target: async () => ({
          generation: 'retained-generation-fixture',
          allocationId: 'cccccccc-dddd-4eee-8fff-000000000000',
          retained: true,
        }),
        verifyCurrentDisk: async (ref: string) => {
          verify.push(ref);
          return true;
        },
        stopVerified: async (ref: string) => {
          verifiedStops.push(ref);
          return confirm ? 'terminal' : 'retryable';
        },
      },
      stop: async (ref: string | null) => {
        genericStops.push(ref);
        return 'terminal';
      },
    });
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    const { providerRef } = await stub.getAllocationState();
    const reconnectMs = defaultTimers().reconnectMs;
    await runInDurableObject(stub, async (instance, ctx) => {
      setTimers(instance, { providerStopLadderMs: [] });
      const state = await instance.getAllocationState();
      seedAllocation(ctx, { ...state, lastFrameAt: Date.now() - reconnectMs });
    });
    await alarmAt(stub);
    await waitFor(async () =>
      expect(await stub.getAllocationState()).toMatchObject({
        kind: 'stopped',
        unconfirmedProviderRef: providerRef,
      })
    );
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'disk_recovery_pending' },
    });
    expect(provider.launchEnvs).toHaveLength(1);
    const verifiedDisk = await runInDurableObject(stub, async (_instance, state) => {
      expect(
        await state.storage.get<{ retainedDisk?: unknown }>('control_plane_workspace_stop')
      ).toMatchObject({ retainedDisk: { providerRef, allocationId } });
      // A physical provider ref can also be used by a newer allocation.
      const db = drizzle(state.storage, { logger: false });
      const disk = readWorkspaceSnapshotAllocation(db)!;
      writeWorkspaceSnapshotAllocation(db, { ...disk, allocationId: 'newer-allocation' });
      return disk;
    });
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({
      stopRequested: false,
      error: { code: 'capture_failed', retryable: true },
    });
    expect(verifiedStops).toEqual([providerRef]);
    expect(genericStops).toEqual([]);
    await runInDurableObject(stub, async (_instance, state) => {
      writeWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }), verifiedDisk);
    });
    confirm = true;
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () =>
      expect(await stub.getAllocationState()).toMatchObject({
        kind: 'stopped',
        unconfirmedProviderRef: null,
      })
    );
    expect(verify).toEqual([providerRef]);
    expect(verifiedStops).toEqual([providerRef, providerRef]);
    expect(genericStops).toEqual([]);
    expect(provider.launchEnvs).toHaveLength(1);
  });

  it.each([
    'missing',
    'stale',
    'older-managed',
    'current-managed',
    'exhausted-verification',
    'reconnect',
    'changed-allocation',
    'reconnect-during-transient-failure',
    'changed-allocation-during-transient-failure',
  ] as const)('fences reconnect expiry stop with %s disk proof', async mode => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const managed = mode === 'older-managed' || mode === 'current-managed';
    const safe = mode === 'current-managed';
    const reconnected = mode.startsWith('reconnect');
    const replaced = mode.startsWith('changed-allocation');
    const exhausted = mode === 'exhausted-verification';
    const stopCalls: string[] = [];
    let checks = 0;
    const stop = async () => {
      stopCalls.push('stop');
      return 'terminal';
    };
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    const reconnectMs = defaultTimers().reconnectMs;
    const retryKey = 'control_plane_workspace_reconnect_retry';
    const { descriptor, expired } = await runInDurableObject(stub, async (instance, state) => {
      if (exhausted) {
        setTimers(instance, { providerStopLadderMs: [60_000] });
      }
      const db = drizzle(state.storage, { logger: false });
      const disk = readWorkspaceSnapshotAllocation(db)!;
      const descriptor = {
        sandboxId: SANDBOX_ID,
        workspaceId: WORKSPACE_ID,
        directory: DIRECTORY,
        userId: USER_ID,
        provider: 'cloudflare-containers' as const,
        snapshotId: 'saved-snapshot',
        sourceAllocationId: safe ? allocationId : 'older-allocation',
        baseImage: 'base-image',
        runtimeIdentity: disk.runtimeIdentity,
        capturedAt: Math.max(Date.now(), disk.lastMutationAt + 1),
        captureId: crypto.randomUUID(),
      };
      writeWorkspaceSnapshot(db, descriptor);
      writeWorkspaceSnapshotAllocation(db, { ...disk, captureId: descriptor.captureId });
      Object.assign(provider.adapter, { stop });
      if (managed)
        Object.assign(provider.adapter, {
          workspaceSnapshots: { provider: 'cloudflare-containers' },
        });
      else
        Object.assign(provider.adapter, {
          retainedWorkspace: {
            available: async () => false,
            target: async () => ({
              generation: 'retained-generation-fixture',
              allocationId: 'cccccccc-dddd-4eee-8fff-000000000000',
              retained: true,
            }),
            stopVerified: stop,
            verifyCurrentDisk: async () => {
              checks++;
              if (mode === 'missing') return false;
              if (mode === 'stale') throw new Error('Root no longer matches the allocation');
              if (exhausted) throw new AwsRequestError(503, 'ServiceUnavailable');
              // Model a newer authenticated connection or allocation arriving during the provider
              // read, after the work already on the serial queue.
              await instance.getWrapperId();
              const current = await instance.getAllocationState();
              seedAllocation(
                state,
                reconnected
                  ? {
                      ...current,
                      kind: 'connected',
                      connectionId: 'connection-fixture',
                      // A connection that just said hello. An old frame time would let the
                      // runtime's next alarm close it as silent and verify the disk again.
                      lastFrameAt: Date.now(),
                    }
                  : {
                      ...current,
                      allocationId: 'new-allocation-fixture',
                      lastFrameAt: Date.now(),
                    }
              );
              if (mode.endsWith('transient-failure'))
                throw new AwsRequestError(503, 'ServiceUnavailable');
              return true;
            },
          },
        });
      const current = await instance.getAllocationState();
      const expired = { ...current, lastFrameAt: Date.now() - reconnectMs };
      seedAllocation(state, expired);
      return { descriptor, expired };
    });
    await alarmAt(stub);
    const retryOf = () =>
      runInDurableObject(stub, (_instance, state) =>
        state.storage.kv.get<{ nextAt: number; lastFrameAt: number; retries: number }>(retryKey)
      );
    let exhaustedRetryAt: number | undefined;
    if (exhausted) {
      expect(checks).toBe(1);
      exhaustedRetryAt = (await retryOf())!.nextAt;
      expect(exhaustedRetryAt).toBeGreaterThan(expired.lastFrameAt! + reconnectMs);
      await alarmAt(stub, exhaustedRetryAt);
    }
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        readWorkspaceSnapshot(drizzle(state.storage, { logger: false }), WORKSPACE_ID)
      ).toEqual(descriptor);
    });
    const held = !safe && !reconnected && !replaced;
    if (!safe) {
      const latest = await stub.getAllocationState();
      const retry = await retryOf();
      if (held) {
        // A failed reconnect verification keeps its deadline and retries without spinning.
        expect(retry).toMatchObject({
          lastFrameAt: expired.lastFrameAt,
          retries: exhausted ? 2 : 1,
        });
        expect(retry!.nextAt).toBeGreaterThan(
          exhausted ? exhaustedRetryAt! : expired.lastFrameAt! + reconnectMs
        );
        expect(latest.allocationId).toBe(allocationId);
        expect(latest.lastFrameAt).toBe(expired.lastFrameAt);
        const checksBefore = checks;
        // The next alarm before the retry time starts no second stop.
        await alarmAt(stub);
        expect(checks).toBe(checksBefore);
      } else {
        // A reconnect or replacement leaves no verification retry behind.
        expect(retry).toBeUndefined();
        if (reconnected) expect(latest.connectionId).toBe('connection-fixture');
        else expect(latest.allocationId).not.toBe(allocationId);
      }
    }
    expect(checks).toBe(managed ? 0 : exhausted ? 2 : 1);
    if (safe) {
      await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
      expect(stopCalls).toEqual(['stop']);
    } else {
      expect(stopCalls).toEqual([]);
    }
    if (!reconnected && !safe)
      await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
        preparing: false,
        error: { code: 'disk_recovery_pending', retryable: true },
      });
    expect(provider.launchEnvs).toHaveLength(1);
    // The fixture connection has no socket to close, so end it as a close would.
    if (reconnected) {
      await runInDurableObject(stub, async (instance, state) =>
        seedAllocation(state, { ...(await instance.getAllocationState()), kind: 'disconnected' })
      );
    }
  });

  it.each([true, false])(
    'connected failed preparation requires retained root proof (%s)',
    async proof => {
      const { stub, provider } = await adoptedStub({
        mode: 'repository',
        repositories: [{ fullName: 'o/r' }],
      });
      const calls: string[] = [];
      let retainedRef: string | undefined;
      Object.assign(provider.adapter, {
        workspaceSnapshots: { provider: 'aws-ec2' },
        create: async (intent: ProviderCreateIntent) => ({
          providerRef: retainedRef ?? `mem_${intent.intentId}`,
        }),
        retainedWorkspace: {
          available: async (ref?: string) => ref !== undefined && retainedRef === ref,
          target: async () => ({
            generation: 'retained-generation-fixture',
            allocationId: 'cccccccc-dddd-4eee-8fff-000000000000',
            retained: true,
          }),
          verifyCurrentDisk: async () => {
            calls.push('verify');
            return proof;
          },
          stopVerified: async (ref: string) => {
            calls.push('retain');
            retainedRef = ref;
            return 'terminal';
          },
        },
        stop: async () => {
          calls.push('retire');
          return 'terminal';
        },
      });
      await stub.prepareWorkspaceSandbox({
        spec: { ...prepareSpec, mode: 'repository', git: { url: 'https://github.com/o/r' } },
        credentials: { sessionId: prepareSpec.sessionId, git: { token: 'initial-git-fixture' } },
      });
      const { wrapper, allocationId } = await connect(provider);
      await wrapper.hello({ wrapperId: 'wr_failed', allocationId, sandboxV1: true });
      const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (prepare?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
      wrapper.send({
        type: 'sandbox.result',
        requestId: prepare.requestId,
        ok: false,
        error: { code: 'setup_failed', message: 'Fixture setup failed', retryable: true },
      });
      await waitFor(async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.lastError).toBe('setup_failed')
      );
      expect((await stub.getAllocationState()).kind).toBe('connected');
      const stopped = await stub.stopWorkspaceSandbox();
      expect(stopped.stopRequested).toBe(proof);
      if (proof) {
        await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
        expect(calls).toEqual(['verify', 'retain']);
        await runInDurableObject(stub, async (_instance, state) => {
          const db = drizzle(state.storage, { logger: false });
          const disk = readWorkspaceSnapshotAllocation(db)!;
          writeWorkspaceSnapshot(db, {
            ...disk.owner,
            provider: 'aws-ec2',
            snapshotId: 'older-image-fixture',
            sourceAllocationId: 'older-allocation',
            baseImage: 'fixture-base',
            runtimeIdentity: disk.runtimeIdentity,
            capturedAt: Date.now(),
          });
        });
        // The sandbox issues the clone credential itself, so the wake needs none from the caller.
        await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
        const resumed = await connect(provider, 1);
        await resumed.wrapper.hello({
          wrapperId: 'wr_wake_failed',
          allocationId: resumed.allocationId,
          sandboxV1: true,
        });
        const retry = await resumed.wrapper.nextSkipping([
          'heartbeat_ack',
          'sandbox.process.credit',
        ]);
        if (retry?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
        expect(retry.spec).toMatchObject({
          retainedAllocationId: allocationId,
          directory: DIRECTORY,
        });
        expect(retry.spec).not.toHaveProperty('workspaceSnapshot');
        expect(JSON.stringify(retry)).not.toContain('initial-git-fixture');
        expect(parseControlPlaneCredential(retry.credentials?.git?.token ?? '')).toMatchObject({
          sandboxId: SANDBOX_ID,
          purpose: 'github',
        });
        expect(provider.launchOptions[1]).not.toHaveProperty('snapshot');
        expect((await stub.getAllocationState()).providerRef).toBe(retainedRef);
        resumed.wrapper.close();
      } else {
        expect(stopped.error).toMatchObject({ code: 'capture_failed', retryable: true });
        expect((await stub.getAllocationState()).kind).toBe('connected');
        expect(calls).toEqual(['verify']);
      }
      wrapper.close();
    }
  );

  it('rejects a delete from another owner before disabling the workspace', async () => {
    const { stub } = await adoptedStub();
    const error = await stub
      .deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: 'user-other' })
      .catch(caught => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).not.toBe('deleted');
    // The correct owner can still delete, and a repeat is accepted so an
    // interrupted cleanup is retryable rather than rejected by the tombstone.
    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toMatchObject({ deleted: true });
    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toMatchObject({ deleted: true });
  });

  it('deletes a workspace with a spilled exec replay receipt', async () => {
    const { stub } = await adoptedStub();
    const objectKey = await stub.queueV1ReplayArtifactExpiry({
      worktreeId: WORKSPACE_ID,
      rowId: crypto.randomUUID(),
      claimToken: crypto.randomUUID(),
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    });
    // An underscore in the workspace ID is literal, and a neighboring prefix must keep its TTL.
    const differentKey = objectKey.replace('worktree_', 'worktree-');
    const later = Date.now() + 60 * 60 * 1000;
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .insert(workspaceArtifactOrphans)
        .values({ object_key: differentKey, queued_at: later });
    });

    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toEqual({ deleted: true, cleanup: 'complete' });

    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const rows = await db.select().from(workspaceArtifactOrphans);
      const queuedAt = new Map(rows.map(row => [row.object_key, row.queued_at]));
      expect(queuedAt.get(objectKey)).toBeLessThanOrEqual(Date.now());
      expect(queuedAt.get(differentKey)).toBe(later);
    });
  });

  it('stops, wakes and deletes a zero-chat workspace', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const connected = await stub.getWorkspaceSandboxStatus();
    expect(connected.runtime.sandbox.provider).not.toBe('Unknown');
    const stopped = await stub.stopWorkspaceSandbox();
    expect(stopped.stopRequested).toBe(true);
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('stopped');
    });
    wrapper.close();

    const woken = await stub.wakeWorkspaceSandbox({});
    expect(woken.preparing).toBe(true);
    await waitFor(() => expect(provider.launchEnvs.length).toBeGreaterThanOrEqual(2));
    const { wrapper: next, allocationId } = await connect(provider, 1);
    await next.hello({ wrapperId: 'wr_wake', allocationId, sandboxV1: true });
    const prepare = await next.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected prepare after wake');
    next.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'same', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });

    const deleted = await stub.deleteWorkspaceSandbox({
      workspaceId: WORKSPACE_ID,
      kiloUserId: USER_ID,
    });
    expect(deleted.deleted).toBe(true);
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
    const afterDelete = await stub
      .prepareWorkspaceSandbox({ spec: prepareSpec })
      .catch(error => error as Error);
    expect(afterDelete).toBeInstanceOf(Error);
  });
});
