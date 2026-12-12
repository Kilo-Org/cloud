import { generateKeyPairSync } from 'node:crypto';
import { encryptWithPublicKey } from '../../src/utils/encryption.js';
import { ContainerUsageAdmissionError } from '@kilocode/container-usage';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  env,
  evictDurableObject,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { buildControlPlaneSessionRegistration } from '../../src/control-plane/session/registration.js';
import { chatMetadata } from '../../src/v1/chats.js';
import { resolveSandboxLayers, type SandboxLayerDeps } from '../../src/v1/sandbox-layers.js';
import { workspaceSpecFor } from '../../src/v1/workspaces.js';
import { buildControlPlaneSandboxSelection } from '../../src/session/control-plane-session-input.js';
import {
  liveSandboxProcesses,
  markSandboxProcessRunning,
  readSandboxProcess,
  reconcileSandboxProcesses,
  recordSandboxProcessStart,
} from '../../src/control-plane/sandbox/sandbox-processes.js';
import {
  adoptWorkspaceSpec,
  markWorkspaceDeleted,
  readWorkspaceSpec,
  type WorkspaceSpecPayload,
} from '../../src/control-plane/sandbox/workspace-spec.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshot,
  writeWorkspaceSnapshotAllocation,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { awsEgressFixture } from '../fixtures/aws-egress.js';
import { awsEc2Ref } from '../../src/sandbox-control/aws-ec2-lifecycle.js';
import { writeRoute, type RouteRecord } from '../../src/control-plane/sandbox/routes.js';
import {
  ProviderCreationError,
  type ProviderAdapter,
  type ProviderCreateIntent,
  type ProviderLaunchOptions,
} from '../../src/sandbox-control/provider.js';
import {
  networkSecretSnapshots as networkSecretSnapshotsTable,
  routes as routesTable,
  sandboxProcesses as sandboxProcessesTable,
  workspaceArtifactOrphans,
  workspacePrepareGrant as workspacePrepareGrantTable,
  workspaceSpec as workspaceSpecTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import {
  createFakeCredentialBroker,
  fakeOutboundContainerId,
  FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
  FAKE_DOWNLOADED_RUNTIME_ENV,
  installFakeSandboxEnv,
} from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { waitFor } from './wait-for.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';

const SANDBOX_ID = 'sbx__sandbox_v1_spec';
const WORKSPACE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const USER_ID = 'user-test';
const DIRECTORY = `/workspace/${USER_ID}/worktrees/${WORKSPACE_ID}`;

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
const sandboxNamespace = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace })
  .SANDBOX_CONTROL;

/** Wrapper sockets this test opened; the reset closes them before storage. */
const openWrappers = new Set<FakeWrapper>();

function trackWrapper(wrapper: FakeWrapper): FakeWrapper {
  openWrappers.add(wrapper);
  return wrapper;
}

function spec(overrides: Partial<WorkspaceSpecPayload> = {}): WorkspaceSpecPayload {
  return {
    mode: 'blank',
    directory: DIRECTORY,
    owner: { userId: USER_ID, orgId: null },
    provider: 'kilo-managed',
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user', id: USER_ID },
    placement: {},
    repositories: [],
    environment: null,
    environmentSetupCommandCount: 0,
    environmentId: null,
    profileId: null,
    label: null,
    idleTimeoutMs: null,
    ...overrides,
  };
}

function fakeProvider(): {
  adapter: ProviderAdapter;
  launchEnvs: Record<string, string>[];
  launchOptions: Array<ProviderLaunchOptions | undefined>;
  leases: number[];
} {
  const launchEnvs: Record<string, string>[] = [];
  const launchOptions: Array<ProviderLaunchOptions | undefined> = [];
  const leases: number[] = [];
  return {
    launchEnvs,
    launchOptions,
    leases,
    adapter: {
      async admitStart() {},
      async ensureBillingAdmission() {},
      async create(intent: ProviderCreateIntent) {
        return { providerRef: `mem_${intent.intentId}` };
      },
      async launch(_ref, { env }, options) {
        launchEnvs.push({ ...env });
        launchOptions.push(options);
        return { startSource: options?.snapshot ? 'repository' : 'image' };
      },
      async observe(ref) {
        return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
      },
      async stop() {
        return 'terminal' as const;
      },
      async ensureLeaseAtLeast(_ref, ms) {
        leases.push(ms);
      },
      async logs() {
        return '';
      },
    } as ProviderAdapter,
  };
}

function kilo2ReleaseDescriptor(): string {
  const descriptor = JSON.parse(FAKE_DOWNLOADED_RUNTIME_ENV.RUNTIME_RELEASE_DESCRIPTOR) as {
    cliExecutable: string;
    inventory: Array<[string, string, number, number, string]>;
  };
  descriptor.cliExecutable = 'package/bin/kilo2';
  descriptor.inventory[0] = ['cli', 'package/bin/kilo2', 0o755, 1, 'a'.repeat(64)];
  return JSON.stringify(descriptor);
}

const prepareSpec = {
  workspaceId: WORKSPACE_ID,
  sessionId: `workspace_${WORKSPACE_ID.slice('worktree_'.length)}`,
  directory: DIRECTORY,
  rootAlias: '/workspace' as const,
  mode: 'blank' as const,
  specRevision: 1,
  attemptId: 'attempt-1',
};

const fakeComputeAdmission = {
  v1ComputeAdmission: async () => ({ ok: true }),
};

/** The preparation of a two-repository environment under `/workspace`. */
function environmentPreparation() {
  return {
    ...prepareSpec,
    directory: '/workspace',
    mode: 'environment' as const,
    git: { url: 'https://github.com/acme/web.git', platform: 'github' as const },
    branch: 'trunk',
    roots: [
      {
        directory: '/workspace/web',
        repoFullName: 'acme/web',
        git: { url: 'https://github.com/acme/web.git', platform: 'github' as const },
        branch: 'trunk',
      },
      {
        directory: '/workspace/api',
        repoFullName: 'acme/api',
        git: { url: 'https://github.com/acme/api.git', platform: 'github' as const },
        branch: 'trunk',
      },
    ],
  };
}

/** Fresh Git credentials for every root of the environment preparation. */
function environmentCredentials() {
  return {
    sessionId: prepareSpec.sessionId,
    gitCredentials: [
      { url: 'https://github.com/acme/web.git', token: 'web-token', platform: 'github' as const },
      {
        url: 'https://github.com/acme/api.git',
        token: 'api-token',
        platform: 'github' as const,
      },
    ],
  };
}

/** The pinned environment of the two-repository fixture. */
const multiRepositoryEnvironment = {
  environmentId: '44444444-4444-4444-8444-444444444444',
  owner: { type: 'user' as const, id: USER_ID },
  configurationRevision: 2,
  repositories: [
    {
      identity: { platform: 'github' as const, repoFullName: 'acme/web' },
      repoFullName: 'acme/web',
      leaf: 'web',
      branch: 'trunk',
    },
    {
      identity: { platform: 'github' as const, repoFullName: 'acme/api' },
      repoFullName: 'acme/api',
      leaf: 'api',
      branch: 'trunk',
    },
  ],
};

/**
 * Installs the in-memory test doubles on the Sandbox DO. Eviction discards
 * every in-memory field, so a test that keeps using the workspace after
 * `evictDurableObject` must call this again on the new instance: the real
 * compute admission would otherwise refuse the workspace and start a stop
 * whose signal and stop frames pollute the test's frame stream.
 */
async function installTestDoubles(
  stub: DurableObjectStub<SandboxControlV2>,
  provider: ReturnType<typeof fakeProvider>,
  testEnv: Record<string, unknown> = {}
) {
  await runInDurableObject(stub, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: kilo2ReleaseDescriptor(),
      ...testEnv,
    });
    Object.assign(instance, {
      createProviderAdapter: () => provider.adapter,
      provider: provider.adapter,
      ...fakeComputeAdmission,
    });
  });
}

async function adoptedStub(
  overrides: Partial<WorkspaceSpecPayload> = {},
  testEnv: Record<string, unknown> = {}
) {
  const provider = fakeProvider();
  const stub = sandboxNamespace.getByName(SANDBOX_ID);
  await installTestDoubles(stub, provider, testEnv);
  await stub.adoptWorkspace({
    workspaceId: WORKSPACE_ID,
    contract: 'sandbox_v1',
    origin: 'sandbox-v1',
    spec: spec(overrides),
  });
  return { stub, provider };
}

async function connect(provider: { launchEnvs: Record<string, string>[] }, extraLaunches = 0) {
  await waitFor(
    () => expect(provider.launchEnvs.length).toBeGreaterThanOrEqual(1 + extraLaunches),
    { timeout: 20_000 }
  );
  const launchEnv = provider.launchEnvs[extraLaunches];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  const wrapper = trackWrapper(await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential }));
  return { wrapper, allocationId };
}

async function prepareToReady(
  stub: Awaited<ReturnType<typeof adoptedStub>>['stub'],
  provider: { launchEnvs: Record<string, string>[] },
  wrapperId = 'wr_new',
  workspaceSnapshots = false,
  preparation = prepareSpec,
  credentials?: Parameters<
    Awaited<ReturnType<typeof adoptedStub>>['stub']['prepareWorkspaceSandbox']
  >[0]['credentials']
) {
  await stub.prepareWorkspaceSandbox({
    ensure: {},
    spec: preparation,
    ...(credentials === undefined ? {} : { credentials }),
  });
  const { wrapper, allocationId } = await connect(provider);
  await wrapper.hello({ wrapperId, allocationId, sandboxV1: true, workspaceSnapshots });
  const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
  if (frame?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
  wrapper.send({
    type: 'sandbox.result',
    requestId: frame.requestId,
    ok: true,
    result: { outcome: 'blank', setupExecuted: false },
  });
  await waitFor(async () => {
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
  });
  return { wrapper, allocationId };
}

const EC2_CREDENTIAL_ID = '55555555-5555-4555-8555-555555555555';

/**
 * A prepared blank EC2 workspace with a retained disk, stopped, whose
 * retained-disk check answers `stopping` from the moment this helper returns.
 */
async function stoppedEc2Workspace(overrides: Partial<WorkspaceSpecPayload> = {}) {
  const { stub, provider } = await adoptedStub({
    mode: 'blank',
    provider: 'aws-ec2',
    allocation: 'aws-ec2-8g',
    providerBinding: {
      kind: 'aws-ec2',
      source: { kind: 'byoc', userId: USER_ID, credentialId: EC2_CREDENTIAL_ID },
    },
    ...overrides,
  });
  let available = true;
  Object.assign(provider.adapter, {
    retainedWorkspace: {
      available: async () => {
        if (!available) throw new ProviderCreationError('stopping');
        return true;
      },
      target: async () => undefined,
      verifyCurrentDisk: async () => true,
      stopVerified: async () => 'terminal' as const,
      destroy: async () => 'terminal' as const,
    },
  });
  const { wrapper } = await prepareToReady(stub, provider, 'wr_ec2_retained', true, prepareSpec, {
    sessionId: prepareSpec.sessionId,
    git: { token: 'prepare-token', platform: 'github' },
  });
  wrapper.heartbeat(false, false, []);
  await waitFor(async () =>
    runInDurableObject(stub, async (_instance, state) => {
      const disk = readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }));
      expect(disk).toMatchObject({ prepared: true });
      expect(disk?.idleConnectionId).toBeTruthy();
    })
  );
  await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
  await waitFor(async () => {
    const state = await stub.getAllocationState();
    expect(state.kind).toBe('stopped');
    expect(state.unconfirmedProviderRef).toBeNull();
  });
  wrapper.close();
  available = false;
  return { stub, provider };
}

