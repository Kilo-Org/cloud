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
import { afterEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { ALARM_FAILURE_BACKOFF_MS } from '../../src/control-plane/alarm-failure-backoff.js';
import {
  setUtsSocketHeaders,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
} from '../../src/uts-socket-revocation.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { buildControlPlaneSessionRegistration } from '../../src/control-plane/session/registration.js';
import { getSandboxSessionStub } from '../../src/sandbox-session/session-stub.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import type { Env } from '../../src/types.js';
import { chatMetadata } from '../../src/v1/chats.js';
import { resolveSandboxLayers, type SandboxLayerDeps } from '../../src/v1/sandbox-layers.js';
import { sandboxIdForWorktree, workspaceSpecFor } from '../../src/v1/workspaces.js';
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
  markWorkspacePrepareFailed,
  readWorkspaceSpec,
  type WorkspaceSpecPayload,
} from '../../src/control-plane/sandbox/workspace-spec.js';
import {
  workspaceDirectory,
  workspacePlacementInput,
} from '../../src/control-plane/sandbox/workspace-placement.js';
import { loadWorktreeDeletionJournal } from '../../src/control-plane/sandbox/worktree-deletion.js';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshot,
  writeWorkspaceSnapshotAllocation,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { awsEgressFixture } from '../fixtures/aws-egress.js';
import { awsEc2Ref } from '../../src/sandbox-control/aws-ec2-lifecycle.js';
import { parseControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import {
  readWorkspaceScmGrant,
  revokeWorkspaceScmGrant,
  writeWorkspaceScmGrant,
  type WorkspaceScmGrant,
} from '../../src/control-plane/sandbox/workspace-scm-grant.js';
import { listScopeGrants, writeScopeGrant } from '../../src/control-plane/sandbox/scope-grants.js';
import { awsEc2WorkspaceStorage } from '../../src/control-plane/sandbox/aws-ec2-storage.js';
import type { AwsEc2Workspace } from '../../src/sandbox-control/aws-ec2-lifecycle.js';
import { createControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import { EC2_TEST_CONFIG } from '../fixtures/aws-ec2.js';
import { writeRoute, type RouteRecord } from '../../src/control-plane/sandbox/routes.js';
import {
  reconcileRetainedWorkspaceRelease,
  retainedWorkspaceReleaseBlockerFor,
  scheduleRetainedWorkspaceRelease,
} from '../../src/control-plane/sandbox/workspace-teardown.js';
import { workspaceDiskCanRestore } from '../../src/control-plane/sandbox/workspace-prepare.js';
import { DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS } from '../../src/control-plane/sandbox/retained-workspace-release.js';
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
import { FakeWrapper, type FakeWrapperHelloInput } from './helpers/fake-wrapper.js';
import { createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { waitFor } from './wait-for.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
import type {
  SandboxPrepareCredentials,
  SandboxPrepareSpec,
} from '../../src/shared/control-plane-protocol.js';
import { FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS } from '../../src/shared/control-plane-timers.js';
import {
  alarmAt,
  defaultTimers,
  failAlarmCall,
  holdQueue,
  installUtsFixture,
  maintenanceAlarmAt,
  readWorkspaceDeletionRetry,
  seedAlarm,
  sandboxDb,
  seedAllocation,
  startQueued,
  storedProviderPin,
} from './helpers/sandbox-control.js';
import { installFakeProvider, setComputeAdmission, setTimers } from './helpers/sandbox-seams.js';

const SANDBOX_ID = 'sbx__sandbox_v1_spec';
const WORKSPACE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const USER_ID = 'user-test';
const DIRECTORY = `/workspace/${USER_ID}/worktrees/${WORKSPACE_ID}`;
const ISOLATED_ORG_ID = '22222222-2222-4222-8222-222222222222';
const isolatedRepositoryWorkspace = {
  mode: 'repository',
  directory: workspaceDirectory(WORKSPACE_ID, { userId: USER_ID, orgId: ISOLATED_ORG_ID }, null),
  owner: { userId: USER_ID, orgId: ISOLATED_ORG_ID },
  payer: { type: 'org', id: ISOLATED_ORG_ID },
  repositories: [{ fullName: 'acme/widgets' }],
  repositoryPolicy: 'isolated-read-only',
  repositoryAuthority: {
    integrationId: '33333333-3333-4333-8333-333333333333',
    repositoryId: 1729,
  },
} satisfies Partial<WorkspaceSpecPayload>;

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

const admitted = async () => ({ ok: true }) as const;

/** The preparation's session, typed as the credentials schema has it. */
const preparationSession = prepareSpec.sessionId as SandboxPrepareCredentials['sessionId'];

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
    installFakeProvider(instance, provider.adapter);
    setComputeAdmission(instance, admitted);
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
  preparation: Omit<typeof prepareSpec, 'mode'> & {
    mode: SandboxPrepareSpec['mode'];
  } = prepareSpec,
  credentials?: Parameters<
    Awaited<ReturnType<typeof adoptedStub>>['stub']['prepareWorkspaceSandbox']
  >[0]['credentials'],
  hello: Partial<FakeWrapperHelloInput> = {}
) {
  await stub.prepareWorkspaceSandbox({
    spec: preparation,
    ...(credentials === undefined ? {} : { credentials }),
  });
  const { wrapper, allocationId } = await connect(provider);
  await wrapper.hello({ wrapperId, allocationId, sandboxV1: true, workspaceSnapshots, ...hello });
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

const ec2Placement = {
  provider: 'aws-ec2',
  allocation: 'aws-ec2-8g',
  providerBinding: {
    kind: 'aws-ec2',
    source: { kind: 'byoc', userId: USER_ID, credentialId: EC2_CREDENTIAL_ID },
  },
} satisfies Partial<WorkspaceSpecPayload>;

/**
 * Makes the fake provider keep the workspace disk across a stop, as EC2 does, so a stop needs a
 * verified disk. The counts say what the DO asked; `available` and `stopVerified` answer it and
 * may be replaced.
 */
function retainDisk(provider: ReturnType<typeof fakeProvider>) {
  const disk = {
    availableCalls: 0,
    verifyCalls: 0,
    available: async (): Promise<boolean> => true,
    stopVerified: async (): Promise<'terminal'> => 'terminal',
  };
  Object.assign(provider.adapter, {
    retainedWorkspace: {
      available: async () => {
        disk.availableCalls++;
        return disk.available();
      },
      target: async () => undefined,
      verifyCurrentDisk: async () => {
        disk.verifyCalls++;
        return true;
      },
      stopVerified: () => disk.stopVerified(),
      destroy: async () => 'destroyed' as const,
    },
  });
  return disk;
}

/**
 * A prepared EC2 workspace with a retained disk, connected, whose wrapper reported the idle
 * heartbeat a disk-verified stop needs.
 */
async function readyEc2Workspace(
  overrides: Partial<WorkspaceSpecPayload> = {},
  preparation: Parameters<typeof prepareToReady>[4] = prepareSpec
) {
  const { stub, provider } = await adoptedStub({ mode: 'blank', ...ec2Placement, ...overrides });
  const disk = retainDisk(provider);
  const { wrapper } = await prepareToReady(stub, provider, 'wr_ec2_retained', true, preparation, {
    sessionId: preparationSession,
    git: { token: 'prepare-token', platform: 'github' },
  });
  wrapper.heartbeat(false, false, []);
  await waitFor(async () =>
    runInDurableObject(stub, async (_instance, state) => {
      const current = readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }));
      expect(current).toMatchObject({ prepared: true });
      expect(current?.idleConnectionId).toBeTruthy();
    })
  );
  return { stub, provider, wrapper, disk };
}

/**
 * A prepared EC2 workspace with a retained disk, stopped, whose
 * retained-disk check answers `stopping` from the moment this helper returns.
 */
