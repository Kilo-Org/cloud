import { supervisorStartup } from '../../fixtures/supervisor-startup.js';
import {
  env,
  evictAllDurableObjects,
  evictDurableObject,
  reset,
  runInDurableObject,
} from 'cloudflare:test';
import { generateKeyPairSync } from 'node:crypto';
import { resolveSecret } from '../../../src/auth.js';
import {
  mintSandboxLaunchCredential,
  verifySandboxLaunchCredential,
} from '../../../src/sandbox-control/credential.js';
import { CONTROL_PLANE_PROTOCOL_VERSION } from '../../../src/shared/control-plane-protocol.js';
import type { RuntimeSkillInput } from '../../../src/shared/runtime-profile.js';
import type { Env } from '../../../src/types.js';
import type { EgressMode } from '@kilocode/worker-utils/egress-allowlist';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, expect, vi } from 'vitest';
import { type ContainerUsageRpcMethods } from '@kilocode/container-usage';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type { StoredProviderPin } from '../../../src/control-plane/sandbox/provider-adapters.js';
import { readProviderPin as readStoredProviderPin } from '../../../src/control-plane/sandbox/provider-pin.js';
import {
  allocation as allocationTable,
  routes as routesTable,
} from '../../../src/control-plane/sandbox/sqlite-schema.js';
import type {
  ProviderAdapter,
  ProviderCreateIntent,
  SandboxProviderConfiguration,
  StopResult,
} from '../../../src/sandbox-control/provider.js';
import { ProviderCreationError } from '../../../src/sandbox-control/provider.js';
import { ContainerCapacityUnavailableError } from '../../../src/container-concurrency.js';
import { containerLimitError } from '../../../src/container-limit-test-helpers.js';
import { encodeCloudflareProviderRef } from '../../../src/sandbox-control/provider-ref.js';
import type { ContainersLaunchInput } from '../../../src/sandbox-containers/SandboxContainers.js';
import { CONTROL_PLANE_TIMERS } from '../../../src/shared/control-plane-timers.js';
import { logger } from '../../../src/logger.js';
import { encryptWithPublicKey } from '../../../src/utils/encryption.js';
import { FakeWrapper } from './fake-wrapper.js';
import { createFakeCredentialBroker, installFakeSandboxEnv } from './fake-credentials.js';
import { FakeSessionPeer, createRuntimeProxyMintingPeer } from './fake-session-peer.js';
import { waitFor } from '../wait-for.js';
import { SandboxStatusSnapshotSchema } from '../../../src/shared/sandbox-status.js';
import {
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshotAllocation,
} from '../../../src/control-plane/sandbox/workspace-snapshot.js';
import { initialAllocationState } from '../../../src/control-plane/sandbox/allocation.js';
import {
  seedAllocation,
  restart,
  sandboxDb,
  watchBackground,
  alarmAt,
  holdQueue,
  observeAlarmWrites,
  rearm,
  expireAllocation,
  setEnv,
} from './sandbox-control.js';
import { installFakeProvider, setTimers } from './sandbox-seams.js';

const SANDBOX_ID = 'sbx__control_v2_smoke';
const CUTOVER_SANDBOX_ID = 'sbx__control_v2_cutover';
const CUSTOM_ALLOCATION_NAME = 'usr-shared-allocation-name';
const LEGACY_ALLOCATION_NAME = 'usr-legacy-shared-allocation';
const MINUTE = 60 * 1000;
const TIMERS = CONTROL_PLANE_TIMERS.sandbox;
// Storage written by the retired Vercel billing continuation.
const RETIRED_VERCEL_BILLING_SCHEDULE_KEY = 'vercel-billing:schedule:v1';
const RETIRED_VERCEL_BILLING_CALLBACK = 'billingHeartbeatTick';

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
const sandboxNamespace = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace })
  .SANDBOX_CONTROL;

