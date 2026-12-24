import { ContainerUsageAdmissionError } from '@kilocode/container-usage';
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { readWorkspaceSpec } from '../../src/control-plane/sandbox/workspace-spec.js';
import { workspaceDirectory } from '../../src/control-plane/sandbox/workspace-placement.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { ProviderCreationError } from '../../src/sandbox-control/provider.js';
import {
  routes as routesTable,
  workspaceSpec as workspaceSpecTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { waitFor } from './wait-for.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
import { FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS } from '../../src/shared/control-plane-timers.js';
import { alarmAt, sandboxDb, seedAllocation } from './helpers/sandbox-control.js';
import { setComputeAdmission, setTimers } from './helpers/sandbox-seams.js';
import {
  DIRECTORY,
  SANDBOX_ID,
  USER_ID,
  WORKSPACE_ID,
  admitted,
  adoptedStub,
  ec2Placement,
  installTestDoubles,
  prepareSpec,
  prepareToReady,
  retainDisk,
} from './sandbox-v1-workspace.helpers.js';

describe('sandbox v1 admission and previews without chats', () => {
  it.each([null, crypto.randomUUID()])(
    'limits preview to the active allocation and its tenant %s',
    async organizationId => {
      const directory =
        organizationId === null
          ? DIRECTORY
          : DIRECTORY.replace('/workspace/', `/workspace/${organizationId}/`);
      const { stub, provider } = await adoptedStub({
        directory,
        owner: { userId: USER_ID, orgId: organizationId },
        payer:
          organizationId === null
            ? { type: 'user', id: USER_ID }
            : { type: 'org', id: organizationId },
      });
      const scope = { ownerId: USER_ID, organizationId, scopeId: WORKSPACE_ID };
      await expect(stub.previewTarget(scope)).resolves.toEqual({ status: 'not_running' });
      const { wrapper, allocationId } = await prepareToReady(stub, provider, 'wr_new', false, {
        ...prepareSpec,
        directory,
      });
      await expect(stub.previewTarget(scope)).resolves.toMatchObject({
        status: 'ok',
        allocationGeneration: allocationId,
      });
      await expect(
        stub.previewTarget({ ...scope, organizationId: 'other-tenant' })
      ).resolves.toEqual({
        status: 'not_running',
      });
      wrapper.close();
      await waitFor(async () =>
        expect(await stub.previewTarget(scope)).toEqual({ status: 'not_running' })
      );
    }
  );

  it('stops a zero-chat allocation when its entitlement ends', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    await runInDurableObject(stub, async (instance, state) => {
      setComputeAdmission(instance, async () => ({
        ok: false,
        reason: 'managed_compute_not_paid',
      }));
      await state.storage.put('workspace_compute_admission_check', Date.now());
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    wrapper.heartbeat(false, false, []);
    // The idle heartbeat re-arms the due admission alarm; wait for that effect
    // instead of the wrapper socket's silent timeout.
    await waitFor(() =>
      runInDurableObject(stub, async (_instance, state) => {
        const alarm = await state.storage.getAlarm();
        if (alarm === null) throw new Error('expected an armed admission alarm');
        expect(alarm).toBeLessThanOrEqual(Date.now());
      })
    );
    await runDurableObjectAlarm(stub);
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'compute_not_entitled' },
    });
    expect(provider.launchEnvs).toHaveLength(1);
    wrapper.close();
  });

  it('schedules the first admission check of a connected workspace that has none', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const key = 'workspace_compute_admission_check';
    let checks = 0;
    const expectScheduled = (scheduled: number | undefined, from: number) => {
      expect(scheduled).toBeGreaterThanOrEqual(from + 60_000);
      expect(scheduled).toBeLessThanOrEqual(Date.now() + 60_000);
    };
    await runInDurableObject(stub, (instance, state) => {
      setComputeAdmission(instance, async () => {
        checks += 1;
        return { ok: true };
      });
      state.storage.kv.delete(key);
    });
    // A tick does not take a missing check time as due.
    let from = Date.now();
    await alarmAt(stub);
    await runInDurableObject(stub, (_instance, state) => {
      expectScheduled(state.storage.kv.get<number>(key), from);
      state.storage.kv.delete(key);
    });
    expect(checks).toBe(0);
    // Arming the alarm after a heartbeat schedules it too.
    from = Date.now();
    wrapper.heartbeat(false, false, []);
    // The heartbeat's reschedule stores the first admission check and arms its alarm.
    await waitFor(() =>
      runInDurableObject(stub, async (_instance, state) => {
        const scheduled = state.storage.kv.get<number>(key);
        expectScheduled(scheduled, from);
        expect(await state.storage.getAlarm()).toBeLessThanOrEqual(scheduled ?? 0);
      })
    );
    wrapper.close();
  });

  it.each(['recovers', 'stays unavailable', 'denies'] as const)(
    'handles a provider lease check when compute admission %s',
    async outcome => {
      const { stub, provider } = await adoptedStub();
      const actions: string[] = [];
      let stoppedAt = Infinity;
      Object.assign(provider.adapter, {
        workspaceSnapshots: {
          provider: 'cloudflare-containers',
          compatibleBase: async () => ({ currentBaseImage: 'image-test' }),
          capture: async () => {
            actions.push('capture');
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
          stoppedAt = Date.now();
          actions.push('stop');
          return 'terminal';
        },
      });
      const { wrapper, allocationId } = await prepareToReady(stub, provider, 'wr_lease', true);
      wrapper.heartbeat(false, false, []);
      await waitFor(async () =>
        runInDurableObject(stub, async (_instance, state) => {
          const disk = readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }));
          expect(disk?.idleConnectionId).toBeTruthy();
          expect(provider.leases).toHaveLength(1);
          expect(state.storage.kv.get('workspace_provider_lease')).toMatchObject({ allocationId });
        })
      );
      const processId = 'p-lease-deadline';
      if (outcome !== 'recovers') {
        const start = stub.startWorkspaceProcess({
          processId,
          argv: ['sleep', '120'],
          timeoutMs: 120_000,
        });
        const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
        if (frame?.type !== 'sandbox.process.start')
          throw new Error('expected sandbox.process.start');
        wrapper.send({
          type: 'sandbox.result',
          requestId: frame.requestId,
          ok: true,
          result: { processId },
        });
        await expect(start).resolves.toMatchObject({ ok: true });
        expect(await stub.getWorkspaceProcesses()).toContainEqual(
          expect.objectContaining({ pid: processId, status: 'running' })
        );
      }
      let expiresAt = Date.now() + DEADLINE_MS.idleStopLeaseMargin + 10_000;
      const leaseKey = 'workspace_provider_lease';
      const scheduleKey = 'workspace_compute_admission_check';
      await runInDurableObject(stub, async (instance, state) => {
        state.storage.kv.put(leaseKey, { allocationId, expiresAt });
        // The admission check is due, so the next alarm rechecks the lease.
        state.storage.kv.put(scheduleKey, Date.now());
        setComputeAdmission(instance, async () =>
          outcome === 'denies'
            ? { ok: false, reason: 'managed_compute_not_paid' }
            : { ok: false, reason: 'billing_unavailable', retryable: true }
        );
      });
      // A refused lease starts a stop that waits for the wrapper to quiesce, which this test
      // answers below, so that alarm does not wait for its background work.
      if (outcome === 'denies') expect(await runDurableObjectAlarm(stub)).toBe(true);
      else await alarmAt(stub);
      expect(provider.leases).toHaveLength(1);
      if (outcome !== 'denies') {
        await runInDurableObject(stub, async (instance, state) => {
          expect(actions).toEqual([]);
          const stopBy = expiresAt - DEADLINE_MS.idleStopLeaseMargin;
          const retryAt = state.storage.kv.get<number>(scheduleKey) ?? Infinity;
          expect(retryAt).toBeLessThan(stopBy);
          expect(state.storage.kv.get(leaseKey)).toMatchObject({ retryUntil: stopBy });
          if (outcome === 'recovers') setComputeAdmission(instance, admitted);
          else {
            // Represent the scheduled deadline arriving while the service remains unavailable.
            expiresAt = Date.now() + DEADLINE_MS.idleStopLeaseMargin;
            state.storage.kv.put(leaseKey, {
              allocationId,
              expiresAt,
              retryUntil: Date.now(),
            });
          }
          state.storage.kv.put(scheduleKey, Date.now());
        });
        await runDurableObjectAlarm(stub);
      }
      if (outcome === 'recovers') {
        await waitFor(() => expect(provider.leases).toHaveLength(2));
        expect(actions).toEqual([]);
        expect((await stub.getAllocationState()).kind).toBe('connected');
      } else {
        const signal = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
        expect(signal).toMatchObject({ type: 'sandbox.process.signal', processId, signal: 'KILL' });
        expect(actions).toEqual([]);
        wrapper.send({ type: 'sandbox.process.exit', processId, signal: 'SIGKILL' });
        wrapper.heartbeat(false, false, []);
        await waitFor(() => expect(actions).toEqual(['capture', 'stop']));
        expect(stoppedAt).toBeLessThan(expiresAt);
        const summary = await stub.getWorkspaceSandboxStatus();
        expect(summary.workspace?.desiredState).toBe('stopped');
        await runInDurableObject(stub, (_instance, state) => {
          expect(
            readWorkspaceSnapshot(drizzle(state.storage, { logger: false }), WORKSPACE_ID)
          ).toMatchObject({ snapshotId: 'fixture-snapshot' });
        });
      }
      wrapper.close();
    }
  );

  it('renews the Factory lease when admission succeeds after the normal compute timeout', async () => {
    const { stub, provider } = await adoptedStub({ factoryGrantId: crypto.randomUUID() });
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const leaseKey = 'workspace_provider_lease';
    await runInDurableObject(stub, (instance, state) => {
      const now = Date.now();
      state.storage.kv.put(leaseKey, { allocationId, retryUntil: now });
      state.storage.kv.put('workspace_compute_admission_check', now);
      setComputeAdmission(instance, async () => {
        await new Promise(resolve => setTimeout(resolve, 3_200));
        return { ok: true };
      });
    });
    await alarmAt(stub);
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.kv.get(leaseKey)).toMatchObject({
        allocationId,
        expiresAt: expect.any(Number),
        retryUntil: undefined,
      });
      expect(state.storage.kv.get('factory_workspace_stop')).toBeUndefined();
    });
    expect(await stub.getAllocationState()).toMatchObject({ kind: 'connected', allocationId });
    wrapper.close();
  });

  it('aborts an active chat and preserves the disk before the provider lease expires', async () => {
    const { stub, provider } = await adoptedStub();
    const actions: string[] = [];
    let stoppedAt = Infinity;
    Object.assign(provider.adapter, {
      workspaceSnapshots: {
        provider: 'cloudflare-containers',
        compatibleBase: async () => ({ currentBaseImage: 'image-test' }),
        capture: async () => {
          actions.push('capture');
          return {
            status: 'stored',
            snapshotId: 'fixture-chat-snapshot',
            capturedAt: Date.now(),
            baseImage: 'image-test',
            durationMs: 1,
          };
        },
      },
      stop: async () => {
        stoppedAt = Date.now();
        actions.push('stop');
        return 'terminal';
      },
    });
    const { wrapper, allocationId } = await prepareToReady(stub, provider, 'wr_lease_chat', true);
    const sessionId = prepareSpec.sessionId;
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      db.insert(routesTable)
        .values({
          session_id: sessionId,
          spec: JSON.stringify({
            sessionId,
            kiloSessionId: 'chat-lease',
            directory: DIRECTORY,
            attemptId: 'fixture-active',
          }),
          state: 'ready',
          attempt_id: 'fixture-active',
          attempt_deadline_at: 0,
          updated_at: Date.now(),
        })
        .run();
    });
    wrapper.heartbeat(false, false, []);
    await waitFor(() =>
      runInDurableObject(stub, (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        expect(readWorkspaceSnapshotAllocation(db)?.idleConnectionId).toBeTruthy();
        expect(state.storage.kv.get('workspace_provider_lease')).toMatchObject({ allocationId });
      })
    );
    wrapper.heartbeat(true, false, []);
    await waitFor(() =>
      runInDurableObject(stub, (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        expect(readWorkspaceSnapshotAllocation(db)?.idleConnectionId).toBeUndefined();
      })
    );
    expect(await stub.getWorkspaceProcesses()).toEqual([]);

    const ignored = ['heartbeat_ack', 'sandbox.process.credit'] as const;
    // Drains the serial queue behind the active heartbeat.
    await stub.getWrapperId();
    const expiresAt = Date.now() + DEADLINE_MS.idleStopLeaseMargin;
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.kv.put('workspace_provider_lease', { allocationId, expiresAt });
      // The admission check is due, so the next alarm rechecks the lease.
      state.storage.kv.put('workspace_compute_admission_check', Date.now());
      setComputeAdmission(instance, async () => ({
        ok: false,
        reason: 'managed_compute_not_paid',
      }));
    });
    // The refused lease starts a stop that waits for the wrapper to quiesce, which this test
    // answers below, so the alarm does not wait for its background work.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await wrapper.nextSkipping(ignored)).toMatchObject({ type: 'session.abort', sessionId });
    expect(await wrapper.nextSkipping(ignored, 350)).toBeNull();
    expect(actions).toEqual([]);

    wrapper.heartbeat(false, false, []);
    await waitFor(() => expect(actions).toEqual(['capture', 'stop']));
    expect(stoppedAt).toBeLessThan(expiresAt);
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        readWorkspaceSnapshot(drizzle(state.storage, { logger: false }), WORKSPACE_ID)
      ).toMatchObject({ sourceAllocationId: allocationId, snapshotId: 'fixture-chat-snapshot' });
    });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    wrapper.close();
  });

  it.each(['denial', 'outage'] as const)(
    'keeps a Factory workspace stop owed after lease %s and an unconfirmed provider stop',
    async failure => {
      const grantId = crypto.randomUUID();
      const { stub, provider } = await adoptedStub({ factoryGrantId: grantId });
      retainDisk(provider);
      const { wrapper, allocationId } = await prepareToReady(stub, provider);
      const { providerRef } = await stub.getAllocationState();
      const claim = {
        grantId,
        sessionId: prepareSpec.sessionId,
        kiloSessionId: 'ses_12345678901234567890123456',
      };
      expect(await stub.claimFactoryChat(claim)).toBe('reserved');
      const fence = {
        ...claim,
        sandboxId: SANDBOX_ID,
        attemptId: null,
        allocationId: null,
        deniedAt: Date.now(),
      };
      const providerStop = vi.spyOn(provider.adapter, 'stop').mockResolvedValue('retryable');
      const renewals = provider.leases.length;
      const factoryStopKey = 'factory_workspace_stop';
      await runInDurableObject(stub, (instance, state) => {
        setComputeAdmission(instance, async () =>
          failure === 'denial'
            ? { ok: false, reason: 'workflow_not_authorized' }
            : { ok: false, reason: 'billing_unavailable', retryable: true }
        );
        state.storage.kv.put('workspace_provider_lease', {
          allocationId,
          expiresAt: Date.now() - 1,
          ...(failure === 'outage' ? { retryUntil: Date.now() - 1 } : {}),
        });
        state.storage.kv.put('workspace_compute_admission_check', Date.now());
      });
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      await waitFor(() =>
        runInDurableObject(stub, (_, state) => {
          expect(state.storage.kv.get(factoryStopKey)).toMatchObject({ grantId, allocationId });
        })
      );
      expect(provider.leases).toHaveLength(renewals);
      expect(providerStop).not.toHaveBeenCalled();
      await expect(stub.stopFactoryAllocation(fence)).resolves.toBe('pending');

      wrapper.close();
      await evictDurableObject(stub);
      await installTestDoubles(stub, provider);
      await runInDurableObject(stub, (instance, state) => {
        setTimers(instance, { providerStopLadderMs: [60_000] });
        const stop = state.storage.kv.get<Record<string, unknown>>(factoryStopKey);
        state.storage.kv.put(factoryStopKey, { ...stop, forceAt: Date.now() });
      });
      await alarmAt(stub);
      expect(providerStop).toHaveBeenCalledExactlyOnceWith(
        providerRef,
        expect.objectContaining({ intentId: allocationId })
      );
      expect(await stub.getAllocationState()).toMatchObject({ kind: 'stopping', allocationId });

      const retryProviderStop = async () => {
        await runInDurableObject(stub, async (instance, state) => {
          const allocation = await instance.getAllocationState();
          expect(allocation).toMatchObject({ kind: 'stopping', allocationId, stopPending: true });
          seedAllocation(state, { ...allocation, stopAt: Date.now() });
        });
        await alarmAt(stub);
      };
      await retryProviderStop();
      expect(providerStop).toHaveBeenCalledTimes(2);
      await expect(stub.stopFactoryAllocation(fence)).resolves.toBe('pending');
      await expect(stub.readFactoryAllocationEvidence()).resolves.toMatchObject({
        workspaceId: WORKSPACE_ID,
        fenced: failure === 'denial',
        allocations: [{ allocationId, stoppedAt: null }],
      });
      providerStop.mockResolvedValue('terminal');
      await retryProviderStop();
      expect(await stub.getAllocationState()).toMatchObject({
        kind: 'stopped',
        unconfirmedProviderRef: null,
      });

      const replacementId = crypto.randomUUID();
      await runInDurableObject(stub, async (instance, state) => {
        const allocation = await instance.getAllocationState();
        seedAllocation(state, {
          ...allocation,
          kind: 'starting',
          allocationId: replacementId,
          providerRef: `mem_${replacementId}`,
        });
      });
      await expect(stub.stopFactoryAllocation(fence)).resolves.toBe('confirmed');
      await expect(stub.stopFactoryAllocation({ ...fence, allocationId })).resolves.toBe(
        'confirmed'
      );
      await expect(
        stub.stopFactoryAllocation({
          ...fence,
          allocationId: replacementId,
          grantId: crypto.randomUUID(),
        })
      ).resolves.toBe('not_owned');
      expect(await stub.getAllocationState()).toMatchObject({
        kind: 'starting',
        allocationId: replacementId,
      });
      expect(providerStop).toHaveBeenCalledTimes(3);
      await expect(stub.readFactoryAllocationEvidence()).resolves.toMatchObject({
        workspaceId: WORKSPACE_ID,
        fenced: failure === 'denial',
        launchPending: false,
        allocations: [{ allocationId, stoppedAt: expect.any(Number) }],
      });
    }
  );

  it.each([
    { name: 'an unknown allocation created after denial', newer: true, explicit: false },
    { name: 'an unknown allocation after a route retry', newer: false, explicit: false },
    { name: 'the exact allocation after a route retry', newer: false, explicit: true },
  ])('stops $name for the verified Factory claim', async ({ newer, explicit }) => {
    const grantId = crypto.randomUUID();
    const { stub, provider } = await adoptedStub({ factoryGrantId: grantId });
    const claim = {
      grantId,
      sessionId: prepareSpec.sessionId,
      kiloSessionId: 'ses_12345678901234567890123456',
    };
    expect(await stub.claimFactoryChat(claim)).toBe('reserved');
    const beforeAllocation = Date.now();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const { providerRef } = await stub.getAllocationState();
    if (!newer) {
      const attemptId = 'retried-attempt';
      await runInDurableObject(stub, (_, state) => {
        sandboxDb(state)
          .insert(routesTable)
          .values({
            session_id: claim.sessionId,
            spec: JSON.stringify({
              sessionId: claim.sessionId,
              kiloSessionId: claim.kiloSessionId,
              directory: DIRECTORY,
              attemptId,
            }),
            state: 'ready',
            attempt_id: attemptId,
            attempt_deadline_at: 0,
            updated_at: Date.now(),
          })
          .run();
      });
    }
    const fence = {
      ...claim,
      sandboxId: SANDBOX_ID,
      allocationId: explicit ? allocationId : null,
      attemptId: newer ? null : 'previous-attempt',
      deniedAt: newer ? beforeAllocation : Date.now() + 1,
    };
    const providerStop = vi.spyOn(provider.adapter, 'stop');
    if (explicit) {
      await expect(
        stub.stopFactoryAllocation({ ...fence, allocationId: crypto.randomUUID() })
      ).resolves.toBe('pending');
      expect(providerStop).not.toHaveBeenCalled();
    }
    await expect(stub.stopFactoryAllocation(fence)).resolves.toBe('pending');
    await runInDurableObject(stub, (_, state) => {
      expect(state.storage.kv.get('factory_workspace_stop')).toMatchObject({
        grantId,
        allocationId,
      });
      if (!explicit) {
        expect(state.storage.kv.get('factory_session_stop_target')).toEqual({ allocationId });
      }
    });
    await waitFor(() => expect(stub.stopFactoryAllocation(fence)).resolves.toBe('confirmed'));
    expect(providerStop).toHaveBeenCalledExactlyOnceWith(
      providerRef,
      expect.objectContaining({ intentId: allocationId })
    );
    wrapper.close();
  });

  it('settles definitive Factory denial against the current allocation and fences wake after eviction', async () => {
    const grantId = crypto.randomUUID();
    const { stub, provider } = await adoptedStub({ factoryGrantId: grantId });
    retainDisk(provider);
    const claim = {
      grantId,
      sessionId: prepareSpec.sessionId,
      kiloSessionId: 'ses_12345678901234567890123456',
    };
    expect(await stub.claimFactoryChat(claim)).toBe('reserved');
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const { providerRef } = await stub.getAllocationState();
    const stop = vi.spyOn(provider.adapter, 'stop').mockResolvedValue('retryable');
    const stale = {
      ...claim,
      sandboxId: SANDBOX_ID,
      allocationId: crypto.randomUUID(),
      attemptId: 'previous-attempt',
      deniedAt: Date.now(),
    };
    const denial = { ...stale, grantDenied: true as const };
    const key = 'factory_workspace_stop';
    await expect(stub.stopFactoryAllocation(stale)).resolves.toBe('pending');
    const current = await stub.getAllocationState();
    for (const mismatch of [
      { grantId: crypto.randomUUID() },
      { sandboxId: 'other-sandbox' },
      { sessionId: 'other-session' },
      { kiloSessionId: 'ses_98765432109876543210987654' },
    ]) {
      await expect(stub.stopFactoryAllocation({ ...denial, ...mismatch })).resolves.toBe(
        'not_owned'
      );
    }
    await runInDurableObject(stub, (_, state) => {
      expect(state.storage.kv.get(key)).toBeUndefined();
    });
    expect(await stub.getAllocationState()).toEqual(current);
    await expect(stub.stopFactoryAllocation(denial)).resolves.toBe('pending');
    wrapper.close();
    await evictDurableObject(stub);
    await installTestDoubles(stub, provider);
    await runInDurableObject(stub, (instance, state) => {
      setTimers(instance, { providerStopLadderMs: [60_000] });
      expect(state.storage.kv.get(key)).toMatchObject({ grantId, allocationId, grantDenied: true });
      state.storage.kv.put(key, { grantId, allocationId, grantDenied: true, forceAt: Date.now() });
    });
    await alarmAt(stub);
    expect(stop).toHaveBeenCalledExactlyOnceWith(
      providerRef,
      expect.objectContaining({ intentId: allocationId })
    );
    await expect(stub.stopFactoryAllocation(denial)).resolves.toBe('pending');
    await expect(stub.prepareV1WorkspaceSandbox({ spec: prepareSpec })).resolves.toMatchObject({
      error: { code: 'compute_not_entitled', retryable: false },
    });
    stop.mockResolvedValue('terminal');
    await runInDurableObject(stub, async (instance, state) => {
      const allocation = await instance.getAllocationState();
      expect(allocation).toMatchObject({ kind: 'stopping', allocationId, stopPending: true });
      seedAllocation(state, { ...allocation, stopAt: Date.now() });
    });
    await alarmAt(stub);
    await runInDurableObject(stub, (_, state) => {
      expect(state.storage.kv.get(key)).toEqual({
        grantId,
        allocationId,
        grantDenied: true,
        forceAt: null,
      });
      sandboxDb(state)
        .update(workspaceSpecTable)
        .set({ prepare_spec_json: null })
        .where(eq(workspaceSpecTable.workspace_id, WORKSPACE_ID))
        .run();
    });
    await evictDurableObject(stub);
    await installTestDoubles(stub, provider);
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'compute_not_entitled', retryable: false },
    });
    await expect(stub.stopFactoryAllocation(denial)).resolves.toBe('pending');
    await expect(stub.stopFactoryAllocation({ ...denial, allocationId })).resolves.toBe(
      'confirmed'
    );
    expect(provider.launchEnvs).toHaveLength(1);
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it('fences initial Factory preparation when denial finds no allocation', async () => {
    const grantId = crypto.randomUUID();
    const { stub, provider } = await adoptedStub({ factoryGrantId: grantId });
    const claim = {
      grantId,
      sessionId: prepareSpec.sessionId,
      kiloSessionId: 'ses_12345678901234567890123456',
    };
    expect(await stub.claimFactoryChat(claim)).toBe('reserved');
    await expect(
      stub.stopFactoryAllocation({
        ...claim,
        sandboxId: SANDBOX_ID,
        allocationId: null,
        attemptId: null,
        deniedAt: Date.now(),
        grantDenied: true,
      })
    ).resolves.toBe('confirmed');
    await expect(stub.prepareV1WorkspaceSandbox({ spec: prepareSpec })).resolves.toMatchObject({
      error: { code: 'compute_not_entitled', retryable: false },
    });
    await runInDurableObject(stub, (_, state) => {
      expect(state.storage.kv.get('factory_workspace_stop')).toEqual({
        grantId,
        allocationId: null,
        grantDenied: true,
        forceAt: null,
      });
    });
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it.each([false, true])(
    'confirms a bound Factory allocation that was never dispatched (denial=%s)',
    async grantDenied => {
      const grantId = crypto.randomUUID();
      const { stub, provider } = await adoptedStub({ factoryGrantId: grantId });
      const claim = {
        grantId,
        sessionId: prepareSpec.sessionId,
        kiloSessionId: 'ses_12345678901234567890123456',
      };
      expect(await stub.claimFactoryChat(claim)).toBe('reserved');
      const allocationId = crypto.randomUUID();
      const stop = vi.fn().mockResolvedValue('terminal');
      provider.adapter.fenceAndStop = stop;
      await runInDurableObject(stub, async (instance, state) => {
        seedAllocation(state, {
          ...(await instance.getAllocationState()),
          kind: 'creating',
          allocationId,
          createAttempt: 1,
          createDeadlineAt: Date.now() + 60_000,
        });
      });
      const fence = {
        ...claim,
        sandboxId: SANDBOX_ID,
        allocationId,
        attemptId: null,
        deniedAt: Date.now(),
        ...(grantDenied ? { grantDenied: true as const } : {}),
      };
      await expect(stub.stopFactoryAllocation(fence)).resolves.toBe('pending');
      const forceAt = await runInDurableObject(
        stub,
        (_, state) => state.storage.kv.get<{ forceAt: number }>('factory_workspace_stop')?.forceAt
      );
      if (forceAt) await alarmAt(stub, forceAt);
      await waitFor(() => expect(stub.stopFactoryAllocation(fence)).resolves.toBe('confirmed'));
      expect(stop).toHaveBeenCalledExactlyOnceWith(
        null,
        expect.objectContaining({ intentId: allocationId })
      );
      await expect(stub.readFactoryAllocationEvidence()).resolves.toMatchObject({
        allocations: [],
      });
    }
  );

  it('records a permanent Factory fence when the grant is denied before the first launch', async () => {
    const { stub, provider } = await adoptedStub({ factoryGrantId: crypto.randomUUID() });
    await runInDurableObject(stub, instance => {
      setComputeAdmission(instance, async () => ({ ok: false, reason: 'workflow_not_authorized' }));
    });
    await expect(stub.prepareV1WorkspaceSandbox({ spec: prepareSpec })).resolves.toMatchObject({
      error: { code: 'compute_not_entitled', retryable: false },
    });
    await evictDurableObject(stub);
    await installTestDoubles(stub, provider);
    await expect(stub.readFactoryAllocationEvidence()).resolves.toEqual({
      workspaceId: WORKSPACE_ID,
      trackedFromAdoption: true,
      fenced: true,
      launchPending: false,
      allocations: [],
    });
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it.each(['kilo-managed', 'aws-ec2'] as const)(
    'reconciles Factory %s only when managed',
    async placement => {
      const grantId = crypto.randomUUID();
      const { stub, provider } = await adoptedStub({
        ...(placement === 'aws-ec2' ? ec2Placement : {}),
        factoryGrantId: grantId,
      });
      const reconcile = vi.fn();
      provider.adapter.reconcileLaunch = reconcile;
      const allocationId = crypto.randomUUID();
      await runInDurableObject(stub, async (instance, state) => {
        seedAllocation(state, {
          ...(await instance.getAllocationState()),
          kind: 'creating',
          allocationId,
          providerRef: 'legacy-provider-ref',
          createDeadlineAt: Date.now() + 60_000,
        });
      });
      await alarmAt(stub);
      if (placement === 'kilo-managed') {
        expect(reconcile).toHaveBeenCalledExactlyOnceWith('legacy-provider-ref');
        return;
      }
      expect(reconcile).not.toHaveBeenCalled();
      await runInDurableObject(stub, (_, state) => {
        expect(state.storage.kv.get('factory_workspace_stop')).toMatchObject({
          grantId,
          allocationId,
        });
      });
    }
  );

  it('keeps an explicit Factory stop pending if the provider create has not returned', async () => {
    const { stub, provider } = await adoptedStub({ factoryGrantId: crypto.randomUUID() });
    let resourceExists = false;
    const providerStop = vi
      .spyOn(provider.adapter, 'stop')
      .mockImplementation(async (_, intent) => {
        if (intent === null) return 'retryable';
        resourceExists = false;
        return 'terminal';
      });
    const { beforeCreateReturns, retryAt } = await runInDurableObject(
      stub,
      async (instance, state) => {
        setTimers(instance, { providerStopLadderMs: [60_000] });
        const releaseCreate = Promise.withResolvers<void>();
        const create = vi.spyOn(provider.adapter, 'create').mockImplementation(async intent => {
          await releaseCreate.promise;
          resourceExists = true;
          return { providerRef: `mem_${intent.intentId}` };
        });
        const preparation = instance.prepareWorkspaceSandbox({ spec: prepareSpec });
        let beforeCreateReturns: Awaited<ReturnType<typeof instance.getAllocationState>>;
        try {
          await waitFor(() => expect(create).toHaveBeenCalledOnce());
          const { allocationId } = await instance.getAllocationState();
          await expect(instance.readFactoryAllocationEvidence()).resolves.toMatchObject({
            trackedFromAdoption: true,
            launchPending: true,
            allocations: [{ allocationId, providerCallUnsettled: true, stoppedAt: null }],
          });
          await expect(instance.stopWorkspaceSandbox()).resolves.toMatchObject({
            stopRequested: true,
          });
          expect(state.storage.kv.get('factory_workspace_stop')).toBeUndefined();
          beforeCreateReturns = await waitFor(async () => {
            const allocation = await instance.getAllocationState();
            expect(allocation.kind === 'stopped' || allocation.stopPending).toBe(true);
            return allocation;
          });
          expect(providerStop).toHaveBeenCalledExactlyOnceWith(
            null,
            expect.objectContaining({ intentId: allocationId })
          );
        } finally {
          releaseCreate.resolve();
          await preparation;
        }
        await waitFor(() => expect(providerStop).toHaveBeenCalledWith(expect.any(String), null));
        await instance.getWrapperId();
        return { beforeCreateReturns, retryAt: (await instance.getAllocationState()).stopAt };
      }
    );
    expect(beforeCreateReturns).toMatchObject({ kind: 'stopping', stopPending: true });
    expect(resourceExists).toBe(true);
    if (retryAt === null) throw new Error('Expected another provider stop attempt');
    await alarmAt(stub, retryAt);
    expect(resourceExists).toBe(false);
    expect(await stub.getAllocationState()).toMatchObject({
      kind: 'stopped',
      unconfirmedProviderRef: null,
    });
    await expect(stub.readFactoryAllocationEvidence()).resolves.toMatchObject({
      launchPending: false,
      allocations: [
        {
          allocationId: beforeCreateReturns.allocationId,
          providerCallUnsettled: false,
          stoppedAt: expect.any(Number),
        },
      ],
    });
  });

  it('does not forget an unconfirmed allocation after a Factory provider launch fails', async () => {
    const { stub, provider } = await adoptedStub({ factoryGrantId: crypto.randomUUID() });
    vi.spyOn(provider.adapter, 'launch').mockRejectedValue(new Error('launch failed'));
    const stop = vi.spyOn(provider.adapter, 'stop').mockResolvedValue('retryable');
    await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
    await waitFor(async () => {
      const state = await stub.getAllocationState();
      expect(state).toMatchObject({ kind: 'stopping', stopPending: true });
      expect(stop).toHaveBeenCalledWith(
        state.providerRef,
        expect.objectContaining({ intentId: state.allocationId })
      );
    });
  });

  it.each(['retry', 'stop', 'expired', 'expires during preflight', 'attempts exhausted'] as const)(
    'handles %s while a transient Factory create is fenced',
    async outcome => {
      const grantId = crypto.randomUUID();
      const { stub, provider } = await adoptedStub({ factoryGrantId: grantId });
      const create = vi
        .spyOn(provider.adapter, 'create')
        .mockRejectedValueOnce(new Error('transient'));
      const fence = vi.fn().mockResolvedValueOnce('retryable').mockResolvedValue('terminal');
      provider.adapter.fenceAndStop = fence;
      await runInDurableObject(stub, instance => {
        setTimers(instance, { providerStopLadderMs: [30_000], providerCreateRetryMs: 30_000 });
      });
      await stub.prepareV1WorkspaceSandbox({ spec: prepareSpec });
      const failed = await waitFor(async () => {
        const current = await stub.getAllocationState();
        expect(current).toMatchObject({ kind: 'stopping', stopPending: true, createAttempt: 1 });
        return current;
      });
      expect(create).toHaveBeenCalledOnce();
      expect(fence).toHaveBeenCalledExactlyOnceWith(
        null,
        expect.objectContaining({ intentId: failed.allocationId })
      );
      if (outcome === 'stop') {
        await expect(stub.stopFactoryWorkspace({ grantId, keyHash: 'a'.repeat(64) })).resolves.toBe(
          'pending'
        );
      }
      if (outcome === 'expired') {
        await runInDurableObject(stub, (_, state) => {
          const key = 'factory-create-retry-after-stop';
          const retry = state.storage.kv.get<Record<string, unknown>>(key);
          if (!retry) throw new Error('Expected a persisted retry');
          state.storage.kv.put(key, { ...retry, retryDeadlineAt: Date.now() });
        });
      }
      if (outcome === 'attempts exhausted')
        create.mockRejectedValueOnce(new Error('transient again'));
      if (failed.stopAt === null) throw new Error('Expected a retryable stop');
      await alarmAt(stub, failed.stopAt);
      const retry = await stub.getAllocationState();
      if (outcome === 'stop' || outcome === 'expired') {
        expect(retry).toMatchObject({ kind: 'stopped', unconfirmedProviderRef: null });
        expect(create).toHaveBeenCalledOnce();
        return;
      }
      expect(retry).toMatchObject({ kind: 'creating', createAttempt: 1 });
      expect(retry.allocationId).not.toBe(failed.allocationId);
      expect(create).toHaveBeenCalledOnce();
      await expect(stub.readFactoryAllocationEvidence()).resolves.toMatchObject({
        allocations: [{ allocationId: failed.allocationId, stoppedAt: expect.any(Number) }],
      });
      if (retry.createDeadlineAt === null) throw new Error('Expected a create retry');
      if (outcome === 'expires during preflight') {
        await runInDurableObject(stub, (instance, { storage }) => {
          setComputeAdmission(instance, async () => {
            const key = 'factory-create-retry-after-stop';
            const pending = storage.kv.get<Record<string, unknown>>(key);
            if (pending) storage.kv.put(key, { ...pending, retryDeadlineAt: Date.now() });
            return admitted();
          });
        });
      }
      await alarmAt(stub, retry.createDeadlineAt);
      if (outcome === 'expires during preflight' || outcome === 'attempts exhausted') {
        await waitFor(() =>
          runInDurableObject(stub, (_, { storage }) => {
            expect(readWorkspaceSpec(drizzle(storage, { logger: false }))).toMatchObject({
              lastError: 'sandbox_create_failed',
            });
            expect(storage.kv.get('factory-create-retry-after-stop')).toBeUndefined();
          })
        );
        expect(create).toHaveBeenCalledTimes(outcome === 'attempts exhausted' ? 2 : 1);
        return;
      }
      await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      const replacement = await stub.getAllocationState();
      expect(replacement).toMatchObject({ createAttempt: 2 });
      expect(replacement.allocationId).not.toBe(failed.allocationId);
      expect(create).toHaveBeenLastCalledWith(
        expect.objectContaining({ intentId: replacement.allocationId })
      );
    }
  );

  it('recovers an orphaned Factory provider call after eviction with an exact provider fence', async () => {
    const grantId = crypto.randomUUID();
    const { stub, provider } = await adoptedStub({ factoryGrantId: grantId });
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const providerRef = (await stub.getAllocationState()).providerRef;
    const fenceAndStop = vi.fn().mockResolvedValue('terminal');
    provider.adapter.fenceAndStop = fenceAndStop;
    await runInDurableObject(stub, (_, state) => {
      const key = `factory-allocation-evidence:${allocationId}`;
      const entry = state.storage.kv.get<Record<string, unknown>>(key);
      if (!entry) throw new Error('Expected recorded allocation');
      state.storage.kv.put(key, { ...entry, pending: ['orphaned-call'] });
    });
    wrapper.close();
    await evictDurableObject(stub);
    await installTestDoubles(stub, provider);
    await expect(stub.readFactoryAllocationEvidence()).resolves.toMatchObject({
      allocations: [{ allocationId, providerCallUnsettled: true, stoppedAt: null }],
    });
    const keyHash = 'c'.repeat(64);
    await expect(stub.stopFactoryWorkspace({ grantId, keyHash })).resolves.toBe('pending');
    await runInDurableObject(stub, (_, state) => {
      const key = 'factory_workspace_stop';
      const stop = state.storage.kv.get<Record<string, unknown>>(key);
      state.storage.kv.put(key, { ...stop, forceAt: Date.now() });
    });
    await alarmAt(stub);
    await waitFor(() =>
      expect(fenceAndStop).toHaveBeenCalledExactlyOnceWith(
        providerRef,
        expect.objectContaining({ intentId: allocationId })
      )
    );
    await expect(stub.stopFactoryWorkspace({ grantId, keyHash })).resolves.toBe('confirmed');
    await expect(stub.readFactoryAllocationEvidence()).resolves.toMatchObject({
      allocations: [{ allocationId, providerCallUnsettled: false, stoppedAt: expect.any(Number) }],
    });
  });

  it('refuses a downgrade before provider launch and before accepting new prompt delivery', async () => {
    const { stub, provider } = await adoptedStub();
    let checks = 0;
    await runInDurableObject(stub, instance => {
      setComputeAdmission(instance, async () =>
        ++checks === 1 ? { ok: true } : { ok: false, reason: 'managed_compute_not_paid' }
      );
    });
    await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
    await waitFor(async () => {
      expect(checks).toBe(2);
      expect((await stub.getAllocationState()).kind).toBe('stopped');
    });
    expect(provider.launchEnvs).toHaveLength(0);
    await runInDurableObject(stub, async instance => {
      await expect(instance.ensureAllocation()).rejects.toMatchObject({
        refusal: { code: 'compute_not_entitled' },
      });
      setComputeAdmission(instance, admitted);
    });
    const { wrapper } = await prepareToReady(stub, provider);
    await runInDurableObject(stub, instance => {
      setComputeAdmission(instance, async () => ({
        ok: false,
        reason: 'managed_compute_not_paid',
      }));
    });
    await expect(
      stub.deliver({
        sessionId: prepareSpec.sessionId,
        messages: [
          {
            messageId: 'message-1',
            turn: { type: 'prompt', prompt: 'Continue' },
            agent: { mode: 'code', model: 'test/model' },
          },
        ],
      })
    ).resolves.toBe('compute_not_entitled');
    wrapper.close();
  });

  it('distinguishes compute outages and refusals from Factory verification failures at delivery', async () => {
    const { stub, provider } = await adoptedStub({ factoryGrantId: crypto.randomUUID() });
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const deliver = () =>
      stub.deliver({
        sessionId: prepareSpec.sessionId,
        allocationId,
        messages: [
          {
            messageId: 'message-1',
            turn: { type: 'prompt', prompt: 'Continue' },
            agent: { mode: 'code', model: 'test/model' },
          },
        ],
      });
    await runInDurableObject(stub, instance => {
      setComputeAdmission(instance, async () => ({
        ok: false,
        reason: 'authentication_unavailable',
        retryable: true,
        factoryVerifierUnavailable: true,
      }));
    });
    await expect(deliver()).resolves.toBe('factory_authorization_unavailable');
    for (const reason of [
      'account_check_unavailable',
      'billing_policy_unavailable',
      'byoc_entitlement_unavailable',
      'authentication_unavailable',
    ]) {
      await runInDurableObject(stub, instance => {
        setComputeAdmission(instance, async () => ({ ok: false, reason, retryable: true }));
      });
      await expect(deliver()).resolves.toBe('compute_admission_unavailable');
    }
    await runInDurableObject(stub, instance => {
      setComputeAdmission(instance, async () => {
        throw new Error('Compute admission unavailable');
      });
    });
    await expect(deliver()).resolves.toBe('compute_admission_unavailable');
    const admission = Promise.withResolvers<{ ok: true }>();
    await runInDurableObject(stub, instance => {
      setComputeAdmission(instance, () => admission.promise);
    });
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback, ms, ...args) =>
        realSetTimeout(callback, ms === FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS ? 0 : ms, ...args)
      );
    try {
      await expect(deliver()).resolves.toBe('compute_admission_unavailable');
      expect(setTimeoutSpy).toHaveBeenCalledWith(
        expect.any(Function),
        FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS
      );
    } finally {
      setTimeoutSpy.mockRestore();
      admission.resolve({ ok: true });
    }
    for (const reason of ['managed_compute_not_paid', 'byoc_not_ready', 'rollout_not_enabled']) {
      await runInDurableObject(stub, instance => {
        setComputeAdmission(instance, async () => ({ ok: false, reason }));
      });
      await expect(deliver()).resolves.toBe('compute_not_entitled');
    }
    await runInDurableObject(stub, instance => {
      setComputeAdmission(instance, async () => ({ ok: false, reason: 'workflow_not_authorized' }));
    });
    await expect(deliver()).resolves.toBe('factory_authorization_denied');
    expect(await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 100)).toBeNull();
    wrapper.close();
  });

  it('returns not_ready for a retryable compute admission failure on a non-Factory workspace', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const admit = vi.fn(
      async () => ({ ok: false, reason: 'billing_policy_unavailable', retryable: true }) as const
    );
    await runInDurableObject(stub, instance => {
      setComputeAdmission(instance, admit);
    });
    await expect(
      stub.deliver({
        sessionId: prepareSpec.sessionId,
        allocationId,
        messages: [
          {
            messageId: 'message-1',
            turn: { type: 'prompt', prompt: 'Continue' },
            agent: { mode: 'code', model: 'test/model' },
          },
        ],
      })
    ).resolves.toBe('not_ready');
    expect(admit).toHaveBeenCalledOnce();
    wrapper.close();
  });

  it('answers managed quota refusal before the first provider launch', async () => {
    const { stub, provider } = await adoptedStub();
    provider.adapter.admitStart = async () => {
      throw new ContainerUsageAdmissionError('container_limit_reached', 'Quota exceeded');
    };
    await expect(stub.prepareV1WorkspaceSandbox({ spec: prepareSpec })).resolves.toMatchObject({
      error: { code: 'quota_exceeded' },
    });
    expect((await stub.getAllocationState()).kind).toBe('stopped');
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it.each([
    ['container_limit_reached', 'quota_exceeded', false],
    ['insufficient_credits', 'insufficient_credits', false],
    ['meter_unavailable', 'compute_admission_unavailable', true],
  ] as const)(
    'maps Factory compute admission %s without launching or billing a user',
    async (refusal, code, retryable) => {
      const orgId = crypto.randomUUID();
      const owner = { userId: USER_ID, orgId };
      const directory = workspaceDirectory(WORKSPACE_ID, owner, null);
      const { stub, provider } = await adoptedStub({
        factoryGrantId: crypto.randomUUID(),
        owner,
        payer: { type: 'org', id: orgId },
        directory,
      });
      provider.adapter.admitStart = vi
        .fn()
        .mockRejectedValue(
          refusal === 'container_limit_reached'
            ? new ContainerUsageAdmissionError(refusal, 'Synthetic admission refusal')
            : new ProviderCreationError(refusal)
        );
      await expect(
        stub.prepareV1WorkspaceSandbox({ spec: { ...prepareSpec, directory } })
      ).resolves.toMatchObject({
        error: { code, retryable },
      });
      expect(provider.adapter.admitStart).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          subject: { type: 'org', id: orgId },
          actor: { type: 'user', id: USER_ID },
        })
      );
      expect(provider.launchEnvs).toHaveLength(0);
    }
  );

  it('answers quota refusal on wake before a second provider launch', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    await stub.stopWorkspaceSandbox();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    provider.adapter.admitStart = async () => {
      throw new ContainerUsageAdmissionError('container_limit_reached', 'Quota exceeded');
    };
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'quota_exceeded' },
    });
    expect(provider.launchEnvs).toHaveLength(1);
    wrapper.close();
  });
});
