import { describe, expect, it, vi } from 'vitest';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  FakeSessionPeer,
  FakeWrapper,
  MINUTE,
  RUNTIME_AUTHORIZED_KILO_TOKEN,
  SANDBOX_ID,
  alarmAt,
  allocationTable,
  awaitStarting,
  beforeQueue,
  captureRouteFailures,
  connectAndHello,
  createFakeCredentialBroker,
  createFakeProvider,
  createRuntimeProxyMintingPeer,
  drizzle,
  encodeCloudflareProviderRef,
  encryptWithPublicKey,
  env,
  eq,
  evictDurableObject,
  expireAllocation,
  generateKeyPairSync,
  holdQueue,
  installFakeProvider,
  installFakeSandboxEnv,
  launchIdentity,
  logger,
  readAlarm,
  readProviderPin,
  readState,
  readStoredProviderPin,
  readWorkspaceSnapshotAllocation,
  registerSandboxControlV2Cleanup,
  routesTable,
  runInDurableObject,
  sandboxDb,
  sandboxNamespace,
  setEnv,
  startAllocation,
  supervisorStartup,
  waitFor,
  writeWorkspaceSnapshotAllocation,
} from './helpers/sandbox-control-v2-test-support.js';
import type {
  ContainersLaunchInput,
  EgressMode,
  FakeProvider,
  RuntimeSkillInput,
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

describe('SandboxControlV2 prepare frame secrets', () => {
  const SECRET_VALUE = 'framed-secret-value';

  function generateSecretsKeyPair() {
    return generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
  }

  function secretsPrepareInput(
    sessionId: string,
    encryptedSecrets: Record<string, unknown>
  ): Parameters<DurableObjectStub<SandboxControlV2>['prepare']>[0] {
    // `containedKiloSessionIdSchema` requires exactly 26 alphanumerics.
    const kiloSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
    return {
      spec: {
        sessionId,
        kiloSessionId,
        directory: `/workspace/${sessionId}`,
        attemptId: `${sessionId}-requested`,
        env: { DATABASE_URL: 'plaintext-db' },
      },
      credentials: {
        userId: 'owner-1',
        kiloSessionId,
        kiloToken: RUNTIME_AUTHORIZED_KILO_TOKEN,
        orgId: 'org-1',
        repository: { type: 'github', repo: 'acme/widgets' },
        scopeId: sessionId,
        encryptedSecrets,
      },
    };
  }

  function skillsPrepareInput(
    sessionId: string,
    runtimeSkills: RuntimeSkillInput[]
  ): Parameters<DurableObjectStub<SandboxControlV2>['prepare']>[0] {
    const input = secretsPrepareInput(sessionId, {});
    return { ...input, spec: { ...input.spec, runtimeSkills } };
  }

  async function startSecrets(
    provider: FakeProvider,
    privateKey: string | undefined,
    peer: FakeSessionPeer
  ): Promise<DurableObjectStub<SandboxControlV2>> {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    const mint = createRuntimeProxyMintingPeer(env, () => ({
      userId: 'owner-1',
      kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    }));
    await runInDurableObject(stub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
        AGENT_ENV_VARS_PRIVATE_KEY: privateKey,
      });
      installFakeProvider(instance, provider.adapter);
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => ({
          ...peer.forSession(sessionId),
          issueRuntimeCredentialProxyGrant: fence =>
            mint(sessionId).issueRuntimeCredentialProxyGrant(fence),
        }),
      });
    });
    return stub;
  }

  async function connectHello(
    provider: FakeProvider,
    redactsNamedSecrets: boolean,
    installsSkillsSh = false
  ): Promise<FakeWrapper> {
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await wrapper.hello({
      wrapperId: 'wr_secrets',
      allocationId,
      ...(redactsNamedSecrets ? { redactsNamedSecrets: true } : {}),
      ...(installsSkillsSh ? { installsSkillsSh: true } : {}),
    });
    expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
    return wrapper;
  }

  function readRouteRow(stub: DurableObjectStub<SandboxControlV2>, sessionId: string) {
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
      return rows[0] ?? null;
    });
  }

  it.each([{ secretValue: SECRET_VALUE }, { secretValue: 'x'.repeat(10000) }])(
    'delivers profile collections and secrets without persisting plaintext',
    async ({ secretValue }) => {
      const { publicKey, privateKey } = generateSecretsKeyPair();
      const envelope = encryptWithPublicKey(secretValue, publicKey);
      const provider = createFakeProvider();
      const peer = new FakeSessionPeer();
      const stub = await startSecrets(provider, privateKey, peer);
      const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
      const input = secretsPrepareInput(sessionId, { DATABASE_URL: envelope });
      const profile = {
        runtimeSkills: [
          { name: 'review', rawMarkdown: '# Review', files: { 'guide.txt': 'guide' } },
        ],
        runtimeAgents: [{ slug: 'reviewer', name: 'Reviewer', config: { prompt: 'Review' } }],
        kiloCommands: [{ name: 'review-now', template: 'Review now' }],
      };
      await stub.prepare({
        ...input,
        spec: { ...input.spec, ...profile, runtimeIsolation: 'per-session' },
      });

      const wrapper = await connectHello(provider, true);
      const frame = await wrapper.next();
      if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
      expect(frame.spec.env?.DATABASE_URL).toBe(secretValue);
      expect(frame.spec.secretEnvKeys).toEqual(['DATABASE_URL']);
      expect(frame.spec).toMatchObject(profile);
      expect(frame.spec.runtimeIsolation).toBeUndefined();

      const row = await readRouteRow(stub, sessionId);
      expect(row?.spec ?? '').not.toContain(secretValue);
      expect(row?.spec ?? '').not.toContain('secretEnvKeys');
      expect(row?.credential_source ?? '').toContain(envelope.encryptedData);
      expect(row?.credential_source ?? '').not.toContain(secretValue);
    }
  );

  it('fails without sending when the wrapper did not advertise named-secret redaction', async () => {
    const { publicKey, privateKey } = generateSecretsKeyPair();
    const envelope = encryptWithPublicKey(SECRET_VALUE, publicKey);
    const provider = createFakeProvider();
    const peer = new FakeSessionPeer();
    const stub = await startSecrets(provider, privateKey, peer);
    const sessionId = 'workspace_22222222-2222-4222-8222-222222222222';
    await stub.prepare(secretsPrepareInput(sessionId, { DATABASE_URL: envelope }));

    const { result: wrapper, failures } = await captureRouteFailures(async () => {
      const wrapper = await connectHello(provider, false);
      await waitFor(() =>
        expect(peer.routeUpdatesFor(sessionId)).toContainEqual(
          expect.objectContaining({ state: 'failed', reason: 'workspace_setup_failed' })
        )
      );
      return wrapper;
    });
    expect(failures).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        reason: 'workspace_setup_failed',
        stage: 'wrapper_redaction_unsupported',
      })
    );
    expect(await wrapper.next(250)).toBeNull();
    expect(await readRouteRow(stub, sessionId)).toMatchObject({
      state: 'failed',
      reason: 'workspace_setup_failed',
    });
  });

  it('sends skills.sh source references to a wrapper that advertises installation', async () => {
    const provider = createFakeProvider();
    const peer = new FakeSessionPeer();
    const stub = await startSecrets(provider, undefined, peer);
    const sessionId = 'workspace_77777777-7777-4777-8777-777777777777';
    await stub.prepare(
      skillsPrepareInput(sessionId, [{ name: 'find-skills', source: 'vercel-labs/skills' }])
    );

    const wrapper = await connectHello(provider, true, true);
    const frame = await wrapper.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(frame.spec.runtimeSkills).toEqual([
      { name: 'find-skills', source: 'vercel-labs/skills' },
    ]);
  });

  it('keeps bundle-only skills compatible with a wrapper that does not advertise installation', async () => {
    const provider = createFakeProvider();
    const peer = new FakeSessionPeer();
    const stub = await startSecrets(provider, undefined, peer);
    const sessionId = 'workspace_88888888-8888-4888-8888-888888888888';
    await stub.prepare(
      skillsPrepareInput(sessionId, [{ name: 'review', rawMarkdown: '# Review' }])
    );

    const wrapper = await connectHello(provider, true, false);
    const frame = await wrapper.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(frame.spec.runtimeSkills).toEqual([{ name: 'review', rawMarkdown: '# Review' }]);
  });

  it('fails without sending when a wrapper does not advertise skills.sh installation', async () => {
    const provider = createFakeProvider();
    const peer = new FakeSessionPeer();
    const stub = await startSecrets(provider, undefined, peer);
    const sessionId = 'workspace_99999999-9999-4999-8999-999999999999';
    await stub.prepare(
      skillsPrepareInput(sessionId, [{ name: 'find-skills', source: 'vercel-labs/skills' }])
    );

    const { result: wrapper, failures } = await captureRouteFailures(async () => {
      const wrapper = await connectHello(provider, true, false);
      await waitFor(() =>
        expect(peer.routeUpdatesFor(sessionId)).toContainEqual(
          expect.objectContaining({ state: 'failed', reason: 'workspace_setup_failed' })
        )
      );
      return wrapper;
    });
    expect(failures).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        reason: 'workspace_setup_failed',
        stage: 'wrapper_skills_sh_unsupported',
      })
    );
    expect(await wrapper.next(250)).toBeNull();
    expect(await readRouteRow(stub, sessionId)).toMatchObject({
      state: 'failed',
      reason: 'workspace_setup_failed',
    });
  });

  it('sends a frame without redaction when every secret key is restored or dropped', async () => {
    const { publicKey, privateKey } = generateSecretsKeyPair();
    const envelope = encryptWithPublicKey(SECRET_VALUE, publicKey);
    const provider = createFakeProvider();
    const peer = new FakeSessionPeer();
    const stub = await startSecrets(provider, privateKey, peer);
    const sessionId = 'workspace_66666666-6666-4666-8666-666666666666';
    // The grant does not project this key, so the overlay drops it and no secret
    // value reaches the frame; a wrapper without named-secret redaction can still
    // receive the frame.
    await stub.prepare(secretsPrepareInput(sessionId, { KILOCODE_ORGANIZATION_ID: envelope }));

    const wrapper = await connectHello(provider, false);
    const frame = await wrapper.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(frame.spec.secretEnvKeys).toBeUndefined();
    expect(frame.spec.env?.KILOCODE_ORGANIZATION_ID).toBeUndefined();
    expect(JSON.stringify(peer.routeUpdatesFor(sessionId))).not.toContain(SECRET_VALUE);
  });

  it('fails without sending when secrets cannot be decrypted, leaking no value', async () => {
    const { publicKey } = generateSecretsKeyPair();
    const envelope = encryptWithPublicKey(SECRET_VALUE, publicKey);
    const provider = createFakeProvider();
    const peer = new FakeSessionPeer();
    const stub = await startSecrets(provider, undefined, peer);
    const sessionId = 'workspace_33333333-3333-4333-8333-333333333333';
    await stub.prepare(secretsPrepareInput(sessionId, { DATABASE_URL: envelope }));

    const { result: wrapper, failures } = await captureRouteFailures(async () => {
      const wrapper = await connectHello(provider, true);
      await waitFor(() =>
        expect(peer.routeUpdatesFor(sessionId)).toContainEqual(
          expect.objectContaining({ state: 'failed', reason: 'workspace_setup_failed' })
        )
      );
      return wrapper;
    });
    expect(failures).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        reason: 'workspace_setup_failed',
        stage: 'frame_materialization_failed',
      })
    );
    expect(await wrapper.next(250)).toBeNull();
    expect(JSON.stringify(peer.routeUpdatesFor(sessionId))).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(await readRouteRow(stub, sessionId))).not.toContain(SECRET_VALUE);
  });

  it('fails without sending when the merged frame env exceeds the schema', async () => {
    const { publicKey, privateKey } = generateSecretsKeyPair();
    const envelope = encryptWithPublicKey('x'.repeat(10001), publicKey);
    const provider = createFakeProvider();
    const peer = new FakeSessionPeer();
    const stub = await startSecrets(provider, privateKey, peer);
    const sessionId = 'workspace_44444444-4444-4444-8444-444444444444';
    await stub.prepare(secretsPrepareInput(sessionId, { DATABASE_URL: envelope }));

    const { result: wrapper, failures } = await captureRouteFailures(async () => {
      const wrapper = await connectHello(provider, true);
      await waitFor(() =>
        expect(peer.routeUpdatesFor(sessionId)).toContainEqual(
          expect.objectContaining({ state: 'failed', reason: 'workspace_setup_failed' })
        )
      );
      return wrapper;
    });
    expect(failures).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        reason: 'workspace_setup_failed',
        stage: 'frame_materialization_failed',
      })
    );
    expect(await wrapper.next(250)).toBeNull();
  });
});