/** Test token with a runtime authorization claim, enabling the runtime proxy. */
const RUNTIME_AUTHORIZED_KILO_TOKEN =
  'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln';

type FakeProviderOptions = {
  failFirstCreate?: boolean;
  failFirstLaunch?: string;
  gateCreate?: boolean;
  gateLaunch?: boolean;
  gateStop?: boolean;
  /** Expose the connected-sandbox renewal the sandbox heartbeat prefers. */
  connectedLease?: boolean;
};

type FakeProvider = {
  adapter: ProviderAdapter;
  createCalls: number;
  createInputs: ProviderCreateIntent[];
  refs: string[];
  launchEnvs: Record<string, string>[];
  stopCalls: (string | null)[];
  stopResults: StopResult[];
  leaseCalls: number[];
  leaseRefs: string[];
  renewalCalls: number[];
  renewalRefs: string[];
  createGates: Array<(value: { providerRef: string }) => void>;
  launchGates: Array<(error?: unknown) => void>;
  stopGates: Array<(result: StopResult) => void>;
};

function createFakeProvider(options: FakeProviderOptions = {}): FakeProvider {
  const provider: FakeProvider = {
    adapter: null as unknown as ProviderAdapter,
    createCalls: 0,
    createInputs: [],
    refs: [],
    launchEnvs: [],
    stopCalls: [],
    stopResults: [],
    leaseCalls: [],
    leaseRefs: [],
    renewalCalls: [],
    renewalRefs: [],
    createGates: [],
    launchGates: [],
    stopGates: [],
  };
  provider.adapter = {
    async ensureBillingAdmission() {},
    async create(intent: ProviderCreateIntent) {
      provider.createCalls += 1;
      provider.createInputs.push(intent);
      if (options.failFirstCreate && provider.createCalls === 1) {
        throw new Error('provider create failed');
      }
      const ref = `mem_${intent.intentId}`;
      provider.refs.push(ref);
      if (options.gateCreate) {
        return new Promise(resolve => provider.createGates.push(resolve));
      }
      return { providerRef: ref };
    },
    async launch(_ref, { env }) {
      provider.launchEnvs.push({ ...env });
      if (options.failFirstLaunch !== undefined && provider.launchEnvs.length === 1) {
        throw new Error(options.failFirstLaunch);
      }
      if (options.gateLaunch) {
        await new Promise<void>((resolve, reject) => {
          provider.launchGates.push(error => (error === undefined ? resolve() : reject(error)));
        });
      }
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
      return provider.stopResults.shift() ?? 'terminal';
    },
    async ensureLeaseAtLeast(ref, ms) {
      provider.leaseCalls.push(ms);
      provider.leaseRefs.push(ref);
    },
    ...(options.connectedLease
      ? {
          async renewConnectedLease(ref: string, ms: number) {
            provider.renewalCalls.push(ms);
            provider.renewalRefs.push(ref);
          },
        }
      : {}),
    async applyContainedCredentials() {},
    async logs() {
      return '';
    },
  };
  return provider;
}

type StartOptions = {
  sandboxId?: string;
  allocationName?: string;
  billing?: unknown;
  containment?: { kilocode?: boolean; github?: boolean };
  provider?: 'cloudflare' | 'vercel' | 'cloudflare-containers';
  configuration?: SandboxProviderConfiguration;
  meter?: ContainerUsageRpcMethods;
  preparingRoute?: string;
  preparingRouteDeadlineAt?: number;
  admissionError?: string;
  billingAdmissionMs?: number;
  egressMode?: EgressMode;
  egressAllowlist?: string[];
  egressAudit?: boolean;
  sandboxKind?: StoredProviderPin['sandboxKind'];
  /** Shrink sandbox timers (e.g. `providerCreateMs`) for expiry tests. */
  timers?: Partial<typeof TIMERS>;
  /** Replaces the runtime-release reader, so a preflight failure can be driven. */
  runtimeReleaseBucket?: { head(key: string): Promise<{ size: number } | null> };
};

