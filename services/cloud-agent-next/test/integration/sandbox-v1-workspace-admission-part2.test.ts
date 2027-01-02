import { ContainerUsageAdmissionError } from '@kilocode/container-usage';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { sandboxIdForWorktree } from '../../src/v1/workspaces.js';
import { readWorkspaceSpec } from '../../src/control-plane/sandbox/workspace-spec.js';
import { workspaceDirectory } from '../../src/control-plane/sandbox/workspace-placement.js';
import { ProviderCreationError } from '../../src/sandbox-control/provider.js';
import { waitFor } from './wait-for.js';
import { FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS } from '../../src/shared/control-plane-timers.js';
import {
  createFakeCredentialBroker,
  fakeOutboundContainerId,
  FAKE_DOWNLOADED_RUNTIME_ENV,
} from './helpers/fake-credentials.js';
import { alarmAt, seedAllocation } from './helpers/sandbox-control.js';
import { setComputeAdmission, setTimers } from './helpers/sandbox-seams.js';
import {
  SANDBOX_ID,
  USER_ID,
  WORKSPACE_ID,
  admitted,
  adoptedStub,
  ec2Placement,
  fakeProvider,
  installTestDoubles,
  kilo2ReleaseDescriptor,
  prepareSpec,
  prepareToReady,
  sandboxNamespace,
  spec,
} from './sandbox-v1-workspace.helpers.js';

describe('sandbox v1 admission and previews without chats (part 2)', () => {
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

  it('expires an isolated-read-only create retry during preflight', async () => {
    const fetchOriginal = globalThis.fetch;
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (input instanceof URL && input.pathname === '/api/v1/isolated/ready') {
        return Promise.resolve(Response.json({ isolatedRepositoryInferenceVersion: 1 }));
      }
      return fetchOriginal(input, init);
    });
    onTestFinished(() => vi.unstubAllGlobals());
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
    const release = new TextEncoder().encode(
      JSON.stringify({ ...JSON.parse(kilo2ReleaseDescriptor()), freshAllocation: '1' })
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
    const create = vi
      .spyOn(provider.adapter, 'create')
      .mockRejectedValueOnce(new Error('transient'));
    const fence = vi.fn().mockResolvedValueOnce('retryable').mockResolvedValue('terminal');
    provider.adapter.fenceAndStop = fence;
    await runInDurableObject(stub, instance => {
      setTimers(instance, { providerStopLadderMs: [30_000], providerCreateRetryMs: 30_000 });
    });
    await expect(
      stub.prepareV1WorkspaceSandbox({
        spec: {
          ...prepareSpec,
          directory,
          mode: 'repository',
          git: { url: `https://github.com/${repository}.git`, platform: 'github' },
        },
      })
    ).resolves.toEqual({});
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
    if (failed.stopAt === null) throw new Error('Expected a retryable stop');
    await alarmAt(stub, failed.stopAt);
    const retry = await stub.getAllocationState();
    expect(retry).toMatchObject({ kind: 'creating', createAttempt: 1 });
    expect(retry.allocationId).not.toBe(failed.allocationId);
    if (retry.createDeadlineAt === null) throw new Error('Expected a create retry');
    await runInDurableObject(stub, (instance, { storage }) => {
      setComputeAdmission(instance, async () => {
        const key = 'factory-create-retry-after-stop';
        const pending = storage.kv.get<Record<string, unknown>>(key);
        if (pending) storage.kv.put(key, { ...pending, retryDeadlineAt: Date.now() });
        return admitted();
      });
    });
    await alarmAt(stub, retry.createDeadlineAt);
    await waitFor(() =>
      runInDurableObject(stub, (_, { storage }) => {
        expect(readWorkspaceSpec(drizzle(storage, { logger: false }))).toMatchObject({
          lastError: 'sandbox_create_failed',
        });
        expect(storage.kv.get('factory-create-retry-after-stop')).toBeUndefined();
      })
    );
    expect(create).toHaveBeenCalledOnce();
  });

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