afterEach(async () => {
  try {
    // A hibernated wrapper socket keeps the Sandbox DO live, and `reset()`
    // deletes the object with `deleteAllDurableObjects()`, which aborts an
    // instance that is still handling work with that exception. Vitest then
    // reports the abort as an unhandled rejection from this file. Close the
    // test's sockets and let the Durable Object commit the disconnect and drain
    // its serial queue before the storage reset.
    for (const wrapper of openWrappers) wrapper.close();
    openWrappers.clear();
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    // Bound the quiesce so a stuck socket cannot use the whole hook timeout
    // and leave the next test with this test's storage.
    await step(
      'teardown-disconnect',
      waitFor(async () => {
        expect((await stub.getAllocationState()).kind).not.toBe('connected');
      }),
      5_000
    );
    await step(
      'teardown-drain',
      runInDurableObject(stub, async instance => {
        const internals = instance as unknown as {
          enqueue<T>(task: () => Promise<T>): Promise<T>;
        };
        await internals.enqueue(async () => undefined);
      }),
      5_000
    );
  } finally {
    // A failed quiesce stays visible, but it must not skip the storage reset:
    // every test reuses the same sandbox ID.
    await reset();
  }
});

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
      Object.assign(instance, {
        v1ComputeAdmission: async () => ({ ok: false, reason: 'managed_compute_not_paid' }),
      });
      await state.storage.put('workspace_compute_admission_check', Date.now());
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    wrapper.heartbeat(false, false, []);
    await wrapper.next();
    await runDurableObjectAlarm(stub);
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'compute_not_entitled' },
    });
    expect(provider.launchEnvs).toHaveLength(1);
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
      await runInDurableObject(stub, async (instance, state) => {
        const leaseKey = 'workspace_provider_lease';
        const scheduleKey = 'workspace_compute_admission_check';
        state.storage.kv.put(leaseKey, { allocationId, expiresAt });
        Object.assign(instance, {
          v1ComputeAdmission: async () => ({
            ok: false,
            reason: outcome === 'denies' ? 'managed_compute_not_paid' : 'billing_unavailable',
            retryable: outcome !== 'denies',
          }),
        });
        await instance['runLease'](allocationId);
        expect(provider.leases).toHaveLength(1);
        if (outcome === 'denies') return;
        expect(actions).toEqual([]);
        const stopBy = expiresAt - DEADLINE_MS.idleStopLeaseMargin;
        const retryAt = state.storage.kv.get<number>(scheduleKey) ?? Infinity;
        expect(retryAt).toBeLessThan(stopBy);
        expect(state.storage.kv.get(leaseKey)).toMatchObject({ retryUntil: stopBy });
        if (outcome === 'recovers') Object.assign(instance, fakeComputeAdmission);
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
      if (outcome !== 'denies') await runDurableObjectAlarm(stub);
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
    await runInDurableObject(stub, instance => instance['quiesceWorkspaceLeaseStop']('stale'));
    const expiresAt = Date.now() + DEADLINE_MS.idleStopLeaseMargin;
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.kv.put('workspace_provider_lease', { allocationId, expiresAt });
      Object.assign(instance, {
        v1ComputeAdmission: async () => ({ ok: false, reason: 'managed_compute_not_paid' }),
      });
      await instance['runLease'](allocationId);
    });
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

  it('refuses a downgrade before provider launch and before accepting new prompt delivery', async () => {
    const { stub, provider } = await adoptedStub();
    let checks = 0;
    await runInDurableObject(stub, instance => {
      Object.assign(instance, {
        v1ComputeAdmission: async () =>
          ++checks === 1 ? { ok: true } : { ok: false, reason: 'managed_compute_not_paid' },
      });
    });
    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    await waitFor(async () => {
      expect(checks).toBe(2);
      expect((await stub.getAllocationState()).kind).toBe('stopped');
    });
    expect(provider.launchEnvs).toHaveLength(0);
    await runInDurableObject(stub, async instance => {
      await expect(instance.ensureAllocation()).rejects.toMatchObject({
        code: 'compute_not_entitled',
      });
      Object.assign(instance, fakeComputeAdmission);
    });
    const { wrapper } = await prepareToReady(stub, provider);
    await runInDurableObject(stub, instance => {
      Object.assign(instance, {
        v1ComputeAdmission: async () => ({ ok: false, reason: 'managed_compute_not_paid' }),
      });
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

describe('sandbox v1 workspace spec', () => {
  it('persists the workspace placement and pins the kilo2 harness', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    const adopted = await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      origin: 'sandbox-v1',
      spec: spec(),
    });
    expect(adopted.specRevision).toBe(1);
    const status = await stub.getWorkspaceSandboxStatus();
    expect(status.workspace).toMatchObject({
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      harness: 'kilo2',
      origin: 'sandbox-v1',
      desiredState: 'stopped',
    });
    expect(status.persistence).toBe('durable');
  });

  it('preserves the adopted spec when the same workspace retries with different placement', async () => {
    const { stub } = await adoptedStub();
    await expect(
      stub.adoptWorkspace({
        workspaceId: WORKSPACE_ID,
        contract: 'sandbox_v1',
        origin: 'sandbox-v1',
        spec: spec({
          mode: 'repository',
          provider: 'aws-ec2',
          providerBinding: { kind: 'aws-ec2' },
          allocation: 'other-allocation',
        }),
      })
    ).resolves.toMatchObject({
      specRevision: 1,
      spec: { allocation: 'cloudflare-containers-standard-3' },
    });

    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      expect(readWorkspaceSpec(db)?.spec).toMatchObject(spec());
    });
  });

  it.each(['{', '{}'])(
    'refuses adoption when the stored workspace spec is unreadable (%s)',
    async specJson => {
      const { stub } = await adoptedStub();
      await runInDurableObject(stub, async (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        db.update(workspaceSpecTable)
          .set({ spec_json: specJson })
          .where(eq(workspaceSpecTable.workspace_id, WORKSPACE_ID))
          .run();
        expect(() => readWorkspaceSpec(db)).toThrow('The workspace specification is unreadable');
        expect(() =>
          adoptWorkspaceSpec(db, {
            workspaceId: 'workspace-other',
            contract: 'sandbox_v1',
            origin: null,
            spec: spec(),
          })
        ).toThrow('The workspace specification is unreadable');
        expect(db.select().from(workspaceSpecTable).get()).toMatchObject({
          workspace_id: WORKSPACE_ID,
          spec_json: specJson,
        });
      });
    }
  );

  it('applies the prepare command count limit before writing the workspace spec', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const input = {
        workspaceId: WORKSPACE_ID,
        contract: 'sandbox_v1',
        origin: null,
      } as const;
      expect(() =>
        adoptWorkspaceSpec(db, {
          ...input,
          spec: spec({ environmentSetupCommandCount: 21 }),
        })
      ).toThrow();
      expect(readWorkspaceSpec(db)).toBeNull();
      expect(
        adoptWorkspaceSpec(db, { ...input, spec: spec({ environmentSetupCommandCount: 20 }) }).spec
          .environmentSetupCommandCount
      ).toBe(20);
    });
  });

  it('refuses a directory outside the workspace identity', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    const error = await stub
      .adoptWorkspace({
        workspaceId: WORKSPACE_ID,
        contract: 'sandbox_v1',
        origin: 'sandbox-v1',
        spec: spec({ directory: '/workspace/elsewhere' }),
      })
      .catch(caught => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('does not match its identity');
  });

  it('refuses a second workspace on the same sandbox', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      origin: 'sandbox-v1',
      spec: spec(),
    });
    const other = 'worktree_22222222-2222-4222-8222-222222222222';
    const error = await stub
      .adoptWorkspace({
        workspaceId: other,
        contract: 'sandbox_v1',
        origin: 'sandbox-v1',
        spec: spec({ directory: `/workspace/${USER_ID}/worktrees/${other}` }),
      })
      .catch(caught => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('already serves another workspace');
  });

  it('sends simulated provider provenance to the wrapper without assuming restore success', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const allocation = await runInDurableObject(stub, async instance => {
      return instance.getAllocationState();
    });
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      writeWorkspaceSnapshotAllocation(db, {
        allocationId: allocation.allocationId,
        runtimeIdentity: 'runtime-identity-test',
        owner: {
          sandboxId: SANDBOX_ID,
          workspaceId: WORKSPACE_ID,
          directory: DIRECTORY,
          userId: USER_ID,
        },
        restore: { sourceAllocationId: 'alloc-previous', confirmed: true },
      });
    });

    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (frame?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
    expect(frame.spec.workspaceSnapshot).toEqual({
      sourceAllocationId: 'alloc-previous',
      workspaceId: WORKSPACE_ID,
      directory: DIRECTORY,
    });
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('preparing');
    wrapper.close();
  });

  it('refuses a chat selection that would re-place the workspace', async () => {
    const { stub } = await adoptedStub();
    const placement = await runInDurableObject(stub, async instance => {
      const doInstance = instance as unknown as {
        mergeWorkspaceEnsure(input: unknown): {
          provider?: string;
          allocationName?: string;
          configuration?: { provider: string; instance?: string };
          egressMode?: string;
        };
      };
      const stored = doInstance.mergeWorkspaceEnsure(undefined);
      expect(stored.provider).toBe('cloudflare-containers');
      expect(stored.allocationName).toBeUndefined();
      expect(stored.configuration).toEqual({
        provider: 'cloudflare-containers',
        instance: 'standard-3',
      });
      const conflicts = [
        { provider: 'vercel' },
        { provider: 'cloudflare-containers', sandboxKind: 'isolated' },
        { provider: 'cloudflare-containers', egressMode: 'allowlist', egressAllowlist: ['a'] },
      ];
      for (const selection of conflicts) {
        expect(() => doInstance.mergeWorkspaceEnsure(selection)).toThrow(
          'The sandbox placement conflicts with the workspace record'
        );
      }
      return stored;
    });
    expect(placement.provider).toBe('cloudflare-containers');
  });

  it('attaches the first chat to the adopted blank workspace directory', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const kiloSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    await runInDurableObject(stub, instance => {
      const peer = createRuntimeProxyMintingPeer(instance.env, () => ({
        userId: USER_ID,
        kiloSessionId,
      }));
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => peer(sessionId),
      });
    });
    const { spec, credentials } = buildControlPlaneSessionRegistration(
      {
        metadataSchemaVersion: 2,
        identity: {
          sessionId: prepareSpec.sessionId,
          userId: USER_ID,
          createdOnPlatform: 'sandbox-v1',
        },
        auth: { kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare-containers',
          worktreeId: WORKSPACE_ID,
          workspacePath: DIRECTORY,
        },
        lifecycle: { version: 1, timestamp: 1 },
      },
      { provider: 'cloudflare-containers' }
    );
    await expect(
      stub.prepare({
        credentials,
        spec: { ...spec, git: { url: 'https://github.com/o/r', platform: 'github' } },
      })
    ).resolves.toMatchObject({ state: 'failed', reason: 'invalid_configuration' });
    await expect(stub.prepare({ spec, credentials })).resolves.toMatchObject({
      state: 'preparing',
    });
    expect(await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])).toMatchObject({
      type: 'session.prepare',
      spec: { directory: DIRECTORY },
    });
    wrapper.close();
  });

  it('enforces first-chat repository, environment and profile pins, then opens the admitted checkout', async () => {
    const profileId = '22222222-2222-4222-8222-222222222222';
    const { stub, provider } = await adoptedStub({ profileId });
    const { wrapper } = await prepareToReady(stub, provider);
    const kiloSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    await runInDurableObject(stub, async instance => {
      const peer = createRuntimeProxyMintingPeer(instance.env, () => ({
        userId: USER_ID,
        kiloSessionId,
      }));
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => peer(sessionId),
      });
    });
    const chat = {
      spec: {
        sessionId: prepareSpec.sessionId,
        kiloSessionId,
        directory: DIRECTORY,
        attemptId: 'chat-first',
        setupCommands: ['touch duplicate-setup'],
      },
      credentials: {
        userId: USER_ID,
        kiloSessionId,
        workspaceId: WORKSPACE_ID,
        scopeId: WORKSPACE_ID,
        kiloToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
      },
    };
    for (const conflict of [
      chat,
      {
        ...chat,
        profileId,
        spec: { ...chat.spec, git: { url: 'https://github.com/o/r', platform: 'github' as const } },
      },
      {
        ...chat,
        profileId,
        environment: {
          environmentId: '33333333-3333-4333-8333-333333333333',
          owner: { type: 'user' as const, id: USER_ID },
          configurationRevision: 1,
          repositories: [
            {
              identity: { platform: 'github' as const, repoFullName: 'o/r' },
              repoFullName: 'o/r',
              leaf: 'r',
              branch: 'main',
            },
          ],
        },
      },
    ]) {
      await expect(stub.prepare(conflict)).resolves.toMatchObject({
        state: 'failed',
        reason: 'invalid_configuration',
      });
    }
    await expect(stub.prepare({ ...chat, profileId })).resolves.toMatchObject({
      state: 'preparing',
    });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
    expect(frame).toMatchObject({ type: 'session.prepare', spec: { directory: DIRECTORY } });
    if (frame?.type === 'session.prepare') expect(frame.spec.setupCommands).toBeUndefined();
    wrapper.close();
  });

  it('prepares a multi-repository environment under /workspace with its roots', async () => {
    const { stub, provider } = await adoptedStub({
      mode: 'environment',
      directory: '/workspace',
      repositories: [
        { fullName: 'acme/web', branch: 'trunk' },
        { fullName: 'acme/api', branch: 'trunk' },
      ],
      environment: multiRepositoryEnvironment,
      environmentId: multiRepositoryEnvironment.environmentId,
      profileId: '22222222-2222-4222-8222-222222222222',
    });
    const { wrapper } = await prepareToReady(
      stub,
      provider,
      'wr_new',
      false,
      environmentPreparation(),
      environmentCredentials()
    );
    const status = await stub.getWorkspaceSandboxStatus();
    expect(status.workspace).toMatchObject({
      desiredState: 'ready',
      spec: {
        mode: 'environment',
        directory: '/workspace',
        environment: {
          environmentId: multiRepositoryEnvironment.environmentId,
          configurationRevision: 2,
        },
        repositories: [
          { fullName: 'acme/web', branch: 'trunk' },
          { fullName: 'acme/api', branch: 'trunk' },
        ],
      },
    });
    wrapper.close();
  });

  it('attaches a chat to an environment- and profile-backed workspace without a pin conflict', async () => {
    const profileId = '22222222-2222-4222-8222-222222222222';
    const workspaceSpec = spec({
      mode: 'environment',
      directory: '/workspace',
      repositories: [
        { fullName: 'acme/web', branch: 'trunk' },
        { fullName: 'acme/api', branch: 'trunk' },
      ],
      environment: multiRepositoryEnvironment,
      environmentId: multiRepositoryEnvironment.environmentId,
      profileId,
    });
    const { stub, provider } = await adoptedStub(workspaceSpec);
    const { wrapper } = await prepareToReady(
      stub,
      provider,
      'wr_new',
      false,
      environmentPreparation(),
      environmentCredentials()
    );
    const kiloSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    await runInDurableObject(stub, async instance => {
      const peer = createRuntimeProxyMintingPeer(instance.env, () => ({
        userId: USER_ID,
        kiloSessionId,
      }));
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => peer(sessionId),
      });
    });
    const sandboxId = 'ses-0123456789abcdef';
    const metadata = chatMetadata({
      auth: { principal: { userId: USER_ID, orgId: null } } as never,
      handle: {
        row: {
          worktreeId: WORKSPACE_ID,
          userId: USER_ID,
          orgId: null,
          runtimeLocations: [],
          gitUrl: 'https://github.com/acme/web',
          gitBranch: 'trunk',
          deletionStartedAt: null,
          deletionCompletedAt: null,
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        control: {} as never,
        status: 'running',
        sandboxId: sandboxId as never,
        runtime: null,
        summaryUnavailable: false,
      },
      spec: workspaceSpec,
      cloudAgentSessionId: 'workspace_55555555-5555-4555-8555-555555555555',
      kiloSessionId,
      runtimeAuth: { kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } as never,
      model: 'kilo/test',
      environment: multiRepositoryEnvironment,
      profile: {
        resolvedProfileId: profileId,
        envVars: { API_URL: 'https://api.example.com' },
        mcpServers: {
          docs: { type: 'remote', url: 'https://mcp.example.com', enabled: true },
        },
        runtimeSkills: [{ name: 'review', rawMarkdown: '# Review' }],
      },
    });
    const registration = buildControlPlaneSessionRegistration(
      metadata,
      buildControlPlaneSandboxSelection(metadata, env as never, sandboxId as never)
    );
    await expect(stub.prepare(registration)).resolves.toMatchObject({ state: 'preparing' });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
    expect(frame).toMatchObject({
      type: 'session.prepare',
      spec: { directory: '/workspace' },
    });
    wrapper.close();
  });

  it('attaches a chat on a self-hosted GitLab environment with its own clone URL', async () => {
    const cloneUrl = 'https://gitlab.example.com/group/project.git';
    const environment = {
      environmentId: '88888888-8888-4888-8888-888888888888',
      owner: { type: 'user' as const, id: USER_ID },
      configurationRevision: 1,
      repository: { platform: 'gitlab' as const, cloneUrl },
    };
    const workspaceSpec = spec({
      mode: 'environment',
      directory: '/workspace/app',
      repositories: [{ fullName: 'group/project', branch: 'trunk' }],
      environment,
      environmentId: environment.environmentId,
    });
    const { stub, provider } = await adoptedStub(workspaceSpec, {
      GIT_TOKEN_SERVICE: {
        issueGitLabSessionCapability: async () => ({
          success: true as const,
          capability: 'kgl2.synthetic',
          instanceOrigin: 'https://gitlab.example.com',
          instanceHost: 'gitlab.example.com',
          projectPath: 'group/project',
          integrationId: '99999999-9999-4999-8999-999999999999',
          authType: 'oauth' as const,
          identity: { accountId: 'account-1', accountLogin: null },
          source: { type: 'integration' as const },
          glabIsOAuth2: true,
        }),
      },
    });
    const { wrapper } = await prepareToReady(
      stub,
      provider,
      'wr_new',
      false,
      {
        ...prepareSpec,
        directory: '/workspace/app',
        mode: 'environment',
        git: { url: cloneUrl, platform: 'gitlab' },
        branch: 'trunk',
      },
      {
        sessionId: prepareSpec.sessionId,
        git: { token: 'gitlab-token', platform: 'gitlab' },
      }
    );
    const kiloSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    await runInDurableObject(stub, async instance => {
      const peer = createRuntimeProxyMintingPeer(instance.env, () => ({
        userId: USER_ID,
        kiloSessionId,
      }));
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => peer(sessionId),
      });
    });
    const sandboxId = 'ses-0123456789abcdef';
    const metadata = chatMetadata({
      auth: { principal: { userId: USER_ID, orgId: null } } as never,
      handle: {
        row: {
          worktreeId: WORKSPACE_ID,
          userId: USER_ID,
          orgId: null,
          runtimeLocations: [],
          gitUrl: cloneUrl,
          gitBranch: 'trunk',
          deletionStartedAt: null,
          deletionCompletedAt: null,
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        control: {} as never,
        status: 'running',
        sandboxId: sandboxId as never,
        runtime: null,
        summaryUnavailable: false,
      },
      spec: workspaceSpec,
      cloudAgentSessionId: 'workspace_55555555-5555-4555-8555-555555555555',
      kiloSessionId,
      runtimeAuth: { kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } as never,
      model: 'kilo/test',
      environment,
    });
    expect(metadata.repository).toEqual({
      type: 'gitlab',
      url: cloneUrl,
      upstreamBranch: 'trunk',
    });
    const registration = buildControlPlaneSessionRegistration(
      metadata,
      buildControlPlaneSandboxSelection(metadata, env as never, sandboxId as never)
    );
    await expect(stub.prepare(registration)).resolves.toMatchObject({ state: 'preparing' });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
    expect(frame).toMatchObject({
      type: 'session.prepare',
      spec: { directory: '/workspace/app' },
    });
    wrapper.close();
  });

  it('refuses a chat that does not carry the pinned environment', async () => {
    const workspaceSpec = spec({
      mode: 'environment',
      directory: '/workspace',
      repositories: [
        { fullName: 'acme/web', branch: 'trunk' },
        { fullName: 'acme/api', branch: 'trunk' },
      ],
      environment: multiRepositoryEnvironment,
      environmentId: multiRepositoryEnvironment.environmentId,
    });
    const { stub, provider } = await adoptedStub(workspaceSpec);
    const { wrapper } = await prepareToReady(
      stub,
      provider,
      'wr_new',
      false,
      environmentPreparation(),
      environmentCredentials()
    );
    const kiloSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    const sandboxId = 'ses-0123456789abcdef';
    const metadata = chatMetadata({
      auth: { principal: { userId: USER_ID, orgId: null } } as never,
      handle: {
        row: {
          worktreeId: WORKSPACE_ID,
          userId: USER_ID,
          orgId: null,
          runtimeLocations: [],
          gitUrl: 'https://github.com/acme/web',
          gitBranch: 'trunk',
          deletionStartedAt: null,
          deletionCompletedAt: null,
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        control: {} as never,
        status: 'running',
        sandboxId: sandboxId as never,
        runtime: null,
        summaryUnavailable: false,
      },
      spec: workspaceSpec,
      cloudAgentSessionId: 'workspace_55555555-5555-4555-8555-555555555555',
      kiloSessionId,
      runtimeAuth: { kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } as never,
      model: 'kilo/test',
    });
    const registration = buildControlPlaneSessionRegistration(
      metadata,
      buildControlPlaneSandboxSelection(metadata, env as never, sandboxId as never)
    );
    await expect(stub.prepare(registration)).resolves.toMatchObject({
      state: 'failed',
      reason: 'invalid_configuration',
    });
    wrapper.close();
  });

  it('adopts route-produced plain and profile-only specs at the worktree directory', async () => {
    const owner = { userId: USER_ID, orgId: null };
    const profileId = '22222222-2222-4222-8222-222222222222';
    const fakeDeps = (): SandboxLayerDeps => ({
      principal: owner,
      loadEnvironment: async () => {
        throw new Error('no environment in this fixture');
      },
      resolvePlacement: async () => ({
        provider: 'kilo-managed' as const,
        allocation: 'cloudflare-containers-standard-3' as const,
        binding: { kind: 'cloudflare-containers' as const },
      }),
      mergeProfile: async () => ({ resolvedProfileId: profileId, envVars: { PROFILE_VAR: 'x' } }),
      resolveGitCredential: async () => ({ token: 'git-token' }),
      resolveDefaultBranch: async () => 'trunk',
      decryptSecrets: async () => ({}),
    });
    const blankWorktree = 'worktree_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const profileWorktree = 'worktree_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const cases = [
      {
        workspaceId: blankWorktree,
        sandboxId: 'sbx__v1_adopt_blank',
        layers: await resolveSandboxLayers(fakeDeps(), {
          worktreeId: blankWorktree,
        }),
      },
      {
        workspaceId: profileWorktree,
        sandboxId: 'sbx__v1_adopt_profile',
        layers: await resolveSandboxLayers(fakeDeps(), {
          worktreeId: profileWorktree,
          profileId,
        }),
      },
    ];
    for (const item of cases) {
      const spec = workspaceSpecFor({
        owner,
        layers: item.layers,
        label: null,
        idleTimeoutSeconds: undefined,
      });
      expect(spec.directory).toBe(`/workspace/${USER_ID}/worktrees/${item.workspaceId}`);
      const stub = sandboxNamespace.getByName(item.sandboxId);
      await expect(
        stub.adoptWorkspace({
          workspaceId: item.workspaceId,
          contract: 'sandbox_v1',
          origin: 'sandbox-v1',
          spec,
        })
      ).resolves.toMatchObject({ specRevision: 1 });
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.spec.directory).toBe(
        spec.directory
      );
    }
  });

  it('wakes an environment workspace from a rebuilt preparation with its variables', async () => {
    const environment = {
      environmentId: '77777777-7777-4777-8777-777777777777',
      owner: { type: 'user' as const, id: USER_ID },
      configurationRevision: 1,
      repository: { platform: 'github' as const, repoFullName: 'acme/widgets' },
    };
    const { stub, provider } = await adoptedStub({
      mode: 'environment',
      directory: '/workspace/app',
      repositories: [{ fullName: 'acme/widgets', branch: 'trunk' }],
      environment,
      environmentId: environment.environmentId,
    });
    const preparation = {
      ...prepareSpec,
      directory: '/workspace/app',
      mode: 'environment' as const,
      git: { url: 'https://github.com/acme/widgets', platform: 'github' as const },
      branch: 'trunk',
      env: { API_URL: 'https://api.example.com' },
      startCommands: ['pnpm start'],
    };
    await expect(
      stub.wakeWorkspaceSandbox({
        spec: preparation,
        credentials: {
          sessionId: prepareSpec.sessionId,
          git: { token: 'wake-token', platform: 'github' },
        },
      })
    ).resolves.toMatchObject({ preparing: true });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_wake', allocationId, sandboxV1: true });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
    expect(frame).toMatchObject({
      type: 'sandbox.prepare',
      spec: {
        directory: '/workspace/app',
        env: { API_URL: 'https://api.example.com' },
        startCommands: ['pnpm start'],
      },
    });
    wrapper.close();
  });

  it('refuses a wrapper without the workspace-first runtime', async () => {
    const { stub, provider } = await adoptedStub();
    const prepared = await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    expect(prepared.state).toBe('preparing');
    const { wrapper, allocationId } = await connect(provider);
    const reply = await wrapper.hello({ wrapperId: 'wr_old', allocationId });
    expect(reply).toEqual({ type: 'shutdown', reason: 'sandbox_runtime_outdated' });
    expect(await wrapper.waitForClose()).toBe(1008);
  });

  it('prepares a blank workspace with no chat route', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    const { wrapper, allocationId } = await connect(provider);
    const welcome = await wrapper.hello({
      wrapperId: 'wr_new',
      allocationId,
      sandboxV1: true,
    });
    expect(welcome).toMatchObject({ type: 'welcome', sandboxV1: true });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(frame?.type).toBe('sandbox.prepare');
    if (frame?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
    expect(frame.spec.directory).toBe(DIRECTORY);
    expect(frame.spec.rootAlias).toBe('/workspace');
    expect(frame.credentials).toBeUndefined();
    wrapper.send({
      type: 'sandbox.result',
      requestId: frame.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () => {
      const status = await stub.getWorkspaceSandboxStatus();
      expect(status.workspace?.desiredState).toBe('ready');
    });
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      expect(db.select().from(routesTable).all()).toEqual([]);
      const workspace = db.select().from(workspaceSpecTable).get();
      expect(workspace?.harness).toBe('kilo2');
      expect(workspace?.ready_generation).not.toBeNull();
    });
  });

  it('runs a bounded command and returns its output', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_new', allocationId, sandboxV1: true });
    const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
    wrapper.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });

    const exec = stub.execWorkspaceCommand({
      processId: 'p-exec',
      argv: ['echo', 'hi'],
      cwd: `${DIRECTORY}/src`,
    });
    const start = await wrapper.nextSkipping([
      'heartbeat_ack',
      'sandbox.process.credit',
      'sandbox.file.data',
    ]);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected process start');
    expect(start.cwd).toBe('src');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: 'p-exec' },
    });
    wrapper.send({
      type: 'sandbox.process.output',
      processId: 'p-exec',
      seq: 0,
      stream: 'stdout',
      data: Buffer.from('hi\n').toString('base64'),
    });
    wrapper.send({ type: 'sandbox.process.exit', processId: 'p-exec', exitCode: 0 });
    await expect(exec).resolves.toMatchObject({ ok: true, exitCode: 0, stdout: 'hi\n' });
  });

  it('writes and reads a workspace file over the wrapper', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_new', allocationId, sandboxV1: true });
    const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
    wrapper.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });

    const write = stub.writeWorkspaceFile('notes.txt', Buffer.from('hello'));
    const begin = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (begin?.type !== 'sandbox.file.write.begin') throw new Error('expected write begin');
    expect(begin).toMatchObject({ path: 'notes.txt', size: 5 });
    wrapper.send({
      type: 'sandbox.result',
      requestId: begin.requestId,
      ok: true,
      result: { size: 0 },
    });
    const chunk = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (chunk?.type !== 'sandbox.file.write.chunk') throw new Error('expected write chunk');
    expect(Buffer.from(chunk.data, 'base64').toString('utf8')).toBe('hello');
    const end = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (end?.type !== 'sandbox.file.write.end') throw new Error('expected write end');
    wrapper.send({
      type: 'sandbox.result',
      requestId: end.requestId,
      ok: true,
      result: { size: 5 },
    });
    await expect(write).resolves.toEqual({ ok: true, value: { size: 5 } });

    const read = stub.readWorkspaceFile('notes.txt');
    const op = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (op?.type !== 'sandbox.file.op') throw new Error('expected file op');
    expect(op.op).toBe('read');
    wrapper.send({
      type: 'sandbox.file.data',
      requestId: op.requestId,
      seq: 0,
      data: Buffer.from('hello').toString('base64'),
    });
    wrapper.send({
      type: 'sandbox.result',
      requestId: op.requestId,
      ok: true,
      result: { size: 5 },
    });
    const readResult = await read;
    expect(readResult.ok).toBe(true);
    if (readResult.ok) expect(Buffer.from(readResult.value).toString('utf8')).toBe('hello');
  });

  it('keeps a 30-minute lease and extends idle only after successful mutations', async () => {
    const idleTimeoutMs = 30 * 60_000;
    const leaseMs = idleTimeoutMs + DEADLINE_MS.idleStopLeaseMargin;
    const { stub, provider } = await adoptedStub({ idleTimeoutMs });
    const { wrapper } = await prepareToReady(stub, provider);
    expect(provider.launchOptions[0]?.leaseAtLeastMs).toBe(leaseMs);
    await waitFor(() => expect(provider.leases).toEqual([leaseMs]));
    await runInDurableObject(stub, async instance => {
      const state = await instance.getAllocationState();
      const at = Date.now();
      await instance['writeAllocation']({ ...state, lastActivityAt: at - 12 * 60_000 }, state);
      await instance['applyEvent']({ type: 'tick', at });
      expect((await instance.getAllocationState()).kind).toBe('connected');
      expect(instance['workspaceIdleDue'](await instance.getAllocationState(), at)).toBe(false);
    });
    expect(provider.leases).toEqual([leaseMs]);
    expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(idleTimeoutMs);
    const firstActivity = (await stub.getAllocationState()).lastActivityAt;
    expect(firstActivity).not.toBeNull();

    const list = stub.listWorkspaceFiles('.');
    const listing = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(listing).toMatchObject({ type: 'sandbox.file.op', op: 'list' });
    if (listing?.type !== 'sandbox.file.op') throw new Error('expected list');
    wrapper.send({
      type: 'sandbox.result',
      requestId: listing.requestId,
      ok: true,
      result: { entries: [] },
    });
    await expect(list).resolves.toMatchObject({ ok: true });

    const failed = stub.removeWorkspacePath('missing');
    const removal = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (removal?.type !== 'sandbox.file.op') throw new Error('expected remove');
    wrapper.send({
      type: 'sandbox.result',
      requestId: removal.requestId,
      ok: false,
      error: { code: 'not_found', message: 'File missing', retryable: false },
    });
    await expect(failed).resolves.toMatchObject({ ok: false });
    expect((await stub.getAllocationState()).lastActivityAt).toBe(firstActivity);

    const mkdir = stub.mkdirWorkspacePath('new-directory');
    const createDirectory = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (createDirectory?.type !== 'sandbox.file.op') throw new Error('expected mkdir');
    expect(createDirectory.op).toBe('mkdir');
    wrapper.send({
      type: 'sandbox.result',
      requestId: createDirectory.requestId,
      ok: true,
      result: {},
    });
    await expect(mkdir).resolves.toMatchObject({ ok: true });
    await waitFor(() => expect(provider.leases).toEqual([leaseMs, leaseMs]));
    await runInDurableObject(stub, async instance => {
      const state = await instance.getAllocationState();
      expect(state.lastActivityAt).toBeGreaterThan(firstActivity!);
      const oldDeadline = firstActivity! + idleTimeoutMs;
      expect(instance['workspaceIdleDue'](state, oldDeadline)).toBe(false);
      expect(instance['workspaceIdleDue'](state, state.lastActivityAt! + idleTimeoutMs)).toBe(true);
    });
  });

  it('renews the managed lease on accepted preparation and the first exit between heartbeats', async () => {
    const idleTimeoutMs = 30 * 60_000;
    const leaseMs = idleTimeoutMs + DEADLINE_MS.idleStopLeaseMargin;
    const { stub, provider } = await adoptedStub({ idleTimeoutMs });
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    await waitFor(() => expect(provider.leases).toEqual([leaseMs]));
    const prepared = await stub.getAllocationState();
    const started = stub.startWorkspaceProcess({
      processId: 'p-between-heartbeats',
      argv: ['true'],
      timeoutMs: 5_000,
    });
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: start.processId },
    });
    await expect(started).resolves.toMatchObject({ ok: true });
    const exit = { type: 'sandbox.process.exit' as const, processId: start.processId, exitCode: 0 };
    wrapper.send(exit);
    await waitFor(() => expect(provider.leases).toEqual([leaseMs, leaseMs]));
    const completed = await stub.getAllocationState();
    expect(completed.lastFrameAt).toBe(prepared.lastFrameAt);
    expect(completed.lastActivityAt).toBeGreaterThan(prepared.lastActivityAt!);
    await runInDurableObject(stub, async instance => {
      expect(
        instance['workspaceIdleDue'](completed, prepared.lastActivityAt! + idleTimeoutMs)
      ).toBe(false);
      expect(
        instance['workspaceIdleDue'](completed, completed.lastActivityAt! + idleTimeoutMs)
      ).toBe(true);
    });

    const assertReplayDoesNotRenew = async (peer: FakeWrapper) => {
      const before = (await stub.getAllocationState()).lastFrameAt!;
      await waitFor(() => expect(Date.now()).toBeGreaterThan(before));
      peer.send(exit);
      // Wait until the socket has processed the exit. An inactive heartbeat does not renew.
      peer.heartbeat(false, false, []);
      await waitFor(async () => {
        expect((await stub.getAllocationState()).lastFrameAt).toBeGreaterThan(before);
      });
      expect((await stub.getAllocationState()).lastActivityAt).toBe(completed.lastActivityAt);
      expect(provider.leases).toEqual([leaseMs, leaseMs]);
    };
    await assertReplayDoesNotRenew(wrapper);
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    const { wrapper: resumed } = await connect(provider);
    await resumed.hello({ wrapperId: 'wr_new', allocationId, sandboxV1: true });
    await assertReplayDoesNotRenew(resumed);
    resumed.close();
  });

  it('retires processes from a prior allocation and expires old terminal rows', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const now = Date.now();
      for (const pid of ['p-old-running', 'p-old-starting', 'p-expired', 'p-recent']) {
        recordSandboxProcessStart(db, {
          pid,
          argv: ['sleep', '60'],
          cwd: null,
          allocationGeneration: 'gen-1',
          idempotencyKey: `key-${pid}`,
          requestSha256: `sha-${pid}`,
          startedAt: now,
        });
      }
      markSandboxProcessRunning(db, 'p-old-running');
      for (const [pid, endedAt] of [
        ['p-expired', now - 25 * 60 * 60_000],
        ['p-recent', now - 23 * 60 * 60_000],
      ] as const) {
        db.update(sandboxProcessesTable)
          .set({ status: 'exited', ended_at: endedAt })
          .where(eq(sandboxProcessesTable.pid, pid))
          .run();
      }
      const first = reconcileSandboxProcesses(
        db,
        [{ processId: 'p-old-running', status: 'running' }],
        now,
        'gen-2'
      );
      expect(first.lost.sort()).toEqual(['p-old-running', 'p-old-starting']);
      expect(liveSandboxProcesses(db)).toEqual([]);
      expect(readSandboxProcess(db, 'p-old-running')?.status).toBe('lost');
      expect(readSandboxProcess(db, 'p-expired')).toBeNull();
      expect(readSandboxProcess(db, 'p-recent')?.status).toBe('exited');
    });
  });

  it('reconciles the process table from the wrapper inventory', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      recordSandboxProcessStart(db, {
        pid: 'p-known',
        argv: ['sleep', '60'],
        cwd: null,
        allocationGeneration: 'gen-1',
        idempotencyKey: null,
        requestSha256: null,
        startedAt: Date.now(),
      });
      markSandboxProcessRunning(db, 'p-known');
      const first = reconcileSandboxProcesses(db, [
        { processId: 'p-known', status: 'running' },
        { processId: 'p-adopted', status: 'running' },
      ]);
      expect(first.adopted).toEqual(['p-adopted']);
      const second = reconcileSandboxProcesses(db, []);
      expect(second.lost.sort()).toEqual(['p-adopted', 'p-known']);
    });
  });
});