/** Settles with the call's answer, or fails if the call is still waiting after a second. */
function beforeQueue<T>(call: Promise<T>): Promise<T> {
  return Promise.race([
    call,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error('The call waited on the serial queue')), 1_000)
    ),
  ]);
}

/** The background work of each sandbox `startAllocation` started, by sandbox id. */
const backgrounds = new Map<string, ReturnType<typeof watchBackground>>();

/**
 * Waits until the background work of a sandbox `startAllocation` started has finished. An eviction
 * since then leaves the watcher on the old instance, so a test that evicts cannot use this.
 */
async function settleBackground(sandboxId = SANDBOX_ID): Promise<void> {
  const background = backgrounds.get(sandboxId);
  if (background === undefined) throw new Error(`No allocation started for ${sandboxId}`);
  await background.settled();
}

/** Injects the fake adapter, then triggers `ensure` through a real DO RPC so
 * `ctx.waitUntil` effects keep a valid event context. */
async function startAllocation(
  provider: FakeProvider,
  options: StartOptions = {}
): Promise<DurableObjectStub<SandboxControlV2>> {
  const sandboxId = options.sandboxId ?? SANDBOX_ID;
  const stub = sandboxNamespace.getByName(sandboxId);
  await runInDurableObject(stub, async (instance, state) => {
    await instance.getAllocationState();
    backgrounds.get(sandboxId)?.stop();
    backgrounds.set(sandboxId, watchBackground(state));
    if (options.runtimeReleaseBucket !== undefined)
      setEnv(instance, { RUNTIME_RELEASE_BUCKET: options.runtimeReleaseBucket });
    if (options.meter !== undefined) {
      await state.storage.put('control_plane_owner', 'owner-1');
      setEnv(instance, { CONTAINER_USAGE_METER: options.meter });
    }
    installFakeProvider(instance, provider.adapter);
    if (options.billingAdmissionMs !== undefined)
      setTimers(instance, { billingAdmissionMs: options.billingAdmissionMs });
    if (options.timers !== undefined) setTimers(instance, options.timers);
  });
  if (options.preparingRoute !== undefined) {
    await insertPreparingRoute(stub, {
      sessionId: options.preparingRoute,
      attemptDeadlineAt: options.preparingRouteDeadlineAt ?? Date.now() + MINUTE,
    });
  }
  await stub.ensureAllocation({
    provider: options.provider ?? 'cloudflare-containers',
    ...(options.provider === 'vercel'
      ? { byoc: { userId: 'owner-1', credentialId: '22222222-2222-4222-8222-222222222222' } }
      : {}),
    ...(options.configuration === undefined ? {} : { configuration: options.configuration }),
    allocationName: options.allocationName ?? sandboxId,
    ...(options.billing === undefined ? {} : { billing: options.billing }),
    ...(options.containment === undefined ? {} : { containment: options.containment }),
    ...(options.egressMode === undefined ? {} : { egressMode: options.egressMode }),
    ...(options.egressAllowlist === undefined ? {} : { egressAllowlist: options.egressAllowlist }),
    ...(options.egressAudit === undefined ? {} : { egressAudit: options.egressAudit }),
    ...(options.sandboxKind === undefined ? {} : { sandboxKind: options.sandboxKind }),
  });
  return stub;
}

async function awaitLaunch(provider: FakeProvider): Promise<void> {
  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
}

async function awaitStarting(
  provider: FakeProvider,
  stub: DurableObjectStub<SandboxControlV2>
): Promise<void> {
  await awaitLaunch(provider);
  await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
}

