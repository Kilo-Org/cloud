import { describe, expect, it, vi } from 'vitest';
import { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  MINUTE,
  RETIRED_VERCEL_BILLING_CALLBACK,
  RETIRED_VERCEL_BILLING_SCHEDULE_KEY,
  SANDBOX_ID,
  TIMERS,
  awaitStarting,
  connectAndHello,
  createFakeProvider,
  drizzle,
  eq,
  evictAllDurableObjects,
  evictDurableObject,
  initialAllocationState,
  installFakeProvider,
  launchIdentity,
  logger,
  observeAlarmWrites,
  readAlarm,
  readProviderPin,
  readState,
  rearm,
  registerSandboxControlV2Cleanup,
  restart,
  routesTable,
  runAlarm,
  runInDurableObject,
  sandboxNamespace,
  seedAllocation,
  setDeadline,
  startAllocation,
  waitFor,
} from './helpers/sandbox-control-v2-test-support.js';

registerSandboxControlV2Cleanup();

describe('SandboxControlV2 allocation lifecycle (part 2)', () => {
  it('preserves retired Vercel billing history without rearming its continuation during legacy cutover', async () => {
    const sandboxId = `ses-${'e'.repeat(48)}`;
    let stub = sandboxNamespace.getByName(sandboxId);
    const billing = {
      sandboxId,
      subject: { type: 'user' as const, id: 'owner-1' },
      actor: { type: 'user' as const, id: 'owner-1' },
      sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      metadata: { origin: 'cloud-agent' },
      enforcementRequested: true,
    };
    const dueAtMs = Date.now() + MINUTE;
    await runInDurableObject(stub, instance => instance.getAllocationState());
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.delete('control_plane_generation');
      await state.storage.put('provider_kind', 'vercel');
      await state.storage.put('billing_input', billing);
      await state.storage.put(RETIRED_VERCEL_BILLING_SCHEDULE_KEY, {
        [RETIRED_VERCEL_BILLING_CALLBACK]: {
          dueAtMs,
          payload: 'generation-1',
        },
      });
      await state.storage.put('container-usage:start-ack-generation:v1', 'generation-1');
    });
    await evictAllDurableObjects();
    stub = sandboxNamespace.getByName(sandboxId);
    await stub.getAllocationState();
    const retained = await runInDurableObject(stub, async (_instance, state) => ({
      schedule: await state.storage.get<Record<string, { dueAtMs: number }>>(
        RETIRED_VERCEL_BILLING_SCHEDULE_KEY
      ),
      acknowledgement: await state.storage.get('container-usage:start-ack-generation:v1'),
    }));
    expect(retained.schedule?.[RETIRED_VERCEL_BILLING_CALLBACK]?.dueAtMs).toBe(dueAtMs);
    expect(retained.acknowledgement).toBe('generation-1');
    expect(await readAlarm(stub)).toBeNull();
    const { enforcementRequested: _retiredFlag, ...expectedBilling } = billing;
    expect(JSON.parse((await readProviderPin(stub)) ?? '{}').billing).toEqual(expectedBilling);
  });

  it('keeps a legacy sandbox recoverable when its optional billing input is malformed', async () => {
    const sandboxId = `ses-${'e'.repeat(47)}f`;
    let stub = sandboxNamespace.getByName(sandboxId);
    await runInDurableObject(stub, instance => instance.getAllocationState());
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.delete('control_plane_generation');
      await state.storage.put('provider_kind', 'vercel');
      await state.storage.put('billing_input', { invalid: true });
    });
    await evictAllDurableObjects();
    stub = sandboxNamespace.getByName(sandboxId);
    expect((await stub.getAllocationState()).kind).toBe('stopped');
    expect(JSON.parse((await readProviderPin(stub)) ?? '{}').billing).toBeNull();
  });

  it('retries a transient launch failure after the retry pause', async () => {
    const provider = createFakeProvider({
      failFirstLaunch: 'runtime bootstrap failed without a phase receipt',
    });
    const stub = await startAllocation(provider, {
      preparingRoute: 'workspace_cold_retry',
      timers: { providerCreateRetryMs: MINUTE },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const firstAttempt = launchIdentity(provider);
    // The first attempt fails after committing its ref; cleanup stops that ref
    // and the reducer enters the short retry pause with a null ref.
    await waitFor(async () => {
      const state = await readState(stub);
      expect(state.allocationId).not.toBe(firstAttempt.allocationId);
      expect(state.providerRef).toBeNull();
    });
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    // A transient launch failure must retain the retry: a second attempt starts.
    await waitFor(() => expect(provider.createCalls).toBe(2));
    const view = (await stub.status({ sessionId: 'workspace_cold_retry' })).view;
    expect(view.state).not.toBe('failed');
  }, 20_000);
});