async function step<T>(name: string, promise: Promise<T>, timeoutMs = 5_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`step timed out: ${name}`)), timeoutMs)
    ),
  ]);
}

describe('sandbox v1 lifecycle and eviction', () => {
  it('keeps file data and process output on the preserved socket after eviction', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await step('prepare-ready', prepareToReady(stub, provider));

    const started = stub.startWorkspaceProcess({
      processId: 'p-evicted',
      argv: ['sleep', '30'],
      cwd: '/workspace/src',
      timeoutMs: 60_000,
    });
    const startFrame = await step(
      'start-frame',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (startFrame?.type !== 'sandbox.process.start') throw new Error('expected start');
    expect(startFrame.cwd).toBe('src');
    wrapper.send({
      type: 'sandbox.result',
      requestId: startFrame.requestId,
      ok: true,
      result: { processId: 'p-evicted' },
    });
    await expect(step('start-process', started)).resolves.toMatchObject({ ok: true });

    await step('evict', evictDurableObject(stub));
    // Eviction clears the in-memory doubles. Restore them before the next
    // workspace call, or the real compute admission refuses the workspace and
    // starts a stop whose KILL signal races the file frames below.
    await installTestDoubles(stub, provider);
    // A hibernating DO keeps the accepted socket. The same peer sends and
    // receives after eviction: no second hello and no new connection, so the
    // frames prove the preserved attachment rather than a fresh handshake.
    const write = stub.writeWorkspaceFile('after-eviction.txt', Buffer.from('still here'));
    const begin = await step(
      'write-begin',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (begin?.type !== 'sandbox.file.write.begin') throw new Error('expected write begin');
    wrapper.send({
      type: 'sandbox.result',
      requestId: begin.requestId,
      ok: true,
      result: { size: 0 },
    });
    const chunk = await step(
      'write-chunk',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    expect(chunk?.type).toBe('sandbox.file.write.chunk');
    const end = await step(
      'write-end',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (end?.type !== 'sandbox.file.write.end') throw new Error('expected write end');
    wrapper.send({
      type: 'sandbox.result',
      requestId: end.requestId,
      ok: true,
      result: { size: 10 },
    });
    await expect(write).resolves.toEqual({ ok: true, value: { size: 10 } });

    const read = stub.readWorkspaceFile('after-eviction.txt');
    const readFrame = await step(
      'read-frame',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (readFrame?.type !== 'sandbox.file.op' || readFrame.op !== 'read')
      throw new Error(`expected read, got ${readFrame?.type ?? 'no frame'}`);
    wrapper.send({
      type: 'sandbox.file.data',
      requestId: readFrame.requestId,
      seq: 0,
      data: Buffer.from('still here').toString('base64'),
    });
    wrapper.send({
      type: 'sandbox.result',
      requestId: readFrame.requestId,
      ok: true,
      result: { size: 10 },
    });
    const received = await step('inbound file data', read);
    expect(received.ok && Buffer.from(received.value).toString()).toBe('still here');

    wrapper.send({
      type: 'sandbox.process.output',
      processId: 'p-evicted',
      seq: 0,
      stream: 'stdout',
      data: Buffer.from('late\n').toString('base64'),
    });
    wrapper.send({ type: 'sandbox.process.exit', processId: 'p-evicted', exitCode: 0 });
    await waitFor(async () => {
      const processes = await stub.getWorkspaceProcesses();
      expect(processes.find(process => process.pid === 'p-evicted')).toMatchObject({
        status: 'exited',
        lastSeq: 1,
      });
    });
  });

  it('acknowledges the current signal after eviction without clearing a newer signal', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const started = stub.startWorkspaceProcess({
      processId: 'p-signal',
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
    });
    const startFrame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (startFrame?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: startFrame.requestId,
      ok: true,
      result: { processId: 'p-signal' },
    });
    await expect(started).resolves.toMatchObject({ ok: true });
    // The first signal is dispatched but never acknowledged.
    const signalled = stub.signalWorkspaceProcess({ processId: 'p-signal', signal: 'TERM' });
    await expect(signalled).resolves.toMatchObject({ ok: true });
    const firstSignal = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (firstSignal?.type !== 'sandbox.process.signal') throw new Error('expected TERM');

    await evictDurableObject(stub);
    await installTestDoubles(stub, provider);
    const reconnect = await trackWrapper(
      await FakeWrapper.connect({
        sandboxId: SANDBOX_ID,
        credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
      })
    );
    await reconnect.hello({
      wrapperId: 'wr_signal',
      allocationId,
      sandboxV1: true,
      processes: [{ processId: 'p-signal', status: 'running' }],
    });
    const redelivered = await reconnect.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(redelivered).toMatchObject({
      type: 'sandbox.process.signal',
      requestId: firstSignal.requestId,
    });
    await expect(
      stub.signalWorkspaceProcess({ processId: 'p-signal', signal: 'KILL' })
    ).resolves.toMatchObject({ ok: true });
    const kill = await reconnect.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (kill?.type !== 'sandbox.process.signal') throw new Error('expected KILL');
    expect(kill.requestId).not.toBe(firstSignal.requestId);
    reconnect.send({
      type: 'sandbox.result',
      requestId: firstSignal.requestId,
      ok: true,
      result: null,
    });
    reconnect.heartbeat(false, false, [{ processId: 'p-signal', status: 'running' }]);
    expect(await reconnect.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])).toMatchObject(
      { type: 'sandbox.process.signal', requestId: kill.requestId, signal: 'KILL' }
    );
    reconnect.send({ type: 'sandbox.result', requestId: kill.requestId, ok: true, result: null });
    await waitFor(async () => {
      expect((await stub.getWorkspaceProcesses())[0]).toMatchObject({
        status: 'running',
        pendingSignal: null,
        pendingSignalRequestId: null,
      });
    });
    const unexpected: unknown[] = [];
    reconnect.onFrame(frame => {
      if (frame.type === 'sandbox.process.signal') unexpected.push(frame);
    });
    const beforeHeartbeat = (await stub.getAllocationState()).lastFrameAt!;
    reconnect.heartbeat(false, false, [{ processId: 'p-signal', status: 'running' }]);
    await waitFor(async () =>
      expect((await stub.getAllocationState()).lastFrameAt).toBeGreaterThan(beforeHeartbeat)
    );
    expect(unexpected).toEqual([]);
    reconnect.send({
      type: 'sandbox.process.exit',
      processId: 'p-signal',
      signal: 'SIGTERM',
      timedOut: true,
      error: 'output_drain_timeout',
    });
    await waitFor(async () => {
      const record = (await stub.getWorkspaceProcesses()).find(
        process => process.pid === 'p-signal'
      );
      expect(record).toMatchObject({
        status: 'exited',
        pendingSignal: null,
        timedOut: true,
        error: 'output_drain_timeout',
      });
    });
  });

  it.each(['direct', 'alarm'])(
    'purges process rows before %s exclusive deletion completes',
    async path => {
      const { stub } = await adoptedStub();
      await runInDurableObject(stub, async (_instance, state) => {
        recordSandboxProcessStart(drizzle(state.storage, { logger: false }), {
          pid: 'p-deleted',
          argv: ['sleep', '10'],
          cwd: null,
          allocationGeneration: 'allocation-fixture',
          idempotencyKey: null,
          requestSha256: null,
          startedAt: Date.now(),
        });
      });
      expect(await stub.getWorkspaceProcesses()).toHaveLength(1);
      if (path === 'direct') {
        await expect(
          stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
        ).resolves.toEqual({ deleted: true, cleanup: 'complete' });
      } else {
        await runInDurableObject(stub, async (_instance, state) => {
          await state.storage.setAlarm(Date.now() + 60_000);
          markWorkspaceDeleted(drizzle(state.storage, { logger: false }));
        });
        await evictDurableObject(stub);
        expect(await runDurableObjectAlarm(stub)).toBe(true);
      }
      await waitFor(async () => {
        await runInDurableObject(stub, async instance => {
          const internals = instance as unknown as {
            workspaceDeletionPending(record: unknown): Promise<boolean>;
            workspaceSpec(): unknown;
          };
          expect(await internals.workspaceDeletionPending(internals.workspaceSpec())).toBe(false);
        });
      });
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
      expect(await stub.getWorkspaceProcesses()).toEqual([]);
    }
  );

  it('never sends a preparation paused before its queued handoff when deletion wins', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const frames: string[] = [];
    wrapper.onFrame(frame => frames.push(frame.type));
    await runInDurableObject(stub, async instance => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const internals = instance as unknown as {
        workspacePrepareSpecWithProvenance(spec: typeof prepareSpec): Promise<typeof prepareSpec>;
      };
      const original = internals.workspacePrepareSpecWithProvenance.bind(instance);
      internals.workspacePrepareSpecWithProvenance = async value => {
        entered.resolve();
        await resume.promise;
        return value;
      };
      try {
        await instance.prepareWorkspaceSandbox({ spec: prepareSpec });
        await entered.promise;
        await instance.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID });
      } finally {
        resume.resolve();
        internals.workspacePrepareSpecWithProvenance = original;
      }
    });
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
    expect(frames).not.toContain('sandbox.prepare');
  });

  it('wakes an environment workspace from its verified disk without its current configuration', async () => {
    const environment = {
      environmentId: '99999999-9999-4999-8999-999999999999',
      owner: { type: 'user' as const, id: USER_ID },
      configurationRevision: 1,
      repository: { platform: 'github' as const, repoFullName: 'acme/widgets' },
    };
    const environmentSpec = spec({
      mode: 'environment',
      directory: '/workspace/app',
      repositories: [{ fullName: 'acme/widgets', branch: 'trunk' }],
      environment,
      environmentId: environment.environmentId,
    });
    const { stub, provider } = await adoptedStub(environmentSpec);
    Object.assign(provider.adapter, {
      workspaceSnapshots: {
        provider: 'cloudflare-containers',
        compatibleBase: async () => ({ currentBaseImage: 'image-test' }),
        capture: async () => ({
          status: 'stored' as const,
          snapshotId: 'environment-snapshot',
          capturedAt: Date.now(),
          baseImage: 'image-test',
          durationMs: 1,
        }),
      },
      stop: async () => 'terminal' as const,
    });
    const { wrapper, allocationId } = await prepareToReady(
      stub,
      provider,
      'wr_environment',
      true,
      {
        ...prepareSpec,
        directory: '/workspace/app',
        mode: 'environment',
        git: { url: 'https://github.com/acme/widgets', platform: 'github' },
        branch: 'trunk',
      },
      {
        sessionId: prepareSpec.sessionId,
        git: { token: 'environment-token', platform: 'github' },
      }
    );
    wrapper.heartbeat(false, false, []);
    await waitFor(async () =>
      runInDurableObject(stub, async (_instance, state) => {
        const disk = readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }));
        expect(disk).toMatchObject({ allocationId, prepared: true });
      })
    );
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    wrapper.close();

    // No fresh preparation and no environment read: the persisted preparation
    // restores the verified disk, so a changed environment cannot block the wake.
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const next = await connect(provider, 1);
    expect(provider.launchOptions[1]?.snapshot).toMatchObject({
      snapshotId: 'environment-snapshot',
    });
    await next.wrapper.hello({
      wrapperId: 'wr_environment_restore',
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
        directory: '/workspace/app',
        workspaceSnapshot: {
          workspaceId: WORKSPACE_ID,
          directory: '/workspace/app',
        },
      },
    });
    next.wrapper.close();
  });

  it('requires the profile layers when a stopped ephemeral sandbox prepares a fresh disk', async () => {
    // Vercel keeps no disk after a stop, so this blank profile sandbox always
    // starts from a fresh disk. The persisted preparation strips the profile's
    // environment, so a wake without rebuilt layers would run its setup without
    // those values.
    const profileId = '22222222-2222-4222-8222-222222222222';
    const { stub, provider } = await adoptedStub({
      mode: 'blank',
      provider: 'vercel',
      allocation: 'vercel-small',
      providerBinding: {
        kind: 'vercel',
        source: { kind: 'byoc', userId: USER_ID, credentialId: 'byoc-credential-1' },
      },
      profileId,
    });
    const preparation = {
      ...prepareSpec,
      env: { PROFILE_VAR: 'profile-fixture-value', PROFILE_SECRET: 'profile-fixture-secret' },
      setupCommands: ['node setup.js'],
    };
    const { wrapper } = await prepareToReady(
      stub,
      provider,
      'wr_profile_fresh',
      false,
      preparation
    );

    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    wrapper.close();

    // The disk decision belongs to the Durable Object: a layered workspace that
    // must prepare a fresh disk refuses a stripped wake before any compute
    // starts, even though a blank workspace needs no Git credential.
    const launches = provider.launchEnvs.length;
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'layers_required', retryable: true },
    });
    expect(provider.launchEnvs).toHaveLength(launches);

    // The rebuilt preparation carries the profile values and runs its setup.
    await expect(stub.wakeWorkspaceSandbox({ spec: preparation })).resolves.toMatchObject({
      preparing: true,
    });
    const next = await connect(provider, 1);
    await next.wrapper.hello({
      wrapperId: 'wr_profile_fresh_restore',
      allocationId: next.allocationId,
      sandboxV1: true,
    });
    const prepare = await next.wrapper.nextSkipping([
      'heartbeat_ack',
      'sandbox.process.credit',
      'session.release',
    ]);
    expect(prepare).toMatchObject({
      type: 'sandbox.prepare',
      spec: {
        directory: DIRECTORY,
        env: {
          PROFILE_VAR: 'profile-fixture-value',
          PROFILE_SECRET: 'profile-fixture-secret',
        },
        setupCommands: ['node setup.js'],
      },
    });
    next.wrapper.close();
  });

  it('wakes a plain EC2 sandbox with sufficient credentials without probing the retained disk', async () => {
    // The base path must not await the provider's retained-disk check: that
    // check can answer `stopping`, and the background launch already retries it.
    const { stub } = await stoppedEc2Workspace();

    await expect(
      stub.wakeWorkspaceSandbox({
        credentials: {
          sessionId: prepareSpec.sessionId,
          git: { token: 'wake-token', platform: 'github' },
        },
      })
    ).resolves.toMatchObject({ preparing: true });
  });

  it('answers a stopping retained-disk check as retryable for a layered fresh-disk wake', async () => {
    const { stub, provider } = await stoppedEc2Workspace({
      profileId: '22222222-2222-4222-8222-222222222222',
    });
    const launches = provider.launchEnvs.length;

    // The probe decides that a fresh disk is needed, so its inconclusive
    // `stopping` answer is a retryable disk state: no rebuild, no compute.
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      generation: '',
      preparing: false,
      error: {
        code: 'disk_recovery_pending',
        message: 'The current workspace disk needs a confirmed stop or wrapper reconnect',
        retryable: true,
      },
    });
    expect(provider.launchEnvs).toHaveLength(launches);
  });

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
    await runInDurableObject(stub, async instance => {
      // Exercise the allocation alarm's tick with the actual persisted idle deadline.
      const state = await instance.getAllocationState();
      const at = Date.now();
      await instance['writeAllocation'](
        { ...state, lastActivityAt: at - idleTimeoutMs + 5000 },
        state
      );
      await instance['applyEvent']({ type: 'tick', at });
      expect(instance['workspaceStopFlight']).toBeNull();
      await instance['writeAllocation'](
        { ...state, lastActivityAt: at - idleTimeoutMs - 5000 },
        state
      );
      await instance['applyEvent']({ type: 'tick', at });
      expect(instance['workspaceStopFlight']).not.toBeNull();
      await expect(instance['workspaceStopFlight']).resolves.toBe(false);
      expect(captures).toBeGreaterThan(0);
      expect(stops).toBe(0);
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
      const timers = instance['sandboxTimers']();
      Object.assign(instance, {
        provider: provider.adapter,
        createProviderAdapter: () => provider.adapter,
        ...fakeComputeAdmission,
        sandboxTimers: () => ({
          ...timers,
          providerStopAttemptMs: 100,
          providerStopLadderMs: [60_000],
        }),
      });
    };
    await evictDurableObject(stub);
    const retryAt = await runInDurableObject(stub, async (instance, state) => {
      await reattachProvider(instance);
      const current = await instance.getAllocationState();
      expect(current.lastFrameAt).toBe(disconnected.lastFrameAt);
      const reconnectMs = instance['sandboxTimers']().reconnectMs;
      const deadline = current.lastFrameAt! + reconnectMs;
      expect(instance['allocationAlarmAt'](current)).toBe(deadline);
      await instance['applyEvent']({ type: 'tick', at: deadline - 1 });
      expect(instance['workspaceStopFlight']).toBeNull();
      expect(verify).toEqual([]);
      const expired = Date.now() - reconnectMs;
      await instance['writeAllocation']({ ...current, lastFrameAt: expired }, current);
      await instance['applyEvent']({ type: 'tick', at: Date.now() });
      await expect(instance['workspaceStopFlight']).resolves.toBe(false);
      const afterTimeout = await instance.getAllocationState();
      expect(afterTimeout.lastFrameAt).toBe(expired);
      expect(verify).toEqual([disconnected.providerRef]);
      expect(retainedStops).toEqual([]);
      const retryAt = instance['allocationAlarmAt'](afterTimeout)!;
      expect((await state.storage.getAlarm())!).toBeLessThanOrEqual(retryAt);
      return retryAt;
    });
    // An earlier pending alarm is kept until delivery, then the handler arms the retry.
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
    await runInDurableObject(stub, async instance => {
      await reattachProvider(instance);
      expect(instance['allocationAlarmAt'](await instance.getAllocationState())).toBe(retryAt);
      await instance['applyEvent']({ type: 'tick', at: retryAt - 1 });
      expect(instance['workspaceStopFlight']).toBeNull();
      expect(verify).toEqual([disconnected.providerRef]);
      await instance['applyEvent']({ type: 'tick', at: retryAt });
      await expect(instance['workspaceStopFlight']).resolves.toBe(true);
    });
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
    await runInDurableObject(stub, async instance => {
      const timers = instance['sandboxTimers']();
      Object.assign(instance, { sandboxTimers: () => ({ ...timers, providerStopLadderMs: [] }) });
      const state = await instance.getAllocationState();
      const at = Date.now();
      await instance['writeAllocation']({ ...state, lastFrameAt: at - timers.reconnectMs }, state);
      await instance['applyEvent']({ type: 'tick', at });
      await expect(instance['workspaceStopFlight']).resolves.toBe(true);
    });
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
    const verifiedDisk = await runInDurableObject(stub, async (instance, state) => {
      expect((await instance['readWorkspaceStop']()).retainedDisk).toEqual({
        providerRef,
        allocationId,
      });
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
    await runInDurableObject(stub, async (instance, state) => {
      if (exhausted) {
        const timers = instance['sandboxTimers']();
        Object.assign(instance, {
          sandboxTimers: () => ({ ...timers, providerStopLadderMs: [60_000] }),
        });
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
              // Model a newer authenticated connection or allocation arriving during the provider read.
              await instance['enqueue'](async () => {
                const current = await instance.getAllocationState();
                await instance['writeAllocation'](
                  reconnected
                    ? { ...current, kind: 'connected', connectionId: 'connection-fixture' }
                    : {
                        ...current,
                        allocationId: 'new-allocation-fixture',
                        lastFrameAt: Date.now(),
                      },
                  current
                );
              });
              if (mode.endsWith('transient-failure'))
                throw new AwsRequestError(503, 'ServiceUnavailable');
              return true;
            },
          },
        });
      const current = await instance.getAllocationState();
      const at = Date.now();
      const expired = { ...current, lastFrameAt: at - instance['sandboxTimers']().reconnectMs };
      await instance['writeAllocation'](expired, current);
      await instance['applyEvent']({ type: 'tick', at });
      const flight = instance['workspaceStopFlight'];
      expect(flight).not.toBeNull();
      await expect(flight).resolves.toBe(safe);
      if (exhausted) {
        const retryAt = instance['allocationAlarmAt'](await instance.getAllocationState())!;
        expect(retryAt).toBeGreaterThan(at);
        await instance['applyEvent']({ type: 'tick', at: retryAt });
        await expect(instance['workspaceStopFlight']).resolves.toBe(false);
      }
      expect(readWorkspaceSnapshot(db, WORKSPACE_ID)).toEqual(descriptor);
      if (safe) return;
      const latest = await instance.getAllocationState();
      expect(instance['workspaceReconnectRetry'](expired)).toBeUndefined();
      if (reconnected) expect(latest.connectionId).toBe('connection-fixture');
      else if (replaced) expect(latest.allocationId).not.toBe(allocationId);
      else {
        expect(latest.allocationId).toBe(allocationId);
        expect(latest.lastFrameAt).toBeNull();
        expect(instance['allocationAlarmAt'](latest)).toBeNull();
        await instance['applyEvent']({ type: 'tick', at: at + 1 });
        expect(instance['workspaceStopFlight']).toBeNull();
      }
    });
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
        await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
          preparing: false,
          error: { code: 'credential_expired', retryable: true },
        });
        expect(provider.launchEnvs).toHaveLength(1);
        await expect(
          stub.wakeWorkspaceSandbox({
            credentials: { sessionId: prepareSpec.sessionId, git: { token: 'fresh-git-fixture' } },
          })
        ).resolves.toMatchObject({ preparing: true });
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
        expect(retry.credentials).toMatchObject({ git: { token: 'fresh-git-fixture' } });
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
      .prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec })
      .catch(error => error as Error);
    expect(afterDelete).toBeInstanceOf(Error);
  });
});

