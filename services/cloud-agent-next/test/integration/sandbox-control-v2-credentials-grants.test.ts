import { describe, expect, it, vi } from 'vitest';
import {
  FakeWrapper,
  LEGACY_KILO_SESSION,
  LEGACY_SCOPE,
  LEGACY_SESSION,
  LOCAL_KILO_TARGETS,
  NATIVE_GIT_TOKEN,
  NATIVE_KILO_TOKEN,
  OUTBOUND_CONTAINER_ID,
  SANDBOX_ID,
  SCM_REPOSITORIES,
  SESSION,
  SESSION_NEXT,
  SandboxControlV2,
  TIMERS,
  WORKER_TARGET,
  allocationTable,
  b64url,
  createFakeCredentialBroker,
  createFakeProvider,
  createScmBroker,
  credentialSourceFromMetadata,
  credentialsSource,
  deleteRoute,
  drizzle,
  eq,
  expireAllocation,
  fakeOutboundContainerId,
  hasRuntimeCredentialProxy,
  installFakeProvider,
  kiloSessionIdFor,
  legacyGrant,
  listScopeGrants,
  logger,
  patchGrant,
  prepareInput,
  prepareWarmRoute,
  promptPayload,
  readRouteRow,
  readScopeGrant,
  reconstructPreB,
  registerSandboxControlV2CredentialsCleanup,
  restart,
  routeSpec,
  routesTable,
  runInDurableObject,
  runtimeAuthorizedKiloToken,
  scopeGrants,
  sessionCredentialGrantSchema,
  setEnv,
  setGrantExpiry,
  setup,
  waitFor,
} from './helpers/sandbox-control-v2-credentials-test-support.js';

registerSandboxControlV2CredentialsCleanup();

describe('shared admission persistence', () => {
  it('renews expired capability material through the real DO and preserves its alias', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    await prepareWarmRoute(stub, provider);
    const initial = sessionCredentialGrantSchema.parse(
      JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}')
    );
    if (!initial.scm?.alias || !initial.scm.capability || !initial.outboundContainerId)
      throw new Error('missing bound SCM grant');
    const alias = initial.scm.alias;
    await patchGrant(stub, SESSION, value => {
      const current = sessionCredentialGrantSchema.parse(value);
      if (!current.scm?.capability) throw new Error('missing capability');
      return {
        ...current,
        scm: {
          ...current.scm,
          capability: {
            ...current.scm.capability,
            issuedAt: Date.now() - 60_000,
            expiresAt: Date.now() - 1000,
          },
        },
      };
    });
    const beforeIssued = broker.githubIssued();
    const url = 'https://github.com/acme/widgets.git/info/refs';
    expect(
      await stub.resolveCredential({
        credential: alias,
        outboundContainerId: initial.outboundContainerId,
        url,
        method: 'GET',
      })
    ).not.toBeNull();
    expect(broker.githubIssued()).toBe(beforeIssued + 1);
    await runInDurableObject(stub, async (instance, state) => {
      const reconstructed = new SandboxControlV2(state, instance.env);
      await reconstructed.getAllocationState();
      const persisted = listScopeGrants(drizzle(state.storage));
      expect(persisted).toHaveLength(1);
      expect(persisted[0].scm?.alias).toBe(alias);
      expect(persisted[0].scm?.capability?.credential).not.toBe(
        initial.scm?.capability?.credential
      );
      expect(persisted[0].scm?.capability?.expiresAt).toBeGreaterThan(Date.now());
    });
  });
});