async function insertPreparingRoute(
  stub: DurableObjectStub<SandboxControlV2>,
  input: { sessionId: string; attemptDeadlineAt: number }
): Promise<void> {
  const spec = {
    sessionId: input.sessionId,
    kiloSessionId: `kilo-${input.sessionId}`,
    directory: `/workspace/${input.sessionId}`,
    attemptId: `${input.sessionId}-a1`,
  };
  await runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    await db.insert(routesTable).values({
      session_id: input.sessionId,
      spec: JSON.stringify(spec),
      state: 'preparing',
      attempt_id: `${input.sessionId}-a1`,
      attempt_deadline_at: input.attemptDeadlineAt,
      reason: null,
      updated_at: Date.now(),
    });
  });
}

function readState(stub: DurableObjectStub<SandboxControlV2>) {
  return stub.getAllocationState();
}

function readAlarm(stub: DurableObjectStub<SandboxControlV2>) {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

function readProviderPin(stub: DurableObjectStub<SandboxControlV2>) {
  return runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db
      .select({ pin: allocationTable.provider_pin })
      .from(allocationTable)
      .where(eq(allocationTable.id, 'current'));
    return rows[0]?.pin ?? null;
  });
}

async function setDeadline(
  stub: DurableObjectStub<SandboxControlV2>,
  patch: Partial<{
    last_frame_at: number;
    last_activity_at: number;
    first_connect_deadline_at: number;
    create_deadline_at: number;
    stop_at: number;
  }>
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    await db.update(allocationTable).set(patch).where(eq(allocationTable.id, 'current'));
  });
}

async function runAlarm(stub: DurableObjectStub<SandboxControlV2>): Promise<void> {
  await runInDurableObject(stub, async (instance, state) => {
    // The runtime clears the delivered alarm before it invokes the handler.
    await state.storage.deleteAlarm();
    await instance.alarm();
  });
}

/** Resolve a provider gate inside a DO action so the continuation keeps its I/O context. */
async function releaseGate(
  stub: DurableObjectStub<SandboxControlV2>,
  release: () => void
): Promise<void> {
  await runInDurableObject(stub, async () => {
    release();
    await new Promise(resolve => setTimeout(resolve, 25));
  });
}

function launchIdentity(provider: FakeProvider): { credential: string; allocationId: string } {
  const env = provider.launchEnvs[0];
  if (!env) throw new Error('provider.launch was not called');
  const credential = env.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = env.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  return { credential, allocationId };
}

async function connectAndHello(
  provider: FakeProvider,
  stub: DurableObjectStub<SandboxControlV2>,
  wrapperId = 'wr_1'
): Promise<{ wrapper: FakeWrapper; credential: string; allocationId: string }> {
  const { credential, allocationId } = launchIdentity(provider);
  const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
  const reply = await wrapper.hello({ wrapperId, allocationId });
  expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
  await waitFor(async () => expect((await readState(stub)).kind).toBe('connected'));
  return { wrapper, credential, allocationId };
}

/**
 * Counts SQL writes to the allocation row while `action` runs, at the storage the DO writes
 * through, so it observes the writes produced by the socket turn under test.
 */
async function countAllocationWrites(
  stub: DurableObjectStub<SandboxControlV2>,
  action: () => Promise<void>
): Promise<number> {
  let writes = 0;
  const restore = await runInDurableObject(stub, (_instance, state) => {
    const exec = state.storage.sql.exec.bind(state.storage.sql);
    state.storage.sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (/^\s*(insert into|update) "allocation"/i.test(query)) writes += 1;
      return exec.call(state.storage.sql, query, ...bindings);
    }) as typeof exec;
    return () => {
      state.storage.sql.exec = exec;
    };
  });
  try {
    await action();
  } finally {
    await runInDurableObject(stub, () => restore());
  }
  return writes;
}

/**
 * Captures `allocation_transition` diagnostics emitted while `action` runs in
 * the live DO, so a test can assert on the bounded fields of a real transition.
 */
