import { createHash } from 'node:crypto';
import { env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  initialAllocationState,
  type AllocationState,
} from '../../src/control-plane/sandbox/allocation.js';
import {
  adoptWorkspaceSpec,
  type WorkspaceSpecPayload,
} from '../../src/control-plane/sandbox/workspace-spec.js';
import { readRoute, writeRoute, type RouteRecord } from '../../src/control-plane/sandbox/routes.js';
import {
  readWorkspaceSnapshotAllocation,
  writeWorkspaceSnapshotAllocation,
} from '../../src/control-plane/sandbox/workspace-snapshot.js';
import type { StoredProviderPin } from '../../src/control-plane/sandbox/provider-adapters.js';
import type {
  ProviderAdapter,
  RetainedWorkspaceInstallationCheck,
  RetainedWorkspaceTarget,
  RetainedWorkspaceTeardown,
} from '../../src/sandbox-control/provider.js';
import { logger } from '../../src/logger.js';
import { createFakeCredentialBroker, installFakeSandboxEnv } from './helpers/fake-credentials.js';
import { alarmAt, restart, seedAllocation } from './helpers/sandbox-control.js';
import { installFakeProvider } from './helpers/sandbox-seams.js';
import { waitFor } from './wait-for.js';

const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const KILO_SESSION = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const GENERATION = '22222222-2222-4222-8222-222222222222';
const ALLOCATION = '33333333-3333-4333-8333-333333333333';
const INSTALLATION = '44444444-4444-4444-8444-444444444444';
const CREDENTIAL_ID = '55555555-5555-4555-8555-555555555555';
const USER_ID = 'user-1';
const WORKSPACE_ID = 'worktree_66666666-6666-4666-8666-666666666666';
const SANDBOX_ID = `ses-${createHash('sha256').update(SESSION_ID).digest('hex').slice(0, 48)}`;
const CANDIDATE = {
  sandboxId: SANDBOX_ID,
  sessionId: SESSION_ID,
  generation: GENERATION,
  allocationId: ALLOCATION,
};

type SandboxNamespace = DurableObjectNamespace<SandboxControlV2>;
const sandboxNamespace = (env as unknown as { SANDBOX_CONTROL: SandboxNamespace }).SANDBOX_CONTROL;

type ProviderOptions = {
  target?: RetainedWorkspaceTarget | undefined;
  targetError?: boolean;
  installationChecks?: RetainedWorkspaceInstallationCheck[];
  installationError?: boolean;
  destroyResults?: Array<'destroyed' | 'accepted' | 'refused' | 'retryable'>;
  gateDestroy?: Promise<void>;
  onDestroyStarted?: () => void;
};