describe('sandbox v1 process and prepare fencing', () => {
  it.each(['capacity', 'not_ready'] as const)(
    'checks %s before admitting a retry with an expired process key',
    async code => {
      const { stub, provider } = await adoptedStub();
      await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
      const { wrapper, allocationId } = await connect(provider);
      await wrapper.hello({ wrapperId: 'wr_retry', allocationId, sandboxV1: true });
      const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (prepare?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
      const starts: string[] = [];
      wrapper.onFrame(frame => {
        if (frame.type !== 'sandbox.process.start') return;
        starts.push(frame.processId);
        wrapper.send({
          type: 'sandbox.result',
          requestId: frame.requestId,
          ok: true,
          result: { processId: frame.processId },
        });
      });
      try {
        if (code === 'capacity') {
          wrapper.send({
            type: 'sandbox.result',
            requestId: prepare.requestId,
            ok: true,
            result: { outcome: 'blank', setupExecuted: false },
          });
          await waitFor(async () =>
            expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
          );
          wrapper.heartbeat(
            false,
            false,
            Array.from({ length: 64 }, (_, index) => ({
              processId: `p-live-${index}`,
              status: 'running' as const,
            }))
          );
          await waitFor(async () => expect(await stub.getWorkspaceProcesses()).toHaveLength(64));
        } else {
          expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe(
            'preparing'
          );
        }

        await runInDurableObject(stub, async (_instance, state) => {
          const db = drizzle(state.storage, { logger: false });
          for (const [name, ageHours] of [
            ['recent', 1],
            ['expired', 25],
          ] as const) {
            const pid = `p-${name}`;
            const endedAt = Date.now() - ageHours * 60 * 60_000;
            recordSandboxProcessStart(db, {
              pid,
              argv: ['true'],
              cwd: null,
              allocationGeneration: allocationId,
              idempotencyKey: `key-${name}`,
              requestSha256: `sha-${name}`,
              startedAt: endedAt,
            });
            db.update(sandboxProcessesTable)
              .set({ status: 'exited', ended_at: endedAt })
              .where(eq(sandboxProcessesTable.pid, pid))
              .run();
          }
        });

        expect((await stub.getWorkspaceProcesses()).map(row => row.pid)).toContain('p-expired');

        const retry = { processId: 'p-retry', argv: ['true'], timeoutMs: 1_000 };
        await expect(
          stub.startWorkspaceProcess({
            ...retry,
            idempotencyKey: 'key-expired',
            requestSha256: 'sha-expired',
          })
        ).resolves.toMatchObject({ ok: false, error: { code } });
        await expect(
          stub.startWorkspaceProcess({
            ...retry,
            idempotencyKey: 'key-recent',
            requestSha256: 'sha-recent',
          })
        ).resolves.toEqual({ ok: true, processId: 'p-recent', replayed: true });
        expect(starts).toEqual([]);
        const rows = await stub.getWorkspaceProcesses();
        expect(rows).toHaveLength(code === 'capacity' ? 65 : 1);
        expect(rows.map(row => row.pid)).not.toContain('p-retry');
        expect(rows.map(row => row.pid)).not.toContain('p-expired');
      } finally {
        wrapper.close();
      }
    }
  );

  it('does not replay a failed start as a success', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const failed = stub.startWorkspaceProcess({
      processId: 'p-start-fail',
      argv: ['false'],
      timeoutMs: 5_000,
      idempotencyKey: 'key-start-fail',
      requestSha256: 'sha-start-fail',
    });
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: false,
      error: { code: 'unavailable', message: 'The process could not start', retryable: true },
    });
    await expect(failed).resolves.toMatchObject({ ok: false });
    expect(await stub.getWorkspaceProcesses()).toEqual([]);

    const retried = stub.startWorkspaceProcess({
      processId: 'p-start-fail',
      argv: ['false'],
      timeoutMs: 5_000,
      idempotencyKey: 'key-start-fail',
      requestSha256: 'sha-start-fail',
    });
    const again = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(again?.type).toBe('sandbox.process.start');
    if (again?.type !== 'sandbox.process.start') throw new Error('expected retried start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: again.requestId,
      ok: true,
      result: { processId: 'p-start-fail' },
    });
    await expect(retried).resolves.toMatchObject({ ok: true, replayed: false });
  });

  it('refuses a process ID reused for a different request', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const input = {
      processId: 'p-reused-id',
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
      requestSha256: 'sha-original',
    };
    const starting = stub.startWorkspaceProcess(input);
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: input.processId },
    });
    await expect(starting).resolves.toMatchObject({ ok: true, replayed: false });
    await expect(stub.startWorkspaceProcess(input)).resolves.toMatchObject({
      ok: true,
      replayed: true,
    });
    await expect(
      stub.startWorkspaceProcess({ ...input, argv: ['true'], requestSha256: 'sha-different' })
    ).resolves.toMatchObject({ ok: false, error: { code: 'idempotency_conflict' } });
    expect(await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 75)).toBeNull();
    wrapper.close();
  });

  it('keeps an uncertain start and confirms it through reconnect inventory', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const input = {
      processId: 'p-lost-start-ack',
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
      idempotencyKey: 'key-lost-start-ack',
      requestSha256: 'sha-lost-start-ack',
    };
    const start = stub.startWorkspaceProcess(input);
    expect(await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])).toMatchObject({
      type: 'sandbox.process.start',
      processId: input.processId,
    });

    const unavailable = { ok: false, error: { code: 'unavailable' } };
    await expect(stub.startWorkspaceProcess(input)).resolves.toMatchObject(unavailable);
    wrapper.close();
    await expect(start).resolves.toMatchObject(unavailable);
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await expect(stub.startWorkspaceProcess(input)).resolves.toMatchObject(unavailable);
    expect(await stub.getWorkspaceProcesses()).toMatchObject([
      { pid: input.processId, status: 'starting', idempotencyKey: input.idempotencyKey },
    ]);

    const { wrapper: resumed } = await connect(provider);
    await resumed.hello({
      wrapperId: 'wr_reconnected',
      allocationId,
      sandboxV1: true,
      processes: [{ processId: input.processId, status: 'running' }],
    });
    await waitFor(async () =>
      expect(await stub.getWorkspaceProcesses()).toMatchObject([
        { pid: input.processId, status: 'running', idempotencyKey: input.idempotencyKey },
      ])
    );
    await expect(
      stub.startWorkspaceProcess({ ...input, processId: 'p-same-key' })
    ).resolves.toEqual({ ok: true, processId: input.processId, replayed: true });
    expect(await resumed.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 75)).toBeNull();
    resumed.close();
  });

  it('returns the wrapper terminal result for exec', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const exec = stub.execWorkspaceCommand({
      processId: 'p-timeout',
      argv: ['sleep', '30'],
      timeoutMs: 1_000,
    });
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: 'p-timeout' },
    });
    wrapper.send({
      type: 'sandbox.process.exit',
      processId: 'p-timeout',
      timedOut: true,
      signal: 'SIGTERM',
    });
    await expect(exec).resolves.toMatchObject({
      ok: true,
      exitCode: null,
      signal: 'SIGTERM',
      timedOut: true,
    });
  });

  it('does not complete a preparation after the workspace stopped', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_fence', allocationId, sandboxV1: true });
    const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected prepare');

    const stopped = await stub.stopWorkspaceSandbox();
    expect(stopped.stopRequested).toBe(true);
    // A late reply from the superseded attempt must not resurrect the record.
    wrapper.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    const status = await stub.getWorkspaceSandboxStatus();
    expect(status.workspace?.desiredState).not.toBe('ready');
    expect(status.workspace?.readyGeneration).toBeNull();
  });
});

