import { env, runInDurableObject } from 'cloudflare:test';
import type { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { expect, onTestFinished, vi } from 'vitest';
import type { AllocationState } from '../../../src/control-plane/sandbox/allocation.js';
import {
  readProviderPinJson,
  upsertAllocationState,
} from '../../../src/control-plane/sandbox/allocation-store.js';
import {
  markSandboxProcessRunning,
  readSandboxProcess,
  recordSandboxProcessSignal,
  recordSandboxProcessStart,
} from '../../../src/control-plane/sandbox/sandbox-processes.js';
import { MAINTENANCE_ALARM_AT_KEY } from '../../../src/control-plane/socket-alarm.js';
import { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type { SandboxSessionV2 } from '../../../src/control-plane/session/session-do.js';
import {
  readWorkspaceNetworkSecretGrants,
  replaceWorkspaceNetworkSecretGrants,
} from '../../../src/control-plane/sandbox/network-secret-snapshot.js';
import {
  issueWorkspacePrepareGrant,
  readWorkspacePrepareGrant,
} from '../../../src/control-plane/sandbox/workspace-grant.js';
import {
  adoptWorkspaceSpec,
  beginWorkspacePrepare,
  readWorkspaceSpec,
} from '../../../src/control-plane/sandbox/workspace-spec.js';
import type { createAwsSandboxEgress } from '../../../src/egress/aws-sandbox-context.js';
import type { ProviderAdapter } from '../../../src/sandbox-control/provider.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  type ControlPlaneWorkspaceStoppedPayload,
} from '../../../src/shared/control-plane-protocol.js';
import { resolveControlPlaneTimers } from '../../../src/shared/control-plane-timers.js';
import { waitFor } from '../wait-for.js';
import {
  createFakeCredentialBroker,
  FAKE_DOWNLOADED_RUNTIME_ENV,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
} from './fake-credentials.js';
import { createRuntimeProxyMintingPeer, FakeSessionPeer } from './fake-session-peer.js';
import { FakeWrapper } from './fake-wrapper.js';
import { installFakeProvider } from './sandbox-seams.js';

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

/** The provider pin the DO stored in its allocation row, parsed from the stored JSON. */
export async function storedProviderPin(state: DurableObjectState): Promise<unknown> {
  const raw = await readProviderPinJson(sandboxDb(state));
  return typeof raw === 'string' ? JSON.parse(raw) : null;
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
  const original = adapter.getBillingProjection?.bind(adapter);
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
export function setEnv(
  instance: SandboxControlV2 | SandboxSessionV2,
  patch: Record<string, unknown>
): () => void {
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

/**
 * One of the DO's sockets by what it is to the DO: the wrapper socket bound by a hello, a wrapper
 * socket still waiting for its hello, or a status socket.
 */
export type SocketRole = 'bound' | 'unbound' | 'status';

function openSockets(state: DurableObjectState, role: SocketRole): WebSocket[] {
  return state.getWebSockets().filter(ws => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    const status = state.getTags(ws).includes('sandbox-status');
    if (role === 'status' || status) return role === 'status' && status;
    const attachment = ws.deserializeAttachment() as {
      connectionId?: unknown;
      helloDeadlineAt?: unknown;
    } | null;
    return role === 'bound'
      ? attachment?.connectionId !== undefined
      : attachment?.helloDeadlineAt !== undefined;
  });
}

/** How many of the DO's sockets of `role` are open, as the DO sees them. */
export function countOpenSockets(
  stub: DurableObjectStub<SandboxControlV2>,
  role: SocketRole
): Promise<number> {
  return runInDurableObject(stub, (_instance, state) => openSockets(state, role).length);
}

function socketOf(state: DurableObjectState, role: SocketRole): WebSocket {
  const sockets = openSockets(state, role);
  const [socket] = sockets;
  if (sockets.length !== 1 || socket === undefined)
    throw new Error(`Expected one ${role} socket, found ${sockets.length}`);
  return socket;
}

/**
 * Hands `message` to the DO as the runtime does when it arrives on the socket of `role`, and
 * resolves once the DO has handled it (a hello up to its welcome) and the background work it
 * started has settled; `background` says whether it is expected to start any. Returns the frames
 * the DO wrote to that socket meanwhile, so a test sees a missing reply without waiting for one.
 */
export async function deliverFrame(
  stub: DurableObjectStub<SandboxControlV2>,
  role: SocketRole,
  message: unknown,
  background: Background
): Promise<unknown[]> {
  return runInDurableObject(stub, async (instance, state) => {
    const socket = socketOf(state, role);
    const sent: unknown[] = [];
    const decoder = new TextDecoder();
    const send = socket.send.bind(socket);
    socket.send = data => {
      if (data instanceof Blob) throw new Error('JSON socket frames must be text');
      sent.push(JSON.parse(typeof data === 'string' ? data : decoder.decode(data)));
      send(data);
    };
    const watch = watchBackground(state);
    try {
      await instance.webSocketMessage(
        socket,
        typeof message === 'string' || message instanceof ArrayBuffer
          ? message
          : JSON.stringify(message)
      );
      await watch.settled(background);
    } finally {
      watch.stop();
      Reflect.deleteProperty(socket, 'send');
    }
    return sent;
  });
}

/** Stores a process the wrapper was asked to start for `allocationId`, before its start is acknowledged. */
export function seedProcess(state: DurableObjectState, pid: string, allocationId: string): void {
  recordSandboxProcessStart(sandboxDb(state), {
    pid,
    idempotencyKey: null,
    requestSha256: null,
    argv: ['sleep', '1'],
    cwd: null,
    allocationGeneration: allocationId,
    startedAt: Date.now(),
  });
}

/** The stored process `pid`, as the DO reads it. */
export function readProcess(state: DurableObjectState, pid: string) {
  return readSandboxProcess(sandboxDb(state), pid);
}

/** Gives a running process `pid` a signal the wrapper has not confirmed by `expiresAt`. */
export function seedProcessSignal(
  state: DurableObjectState,
  pid: string,
  allocationId: string,
  expiresAt: number
): void {
  seedProcess(state, pid, allocationId);
  const db = sandboxDb(state);
  markSandboxProcessRunning(db, pid, allocationId);
  recordSandboxProcessSignal(db, {
    pid,
    signal: 'SIGTERM',
    expiresAt,
    requestId: `signal-${pid}`,
    allocationId,
  });
}

/** Stores a sandbox v1 workspace preparing one attempt with deadline `deadlineAt`. */
export function seedWorkspacePrepare(
  state: DurableObjectState,
  input: {
    workspaceId: string;
    directory: string;
    userId: string;
    allocationGeneration: string;
    deadlineAt: number;
  }
): void {
  const db = sandboxDb(state);
  adoptWorkspaceSpec(db, {
    workspaceId: input.workspaceId,
    contract: 'sandbox_v1',
    origin: 'sandbox-v1',
    spec: {
      mode: 'blank',
      directory: input.directory,
      owner: { userId: input.userId, orgId: null },
      provider: 'kilo-managed',
      providerBinding: { kind: 'cloudflare-containers' },
      allocation: 'cloudflare-containers-standard-3',
      payer: { type: 'user', id: input.userId },
      placement: {},
      repositories: [],
      environment: null,
      environmentSetupCommandCount: 0,
      environmentId: null,
      profileId: null,
      label: null,
      idleTimeoutMs: null,
    },
  });
  beginWorkspacePrepare(db, {
    allocationGeneration: input.allocationGeneration,
    deadlineAt: input.deadlineAt,
  });
}

/** Stores a setup/Git grant and its paired workspace network-secret grant. */
export function seedWorkspacePrepareGrant(
  state: DurableObjectState,
  input: { workspaceId: string; sandboxId: string; expiresAt: number }
): void {
  const db = sandboxDb(state);
  replaceWorkspaceNetworkSecretGrants(db, {
    workspaceId: input.workspaceId,
    sandboxId: input.sandboxId,
    secrets: {
      SERVICE_TOKEN: {
        envelope: {
          encryptedData: 'invented-ciphertext',
          encryptedDEK: 'invented-key',
          algorithm: 'rsa-aes-256-gcm',
          version: 1,
        },
        allowedHosts: ['api.example.com'],
      },
    },
    excludedUrls: [],
  });
  issueWorkspacePrepareGrant(db, {
    workspaceId: input.workspaceId,
    gitHost: null,
    networkSecretNames: ['SERVICE_TOKEN'],
    issuedAt: input.expiresAt - 1,
    expiresAt: input.expiresAt,
  });
}

/** The stored workspace preparation state and its paired grants. */
export function readWorkspaceObligations(state: DurableObjectState, workspaceId: string) {
  const db = sandboxDb(state);
  return {
    workspace: readWorkspaceSpec(db),
    grant: readWorkspacePrepareGrant(db),
    networkSecretGrants: readWorkspaceNetworkSecretGrants(db, workspaceId),
  };
}

/** Stores a workspace stop the chat's Session DO has not acknowledged, sent again at `dueAt`. */
export function seedPendingWorkspaceStop(
  state: DurableObjectState,
  sessionId: string,
  payload: ControlPlaneWorkspaceStoppedPayload,
  dueAt: number
): void {
  state.storage.kv.put(`control_plane_pending_workspace_stop/${sessionId}`, { payload, dueAt });
}

type RetainedDeletion = { generation: string; allocationId: string | null; retryAt: number };
const RETAINED_WORKSPACE_DELETION_KEY = 'retained_workspace_deletion';

/** Stores a retained provider disk still to destroy, tried again at `retryAt`. */
export function seedRetainedDeletion(state: DurableObjectState, deletion: RetainedDeletion): void {
  state.storage.kv.put(RETAINED_WORKSPACE_DELETION_KEY, deletion);
}

/** The retained provider disk still to destroy, if any. */
export function readRetainedDeletion(state: DurableObjectState): RetainedDeletion | undefined {
  return state.storage.kv.get<RetainedDeletion>(RETAINED_WORKSPACE_DELETION_KEY);
}

const WORKSPACE_DELETION_RETRY_AT_KEY = 'workspace_deletion_retry_at';

/** Stores when the alarm next retries a workspace deletion that has not finished. */
export function seedWorkspaceDeletionRetry(state: DurableObjectState, retryAt: number): void {
  state.storage.kv.put(WORKSPACE_DELETION_RETRY_AT_KEY, retryAt);
}

/** When the alarm next retries a workspace deletion, if one is recorded. */
export function readWorkspaceDeletionRetry(state: DurableObjectState): number | undefined {
  return state.storage.kv.get<number>(WORKSPACE_DELETION_RETRY_AT_KEY);
}

/** Calls `observe` with the instant each time the DO writes the alarm, until the test ends. */
export function observeAlarmWrites(
  state: DurableObjectState,
  observe: (at: number | Date) => void
): void {
  const storage = state.storage;
  const setAlarm = storage.setAlarm.bind(storage);
  Object.assign(storage, {
    setAlarm: (...args: Parameters<DurableObjectStorage['setAlarm']>) => {
      observe(args[0]);
      return setAlarm(...args);
    },
  });
  onTestFinished(() => {
    Object.assign(storage, { setAlarm });
  });
}

/**
 * Makes the next read of every socket (no tag) throw once. In an alarm run that read is the sweep
 * that closes wrapper candidates past their hello deadline.
 */
export function failFirstSocketSweep(state: DurableObjectState): void {
  const getWebSockets = state.getWebSockets.bind(state);
  let failed = false;
  Object.assign(state, {
    getWebSockets: (tag?: string) => {
      if (tag === undefined && !failed) {
        failed = true;
        throw new Error('socket sweep unavailable');
      }
      return getWebSockets(tag);
    },
  });
  onTestFinished(() => {
    Object.assign(state, { getWebSockets });
  });
}

const SANDBOX_OWNER = 'user_123';
const NATIVE_KILO_TOKEN =
  'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln';

/**
 * A sandbox with one preparing route for `sessionId`, on a fake provider whose `create` is
 * `create` when given. Returns once the route is prepared; the launch follows in the background.
 * The adapter can still be changed, since the DO holds this object.
 */
export async function startSandbox(
  sandboxId: string,
  sessionId: string,
  create?: ProviderAdapter['create']
) {
  const launchEnvs: Record<string, string>[] = [];
  const adapter: ProviderAdapter = {
    async ensureBillingAdmission() {},
    create: create ?? (async intent => ({ providerRef: `mem_${intent.intentId}` })),
    async launch(_ref, { env: launchEnv }) {
      launchEnvs.push({ ...launchEnv });
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop() {
      return 'terminal';
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  const kiloSessionId = 'ses_dddddddddddddddddddddddddd';
  const peer = new FakeSessionPeer();
  peer.runtimeProxyForSession = createRuntimeProxyMintingPeer(env, () => ({
    userId: SANDBOX_OWNER,
    kiloSessionId,
  }));
  const stub = (
    env as unknown as { SANDBOX_CONTROL: DurableObjectNamespace<SandboxControlV2> }
  ).SANDBOX_CONTROL.getByName(sandboxId);
  await runInDurableObject(stub, async instance => {
    await instance.getAllocationState();
    setEnv(instance, {
      GIT_TOKEN_SERVICE: createFakeCredentialBroker(),
      SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
      WORKER_URL: 'https://worker.example.com',
      ...FAKE_DOWNLOADED_RUNTIME_ENV,
    });
    instance.organizationMembershipFor = async () => true;
    installFakeProvider(instance, adapter);
    instance.sessionPeerFor = (_ownerId, id) => peer.forSession(id);
  });
  await stub.prepare({
    spec: {
      sessionId,
      kiloSessionId,
      directory: `/workspace/${sessionId}`,
      attemptId: `${sessionId}-requested`,
    },
    credentials: {
      userId: SANDBOX_OWNER,
      kiloSessionId,
      kiloToken: NATIVE_KILO_TOKEN,
      orgId: 'org_123',
      repository: { type: 'github' as const, repo: 'acme/widgets' },
      scopeId: sessionId,
    },
  });
  return { stub, peer, adapter, launchEnvs, kiloSessionId };
}

/**
 * `startSandbox` with a wrapper bound once the launch is done: the wrapper has read its welcome
 * and the route's `session.prepare`. `hello` adds fields to its hello.
 */
export async function startConnectedSandbox(
  sandboxId: string,
  sessionId: string,
  hello: Record<string, unknown> = {}
) {
  const sandbox = await startSandbox(sandboxId, sessionId);
  await waitFor(() => expect(sandbox.launchEnvs).toHaveLength(1));
  const credential = sandbox.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = sandbox.launchEnvs[0]?.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  const wrapper = await FakeWrapper.connect({ sandboxId, credential, runtimeInstructions: true });
  wrapper.send({
    type: 'hello',
    wrapperId: 'wr_1',
    allocationId,
    protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    ...hello,
  });
  expect(await wrapper.next()).toMatchObject({ type: 'welcome' });
  expect(await wrapper.next()).toMatchObject({ type: 'session.prepare' });
  return { ...sandbox, wrapper, credential, allocationId };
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
