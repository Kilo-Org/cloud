import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { buildControlPlaneSessionRegistration } from '../../src/control-plane/session/registration.js';
import { getSandboxSessionStub } from '../../src/sandbox-session/session-stub.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import type { Env } from '../../src/types.js';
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
  markWorkspacePrepareFailed,
  readWorkspaceSpec,
} from '../../src/control-plane/sandbox/workspace-spec.js';
import {
  workspaceDirectory,
  workspacePlacementInput,
} from '../../src/control-plane/sandbox/workspace-placement.js';
import { writeWorkspaceSnapshotAllocation } from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { readWorkspaceScmGrant } from '../../src/control-plane/sandbox/workspace-scm-grant.js';
import { listScopeGrants } from '../../src/control-plane/sandbox/scope-grants.js';
import { type ProviderAdapter } from '../../src/sandbox-control/provider.js';
import {
  routes as routesTable,
  sandboxProcesses as sandboxProcessesTable,
  workspaceSpec as workspaceSpecTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import type { FakeWrapper } from './helpers/fake-wrapper.js';
import { createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { waitFor } from './wait-for.js';
import { DEADLINE_MS } from '../../src/sandbox-control/deadlines.js';
import { alarmAt, sandboxDb, seedAllocation } from './helpers/sandbox-control.js';
import {
  DIRECTORY,
  SANDBOX_ID,
  USER_ID,
  WORKSPACE_ID,
  adoptedStub,
  connect,
  ec2Placement,
  environmentCredentials,
  environmentPreparation,
  installTestDoubles,
  isolatedRepositoryWorkspace,
  multiRepositoryEnvironment,
  preparationSession,
  prepareSpec,
  prepareToReady,
  readyEc2Workspace,
  sandboxNamespace,
  spec,
} from './sandbox-v1-workspace.helpers.js';

const ACTIVITY_LEASE_RENEWAL_MARGIN_MS = DEADLINE_MS.idleStopLeaseMargin / 2;

async function makeActivityLeaseRenewalDue(
  stub: Awaited<ReturnType<typeof adoptedStub>>['stub'],
  allocationId: string,
  leaseMs: number
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const now = Date.now();
    state.storage.kv.put('workspace_provider_lease', {
      allocationId,
      expiresAt: now + leaseMs - ACTIVITY_LEASE_RENEWAL_MARGIN_MS - 1,
    });
    state.storage.kv.put('workspace_compute_admission_check', now + 60_000);
  });
}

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

  it('collects exec output without refunding credit per chunk', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const exec = stub.execWorkspaceCommand({ processId: 'p-credit', argv: ['echo', 'hello'] });
    // The process start grants the full output window; no credit follows output frames.
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected process start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: 'p-credit' },
    });
    expect(await wrapper.nextSkipping(['heartbeat_ack'])).toEqual({
      type: 'sandbox.process.credit',
      processId: 'p-credit',
      bytes: 1024 * 1024,
    });
    wrapper.send({
      type: 'sandbox.process.output',
      processId: 'p-credit',
      seq: 0,
      stream: 'stdout',
      data: Buffer.from('hello\n').toString('base64'),
    });
    wrapper.send({ type: 'sandbox.process.exit', processId: 'p-credit', exitCode: 0 });
    await expect(exec).resolves.toMatchObject({ ok: true, exitCode: 0, stdout: 'hello\n' });
    expect(await wrapper.next(100)).toBeNull();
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
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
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
      result: { entries: [], nextCursor: null },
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

    await makeActivityLeaseRenewalDue(stub, allocationId, leaseMs);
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
    await makeActivityLeaseRenewalDue(stub, allocationId, leaseMs);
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
