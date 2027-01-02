import { env, reset, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, expect } from 'vitest';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import {
  allocation as allocationTable,
  routes as routesTable,
  scopeGrants as scopeGrantsTable,
} from '../../../src/control-plane/sandbox/sqlite-schema.js';
import { readScopeGrant } from '../../../src/control-plane/sandbox/scope-grants.js';
import type {
  ProviderAdapter,
  ProviderCreateIntent,
  StopResult,
} from '../../../src/sandbox-control/provider.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  type ControlPlaneRouteSpec,
} from '../../../src/shared/control-plane-protocol.js';
import { CONTROL_PLANE_TIMERS } from '../../../src/shared/control-plane-timers.js';
import {
  createFakeCredentialBroker,
  installFakeSandboxEnv,
  type FakeCredentialBroker,
} from './fake-credentials.js';
import { createRuntimeProxyMintingPeer, FakeSessionPeer } from './fake-session-peer.js';
import { FakeWrapper } from './fake-wrapper.js';
import { waitFor } from '../wait-for.js';
import { watchBackground } from './sandbox-control.js';
import { installFakeProvider } from './sandbox-seams.js';

export function registerSandboxControlV2RoutesCleanup(): void {
  afterEach(async () => {
    await reset();
  });
}

export const SANDBOX_ID = 'sbx__control_v2_routes';
export const SESSION = 'workspace_11111111-1111-1111-1111-111111111111';
export const outcomeMessageId = `msg_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
export const SESSION_NEXT = 'workspace_22222222-2222-2222-2222-222222222222';
export const SESSION_THIRD = 'workspace_33333333-3333-3333-3333-333333333333';
export const SHARED_DIRECTORY = '/workspace/shared';
export const NATIVE_KILO_TOKEN =
  'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln';
export const TIMERS = CONTROL_PLANE_TIMERS.sandbox;

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
export const sandboxNamespace = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace })
  .SANDBOX_CONTROL;

export type FakeProvider = {
  adapter: ProviderAdapter;
  createCalls: number;
  refs: string[];
  launchEnvs: Record<string, string>[];
  stopCalls: (string | null)[];
  leaseCalls: number[];
  stopGates: Array<(result: StopResult) => void>;
};

export function createFakeProvider(
  options: {
    gateStop?: boolean;
    failCreates?: number;
    /** Launch failures, in order, before a launch succeeds. */
    failLaunchErrors?: unknown[];
    /** Report a durable workspace record, so a create needs the failed attempt's teardown first. */
    retainedWorkspace?: boolean;
    /** Override the retained-workspace availability check, to model a teardown in progress. */
    retainedWorkspaceAvailable?: () => Promise<boolean>;
  } = {}
): FakeProvider {
  let remainingCreateFailures = options.failCreates ?? 0;
  const launchFailures = [...(options.failLaunchErrors ?? [])];
  const provider: FakeProvider = {
    adapter: null as unknown as ProviderAdapter,
    createCalls: 0,
    refs: [],
    launchEnvs: [],
    stopCalls: [],
    leaseCalls: [],
    stopGates: [],
  };
  provider.adapter = {
    async ensureBillingAdmission() {},
    async create(intent: ProviderCreateIntent) {
      provider.createCalls += 1;
      if (remainingCreateFailures > 0) {
        remainingCreateFailures -= 1;
        throw new Error('provider unavailable');
      }
      const ref = `mem_${intent.intentId}`;
      provider.refs.push(ref);
      return { providerRef: ref };
    },
    async launch(_ref, { env: launchEnv }) {
      provider.launchEnvs.push({ ...launchEnv });
      const failure = launchFailures.shift();
      if (failure !== undefined) throw failure;
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop(ref) {
      provider.stopCalls.push(ref);
      if (options.gateStop) {
        return new Promise<StopResult>(resolve => provider.stopGates.push(resolve));
      }
      return 'terminal';
    },
    async ensureLeaseAtLeast(_ref, minRemainingMs) {
      provider.leaseCalls.push(minRemainingMs);
    },
    async logs() {
      return '';
    },
    ...(options.retainedWorkspace
      ? {
          retainedWorkspace: {
            available: options.retainedWorkspaceAvailable ?? (async () => false),
            target: async () => undefined,
            destroy: async () => 'destroyed' as const,
          },
        }
      : {}),
  };
  return provider;
}

export function kiloSessionIdFor(sessionId: string): string {
  if (sessionId === SESSION_NEXT) return 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
  if (sessionId === SESSION_THIRD) return 'ses_cccccccccccccccccccccccccc';
  return 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
}

export function routeSpec(sessionId: string): ControlPlaneRouteSpec {
  return {
    sessionId,
    kiloSessionId: kiloSessionIdFor(sessionId),
    directory: `/workspace/${sessionId}`,
    attemptId: `${sessionId}-requested`,
  };
}

export function prepareInput(sessionId: string, createdOnPlatform?: string) {
  return {
    spec: routeSpec(sessionId),
    credentials: {
      userId: 'user_123',
      kiloSessionId: kiloSessionIdFor(sessionId),
      kiloToken: NATIVE_KILO_TOKEN,
      orgId: 'org_123',
      repository: { type: 'github' as const, repo: 'acme/widgets' },
      scopeId: sessionId,
      createdOnPlatform,
    },
  };
}

export function configuredPrepareInput(
  sessionId: string,
  directory: string,
  setupCommands: string[] = ['echo shared']
) {
  const input = prepareInput(sessionId);
  return {
    ...input,
    spec: {
      ...input.spec,
      directory,
      setupCommands,
      runtimeInstructions: [
        { name: 'profile-proof', content: 'SYNTHETIC_ENABLED_PROFILE_INSTRUCTION' },
      ],
      runtimeAgents: [{ slug: 'helper', name: 'Helper', config: {} }],
      modelContextLimits: { 'example/model': 50_000 },
      kiloCommands: [{ name: 'review', template: 'Review the change' }],
    },
    credentials: { ...input.credentials, scopeId: 'shared-worktree' },
  };
}

export async function patchGrant(
  stub: DurableObjectStub<SandboxControlV2>,
  sessionId: string,
  patch: (grant: Record<string, unknown>) => Record<string, unknown>
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
    const row = rows[0];
    if (row === undefined || row.grant === null) throw new Error('route has no grant');
    const existing = readScopeGrant(db, row.grant);
    if (existing === null) throw new Error('scope has no grant');
    await db
      .update(scopeGrantsTable)
      .set({ grant: JSON.stringify(patch(existing)) })
      .where(eq(scopeGrantsTable.id, row.grant));
  });
}

export function promptPayload(messageId: string) {
  return {
    messageId,
    turn: { type: 'prompt' as const, prompt: 'hello' },
    agent: { mode: 'code', model: 'test/model' },
  };
}

export function readState(stub: DurableObjectStub<SandboxControlV2>) {
  return stub.getAllocationState();
}

/**
 * Waits until the DO has handled every frame `wrapper` sent so far: frames arrive in order, so a
 * heartbeat sent after them persists only once they are handled.
 */
export async function framesHandled(
  stub: DurableObjectStub<SandboxControlV2>,
  wrapper: FakeWrapper
): Promise<void> {
  const before = (await readState(stub)).lastFrameAt ?? 0;
  await new Promise(resolve => setTimeout(resolve, 2));
  wrapper.heartbeat(true);
  await waitFor(async () => expect((await readState(stub)).lastFrameAt).toBeGreaterThan(before));
}

/** The notification losses the DO reported, from a `logger.withFields` spy. */
export function notificationLosses(fields: { mock: { calls: unknown[][] } }) {
  return fields.mock.calls
    .map(([entry]) => entry as Record<string, unknown>)
    .filter(entry => typeof entry.cause === 'string' && 'droppedCount' in entry);
}

export function readRouteRow(stub: DurableObjectStub<SandboxControlV2>, sessionId: string) {
  return runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
    return rows[0] ?? null;
  });
}

/** The stored grant's expiry, so a test can prove no re-issue replaced it. */
export function grantExpiry(stub: DurableObjectStub<SandboxControlV2>, sessionId: string) {
  return runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
    const id = rows[0]?.grant;
    if (id === null || id === undefined) throw new Error('route has no grant');
    return readScopeGrant(db, id)?.expiresAt ?? null;
  });
}

/** Grant scopes with a pending renewal retry. */

export async function setAllocationField(
  stub: DurableObjectStub<SandboxControlV2>,
  patch: Partial<{ last_activity_at: number; last_frame_at: number; create_deadline_at: number }>
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    await db.update(allocationTable).set(patch).where(eq(allocationTable.id, 'current'));
  });
}

export async function setRouteDeadline(
  stub: DurableObjectStub<SandboxControlV2>,
  sessionId: string,
  at: number
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    await db
      .update(routesTable)
      .set({ attempt_deadline_at: at })
      .where(eq(routesTable.session_id, sessionId));
  });
}

export async function runAlarm(stub: DurableObjectStub<SandboxControlV2>): Promise<void> {
  await runInDurableObject(stub, async (instance, state) => {
    // The runtime clears the delivered alarm before it invokes the handler.
    await state.storage.deleteAlarm();
    await instance.alarm();
  });
}

/**
 * Waits for the storage pause at `retries` and returns the instant it was
 * scheduled for, so the test can drive the clock to the real alarm.
 */
export async function waitForStoragePause(
  stub: DurableObjectStub<SandboxControlV2>,
  retries: number
): Promise<number> {
  let alarm: number | null = null;
  await waitFor(async () => {
    expect((await readState(stub)).createStorageRetry).toMatchObject({ retries, paused: true });
    alarm = await readAlarm(stub);
    expect(alarm).not.toBeNull();
  });
  if (alarm === null) throw new Error('Missing storage pause alarm');
  return alarm;
}

/**
 * Replaces the runtime-release bucket so the reads the test still wants to fail
 * throw the transient storage error R2 returns during an internal-error burst.
 * The predicate lives in the test, so it survives a Durable Object eviction that
 * discards the instance and its fake env.
 */
export async function failRuntimeReleaseReads(
  stub: DurableObjectStub<SandboxControlV2>,
  shouldFail: () => boolean
): Promise<void> {
  await runInDurableObject(stub, instance => {
    const target = instance.env as unknown as Record<string, unknown>;
    target.RUNTIME_RELEASE_BUCKET = {
      async head() {
        if (shouldFail()) {
          throw new Error('head: We encountered an internal error. Please try again. (10001)');
        }
        return { size: 1 };
      },
    };
  });
}

export function readAlarm(stub: DurableObjectStub<SandboxControlV2>): Promise<number | null> {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

export async function releaseGate(
  stub: DurableObjectStub<SandboxControlV2>,
  release: () => void
): Promise<void> {
  await runInDurableObject(stub, async () => {
    release();
    await new Promise(resolve => setTimeout(resolve, 25));
  });
}

export async function setup(
  provider: FakeProvider,
  broker: FakeCredentialBroker = createFakeCredentialBroker(),
  extraEnv: Record<string, unknown> = {}
): Promise<{
  stub: DurableObjectStub<SandboxControlV2>;
  peer: FakeSessionPeer;
  /** The instance's background work, such as a create attempt, until the next eviction. */
  background: ReturnType<typeof watchBackground>;
}> {
  const peer = new FakeSessionPeer();
  peer.runtimeProxyForSession = createRuntimeProxyMintingPeer(env, sessionId => ({
    userId: 'user_123',
    kiloSessionId: kiloSessionIdFor(sessionId),
  }));
  const stub = sandboxNamespace.getByName(SANDBOX_ID);
  const background = await runInDurableObject(stub, async (instance, state) => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, broker, extraEnv);
    installFakeProvider(instance, provider.adapter);
    Object.assign(instance, {
      sessionPeerFor: (_ownerId: string, sessionId: string) => peer.forSession(sessionId),
    });
    return watchBackground(state);
  });
  return { stub, peer, background };
}

export async function connectAndHello(
  provider: FakeProvider,
  wrapperId = 'wr_1',
  options: {
    workspaceConfiguration?: boolean;
    runtimeInstructions?: boolean;
    runtimeWebSearch?: boolean;
    runtimeHarness?: string;
  } = {}
): Promise<{ wrapper: FakeWrapper; credential: string; allocationId: string }> {
  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
  const launchEnv = provider.launchEnvs[0];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  const wrapper = await FakeWrapper.connect({
    sandboxId: SANDBOX_ID,
    credential,
    runtimeInstructions: true,
    ...options,
  });
  const reply = await wrapper.hello({ wrapperId, allocationId });
  expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
  return { wrapper, credential, allocationId };
}