describe('SandboxControlV2 previewTarget', () => {
  const PREVIEW_OWNER = 'preview-owner';
  const PREVIEW_ORG = 'org-preview';
  const PREVIEW_WORKSPACE = 'worktree_11111111-1111-4111-8111-111111111111';
  const PREVIEW_SESSION = 'workspace_22222222-2222-4222-8222-222222222222';
  const PREVIEW_SIBLING = 'workspace_33333333-3333-4333-8333-333333333333';

  type PreviewScope = Parameters<SandboxControlV2['previewTarget']>[0];
  type PreviewRouteState = 'preparing' | 'ready' | 'failed';
  type PreviewRouteSeed = {
    sessionId: string;
    state: PreviewRouteState;
    scopeId?: string;
    orgId?: string;
    workspaceId?: string;
  };

  function previewScope(overrides: Partial<PreviewScope> = {}): PreviewScope {
    return {
      ownerId: PREVIEW_OWNER,
      organizationId: null,
      scopeId: PREVIEW_WORKSPACE,
      ...overrides,
    };
  }

  async function seedPreviewRoutes(
    stub: DurableObjectStub<SandboxControlV2>,
    routes: PreviewRouteSeed[]
  ): Promise<void> {
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('control_plane_owner', PREVIEW_OWNER);
      const db = drizzle(state.storage, { logger: false });
      for (const route of routes) {
        const spec = {
          sessionId: route.sessionId,
          kiloSessionId: `kilo-${route.sessionId}`,
          directory: `/workspace/${route.sessionId}`,
          attemptId: `${route.sessionId}-a1`,
        };
        const source = {
          userId: PREVIEW_OWNER,
          kiloSessionId: spec.kiloSessionId,
          kiloToken: 'preview-token',
          ...(route.orgId === undefined ? {} : { orgId: route.orgId }),
          ...(route.scopeId === undefined ? {} : { scopeId: route.scopeId }),
          ...(route.workspaceId === undefined ? {} : { workspaceId: route.workspaceId }),
        };
        const row = {
          session_id: route.sessionId,
          spec: JSON.stringify(spec),
          credential_source: JSON.stringify(source),
          state: route.state,
          attempt_id: spec.attemptId,
          attempt_deadline_at: route.state === 'preparing' ? Date.now() + MINUTE : null,
          reason: route.state === 'failed' ? 'preparation_timeout' : null,
          updated_at: Date.now(),
        };
        await db
          .insert(routesTable)
          .values(row)
          .onConflictDoUpdate({ target: routesTable.session_id, set: row });
      }
    });
  }

  function readPreviewRoute(stub: DurableObjectStub<SandboxControlV2>, sessionId: string) {
    return runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
      return rows[0] ?? null;
    });
  }

  async function setPreviewAllocation(
    stub: DurableObjectStub<SandboxControlV2>,
    allocation: { state: 'connected' | 'stopped'; providerRef: string | null }
  ): Promise<void> {
    await runInDurableObject(stub, async (_instance, storage) => {
      const db = drizzle(storage.storage, { logger: false });
      await db
        .update(allocationTable)
        .set({ state: allocation.state, provider_ref: allocation.providerRef })
        .where(eq(allocationTable.id, 'current'));
    });
  }

  it('answers an unrouted session as not_running and never waits on the queue', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { sandboxId: `${SANDBOX_ID}__preview` });
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('control_plane_owner', PREVIEW_OWNER)
    );
    const result = await runInDurableObject(stub, async instance => {
      const release = await holdQueue(instance, provider.adapter);
      try {
        return await beforeQueue(instance.previewTarget(previewScope()));
      } finally {
        await release();
      }
    });
    expect(result).toEqual({ status: 'not_running' });
  });

  it('resolves a connected container preview by workspace scope across absent, failed and preparing routes', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    await connectAndHello(provider, stub);

    // A sibling route proves the workspace scope; the viewed chat has no route.
    await seedPreviewRoutes(stub, [
      { sessionId: PREVIEW_SIBLING, state: 'failed', scopeId: PREVIEW_WORKSPACE },
    ]);
    expect(await readPreviewRoute(stub, PREVIEW_SESSION)).toBeNull();
    await expect(stub.previewTarget(previewScope())).resolves.toMatchObject({
      status: 'ok',
      coordinates: { provider: 'cloudflare-containers', logicalSandboxId: SANDBOX_ID },
    });

    // The viewed chat's own route is failed, then preparing. Route state is
    // never readiness: the same connected allocation stays resolvable.
    await seedPreviewRoutes(stub, [
      { sessionId: PREVIEW_SESSION, state: 'failed', scopeId: PREVIEW_WORKSPACE },
    ]);
    const failed = await readPreviewRoute(stub, PREVIEW_SESSION);
    await expect(stub.previewTarget(previewScope())).resolves.toMatchObject({ status: 'ok' });

    await seedPreviewRoutes(stub, [
      { sessionId: PREVIEW_SESSION, state: 'preparing', scopeId: PREVIEW_WORKSPACE },
    ]);
    await expect(stub.previewTarget(previewScope())).resolves.toMatchObject({ status: 'ok' });

    expect(provider.createCalls).toBe(1);
    expect(await readPreviewRoute(stub, PREVIEW_SIBLING)).toMatchObject({ state: 'failed' });
    expect(failed).toMatchObject({ state: 'failed' });
  });

  it('denies a foreign owner, organization or workspace and reports stopped or missing refs', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    await connectAndHello(provider, stub);
    await seedPreviewRoutes(stub, [
      {
        sessionId: PREVIEW_SESSION,
        state: 'failed',
        scopeId: PREVIEW_WORKSPACE,
        orgId: PREVIEW_ORG,
        workspaceId: PREVIEW_WORKSPACE,
      },
    ]);
    const seeded = await readPreviewRoute(stub, PREVIEW_SESSION);

    await expect(
      stub.previewTarget(previewScope({ organizationId: PREVIEW_ORG }))
    ).resolves.toMatchObject({ status: 'ok' });
    await expect(
      stub.previewTarget(previewScope({ ownerId: 'other-owner', organizationId: PREVIEW_ORG }))
    ).resolves.toEqual({ status: 'not_running' });
    await expect(
      stub.previewTarget(previewScope({ organizationId: 'other-org' }))
    ).resolves.toEqual({ status: 'not_running' });
    await expect(
      stub.previewTarget(
        previewScope({
          scopeId: 'worktree_99999999-9999-4999-8999-999999999999',
        })
      )
    ).resolves.toEqual({ status: 'not_running' });

    await setPreviewAllocation(stub, { state: 'connected', providerRef: null });
    await expect(
      stub.previewTarget(previewScope({ organizationId: PREVIEW_ORG }))
    ).resolves.toEqual({ status: 'not_running' });

    await setPreviewAllocation(stub, { state: 'stopped', providerRef: 'stopped-ref' });
    await expect(
      stub.previewTarget(previewScope({ organizationId: PREVIEW_ORG }))
    ).resolves.toEqual({ status: 'not_running' });

    // The passive read never prepares a route or starts another allocation.
    expect(provider.createCalls).toBe(1);
    expect(await readPreviewRoute(stub, PREVIEW_SESSION)).toEqual(seeded);
  });

  it('answers an unrouted preview service inquiry as not_running and never waits on the queue', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { sandboxId: `${SANDBOX_ID}__preview_services` });
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('control_plane_owner', PREVIEW_OWNER)
    );
    const result = await runInDurableObject(stub, async instance => {
      const release = await holdQueue(instance, provider.adapter);
      try {
        return await beforeQueue(instance.previewServices(previewScope()));
      } finally {
        await release();
      }
    });
    expect(result).toEqual({ services: [], status: 'not_running' });
  });
});