async function stoppedEc2Workspace(
  overrides: Partial<WorkspaceSpecPayload> = {},
  preparation: Parameters<typeof prepareToReady>[4] = prepareSpec
) {
  const { stub, provider, wrapper, disk } = await readyEc2Workspace(overrides, preparation);
  await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
  await waitFor(async () => {
    const state = await stub.getAllocationState();
    expect(state.kind).toBe('stopped');
    expect(state.unconfirmedProviderRef).toBeNull();
  });
  wrapper.close();
  disk.available = async () => {
    throw new ProviderCreationError('stopping');
  };
  return { stub, provider, disk };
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
      // A read on the serial queue: it returns once the work queued before it has run.
      stub.getWrapperId(),
      5_000
    );
  } finally {
    vi.unstubAllGlobals();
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
      setComputeAdmission(instance, async () => ({
        ok: false,
        reason: 'managed_compute_not_paid',
      }));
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
    await wrapper.next();
    await runInDurableObject(stub, async (_instance, state) => {
      const scheduled = state.storage.kv.get<number>(key);
      expectScheduled(scheduled, from);
      expect(await state.storage.getAlarm()).toBeLessThanOrEqual(scheduled ?? 0);
    });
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

    await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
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

  it('reads the placement from the workspace record', async () => {
    const { stub } = await adoptedStub();
    const placement = await runInDurableObject(stub, async (_instance, state) =>
      workspacePlacementInput(
        readWorkspaceSpec(drizzle(state.storage, { logger: false })),
        state.id.name ?? state.id.toString()
      )
    );
    expect(placement.provider).toBe('cloudflare-containers');
    expect(placement.allocationName).toBeUndefined();
    expect(placement.configuration).toEqual({
      provider: 'cloudflare-containers',
      instance: 'standard-3',
    });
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
    ).resolves.toMatchObject({ state: 'preparing' });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(frame).toMatchObject({ type: 'session.prepare', spec: { directory: DIRECTORY } });
    // The record decides the checkout: the blank workspace has no repository.
    if (frame?.type === 'session.prepare') expect(frame.spec.git).toBeUndefined();
    wrapper.close();
  });

  it('keeps the winning Factory chat claim across concurrent claims and Sandbox eviction', async () => {
    const grantId = crypto.randomUUID();
    const { stub } = await adoptedStub({ factoryGrantId: grantId });
    const first = {
      grantId,
      sessionId: prepareSpec.sessionId,
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    const second = { ...first, kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb' };
    await expect(stub.claimFactoryChat({ ...first, grantId: crypto.randomUUID() })).resolves.toBe(
      'workspace_not_found'
    );
    const results = await Promise.all([
      stub.claimFactoryChat(first),
      stub.claimFactoryChat(second),
    ]);
    expect(results.toSorted()).toEqual(['chat_conflict', 'reserved']);
    const [winner, loser] = results[0] === 'reserved' ? [first, second] : [second, first];
    await evictDurableObject(stub);
    await expect(stub.getFactoryChatClaim()).resolves.toEqual(winner);
    await expect(stub.claimFactoryChat(winner)).resolves.toBe('reserved');
    await expect(stub.claimFactoryChat(loser)).resolves.toBe('chat_conflict');
  });

  it('confirms the original Factory stop after eviction without stopping a running replacement', async () => {
    const grantId = crypto.randomUUID();
    const { stub, provider } = await adoptedStub({ factoryGrantId: grantId });
    const request = { grantId, keyHash: 'a'.repeat(64) };
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const providerStop = vi.spyOn(provider.adapter, 'stop');
    await expect(stub.stopIsolatedRepositoryWorkspace(request.keyHash)).resolves.toBe('not_owned');
    await expect(
      stub.stopFactoryWorkspace({ ...request, grantId: crypto.randomUUID() })
    ).resolves.toBe('not_owned');
    await expect(stub.stopFactoryWorkspace(request)).resolves.toBe('pending');
    await waitFor(async () => {
      expect(await stub.getAllocationState()).toMatchObject({
        kind: 'stopped',
        unconfirmedProviderRef: null,
      });
    });
    expect(providerStop).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ intentId: allocationId })
    );
    await expect(stub.stopFactoryWorkspace(request)).resolves.toBe('confirmed');
    wrapper.close();
    await evictDurableObject(stub);
    await installTestDoubles(stub, provider);
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const replacement = await connect(provider, 1);
    expect(replacement.allocationId).not.toBe(allocationId);
    await replacement.wrapper.hello({
      wrapperId: 'wr_stop_replacement',
      allocationId: replacement.allocationId,
      sandboxV1: true,
    });
    await expect(stub.stopFactoryWorkspace(request)).resolves.toBe('confirmed');
    await expect(stub.getAllocationState()).resolves.toMatchObject({
      kind: 'connected',
      allocationId: replacement.allocationId,
    });
    expect(providerStop).toHaveBeenCalledOnce();
    const evidence = await stub.readFactoryAllocationEvidence();
    expect(evidence?.allocations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ allocationId, stoppedAt: expect.any(Number) }),
        expect.objectContaining({ allocationId: replacement.allocationId, stoppedAt: null }),
      ])
    );
    replacement.wrapper.close();
  });

  it('force-stops a Factory-created isolated repository workspace on a normal credential stop', async () => {
    const grantId = crypto.randomUUID();
    const { stub, provider } = await adoptedStub({
      ...isolatedRepositoryWorkspace,
      factoryGrantId: grantId,
    });
    const allocationId = crypto.randomUUID();
    const providerRef = `mem_${allocationId}`;
    const fenceAndStop = vi
      .fn<NonNullable<ProviderAdapter['fenceAndStop']>>()
      .mockResolvedValue('terminal');
    provider.adapter.fenceAndStop = fenceAndStop;
    await runInDurableObject(stub, async (instance, state) => {
      vi.spyOn(instance['owners'].stop, 'join').mockResolvedValue(false);
      seedAllocation(state, {
        ...(await instance.getAllocationState()),
        kind: 'starting',
        allocationId,
        providerRef,
        firstConnectDeadlineAt: Date.now() + 60_000,
      });
    });
    const keyHash = 'a'.repeat(64);
    await expect(
      stub.stopFactoryWorkspace({ grantId: crypto.randomUUID(), keyHash })
    ).resolves.toBe('not_owned');
    await expect(stub.stopIsolatedRepositoryWorkspace(keyHash)).resolves.toBe('pending');
    expect(fenceAndStop).not.toHaveBeenCalled();

    const forceAt = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
    if (forceAt === null) throw new Error('Expected a forced stop deadline');
    await alarmAt(stub, forceAt);
    expect(fenceAndStop).toHaveBeenCalledExactlyOnceWith(
      providerRef,
      expect.objectContaining({ intentId: allocationId })
    );
    expect((await stub.getAllocationState()).kind).toBe('stopped');
    await expect(stub.stopIsolatedRepositoryWorkspace(keyHash)).resolves.toBe('confirmed');
  });

  it.each(['Factory', 'PAT isolated'])(
    'prunes %s sandbox stop receipts in batches only after permanent deletion',
    async kind => {
      const grantId = kind === 'Factory' ? crypto.randomUUID() : undefined;
      const { stub, provider } = await adoptedStub(
        grantId === undefined ? isolatedRepositoryWorkspace : { factoryGrantId: grantId }
      );
      const stop = (keyHash: string) =>
        grantId === undefined
          ? stub.stopIsolatedRepositoryWorkspace(keyHash)
          : stub.stopFactoryWorkspace({ grantId, keyHash });
      const key = 'a'.repeat(64);
      const prefix = 'factory_explicit_stop/';
      await expect(stop(key)).resolves.toBe('confirmed');
      await runInDurableObject(stub, (_, state) => {
        for (let index = 0; index < 128; index++) {
          state.storage.kv.put(prefix + index.toString(16).padStart(64, '0'), {
            allocationId: null,
          });
        }
        state.storage.kv.put('unrelated_test_data', true);
      });
      const count = () =>
        runInDurableObject(stub, (_, state) => [...state.storage.kv.list({ prefix })].length);
      await alarmAt(stub);
      await expect(count()).resolves.toBe(129);

      await expect(
        stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
      ).resolves.toEqual({ deleted: true, cleanup: 'complete' });
      await expect(stop(key)).resolves.toBe('not_owned');
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      await expect(count()).resolves.toBe(1);

      await evictDurableObject(stub);
      await installTestDoubles(stub, provider);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      await expect(stop(key)).resolves.toBe('not_owned');
      await expect(stop('b'.repeat(64))).resolves.toBe('not_owned');
      await expect(count()).resolves.toBe(0);
      await runInDurableObject(stub, (_, state) => {
        expect(state.storage.kv.get('unrelated_test_data')).toBe(true);
        expect(
          markWorkspacePrepareFailed(sandboxDb(state), { error: 'late launch failure' })
        ).toMatchObject({ desiredState: 'deleted' });
      });
      await expect(stop(key)).resolves.toBe('not_owned');
    }
  );

  it('drains compacted stop markers after isolated workspace deletion even without receipts', async () => {
    const { stub, provider } = await adoptedStub(isolatedRepositoryWorkspace);
    const prefix = 'isolated-allocation-stopped:';
    await runInDurableObject(stub, (_, state) => {
      for (let index = 0; index < 129; index++) state.storage.kv.put(prefix + index, true);
    });
    const count = () =>
      runInDurableObject(stub, (_, state) => [...state.storage.kv.list({ prefix })].length);
    await alarmAt(stub);
    await expect(count()).resolves.toBe(129);

    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toEqual({ deleted: true, cleanup: 'complete' });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await expect(count()).resolves.toBe(1);

    await evictDurableObject(stub);
    await installTestDoubles(stub, provider);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await expect(count()).resolves.toBe(0);
    expect(await runDurableObjectAlarm(stub)).toBe(false);
  });

  it('releases only the exact Factory claim that still belongs to one attempt', async () => {
    const grantId = crypto.randomUUID();
    const { stub } = await adoptedStub({ factoryGrantId: grantId });
    const first = {
      grantId,
      sessionId: prepareSpec.sessionId,
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      rollbackToken: crypto.randomUUID(),
    };
    const second = {
      ...first,
      kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
      rollbackToken: crypto.randomUUID(),
    };
    await expect(stub.claimFactoryChat(first)).resolves.toBe('reserved');
    await stub.releaseFactoryChat({ ...first, rollbackToken: second.rollbackToken });
    await expect(stub.claimFactoryChat(second)).resolves.toBe('chat_conflict');
    await stub.releaseFactoryChat(first);
    await expect(stub.claimFactoryChat(second)).resolves.toBe('reserved');

    const replay = { ...second, rollbackToken: crypto.randomUUID() };
    await expect(stub.claimFactoryChat(replay)).resolves.toBe('reserved');
    await evictDurableObject(stub);
    await stub.releaseFactoryChat(second);
    await stub.releaseFactoryChat(replay);
    await expect(stub.claimFactoryChat(first)).resolves.toBe('chat_conflict');
  });

  it('attaches only its reserved Factory chat with matching Session metadata, even after allocation replacement', async () => {
    const grantId = crypto.randomUUID();
    const orgId = crypto.randomUUID();
    const owner = { userId: USER_ID, orgId };
    const directory = workspaceDirectory(WORKSPACE_ID, owner, null);
    const { stub, provider } = await adoptedStub({
      factoryGrantId: grantId,
      owner,
      payer: { type: 'org', id: orgId },
      mode: 'repository',
      directory,
      repositories: [{ fullName: 'acme/web', branch: 'trunk' }],
    });
    const prepare = {
      ...prepareSpec,
      mode: 'repository' as const,
      directory,
      git: { url: 'https://github.com/acme/web', platform: 'github' as const },
      branch: 'trunk',
    };
    const git = {
      sessionId: preparationSession,
      git: { token: 'fixture', platform: 'github' as const },
    };
    const { wrapper, allocationId } = await prepareToReady(
      stub,
      provider,
      'wr_factory_claim',
      false,
      prepare,
      git
    );
    const claim = {
      grantId,
      sessionId: prepareSpec.sessionId,
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    const metadata = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { ...owner, sessionId: claim.sessionId, createdOnPlatform: 'sandbox-v1' },
      auth: {
        kiloSessionId: claim.kiloSessionId,
        factoryGrantId: grantId,
        kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
      },
      repository: { type: 'github', repo: 'Acme/Web' },
      workspace: { sandboxId: SANDBOX_ID, worktreeId: WORKSPACE_ID, workspacePath: directory },
      lifecycle: { version: 1, timestamp: 1 },
    });
    const session = getSandboxSessionStub(env as unknown as Env, USER_ID, claim.sessionId);
    const storeMetadata = (factoryGrantId?: string) =>
      runInDurableObject(session, async (instance, state) => {
        await instance.getMetadata();
        const stored = { ...metadata, auth: { ...metadata.auth, factoryGrantId } };
        Object.assign(instance, { metadata: stored });
        await state.storage.put('session_metadata', stored);
      });
    const registration = {
      spec: {
        sessionId: claim.sessionId,
        kiloSessionId: claim.kiloSessionId,
        directory,
        attemptId: 'factory-chat',
      },
      credentials: {
        userId: USER_ID,
        orgId,
        kiloSessionId: claim.kiloSessionId,
        workspaceId: WORKSPACE_ID,
        scopeId: WORKSPACE_ID,
        kiloToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
      },
    };
    const denied = { state: 'failed', reason: 'invalid_configuration' };
    await storeMetadata(grantId);
    await expect(stub.prepare(registration)).resolves.toMatchObject(denied);
    await expect(stub.claimFactoryChat(claim)).resolves.toBe('reserved');
    const unavailable = { state: 'failed', reason: 'factory_authorization_unavailable' };
    await runInDurableObject(session, instance => {
      vi.spyOn(Object.getPrototypeOf(instance), 'getMetadata')
        .mockRejectedValueOnce(new Error('Session RPC unavailable'))
        .mockImplementationOnce(async () => {
          await new Promise(resolve => setTimeout(resolve, 1_250));
          return metadata;
        });
    });
    await expect(stub.prepare(registration)).resolves.toMatchObject(unavailable);
    await expect(stub.prepare(registration)).resolves.toMatchObject(unavailable);
    await runInDurableObject(session, instance => {
      Object.assign(instance, { metadata: { ...metadata, identity: {} } });
    });
    await expect(stub.prepare(registration)).resolves.toMatchObject(denied);
    for (const otherGrant of [undefined, crypto.randomUUID()]) {
      await storeMetadata(otherGrant);
      await expect(stub.prepare(registration)).resolves.toMatchObject(denied);
    }
    await storeMetadata(grantId);
    await expect(
      stub.prepare({
        ...registration,
        spec: {
          ...registration.spec,
          sessionId: `workspace_${crypto.randomUUID()}`,
        },
      })
    ).resolves.toMatchObject(denied);
    expect(await stub.status({ sessionId: claim.sessionId })).toMatchObject({
      view: { state: 'unknown' },
    });

    const installMintingPeer = (result?: 'null' | 'rpc-error') =>
      runInDurableObject(stub, instance => {
        const peer = createRuntimeProxyMintingPeer(
          instance.env,
          () => ({ userId: USER_ID, kiloSessionId: claim.kiloSessionId }),
          12_000
        );
        Object.assign(instance, {
          sessionPeerFor: (_ownerId: string, sessionId: string) => ({
            ...peer(sessionId),
            ...(result === undefined
              ? {}
              : {
                  issueRuntimeCredentialProxyGrant: async () => {
                    if (result === 'rpc-error') throw new Error('Session mint RPC unavailable');
                    return null;
                  },
                }),
          }),
        });
      });
    for (const result of ['null', 'rpc-error'] as const) {
      await installMintingPeer(result);
      const view = await stub.prepare(registration);
      expect(view.state).toBe('preparing');
      if (view.state !== 'preparing') throw new Error('Expected a fenced preparation attempt');
      await waitFor(async () =>
        expect(await stub.status({ sessionId: claim.sessionId })).toMatchObject({
          view: { ...unavailable, attemptId: view.attemptId },
        })
      );
    }
    const attachChat = async () => {
      await installMintingPeer();
      await expect(stub.prepare(registration)).resolves.toMatchObject({ state: 'preparing' });
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      expect(frame).toMatchObject({
        type: 'session.prepare',
        spec: { sessionId: claim.sessionId, directory },
      });
      if (frame?.type !== 'session.prepare' || !frame.credentials?.proxy?.handle) {
        throw new Error('Expected a prepared chat with a signed runtime handle');
      }
      const claims = jwt.decode(frame.credentials.proxy.handle);
      if (!claims || typeof claims === 'string' || !claims.exp) throw new Error('Missing expiry');
      wrapper.send({ type: 'session.ready', sessionId: claim.sessionId });
      await waitFor(async () =>
        expect(await stub.status({ sessionId: claim.sessionId })).toMatchObject({
          view: { state: 'ready' },
        })
      );
      return claims.exp * 1_000;
    };
    const firstExpiry = await attachChat();
    const status = await stub.status({ sessionId: claim.sessionId });
    if (status.view.state !== 'ready') throw new Error('Expected the claimed route');
    const factory = { grantId, allocationId, attemptId: status.view.attemptId };
    const reply = { action: 'reject' as const, questionId: 'q1' };
    await expect(
      stub.answer({
        sessionId: claim.sessionId,
        reply,
        factory: { ...factory, grantId: crypto.randomUUID() },
      })
    ).resolves.toBe('not_connected');
    await expect(
      stub.answer({
        sessionId: claim.sessionId,
        reply,
        factory: { ...factory, attemptId: 'stale-route' },
      })
    ).resolves.toBe('not_connected');
    await expect(
      stub.answer({
        sessionId: claim.sessionId,
        reply,
        factory: { ...factory, allocationId: 'stale-allocation' },
      })
    ).resolves.toBe('not_connected');
    await expect(
      stub.answer({
        sessionId: claim.sessionId,
        reply: { action: 'permission', permissionId: 'q1', response: 'always' },
        factory,
      })
    ).resolves.toBe('not_connected');
    await expect(stub.answer({ sessionId: claim.sessionId, reply, factory })).resolves.toBe('sent');
    await expect(
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    ).resolves.toEqual({
      type: 'session.answer',
      sessionId: claim.sessionId,
      reply,
      factory: true,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(firstExpiry);
      await expect(
        stub.deliver({
          sessionId: claim.sessionId,
          allocationId,
          messages: [
            {
              messageId: 'after-handle-expiry',
              turn: { type: 'prompt', prompt: 'Continue' },
              agent: { mode: 'code', model: 'test/model' },
            },
          ],
        })
      ).resolves.toBe('not_ready');
      expect(await stub.status({ sessionId: claim.sessionId })).toMatchObject({
        view: { state: 'failed', reason: 'workspace_setup_failed' },
      });
    } finally {
      vi.useRealTimers();
    }
    const nextExpiry = await attachChat();
    await installMintingPeer('null');
    const retryKey = 'ready_runtime_handle_retry';
    const issuerEnv = env as { RUNTIME_HANDLE_ISSUER?: string };
    const previousIssuer = issuerEnv.RUNTIME_HANDLE_ISSUER;
    issuerEnv.RUNTIME_HANDLE_ISSUER = 'uts';
    try {
      const { connectionId } = await stub.getAllocationState();
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.kv.put(retryKey, { connectionId, at: Date.now() });
      });
      await alarmAt(stub);
      await runInDurableObject(stub, (_instance, state) => {
        expect(state.storage.kv.get(retryKey)).toMatchObject({
          routes: [{ sessionId: claim.sessionId, deadline: nextExpiry }],
        });
      });
      await alarmAt(stub, nextExpiry);
      expect(await stub.status({ sessionId: claim.sessionId })).toMatchObject({
        view: { state: 'failed', reason: 'workspace_setup_failed' },
      });
      await runInDurableObject(stub, (_instance, state) => {
        expect(state.storage.kv.get(retryKey)).toBeUndefined();
      });
    } finally {
      if (previousIssuer === undefined) delete issuerEnv.RUNTIME_HANDLE_ISSUER;
      else issuerEnv.RUNTIME_HANDLE_ISSUER = previousIssuer;
    }
    await stub.release({ sessionId: claim.sessionId });
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    wrapper.close();
    await evictDurableObject(stub);
    await installTestDoubles(stub, provider);
    provider.launchEnvs.length = 0;
    const replacement = await prepareToReady(
      stub,
      provider,
      'wr_factory_replacement',
      false,
      prepare,
      git
    );
    expect(replacement.allocationId).not.toBe(allocationId);
    await expect(
      stub.claimFactoryChat({ ...claim, kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb' })
    ).resolves.toBe('chat_conflict');
    await expect(stub.claimFactoryChat(claim)).resolves.toBe('reserved');
  });

  it('opens the admitted checkout when the chat spec names another checkout, environment or profile', async () => {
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
        directory: '/workspace/elsewhere',
        attemptId: 'chat-first',
        git: { url: 'https://github.com/o/r', platform: 'github' as const },
        branch: 'other',
        setupCommands: ['touch duplicate-setup'],
      },
      credentials: {
        userId: USER_ID,
        kiloSessionId,
        workspaceId: WORKSPACE_ID,
        scopeId: WORKSPACE_ID,
        kiloToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
      },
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
    };
    // A chat may attach only to its own workspace.
    const otherWorkspace = 'worktree_33333333-3333-4333-8333-333333333333';
    await expect(
      stub.prepare({
        ...chat,
        credentials: { ...chat.credentials, workspaceId: otherWorkspace, scopeId: otherWorkspace },
      })
    ).resolves.toMatchObject({ state: 'failed', reason: 'invalid_configuration' });
    await expect(stub.prepare(chat)).resolves.toMatchObject({ state: 'preparing' });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
    expect(frame).toMatchObject({ type: 'session.prepare', spec: { directory: DIRECTORY } });
    if (frame?.type === 'session.prepare') {
      expect(frame.spec.git).toBeUndefined();
      expect(frame.spec.branch).toBeUndefined();
      expect(frame.spec.setupCommands).toBeUndefined();
    }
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
    if (frame?.type !== 'session.prepare') throw new Error('Expected a chat preparation');
    // Every repository of the environment uses the workspace grant's alias, and the chat's own
    // grant holds no repository authority.
    const { workspaceAliases, chatGrants } = await runInDurableObject(
      stub,
      async (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const grant = readWorkspaceScmGrant(db);
        if (grant === null) throw new Error('Expected a workspace grant');
        return {
          workspaceAliases: [
            grant.scm.alias,
            ...(grant.additionalRepositories ?? []).map(entry => entry.scm.alias),
          ],
          chatGrants: listScopeGrants(db),
        };
      }
    );
    expect(workspaceAliases).toHaveLength(2);
    expect(frame.spec.git?.token).toBe(workspaceAliases[0]);
    expect(frame.credentials?.git?.token).toBe(workspaceAliases[0]);
    // Both repositories are on one host, which gets one Git record.
    for (const entry of frame.credentials?.gitCredentials ?? [])
      expect(workspaceAliases).toContain(entry.token);
    expect(chatGrants).toHaveLength(1);
    expect(chatGrants[0]).not.toHaveProperty('scm');
    expect(chatGrants[0]).not.toHaveProperty('additionalRepositories');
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

  // The default instance type (`aws-ec2-8g`) and another one (`aws-ec2-4g`).
  it.each(['aws-ec2-8g', 'aws-ec2-4g'] as const)(
    'attaches a chat to a BYOC EC2 %s workspace',
    async allocation => {
      const workspaceSpec = spec({ mode: 'blank', ...ec2Placement, allocation });
      const { stub, wrapper } = await readyEc2Workspace({ allocation });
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
            gitUrl: null,
            gitBranch: null,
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
      const selection = buildControlPlaneSandboxSelection(
        metadata,
        env as never,
        sandboxId as never
      );
      const registration = buildControlPlaneSessionRegistration(metadata, selection);
      await expect(stub.prepare(registration)).resolves.toMatchObject({ state: 'preparing' });
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      expect(frame).toMatchObject({ type: 'session.prepare', spec: { directory: DIRECTORY } });
      wrapper.close();
    }
  );

  // Session ingest stores the worktree's Git URL in lower case, so the chat's
  // repository can differ in case from the clone the workspace prepared.
  it('attaches a chat to a repository workspace whose stored Git URL differs in case', async () => {
    const workspaceSpec = spec({
      mode: 'repository',
      repositories: [{ fullName: 'Acme/Web', branch: 'trunk' }],
    });
    const { stub, provider } = await adoptedStub(workspaceSpec);
    const { wrapper } = await prepareToReady(
      stub,
      provider,
      'wr_new',
      false,
      {
        ...prepareSpec,
        mode: 'repository',
        git: { url: 'https://github.com/Acme/Web', platform: 'github' },
        branch: 'trunk',
      },
      { sessionId: preparationSession, git: { token: 'git-fixture', platform: 'github' } }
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
    });
    const registration = buildControlPlaneSessionRegistration(
      metadata,
      buildControlPlaneSandboxSelection(metadata, env as never, sandboxId as never)
    );
    await expect(stub.prepare(registration)).resolves.toMatchObject({ state: 'preparing' });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
    expect(frame).toMatchObject({
      type: 'session.prepare',
      spec: { directory: DIRECTORY, branch: 'trunk' },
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
    const prepared = await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
    expect(prepared.state).toBe('preparing');
    const { wrapper, allocationId } = await connect(provider);
    const reply = await wrapper.hello({ wrapperId: 'wr_old', allocationId });
    expect(reply).toEqual({ type: 'shutdown', reason: 'sandbox_runtime_outdated' });
    expect(await wrapper.waitForClose()).toBe(1008);
  });

  it('prepares a blank workspace with no chat route', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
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

  it('answers an expired network-secret credential as a coded refusal, not an RPC failure', async () => {
    const { stub } = await adoptedStub();
    await expect(
      stub.prepareV1WorkspaceSandbox({
        spec: prepareSpec,
        credentials: {
          sessionId: prepareSpec.sessionId,
          networkSecrets: {},
          expiresAt: Date.now() - 1000,
        },
      })
    ).resolves.toEqual({
      error: {
        code: 'credential_expired',
        message: 'The preparation credential has expired',
        retryable: true,
      },
    });
  });

  it('runs a bounded command and returns its output', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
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
    await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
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

  it('credits exec output back to the socket that sent it', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const exec = stub.execWorkspaceCommand({ processId: 'p-credit', argv: ['echo', 'hello'] });
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected process start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: 'p-credit' },
    });
    wrapper.send({
      type: 'sandbox.process.output',
      processId: 'p-credit',
      seq: 0,
      stream: 'stdout',
      data: Buffer.from('hello\n').toString('base64'),
    });
    // The start opens a credit window of its own; the output's credit comes after it.
    let credit = await wrapper.nextSkipping(['heartbeat_ack']);
    while (credit?.type === 'sandbox.process.credit' && credit.bytes !== 6)
      credit = await wrapper.nextSkipping(['heartbeat_ack']);
    expect(credit).toEqual({ type: 'sandbox.process.credit', processId: 'p-credit', bytes: 6 });
    wrapper.send({ type: 'sandbox.process.exit', processId: 'p-credit', exitCode: 0 });
    await expect(exec).resolves.toMatchObject({ ok: true, exitCode: 0, stdout: 'hello\n' });
  });

  it('ends an upload on a replaced connection and writes on the new one', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const stale = stub.writeWorkspaceFile('stale.txt', Buffer.from('old'));
    const staleBegin = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (staleBegin?.type !== 'sandbox.file.write.begin') throw new Error('expected write begin');

    const { wrapper: replacement } = await connect(provider);
    await replacement.hello({ wrapperId: 'wr_replacement', allocationId, sandboxV1: true });
    await expect(wrapper.waitForClose()).resolves.toBe(1000);
    await expect(stale).resolves.toEqual({
      ok: false,
      error: { code: 'not_ready', message: 'Wrapper disconnected', retryable: true },
    });

    const write = stub.writeWorkspaceFile('fresh.txt', Buffer.from('new'));
    const begin = await replacement.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (begin?.type !== 'sandbox.file.write.begin') throw new Error('expected write begin');
    replacement.send({ type: 'sandbox.result', requestId: begin.requestId, ok: true, result: {} });
    const chunk = await replacement.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (chunk?.type !== 'sandbox.file.write.chunk') throw new Error('expected write chunk');
    expect(chunk.requestId).toBe(begin.requestId);
    const end = await replacement.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (end?.type !== 'sandbox.file.write.end') throw new Error('expected write end');
    replacement.send({
      type: 'sandbox.result',
      requestId: end.requestId,
      ok: true,
      result: { size: 3 },
    });
    await expect(write).resolves.toEqual({ ok: true, value: { size: 3 } });
  });

  it('keeps a 30-minute lease and extends idle only after successful mutations', async () => {
    const idleTimeoutMs = 30 * 60_000;
    const leaseMs = idleTimeoutMs + DEADLINE_MS.idleStopLeaseMargin;
    const { stub, provider } = await adoptedStub({ idleTimeoutMs });
    const { wrapper } = await prepareToReady(stub, provider);
    expect(provider.launchOptions[0]?.leaseAtLeastMs).toBe(leaseMs);
    await waitFor(() => expect(provider.leases).toEqual([leaseMs]));
    await runInDurableObject(stub, async (instance, ctx) => {
      const state = await instance.getAllocationState();
      seedAllocation(ctx, { ...state, lastActivityAt: Date.now() - 12 * 60_000 });
    });
    await alarmAt(stub);
    expect((await stub.getAllocationState()).kind).toBe('connected');
    expect((await stub.getStatusSnapshot()).estimatedSleepAt).toBeGreaterThan(Date.now());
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

    const removed = stub.removeWorkspacePath('stale-file');
    const removal2 = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (removal2?.type !== 'sandbox.file.op') throw new Error('expected remove');
    wrapper.send({
      type: 'sandbox.result',
      requestId: removal2.requestId,
      ok: true,
      result: {},
    });
    await expect(removed).resolves.toMatchObject({ ok: true });
    await waitFor(() => expect(provider.leases).toEqual([leaseMs, leaseMs]));
    const state = await stub.getAllocationState();
    expect(state.lastActivityAt).toBeGreaterThan(firstActivity!);
    // The idle stop moved past the old deadline, to the last activity plus the idle timeout.
    expect((await stub.getStatusSnapshot()).estimatedSleepAt).toBe(
      state.lastActivityAt! + idleTimeoutMs
    );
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
    // The idle stop moved past the prepared deadline, to the exit plus the idle timeout.
    expect((await stub.getStatusSnapshot()).estimatedSleepAt).toBe(
      completed.lastActivityAt! + idleTimeoutMs
    );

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
  it('always launches an isolated repository from the image with a new allocation credential', async () => {
    const fetchOriginal = globalThis.fetch;
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (input instanceof URL && input.pathname === '/api/v1/isolated/ready') {
        return Promise.resolve(Response.json({ isolatedRepositoryInferenceVersion: 1 }));
      }
      return fetchOriginal(input, init);
    });
    const sandboxId = await sandboxIdForWorktree(WORKSPACE_ID);
    const stub = sandboxNamespace.getByName(sandboxId);
    const provider = fakeProvider();
    const organizationId = '22222222-2222-4222-8222-222222222222';
    const owner = { userId: USER_ID, orgId: organizationId };
    const directory = workspaceDirectory(WORKSPACE_ID, owner, null);
    const repository = 'acme/widgets';
    const repositoryAuthority = {
      integrationId: '33333333-3333-4333-8333-333333333333',
      repositoryId: 1729,
    };
    const broker = createFakeCredentialBroker();
    const issue = vi.fn(async (input: { githubRepo?: string; readOnly?: true }) => ({
      ...(await broker.issueGitHubSessionCapability(input)),
      ...(input.readOnly
        ? { ...repositoryAuthority, readOnly: true as const, ownedByOrganizationId: organizationId }
        : {}),
    }));
    const capture = vi.fn(() => {
      throw new Error('the isolated workspace attempted snapshot capture');
    });
    const stoppedRefs = new Set<string>();
    const fenceAndStop = vi.fn<NonNullable<ProviderAdapter['fenceAndStop']>>(
      async (ref, intent) => {
        stoppedRefs.add(ref ?? `mem_${intent.intentId}`);
        return 'terminal';
      }
    );
    const stop = vi.fn<ProviderAdapter['stop']>(async () => 'retryable');
    const create = vi.fn(provider.adapter.create);
    const launch = provider.adapter.launch;
    let delayNextLaunch = false;
    let lateLaunchRef: string | undefined;
    let lateLaunchStopped = false;
    let releaseLateLaunch!: () => void;
    const heldLaunch = new Promise<void>(resolve => {
      releaseLateLaunch = resolve;
    });
    Object.assign(provider.adapter, {
      create,
      stop,
      fenceAndStop,
      launch: async (...input: Parameters<ProviderAdapter['launch']>) => {
        if (delayNextLaunch) {
          delayNextLaunch = false;
          lateLaunchRef = input[0];
          await heldLaunch;
          lateLaunchStopped = stoppedRefs.has(input[0]);
          if (lateLaunchStopped) throw new ProviderCreationError('stopping');
        }
        return launch(...input);
      },
      workspaceSnapshots: { provider: 'cloudflare-containers', capture },
    });
    const release = new TextEncoder().encode(
      JSON.stringify({
        ...JSON.parse(kilo2ReleaseDescriptor()),
        freshAllocation: '1',
      })
    );
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', release));
    const descriptor = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    await installTestDoubles(stub, provider, {
      ENVIRONMENT: 'development',
      SANDBOX_V1_ENABLED_IDS: organizationId,
      CLOUD_AGENT_CONTAINER_CONCURRENCY_DISABLED: 'true',
      RUNTIME_HANDLE_ISSUER: 'uts',
      SANDBOX_GRANT_ISSUER: 'uts',
      STS: { mintTokens: async () => ({}) },
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: descriptor,
      RUNTIME_RELEASE_BUCKET: {
        ...FAKE_DOWNLOADED_RUNTIME_ENV.RUNTIME_RELEASE_BUCKET,
        get: async () => ({ size: release.byteLength, body: new Response(release).body }),
      },
      GIT_TOKEN_SERVICE: {
        supportsReadOnlyGitHubSessionCapability: async () => true,
        issueGitHubSessionCapability: issue,
      },
      SANDBOX_CONTAINERS: {
        idFromName: (name: string) => ({ toString: () => fakeOutboundContainerId(name) }),
        getByName: () => ({ supportsIsolatedReadOnlyRepository: async () => true }),
      },
      SESSION_SYNC: {},
    });
    await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      origin: 'sandbox-v1',
      spec: spec({
        mode: 'repository',
        directory,
        owner,
        payer: { type: 'org', id: organizationId },
        placement: {},
        repositories: [{ fullName: repository }],
        repositoryPolicy: 'isolated-read-only',
        repositoryAuthority,
      }),
    });
    const sessionId = 'workspace_22222222-3333-4444-8555-666666666666';
    const kiloSessionId = `ses_${'c'.repeat(26)}`;
    for (const [attemptId, source] of [
      ['unsupported-custody', { runtimeCredentialKind: 'uts-inference' }],
      [
        'forbidden-child',
        { kiloToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN, allowSubagentSessions: true },
      ],
    ] as const) {
      await expect(
        stub.prepare({
          spec: { sessionId, kiloSessionId, directory, attemptId },
          credentials: {
            userId: USER_ID,
            orgId: organizationId,
            kiloSessionId,
            scopeId: WORKSPACE_ID,
            workspaceId: WORKSPACE_ID,
            createdOnPlatform: 'sandbox-v1',
            billingOrigin: 'sandbox-v1',
            repository: { type: 'github', repo: repository },
            ...source,
          },
        })
      ).resolves.toMatchObject({ state: 'failed', attemptId, reason: 'invalid_configuration' });
    }
    expect(create).not.toHaveBeenCalled();
    const diskOwner = {
      sandboxId,
      workspaceId: WORKSPACE_ID,
      directory,
      userId: USER_ID,
      orgId: organizationId,
    };
    await runInDurableObject(stub, (_instance, state) => {
      writeWorkspaceSnapshot(sandboxDb(state), {
        ...diskOwner,
        provider: 'cloudflare-containers',
        sourceAllocationId: 'stale-source-allocation',
        snapshotId: 'stale-snapshot',
        baseImage: 'image-test',
        runtimeIdentity: JSON.stringify({ mode: 'downloaded', image: 'runtime-free' }),
        capturedAt: Date.now(),
      });
    });
    const prepare = {
      ...prepareSpec,
      directory,
      mode: 'repository' as const,
      git: { url: `https://github.com/${repository}.git`, platform: 'github' as const },
    };
    await expect(stub.prepareV1WorkspaceSandbox({ spec: prepare })).resolves.toEqual({});
    const ready = async (index: number) => {
      await waitFor(async () => {
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.lastError).toBeNull();
        expect(provider.launchEnvs).toHaveLength(index + 1);
      });
      const { SANDBOX_CONTROL_CREDENTIAL: credential, CONTROL_PLANE_ALLOCATION_ID: allocationId } =
        provider.launchEnvs[index];
      const wrapper = trackWrapper(
        await FakeWrapper.connect({ sandboxId, credential, freshAllocation: true })
      );
      const welcome = await wrapper.hello({
        wrapperId: `wr_fresh_${index}`,
        allocationId,
        sandboxV1: true,
        workspaceSnapshots: true,
      });
      expect(welcome).toMatchObject({ type: 'welcome' });
      expect(welcome).not.toHaveProperty('workspaceSnapshots');
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (frame?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
      expect(frame.spec).not.toHaveProperty('workspaceSnapshot');
      expect(frame.spec).not.toHaveProperty('retainedAllocationId');
      expect(frame.spec).not.toHaveProperty('env');
      expect(create.mock.calls[index]?.[0]).not.toHaveProperty('snapshot');
      expect(provider.launchOptions[index]).not.toHaveProperty('snapshot');
      wrapper.send({
        type: 'sandbox.result',
        requestId: frame.requestId,
        ok: true,
        result: { outcome: 'cloned', setupExecuted: false },
      });
      await waitFor(async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
      );
      return { wrapper, allocationId, credential, gitToken: frame.credentials?.git?.token };
    };
    const first = await ready(0);
    expect(first.gitToken).toBeDefined();
    await runInDurableObject(stub, async (instance, state) => {
      const current = await instance.getAllocationState();
      writeWorkspaceSnapshotAllocation(sandboxDb(state), {
        allocationId: first.allocationId,
        owner: diskOwner,
        prepared: true,
        runtimeIdentity: 'fixture',
        invalidationGeneration: 0,
        lastMutationAt: 0,
        ...(current.connectionId === null ? {} : { idleConnectionId: current.connectionId }),
      });
    });
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    expect(fenceAndStop).toHaveBeenCalledExactlyOnceWith(
      `mem_${first.allocationId}`,
      expect.objectContaining({ intentId: first.allocationId })
    );
    expect(capture).not.toHaveBeenCalled();
    first.wrapper.close();
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const next = await ready(1);
    expect(next.allocationId).not.toBe(first.allocationId);
    expect(next.credential).not.toBe(first.credential);
    expect(next.gitToken).toBeDefined();
    expect(next.gitToken).not.toBe(first.gitToken);
    const oldPeer = trackWrapper(
      await FakeWrapper.connect({ sandboxId, credential: first.credential })
    );
    await expect(oldPeer.waitForClose()).resolves.toBe(1008);
    expect((await stub.getAllocationState()).allocationId).toBe(next.allocationId);
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    next.wrapper.close();
    delayNextLaunch = true;
    try {
      await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
      await waitFor(() => expect(lateLaunchRef).toBeDefined());
      const late = await stub.getAllocationState();
      expect(late).toMatchObject({ kind: 'creating', providerRef: lateLaunchRef });
      const stopKey = 'a'.repeat(64);
      await expect(stub.stopIsolatedRepositoryWorkspace(stopKey)).resolves.toBe('pending');
      await waitFor(async () =>
        expect(await stub.stopIsolatedRepositoryWorkspace(stopKey)).toBe('confirmed')
      );
      expect(fenceAndStop).toHaveBeenLastCalledWith(
        lateLaunchRef,
        expect.objectContaining({ intentId: late.allocationId })
      );
      expect(stop).not.toHaveBeenCalled();
      releaseLateLaunch();
      await waitFor(() => expect(lateLaunchStopped).toBe(true));
      await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
      const replacement = await ready(2);
      expect(replacement.allocationId).not.toBe(late.allocationId);
      expect(replacement.credential).not.toBe(next.credential);
      await expect(stub.stopIsolatedRepositoryWorkspace(stopKey)).resolves.toBe('confirmed');
      expect((await stub.getAllocationState()).allocationId).toBe(replacement.allocationId);
      await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
      await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
      replacement.wrapper.close();
    } finally {
      releaseLateLaunch();
    }
  }, 30_000);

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

  it('keeps a deletion retry that shares a status socket alarm out of the socket-only path', async () => {
    const fixture = await createUtsFixture();
    const { stub, provider } = await adoptedStub({ mode: 'blank', ...ec2Placement });
    retainDisk(provider);
    // Installed before the adoption, the fixture fails it with a cross-object I/O error.
    await runInDurableObject(stub, instance => installUtsFixture(instance, fixture));
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const headers = new Headers({ Upgrade: 'websocket' });
      setUtsSocketHeaders(headers, {
        sub: USER_ID,
        sid: crypto.randomUUID(),
        issuedAt: Math.floor(now / 1000),
      });
      const response = await stub.fetch(
        new Request(
          `https://sandbox.internal/status-stream?ownerId=${USER_ID}&sessionId=workspace_status`,
          { headers }
        )
      );
      const socket = response.webSocket;
      if (!socket) throw new Error('Missing sandbox status socket');
      socket.accept();
      // The socket's recheck is due when the deletion starts, and no maintenance is scheduled.
      now += UTS_SOCKET_RECHECK_INTERVAL_MS;
      const retryAt = now + ALARM_FAILURE_BACKOFF_MS;
      const socketAlarm = await runInDurableObject(stub, async (_instance, state) => {
        expect(maintenanceAlarmAt(state)).toBeNull();
        return state.storage.getAlarm();
      });
      expect(socketAlarm).toBeLessThanOrEqual(now);

      await runInDurableObject(stub, async (instance, state) => {
        // The deletion waits on the provider after its tombstone. Its provider
        // read runs off the serial queue, so hold the queue with another task.
        const entered = Promise.withResolvers<void>();
        const held = Promise.withResolvers<void>();
        const retained = provider.adapter.retainedWorkspace!;
        const target = retained.target;
        retained.target = async () => {
          entered.resolve();
          await held.promise;
          return target();
        };
        const deleted = instance.deleteWorkspaceSandbox({
          workspaceId: WORKSPACE_ID,
          kiloUserId: USER_ID,
        });
        await entered.promise;
        const queueHeld = Promise.withResolvers<void>();
        try {
          // The earlier socket alarm stays, and the full pass it now owes is recorded.
          expect(await state.storage.getAlarm()).toBe(socketAlarm);
          expect(maintenanceAlarmAt(state)).toBe(retryAt);

          // At the retry the alarm takes the full pass, which waits for the queue, instead of
          // only rechecking the socket and returning.
          now = retryAt;
          const queueEntered = Promise.withResolvers<void>();
          const queued = instance['platform'].enqueue(async () => {
            queueEntered.resolve();
            await queueHeld.promise;
          });
          await queueEntered.promise;
          const alarm = instance.alarm();
          const outcome = await Promise.race([
            alarm.then(() => 'returned'),
            new Promise(resolve => setTimeout(() => resolve('waiting'), 500)),
          ]);
          expect(outcome).toBe('waiting');
          queueHeld.resolve();
          await queued;
          await alarm;
        } finally {
          queueHeld.resolve();
          held.resolve();
        }
        await deleted;
      });
      await waitFor(async () => {
        const journal = await runInDurableObject(stub, (_instance, state) =>
          loadWorktreeDeletionJournal(state.storage, WORKSPACE_ID)
        );
        expect(journal).toMatchObject({ resourcesCleaned: true, destroyed: true });
      });
      socket.close();
    } finally {
      clock.mockRestore();
    }
  });

  // The stored alarm before the deletion, its maintenance pass, and both once the tombstone is
  // written. `retry` is the deletion's first retry, one backoff after it starts.
  it.each([
    { alarm: 'none', pass: 'unset', expected: { alarm: 'retry', pass: 'retry' } },
    { alarm: 'none', pass: 'none', expected: { alarm: 'retry', pass: 'retry' } },
    { alarm: 'later', pass: 'unset', expected: { alarm: 'retry', pass: 'retry' } },
    { alarm: 'later', pass: 'alarm', expected: { alarm: 'retry', pass: 'retry' } },
    { alarm: 'earlier', pass: 'unset', expected: { alarm: 'earlier', pass: 'earlier' } },
    { alarm: 'earlier', pass: 'none', expected: { alarm: 'earlier', pass: 'retry' } },
    { alarm: 'earlier', pass: 'alarm', expected: { alarm: 'earlier', pass: 'earlier' } },
  ] as const)(
    'arms the deletion retry over $alarm alarm with $pass pass',
    async ({ alarm, pass, expected }) => {
      const { stub, provider } = await adoptedStub({ mode: 'blank', ...ec2Placement });
      retainDisk(provider);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const times = {
          retry: now + ALARM_FAILURE_BACKOFF_MS,
          earlier: now + 1_000,
          later: now + ALARM_FAILURE_BACKOFF_MS + 60_000,
        };
        const stored = alarm === 'none' ? null : times[alarm];
        await runInDurableObject(stub, async (instance, state) => {
          await seedAlarm(
            state,
            stored,
            pass === 'unset' ? undefined : pass === 'none' ? null : stored
          );
          // The deletion waits on the provider after its tombstone, before it rearms the alarm.
          const entered = Promise.withResolvers<void>();
          const held = Promise.withResolvers<void>();
          const retained = provider.adapter.retainedWorkspace!;
          const target = retained.target;
          retained.target = async () => {
            entered.resolve();
            await held.promise;
            return target();
          };
          const deleted = instance.deleteWorkspaceSandbox({
            workspaceId: WORKSPACE_ID,
            kiloUserId: USER_ID,
          });
          await entered.promise;
          try {
            expect({
              alarm: await state.storage.getAlarm(),
              pass: maintenanceAlarmAt(state),
            }).toEqual({ alarm: times[expected.alarm], pass: times[expected.pass] });
          } finally {
            held.resolve();
            // The deletion finishes inside the test either way; a failed check stays the result.
            await deleted.catch(() => undefined);
          }
          await deleted;
        });
      } finally {
        clock.mockRestore();
      }
    }
  );

  // The tombstone is the deletion's only durable intent, and with no other wake only its retry
  // alarm brings the deletion back: a failed delete leaves either no tombstone, or the tombstone
  // with that alarm armed.
  it.each([
    { method: 'getAlarm', call: 1, expected: { deleted: false, alarm: 'none' } },
    { method: 'setAlarm', call: 1, expected: { deleted: false, alarm: 'none' } },
    { method: 'getAlarm', call: 2, expected: { deleted: true, alarm: 'retry' } },
  ] as const)(
    'leaves a tombstone only with its retry armed when $method call $call fails',
    async ({ method, call, expected }) => {
      const { stub, provider } = await adoptedStub({ mode: 'blank', ...ec2Placement });
      retainDisk(provider);
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        await runInDurableObject(stub, async (instance, state) => {
          await seedAlarm(state, null, undefined);
          const failure = failAlarmCall(state, method, call, new Error('storage outage'));
          await expect(
            instance.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
          ).rejects.toThrow('storage outage');
          expect(failure.fired()).toBe(true);
          const status = await instance.getWorkspaceSandboxStatus();
          expect({
            deleted: status.workspace?.desiredState === 'deleted',
            alarm: await state.storage.getAlarm(),
          }).toEqual({
            deleted: expected.deleted,
            alarm: expected.alarm === 'none' ? null : now + ALARM_FAILURE_BACKOFF_MS,
          });
        });
      } finally {
        clock.mockRestore();
      }
    }
  );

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
      // The deletion journal records the cleanup as finished.
      await waitFor(async () => {
        const journal = await runInDurableObject(stub, (_instance, state) =>
          loadWorktreeDeletionJournal(state.storage, WORKSPACE_ID)
        );
        expect(journal).toMatchObject({ resourcesCleaned: true, destroyed: true });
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
    // With the serial queue held, the deletion is queued before the preparation can queue its
    // handoff to the wrapper.
    await runInDurableObject(stub, async instance => {
      const release = await holdQueue(instance, provider.adapter);
      const prepared = instance.prepareWorkspaceSandbox({ spec: prepareSpec });
      // The preparation reaches the queue behind the held read before the deletion does.
      await new Promise(resolve => setTimeout(resolve, 0));
      const deleted = instance.deleteWorkspaceSandbox({
        workspaceId: WORKSPACE_ID,
        kiloUserId: USER_ID,
      });
      await release();
      await prepared;
      await deleted;
    });
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
    expect(frames).not.toContain('sandbox.prepare');
  });

  it('refuses a preparation queued behind a deletion as a fault, while the one it overtook still answers', async () => {
    const { stub, provider } = await adoptedStub();
    await prepareToReady(stub, provider);
    const answers = await runInDurableObject(stub, async instance => {
      const release = await holdQueue(instance, provider.adapter);
      const overtaken = answerOf(instance.prepareV1WorkspaceSandbox({ spec: preparation }));
      await new Promise(resolve => setTimeout(resolve, 0));
      const deleted = answerOf(
        instance
          .deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
          .then(() => ({}))
      );
      await new Promise(resolve => setTimeout(resolve, 0));
      // Checked before the queue against the live record, then again on the queue after the deletion.
      const queued = answerOf(instance.prepareV1WorkspaceSandbox({ spec: preparation }));
      await release();
      return { overtaken: await overtaken, deleted: await deleted, queued: await queued };
    });
    expect(answers).toEqual({
      overtaken: 'ok',
      deleted: 'ok',
      queued: 'fault: The workspace is deleted',
    });
    await expect(answerOf(stub.prepareV1WorkspaceSandbox({ spec: preparation }))).resolves.toBe(
      'fault: The workspace is deleted'
    );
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

  it('requires the profile layers when a stopped sandbox prepares a fresh disk', async () => {
    // The fake provider keeps no disk after a stop, so this blank profile
    // sandbox always starts from a fresh disk. The persisted preparation strips
    // the profile's environment, so a wake without rebuilt layers would run its
    // setup without those values.
    const profileId = '22222222-2222-4222-8222-222222222222';
    const { stub, provider } = await adoptedStub({ mode: 'blank', profileId });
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

describe('sandbox v1 process and prepare fencing', () => {
  it.each(['capacity', 'not_ready'] as const)(
    'checks %s before admitting a retry with an expired process key',
    async code => {
      const { stub, provider } = await adoptedStub();
      await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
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
    await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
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

describe('sandbox v1 workspace SCM admission', () => {
  const TARGET = 'https://github.com/o/r.git/info/refs?service=git-upload-pack';
  const INSTANCE_ID = 'i-0123456789abcdef0';
  type Kind = 'kilo-managed' | 'aws-ec2';

  /**
   * A ready repository sandbox on `kind` with no chat, admitted through the DO's own SCM
   * admission. On EC2 only the BYOC stack lookup is replaced; the instance record is stored as
   * the EC2 provider stores it.
   */
  async function readySandbox(
    kind: Kind,
    testEnv: Record<string, unknown> = {},
    whilePreparing?: (sandbox: {
      status: () => Promise<string | undefined>;
      admit: (credential: string) => Promise<unknown>;
      alias: string;
      admitted: unknown;
    }) => Promise<void>,
    beforePrepare?: (provider: ReturnType<typeof fakeProvider>) => void
  ) {
    const { stub, provider } = await adoptedStub(
      {
        mode: 'repository',
        repositories: [{ fullName: 'o/r' }],
        ...(kind === 'aws-ec2' ? ec2Placement : {}),
      },
      testEnv
    );
    beforePrepare?.(provider);
    if (kind === 'aws-ec2')
      await runInDurableObject(stub, async (instance, state) => {
        Reflect.set(instance, 'resolveAwsEc2Configuration', async () => EC2_TEST_CONFIG);
        const storage = awsEc2WorkspaceStorage(state.storage);
        provider.adapter.create = async intent => {
          const workspace: AwsEc2Workspace = {
            sandboxId: SANDBOX_ID,
            config: { ...EC2_TEST_CONFIG },
            generation: crypto.randomUUID(),
            phase: 'active',
            instanceId: INSTANCE_ID,
            createdForAllocation: intent.intentId,
            allocation: { id: intent.intentId, startedAt: Date.now(), granted: true },
          };
          await storage.put(workspace);
          return { providerRef: awsEc2Ref(workspace) };
        };
      });
    await stub.prepareWorkspaceSandbox({
      spec: { ...prepareSpec, mode: 'repository', git: { url: 'https://github.com/o/r' } },
    });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_scm', allocationId, sandboxV1: true });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (frame?.type !== 'sandbox.prepare') throw new Error('Expected sandbox preparation');
    const alias = frame.credentials?.git?.token;
    if (alias === undefined) throw new Error('Expected a workspace alias');
    const admit = (credential: string, elsewhere = false) =>
      kind === 'aws-ec2'
        ? stub.admitAwsScm(
            { instanceId: elsewhere ? 'i-0fffffffffffffff0' : INSTANCE_ID, allocationId },
            {
              target: { url: TARGET, method: 'GET' },
              authorization: { authorization: `Bearer ${credential}` },
            }
          )
        : stub.resolveCredential({
            credential,
            outboundContainerId: elsewhere ? 'oc_other' : fakeOutboundContainerId(SANDBOX_ID),
            url: TARGET,
            method: 'GET',
          });
    const admitted =
      kind === 'aws-ec2'
        ? {
            ok: true,
            authority: {
              type: 'managed',
              provider: 'github',
              capability: expect.stringMatching(/^kgh2\./),
              outboundContainerId: SANDBOX_ID,
            },
          }
        : { credential: expect.stringMatching(/^kgh2\./) };
    // The wrapper clones before it answers the preparation, so admission must not wait for ready.
    await whilePreparing?.({
      status: async () => (await stub.getWorkspaceSandboxStatus()).workspace?.desiredState,
      admit,
      alias,
      admitted,
    });
    wrapper.send({
      type: 'sandbox.result',
      requestId: frame.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () =>
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
    );
    const refused = kind === 'aws-ec2' ? expect.objectContaining({ ok: false }) : null;
    return { stub, provider, allocationId, wrapper, alias, admit, admitted, refused };
  }

  async function changeGrant(
    stub: Awaited<ReturnType<typeof adoptedStub>>['stub'],
    change: (grant: WorkspaceScmGrant) => WorkspaceScmGrant
  ) {
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const grant = readWorkspaceScmGrant(db);
      if (grant === null) throw new Error('Expected a workspace grant');
      writeWorkspaceScmGrant(db, change(grant));
    });
  }

  const readGrant = (stub: Awaited<ReturnType<typeof adoptedStub>>['stub']) =>
    runInDurableObject(stub, async (_instance, state) =>
      readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))
    );

  describe('renewal', () => {
    /** Moves the grant inside the renewal window, as time would. */
    const dueForRenewal = (grant: WorkspaceScmGrant) => ({
      ...grant,
      expiresAt: Date.now() + 60_000,
    });

    it('renews a grant that is due with a new capability and keeps the alias', async () => {
      const { stub, alias, admit, admitted } = await readySandbox('kilo-managed');
      const before = await readGrant(stub);
      if (before === null) throw new Error('Expected a workspace grant');
      await changeGrant(stub, dueForRenewal);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      const after = await readGrant(stub);
      expect(after).toMatchObject({ allocationId: before.allocationId, scm: { alias } });
      expect(after?.scm.capability?.credential).toMatch(/^kgh2\./);
      expect(after?.scm.capability?.credential).not.toBe(before.scm.capability?.credential);
      expect(after?.expiresAt).toBeGreaterThan(Date.now() + 60 * 60_000);
      await expect(admit(alias)).resolves.toEqual(admitted);
    });

    it('revokes the grant when the broker refuses its renewal', async () => {
      let issued = 0;
      const broker = createFakeCredentialBroker();
      const { stub, alias, admit, admitted, refused } = await readySandbox('kilo-managed', {
        GIT_TOKEN_SERVICE: {
          issueGitHubSessionCapability: async (params: { githubRepo?: string }) =>
            (issued += 1) === 1
              ? broker.issueGitHubSessionCapability(params)
              : { success: false, reason: 'repository_not_installed' },
        },
      });
      await expect(admit(alias)).resolves.toEqual(admitted);
      await changeGrant(stub, dueForRenewal);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(issued).toBe(2);
      await expect(readGrant(stub)).resolves.toBeNull();
      await expect(admit(alias)).resolves.toEqual(refused);
    });

    it('refuses an admission whose capability refresh the broker never answers, in bound', async () => {
      let issued = 0;
      const broker = createFakeCredentialBroker();
      const { stub, alias, admit, refused } = await readySandbox('kilo-managed', {
        GIT_TOKEN_SERVICE: {
          issueGitHubSessionCapability: (params: { githubRepo?: string }) =>
            (issued += 1) === 1
              ? broker.issueGitHubSessionCapability(params)
              : new Promise(() => {}),
        },
      });
      await runInDurableObject(stub, async instance => {
        setTimers(instance, { grantIssueMs: 500 });
      });
      // The cached capability expired, so admission asks the broker again.
      await changeGrant(stub, grant => ({
        ...grant,
        scm: {
          ...grant.scm,
          capability: grant.scm.capability && {
            ...grant.scm.capability,
            issuedAt: Date.now() - 2_000,
            expiresAt: Date.now() - 1_000,
          },
        },
      }));
      const stalled = new Promise(resolve => setTimeout(() => resolve('stalled'), 5_000));
      await expect(Promise.race([admit(alias), stalled])).resolves.toEqual(refused);
      expect(issued).toBe(2);
      // The lifecycle queue is free again: a stop goes through.
      await expect(Promise.race([stub.stopWorkspaceSandbox(), stalled])).resolves.toMatchObject({
        stopRequested: true,
      });
    });

    it.each(['renewed', 'refused'] as const)(
      'keeps a newer grant that replaced the one a renewal read (%s)',
      async outcome => {
        let issued = 0;
        let answer: (value: unknown) => void = () => {};
        const held = new Promise(resolve => {
          answer = resolve;
        });
        const broker = createFakeCredentialBroker();
        const { stub } = await readySandbox('kilo-managed', {
          GIT_TOKEN_SERVICE: {
            issueGitHubSessionCapability: async (params: { githubRepo?: string }) =>
              (issued += 1) === 1
                ? broker.issueGitHubSessionCapability(params)
                : (await held, outcome === 'renewed')
                  ? broker.issueGitHubSessionCapability(params)
                  : { success: false, reason: 'repository_not_installed' },
          },
        });
        await changeGrant(stub, dueForRenewal);
        const alarm = runDurableObjectAlarm(stub);
        await waitFor(() => expect(issued).toBe(2));
        // A new preparation on the same allocation stores its own grant meanwhile.
        await changeGrant(stub, grant => ({
          ...grant,
          preparedAt: grant.preparedAt + 1,
          expiresAt: Date.now() + 4 * 60 * 60_000,
          scm: { ...grant.scm, alias: createControlPlaneCredential(SANDBOX_ID, 'github') },
        }));
        const newer = await readGrant(stub);
        answer(undefined);
        await alarm;
        await expect(readGrant(stub)).resolves.toEqual(newer);
      }
    );

    it('keeps the grant when its renewal fails for a while, so the alarm retries', async () => {
      let issued = 0;
      const broker = createFakeCredentialBroker();
      const { stub, alias } = await readySandbox('kilo-managed', {
        GIT_TOKEN_SERVICE: {
          issueGitHubSessionCapability: async (params: { githubRepo?: string }) =>
            (issued += 1) === 1
              ? broker.issueGitHubSessionCapability(params)
              : { success: false, reason: 'service_unavailable' },
        },
      });
      await changeGrant(stub, dueForRenewal);
      const due = await readGrant(stub);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(issued).toBe(2);
      await expect(readGrant(stub)).resolves.toEqual(due);
      expect(due?.scm.alias).toBe(alias);
    });
  });

  type Sandbox = Awaited<ReturnType<typeof readySandbox>>;
  const refusals: Array<[string, (sandbox: Sandbox) => Promise<unknown>]> = [
    [
      'an alias the grant does not hold',
      ({ admit }) => admit(createControlPlaneCredential(SANDBOX_ID, 'github')),
    ],
    [
      'an alias for another sandbox',
      ({ admit }) => admit(createControlPlaneCredential('sbx_other_sandbox', 'github')),
    ],
    ['the alias presented from another machine', ({ admit, alias }) => admit(alias, true)],
    [
      'a grant for another user',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({ ...grant, userId: 'user-2' }));
        return admit(alias);
      },
    ],
    [
      'a grant for another organization',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({
          ...grant,
          orgId: '99999999-9999-4999-8999-999999999999',
        }));
        return admit(alias);
      },
    ],
    [
      'an expired grant',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({ ...grant, expiresAt: Date.now() - 1 }));
        return admit(alias);
      },
    ],
    [
      'a grant issued to a replaced allocation',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({ ...grant, allocationId: crypto.randomUUID() }));
        return admit(alias);
      },
    ],
    [
      'the alias after a stop',
      async ({ stub, admit, alias }) => {
        await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
        await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
        return admit(alias);
      },
    ],
    [
      'the alias after a delete',
      async ({ stub, admit, alias }) => {
        await stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID });
        return admit(alias);
      },
    ],
  ];

  describe.each(['kilo-managed', 'aws-ec2'] as const)('on %s', kind => {
    it('admits the workspace alias with no chat, twice', async () => {
      const { admit, alias, admitted } = await readySandbox(kind);
      await expect(admit(alias)).resolves.toEqual(admitted);
      await expect(admit(alias)).resolves.toEqual(admitted);
    });

    it('admits the clone the wrapper runs before it answers the preparation', async () => {
      let checked = false;
      await readySandbox(kind, {}, async ({ status, admit, alias, admitted }) => {
        expect(await status()).toBe('preparing');
        await expect(admit(alias)).resolves.toEqual(admitted);
        checked = true;
      });
      expect(checked).toBe(true);
    });

    it.each(refusals)('refuses %s', async (_case, attempt) => {
      const sandbox = await readySandbox(kind);
      await expect(sandbox.admit(sandbox.alias)).resolves.toEqual(sandbox.admitted);
      await expect(attempt(sandbox)).resolves.toEqual(sandbox.refused);
    });

    /** Registers one chat on the ready repository sandbox, as the v1 chat route builds it. */
    async function prepareChat(
      stub: Sandbox['stub'],
      chat = {
        kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
        cloudAgentSessionId: 'workspace_66666666-6666-4666-8666-666666666666',
      }
    ) {
      const { kiloSessionId } = chat;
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
            gitUrl: 'https://github.com/o/r',
            gitBranch: null,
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
        spec: spec({
          mode: 'repository',
          repositories: [{ fullName: 'o/r' }],
          ...(kind === 'aws-ec2' ? ec2Placement : {}),
        }),
        cloudAgentSessionId: chat.cloudAgentSessionId,
        kiloSessionId,
        runtimeAuth: { kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } as never,
        model: 'kilo/test',
      });
      return stub.prepare(
        buildControlPlaneSessionRegistration(
          metadata,
          buildControlPlaneSandboxSelection(metadata, env as never, sandboxId as never)
        )
      );
    }

    const scopeGrants = (stub: Sandbox['stub']) =>
      runInDurableObject(stub, async (_instance, state) =>
        listScopeGrants(drizzle(state.storage, { logger: false }))
      );

    it('gives a chat the workspace alias and mints no repository authority for it', async () => {
      let issued = 0;
      const broker = createFakeCredentialBroker();
      const { stub, wrapper, alias, admit, admitted } = await readySandbox(kind, {
        GIT_TOKEN_SERVICE: {
          ...broker,
          issueGitHubSessionCapability: (params: { githubRepo?: string }) => {
            issued += 1;
            return broker.issueGitHubSessionCapability(params);
          },
        },
      });
      const issuedForWorkspace = issued;
      await expect(prepareChat(stub)).resolves.toMatchObject({ state: 'preparing' });
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      if (frame?.type !== 'session.prepare') throw new Error('Expected a chat preparation');
      // The chat writes the same Git record the sandbox preparation wrote.
      expect(frame.spec.git?.token).toBe(alias);
      expect(frame.credentials?.git?.token).toBe(alias);
      expect(frame.spec.env?.GH_TOKEN).toBe(alias);
      expect(issued).toBe(issuedForWorkspace);
      const grants = await scopeGrants(stub);
      expect(grants).toHaveLength(1);
      expect(grants[0]).not.toHaveProperty('repository');
      expect(grants[0]).not.toHaveProperty('scm');
      expect(grants[0]).not.toHaveProperty('additionalRepositories');
      await expect(admit(alias)).resolves.toEqual(admitted);
    });

    it('fails a chat at once when the workspace grant is gone', async () => {
      const { stub, alias, admit, refused } = await readySandbox(kind);
      await runInDurableObject(stub, async (_instance, state) => {
        revokeWorkspaceScmGrant(drizzle(state.storage, { logger: false }));
      });
      await expect(prepareChat(stub)).resolves.toMatchObject({
        state: 'failed',
        reason: 'repository_access_failed',
      });
      expect(await scopeGrants(stub)).toEqual([]);
      await expect(admit(alias)).resolves.toEqual(refused);
    });

    /** A ready chat on the sandbox, whose grant is then moved inside its renewal window. */
    async function readyChat(sandbox: Sandbox, patch: (db: ReturnType<typeof drizzle>) => void) {
      await expect(prepareChat(sandbox.stub)).resolves.toMatchObject({ state: 'preparing' });
      const frame = await sandbox.wrapper.nextSkipping(
        ['heartbeat_ack', 'sandbox.process.credit'],
        5000
      );
      if (frame?.type !== 'session.prepare') throw new Error('Expected a chat preparation');
      const sessionId = frame.spec.sessionId;
      sandbox.wrapper.send({ type: 'session.ready', sessionId });
      await waitFor(async () =>
        expect((await sandbox.stub.status({ sessionId })).view.state).toBe('ready')
      );
      await runInDurableObject(sandbox.stub, async (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        patch(db);
        const [grant] = listScopeGrants(db);
        writeScopeGrant(db, { ...grant, expiresAt: Date.now() + 60_000 });
      });
      return sessionId;
    }

    it('retires a repository alias a chat held before this change at its next renewal', async () => {
      const sandbox = await readySandbox(kind);
      const { stub, wrapper, alias, admit, admitted, refused } = sandbox;
      // Before this change, a chat grant held its own alias for the workspace's repository.
      const legacy = `${alias.slice(0, -1)}${alias.endsWith('0') ? '1' : '0'}`;
      await readyChat(sandbox, db => {
        const workspace = readWorkspaceScmGrant(db);
        if (workspace === null) throw new Error('Expected a workspace grant');
        const [grant] = listScopeGrants(db);
        writeScopeGrant(db, {
          ...grant,
          repository: workspace.repository,
          scm: { ...workspace.scm, alias: legacy },
        });
      });
      await expect(admit(legacy)).resolves.toEqual(admitted);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      // The renewal rewrites the chat's Git record with the workspace alias.
      expect(frame).toMatchObject({ type: 'session.credentials', git: { token: alias } });
      const [renewed] = await scopeGrants(stub);
      expect(renewed?.expiresAt).toBeGreaterThan(Date.now() + 60_000);
      expect(renewed).not.toHaveProperty('repository');
      expect(renewed).not.toHaveProperty('scm');
      await expect(admit(legacy)).resolves.toEqual(refused);
      await expect(admit(alias)).resolves.toEqual(admitted);
    });

    it('restarts a chat with the workspace alias after a wrapper restart', async () => {
      const sandbox = await readySandbox(kind);
      const sessionId = await readyChat(sandbox, () => {});
      sandbox.wrapper.close();
      const { wrapper } = await connect(sandbox.provider);
      await wrapper.hello({
        wrapperId: 'wr_scm_restarted',
        allocationId: sandbox.allocationId,
        sandboxV1: true,
      });
      const frames: string[] = [];
      let frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      while (frame !== null && frame.type !== 'session.prepare') {
        frames.push(frame.type);
        if (frame.type === 'sandbox.prepare')
          wrapper.send({
            type: 'sandbox.result',
            requestId: frame.requestId,
            ok: true,
            result: { outcome: 'blank', setupExecuted: false },
          });
        frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      }
      if (frame?.type !== 'session.prepare')
        throw new Error(
          `Expected a chat preparation after ${frames.join(',')}: ${JSON.stringify(
            (await sandbox.stub.status({ sessionId })).view
          )}`
        );
      const current = await readGrant(sandbox.stub);
      expect(frame.spec.git?.token).toBe(current?.scm.alias);
      expect(frame.credentials?.git?.token).toBe(current?.scm.alias);
      expect((await sandbox.stub.status({ sessionId })).view.state).toBe('preparing');
    });

    it('gives chats the workspace alias when a replacement restores the retained disk', async () => {
      const sandbox = await readySandbox(kind, {}, undefined, retainDisk);
      const { stub, provider } = sandbox;
      const disk = () =>
        runInDurableObject(stub, async (_instance, state) =>
          readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }))
        );
      await expect(prepareChat(stub)).resolves.toMatchObject({ state: 'preparing' });
      const first = await sandbox.wrapper.nextSkipping(
        ['heartbeat_ack', 'sandbox.process.credit'],
        5000
      );
      if (first?.type !== 'session.prepare') throw new Error('Expected a chat preparation');
      // An idle report confirms the disk, so a replacement restores it with no preparation.
      sandbox.wrapper.heartbeat(false, false, []);
      await waitFor(async () => expect((await disk())?.idleConnectionId).toBeTruthy());
      sandbox.wrapper.close();
      await waitFor(async () =>
        expect((await stub.getAllocationState()).kind).toBe('disconnected')
      );
      await runInDurableObject(stub, instance =>
        instance['platform'].enqueue(() =>
          instance['platform'].dispatch({ type: 'provider-gone', at: Date.now() })
        )
      );
      const { wrapper, allocationId } = await connect(provider, 1);
      expect((await disk())?.restore).toMatchObject({ confirmed: true, retained: true });
      await wrapper.hello({
        wrapperId: 'wr_scm_restored',
        allocationId,
        sandboxV1: true,
        workspaceSnapshots: true,
      });
      const resumed = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      if (resumed?.type !== 'session.prepare')
        throw new Error(`Expected the chat preparation, got ${resumed?.type}`);
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
      const grant = await readGrant(stub);
      expect(grant?.allocationId).toBe(allocationId);
      expect(grant?.scm.alias).not.toBe(sandbox.alias);
      expect(resumed.spec.git?.token).toBe(grant?.scm.alias);
      expect(resumed.credentials?.git?.token).toBe(grant?.scm.alias);
      const credential = grant!.scm.alias;
      await expect(
        kind === 'aws-ec2'
          ? stub.admitAwsScm(
              { instanceId: INSTANCE_ID, allocationId },
              {
                target: { url: TARGET, method: 'GET' },
                authorization: { authorization: `Bearer ${credential}` },
              }
            )
          : stub.resolveCredential({
              credential,
              outboundContainerId: fakeOutboundContainerId(SANDBOX_ID),
              url: TARGET,
              method: 'GET',
            })
      ).resolves.toEqual(sandbox.admitted);

      await expect(
        prepareChat(stub, {
          kiloSessionId: 'ses_cccccccccccccccccccccccccc',
          cloudAgentSessionId: 'workspace_77777777-7777-4777-8777-777777777777',
        })
      ).resolves.toMatchObject({ state: 'preparing' });
      const next = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      if (next?.type !== 'session.prepare') throw new Error('Expected a chat preparation');
      expect(next.spec.git?.token).toBe(grant?.scm.alias);
    });

    it('fails a chat at its renewal when the workspace grant is gone', async () => {
      const sandbox = await readySandbox(kind);
      const sessionId = await readyChat(sandbox, db => revokeWorkspaceScmGrant(db));
      await runDurableObjectAlarm(sandbox.stub);
      // Only a new workspace preparation issues another grant, so the chat does not wait for its
      // own grant to expire.
      await waitFor(async () =>
        expect((await sandbox.stub.status({ sessionId })).view).toMatchObject({
          state: 'failed',
          reason: 'repository_access_failed',
        })
      );
    });
  });
});

