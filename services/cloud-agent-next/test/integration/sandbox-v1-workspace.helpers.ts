import { ContainerUsageAdmissionError } from '@kilocode/container-usage';
import { env, reset, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { afterEach, expect, vi } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  markWorkspaceDeleted,
  type WorkspaceSpecPayload,
} from '../../src/control-plane/sandbox/workspace-spec.js';
import { workspaceDirectory } from '../../src/control-plane/sandbox/workspace-placement.js';
import { readWorkspaceSnapshotAllocation } from '../../src/control-plane/sandbox/workspace-snapshot.js';
import {
  ProviderCreationError,
  type ProviderAdapter,
  type ProviderCreateIntent,
  type ProviderLaunchOptions,
} from '../../src/sandbox-control/provider.js';
import { workspaceSpec as workspaceSpecTable } from '../../src/control-plane/sandbox/sqlite-schema.js';
import {
  createFakeCredentialBroker,
  FAKE_DOWNLOADED_RUNTIME_ENV,
  FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
  installFakeSandboxEnv,
} from './helpers/fake-credentials.js';
import { FakeWrapper, type FakeWrapperHelloInput } from './helpers/fake-wrapper.js';
import { createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { waitFor } from './wait-for.js';
import { chatMetadata } from '../../src/v1/chats.js';
import type {
  SandboxPrepareCredentials,
  SandboxPrepareSpec,
} from '../../src/shared/control-plane-protocol.js';
import { holdQueue, sandboxDb, seedAllocation, startQueued } from './helpers/sandbox-control.js';
import { installFakeProvider, setComputeAdmission } from './helpers/sandbox-seams.js';

export const SANDBOX_ID = 'sbx__sandbox_v1_spec';
export const WORKSPACE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
export const USER_ID = 'user-test';
export const DIRECTORY = `/workspace/${USER_ID}/worktrees/${WORKSPACE_ID}`;
const ISOLATED_ORG_ID = '22222222-2222-4222-8222-222222222222';
export const isolatedRepositoryWorkspace = {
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

/**
 * The suite runs outside the package tsconfig, so oxlint's type service cannot
 * resolve Cloudflare's `DurableObjectStub` RPC mapping. The RPC stub exposes
 * the DO's own promise-returning methods, so model it directly.
 */
export type SandboxControlStub = SandboxControlV2;
type SandboxControlNamespace = {
  getByName(name: string): SandboxControlStub;
};
export const sandboxNamespace = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace })
  .SANDBOX_CONTROL;

function runInSandbox<T>(
  stub: SandboxControlStub,
  callback: (instance: SandboxControlV2, state: DurableObjectState) => T | Promise<T>
): Promise<T> {
  return runInDurableObject<SandboxControlV2, T>(stub as unknown as DurableObjectStub, callback);
}

/** Wrapper sockets this test opened; the reset closes them before storage. */
const openWrappers = new Set<FakeWrapper>();

export function trackWrapper(wrapper: FakeWrapper): FakeWrapper {
  openWrappers.add(wrapper);
  return wrapper;
}

export function spec(overrides: Partial<WorkspaceSpecPayload> = {}): WorkspaceSpecPayload {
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

export function fakeProvider(): {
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
    },
  };
}

export function kilo2ReleaseDescriptor(): string {
  const descriptor = JSON.parse(FAKE_DOWNLOADED_RUNTIME_ENV.RUNTIME_RELEASE_DESCRIPTOR) as {
    cliExecutable: string;
    inventory: Array<[string, string, number, number, string]>;
  };
  descriptor.cliExecutable = 'package/bin/kilo2';
  descriptor.inventory[0] = ['cli', 'package/bin/kilo2', 0o755, 1, 'a'.repeat(64)];
  return JSON.stringify(descriptor);
}

export const prepareSpec = {
  workspaceId: WORKSPACE_ID,
  sessionId: `workspace_${WORKSPACE_ID.slice('worktree_'.length)}`,
  directory: DIRECTORY,
  rootAlias: '/workspace' as const,
  mode: 'blank' as const,
  specRevision: 1,
  attemptId: 'attempt-1',
};

export const admitted = async () => ({ ok: true }) as const;

/** The preparation's session, typed as the credentials schema has it. */
export const preparationSession = prepareSpec.sessionId as SandboxPrepareCredentials['sessionId'];

/** The preparation of a two-repository environment under `/workspace`. */
export function environmentPreparation() {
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
export function environmentCredentials() {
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
export const multiRepositoryEnvironment = {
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
export async function installTestDoubles(
  stub: SandboxControlStub,
  provider: ReturnType<typeof fakeProvider>,
  testEnv: Record<string, unknown> = {}
) {
  await runInSandbox(stub, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: kilo2ReleaseDescriptor(),
      ...testEnv,
    });
    installFakeProvider(instance, provider.adapter);
    setComputeAdmission(instance, admitted);
  });
}

