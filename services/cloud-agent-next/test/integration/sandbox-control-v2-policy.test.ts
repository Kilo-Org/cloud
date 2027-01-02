import { describe, expect, it } from 'vitest';
import {
  FakeSessionPeer,
  FakeWrapper,
  RUNTIME_AUTHORIZED_KILO_TOKEN,
  allocationTable,
  awaitStarting,
  createFakeCredentialBroker,
  createFakeProvider,
  createRuntimeProxyMintingPeer,
  drizzle,
  encodeCloudflareProviderRef,
  env,
  eq,
  evictDurableObject,
  expireAllocation,
  installFakeProvider,
  installFakeSandboxEnv,
  launchIdentity,
  readProviderPin,
  readState,
  readStoredProviderPin,
  registerSandboxControlV2Cleanup,
  runInDurableObject,
  sandboxDb,
  sandboxNamespace,
  setEnv,
  startAllocation,
  supervisorStartup,
  waitFor,
} from './helpers/sandbox-control-v2-test-support.js';
import type {
  ContainersLaunchInput,
  EgressMode,
  FakeProvider,
  SandboxControlV2,
  StoredProviderPin,
} from './helpers/sandbox-control-v2-test-support.js';

registerSandboxControlV2Cleanup();

describe('SandboxControlV2 allocation egress policy', () => {
  const sandboxId = `ses-${'a'.repeat(48)}`;
  const firstSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
  const nextSessionId = 'workspace_22222222-2222-4222-8222-222222222222';
  const baseline = [
    'api.bitbucket.org',
    'api.github.com',
    'bitbucket.org',
    'codeload.github.com',
    'github.com',
    'gitlab.com',
    'media.githubusercontent.com',
    'objects.githubusercontent.com',
    'raw.githubusercontent.com',
    'session-sync.kiloapps.io',
    'uploads.github.com',
    'worker.example.com',
  ];

  async function configureEgressSandbox(
    provider: FakeProvider,
    id = sandboxId,
    extraEnv: Record<string, unknown> = {}
  ) {
    const stub = sandboxNamespace.getByName(id);
    const peer = new FakeSessionPeer();
    const mintsRuntimeProxy = createRuntimeProxyMintingPeer(env, sessionId => ({
      userId: 'owner-1',
      kiloSessionId:
        sessionId === firstSessionId
          ? 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'
          : 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
    }));
    await runInDurableObject(stub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
        WORKER_URL: 'https://worker.example.com',
        KILOCODE_BACKEND_BASE_URL: 'https://backend.example.com',
        KILO_OPENROUTER_BASE: 'https://gateway.example.com/api',
        KILO_SESSION_INGEST_URL: 'https://ingest.example.com',
        ...extraEnv,
      });
      installFakeProvider(instance, provider.adapter);
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => {
          const recording = peer.forSession(sessionId);
          const minting = mintsRuntimeProxy(sessionId);
          return {
            ...recording,
            getRuntimeProxyDelegationExpiresAt: () => minting.getRuntimeProxyDelegationExpiresAt(),
            issueRuntimeCredentialProxyGrant: fence =>
              minting.issueRuntimeCredentialProxyGrant(fence),
          };
        },
      });
    });
    return { stub, peer };
  }

  function prepareInput(
    sessionId: string,
    policy: { egressMode?: EgressMode; egressAllowlist?: string[]; egressAudit?: boolean } = {},
    repositoryUrl = 'https://git.example.com/acme/widgets.git'
  ): Parameters<DurableObjectStub<SandboxControlV2>['prepare']>[0] {
    const kiloSessionId =
      sessionId === firstSessionId
        ? 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'
        : 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
    return {
      spec: {
        sessionId,
        kiloSessionId,
        directory: `/workspace/${sessionId}`,
        attemptId: `${sessionId}-requested`,
      },
      credentials: {
        userId: 'owner-1',
        kiloSessionId,
        kiloToken: RUNTIME_AUTHORIZED_KILO_TOKEN,
        scopeId: sessionId,
        repository: { type: 'git', url: repositoryUrl },
      },
      sandboxSelection: {
        provider: 'cloudflare-containers',
        ...policy,
      },
    };
  }

  it.each(
    [
      { egressMode: undefined, policy: undefined, expected: undefined },
      { egressMode: 'unrestricted' as const, policy: undefined, expected: undefined },
      { egressMode: 'allowlist' as const, policy: undefined, expected: baseline },
      { egressMode: 'allowlist' as const, policy: [], expected: baseline },
      {
        egressMode: 'allowlist' as const,
        policy: ['Packages.Example.com.', 'github.com'],
        expected: [...baseline, 'packages.example.com'].sort(),
      },
    ].flatMap(policy => [undefined, false, true].map(egressAudit => ({ ...policy, egressAudit })))
  )(
    'persists effective ensure policy %j',
    async ({ egressMode, policy, expected, egressAudit }) => {
      const provider = createFakeProvider();
      await configureEgressSandbox(provider);
      const stub = await startAllocation(provider, {
        sandboxId,
        provider: 'cloudflare-containers',
        egressMode,
        egressAllowlist: policy,
        egressAudit,
      });
      await awaitStarting(provider, stub);
      const pin = JSON.parse((await readProviderPin(stub)) ?? '{}') as StoredProviderPin;
      expect(pin.provider).toBe('cloudflare-containers');
      expect(pin.egressAllowlist).toEqual(expected);
      expect(Object.hasOwn(pin, 'egressAllowlist')).toBe(egressMode === 'allowlist');
      expect(pin.egressAudit).toBe(egressAudit === true ? true : undefined);
    }
  );

  it('keeps the Worker provider origin behind the runtime facade during prepare', async () => {
    const provider = createFakeProvider();
    const { stub } = await configureEgressSandbox(provider, sandboxId, {
      KILO_OPENROUTER_BASE: 'https://token-provider.example.com/api',
    });
    const input = prepareInput(firstSessionId, { egressMode: 'allowlist' });
    expect(await stub.prepare(input)).toMatchObject({ state: 'preparing' });
    await awaitStarting(provider, stub);
    const list = JSON.parse((await readProviderPin(stub)) ?? '{}').egressAllowlist;
    expect(list).toEqual([...baseline, 'git.example.com'].sort());
    expect(list).not.toContain('token-provider.example.com');
  });

  it('compiles mode-only deny policy for a placed isolated container', async () => {
    const provider = createFakeProvider();
    const placedId = `sbx-${'c'.repeat(48)}`;
    await configureEgressSandbox(provider, placedId);
    const stub = await startAllocation(provider, {
      sandboxId: placedId,
      sandboxKind: 'isolated',
      provider: 'cloudflare-containers',
      egressMode: 'allowlist',
    });
    await awaitStarting(provider, stub);
    expect(JSON.parse((await readProviderPin(stub)) ?? '{}')).toMatchObject({
      sandboxKind: 'isolated',
      egressAllowlist: baseline,
    });
  });

  it.each([undefined, 'unrestricted', 'allowlist'] as const)(
    'forwards persisted %s audit policy through the reconstructed native adapter',
    async egressMode => {
      const provider = createFakeProvider();
      const { stub } = await configureEgressSandbox(provider);
      expect(
        await stub.prepare(
          prepareInput(firstSessionId, {
            egressMode,
            ...(egressMode === 'allowlist' ? { egressAllowlist: ['packages.example.com'] } : {}),
            egressAudit: true,
          })
        )
      ).toMatchObject({ state: 'preparing' });
      await awaitStarting(provider, stub);
      const expected =
        egressMode === 'allowlist'
          ? [...baseline, 'git.example.com', 'packages.example.com'].sort()
          : undefined;
      const rawPin = await readProviderPin(stub);
      expect(JSON.parse(rawPin ?? '{}')).toMatchObject({
        egressAudit: true,
      });
      expect(JSON.parse(rawPin ?? '{}').egressAllowlist).toEqual(expected);
      const before = await readState(stub);

      await evictDurableObject(stub);

      expect(await readState(stub)).toEqual(before);
      expect(await readProviderPin(stub)).toBe(rawPin);
      const launches: ContainersLaunchInput[] = [];
      await runInDurableObject(stub, async (instance, state) => {
        // A cold start builds its adapter from the pin as the DO reads it back.
        const pin = await readStoredProviderPin(sandboxDb(state), sandboxId);
        expect(pin?.egressAllowlist).toEqual(expected);
        expect(pin?.egressAudit).toBe(true);
        setEnv(instance, {
          SANDBOX_CONTAINERS: {
            getByName: (id: string) => {
              expect(id).toBe(sandboxId);
              return {
                launchWrapper: async (input: ContainersLaunchInput) => {
                  launches.push(input);
                  return { startSource: 'image' as const };
                },
                ensureLeaseAtLeast: async () => undefined,
              };
            },
          },
        });
        const ref = encodeCloudflareProviderRef({
          sandboxId,
          containment: false,
          instanceId: 'reconstructed-allocation',
        });
        await instance.providerFor(pin!).launch(ref, {
          command: supervisorStartup(),
          env: {},
        });
      });
      expect(launches).toHaveLength(1);
      expect(launches[0]?.egressAllowlist).toEqual(expected);
      expect(launches[0]?.egressAudit).toBe(true);
      expect(provider.createCalls).toBe(1);
      expect(provider.stopCalls).toEqual([]);
    }
  );

  it.each(
    ([undefined, 'unrestricted'] as const).flatMap(egressMode =>
      (['enabled', 'false', 'omitted', 'selection-omitted'] as const).map(change => ({
        egressMode,
        change,
      }))
    )
  )(
    'rejects changed unrestricted audit on an active allocation: %j',
    async ({ egressMode, change }) => {
      const provider = createFakeProvider();
      const { stub } = await configureEgressSandbox(provider);
      await stub.prepare(
        prepareInput(firstSessionId, { egressMode, egressAudit: change !== 'enabled' })
      );
      await awaitStarting(provider, stub);
      const before = await readState(stub);
      const pin = await readProviderPin(stub);
      const input = prepareInput(nextSessionId, {
        egressMode,
        ...(change === 'enabled'
          ? { egressAudit: true }
          : change === 'false'
            ? { egressAudit: false }
            : {}),
      });
      if (change === 'selection-omitted') delete input.sandboxSelection;

      expect(await stub.prepare(input)).toMatchObject({
        state: 'failed',
        reason: 'invalid_configuration',
      });
      expect(await readState(stub)).toEqual(before);
      expect(await readProviderPin(stub)).toBe(pin);
      expect(provider.createCalls).toBe(1);
      expect(provider.stopCalls).toEqual([]);
    }
  );

  it.each([undefined, 'unrestricted'] as const)(
    'reuses an audited %s allocation for an equivalent unrestricted sibling',
    async egressMode => {
      const provider = createFakeProvider();
      const { stub } = await configureEgressSandbox(provider);
      await stub.prepare(prepareInput(firstSessionId, { egressMode, egressAudit: true }));
      await awaitStarting(provider, stub);
      const before = await readState(stub);
      const pin = await readProviderPin(stub);
      expect(
        await stub.prepare(
          prepareInput(nextSessionId, {
            egressMode: egressMode === undefined ? 'unrestricted' : undefined,
            egressAudit: true,
          })
        )
      ).toMatchObject({ state: 'preparing' });
      expect(await readState(stub)).toEqual(before);
      expect(await readProviderPin(stub)).toBe(pin);
      expect(provider.createCalls).toBe(1);
    }
  );

  it.each([
    'changed',
    'removed',
    'selection-omitted',
    'repository-changed',
    'introduced',
    'mode-only-introduced',
    'mode-only-removed',
    'unrestricted',
    'audit-enabled',
    'audit-disabled',
  ] as const)(
    'rejects a %s active prepare policy immediately without disturbing a ready sibling',
    async mismatch => {
      const provider = createFakeProvider();
      const { stub, peer } = await configureEgressSandbox(provider);
      const initialPolicy =
        mismatch === 'introduced' || mismatch === 'mode-only-introduced'
          ? {}
          : {
              egressMode: 'allowlist' as const,
              ...(mismatch === 'audit-disabled' ? { egressAudit: true } : {}),
              ...(mismatch === 'mode-only-removed'
                ? {}
                : { egressAllowlist: ['packages.example.com'] }),
            };
      await stub.prepare(prepareInput(firstSessionId, initialPolicy));
      await awaitStarting(provider, stub);
      const { credential, allocationId } = launchIdentity(provider);
      const wrapper = await FakeWrapper.connect({ sandboxId, credential });
      expect(await wrapper.hello({ wrapperId: 'wr_egress', allocationId })).toMatchObject({
        type: 'welcome',
      });
      const frame = await wrapper.next();
      expect(frame?.type).toBe('session.prepare');
      wrapper.send({ type: 'session.ready', sessionId: firstSessionId });
      await waitFor(async () =>
        expect((await stub.status({ sessionId: firstSessionId })).view.state).toBe('ready')
      );
      const before = await readState(stub);
      const pin = await readProviderPin(stub);
      const input = prepareInput(
        nextSessionId,
        mismatch === 'removed' || mismatch === 'mode-only-removed'
          ? {}
          : mismatch === 'unrestricted'
            ? { egressMode: 'unrestricted' }
            : {
                egressMode: 'allowlist',
                ...(mismatch === 'mode-only-introduced'
                  ? {}
                  : { egressAllowlist: ['different.example.com'] }),
              },
        mismatch === 'repository-changed'
          ? 'https://other-git.example.com/acme/widgets.git'
          : undefined
      );
      if (mismatch === 'repository-changed')
        input.sandboxSelection = {
          provider: 'cloudflare-containers',
          ...initialPolicy,
        };
      if (mismatch === 'selection-omitted') delete input.sandboxSelection;
      if (mismatch === 'audit-enabled' || mismatch === 'audit-disabled') {
        input.sandboxSelection = {
          provider: 'cloudflare-containers',
          ...initialPolicy,
          egressAudit: mismatch === 'audit-enabled',
        };
      }

      const result = await stub.prepare(input);

      expect(result).toMatchObject({ state: 'failed', reason: 'invalid_configuration' });
      expect((await stub.status({ sessionId: input.spec.sessionId })).view).toMatchObject({
        state: 'failed',
        reason: 'invalid_configuration',
      });
      expect((await stub.status({ sessionId: firstSessionId })).view.state).toBe('ready');
      expect(await readState(stub)).toEqual(before);
      expect(await readProviderPin(stub)).toBe(pin);
      expect(provider.createCalls).toBe(1);
      expect(provider.stopCalls).toEqual([]);
      expect(await wrapper.next(20)).toBeNull();
      await waitFor(() =>
        expect(peer.routeUpdatesFor(input.spec.sessionId)).toContainEqual(
          expect.objectContaining({ state: 'failed', reason: 'invalid_configuration' })
        )
      );
      wrapper.close();
    }
  );

  /** Rewrites the pin to the previous baseline and restarts the DO, which reads it back. */
  async function installPreviousBaseline(
    stub: DurableObjectStub<SandboxControlV2>,
    provider: FakeProvider
  ) {
    const raw = await readProviderPin(stub);
    if (!raw) throw new Error('Missing provider pin');
    const pin = JSON.parse(raw) as StoredProviderPin;
    pin.egressAllowlist = [
      ...(pin.egressAllowlist ?? []),
      'backend.example.com',
      'gateway.example.com',
      'ingest.example.com',
    ].sort();
    const encoded = JSON.stringify(pin);
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      db.update(allocationTable)
        .set({ provider_pin: encoded })
        .where(eq(allocationTable.id, 'current'))
        .run();
    });
    await evictDurableObject(stub);
    await configureEgressSandbox(provider);
    return encoded;
  }

  it('preserves an active deployed egress pin and allocation across eviction', async () => {
    const provider = createFakeProvider();
    const { stub } = await configureEgressSandbox(provider);
    const request = {
      egressMode: 'allowlist' as const,
      egressAllowlist: ['packages.example.com'],
      egressAudit: true,
    };
    await stub.prepare(prepareInput(firstSessionId, request));
    await awaitStarting(provider, stub);
    const before = await readState(stub);
    const stored = await installPreviousBaseline(stub, provider);
    expect(await stub.prepare(prepareInput(nextSessionId, request))).toMatchObject({
      state: 'preparing',
    });
    expect(await readState(stub)).toEqual(before);
    expect(await readProviderPin(stub)).toBe(stored);
    expect(provider.createCalls).toBe(1);
    expect(provider.stopCalls).toEqual([]);
  });

  it.each([
    { egressAllowlist: [] },
    { egressAllowlist: ['packages.example.com', 'other.example.com'] },
    { egressMode: 'unrestricted' as const, egressAllowlist: undefined },
    { egressAudit: false },
  ])('rejects a changed request against a deployed old-baseline pin: %j', async change => {
    const provider = createFakeProvider();
    const { stub } = await configureEgressSandbox(provider);
    const request = {
      egressMode: 'allowlist' as const,
      egressAllowlist: ['packages.example.com'],
      egressAudit: true,
    };
    await stub.prepare(prepareInput(firstSessionId, request));
    await awaitStarting(provider, stub);
    const before = await readState(stub);
    const stored = await installPreviousBaseline(stub, provider);
    expect(
      await stub.prepare(prepareInput(nextSessionId, { ...request, ...change }))
    ).toMatchObject({ state: 'failed', reason: 'invalid_configuration' });
    expect(await readState(stub)).toEqual(before);
    expect(await readProviderPin(stub)).toBe(stored);
    expect(provider.createCalls).toBe(1);
  });

  it('uses the corrected baseline after the old allocation stops', async () => {
    const provider = createFakeProvider();
    const { stub } = await configureEgressSandbox(provider);
    const request = { egressMode: 'allowlist' as const, egressAllowlist: ['packages.example.com'] };
    await stub.prepare(prepareInput(firstSessionId, request));
    await awaitStarting(provider, stub);
    await installPreviousBaseline(stub, provider);
    await stub.release({ sessionId: firstSessionId });
    await expireAllocation(stub);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(await stub.prepare(prepareInput(nextSessionId, request))).toMatchObject({
      state: 'preparing',
    });
    await waitFor(() => expect(provider.createCalls).toBe(2));
    expect(JSON.parse((await readProviderPin(stub)) ?? '{}').egressAllowlist).toEqual(
      [...baseline, 'git.example.com', 'packages.example.com'].sort()
    );
  });

  it('accepts an identical normalized active prepare policy without replacing the allocation', async () => {
    const provider = createFakeProvider();
    const { stub } = await configureEgressSandbox(provider);
    await stub.prepare(
      prepareInput(firstSessionId, {
        egressMode: 'allowlist',
        egressAllowlist: ['packages.example.com'],
      })
    );
    await awaitStarting(provider, stub);
    const before = await readState(stub);
    const pin = await readProviderPin(stub);

    const result = await stub.prepare(
      prepareInput(nextSessionId, {
        egressMode: 'allowlist',
        egressAllowlist: ['Packages.Example.com.', 'packages.example.com', 'github.com'],
      })
    );

    expect(result).toMatchObject({ state: 'preparing' });
    expect(await readState(stub)).toEqual(before);
    expect(await readProviderPin(stub)).toBe(pin);
    expect(provider.createCalls).toBe(1);
    expect(provider.stopCalls).toEqual([]);
  });

  it.each([
    { initialList: undefined, nextList: [] },
    { initialList: [], nextList: undefined },
  ])(
    'accepts equivalent active baseline-only deny policies: %j',
    async ({ initialList, nextList }) => {
      const provider = createFakeProvider();
      const { stub } = await configureEgressSandbox(provider);
      await stub.prepare(
        prepareInput(firstSessionId, {
          egressMode: 'allowlist',
          egressAllowlist: initialList,
        })
      );
      await awaitStarting(provider, stub);
      const before = await readState(stub);
      const pin = await readProviderPin(stub);
      expect(JSON.parse(pin ?? '{}').egressAllowlist).toEqual(
        [...baseline, 'git.example.com'].sort()
      );
      expect(
        await stub.prepare(
          prepareInput(nextSessionId, { egressMode: 'allowlist', egressAllowlist: nextList })
        )
      ).toMatchObject({ state: 'preparing' });
      expect(await readState(stub)).toEqual(before);
      expect(await readProviderPin(stub)).toBe(pin);
      expect(provider.createCalls).toBe(1);
    }
  );

  it.each(['selection-omitted', 'unrestricted'] as const)(
    'keeps an unrestricted active allocation when %s is requested',
    async mode => {
      const provider = createFakeProvider();
      const { stub } = await configureEgressSandbox(provider);
      await stub.prepare(prepareInput(firstSessionId));
      await awaitStarting(provider, stub);
      const before = await readState(stub);
      const pin = await readProviderPin(stub);
      const input = prepareInput(nextSessionId, { egressMode: 'unrestricted' });
      if (mode === 'selection-omitted') delete input.sandboxSelection;
      expect(await stub.prepare(input)).toMatchObject({ state: 'preparing' });
      expect(await readState(stub)).toEqual(before);
      expect(await readProviderPin(stub)).toBe(pin);
      expect(provider.createCalls).toBe(1);
    }
  );

  it.each([
    { egressAllowlist: [] },
    { egressAllowlist: ['example.com'] },
    { egressMode: 'unrestricted' as const, egressAllowlist: [] },
    { egressMode: 'unrestricted' as const, egressAllowlist: ['example.com'] },
  ])('rejects list-only or contradictory ensure input before allocation: %j', async policy => {
    const provider = createFakeProvider();
    const { stub } = await configureEgressSandbox(provider);
    const before = await readState(stub);
    const pin = await readProviderPin(stub);
    await expect(
      startAllocation(provider, { sandboxId, provider: 'cloudflare-containers', ...policy })
    ).rejects.toThrow('Sandbox configuration is invalid or unsupported');
    expect(await readState(stub)).toEqual(before);
    expect(await readProviderPin(stub)).toBe(pin);
    expect(provider.createCalls).toBe(0);
  });

  it('rejects an unknown ensure provider as an invalid configuration without pinning it', async () => {
    const provider = createFakeProvider();
    const { stub } = await configureEgressSandbox(provider);
    const before = await readState(stub);
    const pin = await readProviderPin(stub);
    await expect(
      startAllocation(provider, {
        sandboxId,
        // A provider id that a newer deployment knows.
        provider: 'newer-provider' as StoredProviderPin['provider'],
      })
    ).rejects.toThrow('Sandbox configuration is invalid or unsupported');
    expect(await readState(stub)).toEqual(before);
    expect(await readProviderPin(stub)).toBe(pin);
    expect(provider.createCalls).toBe(0);
  });

  it.each(
    [
      { provider: 'cloudflare' as const, sandboxKind: undefined },
      { provider: 'cloudflare-containers' as const, sandboxKind: 'shared' as const },
      { provider: 'cloudflare-containers' as const, sandboxKind: 'code-review' as const },
    ].flatMap(placement =>
      [
        { egressMode: 'allowlist' as const },
        { egressAudit: true },
        { egressMode: 'unrestricted' as const, egressAudit: true },
      ].map(policy => ({ ...placement, policy }))
    )
  )(
    'rejects unsupported ensure policy placement before creating an allocation: %j',
    async ({ provider: kind, sandboxKind, policy }) => {
      const provider = createFakeProvider();
      const id = sandboxKind === undefined ? sandboxId : `sbx-${'b'.repeat(48)}`;
      const { stub } = await configureEgressSandbox(provider, id);
      const before = await readState(stub);
      const pin = await readProviderPin(stub);

      await expect(
        startAllocation(provider, {
          sandboxId: id,
          provider: kind,
          sandboxKind,
          ...policy,
        })
      ).rejects.toThrow('Sandbox configuration is invalid or unsupported');

      expect(await readState(stub)).toEqual(before);
      expect(await readProviderPin(stub)).toBe(pin);
      expect(provider.createCalls).toBe(0);
      expect(provider.launchEnvs).toEqual([]);
      expect(provider.stopCalls).toEqual([]);
    }
  );

  it.each([
    { provider: 'cloudflare', sandboxKind: undefined },
    { provider: 'vercel', sandboxKind: undefined },
    { provider: 'cloudflare-containers', sandboxKind: 'shared' },
    { provider: 'cloudflare-containers', sandboxKind: 'code-review' },
  ])('rejects unsupported audited unrestricted provider pins on reload: %j', async placement => {
    const provider = createFakeProvider();
    const { stub } = await configureEgressSandbox(provider);
    await stub.prepare(prepareInput(firstSessionId, { egressAudit: true }));
    await awaitStarting(provider, stub);
    const pin = JSON.parse((await readProviderPin(stub)) ?? '{}') as StoredProviderPin;
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .update(allocationTable)
        .set({ provider_pin: JSON.stringify({ ...pin, ...placement }) })
        .where(eq(allocationTable.id, 'current'));
      await expect(readStoredProviderPin(db, state.id.name ?? state.id.toString())).rejects.toThrow(
        'Sandbox configuration is invalid or unsupported'
      );
    });
    expect(provider.createCalls).toBe(1);
  });
});
