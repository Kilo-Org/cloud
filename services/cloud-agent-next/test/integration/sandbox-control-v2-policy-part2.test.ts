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
  encryptWithPublicKey,
  env,
  eq,
  generateKeyPairSync,
  holdQueue,
  installFakeProvider,
  installFakeSandboxEnv,
  launchIdentity,
  logger,
  readAlarm,
  readWorkspaceSnapshotAllocation,
  registerSandboxControlV2Cleanup,
  routesTable,
  runInDurableObject,
  sandboxNamespace,
  setEnv,
  startAllocation,
  waitFor,
  writeWorkspaceSnapshotAllocation,
} from './helpers/sandbox-control-v2-test-support.js';
import type {
  FakeProvider,
  RuntimeSkillInput,
  SandboxControlV2,
} from './helpers/sandbox-control-v2-test-support.js';

registerSandboxControlV2Cleanup();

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