export async function adoptedStub(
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

export async function connect(
  provider: { launchEnvs: Record<string, string>[] },
  extraLaunches = 0
) {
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

export async function prepareToReady(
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

export const ec2Placement = {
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
export function retainDisk(provider: ReturnType<typeof fakeProvider>) {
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
export async function readyEc2Workspace(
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
    runInSandbox(stub, async (_instance, state) => {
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
export async function stoppedEc2Workspace(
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

export async function step<T>(name: string, promise: Promise<T>, timeoutMs = 5_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`step timed out: ${name}`)), timeoutMs)
    ),
  ]);
}

/*
 * Refusal order is public API: a request that trips two checks gets the first one's answer. Each
 * row arranges state that trips two adjacent checks of one operation and expects the first. An
 * answer reads `code: message` for a coded refusal, `fault: message` for an error the RPC throws
 * (a 500 at the route), and `ok` when nothing refused.
 */

export const OTHER_WORKSPACE_ID = 'worktree_22222222-2222-4222-8222-222222222222';
export const OTHER_SESSION = 'workspace_22222222-2222-4222-8222-222222222222';
const AWS_INSTALLATION = '66666666-6666-4666-8666-666666666666';

export const preparation = prepareSpec as SandboxPrepareSpec;
export const repositoryWorkspace = {
  mode: 'repository',
  repositories: [{ fullName: 'o/r' }],
} satisfies Partial<WorkspaceSpecPayload>;
export const repositoryPreparation: SandboxPrepareSpec = {
  ...preparation,
  mode: 'repository',
  git: { url: 'https://github.com/o/r' },
};
/** Network-secret credentials: the only part of a caller's credentials that keeps a grant. */
export const secretCredentials: SandboxPrepareCredentials = {
  sessionId: preparationSession,
  networkSecrets: {},
};

/** A network secret stored in the EC2 stack, which only an EC2 workspace accepts. */
export function awsSecret(host: string) {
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

export type RefusalRow = {
  first: string;
  second: string;
  answer: string | RegExp;
  run: () => Promise<string>;
};

/**
 * The answer as one string: `ok`, a coded refusal with whether the client may retry it
 * (`code (retryable): message` or `code (final): message`), or a thrown fault.
 */
export async function answerOf(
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

export function expectAnswer(actual: string, answer: string | RegExp) {
  if (typeof answer === 'string') expect(actual).toBe(answer);
  else expect(actual).toMatch(answer);
}

type SandboxStub = ReturnType<SandboxControlNamespace['getByName']>;

export function prepareAnswer(
  stub: SandboxStub,
  spec: SandboxPrepareSpec,
  credentials?: SandboxPrepareCredentials
): Promise<string> {
  return runInSandbox(stub, instance =>
    answerOf(
      instance.prepareV1WorkspaceSandbox({
        spec,
        ...(credentials === undefined ? {} : { credentials }),
      })
    )
  );
}

export function wakeAnswer(
  stub: SandboxStub,
  input: Parameters<SandboxControlV2['wakeWorkspaceSandbox']>[0] = {}
): Promise<string> {
  return runInSandbox(stub, instance => answerOf(instance.wakeWorkspaceSandbox(input)));
}

export function stopAnswer(stub: SandboxStub): Promise<string> {
  return runInSandbox(stub, instance => answerOf(instance.stopWorkspaceSandbox()));
}

/** A blank sandbox the test never adopted a workspace on. */
export function freshStub(): SandboxStub {
  return sandboxNamespace.getByName(SANDBOX_ID);
}

/** Installs a minting runtime-proxy session peer for one chat session. */
export async function installMintingSessionPeer(
  stub: SandboxStub,
  kiloSessionId: string
): Promise<void> {
  await runInSandbox(stub, instance => {
    const peer = createRuntimeProxyMintingPeer(instance.env, () => ({
      userId: USER_ID,
      kiloSessionId,
    }));
    Object.assign(instance, {
      sessionPeerFor: (_ownerId: string, sessionId: string) => peer(sessionId),
    });
  });
}

type WorkspaceChatMetadataInput = Pick<
  Parameters<typeof chatMetadata>[0],
  'spec' | 'kiloSessionId' | 'environment' | 'profile'
> & { gitUrl: string | null; gitBranch: string | null };

/** Builds the standard chat metadata for one workspace attachment test. */
export function workspaceChatMetadata(input: WorkspaceChatMetadataInput) {
  const sandboxId = 'ses-0123456789abcdef';
  return chatMetadata({
    auth: { principal: { userId: USER_ID, orgId: null } } as never,
    handle: {
      row: {
        worktreeId: WORKSPACE_ID,
        userId: USER_ID,
        orgId: null,
        runtimeLocations: [],
        gitUrl: input.gitUrl,
        gitBranch: input.gitBranch,
        deletionStartedAt: null,
        deletionCompletedAt: null,
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
      control: {} as never,
      status: 'running',
      sandboxId,
      runtime: null,
      summaryUnavailable: false,
    },
    spec: input.spec,
    cloudAgentSessionId: 'workspace_55555555-5555-4555-8555-555555555555',
    kiloSessionId: input.kiloSessionId,
    runtimeAuth: { kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
    model: 'kilo/test',
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    ...(input.profile === undefined ? {} : { profile: input.profile }),
  });
}

/** A prepared workspace on the default (ephemeral) provider, stopped, with no wrapper. */
export async function stoppedWorkspace(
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
export async function seedUnconfirmedStop(stub: SandboxStub): Promise<void> {
  await runInSandbox(stub, async (instance, state) => {
    const current = await instance.getAllocationState();
    expect(current.kind).toBe('stopped');
    seedAllocation(state, { ...current, unconfirmedProviderRef: 'mem_unconfirmed' });
  });
}

export function seedDeleted(stub: SandboxStub): Promise<void> {
  return runInSandbox(stub, (_instance, state) => {
    markWorkspaceDeleted(sandboxDb(state));
  });
}

/** Moves the stored spec to a newer revision, as a re-adopted placement does. */
export function bumpSpecRevision(state: DurableObjectState): void {
  sandboxDb(state).update(workspaceSpecTable).set({ spec_revision: 2 }).run();
}

/** Rewrites the stored provider binding to the retired Cloudflare one, which the placement refuses. */
export function retireProviderBinding(state: DurableObjectState): void {
  const db = sandboxDb(state);
  const row = db.select().from(workspaceSpecTable).get();
  if (row === undefined) throw new Error('The sandbox has no workspace record');
  const spec = JSON.parse(row.spec_json) as Record<string, unknown>;
  db.update(workspaceSpecTable)
    .set({ spec_json: JSON.stringify({ ...spec, providerBinding: { kind: 'cloudflare' } }) })
    .where(eq(workspaceSpecTable.workspace_id, row.workspace_id))
    .run();
}

/**
 * Runs `call` with the serial queue held: its checks before the queue run at once, and its queued
 * checks run after `meanwhile` changed the state. Work `meanwhile` queues runs after the call's.
 */
export function whileQueued(
  stub: SandboxStub,
  provider: ReturnType<typeof fakeProvider>,
  call: (instance: SandboxControlV2) => Promise<string>,
  meanwhile: (instance: SandboxControlV2, state: DurableObjectState) => Promise<void> | void
): Promise<string> {
  return runInSandbox(stub, async (instance, state) => {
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
export function denyComputeOnce(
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
export function computeCheckRuns(
  stub: SandboxStub,
  meanwhile: (
    instance: SandboxControlV2,
    state: DurableObjectState
  ) =>
    | Awaited<ReturnType<SandboxControlV2['computeAdmissionFor']>>
    | Promise<Awaited<ReturnType<SandboxControlV2['computeAdmissionFor']>>>
): Promise<void> {
  return runInSandbox(stub, (instance, state) => {
    let first = true;
    setComputeAdmission(instance, async () => {
      if (!first) return { ok: true };
      first = false;
      return meanwhile(instance, state);
    });
  });
}

/** Makes the provider refuse a start because the account holds its maximum containers. */
export function refuseQuota(provider: ReturnType<typeof fakeProvider>): void {
  provider.adapter.admitStart = async () => {
    throw new ContainerUsageAdmissionError('container_limit_reached', 'Quota exceeded');
  };
}

/** Starts an explicit Stop from inside a queued task and lets it set its in-flight fence. */
export async function stopMeanwhile(instance: SandboxControlV2): Promise<void> {
  void instance.stopWorkspaceSandbox();
  await new Promise(resolve => setTimeout(resolve, 0));
}

/** A connected EC2 workspace whose provider pin carries the hosts of `api.example.com`'s secret. */
export async function runningEc2WithSecretHost() {
  const { stub, provider } = await adoptedStub(ec2Placement);
  const { wrapper } = await prepareToReady(stub, provider, 'wr_ec2_secret', false, prepareSpec, {
    sessionId: preparationSession,
    networkSecrets: awsSecret('api.example.com'),
  });
  return { stub, provider, wrapper };
}

export function deleteAnswer(stub: SandboxStub, workspaceId: string, kiloUserId: string) {
  return runInSandbox(stub, instance =>
    answerOf(instance.deleteWorkspaceSandbox({ workspaceId, kiloUserId }).then(() => ({})))
  );
}