describe('sandbox v1 workspace credential grant', () => {
  it('renews, replaces, expires and revokes a managed workspace alias without minting a chat grant', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const { stub, provider } = await adoptedStub({}, { AGENT_ENV_VARS_PRIVATE_KEY: privateKey });
    const secret = (value: string) => ({
      SERVICE_TOKEN: {
        envelope: encryptWithPublicKey(value, publicKey),
        allowedHosts: ['api.example.com'],
        locations: ['header'],
      },
    });
    const original = secret('first-fixture-value');
    const prepare = (networkSecrets: ReturnType<typeof secret>) =>
      stub.prepareWorkspaceSandbox({
        spec: prepareSpec,
        credentials: { sessionId: prepareSpec.sessionId, networkSecrets },
      });
    await prepare(original);
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_egress', allocationId, sandboxV1: true });
    async function acknowledgePrepare() {
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (frame?.type !== 'sandbox.prepare') throw new Error('Expected sandbox preparation');
      expect(frame.credentials).not.toHaveProperty('kilo');
      wrapper.send({
        type: 'sandbox.result',
        requestId: frame.requestId,
        ok: true,
        result: { outcome: 'blank', setupExecuted: false },
      });
      await waitFor(async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
      );
      const alias = frame.spec.env?.SERVICE_TOKEN;
      if (alias === undefined) throw new Error('Expected a workspace network alias');
      return alias;
    }
    const resolve = (
      credential: string,
      outboundContainerId = fakeOutboundContainerId(SANDBOX_ID)
    ) =>
      stub.resolveCredential({
        credential,
        outboundContainerId,
        method: 'GET',
        url: 'https://api.example.com/data',
      });
    const initial = await acknowledgePrepare();
    await expect(resolve(initial)).resolves.toMatchObject({
      type: 'network',
      value: 'first-fixture-value',
    });
    await expect(resolve(initial, 'wrong-container')).resolves.toBeNull();

    await prepare(original);
    expect(await acknowledgePrepare()).toBe(initial);
    await prepare(secret('replacement-fixture-value'));
    const replacement = await acknowledgePrepare();
    expect(replacement).not.toBe(initial);
    await expect(resolve(initial)).resolves.toBeNull();
    await expect(resolve(replacement)).resolves.toMatchObject({
      type: 'network',
      value: 'replacement-fixture-value',
    });
    const started = stub.startWorkspaceProcess({
      processId: 'p-with-egress',
      argv: ['true'],
      timeoutMs: 5000,
    });
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('Expected the process frame');
    expect(start.env).toEqual({ SERVICE_TOKEN: replacement });
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: start.processId },
    });
    wrapper.send({ type: 'sandbox.process.exit', processId: start.processId, exitCode: 0 });
    await expect(started).resolves.toMatchObject({ ok: true });

    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      expect(db.select().from(routesTable).all()).toEqual([]);
      expect(db.select().from(networkSecretSnapshotsTable).all()[0]?.scope_id).toBe(
        `sandbox-v1/${WORKSPACE_ID}`
      );
      db.update(workspacePrepareGrantTable)
        .set({ expires_at: Date.now() - 1 })
        .where(eq(workspacePrepareGrantTable.workspace_id, WORKSPACE_ID))
        .run();
    });
    await expect(resolve(replacement)).resolves.toBeNull();
    await prepare(original);
    const live = await acknowledgePrepare();
    await stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID });
    await expect(resolve(live)).resolves.toBeNull();
  });

  it('pins EC2 proxy hosts and uses only the live workspace parameter version', async () => {
    const fixture = await awsEgressFixture();
    const awsWorkspace = fixture.context.workspace!;
    awsWorkspace.sandboxId = SANDBOX_ID;
    fixture.context.sandboxId = SANDBOX_ID;
    fixture.context.allocation.providerRef = awsEc2Ref(awsWorkspace);
    fixture.context.grants = [];
    fixture.context.liveSessionIds = [];
    const { stub, provider } = await adoptedStub({
      provider: 'aws-ec2',
      allocation: 'aws-ec2-8g',
      providerBinding: { kind: 'aws-ec2', source: { kind: 'byoc', ...fixture.context.byoc } },
    });
    await runInDurableObject(stub, async instance => {
      Reflect.set(instance, 'awsEgressAdmission', fixture.api);
    });
    const installation = fixture.config.installation;
    const parameter = `/kilo/${installation}/secrets/22222222-2222-4222-8222-222222222222`;
    const prepare = (version: number) =>
      stub.prepareWorkspaceSandbox({
        spec: prepareSpec,
        credentials: {
          sessionId: prepareSpec.sessionId,
          networkSecrets: {
            SERVICE_TOKEN: {
              aws: { installation, parameter, version },
              allowedHosts: ['api.example.com'],
              locations: ['header'],
            },
          },
        },
      });
    await prepare(1);
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_aws_egress', allocationId, sandboxV1: true });
    async function finish() {
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (frame?.type !== 'sandbox.prepare') throw new Error('Expected sandbox preparation');
      wrapper.send({
        type: 'sandbox.result',
        requestId: frame.requestId,
        ok: true,
        result: { outcome: 'blank', setupExecuted: false },
      });
      await waitFor(async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
      );
      const alias = frame.spec.env?.SERVICE_TOKEN;
      if (alias === undefined) throw new Error('Expected a workspace alias');
      return alias;
    }
    const resolve = (credential: string) =>
      stub.resolveAwsNetworkSecret(fixture.proof, {
        credential,
        method: 'GET',
        url: 'https://api.example.com/data',
      });
    const initial = await finish();
    await runInDurableObject(stub, async instance => {
      expect(Reflect.get(instance, 'providerPin')).toMatchObject({
        provider: 'aws-ec2',
        configuration: { instanceType: 'm7i.large' },
        networkSecretHosts: ['api.example.com'],
      });
    });
    await expect(resolve(initial)).resolves.toMatchObject({
      kind: 'resolved',
      secret: { aws: { version: 1 } },
    });
    await prepare(1);
    expect(await finish()).toBe(initial);
    await prepare(2);
    const replacement = await finish();
    await expect(resolve(initial)).resolves.toEqual({ kind: 'unknown' });
    await expect(resolve(replacement)).resolves.toMatchObject({
      kind: 'resolved',
      secret: { aws: { version: 2 } },
    });
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage, { logger: false })
        .update(workspacePrepareGrantTable)
        .set({ expires_at: Date.now() - 1 })
        .where(eq(workspacePrepareGrantTable.workspace_id, WORKSPACE_ID))
        .run();
    });
    await expect(resolve(replacement)).resolves.toEqual({ kind: 'unknown' });
    await prepare(2);
    const live = await finish();
    await stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID });
    await expect(resolve(live)).resolves.toEqual({ kind: 'unknown' });
  });

  it('refuses a private clone without fresh credentials and rejects credential-bearing URLs', async () => {
    const { stub, provider } = await adoptedStub({
      mode: 'repository',
      repositories: [{ fullName: 'o/r' }],
    });
    const repository = {
      ...prepareSpec,
      mode: 'repository' as const,
      git: { url: 'https://github.com/o/r' },
    };
    await runInDurableObject(stub, async instance => {
      await expect(instance.prepareWorkspaceSandbox({ spec: repository })).rejects.toThrow(
        'fresh Git credential'
      );
      await expect(
        instance.prepareWorkspaceSandbox({
          spec: { ...repository, git: { url: 'https://github.com/o/r?token=fixture' } },
        })
      ).rejects.toThrow('credential-free HTTP URL');
    });
    expect(provider.launchEnvs).toHaveLength(0);
    await stub.prepareWorkspaceSandbox({
      spec: repository,
      credentials: { sessionId: prepareSpec.sessionId, git: { token: 'git-fixture' } },
    });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_repo', allocationId, sandboxV1: true });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(frame).toMatchObject({
      type: 'sandbox.prepare',
      credentials: { git: { token: 'git-fixture' } },
    });
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'credential_expired' },
    });
    expect(provider.launchEnvs).toHaveLength(1);
    await expect(
      stub.wakeWorkspaceSandbox({
        credentials: { sessionId: prepareSpec.sessionId, git: { token: 'fresh-git-fixture' } },
      })
    ).resolves.toMatchObject({ preparing: true });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
  });

  it('stores the least-privilege grant and revokes it with the workspace', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({
      ensure: {},
      spec: prepareSpec,
      credentials: {
        sessionId: prepareSpec.sessionId,
        git: { token: 'not-a-real-token', platform: 'github' },
        networkSecrets: {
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
      },
    });
    const grant = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      return {
        grant: db.select().from(workspacePrepareGrantTable).get(),
        secrets: db.select().from(networkSecretSnapshotsTable).all(),
      };
    });
    expect(grant.grant?.workspace_id).toBe(WORKSPACE_ID);
    expect(grant.grant?.network_secret_names).toContain('SERVICE_TOKEN');
    // Only the minted grant snapshot is stored, never a plaintext value.
    expect(JSON.stringify(grant.secrets)).toContain('SERVICE_TOKEN');
    expect(JSON.stringify(grant.secrets)).not.toContain('invented-plaintext');
    const { allocationId } = await connect(provider);
    const wrapper = await trackWrapper(
      await FakeWrapper.connect({
        sandboxId: SANDBOX_ID,
        credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
      })
    );
    await wrapper.hello({ wrapperId: 'wr_grant', allocationId, sandboxV1: true });
    const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected prepare');
    wrapper.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });
    await stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID });
    const after = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      return {
        grant: db.select().from(workspacePrepareGrantTable).get(),
        secrets: db.select().from(networkSecretSnapshotsTable).all(),
      };
    });
    expect(after.grant).toBeUndefined();
    expect(after.secrets).toEqual([]);
  });
});