describe('SandboxControlV2 credentials (B3)', () => {
  it('retires a saved direct allocation before replacing it with containment', async () => {
    const provider = createFakeProvider();
    let stops = 0;
    provider.adapter.stop = async () => {
      stops += 1;
      return 'terminal';
    };
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);
    await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage);
      const allocation = db.select().from(allocationTable).get();
      if (!allocation?.provider_pin) throw new Error('Missing provider pin');
      const pin = JSON.parse(allocation.provider_pin);
      db.update(allocationTable)
        .set({
          provider_pin: JSON.stringify({ ...pin, containment: { kilocode: false, github: false } }),
        })
        .where(eq(allocationTable.id, 'current'))
        .run();
      const reconstructed = new SandboxControlV2(state, instance.env);
      installFakeProvider(reconstructed, provider.adapter);
      Object.assign(reconstructed, {
        organizationMembershipFor: async () => true,
        sessionPeerFor: () => ({
          onRoute: async () => {},
          onEvents: async () => {},
          onOutcome: async () => {},
        }),
      });
      expect((await reconstructed.getAllocationState()).kind).toBe('stopping');
      expect(db.select().from(scopeGrants).all()).toEqual([]);
      expect(
        await reconstructed.deliver({
          sessionId: SESSION,
          messages: [promptPayload('msg_direct_upgrade')],
        })
      ).toBe('not_ready');
      expect(stops).toBe(0);
      await reconstructed.alarm();
      await waitFor(async () =>
        expect((await reconstructed.getAllocationState()).kind).toBe('stopped')
      );
      await reconstructed.prepare(prepareInput(SESSION));
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
      expect(stops).toBe(1);
      expect(provider.intents[1]?.containment).toEqual({
        kilocode: true,
        github: true,
        worktreeScoped: true,
      });
    });
  });

  it('retires pre-B generation-2 JSON grants and recovers modern shared sends', async () => {
    const provider = createFakeProvider();
    let stopCalls = 0;
    provider.adapter.stop = async () => {
      stopCalls += 1;
      return 'terminal';
    };
    const stub = await setup(provider, createFakeCredentialBroker(), {
      WORKER_URL: WORKER_TARGET,
    });
    const input = (sessionId: string) =>
      prepareInput(
        sessionId,
        {
          ...credentialsSource(sessionId),
          scopeId: 'upgrade_shared',
        },
        {
          ...routeSpec(sessionId),
          directory: '/workspace/upgrade_shared',
          runtimeIsolation: 'per-session' as const,
        }
      );
    const { wrapper, prepareFrame } = await prepareWarmRoute(stub, provider, input(SESSION));
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing old preparation');
    await stub.prepare(input(SESSION_NEXT));
    expect((await wrapper.next())?.type).toBe('session.prepare');
    await reconstructPreB(stub, provider, async (reconstructed, updates, state) => {
      expect(
        await reconstructed.deliver({
          sessionId: SESSION,
          messages: [promptPayload('msg_upgrade')],
        })
      ).toBe('not_ready');
      expect((await reconstructed.status({ sessionId: SESSION })).view.state).toBe('failed');
      expect((await reconstructed.status({ sessionId: SESSION_NEXT })).view.state).toBe('failed');
      expect((await reconstructed.getAllocationState()).kind).toBe('stopping');
      expect(stopCalls).toBe(0);
      const retiredState = await reconstructed.getAllocationState();
      expect(retiredState).toMatchObject({ stopAttempt: 1, stopPending: true });
      const db = drizzle(state.storage);
      expect(db.select().from(scopeGrants).all()).toEqual([]);
      expect(
        db
          .select()
          .from(routesTable)
          .all()
          .every(route => route.grant === null && route.state === 'failed')
      ).toBe(true);
      const resumed = await restart(reconstructed, state, fresh =>
        installFakeProvider(fresh, provider.adapter)
      );
      expect(await resumed.getAllocationState()).toEqual(retiredState);
      await waitFor(() =>
        expect(updates.map(entry => [entry.sessionId, entry.update.state])).toEqual([
          [SESSION, 'lost'],
          [SESSION_NEXT, 'failed'],
        ])
      );
      expect(
        updates.every(
          entry => 'reason' in entry.update && entry.update.reason === 'agent_restarted'
        )
      ).toBe(true);
      expect(
        await reconstructed.resolveCredential({
          credential: prepareFrame.credentials.kilo.token,
          outboundContainerId: OUTBOUND_CONTAINER_ID,
          url: 'https://api.kilo.ai/api/openrouter/chat/completions',
          method: 'POST',
        })
      ).toBeNull();
      expect(
        await reconstructed.getRuntimeCredentialProxyFence({
          ownerId: 'user_123',
          sessionId: SESSION,
          kiloSessionId: kiloSessionIdFor(SESSION),
          directory: '/workspace/upgrade_shared',
        })
      ).toBeNull();
      const view = await reconstructed.prepare(input(SESSION));
      expect(view.state).toBe('preparing');
      await reconstructed.alarm();
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
      expect(stopCalls).toBe(1);
      expect((await reconstructed.getAllocationState()).kind).toBe('starting');
    });
    const launch = provider.launchEnvs[1];
    if (launch === undefined) throw new Error('missing upgraded launch');
    const replacement = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    await replacement.hello({
      wrapperId: 'wr_upgrade',
      allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
    });
    const reconnectedFrames = [await replacement.next(), await replacement.next()];
    expect(reconnectedFrames.find(frame => frame?.type === 'session.release')).toEqual({
      type: 'session.release',
      sessionId: SESSION_NEXT,
    });
    const first = reconnectedFrames.find(frame => frame?.type === 'session.prepare');
    if (first?.type !== 'session.prepare') throw new Error('missing upgraded preparation');
    expect(first.credentials.kilo.token === prepareFrame.credentials.kilo.token).toBe(false);
    expect(Boolean(first.credentials.proxy?.handle)).toBe(true);
    replacement.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: SESSION })).view.state).toBe('ready')
    );
    expect(
      await stub.deliver({
        sessionId: SESSION,
        messages: [promptPayload('msg_upgrade_recovered')],
      })
    ).toBe('sent');
    expect((await replacement.next())?.type).toBe('session.prompt');
    expect((await stub.prepare(input(SESSION_NEXT))).state).toBe('preparing');
    const second = await replacement.next();
    if (second?.type !== 'session.prepare') throw new Error('missing upgraded sibling preparation');
    expect(second.credentials.kilo.token === first.credentials.kilo.token).toBe(true);
    replacement.send({ type: 'session.ready', sessionId: SESSION_NEXT });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: SESSION_NEXT })).view.state).toBe('ready')
    );
    const resolve = (url: string, credential = first.credentials.kilo.token, method = 'POST') =>
      stub.resolveCredential({
        credential,
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url,
        method,
      });
    expect(first.credentials.proxy?.handle === second.credentials.proxy?.handle).toBe(false);
    expect(await resolve('https://api.kilo.ai/api/openrouter/chat/completions')).toBeNull();
    await stub.release({ sessionId: SESSION });
    expect((await stub.getAllocationState()).kind).toBe('connected');
    expect(
      await resolve(
        'https://github.com/acme/widgets.git/info/refs',
        first.credentials.git?.token,
        'GET'
      )
    ).not.toBeNull();
    await runInDurableObject(stub, async (instance, state) => {
      const again = new SandboxControlV2(state, instance.env);
      expect((await again.status({ sessionId: SESSION_NEXT })).view.state).toBe('ready');
      expect(await state.storage.get('control_plane_generation')).toBe(2);
      expect(drizzle(state.storage).select().from(scopeGrants).all()).toHaveLength(1);
    });
  });

  it('retires a credential-bearing ready route with a missing canonical owner', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);
    await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage);
      const row = db.select().from(routesTable).get();
      if (row?.grant == null) throw new Error('missing route reference');
      db.delete(scopeGrants).where(eq(scopeGrants.id, row.grant)).run();
      const reconstructed = new SandboxControlV2(state, instance.env);
      installFakeProvider(reconstructed, provider.adapter);
      expect((await reconstructed.status({ sessionId: SESSION })).view.state).toBe('failed');
      expect(
        await reconstructed.deliver({
          sessionId: SESSION,
          messages: [promptPayload('msg_missing_owner')],
        })
      ).toBe('not_ready');
    });
  });

  it('does not retire a healthy canonical sibling for an already-failed retired scope reference', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);
    await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage);
      const row = db.select().from(routesTable).get();
      if (row === undefined) throw new Error('missing route fixture');
      db.insert(routesTable)
        .values({
          ...row,
          session_id: SESSION_NEXT,
          spec: JSON.stringify(routeSpec(SESSION_NEXT)),
          grant: 'retired_scope:legacy',
          state: 'failed',
          reason: 'agent_unavailable',
          credential_source: JSON.stringify(credentialsSource(SESSION_NEXT)),
        })
        .run();
      const reconstructed = new SandboxControlV2(state, instance.env);
      installFakeProvider(reconstructed, provider.adapter);
      expect((await reconstructed.status({ sessionId: SESSION })).view.state).toBe('ready');
      expect((await reconstructed.getAllocationState()).kind).toBe('connected');
      expect(db.select().from(scopeGrants).all()).toHaveLength(1);
    });
  });

  it('reconstructs one persisted scope owner without credential copies on its routes', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const input = (sessionId: string) =>
      prepareInput(
        sessionId,
        { ...credentialsSource(sessionId), scopeId: 'shared_worktree' },
        { ...routeSpec(sessionId), directory: '/workspace/shared_worktree' }
      );
    await prepareWarmRoute(stub, provider, input(SESSION));
    await stub.prepare(input(SESSION_NEXT));
    await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      expect(db.select().from(scopeGrants).all()).toHaveLength(1);
      expect(db.select({ grant: routesTable.grant }).from(routesTable).all()).toEqual([
        { grant: 'shared_worktree:runtime' },
        { grant: 'shared_worktree:runtime' },
      ]);
      const grant = readScopeGrant(db, 'shared_worktree:runtime');
      if (!grant?.scm?.alias) throw new Error('missing canonical grant');
      const reconstructed = new SandboxControlV2(state, instance.env);
      expect((await reconstructed.status({ sessionId: SESSION })).view.state).toBe('ready');
      expect(
        await reconstructed.resolveCredential({
          credential: grant.scm.alias,
          outboundContainerId: OUTBOUND_CONTAINER_ID,
          url: 'https://github.com/acme/widgets.git/info/refs',
          method: 'POST',
        })
      ).not.toBeNull();
      expect(db.select().from(scopeGrants).all()).toHaveLength(1);
    });
  });

  it.each(['organization', 'repository', 'legacy backing authorization'])(
    'fails incompatible same-scope %s closed without changing the live owner',
    async kind => {
      const provider = createFakeProvider();
      const stub = await setup(provider, createFakeCredentialBroker(), {
        WORKER_URL: WORKER_TARGET,
      });
      const input = (sessionId: string) =>
        prepareInput(
          sessionId,
          { ...credentialsSource(sessionId), scopeId: 'shared_worktree' },
          { ...routeSpec(sessionId), directory: '/workspace/shared_worktree' }
        );
      await prepareWarmRoute(stub, provider, input(SESSION));
      const before = (await readRouteRow(stub, SESSION))?.grant;
      const next = input(SESSION_NEXT);
      if (kind === 'organization') next.credentials.orgId = 'org_other';
      if (kind === 'repository')
        next.credentials.repository = { type: 'github', repo: 'acme/private' };
      if (kind === 'legacy backing authorization')
        next.credentials.kiloToken = 'different-user-authority';
      expect((await stub.prepare(next)).state).toBe('failed');
      expect((await readRouteRow(stub, SESSION))?.grant === before).toBe(true);
      expect((await stub.status({ sessionId: SESSION })).view.state).toBe('ready');
    }
  );

  it('retires physical aliases and rebinds a preparing route without resetting its attempt', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const first = await prepareWarmRoute(stub, provider);
    if (first.prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare');
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .update(routesTable)
        .set({ state: 'preparing' })
        .where(eq(routesTable.session_id, SESSION))
        .run();
    });
    const before = await readRouteRow(stub, SESSION);
    first.wrapper.close();
    await expireAllocation(stub);
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
    expect(
      await stub.resolveCredential({
        credential: first.prepareFrame.credentials.git?.token ?? 'missing-alias',
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs',
        method: 'GET',
      })
    ).toBeNull();
    const launch = provider.launchEnvs[1];
    if (!launch) throw new Error('missing replacement launch');
    const replacement = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL,
    });
    expect(
      (
        await replacement.hello({
          wrapperId: 'wr_replacement',
          allocationId: launch.CONTROL_PLANE_ALLOCATION_ID,
        })
      )?.type
    ).toBe('welcome');
    const prepared = await replacement.next();
    if (prepared?.type !== 'session.prepare') throw new Error('missing replacement prepare');
    expect(prepared.credentials.kilo.token === first.prepareFrame.credentials.kilo.token).toBe(
      false
    );
    const after = await readRouteRow(stub, SESSION);
    expect(after?.attempt_id).toBe(before?.attempt_id);
    expect(after?.attempt_deadline_at).toBe(before?.attempt_deadline_at);
    expect(
      await stub.resolveCredential({
        credential: prepared.credentials.git?.token ?? 'missing-alias',
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs',
        method: 'GET',
      })
    ).not.toBeNull();
  });

  it('keeps old preparation aliases when an expired attempt retries before the old wrapper finishes', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const { wrapper, prepareFrame } = await prepareWarmRoute(stub, provider);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    await runInDurableObject(stub, async (instance, state) => {
      drizzle(state.storage)
        .update(routesTable)
        .set({ state: 'preparing', attempt_deadline_at: Date.now() - 1 })
        .where(eq(routesTable.session_id, SESSION))
        .run();
      await instance.alarm();
    });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: SESSION })).view.state).toBe('failed')
    );
    expect(await wrapper.next()).toEqual({ type: 'session.release', sessionId: SESSION });
    await stub.prepare(prepareInput(SESSION));
    const next = await wrapper.next();
    if (next?.type !== 'session.prepare') throw new Error('missing retry prepare');
    expect(next.spec.attemptId).not.toBe(prepareFrame.spec.attemptId);
    expect(next.credentials.kilo.token === prepareFrame.credentials.kilo.token).toBe(true);
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () =>
      expect((await stub.status({ sessionId: SESSION })).view).toEqual({
        state: 'ready',
        attemptId: next.spec.attemptId,
      })
    );
    expect(
      await stub.resolveCredential({
        credential: prepareFrame.credentials.git?.token ?? 'missing-alias',
        outboundContainerId: OUTBOUND_CONTAINER_ID,
        url: 'https://github.com/acme/widgets.git/info/refs',
        method: 'GET',
      })
    ).not.toBeNull();
  });

  it('cold prepare on the default provider issues a grant and starts the sandbox', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);

    const view = await stub.prepare(prepareInput(SESSION));
    expect(view).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });

    // The route and its grant exist before the sandbox is created, and the cold
    // prepare must not throw on the missing provider ref (B3 review 1).
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('preparing');
    expect(row?.grant).not.toBeNull();
    const grant = JSON.parse(row?.grant ?? '{}') as { outboundContainerId?: string };
    expect(grant.outboundContainerId).toBe(OUTBOUND_CONTAINER_ID);

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const state = await stub.getAllocationState();
    expect(state.kind).not.toBe('stopped');
  });

  it('prepares a botRuntime session with a UTS bot lease JWT without credential_upgrade_required', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const botLeaseToken =
      `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.` +
      `${b64url(
        JSON.stringify({
          workflow_grant: true,
          workflow_root: '11111111-1111-4111-8111-111111111111',
          sid: '22222222-2222-4222-8222-222222222222',
          sub: 'user_123',
          aud: 'kilo-gateway',
          scope: 'kilo-gateway:inference',
        })
      )}.bot-lease-sig`;
    const source = credentialSourceFromMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: SESSION, userId: 'user_123', createdOnPlatform: 'slack' },
      auth: {
        kilocodeToken: botLeaseToken,
        kiloSessionId: kiloSessionIdFor(SESSION),
        botRuntime: true,
      },
      repository: { type: 'git', url: 'https://gitlab.com/acme/widgets.git' },
      lifecycle: { version: 1, timestamp: Date.now() },
    });

    const { wrapper, prepareFrame } = await prepareWarmRoute(
      stub,
      provider,
      prepareInput(SESSION, source)
    );
    try {
      const row = await readRouteRow(stub, SESSION);
      expect(row?.state).toBe('ready');
      expect(row?.grant).not.toBeNull();
      const parsedGrant = sessionCredentialGrantSchema.parse(JSON.parse(row?.grant ?? '{}'));
      expect(parsedGrant.kilo.runtimeCredentialKind).toBe('bot-runtime');
      expect(hasRuntimeCredentialProxy(parsedGrant)).toBe(true);

      expect(prepareFrame?.type).toBe('session.prepare');
      if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
      expect(prepareFrame.spec.sessionId).toBe(SESSION);
      expect(prepareFrame.credentials?.kilo.token).toBe(parsedGrant.kilo.alias);
      expect(prepareFrame.spec.kilo?.token).toBe(parsedGrant.kilo.alias);
      expect(JSON.stringify(prepareFrame)).not.toContain(botLeaseToken);
    } finally {
      wrapper.close();
    }
  });

  it('denies a containment-off selection with a legacy user token', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const source = credentialsSource(SESSION, {
      kiloToken: NATIVE_KILO_TOKEN,
      repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
    });

    const view = await stub.prepare({
      ...prepareInput(SESSION, source),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        containment: { kilocode: false, github: false },
      },
    });
    expect(view).toMatchObject({ state: 'failed', reason: 'credential_upgrade_required' });

    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    expect(provider.intents).toHaveLength(0);
    expect(JSON.stringify(row)).not.toContain(NATIVE_KILO_TOKEN);
  });

  it('rejects preparation when mandatory containment namespaces are missing', async () => {
    // Reproduces the deployed e2e Worker: containment is off and the containment
    // container classes are stripped from the config. A session-bound runtime
    // proxy is the only safe Kilo credential path here.
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker, {
      WORKER_URL: 'https://api.kilo.ai',
    });
    await runInDurableObject(stub, instance => {
      const mutableEnv = instance.env as Record<string, unknown>;
      delete mutableEnv.SANDBOX_CONTAINERS;
    });
    const source = credentialsSource(SESSION, {
      kiloToken: runtimeAuthorizedKiloToken(),
      repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
    });

    const input = {
      ...prepareInput(SESSION, source),
      sandboxSelection: {
        provider: 'cloudflare-containers' as const,
        containment: { kilocode: false, github: false },
      },
    };
    const view = await stub.prepare(input);
    expect(view).toMatchObject({ state: 'failed', reason: 'workspace_setup_failed' });
    expect(provider.intents).toHaveLength(0);
    expect((await readRouteRow(stub, SESSION))?.grant).toBeNull();
  });

  it('stays contained when the selection carries containment on', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const source = credentialsSource(SESSION, {
      repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
    });

    await stub.prepare({
      ...prepareInput(SESSION, source),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        containment: { kilocode: true, github: true },
      },
    });

    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      containmentEnabled?: boolean;
      kilo?: { alias?: string };
    };
    expect(grant.containmentEnabled).toBeUndefined();
    expect(grant.kilo?.alias).toBeDefined();
    await waitFor(() => expect(provider.intents).toHaveLength(1));
    expect(provider.intents[0]?.containment).toEqual({
      kilocode: true,
      github: true,
      worktreeScoped: true,
    });
  });

  it('denies the containment default with a legacy user token instead of issuing direct credentials', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const source = credentialsSource(SESSION, {
      kiloToken: NATIVE_KILO_TOKEN,
      repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
    });

    const view = await stub.prepare(prepareInput(SESSION, source));

    expect(view).toMatchObject({ state: 'failed', reason: 'credential_upgrade_required' });
    const row = await readRouteRow(stub, SESSION);
    expect(row?.state).toBe('failed');
    // Containment off must not resolve a containment proxy container, which the
    // e2e Worker does not bind, and must not fall back to a native user token.
    expect(row?.grant?.containmentEnabled).toBeUndefined();
    expect(provider.intents).toHaveLength(0);
    expect(JSON.stringify(row)).not.toContain(NATIVE_KILO_TOKEN);
  });

  it('rejects legacy authorization even when containment is enabled', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const input = prepareInput(
      SESSION,
      credentialsSource(SESSION, { kiloToken: NATIVE_KILO_TOKEN })
    );
    expect(await stub.prepare(input)).toMatchObject({
      state: 'failed',
      reason: 'credential_upgrade_required',
    });
    expect(provider.intents).toHaveLength(0);
    expect(broker.githubIssued()).toBe(0);
  });

  it('rejects a persisted ready legacy grant and keeps reads and cleanup available', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const { wrapper } = await prepareWarmRoute(stub, provider);
    await patchGrant(stub, SESSION, grant => {
      const kilo = grant.kilo as Record<string, unknown>;
      const { runtimeProxy: _runtimeProxy, ...oldKilo } = kilo;
      return { ...grant, kilo: { ...oldKilo, token: NATIVE_KILO_TOKEN } };
    });
    // Legacy grants use the legacy scope key, including contained grants.
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      db.update(scopeGrants)
        .set({ id: SESSION + ':legacy' })
        .where(eq(scopeGrants.id, SESSION + ':runtime'))
        .run();
      db.update(routesTable)
        .set({ grant: SESSION + ':legacy' })
        .where(eq(routesTable.session_id, SESSION))
        .run();
    });
    expect((await stub.status({ sessionId: SESSION })).view.state).toBe('ready');
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('old_ready')] })).toBe(
      'not_ready'
    );
    expect((await stub.status({ sessionId: SESSION })).view).toMatchObject({
      state: 'failed',
      reason: 'credential_upgrade_required',
    });
    expect(await wrapper.next(50)).toBeNull();
    await stub.abort({ sessionId: SESSION });
    await stub.release({ sessionId: SESSION });
    expect((await stub.status({ sessionId: SESSION })).view.state).toBe('unknown');
    await runInDurableObject(stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(scopeGrants).all()).toEqual([]);
    });
  });

  it('reads, lists, and cleans up a persisted legacy containment-off grant', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    await prepareWarmRoute(stub, provider);
    const legacy = legacyGrant({
      sessionId: LEGACY_SESSION,
      kiloSessionId: LEGACY_KILO_SESSION,
      scopeId: LEGACY_SCOPE,
      directory: '/workspace/legacy',
      targets: LOCAL_KILO_TARGETS,
    });

    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      db.insert(scopeGrants)
        .values({ id: `${LEGACY_SCOPE}:legacy`, grant: JSON.stringify(legacy) })
        .run();

      expect(readScopeGrant(db, `${LEGACY_SCOPE}:legacy`)).toMatchObject({
        containmentEnabled: false,
        scopeId: LEGACY_SCOPE,
      });
      expect(listScopeGrants(db).map(grant => grant.scopeId)).toEqual(
        expect.arrayContaining([LEGACY_SCOPE])
      );

      await deleteRoute(db, state.storage.kv, LEGACY_SESSION);

      expect(readScopeGrant(db, `${LEGACY_SCOPE}:legacy`)).toBeNull();
      expect(listScopeGrants(db).map(grant => grant.scopeId)).not.toContain(LEGACY_SCOPE);
    });
  });

  it('fails a persisted legacy containment-off grant with the upgrade stage', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createFakeCredentialBroker(), {});
    const spec = { ...routeSpec(SESSION), directory: '/workspace/legacy' };
    const legacy = legacyGrant({
      sessionId: SESSION,
      kiloSessionId: kiloSessionIdFor(SESSION),
      scopeId: LEGACY_SCOPE,
      directory: spec.directory,
      targets: LOCAL_KILO_TARGETS,
    });
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      db.insert(scopeGrants)
        .values({ id: `${LEGACY_SCOPE}:legacy`, grant: JSON.stringify(legacy) })
        .run();
    });
    const source = {
      ...credentialsSource(SESSION, {
        kiloToken: NATIVE_KILO_TOKEN,
        repository: { type: 'git', url: 'https://github.com/acme/widgets.git' },
      }),
      scopeId: LEGACY_SCOPE,
    };
    const diagnostics: Record<string, unknown>[] = [];
    const spy = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      const bounded = fields as unknown as Record<string, unknown>;
      if (bounded.diagnosticEvent === 'route_failed') diagnostics.push(bounded);
      return logger;
    });
    const view = await stub.prepare({
      ...prepareInput(SESSION, source, spec),
      sandboxSelection: {
        provider: 'cloudflare-containers',
        containment: { kilocode: false, github: false },
      },
    });
    spy.mockRestore();

    expect(view).toMatchObject({ state: 'failed', reason: 'credential_upgrade_required' });
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ stage: 'credential_upgrade_required' })
    );
    expect(provider.intents).toHaveLength(0);
    expect(JSON.stringify(await readRouteRow(stub, SESSION))).not.toContain(NATIVE_KILO_TOKEN);
  });

  it('derives the outbound container id from the logical sandbox key while stopped', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);

    // A pin whose allocation name differs from the sandbox id (cutover/explicit
    // ensure), then a stop leaves the DO stopped with that pin.
    await runInDurableObject(stub, instance =>
      instance.ensureAllocation({ allocationName: 'custom_alloc' })
    );
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    await expireAllocation(stub);
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));

    const view = await stub.prepare(prepareInput(SESSION));
    expect(view).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });
    const grant = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      outboundContainerId?: string;
    };
    // The native outbound id follows the logical key, not the pin's allocation
    // name: the containers provider must address the same sandbox identity.
    expect(grant.outboundContainerId).toBe(fakeOutboundContainerId(SANDBOX_ID));
  });

  it('sends issued aliases in session.prepare and never the credential source', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);

    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION),
      createdOnPlatform: 'code-review',
    });
    input.spec.env = { GH_TOKEN: 'profile-token', GITHUB_TOKEN: 'profile-github-token' };
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);

    expect(prepareFrame?.type).toBe('session.prepare');
    const serialized = JSON.stringify(prepareFrame);
    expect(serialized).not.toContain(NATIVE_KILO_TOKEN);
    expect(serialized).not.toContain(NATIVE_GIT_TOKEN);
    expect(serialized).not.toContain('user_123');
    expect(serialized).not.toContain('repository');
    expect(serialized).not.toContain('"userId"');

    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.createdOnPlatform).toBe('code-review');
    expect(prepareFrame.credentials?.kilo.token).toMatch(/^kcp1\./);
    expect(prepareFrame.credentials?.git?.token).toMatch(/^kcp1\./);
    expect(prepareFrame.credentials?.git?.platform).toBe('github');
    expect(prepareFrame.spec.kilo?.token).toBe(prepareFrame.credentials?.kilo.token);
    expect(prepareFrame.spec.env?.KILOCODE_TOKEN).toMatch(/^kcp1\./);
    expect(prepareFrame.spec.env?.GH_TOKEN).toMatch(/^kcp1\./);
    expect(prepareFrame.spec.env?.GH_TOKEN).toBe(prepareFrame.credentials?.git?.token);
    expect(prepareFrame.credentials?.sessionId).toBe(SESSION);

    const row = await readRouteRow(stub, SESSION);
    expect(row?.credential_source).toContain(kiloSessionIdFor(SESSION));
    const grant = JSON.parse(row?.grant ?? '{}') as {
      kilo: { alias: string; token: string };
    };
    expect(grant.kilo.token).toBe(runtimeAuthorizedKiloToken());
    expect(grant.kilo.alias).toBe(prepareFrame.credentials?.kilo.token);
    expect(broker.githubIssued()).toBe(1);
  });

  it.each([
    { appType: 'standard', runtimeContract: 'legacy' },
    { appType: 'lite', runtimeContract: 'legacy' },
    { appType: 'standard', runtimeContract: 'worktree' },
    { appType: 'lite', runtimeContract: 'worktree' },
  ] as const)(
    'derives the $appType publisher for $runtimeContract allocations from the issued app and preserves review permissions through projection and refresh',
    async ({ appType, runtimeContract }) => {
      const provider = createFakeProvider();
      const broker = createFakeCredentialBroker(appType);
      const stub = await setup(provider, broker);
      await runInDurableObject(stub, instance => {
        setEnv(instance, {
          GITHUB_APP_SLUG: 'review',
          GITHUB_APP_BOT_USER_ID: '123',
          GITHUB_LITE_APP_SLUG: 'review-lite',
          GITHUB_LITE_APP_BOT_USER_ID: '456',
        });
      });
      const input = prepareInput(SESSION, {
        ...credentialsSource(SESSION, {
          repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 42 },
        }),
        createdOnPlatform: 'code-review',
      });
      input.spec.permission = { question: 'deny', edit: 'deny', bash: { 'git push': 'deny' } };
      input.spec.runtimeIsolation = 'per-session';
      const { prepareFrame, wrapper } = await prepareWarmRoute(
        stub,
        provider,
        input,
        runtimeContract
      );
      if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
      const expectedTarget = {
        repo: 'acme/widgets',
        pullRequestNumber: 42,
        appType,
        botUserId: appType === 'standard' ? '123' : '456',
      };
      expect(prepareFrame.spec.githubReviewTarget).toEqual(expectedTarget);
      expect(prepareFrame.spec.permission).toEqual({
        ...input.spec.permission,
        schedule_wakeup: 'deny',
        cancel_wakeup: 'deny',
      });
      expect(prepareFrame.spec.runtimeIsolation).toBe(
        runtimeContract === 'legacy' ? 'per-session' : undefined
      );
      await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
      expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
        'sent'
      );
      expect(broker.githubIssued()).toBe(2);
      expect((await wrapper.next())?.type).toBe('session.credentials');
      expect((await wrapper.next())?.type).toBe('session.prompt');
      const refreshed = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
      expect(refreshed.githubReviewTarget).toEqual(expectedTarget);
      expect(refreshed.permission).toEqual(input.spec.permission);
    }
  );

  it('projects and preserves the trusted GitLab publication target for a code review', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'gitlab', url: SCM_REPOSITORIES.gitlab.url, mergeRequestIid: 7 },
      }),
      createdOnPlatform: 'code-review',
    });
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
      reviewPublication: true,
    });
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    const expectedTarget = {
      platform: 'gitlab',
      projectPath: 'acme/widgets',
      mergeRequestIid: 7,
    };
    expect(prepareFrame.spec.reviewPublicationTarget).toEqual(expectedTarget);
    const refreshed = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(refreshed.reviewPublicationTarget).toEqual(expectedTarget);
  });

  it('carries the trusted Bitbucket review target in the released environment', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const reviewTarget = {
      pullRequestId: 7,
      expectedHeadSha: 'a'.repeat(40),
    };
    const input = prepareInput(
      SESSION,
      {
        ...credentialsSource(SESSION, {
          repository: { ...SCM_REPOSITORIES.bitbucket, reviewTarget },
        }),
        createdOnPlatform: 'code-review',
      },
      routeSpec(SESSION)
    );
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree');
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(JSON.parse(prepareFrame.spec.env?.KILO_BITBUCKET_REVIEW_TARGET ?? 'null')).toEqual(
      reviewTarget
    );
    // The wrapper reads the released environment, so no frame-only target field is added.
    expect(prepareFrame.spec).not.toHaveProperty('reviewPublicationTarget');
  });

  it('omits the publication target from a pre-deploy wrapper but keeps it stored', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'gitlab', url: SCM_REPOSITORIES.gitlab.url, mergeRequestIid: 7 },
      }),
      createdOnPlatform: 'code-review',
    });
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec).not.toHaveProperty('reviewPublicationTarget');
    // The stored route always retains the trusted target; only the wire projection
    // is capability-gated, so an absent capability never fails the route.
    const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(stored.reviewPublicationTarget).toEqual({
      platform: 'gitlab',
      projectPath: 'acme/widgets',
      mergeRequestIid: 7,
    });
  });

  it.each([
    { frame: 'session.prepare', capable: true },
    { frame: 'session.prepare', capable: false },
    { frame: 'session.attach', capable: true },
    { frame: 'session.attach', capable: false },
  ] as const)(
    'gates the review base on $frame independently of expected-head support (capable: $capable)',
    async ({ frame, capable }) => {
      const provider = createFakeProvider();
      const stub = await setup(provider, createScmBroker());
      const input = prepareInput(
        SESSION,
        {
          ...credentialsSource(SESSION, {
            repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
          }),
          createdOnPlatform: 'code-review',
        },
        { ...routeSpec(SESSION), branch: 'refs/pull/12/head', reviewBaseBranch: 'release/2.x' }
      );
      const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
        workspaceConfiguration: frame === 'session.attach',
        reviewExpectedHead: true,
        reviewBaseBranch: capable,
      });
      if (prepareFrame?.type !== frame) throw new Error(`missing ${frame} frame`);
      if (capable) expect(prepareFrame.spec.reviewBaseBranch).toBe('release/2.x');
      else expect(prepareFrame.spec).not.toHaveProperty('reviewBaseBranch');
      const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
      expect(stored.reviewBaseBranch).toBe('release/2.x');
    }
  );

  it('sends the expected review head commit to a capable wrapper and keeps it stored', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const input = prepareInput(
      SESSION,
      {
        ...credentialsSource(SESSION, {
          repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
        }),
        createdOnPlatform: 'code-review',
      },
      { ...routeSpec(SESSION), branch: 'refs/pull/12/head', expectedHeadSha }
    );
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
      reviewExpectedHead: true,
    });
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec.expectedHeadSha).toBe(expectedHeadSha);
    const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(stored.expectedHeadSha).toBe(expectedHeadSha);
  });

  it('omits the expected review head commit from a pre-deploy wrapper but keeps it stored', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const input = prepareInput(
      SESSION,
      {
        ...credentialsSource(SESSION, {
          repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
        }),
        createdOnPlatform: 'code-review',
      },
      { ...routeSpec(SESSION), branch: 'refs/pull/12/head', expectedHeadSha }
    );
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input);
    if (prepareFrame?.type !== 'session.prepare') throw new Error('missing prepare frame');
    expect(prepareFrame.spec).not.toHaveProperty('expectedHeadSha');
    const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
    expect(stored.expectedHeadSha).toBe(expectedHeadSha);
  });

  it.each([
    ['capable', true],
    ['pre-deploy', false],
  ] as const)(
    'projects the expected review head commit on session.attach only for a %s wrapper',
    async (_label, capable) => {
      const provider = createFakeProvider();
      const stub = await setup(provider, createScmBroker());
      const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
      const input = prepareInput(
        SESSION,
        {
          ...credentialsSource(SESSION, {
            repository: { type: 'github', repo: 'acme/widgets', pullRequestNumber: 12 },
          }),
          createdOnPlatform: 'code-review',
        },
        { ...routeSpec(SESSION), branch: 'refs/pull/12/head', expectedHeadSha }
      );
      const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
        workspaceConfiguration: true,
        ...(capable ? { reviewExpectedHead: true } : {}),
      });
      if (prepareFrame?.type !== 'session.attach') throw new Error('missing attach frame');
      if (capable) {
        expect(prepareFrame.spec.expectedHeadSha).toBe(expectedHeadSha);
      } else {
        expect(prepareFrame.spec).not.toHaveProperty('expectedHeadSha');
      }
      const stored = JSON.parse((await readRouteRow(stub, SESSION))?.spec ?? '{}');
      expect(stored.expectedHeadSha).toBe(expectedHeadSha);
    }
  );

  it('sends the publication target on an attach to a capable wrapper', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider, createScmBroker());
    const input = prepareInput(SESSION, {
      ...credentialsSource(SESSION, {
        repository: { type: 'gitlab', url: SCM_REPOSITORIES.gitlab.url, mergeRequestIid: 7 },
      }),
      createdOnPlatform: 'code-review',
    });
    const { prepareFrame } = await prepareWarmRoute(stub, provider, input, 'worktree', {
      workspaceConfiguration: true,
      reviewPublication: true,
    });
    if (prepareFrame?.type !== 'session.attach') throw new Error('missing attach frame');
    expect(prepareFrame.spec.reviewPublicationTarget).toEqual({
      platform: 'gitlab',
      projectPath: 'acme/widgets',
      mergeRequestIid: 7,
    });
  });

  it('re-issues below one hour with fresh tokens and sends session.credentials before prompts', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper } = await prepareWarmRoute(stub, provider);

    const first = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
    };
    const firstAlias = first.kilo.alias;

    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);

    const result = await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] });
    expect(result).toBe('sent');

    const credentialsFrame = await wrapper.next();
    expect(credentialsFrame?.type).toBe('session.credentials');
    const promptFrame = await wrapper.next();
    expect(promptFrame?.type).toBe('session.prompt');

    const refreshed = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string };
      expiresAt: number;
    };
    expect(refreshed.kilo.alias === firstAlias).toBe(true);
    expect(broker.githubIssued()).toBe(2);
    expect(refreshed.expiresAt - Date.now()).toBeGreaterThan(TIMERS.credentialGrantReissueBelowMs);
    if (credentialsFrame?.type !== 'session.credentials') throw new Error('missing frame');
    expect(credentialsFrame.kilo.token).toBe(refreshed.kilo.alias);
    expect(credentialsFrame.sessionId).toBe(SESSION);
  });

  it('renews a due grant from the alarm without a message and keeps the sandbox-visible values', async () => {
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const stub = await setup(provider, broker);
    const { wrapper } = await prepareWarmRoute(stub, provider);
    const before = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string; runtimeProxy?: unknown };
    };
    const issuedBefore = broker.githubIssued();
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);

    // A long execution sends no message, so only the alarm can renew the lease.
    await runInDurableObject(stub, instance => instance.alarm());

    const frame = await wrapper.next();
    if (frame?.type !== 'session.credentials') throw new Error('expected session.credentials');
    const renewed = JSON.parse((await readRouteRow(stub, SESSION))?.grant ?? '{}') as {
      kilo: { alias: string; runtimeProxy?: unknown };
      expiresAt: number;
    };
    expect(renewed.kilo.alias === before.kilo.alias).toBe(true);
    expect(
      JSON.stringify(renewed.kilo.runtimeProxy) === JSON.stringify(before.kilo.runtimeProxy)
    ).toBe(true);
    expect(frame.kilo.token === renewed.kilo.alias).toBe(true);
    expect(renewed.expiresAt - Date.now()).toBeGreaterThan(TIMERS.credentialGrantReissueBelowMs);
    expect(broker.githubIssued()).toBe(issuedBefore + 1);
    expect(await wrapper.next(50)).toBeNull();
    expect(await stub.status({ sessionId: SESSION })).toMatchObject({ view: { state: 'ready' } });

    // The renewed grant is outside the window, so the next alarm does nothing.
    await runInDurableObject(stub, instance => instance.alarm());
    expect(broker.githubIssued()).toBe(issuedBefore + 1);
  });

  it('replaces scoped MCP credentials on normal warm credential renewal without persisting them', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const mcpGrant = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'renewed-parent-mcp-scope',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = async () => mcpGrant;
    });
    const { wrapper } = await prepareWarmRoute(stub, provider);
    await setGrantExpiry(stub, SESSION, Date.now() + TIMERS.credentialGrantReissueBelowMs / 2);
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    const frame = await wrapper.next();
    expect(frame).toMatchObject({ type: 'session.credentials', cloudAgentMcp: mcpGrant });
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(JSON.stringify(await readRouteRow(stub, SESSION))).not.toContain(mcpGrant.token);
  });

  it('checks for an MCP credential before prompts of a non-interactive workspace', async () => {
    const provider = createFakeProvider();
    const stub = await setup(provider);
    const issueMcpGrant = vi.fn(async () => undefined);
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = issueMcpGrant;
    });
    const { wrapper } = await prepareWarmRoute(stub, provider);
    const atPrepare = issueMcpGrant.mock.calls.length;
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');
    expect(issueMcpGrant).toHaveBeenCalledTimes(atPrepare + 1);
  });
});