describe('SandboxControlV2 commit-read timeout', () => {
  const SESSION_ID = 'workspace_33333333-3333-4333-8333-333333333333';
  const WORKSPACE_ID = 'worktree_00000000-0000-4000-8000-000000000001';

  const diskAllocation = (allocationId: string) => ({
    allocationId,
    runtimeIdentity: JSON.stringify({ mode: 'downloaded', image: 'runtime-free' }),
    owner: {
      sandboxId: SANDBOX_ID,
      workspaceId: WORKSPACE_ID,
      directory: '/workspace/app',
      userId: 'user-1',
    },
    restore: { sourceAllocationId: 'alloc-source', confirmed: true },
  });

  async function seedDiskAllocation(
    stub: DurableObjectStub<SandboxControlV2>,
    allocationId: string
  ): Promise<void> {
    await runInDurableObject(stub, (_instance, state) => {
      writeWorkspaceSnapshotAllocation(
        drizzle(state.storage, { logger: false }),
        diskAllocation(allocationId)
      );
    });
  }

  function readDiskAllocation(stub: DurableObjectStub<SandboxControlV2>) {
    return runInDurableObject(stub, (_instance, state) =>
      readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }))
    );
  }

  it('passes the gate to the launch env only when the Worker opts in', async () => {
    const cases = [
      { sandboxId: `${SANDBOX_ID}__commit_gate_absent`, gate: undefined, expected: undefined },
      { sandboxId: `${SANDBOX_ID}__commit_gate_zero`, gate: '0', expected: undefined },
      { sandboxId: `${SANDBOX_ID}__commit_gate_on`, gate: '1', expected: '1' },
    ] as const;

    for (const scenario of cases) {
      const provider = createFakeProvider();
      const stub = sandboxNamespace.getByName(scenario.sandboxId);
      await runInDurableObject(stub, instance => {
        setEnv(instance, { CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE: scenario.gate });
      });

      await startAllocation(provider, {
        sandboxId: scenario.sandboxId,
        preparingRoute: `workspace_gate_${scenario.sandboxId}`,
      });
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      expect(provider.launchEnvs[0]?.CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE).toBe(
        scenario.expected
      );
    }
  });

  it('preserves a commit-read timeout across the snapshot restore handler and the passive view', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: SESSION_ID });
    await awaitStarting(provider, stub);
    const { wrapper, allocationId } = await connectAndHello(provider, stub);
    await seedDiskAllocation(stub, allocationId);

    const frame = {
      type: 'session.failed' as const,
      sessionId: SESSION_ID,
      step: 'restore' as const,
      reason: 'workspace_setup_failed' as const,
      subtype: 'commit_read_timeout' as const,
    };
    const { failures } = await captureRouteFailures(async () => {
      wrapper.send(frame);
      await waitFor(async () =>
        expect((await stub.status({ sessionId: SESSION_ID })).view.state).toBe('failed')
      );
      // A retransmit of the same frame must not add a second canonical diagnostic.
      wrapper.send(frame);
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(failures).toEqual([
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        stage: 'wrapper_reported',
        reason: 'workspace_setup_failed',
        subtype: 'commit_read_timeout',
        attemptId: `${SESSION_ID}-a1`,
      }),
    ]);
    // The passive failed view is read back from the persisted subtype column.
    await expect(stub.status({ sessionId: SESSION_ID })).resolves.toMatchObject({
      view: {
        state: 'failed',
        reason: 'workspace_setup_failed',
        subtype: 'commit_read_timeout',
      },
    });
    // Recovery record and the no-relaunch behavior are unchanged: the restore
    // provenance is kept and the failure only adds the recovery entry.
    const disk = await readDiskAllocation(stub);
    expect(disk?.restore).toMatchObject({ sourceAllocationId: 'alloc-source', confirmed: true });
    expect(disk?.recovery).toMatchObject({
      allocationId,
      reason: 'workspace_wrapper_failed',
    });
  });

  it('keeps other restore failures on the snapshot-start subtype', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: SESSION_ID });
    await awaitStarting(provider, stub);
    const { wrapper, allocationId } = await connectAndHello(provider, stub);
    await seedDiskAllocation(stub, allocationId);

    const { failures } = await captureRouteFailures(async () => {
      wrapper.send({
        type: 'session.failed',
        sessionId: SESSION_ID,
        step: 'restore',
        reason: 'workspace_setup_failed',
        subtype: 'git_clone_timeout',
      });
      await waitFor(async () =>
        expect((await stub.status({ sessionId: SESSION_ID })).view.state).toBe('failed')
      );
    });

    expect(failures).toEqual([
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        stage: 'wrapper_reported',
        subtype: 'workspace_snapshot_start_failed',
      }),
    ]);
    await expect(stub.status({ sessionId: SESSION_ID })).resolves.toMatchObject({
      view: { state: 'failed', subtype: 'workspace_snapshot_start_failed' },
    });
  });
});

describe('SandboxControlV2 alarm fault isolation', () => {
  it('keeps arming the alarm when one obligation throws', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { sandboxId: 'sbx__alarm_fault_isolation' });
    await awaitStarting(provider, stub);
    // The first untagged socket read of the alarm is the unbound-socket sweep; the
    // failure log below names the obligation it reached.
    await runInDurableObject(stub, (_instance, state) => {
      const getWebSockets = state.getWebSockets.bind(state);
      let failed = false;
      state.getWebSockets = (tag?: string) => {
        if (tag === undefined && !failed) {
          failed = true;
          throw new Error('socket sweep unavailable');
        }
        return getWebSockets(tag);
      };
    });
    const failures = vi.spyOn(logger, 'withFields');

    await alarmAt(stub);

    expect(failures).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnosticEvent: 'sandbox_alarm_obligation_failed',
        obligation: 'expire-unbound-sockets',
      })
    );
    expect(await readAlarm(stub)).not.toBeNull();
  });
});
