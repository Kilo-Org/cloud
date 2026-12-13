import { env, runInDurableObject } from 'cloudflare:test';
import type { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { expect, vi } from 'vitest';
import type { AllocationState } from '../../../src/control-plane/sandbox/allocation.js';
import { upsertAllocationState } from '../../../src/control-plane/sandbox/allocation-store.js';
import { MAINTENANCE_ALARM_AT_KEY } from '../../../src/control-plane/socket-alarm.js';
import type { StoredProviderPin } from '../../../src/control-plane/sandbox/provider-adapters.js';
import { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type { createAwsSandboxEgress } from '../../../src/egress/aws-sandbox-context.js';
import type { ProviderAdapter } from '../../../src/sandbox-control/provider.js';
import { resolveControlPlaneTimers } from '../../../src/shared/control-plane-timers.js';
import { waitFor } from '../wait-for.js';

/*
 * What a test knows about the inside of the Sandbox DO lives in this file, so moving code out of
 * the DO changes this file and no test body.
 */

/**
 * Makes the DO use `adapter` from now on. The constructor already built the default pin's adapter,
 * so it is replaced as well as the factory. Pass `forPin` when each pin needs its own adapter.
 */
export function installFakeProvider(
  instance: SandboxControlV2,
  adapter: ProviderAdapter,
  forPin: (pin: StoredProviderPin) => ProviderAdapter = () => adapter
): void {
  instance.providerFor = forPin;
  (instance as unknown as { provider: ProviderAdapter }).provider = adapter;
}

/** Shortens timers for this instance; later calls add to earlier ones. */
export function setTimers(
  instance: SandboxControlV2,
  overrides: NonNullable<SandboxControlV2['timerOverrides']>
): void {
  instance.timerOverrides = { ...instance.timerOverrides, ...overrides };
}

/** Answers the v1 compute admission check with `admit` instead of billing. */
export function setComputeAdmission(
  instance: SandboxControlV2,
  admit: () => ReturnType<SandboxControlV2['computeAdmissionFor']>
): void {
  instance.computeAdmissionFor = admit;
}

/** Replaces the DO's AWS egress admission, so a test controls the instance proof it checks. */
export function installAwsEgressAdmission(
  instance: SandboxControlV2,
  admission: ReturnType<typeof createAwsSandboxEgress>
): void {
  Reflect.set(instance, 'awsEgressAdmission', admission);
}

/** The DO's SQLite tables, which are a contract with stored objects, read the way the DO reads them. */
export function sandboxDb(state: DurableObjectState) {
  return drizzle(state.storage, { logger: false });
}

/** The timers the DO runs with in the test Worker, before any `setTimers`. */
export function defaultTimers() {
  return resolveControlPlaneTimers(env as unknown as Record<string, string | undefined>).sandbox;
}

/** Writes the allocation row, to reach a state no RPC produces. */
export function seedAllocation(state: DurableObjectState, allocation: AllocationState): void {
  upsertAllocationState(sandboxDb(state), allocation);
}

/**
 * Re-arms the alarm from the stored state, on the serial queue. Ending a wakeup nobody holds only
 * records a settled-wakeup marker that the wakeup policy prunes on its own.
 */
export function rearm(instance: SandboxControlV2): Promise<void> {
  return instance.endWakeup('sess-none', 'wakeup-none');
}

/**
 * Makes every write to the DO's open sockets throw, as a write to a socket that just closed does,
 * until the returned function restores them.
 */
export function failSocketWrites(state: DurableObjectState): () => void {
  const sockets = state.getWebSockets();
  for (const ws of sockets) {
    ws.send = () => {
      throw new Error('socket closed');
    };
  }
  return () => {
    for (const ws of sockets) Reflect.deleteProperty(ws, 'send');
  };
}

/**
 * Makes every SQL statement the DO runs throw `failure`, as a storage outage does, until the
 * returned function restores them.
 */
export function failSql(state: DurableObjectState, failure: Error): () => void {
  const sql = state.storage.sql;
  sql.exec = () => {
    throw failure;
  };
  return () => {
    Reflect.deleteProperty(sql, 'exec');
  };
}

/**
 * Holds the DO's serial queue until the returned function is called: a queued billing read waits
 * on `adapter`, the fake the DO uses. Queued work started meanwhile runs only after the release.
 * The DO needs a provider pin, which a started allocation has.
 */
export async function holdQueue(
  instance: SandboxControlV2,
  adapter: ProviderAdapter
): Promise<() => Promise<void>> {
  const original = adapter.getBillingProjection;
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  adapter.getBillingProjection = async () => {
    entered.resolve();
    await held.promise;
    return undefined;
  };
  const read = instance.getWorkspaceBillingProjection();
  await entered.promise;
  return async () => {
    held.resolve();
    await read;
    adapter.getBillingProjection = original;
  };
}

/**
 * Collects the work the DO starts in the background from now on, which is everything it hands to
 * `ctx.waitUntil`: a create or stop attempt, an idle capture, a sweep. `settled()` resolves once
 * all of it has finished, including background work started by that work, so a test waits on this
 * instead of reading the DO's in-flight fields. Install it before the call that starts the work.
 */
export function watchBackground(state: DurableObjectState): { settled(): Promise<void> } {
  const pending = new Set<Promise<void>>();
  const waitUntil = state.waitUntil.bind(state);
  state.waitUntil = work => {
    waitUntil(work);
    const done = Promise.resolve(work).then(
      () => undefined,
      () => undefined
    );
    pending.add(done);
    void done.then(() => pending.delete(done));
  };
  return {
    async settled() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}

/** Makes the DO check status socket sessions against `fixture`'s revocation feed. */
export function installUtsFixture(
  instance: SandboxControlV2,
  fixture: Pick<Awaited<ReturnType<typeof createUtsFixture>>, 'environment' | 'feed'>
): void {
  Object.assign(instance['env'], { ENVIRONMENT: fixture.environment, UTS_FEED: fixture.feed });
}

/**
 * When the stored alarm owes a full maintenance pass: an alarm that comes earlier only for status
 * sockets rechecks them and skips the pass. `undefined` when none was ever saved.
 */
export function maintenanceAlarmAt(state: DurableObjectState): number | null | undefined {
  return state.storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY);
}

/**
 * Delivers the alarm as the runtime does (the stored alarm is cleared first), with the clock at
 * `at` when given, and waits for the background work the handler started.
 */
export async function alarmAt(
  stub: DurableObjectStub<SandboxControlV2>,
  at?: number
): Promise<void> {
  const fakeClock = at !== undefined && !vi.isFakeTimers();
  if (fakeClock) vi.useFakeTimers({ toFake: ['Date'] });
  if (at !== undefined) vi.setSystemTime(at);
  try {
    await runInDurableObject(stub, async (instance, state) => {
      const background = watchBackground(state);
      await state.storage.deleteAlarm();
      await instance.alarm();
      await background.settled();
    });
  } finally {
    if (fakeClock) vi.useRealTimers();
  }
}

/**
 * Stops the allocation as its own deadline does: a `starting` one misses its first connect, and one
 * whose wrapper the test closed misses its reconnect. Only that deadline moves back, so route
 * deadlines keep their real time; the alarm then stops the allocation through the provider.
 */
export async function expireAllocation(stub: DurableObjectStub<SandboxControlV2>): Promise<void> {
  await waitFor(async () =>
    expect(['starting', 'disconnected']).toContain((await stub.getAllocationState()).kind)
  );
  await runInDurableObject(stub, async (instance, state) => {
    const current = await instance.getAllocationState();
    if (current.kind === 'starting') {
      seedAllocation(state, { ...current, firstConnectDeadlineAt: Date.now() });
    } else if (current.kind === 'disconnected') {
      seedAllocation(state, { ...current, lastFrameAt: Date.now() - defaultTimers().reconnectMs });
    } else {
      throw new Error(`No deadline of its own stops a ${current.kind} allocation`);
    }
  });
  await alarmAt(stub);
}

/**
 * A second instance over the same storage, as after an eviction: its constructor runs the storage
 * start-up again. `reinstall` sets its seams before that start-up reaches the provider.
 */
export async function restart(
  instance: SandboxControlV2,
  state: DurableObjectState,
  reinstall: (fresh: SandboxControlV2) => void
): Promise<SandboxControlV2> {
  const fresh = new SandboxControlV2(state, instance['env']);
  reinstall(fresh);
  await fresh.getAllocationState();
  return fresh;
}