async function captureAllocationTransitions(
  stub: DurableObjectStub<SandboxControlV2>,
  action: (instance: SandboxControlV2, state: DurableObjectState) => Promise<void>
): Promise<Record<string, unknown>[]> {
  return runInDurableObject(stub, async (instance, state) => {
    const captured: Record<string, unknown>[] = [];
    const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      const bounded = fields as unknown as Record<string, unknown>;
      if (bounded.diagnosticEvent === 'allocation_transition') captured.push(bounded);
      return logger;
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await action(instance, state);
    } finally {
      withFields.mockRestore();
      info.mockRestore();
    }
    return captured;
  });
}

/**
 * Captures `route_failed` diagnostics emitted while `action` runs, so a test can
 * assert the diagnostic stage of a materialization failure.
 */
async function captureRouteFailures<T>(
  action: () => Promise<T>
): Promise<{ result: T; failures: Record<string, unknown>[] }> {
  const failures: Record<string, unknown>[] = [];
  const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
    const bounded = fields as unknown as Record<string, unknown>;
    if (bounded.diagnosticEvent === 'route_failed') failures.push(bounded);
    return logger;
  });
  const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    const result = await action();
    return { result, failures };
  } finally {
    withFields.mockRestore();
    info.mockRestore();
    warn.mockRestore();
  }
}

export {
  CONTROL_PLANE_PROTOCOL_VERSION,
  CONTROL_PLANE_TIMERS,
  CUSTOM_ALLOCATION_NAME,
  CUTOVER_SANDBOX_ID,
  ContainerCapacityUnavailableError,
  FakeSessionPeer,
  FakeWrapper,
  LEGACY_ALLOCATION_NAME,
  MINUTE,
  ProviderCreationError,
  RETIRED_VERCEL_BILLING_CALLBACK,
  RETIRED_VERCEL_BILLING_SCHEDULE_KEY,
  RUNTIME_AUTHORIZED_KILO_TOKEN,
  SANDBOX_ID,
  SandboxStatusSnapshotSchema,
  TIMERS,
  alarmAt,
  allocationTable,
  awaitLaunch,
  awaitStarting,
  backgrounds,
  beforeQueue,
  captureAllocationTransitions,
  captureRouteFailures,
  connectAndHello,
  containerLimitError,
  countAllocationWrites,
  createFakeCredentialBroker,
  createFakeProvider,
  createRuntimeProxyMintingPeer,
  drizzle,
  encodeCloudflareProviderRef,
  encryptWithPublicKey,
  env,
  eq,
  evictAllDurableObjects,
  evictDurableObject,
  expireAllocation,
  generateKeyPairSync,
  holdQueue,
  initialAllocationState,
  insertPreparingRoute,
  installFakeProvider,
  installFakeSandboxEnv,
  launchIdentity,
  logger,
  mintSandboxLaunchCredential,
  observeAlarmWrites,
  readAlarm,
  readProviderPin,
  readState,
  readStoredProviderPin,
  readWorkspaceSnapshotAllocation,
  rearm,
  releaseGate,
  reset,
  resolveSecret,
  restart,
  routesTable,
  runAlarm,
  runInDurableObject,
  sandboxDb,
  sandboxNamespace,
  seedAllocation,
  setDeadline,
  setEnv,
  setTimers,
  settleBackground,
  startAllocation,
  supervisorStartup,
  verifySandboxLaunchCredential,
  waitFor,
  watchBackground,
  writeWorkspaceSnapshotAllocation,
};
export type {
  ContainerUsageRpcMethods,
  ContainersLaunchInput,
  EgressMode,
  Env,
  FakeProvider,
  FakeProviderOptions,
  ProviderAdapter,
  ProviderCreateIntent,
  RuntimeSkillInput,
  SandboxControlNamespace,
  SandboxControlV2,
  SandboxProviderConfiguration,
  StartOptions,
  StopResult,
  StoredProviderPin,
};

export function registerSandboxControlV2Cleanup(): void {
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await reset();
  });
}