describe('SandboxControlV2 cold-start alarm', () => {
  const alarmScheduleLines = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls
      .map(([fields]) => fields as { diagnosticEvent?: string })
      .filter(fields => fields.diagnosticEvent === 'alarm_schedule');

  it('keeps an earlier pending alarm instead of re-arming it', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, {
      preparingRoute: 'waiting',
      preparingRouteDeadlineAt: Date.now() + TIMERS.routePreparationMs,
    });
    await awaitStarting(provider, stub);
    // The allocation owns its own deadlines, all later than this alarm, so a
    // constructor re-arm would move the alarm later and cancel its delivery.
    const pending = Date.now() + 10_000;
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(pending));
    const scheduled = vi.spyOn(logger, 'withFields');

    await evictDurableObject(stub);
    await readState(stub);

    expect(await readAlarm(stub)).toBe(pending);
    // A cold start that keeps the pending alarm writes nothing, so the
    // diagnostic stays at one line per write.
    expect(alarmScheduleLines(scheduled)).toEqual([]);
  });

  it('arms a missing alarm on a cold start', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const armed = await readAlarm(stub);
    expect(armed).not.toBeNull();
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    const scheduled = vi.spyOn(logger, 'withFields');

    await evictDurableObject(stub);
    await readState(stub);

    expect(await readAlarm(stub)).toBe(armed);
    expect(alarmScheduleLines(scheduled)).toEqual([
      expect.objectContaining({
        entrypoint: 'SandboxControl',
        objectName: SANDBOX_ID,
        source: 'cold_start',
        alarmAt: armed,
        replacedAt: null,
      }),
    ]);
  });

  it('records a task arm with the object and both instants', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const scheduled = vi.spyOn(logger, 'withFields');

    const written = await runInDurableObject(stub, async (instance, state) => {
      const stopped = initialAllocationState();
      seedAllocation(state, stopped);
      const later = Date.now() + 5 * MINUTE;
      await state.storage.setAlarm(later);
      const replacedAt = await state.storage.getAlarm();
      await rearm(instance);
      return { replacedAt, alarmAt: await state.storage.getAlarm() };
    });

    expect(written.replacedAt).not.toBeNull();
    expect(written.alarmAt).not.toBe(written.replacedAt);
    expect(alarmScheduleLines(scheduled)).toEqual([
      expect.objectContaining({
        entrypoint: 'SandboxControl',
        objectName: SANDBOX_ID,
        source: 'arm',
        alarmAt: written.alarmAt,
        replacedAt: written.replacedAt,
      }),
    ]);
  });

  it('keeps a stopped allocation retry across a cold start and starts it on the alarm', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, {
      preparingRoute: 'waiting',
      preparingRouteDeadlineAt: Date.now() + TIMERS.routePreparationMs,
    });
    await awaitStarting(provider, stub);
    // A stopped allocation with attempt time on its route retries every
    // providerCreateRetryMs. The incident re-armed this instant on each cold
    // start, so the retry never ran.
    const retryAt = await runInDurableObject(stub, async (instance, state) => {
      const stopped = initialAllocationState();
      seedAllocation(state, stopped);
      await rearm(instance);
      return state.storage.getAlarm();
    });
    expect(retryAt).not.toBeNull();
    expect(retryAt!).toBeGreaterThan(Date.now());
    expect(retryAt!).toBeLessThanOrEqual(Date.now() + TIMERS.providerCreateRetryMs);

    await evictDurableObject(stub);
    await readState(stub);
    expect(await readAlarm(stub)).toBe(retryAt);

    // The eviction drops the injected adapter; restore it to observe the create.
    await runInDurableObject(stub, async instance => {
      await instance.getAllocationState();
      installFakeProvider(instance, provider.adapter);
    });
    const creates = provider.createCalls;
    await runAlarm(stub);
    await waitFor(() => expect(provider.createCalls).toBe(creates + 1));
    expect(['creating', 'starting']).toContain((await readState(stub)).kind);
  });

  it('advances a later alarm to the stop that retires legacy credential grants', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const later = Date.now() + 5 * MINUTE;
    const armed = await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .update(routesTable)
        .set({ grant: '{"legacy":true}' })
        .where(eq(routesTable.session_id, 'waiting'));
      await state.storage.setAlarm(later);
      await restart(instance, state, fresh => installFakeProvider(fresh, provider.adapter));
      return state.storage.getAlarm();
    });

    expect(armed).not.toBeNull();
    expect(armed!).toBeLessThan(later);
    expect(armed!).toBeLessThanOrEqual(Date.now());
    expect((await readState(stub)).kind).toBe('stopping');
  });

  it('keeps an alarm that is already due when it retires legacy credential grants', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const armed = await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .update(routesTable)
        .set({ grant: '{"legacy":true}' })
        .where(eq(routesTable.session_id, 'waiting'));
      // The runtime clamps a past instant to now, so this is the due alarm.
      await state.storage.setAlarm(Date.now() - MINUTE);
      const due = await state.storage.getAlarm();
      await restart(instance, state, fresh => installFakeProvider(fresh, provider.adapter));
      return { due, after: await state.storage.getAlarm() };
    });

    expect(armed.due).not.toBeNull();
    expect(armed.after).toBe(armed.due);
  });

  it('keeps a recently due alarm when the cold-start stop instant is earlier', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.setAlarm(Date.now() - 1_000);
      const due = await state.storage.getAlarm();
      if (due === null) throw new Error('Expected a due alarm');
      const current = await instance.getAllocationState();
      seedAllocation(state, {
        ...current,
        kind: 'stopping',
        stopAttempt: 1,
        stopPending: true,
        stopAt: due - 1_000,
      });
      const writes: number[] = [];
      observeAlarmWrites(state, () => writes.push(Date.now()));
      await restart(instance, state, fresh => installFakeProvider(fresh, provider.adapter));
      return { due, after: await state.storage.getAlarm(), writes };
    });

    expect(outcome.after).toBe(outcome.due);
    expect(outcome.writes).toEqual([]);
  });
});

