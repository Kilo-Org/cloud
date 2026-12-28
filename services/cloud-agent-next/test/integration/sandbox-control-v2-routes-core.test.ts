import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { generateKeyPairSync } from 'node:crypto';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeRoute } from '../../src/control-plane/sandbox/routes.js';
import { CONTROL_PLANE_PROTOCOL_VERSION } from '../../src/shared/control-plane-protocol.js';
import { logger } from '../../src/logger.js';
import { encryptWithPublicKey } from '../../src/utils/encryption.js';
import { createFakeCredentialBroker, installFakeSandboxEnv } from './helpers/fake-credentials.js';
import { createRuntimeProxyMintingPeer, FakeSessionPeer } from './helpers/fake-session-peer.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import type { LegacyOutcomeSessionProbe } from './helpers/legacy-outcome-session-probe.js';
import { waitFor } from './wait-for.js';
import { installFakeProvider } from './helpers/sandbox-seams.js';
import {
  SANDBOX_ID,
  SESSION,
  SESSION_NEXT,
  SESSION_THIRD,
  SHARED_DIRECTORY,
  TIMERS,
  configuredPrepareInput,
  connectAndHello,
  createFakeProvider,
  framesHandled,
  kiloSessionIdFor,
  notificationLosses,
  outcomeMessageId,
  patchGrant,
  prepareInput,
  promptPayload,
  readRouteRow,
  readState,
  releaseGate,
  routeSpec,
  runAlarm,
  sandboxNamespace,
  setAllocationField,
  setRouteDeadline,
  setup,
} from './helpers/sandbox-control-v2-routes-helpers.js';

afterEach(async () => {
  await reset();
});