describe('sandbox v1 workspace credential grant', () => {
  /** A two-repository environment on `placement`, adopted with no chat. */
  async function environmentStub(placement: Partial<WorkspaceSpecPayload> = {}) {
    return adoptedStub({
      mode: 'environment',
      directory: '/workspace',
      repositories: [
        { fullName: 'acme/web', branch: 'trunk' },
        { fullName: 'acme/api', branch: 'trunk' },
      ],
      environment: multiRepositoryEnvironment,
      environmentId: multiRepositoryEnvironment.environmentId,
      ...placement,
    });
  }

  /** Every Git token a preparation frame carries, with the frame's serialized form. */
  function frameGitTokens(frame: unknown) {
    if (
      typeof frame !== 'object' ||
      frame === null ||
      Reflect.get(frame, 'type') !== 'sandbox.prepare'
    )
      throw new Error('Expected sandbox preparation');
    const credentials = Reflect.get(frame, 'credentials') as SandboxPrepareCredentials | undefined;
    return {
      serialized: JSON.stringify(frame),
      tokens: [
        ...(credentials?.git === undefined ? [] : [credentials.git.token]),
        ...(credentials?.gitCredentials ?? []).map(entry => entry.token),
      ],
      hosts: (credentials?.gitCredentials ?? []).map(entry => entry.url),
    };
  }

  it.each([
    ['kilo-managed', {}],
    ['aws-ec2', ec2Placement],
  ] as const)(
    'sends only aliases bound to this sandbox in the %s preparation frame',
    async (_provider, placement) => {
      const { stub, provider } = await environmentStub(placement);
      // The Worker still resolves and sends provider tokens; none may reach the sandbox.
      await stub.prepareWorkspaceSandbox({
        spec: environmentPreparation(),
        credentials: {
          ...environmentCredentials(),
          git: { token: 'launch-token', platform: 'github' },
        },
      });
      const { wrapper, allocationId } = await connect(provider);
      await wrapper.hello({ wrapperId: 'wr_alias', allocationId, sandboxV1: true });
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      const { serialized, tokens, hosts } = frameGitTokens(frame);
      for (const raw of ['launch-token', 'web-token', 'api-token'])
        expect(serialized).not.toContain(raw);
      expect(tokens).toHaveLength(2);
      for (const token of tokens)
        expect(parseControlPlaneCredential(token)).toMatchObject({
          sandboxId: SANDBOX_ID,
          purpose: 'github',
        });
      expect(hosts).toEqual(['https://github.com/acme/api.git']);
      wrapper.close();
    }
  );

  it('clears the network-secret authority when a preparation carries only Git credentials', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const { stub, provider } = await adoptedStub({}, { AGENT_ENV_VARS_PRIVATE_KEY: privateKey });
    await stub.prepareWorkspaceSandbox({
      spec: prepareSpec,
      credentials: {
        sessionId: prepareSpec.sessionId,
        networkSecrets: {
          SERVICE_TOKEN: {
            envelope: encryptWithPublicKey('fixture-value', publicKey),
            allowedHosts: ['api.example.com'],
            locations: ['header'],
          },
        },
      },
    });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_secret_removed', allocationId, sandboxV1: true });
    async function acknowledgePrepare() {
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
      return frame.spec.env?.SERVICE_TOKEN;
    }
    const resolve = (credential: string) =>
      stub.resolveCredential({
        credential,
        outboundContainerId: fakeOutboundContainerId(SANDBOX_ID),
        method: 'GET',
        url: 'https://api.example.com/data',
      });
    const alias = await acknowledgePrepare();
    if (alias === undefined) throw new Error('Expected a workspace network alias');
    await expect(resolve(alias)).resolves.toMatchObject({ value: 'fixture-value' });
    // The profile dropped its last network secret: the Worker sends credentials with no secrets.
    await stub.prepareWorkspaceSandbox({
      spec: prepareSpec,
      credentials: { sessionId: prepareSpec.sessionId },
    });
    expect(await acknowledgePrepare()).toBeUndefined();
    await expect(resolve(alias)).resolves.toBeNull();
  });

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
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await storedProviderPin(state)).toMatchObject({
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

  it('refuses a self-hosted GitLab repository on AWS before compute starts', async () => {
    const cloneUrl = 'https://gitlab.example.com/group/project.git';
    const { stub, provider } = await adoptedStub({
      ...ec2Placement,
      mode: 'repository',
      repositories: [{ fullName: 'group/project' }],
    });
    await expect(
      stub.prepareV1WorkspaceSandbox({
        spec: { ...prepareSpec, mode: 'repository', git: { url: cloneUrl, platform: 'gitlab' } },
        // The Worker still sends its own token; the sandbox never forwards it.
        credentials: {
          sessionId: prepareSpec.sessionId,
          git: { token: 'gitlab-token', platform: 'gitlab' },
        },
      })
    ).resolves.toEqual({
      error: {
        code: 'repository_access_denied',
        message: 'The sandbox cannot be given access to this repository',
        retryable: false,
      },
    });
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it('fails a preparation whose credential broker never answers by its deadline', async () => {
    const { stub, provider } = await adoptedStub(
      { mode: 'repository', repositories: [{ fullName: 'o/r' }] },
      { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: () => new Promise(() => {}) } }
    );
    await runInDurableObject(stub, async instance => {
      setTimers(instance, { routePreparationMs: 3_000 });
    });
    await stub.prepareWorkspaceSandbox({
      spec: { ...prepareSpec, mode: 'repository', git: { url: 'https://github.com/o/r' } },
    });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_broker_stalled', allocationId, sandboxV1: true });
    await waitFor(
      async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.lastError).toBe(
          'repository_credential_unavailable'
        ),
      { timeout: 8_000 }
    );
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 200);
    expect(frame?.type).not.toBe('sandbox.prepare');
  });

  it('fails at once when one repository is refused and the broker never answers for another', async () => {
    const asked: string[] = [];
    const { stub, provider } = await adoptedStub(
      {
        mode: 'environment',
        directory: '/workspace',
        repositories: [
          { fullName: 'acme/web', branch: 'trunk' },
          { fullName: 'acme/api', branch: 'trunk' },
        ],
        environment: multiRepositoryEnvironment,
        environmentId: multiRepositoryEnvironment.environmentId,
      },
      {
        GIT_TOKEN_SERVICE: {
          issueGitHubSessionCapability: async (params: { githubRepo?: string }) => {
            asked.push(params.githubRepo ?? '');
            return params.githubRepo === 'acme/web'
              ? new Promise(() => {})
              : { success: false, reason: 'repository_not_installed' };
          },
        },
      }
    );
    // The production preparation deadline: only the broker bound may end the wait.
    await runInDurableObject(stub, async instance => {
      setTimers(instance, { grantIssueMs: 500 });
    });
    await stub.prepareWorkspaceSandbox({
      spec: environmentPreparation(),
      credentials: environmentCredentials(),
    });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_broker_split', allocationId, sandboxV1: true });
    await waitFor(
      async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.lastError).toBe(
          'repository_access_denied'
        ),
      { timeout: 5_000 }
    );
    expect(asked).toEqual(['acme/web', 'acme/api']);
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 200);
    expect(frame?.type).not.toBe('sandbox.prepare');
  });

  it('revokes the grant of a ready repository workspace when it stops', async () => {
    const { stub, provider } = await adoptedStub({
      mode: 'repository',
      repositories: [{ fullName: 'o/r' }],
    });
    const { allocationId } = await prepareToReady(stub, provider, 'wr_repo_ready', false, {
      ...prepareSpec,
      mode: 'repository',
      git: { url: 'https://github.com/o/r' },
    });
    const grant = () =>
      runInDurableObject(stub, async (_instance, state) =>
        readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))
      );
    await expect(grant()).resolves.toMatchObject({ allocationId, workspaceId: WORKSPACE_ID });
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    await expect(grant()).resolves.toBeNull();
  });

  it('clones with an alias it issues, revokes it on stop and issues a new one on wake', async () => {
    const { stub, provider } = await adoptedStub({
      mode: 'repository',
      repositories: [{ fullName: 'o/r' }],
    });
    const repository = {
      ...prepareSpec,
      mode: 'repository' as const,
      git: { url: 'https://github.com/o/r' },
    };
    // Called inside the DO: a refusal thrown across RPC is also reported as unhandled.
    await runInDurableObject(stub, async instance => {
      await expect(
        instance.prepareWorkspaceSandbox({
          spec: { ...repository, git: { url: 'https://github.com/o/r?token=fixture' } },
        })
      ).rejects.toThrow('credential-free HTTP URL');
    });
    expect(provider.launchEnvs).toHaveLength(0);
    // No caller credential: the sandbox issues its own.
    await stub.prepareWorkspaceSandbox({ spec: repository });
    const first = await connect(provider);
    await first.wrapper.hello({
      wrapperId: 'wr_repo',
      allocationId: first.allocationId,
      sandboxV1: true,
    });
    const initial = frameGitTokens(
      await first.wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    expect(initial.tokens).toHaveLength(1);
    expect(parseControlPlaneCredential(initial.tokens[0]!)).toMatchObject({
      sandboxId: SANDBOX_ID,
      purpose: 'github',
    });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))).toMatchObject({
        allocationId: first.allocationId,
      });
    });
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    await runInDurableObject(stub, async (_instance, state) => {
      expect(readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))).toBeNull();
    });
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const second = await connect(provider, 1);
    await second.wrapper.hello({
      wrapperId: 'wr_repo_wake',
      allocationId: second.allocationId,
      sandboxV1: true,
    });
    const woken = frameGitTokens(
      await second.wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    expect(woken.tokens).toHaveLength(1);
    expect(woken.tokens[0]).not.toBe(initial.tokens[0]);
    expect(parseControlPlaneCredential(woken.tokens[0]!)).toMatchObject({
      sandboxId: SANDBOX_ID,
      purpose: 'github',
    });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))).toMatchObject({
        allocationId: second.allocationId,
      });
    });
  });

  it('stores the least-privilege grant and revokes it with the workspace', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({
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

/*
 * Refusal order is public API: a request that trips two checks gets the first one's answer. Each
 * row arranges state that trips two adjacent checks of one operation and expects the first. An
 * answer reads `code: message` for a coded refusal, `fault: message` for an error the RPC throws
 * (a 500 at the route), and `ok` when nothing refused.
 */

const OTHER_WORKSPACE_ID = 'worktree_22222222-2222-4222-8222-222222222222';
const OTHER_SESSION = 'workspace_22222222-2222-4222-8222-222222222222';
const AWS_INSTALLATION = '66666666-6666-4666-8666-666666666666';

const preparation = prepareSpec as SandboxPrepareSpec;
const repositoryWorkspace = {
  mode: 'repository',
  repositories: [{ fullName: 'o/r' }],
} satisfies Partial<WorkspaceSpecPayload>;
const repositoryPreparation: SandboxPrepareSpec = {
  ...preparation,
  mode: 'repository',
  git: { url: 'https://github.com/o/r' },
};
/** Network-secret credentials: the only part of a caller's credentials that keeps a grant. */
const secretCredentials: SandboxPrepareCredentials = {
  sessionId: preparationSession,
  networkSecrets: {},
};

/** A network secret stored in the EC2 stack, which only an EC2 workspace accepts. */
function awsSecret(host: string) {
  return {
    SERVICE_TOKEN: {
      aws: {
        installation: AWS_INSTALLATION,
        parameter: `/kilo/${AWS_INSTALLATION}/secrets/77777777-7777-4777-8777-777777777777`,
        version: 1,
      },
      allowedHosts: [host],
      locations: ['header'],
    },
  };
}

type RefusalRow = {
  first: string;
  second: string;
  answer: string | RegExp;
  run: () => Promise<string>;
};

/**
 * The answer as one string: `ok`, a coded refusal with whether the client may retry it
 * (`code (retryable): message` or `code (final): message`), or a thrown fault.
 */
async function answerOf(
  call: Promise<{ error?: { code: string; message: string; retryable: boolean } }>
): Promise<string> {
  try {
    const { error } = await call;
    if (error === undefined) return 'ok';
    return `${error.code} (${error.retryable ? 'retryable' : 'final'}): ${error.message}`;
  } catch (error) {
    return `fault: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function expectAnswer(actual: string, answer: string | RegExp) {
  if (typeof answer === 'string') expect(actual).toBe(answer);
  else expect(actual).toMatch(answer);
}

type SandboxStub = ReturnType<SandboxControlNamespace['getByName']>;

function prepareAnswer(
  stub: SandboxStub,
  spec: SandboxPrepareSpec,
  credentials?: SandboxPrepareCredentials
): Promise<string> {
  return runInDurableObject(stub, instance =>
    answerOf(
      instance.prepareV1WorkspaceSandbox({
        spec,
        ...(credentials === undefined ? {} : { credentials }),
      })
    )
  );
}

function wakeAnswer(
  stub: SandboxStub,
  input: Parameters<SandboxControlV2['wakeWorkspaceSandbox']>[0] = {}
): Promise<string> {
  return runInDurableObject(stub, instance => answerOf(instance.wakeWorkspaceSandbox(input)));
}

function stopAnswer(stub: SandboxStub): Promise<string> {
  return runInDurableObject(stub, instance => answerOf(instance.stopWorkspaceSandbox()));
}

/** A blank sandbox the test never adopted a workspace on. */
function freshStub(): SandboxStub {
  return sandboxNamespace.getByName(SANDBOX_ID);
}

/** A prepared workspace on the default (ephemeral) provider, stopped, with no wrapper. */
async function stoppedWorkspace(
  overrides: Partial<WorkspaceSpecPayload> = {},
  spec: SandboxPrepareSpec = preparation,
  credentials?: SandboxPrepareCredentials
) {
  const { stub, provider } = await adoptedStub(overrides);
  const { wrapper } = await prepareToReady(stub, provider, 'wr_refusal', false, spec, credentials);
  await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
  await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
  wrapper.close();
  return { stub, provider };
}

/** Leaves the stopped allocation's stop unconfirmed, as an exhausted stop ladder does. */
async function seedUnconfirmedStop(stub: SandboxStub): Promise<void> {
  await runInDurableObject(stub, async (instance, state) => {
    const current = await instance.getAllocationState();
    expect(current.kind).toBe('stopped');
    seedAllocation(state, { ...current, unconfirmedProviderRef: 'mem_unconfirmed' });
  });
}

function seedDeleted(stub: SandboxStub): Promise<void> {
  return runInDurableObject(stub, (_instance, state) => {
    markWorkspaceDeleted(sandboxDb(state));
  });
}

/** Moves the stored spec to a newer revision, as a re-adopted placement does. */
function bumpSpecRevision(state: DurableObjectState): void {
  sandboxDb(state).update(workspaceSpecTable).set({ spec_revision: 2 }).run();
}

/** Rewrites the stored provider binding to the retired Cloudflare one, which the placement refuses. */
function retireProviderBinding(state: DurableObjectState): void {
  const db = sandboxDb(state);
  const row = db.select().from(workspaceSpecTable).get();
  if (row === undefined) throw new Error('The sandbox has no workspace record');
  const spec = JSON.parse(row.spec_json) as Record<string, unknown>;
  db.update(workspaceSpecTable)
    .set({ spec_json: JSON.stringify({ ...spec, providerBinding: { kind: 'cloudflare' } }) })
    .run();
}

/**
 * Runs `call` with the serial queue held: its checks before the queue run at once, and its queued
 * checks run after `meanwhile` changed the state. Work `meanwhile` queues runs after the call's.
 */
function whileQueued(
  stub: SandboxStub,
  provider: ReturnType<typeof fakeProvider>,
  call: (instance: SandboxControlV2) => Promise<string>,
  meanwhile: (instance: SandboxControlV2, state: DurableObjectState) => Promise<void> | void
): Promise<string> {
  return runInDurableObject(stub, async (instance, state) => {
    const release = await holdQueue(instance, provider.adapter);
    let started: { answer: Promise<string> };
    try {
      started = await startQueued(instance, () => call(instance));
      await meanwhile(instance, state);
    } finally {
      await release();
    }
    return started.answer;
  });
}

/** Denies compute the first time the DO asks, after `meanwhile` changed the state. */
function denyComputeOnce(
  stub: SandboxStub,
  meanwhile: (instance: SandboxControlV2, state: DurableObjectState) => void = () => {}
): Promise<void> {
  return computeCheckRuns(stub, (instance, state) => {
    meanwhile(instance, state);
    return { ok: false, reason: 'managed_compute_not_paid' } as const;
  });
}

/**
 * Runs `meanwhile` inside the first compute admission check, which `ensureAllocation` makes on
 * the queue after the preparation's own queued checks passed, then answers it.
 */
function computeCheckRuns(
  stub: SandboxStub,
  meanwhile: (
    instance: SandboxControlV2,
    state: DurableObjectState
  ) =>
    | Awaited<ReturnType<SandboxControlV2['computeAdmissionFor']>>
    | Promise<Awaited<ReturnType<SandboxControlV2['computeAdmissionFor']>>>
): Promise<void> {
  return runInDurableObject(stub, (instance, state) => {
    let first = true;
    setComputeAdmission(instance, async () => {
      if (!first) return { ok: true };
      first = false;
      return meanwhile(instance, state);
    });
  });
}

/** Makes the provider refuse a start because the account holds its maximum containers. */
function refuseQuota(provider: ReturnType<typeof fakeProvider>): void {
  provider.adapter.admitStart = async () => {
    throw new ContainerUsageAdmissionError('container_limit_reached', 'Quota exceeded');
  };
}

/** Starts an explicit Stop from inside a queued task and lets it set its in-flight fence. */
async function stopMeanwhile(instance: SandboxControlV2): Promise<void> {
  void instance.stopWorkspaceSandbox();
  await new Promise(resolve => setTimeout(resolve, 0));
}

/** A connected EC2 workspace whose provider pin carries the hosts of `api.example.com`'s secret. */
async function runningEc2WithSecretHost() {
  const { stub, provider } = await adoptedStub(ec2Placement);
  const { wrapper } = await prepareToReady(stub, provider, 'wr_ec2_secret', false, prepareSpec, {
    sessionId: preparationSession,
    networkSecrets: awsSecret('api.example.com'),
  });
  return { stub, provider, wrapper };
}

describe('sandbox v1 refusal order', () => {
  const prepareRows: RefusalRow[] = [
    {
      first: 'the spec schema',
      second: 'the credentials schema',
      answer: /^fault: .*specRevision/s,
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(
          stub,
          { ...preparation, specRevision: -1 },
          { sessionId: 'not-a-session' as SandboxPrepareCredentials['sessionId'] }
        );
      },
    },
    {
      first: 'the credentials schema',
      second: 'a Git token in the spec',
      answer: /^fault: .*sessionId/s,
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(
          stub,
          { ...preparation, git: { url: 'https://github.com/o/r', token: 'spec-token' } },
          { sessionId: 'not-a-session' as SandboxPrepareCredentials['sessionId'] }
        );
      },
    },
    {
      first: 'a Git token in the spec',
      second: 'a credential-bearing Git URL',
      answer: 'fault: The preparation spec must not carry a Git token',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, {
          ...preparation,
          git: { url: 'https://user@github.com/o/r', token: 'spec-token' },
        });
      },
    },
    {
      first: 'a credential-bearing Git URL',
      second: 'disk provenance in the spec',
      answer: 'fault: The workspace Git URL must be a credential-free HTTP URL',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, {
          ...preparation,
          git: { url: 'https://user@github.com/o/r' },
          retainedAllocationId: 'alloc-earlier',
        });
      },
    },
    {
      first: 'disk provenance in the spec',
      second: 'no workspace record',
      answer: 'fault: The preparation spec must not carry disk provenance',
      run: () =>
        prepareAnswer(freshStub(), { ...preparation, retainedAllocationId: 'alloc-earlier' }),
    },
    {
      first: 'no workspace record',
      second: 'another session',
      answer: 'fault: The workspace has no persisted spec',
      run: () => prepareAnswer(freshStub(), { ...preparation, sessionId: OTHER_SESSION }),
    },
    {
      first: 'a deleted workspace',
      second: 'another session',
      answer: 'fault: The workspace is deleted',
      run: async () => {
        const { stub } = await adoptedStub();
        await seedDeleted(stub);
        return prepareAnswer(stub, { ...preparation, sessionId: OTHER_SESSION });
      },
    },
    {
      first: 'another session',
      second: 'another workspace',
      answer: 'fault: The preparation session does not match the workspace',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, {
          ...preparation,
          sessionId: OTHER_SESSION,
          workspaceId: OTHER_WORKSPACE_ID,
        });
      },
    },
    {
      first: 'another workspace',
      second: 'another directory',
      answer: 'fault: The workspace spec names another workspace',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, {
          ...preparation,
          workspaceId: OTHER_WORKSPACE_ID,
          directory: '/workspace/elsewhere',
        });
      },
    },
    {
      first: 'another directory',
      second: 'another spec revision',
      answer: 'fault: The workspace directory does not match its record',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, {
          ...preparation,
          directory: '/workspace/elsewhere',
          specRevision: 2,
        });
      },
    },
    {
      first: 'another spec revision',
      second: 'a repository the stored preparation did not clone',
      answer: 'fault: The preparation does not match the workspace spec',
      run: async () => {
        const { stub } = await stoppedWorkspace();
        return prepareAnswer(stub, {
          ...preparation,
          specRevision: 2,
          git: { url: 'https://github.com/o/r' },
        });
      },
    },
    {
      first: 'a repository the stored preparation did not clone',
      second: 'no admitted repository',
      answer: 'fault: The preparation repository does not match the workspace spec',
      run: async () => {
        const { stub } = await stoppedWorkspace();
        return prepareAnswer(stub, { ...preparation, git: { url: 'https://github.com/o/r' } });
      },
    },
    {
      first: 'no admitted repository',
      second: 'workspace_stopping',
      answer: 'fault: The workspace has no admitted repository',
      run: async () => {
        const { stub } = await adoptedStub();
        await seedUnconfirmedStop(stub);
        return prepareAnswer(stub, { ...preparation, git: { url: 'https://github.com/o/r' } });
      },
    },
    {
      first: 'workspace_stopping',
      second: 'a placement read that throws on a retired provider binding',
      answer: 'workspace_stopping (retryable): The workspace is stopping',
      run: async () => {
        const { stub } = await adoptedStub(repositoryWorkspace);
        await seedUnconfirmedStop(stub);
        return prepareAnswer(stub, repositoryPreparation);
      },
    },
    {
      // A repository needs no caller credential: the sandbox issues its own when the wrapper binds.
      first: 'a placement read that throws on a retired provider binding',
      second: 'invalid_network_secrets',
      answer: 'fault: The workspace provider binding is retired',
      run: async () => {
        const { stub } = await adoptedStub(repositoryWorkspace);
        await runInDurableObject(stub, (_instance, state) => retireProviderBinding(state));
        return prepareAnswer(stub, repositoryPreparation, {
          sessionId: preparationSession,
          networkSecrets: awsSecret('api.example.com'),
        });
      },
    },
    {
      first: 'invalid_network_secrets',
      second: 'credentials for another session',
      answer: /^invalid_network_secrets \(final\): /,
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, preparation, {
          sessionId: OTHER_SESSION,
          networkSecrets: awsSecret('api.example.com'),
        });
      },
    },
    {
      first: 'credentials for another session',
      second: 'expired credentials',
      answer: 'fault: The preparation credential names another workspace identity',
      run: async () => {
        const { stub } = await adoptedStub();
        return prepareAnswer(stub, preparation, {
          sessionId: OTHER_SESSION,
          networkSecrets: {},
          expiresAt: Date.now() - 1_000,
        });
      },
    },
    {
      first: 'expired credentials',
      second: 'the queued workspace_stopping of a Stop in flight',
      answer: 'credential_expired (retryable): The preparation credential has expired',
      run: async () => {
        const { stub, provider } = await stoppedWorkspace();
        return runInDurableObject(stub, async instance => {
          const release = await holdQueue(instance, provider.adapter);
          try {
            void instance.stopWorkspaceSandbox();
            return await answerOf(
              instance.prepareV1WorkspaceSandbox({
                spec: preparation,
                credentials: {
                  sessionId: preparationSession,
                  networkSecrets: {},
                  expiresAt: Date.now() - 1_000,
                },
              })
            );
          } finally {
            await release();
          }
        });
      },
    },
    {
      first: 'the queued check for a deleted workspace',
      second: 'the queued workspace_stopping',
      answer: 'fault: The workspace is deleted',
      run: async () => {
        const { stub, provider } = await stoppedWorkspace();
        return whileQueued(
          stub,
          provider,
          instance => answerOf(instance.prepareV1WorkspaceSandbox({ spec: preparation })),
          async (instance, state) => {
            markWorkspaceDeleted(sandboxDb(state));
            const current = await instance.getAllocationState();
            seedAllocation(state, { ...current, unconfirmedProviderRef: 'mem_unconfirmed' });
          }
        );
      },
    },
    {
      first: 'the queued workspace_stopping of a Stop in flight',
      second: 'prepare_superseded',
      answer: 'workspace_stopping (retryable): The workspace is stopping',
      run: async () => {
        const { stub, provider } = await stoppedWorkspace();
        let stopped: Promise<unknown> | undefined;
        const answer = await whileQueued(
          stub,
          provider,
          instance => answerOf(instance.prepareV1WorkspaceSandbox({ spec: preparation })),
          (instance, state) => {
            bumpSpecRevision(state);
            stopped = instance.stopWorkspaceSandbox();
          }
        );
        await stopped;
        return answer;
      },
    },
    {
      first: 'prepare_superseded',
      second: 'the queued credential_expired of a grant that ends at once',
      answer: 'prepare_superseded (retryable): The preparation was superseded',
      run: async () => {
        const { stub, provider } = await stoppedWorkspace();
        await runInDurableObject(stub, instance => setTimers(instance, { credentialGrantMs: 0 }));
        return whileQueued(
          stub,
          provider,
          instance =>
            answerOf(
              instance.prepareV1WorkspaceSandbox({
                spec: preparation,
                credentials: secretCredentials,
              })
            ),
          (_instance, state) => bumpSpecRevision(state)
        );
      },
    },
    {
      first: 'the queued credential_expired of a grant that ends at once',
      second: 'compute_not_entitled',
      answer: 'credential_expired (retryable): The preparation credential has expired',
      run: async () => {
        const { stub } = await stoppedWorkspace();
        await runInDurableObject(stub, instance => setTimers(instance, { credentialGrantMs: 0 }));
        await denyComputeOnce(stub);
        return prepareAnswer(stub, preparation, secretCredentials);
      },
    },
    {
      first: 'the queued credential_expired of a grant that ends at once',
      second: 'restart_required',
      answer: 'credential_expired (retryable): The preparation credential has expired',
      run: async () => {
        const { stub, wrapper } = await runningEc2WithSecretHost();
        await runInDurableObject(stub, instance => setTimers(instance, { credentialGrantMs: 0 }));
        const answer = await prepareAnswer(stub, preparation, {
          sessionId: preparationSession,
          networkSecrets: awsSecret('other.example.com'),
        });
        wrapper.close();
        return answer;
      },
    },
    {
      // The second prepare_superseded (no journal row to begin) follows, but the same queued
      // task already refused a missing or deleted workspace, so nothing reaches it.
      first: 'restart_required',
      second: 'nothing later on a running allocation',
      answer: 'restart_required (final): The new network secret hosts require a workspace restart',
      run: async () => {
        const { stub, wrapper } = await runningEc2WithSecretHost();
        const answer = await prepareAnswer(stub, preparation, {
          sessionId: preparationSession,
          networkSecrets: awsSecret('other.example.com'),
        });
        wrapper.close();
        return answer;
      },
    },
    {
      first: 'compute_not_entitled',
      second: 'ensureAllocation’s check for a deleted workspace',
      answer: 'compute_not_entitled (final): The workspace is not entitled to sandbox compute',
      run: async () => {
        const { stub } = await adoptedStub();
        await denyComputeOnce(stub, (_instance, state) => markWorkspaceDeleted(sandboxDb(state)));
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'ensureAllocation’s check for a deleted workspace',
      second: 'no active preparation',
      answer: 'fault: The workspace is deleted',
      run: async () => {
        const { stub } = await adoptedStub();
        await computeCheckRuns(stub, (_instance, state) => {
          markWorkspaceDeleted(sandboxDb(state));
          return { ok: true };
        });
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'no active preparation',
      second: 'a Stop in flight',
      // Today: a fault (bug: a Stop that commits while the compute check is out turns a
      // create into a 500 instead of workspace_stopping).
      answer: 'fault: The workspace has no active preparation',
      run: async () => {
        const { stub } = await adoptedStub();
        await computeCheckRuns(stub, async (instance, state) => {
          sandboxDb(state).update(workspaceSpecTable).set({ desired_state: 'stopped' }).run();
          await stopMeanwhile(instance);
          return { ok: true };
        });
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'a Stop in flight',
      second: 'quota_exceeded',
      // Today: a fault (bug: a Stop that arrives while the compute check is out turns a
      // create into a 500 instead of workspace_stopping).
      answer: 'fault: The workspace is stopping',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        refuseQuota(provider);
        await computeCheckRuns(stub, async instance => {
          await stopMeanwhile(instance);
          return { ok: true };
        });
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'compute_not_entitled',
      second: 'quota_exceeded',
      answer: 'compute_not_entitled (final): The workspace is not entitled to sandbox compute',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        refuseQuota(provider);
        await denyComputeOnce(stub);
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'compute_admission_unavailable for an entitlement check that may pass later',
      second: 'quota_exceeded',
      answer: 'compute_admission_unavailable (retryable): Compute admission is unavailable',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        refuseQuota(provider);
        await computeCheckRuns(stub, () => ({
          ok: false,
          reason: 'entitlement_check_unavailable',
          retryable: true,
        }));
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'quota_exceeded',
      second: 'nothing',
      answer: 'quota_exceeded (final): The account holds the maximum active containers',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        refuseQuota(provider);
        return prepareAnswer(stub, preparation);
      },
    },
    {
      first: 'compute_admission_unavailable for a billing admission that failed',
      second: 'nothing',
      answer: 'compute_admission_unavailable (retryable): Compute admission is unavailable',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        provider.adapter.admitStart = async () => {
          throw new Error('Billing is unavailable');
        };
        return prepareAnswer(stub, preparation);
      },
    },
  ];

  it.each(prepareRows)('prepare: $first before $second', async ({ run, answer }) => {
    expectAnswer(await run(), answer);
  });

  const wakeRows: RefusalRow[] = [
    {
      first: 'a deleted workspace',
      second: 'disk_recovery_pending for an unconfirmed stop',
      answer: 'fault: The workspace is deleted',
      run: async () => {
        const { stub, provider } = await adoptedStub(ec2Placement);
        retainDisk(provider);
        await seedUnconfirmedStop(stub);
        await seedDeleted(stub);
        return wakeAnswer(stub);
      },
    },
    {
      first: 'disk_recovery_pending for an unconfirmed stop',
      second: 'not_ready',
      answer:
        'disk_recovery_pending (retryable): The current workspace disk needs a confirmed stop or wrapper reconnect',
      run: async () => {
        const { stub, provider } = await adoptedStub(ec2Placement);
        retainDisk(provider);
        await seedUnconfirmedStop(stub);
        return wakeAnswer(stub);
      },
    },
    {
      first: 'not_ready',
      second: 'the retained-disk probe answering stopping',
      answer: 'not_ready (retryable): The workspace needs a valid preparation before wake',
      run: async () => {
        const { stub, provider } = await adoptedStub({
          ...ec2Placement,
          profileId: '22222222-2222-4222-8222-222222222222',
        });
        const disk = retainDisk(provider);
        disk.available = async () => {
          throw new ProviderCreationError('stopping');
        };
        const answer = await wakeAnswer(stub);
        expect(disk.availableCalls).toBe(0);
        return answer;
      },
    },
    // The probe answering stopping before layers_required is pinned by 'answers a stopping
    // retained-disk check as retryable for a layered fresh-disk wake'.
    {
      first: 'layers_required',
      second: 'the refusals of the preparation it starts',
      answer:
        'layers_required (retryable): The workspace needs its environment and profile layers to prepare a fresh disk',
      run: async () => {
        const { stub } = await stoppedWorkspace(
          { ...repositoryWorkspace, profileId: '22222222-2222-4222-8222-222222222222' },
          repositoryPreparation
        );
        return wakeAnswer(stub);
      },
    },
    {
      first: 'the coded refusals of the preparation it starts',
      second: 'nothing',
      answer: 'workspace_stopping (retryable): The workspace is stopping',
      run: async () => {
        // Ephemeral compute skips wake's own disk check, so the preparation refuses.
        const { stub } = await stoppedWorkspace();
        await seedUnconfirmedStop(stub);
        return wakeAnswer(stub);
      },
    },
  ];

  it.each(wakeRows)('wake: $first before $second', async ({ run, answer }) => {
    expectAnswer(await run(), answer);
  });

  // A live process or an unfinished request or upload names itself; every other gate refusal
  // still reads capture_failed with the same message, including the ones a retry cannot fix (bug:
  // the client cannot tell them apart).
  const captureFailed =
    'capture_failed (retryable): There is no verified recoverable disk for the current allocation';

  const stopRows: RefusalRow[] = [
    {
      first: 'not_found',
      second: 'the gate’s refusal of a missing workspace',
      answer: 'not_found (final): The workspace does not exist',
      run: () => stopAnswer(freshStub()),
    },
    {
      first: 'workspace_deleted',
      second: 'the gate’s refusal of a deleted workspace',
      answer: 'workspace_deleted (final): The workspace is deleted',
      run: async () => {
        const { stub } = await adoptedStub();
        await seedDeleted(stub);
        return stopAnswer(stub);
      },
    },
    {
      first: 'an unconfirmed stop the provider cannot resume',
      second: 'the gate’s already-stopped answer',
      answer: captureFailed,
      run: async () => {
        const { stub } = await adoptedStub();
        await seedUnconfirmedStop(stub);
        return stopAnswer(stub);
      },
    },
    {
      first: 'already stopped',
      second: 'the verified disk durable compute needs',
      answer: 'ok',
      run: async () => {
        const { stub, provider } = await adoptedStub(ec2Placement);
        const disk = retainDisk(provider);
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(0);
        return answer;
      },
    },
    {
      first: 'already stopping',
      second: 'the verified disk durable compute needs',
      answer: 'ok',
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        const providerStop = Promise.withResolvers<'terminal'>();
        disk.stopVerified = () => providerStop.promise;
        await expect(stopAnswer(stub)).resolves.toBe('ok');
        await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopping'));
        const verified = disk.verifyCalls;
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(verified);
        providerStop.resolve('terminal');
        wrapper.close();
        return answer;
      },
    },
    {
      first: 'ephemeral compute',
      second: 'a live process',
      answer: 'ok',
      run: async () => {
        const { stub, provider } = await adoptedStub();
        const { wrapper } = await prepareToReady(stub, provider);
        wrapper.heartbeat(false, false, [{ processId: 'p-live', status: 'running' }]);
        await waitFor(async () =>
          expect(await stub.getWorkspaceProcesses()).toContainEqual(
            expect.objectContaining({ pid: 'p-live', status: 'running' })
          )
        );
        const answer = await stopAnswer(stub);
        wrapper.close();
        return answer;
      },
    },
    {
      first: 'a creating allocation with no provider ref',
      second: 'the verified disk durable compute needs',
      answer: 'ok',
      run: async () => {
        const { stub, provider } = await adoptedStub(ec2Placement);
        const disk = retainDisk(provider);
        const create = provider.adapter.create.bind(provider.adapter);
        const created = Promise.withResolvers<void>();
        let createCalled = false;
        provider.adapter.create = async intent => {
          createCalled = true;
          await created.promise;
          return create(intent);
        };
        // One callback holds the create and answers it, so its promises stay in one context.
        const answer = await runInDurableObject(stub, async instance => {
          const prepared = instance.prepareWorkspaceSandbox({ spec: preparation });
          await waitFor(() => expect(createCalled).toBe(true));
          expect(await instance.getAllocationState()).toMatchObject({
            kind: 'creating',
            providerRef: null,
          });
          const stopped = await answerOf(instance.stopWorkspaceSandbox());
          created.resolve();
          await prepared;
          return stopped;
        });
        expect(disk.verifyCalls).toBe(0);
        return answer;
      },
    },
    {
      first: 'a starting allocation with a provider ref',
      second: 'nothing: durable compute needs a verified disk',
      answer: captureFailed,
      run: async () => {
        const { stub, provider } = await adoptedStub(ec2Placement);
        retainDisk(provider);
        await runInDurableObject(stub, instance =>
          instance.prepareWorkspaceSandbox({ spec: preparation })
        );
        await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
        const state = await stub.getAllocationState();
        expect(state.kind).toBe('starting');
        expect(state.providerRef).not.toBeNull();
        return stopAnswer(stub);
      },
    },
    {
      first: 'a disconnected allocation past its reconnect window',
      second: 'the refusal of an allocation with no wrapper',
      answer: 'ok',
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        wrapper.close();
        await waitFor(async () =>
          expect((await stub.getAllocationState()).kind).toBe('disconnected')
        );
        await runInDurableObject(stub, async (instance, state) => {
          const current = await instance.getAllocationState();
          seedAllocation(state, {
            ...current,
            lastFrameAt: Date.now() - defaultTimers().reconnectMs,
          });
        });
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(1);
        return answer;
      },
    },
    {
      first: 'a disconnected allocation in its reconnect window',
      second: 'nothing: durable compute needs a verified disk',
      answer: captureFailed,
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        wrapper.close();
        await waitFor(async () =>
          expect((await stub.getAllocationState()).kind).toBe('disconnected')
        );
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(0);
        return answer;
      },
    },
    {
      first: 'a live process',
      second: 'the disk capture',
      answer:
        'processes_running (retryable): A process is still running in the sandbox; kill it or let it exit, then stop again',
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        wrapper.heartbeat(false, false, [{ processId: 'p-live', status: 'running' }]);
        await waitFor(async () =>
          expect(await stub.getWorkspaceProcesses()).toContainEqual(
            expect.objectContaining({ pid: 'p-live', status: 'running' })
          )
        );
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(0);
        wrapper.close();
        return answer;
      },
    },
    {
      first: 'a request still in flight',
      second: 'the disk capture',
      answer:
        'sandbox_busy (retryable): A request or upload is still in progress; stop again once it finishes',
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        const read = stub.readWorkspaceFile('notes.txt');
        const op = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
        if (op?.type !== 'sandbox.file.op') throw new Error('expected file op');
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(0);
        wrapper.send({
          type: 'sandbox.result',
          requestId: op.requestId,
          ok: false,
          error: { code: 'not_found', message: 'The path does not exist', retryable: false },
        });
        await read;
        wrapper.close();
        return answer;
      },
    },
    {
      first: 'the disk capture of an idle connected allocation',
      second: 'nothing',
      answer: 'ok',
      run: async () => {
        const { stub, wrapper, disk } = await readyEc2Workspace();
        const answer = await stopAnswer(stub);
        expect(disk.verifyCalls).toBe(1);
        wrapper.close();
        return answer;
      },
    },
  ];

  it.each(stopRows)('stop: $first before $second', async ({ run, answer }) => {
    expectAnswer(await run(), answer);
  });

  it('stop: a stop in flight answers an explicit Stop before its own gate does', async () => {
    const { stub, wrapper, disk } = await readyEc2Workspace();
    const { allocationId } = await stub.getAllocationState();
    const processId = 'p-live';
    wrapper.heartbeat(false, false, [{ processId, status: 'running' }]);
    await waitFor(async () =>
      expect(await stub.getWorkspaceProcesses()).toContainEqual(
        expect.objectContaining({ pid: processId, status: 'running' })
      )
    );
    // A denied entitlement starts a lease stop, which waits for the live process to end.
    await runInDurableObject(stub, (instance, state) => {
      state.storage.kv.put('workspace_provider_lease', {
        allocationId,
        expiresAt: Date.now() + DEADLINE_MS.idleStopLeaseMargin + 10_000,
      });
      state.storage.kv.put('workspace_compute_admission_check', Date.now());
      setComputeAdmission(instance, async () => ({
        ok: false,
        reason: 'managed_compute_not_paid',
      }));
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    let settled = false;
    const explicit = stopAnswer(stub).then(answer => {
      settled = true;
      return answer;
    });
    await new Promise(resolve => setTimeout(resolve, 500));
    // Alone, this Stop would answer processes_running for the live process; here it waits
    // for the lease stop and takes its answer, whatever its own arguments.
    expect(settled).toBe(false);
    expect(disk.verifyCalls).toBe(0);
    wrapper.send({ type: 'sandbox.process.exit', processId, signal: 'SIGKILL' });
    wrapper.heartbeat(false, false, []);
    await expect(explicit).resolves.toBe('ok');
    expect(disk.verifyCalls).toBe(1);
    wrapper.close();
  });

  const deleteRows: RefusalRow[] = [
    {
      first: 'no workspace record',
      second: 'another workspace',
      answer: 'fault: The sandbox has no workspace record',
      run: () => deleteAnswer(freshStub(), OTHER_WORKSPACE_ID, USER_ID),
    },
    {
      first: 'another workspace',
      second: 'another owner',
      answer: 'fault: The stored workspace does not match the deleted workspace',
      run: async () => {
        const { stub } = await adoptedStub();
        return deleteAnswer(stub, OTHER_WORKSPACE_ID, 'user-other');
      },
    },
    // Another owner before the tombstone is pinned by 'rejects a delete from another owner
    // before disabling the workspace', which also pins the idempotent repeat.
    {
      first: 'another owner',
      second: 'the idempotent repeat of a delete',
      answer: 'fault: Sandbox owner mismatch',
      run: async () => {
        const { stub } = await adoptedStub();
        await expect(deleteAnswer(stub, WORKSPACE_ID, USER_ID)).resolves.toBe('ok');
        return deleteAnswer(stub, WORKSPACE_ID, 'user-other');
      },
    },
  ];

  it.each(deleteRows)('delete: $first before $second', async ({ run, answer }) => {
    expectAnswer(await run(), answer);
  });
});

function deleteAnswer(stub: SandboxStub, workspaceId: string, kiloUserId: string) {
  return runInDurableObject(stub, instance =>
    answerOf(instance.deleteWorkspaceSandbox({ workspaceId, kiloUserId }).then(() => ({})))
  );
}

describe('retained workspace release', () => {
  const GENERATION = '11111111-2222-4333-8444-555555555555';
  const RETAINED_ALLOCATION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const SESSION = 'workspace_22222222-3333-4444-8555-666666666666';
  const KILO_SESSION = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
  const RELEASE_KEY = 'retained_workspace_release';

  type ReleaseRecord = {
    generation: string;
    allocationId: string;
    scheduledAt: number;
    dueAt: number;
    retryAt: number;
    startedAt?: number;
    attempts?: number;
    graceKind?: 'unattended' | 'interactive';
  };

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
      destroyResults?: Array<'destroyed' | 'retryable'>;
      interactiveGraceMs?: number;
    } = {}
  ) {
    const provider = fakeProvider();
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await installTestDoubles(stub, provider, {
      BYOC_RETAINED_DISK_IDLE_MS: String(graceMs),
      BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS: String(
        options.interactiveGraceMs ?? DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS
      ),
    });
    await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: options.contract ?? 'legacy_chat_workspace',
      origin: 'cloud-agent-web',
      spec: spec(),
    });
    const destroyed: string[] = [];
    const createCalls: ProviderCreateIntent[] = [];
    const create = provider.adapter.create.bind(provider.adapter);
    provider.adapter.create = async intent => {
      createCalls.push(intent);
      return create(intent);
    };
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
          return retained.phase === 'retained';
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
          if (disk.generation !== retained.generation) return 'refused' as const;
          if (disk.allocationId !== undefined) {
            if (retained.phase !== 'retained' && retained.phase !== 'destroying')
              return 'refused' as const;
            if (disk.allocationId !== retained.allocationId) return 'refused' as const;
          }
          retained.phase = 'destroying';
          destroyed.push(disk.generation);
          return results.shift() ?? ('destroyed' as const);
        },
      },
    });
    return { stub, provider, destroyed, createCalls, destroyCalls, retained, availableCalls };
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
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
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
    runInDurableObject(stub, (_instance, state) =>
      state.storage.kv.get<ReleaseRecord>(RELEASE_KEY)
    );

  it('releases the retained disk after the grace period and never before it', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(3_600_000);
    expect(scheduled.retryAt).toBe(scheduled.dueAt);
    expect(scheduled.startedAt).toBeUndefined();

    // The release obligation owns its deadline: run the earlier alarm and
    // assert it re-arms for the release, rather than any earlier timer.
    const armed = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(armed).not.toBeNull();
    if (armed! < scheduled.dueAt) {
      await alarmAt(stub, armed!);
      expect(
        await runInDurableObject(stub, async (_instance, state) => state.storage.getAlarm())
      ).toBe(scheduled.dueAt);
    } else {
      expect(armed).toBe(scheduled.dueAt);
    }

    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeDefined();

    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(await release(stub)).toBeUndefined();
    expect(await stub.getAllocationState()).toMatchObject({ kind: 'stopped' });
  });

  it('uses the interactive grace after the stop retired an interactive route', async () => {
    const interactiveGraceMs = 1_209_600_000;
    const { stub, provider, destroyed } = await adoptedRetained(600_000, { interactiveGraceMs });
    const { wrapper } = await prepareToReady(stub, provider);
    await runInDurableObject(stub, instance => {
      writeRoute(instance['db'], chatRoute('cloud-agent-web'));
    });
    // The stop path retires the route before the release is scheduled. The
    // workspace's persisted classification must survive that retirement.
    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    await runInDurableObject(stub, instance => {
      expect(instance['db'].select().from(routesTable).all()).toEqual([]);
    });
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await runInDurableObject(stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));

    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled).toMatchObject({ graceKind: 'interactive' });
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(interactiveGraceMs);
    expect(destroyed).toEqual([]);
  });

  /** The web chat registration a one-off interactive chat sends. */
  function webRegistration(sessionId: string, createdAt = 1) {
    return buildControlPlaneSessionRegistration(
      {
        metadataSchemaVersion: 2,
        identity: { sessionId, userId: USER_ID, createdOnPlatform: 'cloud-agent-web' },
        auth: { kiloSessionId: KILO_SESSION, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare-containers',
          worktreeId: WORKSPACE_ID,
          workspacePath: DIRECTORY,
        },
        lifecycle: { version: 1, timestamp: createdAt },
      },
      { provider: 'cloudflare-containers' }
    );
  }

  /** Starts one chat preparation and waits for its wrapper to report ready. */
  async function chatReady(
    stub: DurableObjectStub<SandboxControlV2>,
    provider: ReturnType<typeof fakeProvider>,
    input: ReturnType<typeof webRegistration>
  ) {
    const prepared = await stub.prepare(input);
    expect(prepared).toMatchObject({ state: 'preparing' });
    await waitFor(() => expect(provider.launchEnvs.length).toBeGreaterThan(0));
    const launch = provider.launchEnvs.at(-1)!;
    const credential = launch.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = launch.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');
    const wrapper = trackWrapper(await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential }));
    const hello = await wrapper.hello({
      wrapperId: `wr_${allocationId.slice(0, 8)}`,
      allocationId,
    });
    if (hello?.type !== 'welcome') throw new Error('hello refused');
    let frame = await wrapper.nextSkipping([
      'heartbeat_ack',
      'sandbox.process.credit',
      'session.credentials',
    ]);
    while (frame !== null && frame.type !== 'session.prepare') {
      frame = await wrapper.nextSkipping([
        'heartbeat_ack',
        'sandbox.process.credit',
        'session.credentials',
      ]);
    }
    if (frame?.type !== 'session.prepare')
      throw new Error(
        `expected session.prepare, got ${JSON.stringify(await stub.status({ sessionId: input.spec.sessionId }))}`
      );
    wrapper.send({ type: 'session.ready', sessionId: input.spec.sessionId });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: input.spec.sessionId })).view.state).toBe('ready')
    );
    return { wrapper, allocationId };
  }

  /** Schedules one interactive release and leaves it due for the first attempt. */
  async function scheduledInteractiveRelease(
    unattendedMs = 600_000,
    interactiveMs = 1_209_600_000
  ) {
    const setup = await adoptedRetained(unattendedMs, { interactiveGraceMs: interactiveMs });
    await runInDurableObject(setup.stub, instance => {
      const peer = createRuntimeProxyMintingPeer(instance.env, () => ({
        userId: USER_ID,
        kiloSessionId: KILO_SESSION,
      }));
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => peer(sessionId),
      });
    });
    const input = webRegistration(SESSION);
    const { wrapper } = await chatReady(setup.stub, setup.provider, input);
    // The release retires the chat route; the workspace keeps the interactive mark.
    await expect(setup.stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    wrapper.close();
    await waitFor(async () =>
      expect((await setup.stub.getAllocationState()).kind).toBe('disconnected')
    );
    await runInDurableObject(setup.stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await setup.stub.getAllocationState()).kind).toBe('stopped'));
    expect(await release(setup.stub)).toMatchObject({ graceKind: 'interactive' });
    await moveReleaseDue(setup.stub);
    return setup;
  }

  it('classifies a pre-existing interactive route before an automatic stop retires it', async () => {
    const unattendedMs = 600_000;
    const interactiveMs = 1_209_600_000;
    const { stub, provider, destroyed } = await adoptedRetained(unattendedMs, {
      interactiveGraceMs: interactiveMs,
    });
    const { wrapper } = await prepareToReady(stub, provider);
    // A route that existed before this deploy: written directly, so no mark.
    await runInDurableObject(stub, async instance => {
      writeRoute(instance['db'], chatRoute('cloud-agent-web'));
      expect(instance['owners'].teardown.interactive()).toBe(false);
    });
    // The normal idle/disconnect stop retires the route without a release call.
    wrapper.close();
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await runInDurableObject(stub, instance =>
      instance['platform'].enqueue(() =>
        instance['platform'].dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'sandbox_stopped',
        })
      )
    );
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));

    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).toBe(true);
    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled).toMatchObject({ graceKind: 'interactive' });
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(interactiveMs);

    // Past the unattended deadline the interactive disk is still retained.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(scheduled.scheduledAt + unattendedMs + 1);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      expect(destroyed).toEqual([]);
      expect(await release(stub)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('records one reset notice after a confirmed interactive release only', async () => {
    const interactiveMs = 1_209_600_000;
    const { stub, destroyed } = await scheduledInteractiveRelease(600_000, interactiveMs);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toEqual({ graceMs: interactiveMs });
    expect(await release(stub)).toBeUndefined();
  });

  it('records no reset notice for an unattended release', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(600_000);
    await prepareAndStop(stub, provider, 'webhook');
    await moveReleaseDue(stub);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toBeUndefined();
  });

  it('records no reset notice when the provider refuses the teardown', async () => {
    const { stub, retained, destroyed } = await scheduledInteractiveRelease();
    // A newer provider allocation reserved the disk after the release started.
    retained.allocationId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await runInDurableObject(stub, async (_instance, state) => {
      const record = state.storage.kv.get<Record<string, unknown>>(RELEASE_KEY);
      if (!record) throw new Error('expected a scheduled release');
      state.storage.kv.put(RELEASE_KEY, {
        ...record,
        retryAt: Date.now() - 1,
        startedAt: Date.now(),
      });
    });
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([]);
    expect(await release(stub)).toBeUndefined();
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toBeUndefined();
  });

  it('completes the first send on a fresh VM and reports the reset once', async () => {
    const interactiveMs = 1_209_600_000;
    const { stub, provider } = await scheduledInteractiveRelease(600_000, interactiveMs);
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );

    const notices: Array<{ sessionId: string; attemptId: string; detail: string }> = [];
    await runInDurableObject(stub, instance => {
      Reflect.set(
        instance['owners'].sessions,
        'recordWorkspaceReset',
        async (sessionId: string, attemptId: string, detail: string) => {
          notices.push({ sessionId, attemptId, detail });
          return true;
        }
      );
    });

    const input = webRegistration(SESSION);
    // The first interactive resume after the release starts a fresh VM.
    const launches = provider.launchEnvs.length;
    const prepared = await stub.prepare(input);
    expect(prepared).toMatchObject({ state: 'preparing' });
    const attemptId = prepared.state === 'preparing' ? prepared.attemptId : undefined;
    expect(notices).toContainEqual({
      sessionId: SESSION,
      attemptId,
      detail:
        'Your workspace files were reset because the workspace was not used for 14 days. This session started on a fresh VM.',
    });
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.resetMarker())
    ).toBeUndefined();

    const resumed = await chatReady(stub, provider, input);
    expect(provider.launchEnvs).toHaveLength(launches + 1);
    expect(resumed.allocationId).not.toBe(
      provider.launchEnvs[launches - 1]?.CONTROL_PLANE_ALLOCATION_ID
    );

    const delivered = await stub.deliver({
      sessionId: SESSION,
      messages: [
        {
          messageId: 'message-1',
          turn: { type: 'prompt', prompt: 'hello' },
          agent: { mode: 'code', model: 'test/model' },
        },
      ],
    });
    expect(delivered).toBe('sent');
    // The one send reaches the wrapper once, and the route stays ready.
    let promptFrames = 0;
    for (
      let frame = await resumed.wrapper.next();
      frame !== null;
      frame = await resumed.wrapper.next()
    ) {
      if (frame.type === 'session.prompt') {
        promptFrames += 1;
        expect(frame.sessionId).toBe(SESSION);
        break;
      }
    }
    expect(promptFrames).toBe(1);
    // A duplicate prompt would be the next frame; none arrives.
    const duplicate = await resumed.wrapper.nextSkipping(
      ['heartbeat_ack', 'sandbox.process.credit'],
      300
    );
    expect(duplicate?.type).not.toBe('session.prompt');
    expect((await stub.status({ sessionId: SESSION })).view).toMatchObject({ state: 'ready' });
  });

  it('keeps a no-route release from scheduling a disk release', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(600_000, {
      interactiveGraceMs: 1_209_600_000,
    });
    await prepareAndStop(stub, provider);
    // A workspace stopped before this deploy: no release record, no mark, and
    // no route for the release RPC to retire.
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.delete(RELEASE_KEY);
    });

    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(await release(stub)).toBeUndefined();
    expect(destroyed).toEqual([]);
  });

  it('keeps the interactive grace when a release retires one route and another interactive route remains', async () => {
    const interactiveMs = 1_209_600_000;
    const unattendedMs = 600_000;
    const { stub, provider, destroyed } = await adoptedRetained(unattendedMs, {
      interactiveGraceMs: interactiveMs,
    });
    await prepareAndStop(stub, provider);
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.delete(RELEASE_KEY);
    });
    // Pre-deploy routes with no mark: the released one is unattended, the
    // remaining one is interactive.
    const other = 'workspace_33333333-4444-4555-8666-777777777777';
    await runInDurableObject(stub, instance => {
      writeRoute(instance['db'], chatRoute('webhook'));
      const interactive = chatRoute('cloud-agent-web');
      writeRoute(instance['db'], {
        ...interactive,
        sessionId: other,
        spec: { ...interactive.spec, sessionId: other },
      });
    });
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).toBe(false);

    await expect(stub.release({ sessionId: SESSION })).resolves.toBeUndefined();
    expect(
      await runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).toBe(true);
    const scheduled = await release(stub);
    if (scheduled === undefined) throw new Error('expected a scheduled release');
    expect(scheduled).toMatchObject({ graceKind: 'interactive' });
    expect(scheduled.dueAt - scheduled.scheduledAt).toBe(interactiveMs);

    // Past the unattended deadline the disk is still retained.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(scheduled.scheduledAt + unattendedMs + 1);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      expect(destroyed).toEqual([]);
      expect(await release(stub)).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a legacy explicit lifetime that only the spec carries', async () => {
    const { stub, provider } = await adoptedRetained(600_000);
    // A legacy row: the column is null and the spec carries the lifetime.
    await runInDurableObject(stub, async (_instance, state) => {
      sandboxDb(state)
        .update(workspaceSpecTable)
        .set({
          idle_timeout_ms: null,
          spec_json: JSON.stringify({ ...spec(), idleTimeoutMs: 1_800_000 }),
        })
        .run();
    });
    await prepareAndStop(stub, provider);
    expect(await release(stub)).toBeUndefined();
    await runInDurableObject(stub, async instance => {
      expect(
        await retainedWorkspaceReleaseBlockerFor(
          instance['db'],
          await instance['owners'].allocation.read()
        )
      ).toBe('explicit_lifetime');
    });
  });

  it('blocks the release for a preparing route and a pending retained restore', async () => {
    const { stub, provider } = await adoptedRetained(0);
    await prepareToReady(stub, provider);
    await runInDurableObject(stub, async instance => {
      const stopped = { ...(await instance['owners'].allocation.read()), kind: 'stopped' as const };
      writeRoute(instance['db'], chatRoute('webhook', 'preparing'));
      expect(await retainedWorkspaceReleaseBlockerFor(instance['db'], stopped)).toBe(
        'preparing_route'
      );
      await scheduleRetainedWorkspaceRelease(
        instance['platform'],
        instance['db'],
        instance['owners'],
        stopped
      );
      expect(instance['owners'].teardown.release()).toBeUndefined();

      // A restore that has not reported success yet, as after a failed resume.
      const disk = readWorkspaceSnapshotAllocation(instance['db']);
      if (!disk) throw new Error('expected a tracked disk');
      writeWorkspaceSnapshotAllocation(instance['db'], {
        ...disk,
        prepared: undefined,
        restore: { sourceAllocationId: disk.allocationId, confirmed: true, retained: true },
      });
      writeRoute(instance['db'], chatRoute('webhook'));
      expect(await retainedWorkspaceReleaseBlockerFor(instance['db'], stopped)).toBe(
        'pending_restore'
      );
      await scheduleRetainedWorkspaceRelease(
        instance['platform'],
        instance['db'],
        instance['owners'],
        stopped
      );
      expect(instance['owners'].teardown.release()).toBeUndefined();
    });
    expect(await release(stub)).toBeUndefined();
  });

  it('reuses the retained disk when the workspace wakes before expiry', async () => {
    const { stub, provider, destroyed, createCalls, retained, availableCalls } =
      await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    expect(await release(stub)).toBeDefined();
    const checksBefore = availableCalls.length;
    const createsBefore = createCalls.length;
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    await waitFor(async () => expect(await release(stub)).toBeUndefined());

    // Provider-level reuse: the create consulted the retained disk and asked
    // for no snapshot; a cold start would not keep the same disk generation.
    await waitFor(() => expect(createCalls.length).toBe(createsBefore + 1));
    expect(availableCalls.length).toBeGreaterThan(checksBefore);
    expect(createCalls.at(-1)?.snapshot).toBeUndefined();
    expect(retained).toMatchObject({ generation: GENERATION, phase: 'retained' });
    expect(destroyed).toEqual([]);
  });

  it('does not destroy a disk a newer allocation has already reserved', async () => {
    const { stub, provider, destroyed, destroyCalls } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, async (instance, state) => {
      const current = await instance['owners'].allocation.read();
      seedAllocation(state, {
        ...current,
        kind: 'creating',
        allocationId: 'new-allocation-fixture',
      });
      const record = state.storage.kv.get<Record<string, unknown>>(RELEASE_KEY);
      if (!record) throw new Error('expected a scheduled release');
      state.storage.kv.put(RELEASE_KEY, { ...record, retryAt: Date.now() - 1 });
    });
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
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
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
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
      await scheduleRetainedWorkspaceRelease(
        instance['platform'],
        instance['db'],
        instance['owners'],
        await instance['owners'].allocation.read()
      );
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
        workspaceDiskCanRestore(
          instance['platform'],
          instance['db'],
          instance['owners'],
          readWorkspaceSpec(instance['db'])!
        )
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
    const first = await stub.prepare({ spec, credentials });
    const second = await stub.prepare({ spec, credentials });
    expect(first).toMatchObject({ state: 'failed', reason: 'disk_recovery_pending' });
    expect(second).toMatchObject({ state: 'failed', reason: 'disk_recovery_pending' });
    // Each refusal gets its own attempt id, so recovery cannot read the second
    // refusal as the first failure and leave the new message queued.
    const firstId = first.state === 'failed' ? first.attemptId : null;
    const secondId = second.state === 'failed' ? second.attemptId : null;
    expect(firstId).not.toBe(spec.attemptId);
    expect(secondId).not.toBe(firstId);
    // The refused attach still records the interactive origin for the grace.
    await expect(
      runInDurableObject(stub, instance => instance['owners'].teardown.interactive())
    ).resolves.toBe(true);
  });

  it('keeps a started release through a wake and finishes it from the alarm', async () => {
    const { stub, provider, destroyed, destroyCalls, availableCalls } = await adoptedRetained(0, {
      destroyResults: ['retryable', 'destroyed'],
    });
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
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
    await installTestDoubles(stub, provider, { BYOC_RETAINED_DISK_IDLE_MS: '0' });
    await moveReleaseDue(stub);
    await runDurableObjectAlarm(stub);
    await waitFor(async () => expect(await release(stub)).toBeUndefined());
    expect(destroyed).toEqual([GENERATION, GENERATION]);
    expect(destroyCalls).toHaveLength(2);
    expect((await stub.getAllocationState()).kind).toBe('stopped');
  });

  it('advances the retry backoff across a restart and stays idempotent', async () => {
    const { stub, provider, destroyed } = await adoptedRetained(0, {
      destroyResults: ['retryable', 'retryable', 'destroyed'],
    });
    await prepareAndStop(stub, provider, 'webhook');
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    const first = await release(stub);
    expect(first).toMatchObject({ attempts: 1, startedAt: expect.any(Number) });
    // The first retry is 15 s out; the exact delta depends on when the claim ran.
    expect(first!.retryAt - Date.now()).toBeGreaterThan(14_000);
    expect(first!.retryAt - Date.now()).toBeLessThanOrEqual(15_000);
    expect(destroyed).toEqual([GENERATION]);

    await evictDurableObject(stub);
    await installTestDoubles(stub, provider, { BYOC_RETAINED_DISK_IDLE_MS: '0' });
    // Before the persisted deadline, a pass is a no-op: the backoff survived the restart.
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([GENERATION]);
    expect(await release(stub)).toMatchObject({ attempts: 1, retryAt: first!.retryAt });

    // At the persisted deadline the second attempt runs and doubles the backoff.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(first!.retryAt);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      const second = await release(stub);
      expect(second).toMatchObject({ attempts: 2, startedAt: first!.startedAt });
      expect(second!.retryAt - first!.retryAt).toBe(30_000);
      expect(destroyed).toEqual([GENERATION, GENERATION]);

      vi.setSystemTime(second!.retryAt);
      await runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      );
      expect(destroyed).toEqual([GENERATION, GENERATION, GENERATION]);
      expect(await release(stub)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('advances the backoff when a provider read throws', async () => {
    const { stub, provider } = await adoptedRetained(3_600_000);
    await prepareAndStop(stub, provider);
    provider.adapter.retainedWorkspace!.target = async () => {
      throw new Error('provider read failed');
    };
    await moveReleaseDue(stub);
    await expect(
      runInDurableObject(stub, instance =>
        reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
      )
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
        await retainedWorkspaceReleaseBlockerFor(
          instance['db'],
          await instance['owners'].allocation.read()
        )
      ).toBe('sandbox_v1_workspace');
    });
    await runInDurableObject(stub, instance =>
      reconcileRetainedWorkspaceRelease(instance['platform'], instance['db'], instance['owners'])
    );
    expect(destroyed).toEqual([]);
  });
});