describe('SandboxControlV2 pending alarm', () => {
  it('keeps a due alarm when a heartbeat re-arm computes a later instant', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    await connectAndHello(provider, stub);
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.setAlarm(Date.now() - MINUTE);
      const due = await state.storage.getAlarm();
      const socket = state.getWebSockets()[0];
      if (!socket) throw new Error('Missing wrapper socket');
      const reArmed: Array<number | null> = [];
      // Each heartbeat refreshes lastFrameAt, so the recomputed watchdog
      // instant moves later. The due delivery must survive every re-arm.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await instance.webSocketMessage(
          socket,
          JSON.stringify({ type: 'heartbeat', active: true, degraded: false })
        );
        reArmed.push(await state.storage.getAlarm());
      }
      // The runtime clears the delivered alarm before it invokes the handler.
      await state.storage.deleteAlarm();
      await instance.alarm();
      return { due, reArmed, next: await state.storage.getAlarm() };
    });

    expect(outcome.due).not.toBeNull();
    expect(outcome.reArmed).toEqual([outcome.due, outcome.due, outcome.due]);
    expect(outcome.next).not.toBeNull();
    expect(outcome.next!).toBeGreaterThan(Date.now());
  }, 20_000);

  it('keeps a due alarm when a stopped route retry re-arms a later instant', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, {
      preparingRoute: 'waiting',
      preparingRouteDeadlineAt: Date.now() + TIMERS.routePreparationMs,
    });
    await awaitStarting(provider, stub);
    const creates = provider.createCalls;
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      seedAllocation(state, initialAllocationState());
      await state.storage.setAlarm(Date.now() - MINUTE);
      const due = await state.storage.getAlarm();
      const reArmed: Array<number | null> = [];
      // A stopped allocation with a retryable route computes a fresh
      // now + providerCreateRetryMs on every event.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await instance.endWakeup('waiting', `wakeup-${attempt}`);
        reArmed.push(await state.storage.getAlarm());
      }
      // The runtime clears the delivered alarm before it invokes the handler.
      await state.storage.deleteAlarm();
      await instance.alarm();
      return { due, reArmed, next: await state.storage.getAlarm() };
    });

    expect(outcome.due).not.toBeNull();
    expect(outcome.reArmed).toEqual([outcome.due, outcome.due, outcome.due]);
    // The kept delivery runs the route retry the alarm was armed for.
    await waitFor(() => expect(provider.createCalls).toBe(creates + 1));
    expect(outcome.next).not.toBeNull();
    expect(outcome.next!).toBeGreaterThan(Date.now());
  }, 20_000);

  it('skips wakeup reconciliation on the first alarm after a cold-start reconcile', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    type WakeupInternals = {
      reconcileWakeups(): Promise<void>;
      bumpWakeupRevision(): void;
    };
    const internals = SandboxControlV2.prototype as unknown as WakeupInternals;
    const originalReconcile = internals.reconcileWakeups;
    const originalBump = internals.bumpWakeupRevision;
    let reconciles = 0;
    vi.spyOn(internals, 'reconcileWakeups').mockImplementation(async function (
      this: SandboxControlV2
    ) {
      reconciles += 1;
      await originalReconcile.call(this);
      // A wakeup applied or ended by the reconcile advances the revision it used to compare.
      originalBump.call(this);
    });
    await runInDurableObject(stub, async (instance, state) => {
      const fresh = await restart(instance, state, next =>
        installFakeProvider(next, provider.adapter)
      );
      expect(reconciles).toBe(1);
      await fresh.alarm();
      expect(reconciles).toBe(1);
      await fresh.alarm();
      expect(reconciles).toBe(2);
    });
  });

  it('reconciles on the first alarm after a wakeup mutation following cold start', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    type WakeupInternals = {
      reconcileWakeups(): Promise<void>;
    };
    const internals = SandboxControlV2.prototype as unknown as WakeupInternals;
    const originalReconcile = internals.reconcileWakeups;
    let reconciles = 0;
    vi.spyOn(internals, 'reconcileWakeups').mockImplementation(async function (
      this: SandboxControlV2
    ) {
      reconciles += 1;
      await originalReconcile.call(this);
    });
    await runInDurableObject(stub, async (instance, state) => {
      const fresh = await restart(instance, state, next =>
        installFakeProvider(next, provider.adapter)
      );
      expect(reconciles).toBe(1);
      await fresh.endWakeup('sess-none', 'wakeup-none');
      await fresh.alarm();
      expect(reconciles).toBe(2);
    });
  });

  it('advances a later alarm to an earlier stop on a non-handler re-arm', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const later = Date.now() + 5 * MINUTE;
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .update(routesTable)
        .set({ grant: '{"legacy":true}' })
        .where(eq(routesTable.session_id, 'waiting'));
      // Keep the stop alarm in the future so the runtime does not deliver it while the test
      // observes a routine re-arm; an already-due alarm is clamped to a new instant when armed.
      const current = await instance.getAllocationState();
      const stopAt = Date.now() + TIMERS.providerStopAttemptMs;
      seedAllocation(state, {
        ...initialAllocationState(),
        kind: 'stopping',
        allocationId: current.allocationId,
        providerRef: current.providerRef,
        stopAttempt: 1,
        stopPending: true,
        stopAt,
      });
      await state.storage.setAlarm(later);
      const fresh = await restart(instance, state, next =>
        installFakeProvider(next, provider.adapter)
      );
      const armed = await state.storage.getAlarm();
      // A routine re-arm must not push the urgent stop back.
      await fresh.endWakeup('waiting', 'wakeup-1');
      return {
        armed,
        after: await state.storage.getAlarm(),
        kind: (await fresh.getAllocationState()).kind,
      };
    });

    expect(outcome.armed).not.toBeNull();
    expect(outcome.armed!).toBeLessThan(later);
    expect(outcome.after).toBe(outcome.armed);
    expect(outcome.kind).toBe('stopping');
  }, 20_000);
});