function fakeProvider(options: ProviderOptions = {}) {
  const target =
    'target' in options
      ? options.target
      : {
          generation: GENERATION,
          allocationId: ALLOCATION,
          createdForAllocation: ALLOCATION,
          retained: true,
          installation: INSTALLATION,
        };
  const destroyCalls: RetainedWorkspaceTeardown[] = [];
  const verifyCalls: Array<RetainedWorkspaceTeardown & { installation: string }> = [];
  let targetCalls = 0;
  const checks = [...(options.installationChecks ?? [])];
  const results = [...(options.destroyResults ?? [])];
  const provider: ProviderAdapter = {
    async ensureBillingAdmission() {},
    async create() {
      return { providerRef: 'mem_ref' };
    },
    async launch() {
      return { startSource: 'image' };
    },
    async observe() {
      return { status: 'terminal' };
    },
    async stop() {
      return 'terminal';
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
    retainedWorkspace: {
      available: async () => target?.retained === true,
      target: async () => {
        targetCalls += 1;
        if (options.targetError) throw new Error('target read failed');
        return target === undefined ? undefined : { ...target };
      },
      verifyInstallation: async disk => {
        verifyCalls.push(disk);
        if (options.installationError) throw new Error('installation read failed');
        return checks.shift() ?? 'verified';
      },
      verifyCurrentDisk: async () => true,
      destroy: async disk => {
        destroyCalls.push(disk);
        options.onDestroyStarted?.();
        if (options.gateDestroy) await options.gateDestroy;
        return results.shift() ?? 'destroyed';
      },
    },
  };
  return { provider, destroyCalls, verifyCalls, targetCalls: () => targetCalls, target };
}

function awsPin(): StoredProviderPin {
  return {
    provider: 'aws-ec2',
    allocationName: SANDBOX_ID,
    configuration: { provider: 'aws-ec2' },
    locator: null,
    billing: null,
    containment: null,
    byoc: { userId: USER_ID, credentialId: CREDENTIAL_ID },
  };
}

function evidence(
  value:
    | { kind: 'eligible'; session: { userId: string; orgId: string | null; kiloSessionId: string } }
    | {
        kind: 'blocked';
        blocker: 'interactive_workspace' | 'review_evidence_unknown' | 'review_not_terminal';
      }
    | 'throw' = {
    kind: 'eligible',
    session: { userId: USER_ID, orgId: null, kiloSessionId: KILO_SESSION },
  }
) {
  if (value === 'throw') return async () => Promise.reject(new Error('database unavailable'));
  return async () => value;
}

function route(origin = 'code-review'): RouteRecord {
  return {
    sessionId: SESSION_ID,
    spec: {
      sessionId: SESSION_ID,
      kiloSessionId: KILO_SESSION,
      directory: '/workspace/user-1/workspaces/workspace',
      attemptId: 'attempt-1',
    },
    grant: null,
    credentialSource: {
      userId: USER_ID,
      kiloSessionId: KILO_SESSION,
      runtimeCredentialKind: 'uts-inference',
      createdOnPlatform: origin,
      scopeId: SESSION_ID,
    },
    environment: null,
    state: 'failed',
    attemptId: 'attempt-1',
    attemptDeadlineAt: 0,
    reason: 'sandbox_lost',
  };
}

function workspaceSpec(overrides: Partial<WorkspaceSpecPayload> = {}): WorkspaceSpecPayload {
  return {
    mode: 'blank',
    directory: '/workspace/user-1/workspaces/workspace',
    owner: { userId: USER_ID, orgId: null },
    provider: 'aws-ec2',
    providerBinding: null,
    allocation: 'aws-ec2-8g',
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

async function setup(
  options: ProviderOptions & {
    evidenceValue?: Parameters<typeof evidence>[0];
    allocation?: Partial<AllocationState>;
    withWorkspace?: {
      contract: 'sandbox_v1' | 'legacy_chat_workspace';
      spec?: Partial<WorkspaceSpecPayload>;
    };
    withPendingRestore?: boolean;
  } = {}
) {
  const stub = sandboxNamespace.getByName(SANDBOX_ID);
  const fake = fakeProvider(options);
  await runInDurableObject(stub, async (instance, state) => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, createFakeCredentialBroker());
    instance.retainedDiskBackfillEvidence = evidence(options.evidenceValue);
    await instance['owners'].sessions.claimOwner(USER_ID);
    seedAllocation(state, { ...initialAllocationState(), kind: 'stopped', ...options.allocation });
    await instance['owners'].provider.bind(awsPin(), fake.provider);
    writeRoute(instance['db'], route());
    if (options.withWorkspace !== undefined) {
      adoptWorkspaceSpec(instance['db'], {
        workspaceId: WORKSPACE_ID,
        contract: options.withWorkspace.contract,
        origin: null,
        spec: workspaceSpec(options.withWorkspace.spec),
      });
    }
    if (options.withPendingRestore) {
      writeWorkspaceSnapshotAllocation(instance['db'], {
        allocationId: ALLOCATION,
        runtimeIdentity: '{"mode":"preinstalled","image":"all-in-one"}',
        owner: {
          sandboxId: SANDBOX_ID,
          workspaceId: WORKSPACE_ID,
          directory: '/workspace/user-1/workspaces/workspace',
          userId: USER_ID,
        },
        invalidationGeneration: 0,
        lastMutationAt: 0,
        restore: { sourceAllocationId: ALLOCATION, confirmed: true, retained: true },
      });
    }
  });
  return { stub, ...fake };
}

const releaseRecord = (stub: DurableObjectStub<SandboxControlV2>) =>
  runInDurableObject(stub, (_instance, state) =>
    state.storage.kv.get<Record<string, unknown>>('retained_workspace_release')
  );

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('operator retained-disk backfill through the Sandbox DO', () => {
  it('dry-runs the exact retained disk and writes nothing', async () => {
    const { stub, destroyCalls, verifyCalls, target } = await setup();
    const result = await stub.backfillRetainedWorkspace({
      mode: 'dry-run',
      candidate: CANDIDATE,
    });
    expect(result).toEqual({
      decision: 'eligible',
      disk: {
        generation: GENERATION,
        allocationId: ALLOCATION,
        installation: INSTALLATION,
        retained: true,
        generationMatches: true,
        allocationMatches: true,
        createdForAllocationMatches: true,
        installationCheck: 'verified',
      },
    });
    expect(verifyCalls).toEqual([
      { generation: GENERATION, allocationId: ALLOCATION, installation: INSTALLATION },
    ]);
    expect(destroyCalls).toEqual([]);
    expect(target).toMatchObject({ retained: true });
    expect(await releaseRecord(stub)).toBeUndefined();
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.kv.get('retained_workspace_deletion')
      )
    ).toBeUndefined();
  });

  it('applies through the release record and preserves routes and snapshot records', async () => {
    const { stub, destroyCalls } = await setup();
    const result = await stub.backfillRetainedWorkspace({ mode: 'apply', candidate: CANDIDATE });
    expect(result).toMatchObject({ decision: 'destroyed' });
    expect(destroyCalls).toEqual([
      { generation: GENERATION, allocationId: ALLOCATION, installation: INSTALLATION },
    ]);
    expect(await releaseRecord(stub)).toBeUndefined();
    await runInDurableObject(stub, async instance => {
      expect(await readRoute(instance['db'], SESSION_ID)).toMatchObject({
        sessionId: SESSION_ID,
        state: 'failed',
      });
    });
  });

  it('preserves a failed workspace snapshot allocation while deleting the disk', async () => {
    const { stub } = await setup();
    await runInDurableObject(stub, instance => {
      writeWorkspaceSnapshotAllocation(instance['db'], {
        allocationId: ALLOCATION,
        runtimeIdentity: '{"mode":"preinstalled","image":"all-in-one"}',
        owner: {
          sandboxId: SANDBOX_ID,
          workspaceId: WORKSPACE_ID,
          directory: '/workspace/user-1/workspaces/workspace',
          userId: USER_ID,
        },
        invalidationGeneration: 0,
        lastMutationAt: 0,
        prepared: true,
        restore: { sourceAllocationId: ALLOCATION, confirmed: true, retained: true },
      });
    });
    await expect(
      stub.backfillRetainedWorkspace({ mode: 'apply', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'destroyed' });
    await runInDurableObject(stub, instance => {
      expect(readWorkspaceSnapshotAllocation(instance['db'])).toMatchObject({
        allocationId: ALLOCATION,
        owner: { workspaceId: WORKSPACE_ID },
        prepared: true,
      });
    });
  });

  const cases: Array<{
    name: string;
    options?: Parameters<typeof setup>[0];
    markInteractive?: boolean;
    routeOrigin?: string;
    blocker: string;
  }> = [
    { name: 'interactive mark', markInteractive: true, blocker: 'interactive_workspace' },
    {
      name: 'interactive route',
      routeOrigin: 'cloud-agent-web',
      blocker: 'interactive_workspace',
    },
    {
      name: 'running evidence',
      options: { evidenceValue: { kind: 'blocked', blocker: 'review_not_terminal' } },
      blocker: 'review_not_terminal',
    },
    {
      name: 'unknown evidence',
      options: { evidenceValue: { kind: 'blocked', blocker: 'review_evidence_unknown' } },
      blocker: 'review_evidence_unknown',
    },
    {
      name: 'evidence unavailable',
      options: { evidenceValue: 'throw' },
      blocker: 'evidence_unavailable',
    },
    {
      name: 'allocation active',
      options: { allocation: { kind: 'connected' } },
      blocker: 'allocation_not_stopped',
    },
    {
      name: 'owner mismatch',
      options: {
        evidenceValue: {
          kind: 'eligible',
          session: { userId: 'user-2', orgId: null, kiloSessionId: KILO_SESSION },
        },
      },
      blocker: 'owner_mismatch',
    },
    {
      name: 'target unavailable',
      options: { targetError: true },
      blocker: 'provider_unavailable',
    },
    { name: 'target missing', options: { target: undefined }, blocker: 'disk_missing' },
    {
      name: 'generation drift',
      options: {
        target: {
          generation: '77777777-7777-4777-8777-777777777777',
          allocationId: ALLOCATION,
          createdForAllocation: ALLOCATION,
          retained: true,
          installation: INSTALLATION,
        },
      },
      blocker: 'generation_mismatch',
    },
    {
      name: 'resumed allocation',
      options: {
        target: {
          generation: GENERATION,
          allocationId: '77777777-7777-4777-8777-777777777777',
          createdForAllocation: ALLOCATION,
          retained: true,
          installation: INSTALLATION,
        },
      },
      blocker: 'resumed_workspace',
    },
    {
      name: 'previously resumed generation named by latest allocation',
      options: {
        target: {
          generation: GENERATION,
          allocationId: ALLOCATION,
          createdForAllocation: '77777777-7777-4777-8777-777777777777',
          retained: true,
          installation: INSTALLATION,
        },
      },
      blocker: 'resumed_workspace',
    },
    {
      name: 'not retained',
      options: {
        target: {
          generation: GENERATION,
          allocationId: ALLOCATION,
          createdForAllocation: ALLOCATION,
          retained: false,
          installation: INSTALLATION,
        },
      },
      blocker: 'disk_not_retained',
    },
  ];

  it.each(cases)('skips $name without a provider destroy', async testCase => {
    const { stub, destroyCalls } = await setup(testCase.options ?? {});
    if (testCase.markInteractive) {
      await runInDurableObject(stub, instance => instance['owners'].teardown.markInteractive());
    }
    if (testCase.routeOrigin !== undefined) {
      await runInDurableObject(stub, instance => {
        writeRoute(instance['db'], route(testCase.routeOrigin));
      });
    }
    const result = await stub.backfillRetainedWorkspace({
      mode: 'dry-run',
      candidate: CANDIDATE,
    });
    expect(result).toMatchObject({ decision: 'skipped', blocker: testCase.blocker });
    expect(destroyCalls).toEqual([]);
    expect(await releaseRecord(stub)).toBeUndefined();
  });

  it('skips a sandbox v1 workspace', async () => {
    const { stub, destroyCalls } = await setup({
      withWorkspace: { contract: 'sandbox_v1' },
    });
    await expect(
      stub.backfillRetainedWorkspace({ mode: 'dry-run', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'skipped', blocker: 'sandbox_v1_workspace' });
    expect(destroyCalls).toEqual([]);
  });

  it('skips an explicit-lifetime workspace', async () => {
    const { stub, destroyCalls } = await setup({
      withWorkspace: {
        contract: 'legacy_chat_workspace',
        spec: { idleTimeoutMs: 1_800_000 },
      },
    });
    await expect(
      stub.backfillRetainedWorkspace({ mode: 'dry-run', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'skipped', blocker: 'explicit_lifetime' });
    expect(destroyCalls).toEqual([]);
  });

  it('skips a pending retained restore', async () => {
    const { stub, destroyCalls } = await setup({ withPendingRestore: true });
    await expect(
      stub.backfillRetainedWorkspace({ mode: 'dry-run', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'skipped', blocker: 'pending_restore' });
    expect(destroyCalls).toEqual([]);
  });

  it('skips an installation mismatch before destroy', async () => {
    const mismatch = await setup({ installationChecks: ['mismatch'] });
    await expect(
      mismatch.stub.backfillRetainedWorkspace({ mode: 'apply', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'skipped', blocker: 'aws_installation_mismatch' });
    expect(mismatch.destroyCalls).toEqual([]);
  });

  it('skips an unavailable installation check before destroy', async () => {
    const unavailable = await setup({ installationChecks: ['unavailable'] });
    await expect(
      unavailable.stub.backfillRetainedWorkspace({ mode: 'apply', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'skipped', blocker: 'aws_installation_unavailable' });
    expect(unavailable.destroyCalls).toEqual([]);
  });

  it('reports the same blocker on dry run and apply without destroying a skipped candidate', async () => {
    const { stub, destroyCalls } = await setup({
      evidenceValue: { kind: 'blocked', blocker: 'review_not_terminal' },
    });
    const dryRun = await stub.backfillRetainedWorkspace({
      mode: 'dry-run',
      candidate: CANDIDATE,
    });
    const apply = await stub.backfillRetainedWorkspace({ mode: 'apply', candidate: CANDIDATE });
    expect(dryRun).toMatchObject({ decision: 'skipped', blocker: 'review_not_terminal' });
    expect(apply).toEqual(dryRun);
    expect(destroyCalls).toEqual([]);
  });

  it('skips a workspace already owned by a scheduled or started release', async () => {
    const { stub, destroyCalls } = await setup();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put('retained_workspace_release', {
        generation: GENERATION,
        allocationId: ALLOCATION,
        scheduledAt: Date.now(),
        dueAt: Date.now() + 60_000,
        retryAt: Date.now() + 60_000,
        graceKind: 'unattended',
        graceMs: 60_000,
      });
    });
    await expect(
      stub.backfillRetainedWorkspace({ mode: 'apply', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'skipped', blocker: 'release_scheduled' });
    expect(destroyCalls).toEqual([]);
  });

  it('fences a concurrent apply and reports a refused provider teardown as a race', async () => {
    const started = Promise.withResolvers<void>();
    const releaseGate = Promise.withResolvers<void>();
    const { stub, destroyCalls } = await setup({
      gateDestroy: releaseGate.promise,
      onDestroyStarted: () => started.resolve(),
      destroyResults: ['refused'],
    });
    const { first, concurrent } = await runInDurableObject(stub, async instance => {
      const firstCall = instance.backfillRetainedWorkspace({
        mode: 'apply',
        candidate: CANDIDATE,
      });
      await started.promise;
      const concurrentCall = await instance.backfillRetainedWorkspace({
        mode: 'apply',
        candidate: CANDIDATE,
      });
      expect(destroyCalls).toHaveLength(1);
      releaseGate.resolve();
      return { first: await firstCall, concurrent: concurrentCall };
    });
    expect(concurrent).toMatchObject({ decision: 'skipped', blocker: 'release_in_progress' });
    expect(first).toMatchObject({ decision: 'refused' });
    expect(destroyCalls).toHaveLength(1);
    expect(destroyCalls[0]).toEqual({
      generation: GENERATION,
      allocationId: ALLOCATION,
      installation: INSTALLATION,
    });
    await waitFor(async () => expect(await releaseRecord(stub)).toBeUndefined());
    await runInDurableObject(stub, instance => instance.alarm());
    expect(destroyCalls).toHaveLength(1);
  });

  it('keeps the installation fence on the existing alarm retry after a retryable destroy', async () => {
    const { stub, destroyCalls } = await setup({
      destroyResults: ['retryable', 'destroyed'],
    });
    await expect(
      stub.backfillRetainedWorkspace({ mode: 'apply', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'retryable' });
    expect(destroyCalls).toEqual([
      { generation: GENERATION, allocationId: ALLOCATION, installation: INSTALLATION },
    ]);
    expect(await releaseRecord(stub)).toMatchObject({
      generation: GENERATION,
      allocationId: ALLOCATION,
      installation: INSTALLATION,
      startedAt: expect.any(Number),
      attempts: 1,
    });

    // A second operator apply does not take over a started release.
    await expect(
      stub.backfillRetainedWorkspace({ mode: 'apply', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'skipped', blocker: 'release_in_progress' });

    await runInDurableObject(stub, (_instance, state) => {
      const record = state.storage.kv.get<Record<string, unknown>>('retained_workspace_release');
      if (!record) throw new Error('expected the started release');
      state.storage.kv.put('retained_workspace_release', {
        ...record,
        retryAt: Date.now() - 1,
        dueAt: Date.now() - 1,
      });
    });
    await alarmAt(stub);
    expect(destroyCalls).toHaveLength(2);
    expect(destroyCalls[1]).toEqual({
      generation: GENERATION,
      allocationId: ALLOCATION,
      installation: INSTALLATION,
    });
    await waitFor(async () => expect(await releaseRecord(stub)).toBeUndefined());
  });
  it('reports an accepted asynchronous teardown and keeps the existing alarm retry', async () => {
    const { stub, destroyCalls } = await setup({ destroyResults: ['accepted', 'destroyed'] });
    await expect(
      stub.backfillRetainedWorkspace({ mode: 'apply', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'accepted' });
    expect(destroyCalls).toEqual([
      { generation: GENERATION, allocationId: ALLOCATION, installation: INSTALLATION },
    ]);
    expect(await releaseRecord(stub)).toMatchObject({
      generation: GENERATION,
      allocationId: ALLOCATION,
      installation: INSTALLATION,
      startedAt: expect.any(Number),
      attempts: 1,
    });

    await runInDurableObject(stub, (_instance, state) => {
      const record = state.storage.kv.get<Record<string, unknown>>('retained_workspace_release');
      if (!record) throw new Error('expected the started release');
      state.storage.kv.put('retained_workspace_release', {
        ...record,
        retryAt: Date.now() - 1,
        dueAt: Date.now() - 1,
      });
    });
    await alarmAt(stub);
    expect(destroyCalls).toHaveLength(2);
    await waitFor(async () => expect(await releaseRecord(stub)).toBeUndefined());
  });

  it('dry-runs a cold known object without backfill state or a provider call', async () => {
    const { stub, destroyCalls, verifyCalls, targetCalls } = await setup({
      evidenceValue: { kind: 'blocked', blocker: 'review_evidence_unknown' },
    });
    await runInDurableObject(stub, async (instance, state) => {
      const fresh = await restart(instance, state, next => {
        installFakeSandboxEnv(next, createFakeCredentialBroker());
        installFakeProvider(next, instance['owners'].provider.adapter());
        next.retainedDiskBackfillEvidence = evidence({
          kind: 'blocked',
          blocker: 'review_evidence_unknown',
        });
      });
      const alarmBefore = await state.storage.getAlarm();
      const result = await fresh.backfillRetainedWorkspace({
        mode: 'dry-run',
        candidate: CANDIDATE,
      });
      expect(result).toMatchObject({ decision: 'skipped', blocker: 'review_evidence_unknown' });
      expect(await state.storage.kv.get('retained_workspace_release')).toBeUndefined();
      expect(await state.storage.kv.get('retained_workspace_deletion')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBe(alarmBefore);
    });
    expect(targetCalls()).toBe(0);
    expect(verifyCalls).toEqual([]);
    expect(destroyCalls).toEqual([]);
  });

  it('creates no backfill state and makes no provider call on first access to a cold object', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    const result = await stub.backfillRetainedWorkspace({
      mode: 'dry-run',
      candidate: CANDIDATE,
    });
    expect(result).toMatchObject({ decision: 'skipped', blocker: 'provider_not_aws_byoc' });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.kv.get('retained_workspace_release')).toBeUndefined();
      expect(await state.storage.kv.get('retained_workspace_deletion')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('emits stable privacy-safe events for evidence and provider-read failures', async () => {
    const fields = vi.spyOn(logger, 'withFields');
    const evidenceFailure = await setup({ evidenceValue: 'throw' });
    await expect(
      evidenceFailure.stub.backfillRetainedWorkspace({ mode: 'dry-run', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'skipped', blocker: 'evidence_unavailable' });
    expect(fields.mock.calls.map(([entry]) => entry)).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'retained_disk_backfill_evidence_read_failed',
        errorCode: 'evidence_unavailable',
        errorClass: 'Error',
      })
    );

    const targetFailure = await setup({ targetError: true });
    await expect(
      targetFailure.stub.backfillRetainedWorkspace({ mode: 'dry-run', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'skipped', blocker: 'provider_unavailable' });
    expect(fields.mock.calls.map(([entry]) => entry)).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'retained_disk_backfill_provider_target_read_failed',
        errorCode: 'provider_unavailable',
        errorClass: 'Error',
      })
    );

    const installationFailure = await setup({ installationError: true });
    await expect(
      installationFailure.stub.backfillRetainedWorkspace({ mode: 'dry-run', candidate: CANDIDATE })
    ).resolves.toMatchObject({ decision: 'skipped', blocker: 'aws_installation_unavailable' });
    expect(fields.mock.calls.map(([entry]) => entry)).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'retained_disk_backfill_installation_check_failed',
        errorCode: 'aws_installation_unavailable',
        errorClass: 'Error',
      })
    );
    const serialized = JSON.stringify(fields.mock.calls.map(([entry]) => entry));
    expect(serialized).not.toContain(SANDBOX_ID);
    expect(serialized).not.toContain(SESSION_ID);
    expect(serialized).not.toContain(ALLOCATION);
    expect(serialized).not.toContain('database unavailable');
    expect(serialized).not.toContain('target read failed');
  });
});