describe('sandbox v1 process inventory budget', () => {
  it('admits 64 live IDs and refuses the 65th before dispatch', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const live = Array.from({ length: 64 }, (_, index) => `p-${index}`);
    const inventory = live.map(processId => ({ processId, status: 'running' as const }));
    wrapper.heartbeat(false, false, inventory);
    await waitFor(async () => {
      const running = (await stub.getWorkspaceProcesses()).filter(
        process => process.status === 'running'
      );
      expect(running).toHaveLength(64);
    });

    await evictDurableObject(stub);
    await installTestDoubles(stub, provider);
    const reconnect = await trackWrapper(
      await FakeWrapper.connect({
        sandboxId: SANDBOX_ID,
        credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
      })
    );
    await reconnect.hello({
      wrapperId: 'wr_capacity',
      allocationId,
      sandboxV1: true,
      processes: inventory,
    });
    await waitFor(async () => {
      const running = (await stub.getWorkspaceProcesses()).filter(
        process => process.status === 'running'
      );
      expect(running).toHaveLength(64);
    });

    const before = reconnect.receivedFrames();
    const refused = await stub.startWorkspaceProcess({
      processId: 'p-overflow',
      argv: ['true'],
      timeoutMs: 1_000,
    });
    expect(refused).toMatchObject({ ok: false, error: { code: 'capacity' } });
    await new Promise(resolve => setTimeout(resolve, 100));
    // A refused start never reaches the wrapper, so no child is spawned.
    expect(reconnect.receivedFrames()).toBe(before);
    expect((await stub.getWorkspaceProcesses()).some(process => process.pid === 'p-overflow')).toBe(
      false
    );

    // The live inventory drops one process before its terminal frame arrives;
    // reconciliation marks it lost, then the retained terminal frame corrects it
    // to exited instead of losing the recoverable result.
    reconnect.heartbeat(
      false,
      false,
      inventory.filter(entry => entry.processId !== 'p-0')
    );
    await waitFor(async () => {
      expect(
        (await stub.getWorkspaceProcesses()).find(process => process.pid === 'p-0')?.status
      ).toBe('lost');
    });
    reconnect.send({ type: 'sandbox.process.exit', processId: 'p-0', exitCode: 0 });
    await waitFor(async () => {
      expect(
        (await stub.getWorkspaceProcesses()).find(process => process.pid === 'p-0')?.status
      ).toBe('exited');
    });
    // The freed slot admits a replacement.
    const started = stub.startWorkspaceProcess({
      processId: 'p-replacement',
      argv: ['true'],
      timeoutMs: 1_000,
    });
    const frame = await reconnect.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (frame?.type !== 'sandbox.process.start') throw new Error('expected start frame');
    reconnect.send({
      type: 'sandbox.result',
      requestId: frame.requestId,
      ok: true,
      result: { processId: 'p-replacement' },
    });
    await expect(started).resolves.toMatchObject({ ok: true });
  });
});

