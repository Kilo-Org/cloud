import { env, runInDurableObject } from 'cloudflare:test';
import type { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { expect, onTestFinished, vi } from 'vitest';
import type { AllocationState } from '../../../src/control-plane/sandbox/allocation.js';
import { upsertAllocationState } from '../../../src/control-plane/sandbox/allocation-store.js';
import { MAINTENANCE_ALARM_AT_KEY } from '../../../src/control-plane/socket-alarm.js';
import { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type { createAwsSandboxEgress } from '../../../src/egress/aws-sandbox-context.js';
import type { ProviderAdapter } from '../../../src/sandbox-control/provider.js';
import { resolveControlPlaneTimers } from '../../../src/shared/control-plane-timers.js';
import { waitFor } from '../wait-for.js';

/*
 * What a test knows about the inside of the Sandbox DO lives in this file, so moving code out of
 * the DO changes this file and no test body.
 */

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
 * Makes the `call`th `getAlarm` or `setAlarm` the DO makes from now on throw `failure`, as a
 * storage outage does; every other call reaches storage. `fired()` says whether it has thrown, so a
 * test can tell the failure hit the step it meant.
 */
export function failAlarmCall(
  state: DurableObjectState,
  method: 'getAlarm' | 'setAlarm',
  call: number,
  failure: Error
): { fired(): boolean } {
  const storage = state.storage;
  const original = storage[method];
  let calls = 0;
  let fired = false;
  Object.assign(storage, {
    [method]: (...args: unknown[]) => {
      calls++;
      if (calls !== call) return Reflect.apply(original, storage, args) as Promise<unknown>;
      fired = true;
      return Promise.reject(failure);
    },
  });
  onTestFinished(() => {
    Object.assign(storage, { [method]: original });
  });
  return { fired: () => fired };
}

/**
 * Holds the DO's serial queue until the returned function is called: a queued billing read waits
 * on `adapter`, the fake the DO uses. Queued work started meanwhile runs only after the release.
 * The DO needs a provider pin, which a started allocation has. It fails if the hold does not
 * hold, so a test that a call never waits on the queue cannot pass by default.
 */
export async function holdQueue(
  instance: SandboxControlV2,
  adapter: ProviderAdapter
): Promise<() => Promise<void>> {
  const original = adapter.getBillingProjection;
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<'entered'>();
  adapter.getBillingProjection = async () => {
    entered.resolve('entered');
    await held.promise;
    return undefined;
  };
  const read = instance.getWorkspaceBillingProjection();
  const release = async () => {
    held.resolve();
    try {
      await read;
    } finally {
      adapter.getBillingProjection = original;
    }
  };
  // A hold that does not hold puts the adapter back before it fails, whatever the read answered.
  const fail = async (message: string, cause?: unknown): Promise<never> => {
    await release().catch(() => undefined);
    throw new Error(message, { cause });
  };
  const first = await Promise.race([entered.promise, read]).catch((error: unknown) => error);
  if (first !== 'entered')
    return fail(
      'holdQueue: the billing read answered without the provider; is there a pin?',
      first
    );
  // A read that waits on the queue must not answer while it is held; a refusal is an answer too.
  const probe = instance.getWrapperId().then(
    () => 'answered' as const,
    () => 'answered' as const
  );
  const wait = new Promise<'held'>(resolve => setTimeout(() => resolve('held'), 50));
  if ((await Promise.race([probe, wait])) !== 'held')
    return fail('holdQueue: a queued read answered while the billing read held the queue');
  return release;
}

/**
 * Starts `call` and resolves once it has put a task on the serial queue, or has answered without
 * one. With the queue held, that task waits, so a change made then is seen only by the call's
 * queued checks, never by the checks it makes before the queue.
 */
export async function startQueued<T>(
  instance: SandboxControlV2,
  call: () => Promise<T>
): Promise<{ answer: Promise<T> }> {
  const operations = instance['operations'];
  const tail = operations.tail;
  const answer = call();
  let answered = false;
  void answer.then(
    () => (answered = true),
    () => (answered = true)
  );
  await waitFor(() => expect(operations.tail !== tail || answered).toBe(true), { interval: 5 });
  return { answer };
}

/** Whether a step is expected to start background work: a wait on none would prove nothing. */
export type Background = 'some' | 'none';

/**
 * Collects the work the DO starts in the background from now on, which is everything it hands to
 * `ctx.waitUntil`: a create or stop attempt, an idle capture, a sweep. `settled()` resolves once
 * all of it has finished, including background work started by that work, so a test waits on this
 * instead of reading the DO's in-flight fields. Install it before the call that starts the work.
 *
 * `settled()` fails when nothing was collected since the last call, since a check after it would
 * then hold however long the work takes, as when moved code holds its own bound `waitUntil`. Pass
 * `'none'` where starting nothing is the expected outcome; it fails if anything was collected.
 * `stop()` puts back the `waitUntil` it wrapped, so watchers do not stack. A watcher stopped while
 * a later one still wraps it stays in place and only passes work on, so it never removes the later
 * one; a second `stop()` does nothing.
 */
export function watchBackground(state: DurableObjectState): {
  settled(expected?: Background): Promise<void>;
  stop(): void;
} {
  const pending = new Set<Promise<void>>();
  let collected = 0;
  let stopped = false;
  const wrapped = Object.getOwnPropertyDescriptor(state, 'waitUntil');
  const waitUntil = state.waitUntil.bind(state);
  const watcher: DurableObjectState['waitUntil'] = work => {
    waitUntil(work);
    if (stopped) return;
    collected += 1;
    const done = Promise.resolve(work).then(
      () => undefined,
      () => undefined
    );
    pending.add(done);
    void done.then(() => pending.delete(done));
  };
  state.waitUntil = watcher;
  return {
    async settled(expected = 'some') {
      while (pending.size > 0) await Promise.all([...pending]);
      const count = collected;
      collected = 0;
      if (expected === 'some' && count === 0)
        throw new Error(
          'watchBackground: no background work started, so there was none to wait for'
        );
      if (expected === 'none' && count > 0)
        throw new Error(`watchBackground: expected no background work, but ${count} started`);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (state.waitUntil !== watcher) return;
      if (wrapped === undefined) Reflect.deleteProperty(state, 'waitUntil');
      else Object.defineProperty(state, 'waitUntil', wrapped);
    },
  };
}

/** Each env object's keys as they were before the running test first set them. */
const envBeforeTest = new WeakMap<object, Map<string, PropertyDescriptor | undefined>>();

/**
 * Sets `patch` on the DO's env object itself, so whatever holds that object sees it. The test
 * Worker hands one env object to every DO and to the test, so they all see the keys: they go back
 * to their values from before the test when it ends, or from before this call when the returned
 * function is called.
 */
export function setEnv(instance: SandboxControlV2, patch: Record<string, unknown>): () => void {
  const target = instance['env'] as unknown as Record<string, unknown>;
  let beforeTest = envBeforeTest.get(target);
  if (beforeTest === undefined) {
    const saved = new Map<string, PropertyDescriptor | undefined>();
    beforeTest = saved;
    envBeforeTest.set(target, saved);
    onTestFinished(() => {
      envBeforeTest.delete(target);
      restoreKeys(target, saved);
    });
  }
  const beforeCall = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(patch)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    beforeCall.set(key, descriptor);
    if (!beforeTest.has(key)) beforeTest.set(key, descriptor);
  }
  Object.assign(target, patch);
  return () => restoreKeys(target, beforeCall);
}

function restoreKeys(
  target: Record<string, unknown>,
  saved: Map<string, PropertyDescriptor | undefined>
): void {
  for (const [key, descriptor] of saved) {
    if (descriptor === undefined) Reflect.deleteProperty(target, key);
    else Object.defineProperty(target, key, descriptor);
  }
}

/** Makes the DO check status socket sessions against `fixture`'s revocation feed. */
export function installUtsFixture(
  instance: SandboxControlV2,
  fixture: Pick<Awaited<ReturnType<typeof createUtsFixture>>, 'environment' | 'feed'>
): void {
  setEnv(instance, { ENVIRONMENT: fixture.environment, UTS_FEED: fixture.feed });
}

/**
 * When the stored alarm owes a full maintenance pass: an alarm that comes earlier only for status
 * sockets rechecks them and skips the pass. `undefined` when none was ever saved.
 */
export function maintenanceAlarmAt(state: DurableObjectState): number | null | undefined {
  return state.storage.kv.get<number | null>(MAINTENANCE_ALARM_AT_KEY);
}

/** Stores the alarm and the maintenance pass it owes, as an earlier arm left them. */
export async function seedAlarm(
  state: DurableObjectState,
  alarm: number | null,
  maintenanceAt: number | null | undefined
): Promise<void> {
  if (alarm === null) await state.storage.deleteAlarm();
  else await state.storage.setAlarm(alarm);
  if (maintenanceAt === undefined) state.storage.kv.delete(MAINTENANCE_ALARM_AT_KEY);
  else state.storage.kv.put(MAINTENANCE_ALARM_AT_KEY, maintenanceAt);
}

/**
 * Delivers the alarm as the runtime does (the stored alarm is cleared first), with the clock at
 * `at` when given, and waits for the background work the handler started. Pass `'none'` when the
 * alarm is expected to start none.
 */
export async function alarmAt(
  stub: DurableObjectStub<SandboxControlV2>,
  at?: number,
  background: Background = 'some'
): Promise<void> {
  const fakeClock = at !== undefined && !vi.isFakeTimers();
  if (fakeClock) vi.useFakeTimers({ toFake: ['Date'] });
  if (at !== undefined) vi.setSystemTime(at);
  try {
    await runInDurableObject(stub, async (instance, state) => {
      const watch = watchBackground(state);
      try {
        await state.storage.deleteAlarm();
        await instance.alarm();
        await watch.settled(background);
      } finally {
        watch.stop();
      }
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
 * start-up again. `reinstall` sets its seams before that start-up reaches the provider. The stub
 * still routes to the old instance, so read the fresh one's memory through the returned instance.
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