describe('SandboxControlV2 routes and forwarding', () => {
  it.each(['throw', 'invalid'] as const)(
    'keeps preparation and delivery healthy when runtime metadata projection is %s',
    async failure => {
      const provider = createFakeProvider();
      provider.adapter.describeRuntime = () => {
        if (failure === 'throw') throw new Error('metadata projection failed');
        return { provider: 'cloudflare', sandboxId: '' };
      };
      const { stub, peer } = await setup(provider);
      await stub.prepare(prepareInput(SESSION));
      const { wrapper } = await connectAndHello(provider);
      await wrapper.next();
      wrapper.send({ type: 'session.ready', sessionId: SESSION });
      await waitFor(() =>
        expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
          expect.objectContaining({ state: 'ready' })
        )
      );
      const status = await stub.status({ sessionId: SESSION });
      expect(status.view.state).toBe('ready');
      expect(status.view).not.toHaveProperty('container');
      expect(await stub.prepare(prepareInput(SESSION))).toMatchObject({ state: 'ready' });
      expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
        'sent'
      );
      expect(await wrapper.next()).toMatchObject({ type: 'session.prompt' });
      wrapper.close();
    }
  );

  it.each(['image', 'repository'] as const)(
    'publishes %s allocation metadata and rejects stale delivery',
    async startSource => {
      const provider = createFakeProvider();
      provider.adapter.launch = async (_ref, { env: launchEnv }) => {
        provider.launchEnvs.push({ ...launchEnv });
        return { startSource };
      };
      provider.adapter.describeRuntime = ref => ({
        provider: 'cloudflare-containers',
        sandboxId: SANDBOX_ID,
        instanceId: ref.slice('mem_'.length),
      });
      const { stub, peer } = await setup(provider);
      await stub.prepare(prepareInput(SESSION));
      const { wrapper, allocationId } = await connectAndHello(provider);
      await wrapper.next();
      wrapper.send({ type: 'session.ready', sessionId: SESSION });
      const container = {
        provider: 'cloudflare-containers',
        sandboxId: SANDBOX_ID,
        allocationId,
        instanceId: allocationId,
        startSource: startSource === 'repository' ? 'snapshot' : 'image',
        runtimeHarness: 'kilo',
      };
      await waitFor(() =>
        expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
          expect.objectContaining({ state: 'ready', container })
        )
      );
      expect((await stub.status({ sessionId: SESSION })).view).toMatchObject({ container });
      expect(await stub.prepare(prepareInput(SESSION))).toMatchObject({ container });
      expect(
        await stub.deliver({
          sessionId: SESSION,
          allocationId: 'old-allocation',
          messages: [promptPayload('m1')],
        })
      ).toBe('not_ready');
      expect(
        await stub.deliver({ sessionId: SESSION, allocationId, messages: [promptPayload('m1')] })
      ).toBe('sent');
      expect(await wrapper.next()).toMatchObject({ type: 'session.prompt' });
      wrapper.close();
    }
  );

  // This preinstalled sandbox stores `kilo`. A local v2 image reports `kilo2` and wins;
  // without a valid report, the run keeps the stored harness.
  it.each([
    ['kilo2', { runtimeHarness: 'kilo2' }],
    ['kilo', { runtimeHarness: 'kilo' }],
    ['unknown', { runtimeHarness: 'kilo' }],
    [undefined, { runtimeHarness: 'kilo' }],
  ] as const)(
    'records the wrapper runtime harness header %s in the run container',
    async (header, expected) => {
      const provider = createFakeProvider();
      provider.adapter.describeRuntime = ref => ({
        provider: 'cloudflare-containers',
        sandboxId: SANDBOX_ID,
        instanceId: ref.slice('mem_'.length),
      });
      const { stub, peer } = await setup(provider);
      await stub.prepare(prepareInput(SESSION));
      const { wrapper, allocationId } = await connectAndHello(
        provider,
        'wr_1',
        header === undefined ? {} : { runtimeHarness: header }
      );
      await wrapper.next();
      wrapper.send({ type: 'session.ready', sessionId: SESSION });
      const container = {
        provider: 'cloudflare-containers',
        sandboxId: SANDBOX_ID,
        allocationId,
        instanceId: allocationId,
        startSource: 'image',
        ...expected,
      };
      await waitFor(() =>
        expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
          expect.objectContaining({ state: 'ready', container })
        )
      );
      expect((await stub.status({ sessionId: SESSION })).view).toEqual(
        expect.objectContaining({ container })
      );
      wrapper.close();
    }
  );

  it('echoes the assistant outcome subtype capability only when the wrapper advertises it', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launchEnv = provider.launchEnvs[0];
    if (!launchEnv?.SANDBOX_CONTROL_CREDENTIAL || !launchEnv.CONTROL_PLANE_ALLOCATION_ID)
      throw new Error('Missing launch identity');
    const wrapper = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: launchEnv.SANDBOX_CONTROL_CREDENTIAL,
    });
    const welcome = await wrapper.hello({
      wrapperId: 'wr_echo',
      allocationId: launchEnv.CONTROL_PLANE_ALLOCATION_ID,
      assistantOutcomeSubtype: true,
    });
    expect(welcome).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
      assistantOutcomeSubtype: true,
    });
    wrapper.close();
  });

  it.each([true, false])(
    'echoes the git failure evidence capability only when the wrapper advertises it: %s',
    async advertised => {
      const provider = createFakeProvider();
      const { stub } = await setup(provider);
      await stub.prepare(prepareInput(SESSION));
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      const launchEnv = provider.launchEnvs[0];
      if (!launchEnv?.SANDBOX_CONTROL_CREDENTIAL || !launchEnv.CONTROL_PLANE_ALLOCATION_ID)
        throw new Error('Missing launch identity');
      const wrapper = await FakeWrapper.connect({
        sandboxId: SANDBOX_ID,
        credential: launchEnv.SANDBOX_CONTROL_CREDENTIAL,
      });
      const welcome = await wrapper.hello({
        wrapperId: 'wr_echo_git',
        allocationId: launchEnv.CONTROL_PLANE_ALLOCATION_ID,
        ...(advertised ? { gitFailureEvidence: true } : {}),
      });
      expect(welcome).toEqual({
        type: 'welcome',
        protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
        ...(advertised ? { gitFailureEvidence: true } : {}),
      });
      wrapper.close();
    }
  );

  it('delivers a two-argument outcome to a strict one-argument legacy Session DO', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const legacyNamespace = (
      env as unknown as {
        LEGACY_OUTCOME_SESSION_PROBE: DurableObjectNamespace<LegacyOutcomeSessionProbe>;
      }
    ).LEGACY_OUTCOME_SESSION_PROBE;
    const legacyStub = legacyNamespace.getByName('legacy-outcome-probe');
    let observed: { outcome: unknown; diagnostic: unknown } | undefined;
    let observedError: unknown;
    await runInDurableObject(stub, instance => {
      // The stub must be resolved inside this DO's I/O context.
      const legacyInside = (
        instance.env as unknown as {
          LEGACY_OUTCOME_SESSION_PROBE: DurableObjectNamespace<LegacyOutcomeSessionProbe>;
        }
      ).LEGACY_OUTCOME_SESSION_PROBE.getByName('legacy-outcome-probe');
      instance.sessionPeerFor = (_owner, sessionId) => ({
        ...peer.forSession(sessionId),
        onOutcome: async (outcome, diagnostic) => {
          observed = { outcome, diagnostic };
          try {
            // The real one-argument stub parses the first argument strictly.
            await (
              legacyInside.onOutcome as (outcome: unknown, diagnostic?: unknown) => Promise<void>
            )(outcome, diagnostic);
          } catch (error) {
            observedError = error;
          }
        },
      });
    });
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({
      type: 'session.outcome',
      sessionId: SESSION,
      status: 'failed',
      reason: 'Assistant request failed',
      assistantReason: 'unknown',
      assistantUnknownSubtype: 'provider.future-error',
      lastMessageId: outcomeMessageId,
    });
    await waitFor(() => expect(observed).toBeDefined());
    await new Promise(resolve => setTimeout(resolve, 100));
    if (observedError) throw observedError;
    expect(observed?.outcome).not.toHaveProperty('assistantUnknownSubtype');
    await waitFor(async () => expect(await legacyStub.readOutcome()).not.toBeNull());
    expect(observed?.diagnostic).toEqual({ assistantUnknownSubtype: 'provider.future-error' });
    expect(await legacyStub.readOutcome()).toMatchObject({
      sessionId: SESSION,
      status: 'failed',
      assistantReason: 'unknown',
    });
    wrapper.close();
  });

  it('release retires queued notifications and reconstruction restores no in-memory backlog', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    let entered = false;
    await runInDurableObject(stub, instance => {
      instance.sessionPeerFor = (_owner, sessionId) => ({
        ...peer.forSession(sessionId),
        onEvents: async () => {
          entered = true;
          await new Promise(() => undefined);
        },
      });
    });
    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'held' } }],
    });
    await waitFor(() => expect(entered).toBe(true));
    wrapper.send({
      type: 'session.outcome',
      sessionId: SESSION,
      status: 'completed',
      lastMessageId: 'discarded',
    });
    // The outcome is queued behind the held batch.
    await framesHandled(stub, wrapper);
    const fields = vi.spyOn(logger, 'withFields');
    await stub.release({ sessionId: SESSION });
    // The release drops the queued outcome and the held batch.
    await waitFor(
      () =>
        expect(notificationLosses(fields)).toContainEqual(
          expect.objectContaining({ cause: 'retired', droppedCount: 2 })
        ),
      { timeout: 5_000 }
    );
    expect(peer.outcomes).toEqual([]);
    const before = await readState(stub);
    await evictAllDurableObjects();
    expect(await readState(stub)).toEqual(before);
    expect(await readRouteRow(stub, SESSION)).toBeNull();
    // The new instance replays nothing.
    await runInDurableObject(stub, instance => {
      instance.sessionPeerFor = (_owner, sessionId) => peer.forSession(sessionId);
    });
    await stub.status({ sessionId: SESSION });
    expect(peer.outcomes).toEqual([]);
    wrapper.close();
  });

  it('delivers a healthy sibling outcome while another session notification is held', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    await stub.prepare(prepareInput(SESSION_NEXT));
    await wrapper.next();
    let release: (() => void) | undefined;
    let entered = false;
    await runInDurableObject(stub, instance => {
      instance.sessionPeerFor = (_owner, sessionId) => {
        const target = peer.forSession(sessionId);
        return sessionId !== SESSION
          ? target
          : {
              ...target,
              onEvents: async notification => {
                entered = true;
                await new Promise<void>(resolve => {
                  release = resolve;
                });
                await target.onEvents(notification);
              },
            };
      };
    });
    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'held' } }],
    });
    await waitFor(() => expect(entered).toBe(true));
    try {
      wrapper.send({ type: 'session.ready', sessionId: SESSION_NEXT });
      wrapper.send({
        type: 'session.outcome',
        sessionId: SESSION_NEXT,
        status: 'completed',
        lastMessageId: 'msg-next',
      });
      await waitFor(
        () =>
          expect(peer.outcomes).toContainEqual(
            expect.objectContaining({ sessionId: SESSION_NEXT })
          ),
        { timeout: 500 }
      );
      expect(peer.routeUpdatesFor(SESSION_NEXT)).toContainEqual(
        expect.objectContaining({ state: 'ready' })
      );
    } finally {
      await releaseGate(stub, () => release?.());
      wrapper.close();
    }
  });

  it('prepares a route and forwards progress and ready notifications', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);

    const view = await stub.prepare(prepareInput(SESSION));
    expect(view).toEqual({
      state: 'preparing',
      attemptId: expect.any(String),
      step: 'sandbox_create',
    });

    const { wrapper } = await connectAndHello(provider);
    const prepareFrame = await wrapper.next();
    expect(prepareFrame).toMatchObject({ type: 'session.prepare' });
    if (prepareFrame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(prepareFrame.spec.attemptId).not.toBe(routeSpec(SESSION).attemptId);

    wrapper.send({ type: 'session.progress', sessionId: SESSION, step: 'clone' });
    wrapper.send({
      type: 'session.progress',
      sessionId: SESSION,
      step: 'clone',
      detail: 'Cloning repository... Receiving objects: 45%',
    });
    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
        expect.objectContaining({
          state: 'preparing',
          step: 'clone',
          detail: 'Cloning repository... Receiving objects: 45%',
        })
      )
    );
    // Until the wrapper connects, the allocation reports its own steps.
    expect(
      peer
        .routeUpdatesFor(SESSION)
        .flatMap(update =>
          update.state === 'preparing' ? [[update.step, update.detail ?? null]] : []
        )
    ).toEqual([
      ['sandbox_create', null],
      ['sandbox_start', null],
      ['clone', null],
      ['clone', 'Cloning repository... Receiving objects: 45%'],
    ]);

    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
        expect.objectContaining({ state: 'ready' })
      )
    );
    expect((await readRouteRow(stub, SESSION))?.state).toBe('ready');
    expect(await stub.status({ sessionId: SESSION })).toEqual({
      sessionId: SESSION,
      view: { state: 'ready', attemptId: expect.any(String) },
      workspacePreparing: false,
      workspaceStopEpoch: 0,
      workspaceStopAt: 0,
    });
  });

  it('materializes encrypted credential-source MCP into the frame without persisting plaintext', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const secret = 'live-mcp-secret-value';
    const envelope = encryptWithPublicKey(secret, publicKey);
    const provider = createFakeProvider();
    const broker = createFakeCredentialBroker();
    const peer = new FakeSessionPeer();
    peer.runtimeProxyForSession = createRuntimeProxyMintingPeer(env, sessionId => ({
      userId: 'user_123',
      kiloSessionId: kiloSessionIdFor(sessionId),
    }));
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await runInDurableObject(stub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, broker, { AGENT_ENV_VARS_PRIVATE_KEY: privateKey });
      installFakeProvider(instance, provider.adapter);
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => peer.forSession(sessionId),
      });
    });

    const input = {
      spec: routeSpec(SESSION),
      credentials: {
        ...prepareInput(SESSION).credentials,
        mcpServers: {
          github: {
            type: 'remote' as const,
            url: 'https://mcp.example.com/github',
            headers: { 'X-Neutral-Header': envelope },
          },
        },
      },
    };
    const view = await stub.prepare(input);
    expect(view).toMatchObject({ state: 'preparing', attemptId: expect.any(String) });

    const { wrapper } = await connectAndHello(provider);
    const frame = await wrapper.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(frame.spec.mcp).toEqual({
      github: {
        type: 'remote',
        url: 'https://mcp.example.com/github',
        headers: { 'X-Neutral-Header': secret },
      },
    });

    // At rest the route row keeps the envelope only; the durable spec has no MCP.
    const row = await readRouteRow(stub, SESSION);
    expect(row?.spec).not.toContain(secret);
    expect(row?.spec).not.toContain('mcp');
    expect(row?.credential_source).toContain(envelope.encryptedData);
    expect(row?.credential_source).not.toContain(secret);
  });

  it('fails the attempt immediately when credential-source MCP cannot be decrypted', async () => {
    const provider = createFakeProvider();
    // No AGENT_ENV_VARS_PRIVATE_KEY binding: decryption fails at send time.
    const { stub, peer } = await setup(provider);
    const input = {
      spec: routeSpec(SESSION),
      credentials: {
        ...prepareInput(SESSION).credentials,
        mcpServers: {
          github: {
            type: 'remote' as const,
            url: 'https://mcp.example.com/github',
            headers: {
              Authorization: {
                encryptedData: 'ZW5jcnlwdGVk',
                encryptedDEK: 'ZGVr',
                algorithm: 'rsa-aes-256-gcm' as const,
                version: 1 as const,
              },
            },
          },
        },
      },
    };
    await stub.prepare(input);
    await connectAndHello(provider);

    // Fail fast, not after the route preparation deadline.
    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
        expect.objectContaining({ state: 'failed', reason: 'workspace_setup_failed' })
      )
    );
    expect((await readRouteRow(stub, SESSION))?.state).toBe('failed');
  });

  it('refuses to prepare a route whose worktree is mid-deletion', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    const worktree = 'worktree_11111111-1111-1111-1111-111111111111';
    await runInDurableObject(stub, async (instance, state) => {
      await instance.getAllocationState();
      // A route row left from an earlier prepare must not survive the guard.
      const db = drizzle(state.storage, { logger: false });
      writeRoute(db, {
        sessionId: SESSION,
        spec: routeSpec(SESSION),
        grant: null,
        credentialSource: null,
        state: 'ready',
        attemptId: routeSpec(SESSION).attemptId,
        attemptDeadlineAt: 0,
        reason: null,
      });
      await state.storage.put(`worktree_deletion/${worktree}`, {
        sessionIds: [kiloSessionIdFor(SESSION)],
        resourcesCleaned: false,
        destroyed: false,
        completed: false,
        exclusiveTeardown: true,
      });
    });

    const input = prepareInput(SESSION);
    input.credentials.scopeId = worktree;
    const view = await stub.prepare(input);

    expect(view).toEqual({
      state: 'failed',
      attemptId: expect.any(String),
      reason: 'workspace_setup_failed',
    });
    // No sandbox starts, so no wrapper can receive a prepare.
    expect(provider.createCalls).toBe(0);
    expect((await readState(stub)).kind).toBe('stopped');
    // No route row: a stale failed row would make a later exclusive deletion
    // look shared and leave the sandbox undestroyed (Shared Worktrees rule 13).
    expect(await readRouteRow(stub, SESSION)).toBeNull();
  });

  it('delivers prompts only for a connected ready route and counts delivery as activity', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();

    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'not_ready'
    );

    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    const activityBefore = (await readState(stub)).lastActivityAt;
    await setAllocationField(stub, { last_activity_at: (activityBefore ?? 0) - 60_000 });
    const stale = (await readState(stub)).lastActivityAt;

    expect(
      await stub.deliver({
        sessionId: SESSION,
        messages: [promptPayload('m1'), promptPayload('m2')],
      })
    ).toBe('sent');

    const first = await wrapper.next();
    const second = await wrapper.next();
    expect(first).toMatchObject({
      type: 'session.prompt',
      sessionId: SESSION,
      payload: { messageId: 'm1' },
    });
    expect(second).toMatchObject({
      type: 'session.prompt',
      sessionId: SESSION,
      payload: { messageId: 'm2' },
    });
    expect((await readState(stub)).lastActivityAt).toBeGreaterThan(stale ?? 0);
  });

  it.each(['connected', 'disconnected'])(
    'cancels an expired route while %s and starts a new attempt',
    async connectionState => {
      const provider = createFakeProvider();
      const { stub, peer } = await setup(provider);
      await stub.prepare(prepareInput(SESSION));
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      const connection = await connectAndHello(provider);
      expect(await connection.wrapper.next()).toMatchObject({ type: 'session.prepare' });
      if (connectionState === 'disconnected') {
        connection.wrapper.close();
        await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));
      }

      const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;
      await setRouteDeadline(stub, SESSION, Date.now() - 1);
      await runAlarm(stub);
      const { wrapper } =
        connectionState === 'connected' ? connection : await connectAndHello(provider);
      expect(await wrapper.next()).toMatchObject({ type: 'session.release', sessionId: SESSION });

      await waitFor(() =>
        expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
          state: 'failed',
          attemptId,
          reason: 'preparation_timeout',
        })
      );
      expect((await readRouteRow(stub, SESSION))?.state).toBe('failed');
      await stub.prepare(prepareInput(SESSION));
      const retried = await wrapper.next();
      expect(retried).toMatchObject({ type: 'session.prepare', spec: { sessionId: SESSION } });
      if (retried?.type !== 'session.prepare') throw new Error('expected preparation');
      expect(retried.spec.attemptId).not.toBe(attemptId);
    }
  );

  it('sends every attachment its own workspace configuration', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(configuredPrepareInput(SESSION, SHARED_DIRECTORY));

    const { wrapper } = await connectAndHello(provider, 'wr_1', { workspaceConfiguration: true });
    const first = await wrapper.next();
    expect(first?.type).toBe('session.attach');
    if (first?.type !== 'session.attach') throw new Error('expected session.attach');
    expect(first.spec).not.toHaveProperty('setupCommands');
    expect(first.spec).not.toHaveProperty('runtimeAgents');
    expect(first.spec).not.toHaveProperty('runtimeInstructions');
    expect(first.spec).not.toHaveProperty('modelContextLimits');
    expect(first.spec).not.toHaveProperty('kiloCommands');
    expect(first.spec).not.toHaveProperty('env');
    expect(first.workspace).toMatchObject({
      runtimeInstructions: [
        { name: 'profile-proof', content: 'SYNTHETIC_ENABLED_PROFILE_INSTRUCTION' },
      ],
      setupCommands: ['echo shared'],
      runtimeAgents: [{ slug: 'helper', name: 'Helper', config: {} }],
      modelContextLimits: { 'example/model': 50_000 },
      kiloCommands: [{ name: 'review', template: 'Review the change' }],
    });

    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    await stub.prepare(configuredPrepareInput(SESSION_NEXT, SHARED_DIRECTORY));
    const sibling = await wrapper.next();
    expect(sibling?.type).toBe('session.attach');
    if (sibling?.type !== 'session.attach') throw new Error('expected session.attach');
    expect(sibling.spec.sessionId).toBe(SESSION_NEXT);
    expect(sibling.workspace).toEqual(first.workspace);

    await stub.prepare(configuredPrepareInput(SESSION_THIRD, SHARED_DIRECTORY, ['echo changed']));
    const changed = await wrapper.next();
    expect(changed?.type).toBe('session.attach');
    if (changed?.type !== 'session.attach') throw new Error('expected session.attach');
    expect(changed.spec.sessionId).toBe(SESSION_THIRD);
    expect(changed.workspace.setupCommands).toEqual(['echo changed']);
    expect(changed.spec).not.toHaveProperty('setupCommands');
    expect(changed.spec).not.toHaveProperty('env');
  });

  it.each([false, true])(
    'omits profile instructions for pre-deploy wrappers (workspace configuration: %s)',
    async workspaceConfiguration => {
      const provider = createFakeProvider();
      const { stub } = await setup(provider);
      await stub.prepare(configuredPrepareInput(SESSION, SHARED_DIRECTORY));
      const { wrapper } = await connectAndHello(provider, 'wr_old', {
        workspaceConfiguration,
        runtimeInstructions: false,
      });
      try {
        const frame = await wrapper.next();
        expect(frame?.type).toBe(workspaceConfiguration ? 'session.attach' : 'session.prepare');
        if (frame?.type !== 'session.attach' && frame?.type !== 'session.prepare') {
          throw new Error('expected a preparation frame');
        }
        expect(frame.spec).not.toHaveProperty('runtimeInstructions');
        if (frame.type === 'session.attach') {
          expect(frame.workspace).not.toHaveProperty('runtimeInstructions');
        }
        const row = await readRouteRow(stub, SESSION);
        expect(JSON.parse(row?.spec ?? '{}').runtimeInstructions).toEqual([
          { name: 'profile-proof', content: 'SYNTHETIC_ENABLED_PROFILE_INSTRUCTION' },
        ]);
        wrapper.send({ type: 'session.ready', sessionId: SESSION });
        await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
      } finally {
        wrapper.close();
      }
    }
  );

  it.each([
    { workspaceConfiguration: false, runtimeWebSearch: false, off: false },
    { workspaceConfiguration: false, runtimeWebSearch: false, off: true },
    { workspaceConfiguration: true, runtimeWebSearch: false, off: false },
    { workspaceConfiguration: true, runtimeWebSearch: false, off: true },
    { workspaceConfiguration: true, runtimeWebSearch: true, off: false },
    { workspaceConfiguration: true, runtimeWebSearch: true, off: true },
  ])(
    'negotiates web search (attach: $workspaceConfiguration, capability: $runtimeWebSearch, off: $off)',
    async ({ off, ...options }) => {
      const preference = off
        ? { webSearchDisabled: true as const }
        : { webSearchProvider: 'parallel' as const };
      const provider = createFakeProvider();
      const { stub } = await setup(provider);
      const input = configuredPrepareInput(SESSION, SHARED_DIRECTORY);
      await stub.prepare({ ...input, spec: { ...input.spec, ...preference } });
      const { wrapper } = await connectAndHello(provider, 'wr_search', {
        ...options,
        runtimeHarness: 'kilo2',
      });
      try {
        const frame = await wrapper.next();
        expect(frame?.type).toBe(
          options.workspaceConfiguration ? 'session.attach' : 'session.prepare'
        );
        if (frame?.type !== 'session.attach' && frame?.type !== 'session.prepare') {
          throw new Error('expected a preparation frame');
        }
        const workspace = frame.type === 'session.attach' ? frame.workspace : frame.spec;
        if (options.runtimeWebSearch) {
          expect(workspace).toMatchObject(preference);
        } else {
          expect(workspace).not.toHaveProperty('webSearchDisabled');
          expect(workspace).not.toHaveProperty('webSearchProvider');
        }
        if (frame.type === 'session.attach') {
          expect(frame.spec).not.toHaveProperty('webSearchDisabled');
          expect(frame.spec).not.toHaveProperty('webSearchProvider');
        }
        expect(frame.spec.permission?.websearch).toBe(
          !options.runtimeWebSearch && off ? 'deny' : undefined
        );
        wrapper.send({ type: 'session.ready', sessionId: SESSION });
        await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
      } finally {
        wrapper.close();
      }
    }
  );

  it('binds sibling MCP credentials to the canonical workspace rather than the attaching chat', async () => {
    const root = 'workspace_12345678-1234-4234-8234-123456789abc';
    const scopeId = 'worktree_12345678-1234-4234-8234-123456789abc';
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    const issuances: { ownerId: string; binding: unknown }[] = [];
    const grant = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'workspace-root-grant',
      expiresAt: 1_900_000_000,
    };
    await runInDurableObject(stub, instance => {
      instance.cloudAgentMcpGrantFor = async (ownerId, binding) => {
        issuances.push({ ownerId, binding });
        return grant;
      };
    });
    for (const sessionId of [root, SESSION_NEXT]) {
      const input = configuredPrepareInput(sessionId, SHARED_DIRECTORY);
      await stub.prepare({ ...input, credentials: { ...input.credentials, scopeId } });
    }
    const { wrapper } = await connectAndHello(provider, 'wr_1', { workspaceConfiguration: true });
    const frames = [await wrapper.next(), await wrapper.next()];
    expect(frames).toHaveLength(2);
    for (const frame of frames) {
      if (frame?.type !== 'session.attach') throw new Error('expected session.attach');
      expect(frame.credentials?.cloudAgentMcp).toEqual(grant);
    }
    const binding = {
      workspaceSessionId: root,
      worktreeId: scopeId,
      ownerId: 'user_123',
      organizationId: 'org_123',
    };
    expect(issuances).toEqual([
      { ownerId: 'user_123', binding },
      { ownerId: 'user_123', binding },
    ]);
  });

  it('keeps sending session.credentials after a workspace attach', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(configuredPrepareInput(SESSION, SHARED_DIRECTORY));
    const { wrapper } = await connectAndHello(provider, 'wr_1', { workspaceConfiguration: true });
    expect((await wrapper.next())?.type).toBe('session.attach');
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    await patchGrant(stub, SESSION, grant => ({
      ...grant,
      expiresAt: Date.now() + TIMERS.credentialGrantReissueBelowMs / 2,
    }));
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect((await wrapper.next())?.type).toBe('session.credentials');
    expect((await wrapper.next())?.type).toBe('session.prompt');
  });
});