describe('retained workspace release', () => {
  const GENERATION = '11111111-2222-4333-8444-555555555555';
  const RETAINED_ALLOCATION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const SESSION = 'workspace_22222222-3333-4444-8555-666666666666';
  const KILO_SESSION = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
  const RELEASE_KEY = 'retained_workspace_release';

  /** The route a one-off or interactive session leaves behind. */
  function chatRoute(origin: string, state: RouteRecord['state'] = 'ready'): RouteRecord {
    return {
      sessionId: SESSION,
      spec: {
        sessionId: SESSION,
        kiloSessionId: KILO_SESSION,
        directory: DIRECTORY,
        attemptId: 'attempt-1',
      },
      grant: null,
      credentialSource: {
        userId: USER_ID,
        kiloSessionId: KILO_SESSION,
        runtimeCredentialKind: 'uts-inference',
        createdOnPlatform: origin,
        scopeId: WORKSPACE_ID,
        workspaceId: WORKSPACE_ID,
      },
      environment: null,
      state,
      attemptId: 'attempt-1',
      attemptDeadlineAt: Date.now() + 3_600_000,
      reason: null,
    };
  }

  /** A provider whose stopped workspace keeps one root disk this test controls. */
  async function adoptedRetained(
    graceMs: number,
    options: {
      contract?: 'sandbox_v1' | 'legacy_chat_workspace';
      destroyResults?: Array<'terminal' | 'retryable'>;
    } = {}
  ) {
    const provider = fakeProvider();
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await installTestDoubles(stub, provider, { BYOC_RETAINED_DISK_IDLE_MS: String(graceMs) });
    await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: options.contract ?? 'legacy_chat_workspace',
      origin: 'cloud-agent-web',
      spec: spec(),
    });
    const destroyed: string[] = [];
    const destroyCalls: Array<{ generation: string; allocationId?: string }> = [];
    const results = [...(options.destroyResults ?? [])];
    const availableCalls: number[] = [];
    // The provider's view of the disk. A newer allocation can take the same
    // generation, so the tests change `allocationId` while the DO still reports
    // `stopped`. `phase` mirrors the EC2 workspace lifecycle.
    const retained = {
      generation: GENERATION,
      allocationId: RETAINED_ALLOCATION,
      phase: 'retained' as 'retained' | 'reserved' | 'destroying',
    };
    Object.assign(provider.adapter, {
      retainedWorkspace: {
        diskSizeGiB: 32,
        available: async () => {
          availableCalls.push(Date.now());
          return true;
        },
        verifyCurrentDisk: async () => true,
        stopVerified: async () => 'terminal' as const,
        target: async () => ({
          generation: retained.generation,
          allocationId: retained.allocationId,
          retained: retained.phase === 'retained',
        }),
        destroy: async (disk: { generation: string; allocationId?: string }) => {
          // Record every call, including a refused fence, so a Sandbox DO claim
          // regression fails here and not only in the lifecycle unit tests.
          destroyCalls.push(disk);
          if (disk.generation !== retained.generation) return 'terminal' as const;
          if (disk.allocationId !== undefined) {
            if (retained.phase !== 'retained' && retained.phase !== 'destroying')
              return 'terminal' as const;
            if (disk.allocationId !== retained.allocationId) return 'terminal' as const;
          }
          retained.phase = 'destroying';
          destroyed.push(disk.generation);
          return results.shift() ?? ('terminal' as const);
        },
      },
    });
    return { stub, provider, destroyed, destroyCalls, retained, availableCalls };
  }

  /** Reinstalls the test doubles after eviction, which drops in-memory state. */
  async function reattach(
    stub: DurableObjectStub<SandboxControlV2>,
    provider: ReturnType<typeof fakeProvider>,
    testEnv: Record<string, unknown>
  ) {
    await runInDurableObject(stub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
        RUNTIME_RELEASE_DESCRIPTOR_KILO2: kilo2ReleaseDescriptor(),
        ...testEnv,
      });
      Object.assign(instance, {
        createProviderAdapter: () => provider.adapter,
        provider: provider.adapter,
        ...fakeComputeAdmission,
      });
    });
  }

  /** Prepares the workspace, disconnects, then stops the allocation. */
  async function prepareAndStop(
    stub: DurableObjectStub<SandboxControlV2>,
    provider: ReturnType<typeof fakeProvider>,
    origin?: string
  ) {
    const { wrapper } = await prepareToReady(stub, provider);
    if (origin !== undefined) {
      await runInDurableObject(stub, instance => {
        writeRoute(instance['db'], chatRoute(origin));
      });
    }
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await runInDurableObject(stub, instance =>
      instance['applyEvent']({ type: 'stop-requested', at: Date.now(), reason: 'sandbox_stopped' })
    );
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
  }

  async function moveReleaseDue(stub: DurableObjectStub<SandboxControlV2>) {
    await runInDurableObject(stub, (_instance, state) => {
      const record = state.storage.kv.get<Record<string, unknown>>(RELEASE_KEY);
      if (!record) throw new Error('expected a scheduled release');
      state.storage.kv.put(RELEASE_KEY, {
        ...record,
        retryAt: Date.now() - 1,
        dueAt: Date.now() - 1,
      });
    });
  }

  const release = (stub: DurableObjectStub<SandboxControlV2>) =>
    runInDurableObject(stub, instance => instance['retainedWorkspaceRelease']());

  it('releases the retained disk after the grace period and never before it', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(3_600_000);
    expect(scheduled.retryAt).toBe(scheduled.dueAt);
    expect(scheduled.startedAt).toBeUndefined();

    // The obligation is armed for the due instant, not for now.
    const candidate = await runInDurableObject(stub, async instance => {
      const candidates = await instance['alarmCandidates'](await instance['readAllocation']());
      return candidates.find(candidate =>
        candidate.obligations.includes('retained-workspace-deletion')
      );
    });
    expect(candidate?.at).toBe(scheduled.dueAt);

    await runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']());
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeDefined();

    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']());
    expect(destroyed).toEqual([GENERATION]);
    expect(await release(stub)).toBeUndefined();
    expect(await stub.getAllocationState()).toMatchObject({ kind: 'stopped' });
  });

  it('cancels the release when an interactive route keeps the workspace', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toBeDefined();
    await runInDurableObject(stub, async instance => {
      writeRoute(instance['db'], chatRoute('cloud-agent-web'));
      expect(
        await instance['retainedWorkspaceReleaseBlocker'](await instance['readAllocation']())
      ).toBe('interactive_route');
    });
    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']());
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeUndefined();
  });

  it('blocks the release for a preparing route and a pending retained restore', async () => {
    const { stub, provider } = await adoptedRetained(0);
    await prepareToReady(stub, provider);
    await runInDurableObject(stub, async instance => {
      const stopped = { ...(await instance['readAllocation']()), kind: 'stopped' as const };
      writeRoute(instance['db'], chatRoute('webhook', 'preparing'));
      expect(await instance['retainedWorkspaceReleaseBlocker'](stopped)).toBe('preparing_route');
      await instance['scheduleRetainedWorkspaceRelease'](stopped);
      expect(instance['retainedWorkspaceRelease']()).toBeUndefined();

      // A restore that has not reported success yet, as after a failed resume.
      const disk = readWorkspaceSnapshotAllocation(instance['db']);
      if (!disk) throw new Error('expected a tracked disk');
      writeWorkspaceSnapshotAllocation(instance['db'], {
        ...disk,
        prepared: undefined,
        restore: { sourceAllocationId: disk.allocationId, confirmed: true, retained: true },
      });
      writeRoute(instance['db'], chatRoute('webhook'));
      expect(await instance['retainedWorkspaceReleaseBlocker'](stopped)).toBe('pending_restore');
      await instance['scheduleRetainedWorkspaceRelease'](stopped);
      expect(instance['retainedWorkspaceRelease']()).toBeUndefined();
    });
    expect(await release(stub)).toBeUndefined();
  });

  it('reuses the retained disk when the workspace wakes before expiry', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toBeDefined();
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    await waitFor(async () => expect(await release(stub)).toBeUndefined());
    expect(destroyed).toEqual([]);
  });

  it('does not destroy a disk a newer allocation has already reserved', async () => {
    const { stub, provider, destroyed, destroyCalls } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, async (instance, state) => {
      const current = await instance['readAllocation']();
      await instance['writeAllocation'](
        { ...current, kind: 'creating', allocationId: 'new-allocation-fixture' },
        current
      );
      const record = state.storage.kv.get<Record<string, unknown>>(RELEASE_KEY);
      if (!record) throw new Error('expected a scheduled release');
      state.storage.kv.put(RELEASE_KEY, { ...record, retryAt: Date.now() - 1 });
    });
    await runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']());
    expect(destroyCalls).toEqual([]);
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeUndefined();
  });

  it('does not destroy a disk a newer provider allocation took in the same generation', async () => {
    const { stub, provider, destroyed, destroyCalls, retained } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toMatchObject({ allocationId: RETAINED_ALLOCATION });
    // A provider create that outlived its timeout reserves the retained disk
    // under a new allocation while the DO still reports `stopped`.
    retained.allocationId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']());
    expect(destroyCalls).toEqual([]);
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeUndefined();
    expect((await stub.getAllocationState()).kind).toBe('stopped');
  });

  it('does not schedule a release after a newer allocation reserved the disk', async () => {
    const { stub, provider, destroyed, destroyCalls, retained } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.delete(RELEASE_KEY);
    });
    // The reserve wins before the alarm schedules: the provider reports a
    // reserved disk, not a retained one.
    retained.phase = 'reserved';
    retained.allocationId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await runInDurableObject(stub, async instance => {
      await instance['scheduleRetainedWorkspaceRelease'](await instance['readAllocation']());
    });
    expect(await release(stub)).toBeUndefined();
    expect(destroyCalls).toEqual([]);
    expect(destroyed).toEqual([]);
  });

  it('refuses preparation admission when the release started after the early check', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, async (_instance, state) => {
      const record = state.storage.kv.get<Record<string, unknown>>(RELEASE_KEY);
      if (!record) throw new Error('expected a scheduled release');
      state.storage.kv.put(RELEASE_KEY, { ...record, startedAt: Date.now() });
    });
    await expect(stub.prepareV1WorkspaceSandbox({ spec: prepareSpec })).resolves.toMatchObject({
      error: { code: 'disk_recovery_pending', retryable: true },
    });
    // A restorable-disk check must report the pending release, not "no disk".
    await expect(
      runInDurableObject(stub, instance =>
        instance['workspaceDiskCanRestore'](instance['workspaceSpec']()!)
      )
    ).rejects.toMatchObject({ code: 'stopping' });
  });

  it('refuses a route create with the retryable pending-disk reason', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, async (_instance, state) => {
      const record = state.storage.kv.get<Record<string, unknown>>(RELEASE_KEY);
      if (!record) throw new Error('expected a scheduled release');
      state.storage.kv.put(RELEASE_KEY, { ...record, startedAt: Date.now() });
    });
    const { spec, credentials } = buildControlPlaneSessionRegistration(
      {
        metadataSchemaVersion: 2,
        identity: {
          sessionId: prepareSpec.sessionId,
          userId: USER_ID,
          createdOnPlatform: 'cloud-agent-web',
        },
        auth: { kiloSessionId: KILO_SESSION, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare-containers',
          worktreeId: WORKSPACE_ID,
          workspacePath: DIRECTORY,
        },
        lifecycle: { version: 1, timestamp: 1 },
      },
      { provider: 'cloudflare-containers' }
    );
    await expect(stub.prepare({ spec, credentials })).resolves.toMatchObject({
      state: 'failed',
      attemptId: spec.attemptId,
      reason: 'disk_recovery_pending',
    });
  });

  it('keeps a started release through a wake and finishes it from the alarm', async () => {
    const { stub, provider, destroyed, destroyCalls, availableCalls } = await adoptedRetained(0, {
      destroyResults: ['retryable', 'terminal'],
    });
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']());
    const started = await release(stub);
    expect(started).toMatchObject({ attempts: 1, startedAt: expect.any(Number) });
    expect(destroyed).toEqual([GENERATION]);

    // A wake between the two destroy attempts must not cancel the committed
    // teardown, and must not ask the provider about the disk either.
    const lookups = availableCalls.length;
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({
      preparing: false,
      error: { code: 'disk_recovery_pending' },
    });
    expect(availableCalls).toHaveLength(lookups);
    expect(await release(stub)).toMatchObject({ attempts: 1, startedAt: started!.startedAt });

    await evictDurableObject(stub);
    await reattach(stub, provider, { BYOC_RETAINED_DISK_IDLE_MS: '0' });
    await moveReleaseDue(stub);
    await runDurableObjectAlarm(stub);
    await waitFor(async () => expect(await release(stub)).toBeUndefined());
    expect(destroyed).toEqual([GENERATION, GENERATION]);
    expect(destroyCalls).toHaveLength(2);
    expect((await stub.getAllocationState()).kind).toBe('stopped');
  });

  it('advances the retry backoff across a restart and stays idempotent', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(0, {
      destroyResults: ['retryable', 'retryable', 'terminal'],
    });
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']());
    const first = await release(stub);
    expect(first).toMatchObject({ attempts: 1, startedAt: expect.any(Number) });
    expect(first!.retryAt).toBeGreaterThan(Date.now());
    expect(destroyed).toEqual([GENERATION]);

    await evictDurableObject(stub);
    await reattach(stub, provider, { BYOC_RETAINED_DISK_IDLE_MS: '0' });
    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']());
    const second = await release(stub);
    expect(second).toMatchObject({ attempts: 2, startedAt: first!.startedAt });
    expect(second!.retryAt).toBeGreaterThan(first!.retryAt);
    expect(destroyed).toEqual([GENERATION, GENERATION]);

    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']());
    expect(destroyed).toEqual([GENERATION, GENERATION, GENERATION]);
    expect(await release(stub)).toBeUndefined();
  });

  it('advances the backoff when a provider read throws', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    provider.adapter.retainedWorkspace!.target = async () => {
      throw new Error('provider read failed');
    };
    await moveReleaseDue(stub);
    await expect(
      runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']())
    ).rejects.toThrow('provider read failed');
    const record = await release(stub);
    expect(record).toMatchObject({ attempts: 1 });
    expect(record!.retryAt).toBeGreaterThan(Date.now());
    expect(record!.startedAt).toBeUndefined();
  });

  it('keeps a last-route release successful when disk scheduling fails', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    const clearRelease = () =>
      runInDurableObject(stub, async (_instance, state) => {
        state.storage.kv.delete(RELEASE_KEY);
      });
    const addRoute = () =>
      runInDurableObject(stub, instance => {
        writeRoute(instance['db'], chatRoute('webhook'));
      });

    // The release RPC removes the last route and schedules the grace period.
    await clearRelease();
    await addRoute();
    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(await release(stub)).toMatchObject({ allocationId: RETAINED_ALLOCATION });

    // A provider read failure after the route is gone must not fail the RPC.
    await clearRelease();
    await addRoute();
    provider.adapter.retainedWorkspace!.target = async () => {
      throw new Error('provider read failed');
    };
    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(await release(stub)).toBeUndefined();
    await runInDurableObject(stub, instance => {
      expect(instance['db'].select().from(routesTable).all()).toEqual([]);
    });
  });

  it('keeps explicit workspace deletion on its immediate path', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toBeDefined();
    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toEqual({ deleted: true, cleanup: 'complete' });
    expect(destroyed).toEqual([GENERATION]);
    expect(await release(stub)).toBeUndefined();
  });

  it('never releases a sandbox_v1 workspace with no routes', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(0, { contract: 'sandbox_v1' });
    await prepareAndStop(stub, provider);
    expect(await release(stub)).toBeUndefined();
    await runInDurableObject(stub, async instance => {
      expect(
        await instance['retainedWorkspaceReleaseBlocker'](await instance['readAllocation']())
      ).toBe('sandbox_v1_workspace');
    });
    await runInDurableObject(stub, instance => instance['reconcileRetainedWorkspaceRelease']());
    expect(destroyed).toEqual([]);
  });
});
