import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { routes as routesTable } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { writeRoute } from '../../src/control-plane/sandbox/routes.js';
import { CONTROL_PLANE_PROTOCOL_VERSION } from '../../src/shared/control-plane-protocol.js';
import { createFakeCredentialBroker, installFakeSandboxEnv } from './helpers/fake-credentials.js';
import { createRuntimeProxyMintingPeer, FakeSessionPeer } from './helpers/fake-session-peer.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { waitFor } from './wait-for.js';
import { sandboxDb, setEnv } from './helpers/sandbox-control.js';
import { installFakeProvider } from './helpers/sandbox-seams.js';
import {
  SANDBOX_ID,
  SESSION,
  SESSION_NEXT,
  SESSION_THIRD,
  TIMERS,
  connectAndHello,
  createFakeProvider,
  framesHandled,
  kiloSessionIdFor,
  prepareInput,
  promptPayload,
  readAlarm,
  readRouteRow,
  readState,
  releaseGate,
  routeSpec,
  runAlarm,
  sandboxNamespace,
  setAllocationField,
  setup,
} from './helpers/sandbox-control-v2-routes-helpers.js';

afterEach(async () => {
  await reset();
});

describe('SandboxControlV2 routes and forwarding', () => {
  it('reconstruction restores no notification backlog or replay and leaves durable route state unchanged', async () => {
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
      lastMessageId: 'in-memory',
    });
    // The outcome is queued behind the held batch.
    await framesHandled(stub, wrapper);
    const routeBefore = await readRouteRow(stub, SESSION);
    const allocationBefore = await readState(stub);
    await evictAllDurableObjects();
    expect(await readRouteRow(stub, SESSION)).toEqual(routeBefore);
    expect(await readState(stub)).toEqual(allocationBefore);
    const deliveredBeforeReconstruction = peer.outcomes.length;
    expect(deliveredBeforeReconstruction).toBeLessThanOrEqual(1);
    await runInDurableObject(stub, instance => {
      instance.sessionPeerFor = (_owner, sessionId) => peer.forSession(sessionId);
    });
    await stub.status({ sessionId: SESSION });
    expect(peer.outcomes).toHaveLength(deliveredBeforeReconstruction);
    wrapper.close();
  });

  it('stops an idle sandbox, loses ready routes and deletes them', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;

    await setAllocationField(stub, {
      last_activity_at: Date.now() - (TIMERS.idleMs + 1_000),
    });
    await runAlarm(stub);

    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
        state: 'lost',
        attemptId,
        reason: 'sandbox_stopped',
      })
    );
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(provider.stopCalls).toEqual([provider.refs[0]]);
    expect(await readRouteRow(stub, SESSION)).toBeNull();
  });

  it('cancels every chat in the workspace and stops the physical sandbox', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    await stub.prepare(prepareInput(SESSION_NEXT));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION_NEXT });
    await waitFor(async () => {
      expect((await readRouteRow(stub, SESSION_NEXT))?.state).toBe('ready');
    });

    const result = await stub.cancelWorkspace({ sessionId: SESSION, requestedAt: Date.now() });

    expect(result.stopEpoch).toBe(1);
    expect(await readRouteRow(stub, SESSION)).toBeNull();
    expect(await readRouteRow(stub, SESSION_NEXT)).toBeNull();
    await waitFor(() => expect(provider.stopCalls).toEqual([provider.refs[0]]));
    await waitFor(() =>
      expect(peer.workspaceStops.map(entry => entry.sessionId).sort()).toEqual(
        [SESSION, SESSION_NEXT].sort()
      )
    );
    expect(peer.workspaceStops.every(entry => entry.payload.stopEpoch === 1)).toBe(true);
    expect(peer.routeUpdatesFor(SESSION_NEXT).some(update => update.state === 'lost')).toBe(false);
  });

  it('replays a dropped workspace_stopped from the alarm until acknowledged', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    await stub.prepare(prepareInput(SESSION_NEXT));
    peer.workspaceStopOnline = false;

    await stub.cancelWorkspace({ sessionId: SESSION, requestedAt: Date.now() });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(peer.workspaceStops).toEqual([]);
    const prefix = 'control_plane_pending_workspace_stop/';
    const pending = await runInDurableObject(stub, (_instance, state) =>
      Array.from(state.storage.kv.list<unknown>({ prefix }))
    );
    expect(pending).toHaveLength(2);
    expect(await readAlarm(stub)).not.toBeNull();

    await runInDurableObject(stub, (_instance, state) => {
      for (const [key, value] of state.storage.kv.list<{ dueAt: number }>({ prefix })) {
        state.storage.kv.put(key, { ...value, dueAt: 0 });
      }
    });
    peer.workspaceStopOnline = true;
    await runAlarm(stub);

    await waitFor(() =>
      expect(peer.workspaceStops.map(entry => entry.sessionId).sort()).toEqual(
        [SESSION, SESSION_NEXT].sort()
      )
    );
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        Array.from(state.storage.kv.list<unknown>({ prefix }))
      )
    ).toEqual([]);
  });

  it('does not let an old acknowledgement clear a newer workspace stop', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = peer.forSession.bind(peer);
    peer.forSession = sessionId => {
      const target = original(sessionId);
      if (sessionId !== SESSION) return target;
      return {
        ...target,
        onWorkspaceStopped: async payload => {
          started.resolve();
          await release.promise;
          return target.onWorkspaceStopped(payload);
        },
      };
    };

    await stub.cancelWorkspace({ sessionId: SESSION, requestedAt: Date.now() });
    await started.promise;
    const prefix = 'control_plane_pending_workspace_stop/';
    const key = `${prefix}${SESSION}`;
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put(key, {
        payload: { requestedAt: Date.now() + 10, stopEpoch: 2, attemptId: 'attempt-newer' },
        dueAt: 0,
      });
    });
    release.resolve();
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(
      await runInDurableObject(stub, (_instance, state) =>
        Array.from(state.storage.kv.list<unknown>({ prefix }))
      )
    ).toHaveLength(1);

    await runAlarm(stub);

    await waitFor(() =>
      expect(peer.workspaceStops.at(-1)?.payload).toMatchObject({
        stopEpoch: 2,
        attemptId: 'attempt-newer',
      })
    );
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        Array.from(state.storage.kv.list<unknown>({ prefix }))
      )
    ).toEqual([]);
  });

  it('deletes malformed pending workspace stops instead of replaying them', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    const prefix = 'control_plane_pending_workspace_stop/';
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put(`${prefix}fractional-epoch`, {
        payload: { requestedAt: 1, stopEpoch: 1.5, attemptId: 'attempt-fractional' },
        dueAt: 0,
      });
      state.storage.kv.put(`${prefix}overlong-attempt`, {
        payload: { requestedAt: 1, stopEpoch: 1, attemptId: 'a'.repeat(129) },
        dueAt: 0,
      });
      state.storage.kv.put(`${prefix}empty-attempt`, {
        payload: { requestedAt: 1, stopEpoch: 1, attemptId: '' },
        dueAt: 0,
      });
    });

    await runAlarm(stub);

    expect(peer.workspaceStops).toEqual([]);
    expect(
      await runInDurableObject(stub, (_instance, state) =>
        Array.from(state.storage.kv.list<unknown>({ prefix }))
      )
    ).toEqual([]);
  });

  it('treats a malformed stored workspace stop as unset', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('control_plane_workspace_stop', { epoch: 2.5, at: -1 })
    );

    const result = await stub.cancelWorkspace({ sessionId: SESSION, requestedAt: Date.now() });

    expect(result.stopEpoch).toBe(1);
    expect(Number.isInteger(result.stopAt)).toBe(true);
  });

  it('refuses stale work after a workspace stop but lets new intent restart it', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const stoppedAt = Date.now();
    const { stopEpoch, stopAt } = await stub.cancelWorkspace({
      sessionId: SESSION,
      requestedAt: stoppedAt,
    });

    await expect(
      stub.prepare({
        ...prepareInput(SESSION_NEXT),
        stopEpoch: 0,
        intentAt: stoppedAt,
      })
    ).resolves.toEqual({ state: 'unknown', stopEpoch, stopAt });
    expect(await readRouteRow(stub, SESSION_NEXT)).toBeNull();

    const fresh = await stub.prepare({
      ...prepareInput(SESSION_NEXT),
      stopEpoch,
      intentAt: stoppedAt + 1,
    });
    expect(fresh.state).toBe('preparing');
    expect((await readRouteRow(stub, SESSION_NEXT))?.state).toBe('preparing');
  });

  it('accepts a private restart while the sibling never observed the stop', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    const stoppedAt = Date.now();
    const { stopEpoch } = await stub.cancelWorkspace({
      sessionId: SESSION,
      requestedAt: stoppedAt,
    });

    // A message created after Stop is new intent even when this chat still
    // carries the old epoch because the stop notification was lost.
    const view = await stub.prepare({
      ...prepareInput(SESSION_NEXT),
      stopEpoch: 0,
      intentAt: Date.now() + 5,
    });
    expect(view.state).toBe('preparing');
    expect(stopEpoch).toBe(1);
  });

  it('keeps a retried Stop idempotent so it cannot cancel a newer attempt', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const requestedAt = Date.now();
    const first = await stub.cancelWorkspace({ sessionId: SESSION, requestedAt });
    await waitFor(() => expect(provider.stopCalls).toHaveLength(1));

    const fresh = await stub.prepare({
      ...prepareInput(SESSION_NEXT),
      stopEpoch: first.stopEpoch,
      intentAt: requestedAt + 1,
    });
    expect(fresh.state).toBe('preparing');
    expect((await readRouteRow(stub, SESSION_NEXT))?.state).toBe('preparing');

    // The same accepted Stop arrives again (retry after a lost response).
    await expect(stub.cancelWorkspace({ sessionId: SESSION, requestedAt })).resolves.toEqual(first);
    expect((await readRouteRow(stub, SESSION_NEXT))?.state).toBe('preparing');
    expect(provider.stopCalls).toHaveLength(1);
  });

  it('retires preparation that started after requestedAt but before the Stop ran', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    const requestedAt = Date.now() - 10;
    await stub.prepare(prepareInput(SESSION));

    const result = await stub.cancelWorkspace({ sessionId: SESSION, requestedAt });

    expect(result.stopAt).toBeGreaterThan(requestedAt);
    expect(await readRouteRow(stub, SESSION)).toBeNull();
    await waitFor(() => expect(provider.stopCalls).toHaveLength(1));
  });

  it('does not prepare a cancelled workspace when a wrapper connects afterwards', async () => {
    const provider = createFakeProvider({ gateStop: true });
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const launchEnv = provider.launchEnvs[0];
    const credential = launchEnv?.SANDBOX_CONTROL_CREDENTIAL;
    const allocationId = launchEnv?.CONTROL_PLANE_ALLOCATION_ID;
    if (!credential || !allocationId) throw new Error('launch environment is missing identity');

    await stub.cancelWorkspace({ sessionId: SESSION, requestedAt: Date.now() });
    expect(await readRouteRow(stub, SESSION)).toBeNull();

    // A wrapper that opens its socket after Stop finds no route to prepare.
    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await wrapper.hello({ wrapperId: 'wr_late', allocationId });
    if (reply?.type === 'welcome') expect(await wrapper.next(100)).toBeNull();
    expect(await readRouteRow(stub, SESSION)).toBeNull();

    await waitFor(() => expect(provider.stopGates).toHaveLength(1));
    await releaseGate(stub, () => provider.stopGates[0]?.('terminal'));
    expect(await readRouteRow(stub, SESSION)).toBeNull();
  });

  it('leaves an independently placed workspace sandbox untouched', async () => {
    const provider = createFakeProvider();
    const otherProvider = createFakeProvider();
    const { stub } = await setup(provider);
    const otherStub = sandboxNamespace.getByName(`${SANDBOX_ID}_other`);
    const otherPeer = new FakeSessionPeer();
    await runInDurableObject(otherStub, async instance => {
      await instance.getAllocationState();
      installFakeSandboxEnv(instance, createFakeCredentialBroker());
      installFakeProvider(instance, otherProvider.adapter);
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => otherPeer.forSession(sessionId),
      });
    });
    await stub.prepare(prepareInput(SESSION));
    await otherStub.prepare(prepareInput(SESSION_THIRD));

    await stub.cancelWorkspace({ sessionId: SESSION, requestedAt: Date.now() });

    expect((await readRouteRow(otherStub, SESSION_THIRD))?.state).toBe('preparing');
    expect(provider.stopCalls).toHaveLength(1);
    expect(otherProvider.stopCalls).toEqual([]);
  });

  it.each([
    'code-review',
    'slack',
    'github',
    'linear',
    'discord',
    'security-agent',
    'security-remediation',
    'webhook',
    'cli',
    'unrecognized-origin',
    'cloud-agent-web',
    undefined,
  ])('applies the idle timeout for origin %s', async origin => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, origin));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    const shortIdle = origin !== 'cloud-agent-web';
    const idleMs = shortIdle ? 60_000 : TIMERS.idleMs;
    expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(idleMs);
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
      'sent'
    );
    expect(await wrapper.next()).toMatchObject({ type: 'session.prompt' });
    wrapper.send({
      type: 'session.outcome',
      sessionId: SESSION,
      status: 'completed',
      lastMessageId: 'm1',
    });
    await waitFor(() => expect(peer.outcomes).toHaveLength(1));
    if (origin === 'code-review') {
      await evictAllDurableObjects();
      await setup(provider);
      expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(idleMs);
    }
    await setAllocationField(stub, { last_activity_at: Date.now() - 59_000 });
    const earlyHeartbeatAt = Date.now();
    wrapper.heartbeat(false);
    await waitFor(async () =>
      expect((await readState(stub)).lastFrameAt).toBeGreaterThanOrEqual(earlyHeartbeatAt)
    );
    await runAlarm(stub);
    expect((await readState(stub)).kind).toBe('connected');
    expect(provider.stopCalls).toEqual([]);
    await setAllocationField(stub, { last_activity_at: Date.now() - 61_000 });
    await runAlarm(stub);
    expect((await readState(stub)).kind).toBe('connected');
    const idleHeartbeatAt = Date.now();
    wrapper.heartbeat(false);

    if (shortIdle) {
      await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
      expect(provider.stopCalls).toEqual([provider.refs[0]]);
      expect(await readRouteRow(stub, SESSION)).toBeNull();
      expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(TIMERS.idleMs);
      await stub.prepare(prepareInput(SESSION, origin));
      await waitFor(() => expect(provider.createCalls).toBe(2));
    } else {
      await waitFor(async () =>
        expect((await readState(stub)).lastFrameAt).toBeGreaterThanOrEqual(idleHeartbeatAt)
      );
      expect((await readState(stub)).kind).toBe('connected');
      expect(provider.stopCalls).toEqual([]);
    }
    wrapper.close();
  });

  it('derives only the connected idle window from routes, not shared timers or notifications', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, 'code-review'));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    const allocation = await readState(stub);

    // The idle window is derived from the routes on every read.
    const idleWindow = async () => (await stub.getStatusSnapshot()).inactivityTimeoutMs;
    expect(await idleWindow()).toBe(60_000);
    await runInDurableObject(stub, (_instance, state) =>
      sandboxDb(state)
        .update(routesTable)
        .set({ credential_source: null })
        .where(eq(routesTable.session_id, SESSION))
        .run()
    );
    expect(await idleWindow()).toBe(60_000);
    await runInDurableObject(stub, (_instance, state) =>
      writeRoute(sandboxDb(state), {
        sessionId: SESSION_NEXT,
        spec: routeSpec(SESSION_NEXT),
        grant: null,
        credentialSource: prepareInput(SESSION_NEXT, 'cloud-agent-web').credentials,
        repoKey: null,
        state: 'failed',
        attemptId: 'web-route',
        attemptDeadlineAt: 0,
        reason: 'workspace_setup_failed',
      })
    );
    expect(await idleWindow()).toBe(TIMERS.idleMs);
    expect((await readState(stub)).kind).toBe(allocation.kind);
    wrapper.close();
  });

  it('keeps the interactive window when a credential source is unreadable', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, 'code-review'));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(60_000);

    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage, { logger: false })
        .update(routesTable)
        .set({ credential_source: '{not json' })
        .where(eq(routesTable.session_id, SESSION))
        .run();
    });
    expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(TIMERS.idleMs);
    wrapper.close();
  });

  it('ignores an unbound idle heartbeat after the unattended idle window', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, 'code-review'));
    const { wrapper, credential } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    const unbound = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    await setAllocationField(stub, { last_activity_at: Date.now() - 61_000 });
    const before = await readState(stub);
    unbound.heartbeat(false);
    expect(await unbound.next(50)).toBeNull();
    expect(await readState(stub)).toEqual(before);
    expect(provider.stopCalls).toEqual([]);
    unbound.close();
    wrapper.close();
  });

  it.each(['active', 'idle', 'delivery'] as const)(
    'preserves unattended reconnect timing after %s activity',
    async activity => {
      const provider = createFakeProvider();
      const { stub, peer } = await setup(provider);
      await stub.prepare(prepareInput(SESSION, 'code-review'));
      const { wrapper } = await connectAndHello(provider);
      await wrapper.next();
      wrapper.send({ type: 'session.ready', sessionId: SESSION });
      await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
      const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;

      const heartbeatAt = Date.now();
      await setAllocationField(stub, {
        last_activity_at: heartbeatAt - 1_000,
        last_frame_at: heartbeatAt - 1_000,
      });
      wrapper.heartbeat(true);
      await waitFor(async () =>
        expect((await readState(stub)).lastActivityAt).toBeGreaterThanOrEqual(heartbeatAt)
      );
      if (activity === 'delivery') {
        await setAllocationField(stub, {
          last_activity_at: Date.now() - 1_000,
          last_frame_at: Date.now() - 1_000,
        });
        expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] })).toBe(
          'sent'
        );
        expect(await wrapper.next()).toMatchObject({ type: 'session.prompt' });
        const delivered = await readState(stub);
        expect(delivered.lastActivityAt).toBeGreaterThan(delivered.lastFrameAt ?? 0);
      } else if (activity === 'idle') {
        await setAllocationField(stub, { last_activity_at: Date.now() - 30_000 });
        const idleHeartbeatAt = Date.now();
        wrapper.heartbeat(false);
        await waitFor(async () =>
          expect((await readState(stub)).lastFrameAt).toBeGreaterThanOrEqual(idleHeartbeatAt)
        );
      }
      wrapper.close();
      await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));

      const disconnected = await readState(stub);
      const activityOffset = (disconnected.lastActivityAt ?? 0) - (disconnected.lastFrameAt ?? 0);
      const activeAt = Date.now() - 65_000;
      await setAllocationField(stub, {
        last_activity_at: activeAt + activityOffset,
        last_frame_at: activeAt,
      });
      await runAlarm(stub);
      expect((await readState(stub)).kind).toBe('disconnected');
      expect(provider.stopCalls).toEqual([]);
      expect(await readAlarm(stub)).toBe(activeAt + TIMERS.reconnectMs);
      expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(TIMERS.idleMs);

      const lostAt = Date.now() - (TIMERS.reconnectMs + 1_000);
      await setAllocationField(stub, {
        last_activity_at: lostAt + activityOffset,
        last_frame_at: lostAt,
      });
      await runAlarm(stub);
      await waitFor(() =>
        expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
          state: 'lost',
          attemptId,
          reason: 'connection_lost',
        })
      );
      await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    }
  );

  it('lets active unattended work report activity after a late reconnect', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, 'code-review'));
    const { wrapper, credential, allocationId } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    wrapper.close();
    await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));

    const activeAt = Date.now() - 70_000;
    await setAllocationField(stub, { last_activity_at: activeAt, last_frame_at: activeAt });
    const reconnected = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    expect(await reconnected.hello({ wrapperId: 'wr_1', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    const state = await readState(stub);
    expect(state.kind).toBe('connected');
    expect(state.lastActivityAt).toBe(activeAt);
    await runAlarm(stub);
    expect((await readState(stub)).kind).toBe('connected');
    expect(provider.stopCalls).toEqual([]);

    const heartbeatAt = Date.now();
    reconnected.heartbeat(true);
    await waitFor(async () =>
      expect((await readState(stub)).lastActivityAt).toBeGreaterThanOrEqual(heartbeatAt)
    );
    reconnected.close();
  });

  it('retains a late-reconnected sandbox while runtime credentials are still preparing', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    const mintingPeer = createRuntimeProxyMintingPeer(env, sessionId => ({
      userId: 'user_123',
      kiloSessionId: kiloSessionIdFor(sessionId),
    }));
    let holdMint = false;
    let mintStarted = false;
    let releaseMint: (() => void) | undefined;
    await runInDurableObject(stub, instance => {
      setEnv(instance, { WORKER_URL: 'https://worker.example.com' });
      instance.sessionPeerFor = (_owner, sessionId) => {
        const peer = mintingPeer(sessionId);
        return {
          ...peer,
          issueRuntimeCredentialProxyGrant: async fence => {
            if (holdMint) {
              mintStarted = true;
              await new Promise<void>(resolve => {
                releaseMint = resolve;
              });
            }
            return peer.issueRuntimeCredentialProxyGrant(fence);
          },
        };
      };
    });
    const input = prepareInput(SESSION, 'code-review');
    const payload = btoa(JSON.stringify({ runtimeAuthorization: { id: 'ra_idle' } }))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
    input.credentials.kiloToken = `e30.${payload}.sig`;
    input.spec.runtimeIsolation = 'per-session';
    await stub.prepare(input);
    const { wrapper, credential, allocationId } = await connectAndHello(provider);
    expect(await wrapper.next()).toMatchObject({ type: 'session.prepare' });
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    wrapper.close();
    await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));

    const activeAt = Date.now() - 70_000;
    await setAllocationField(stub, { last_activity_at: activeAt, last_frame_at: activeAt });
    holdMint = true;
    const reconnected = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    try {
      expect(await reconnected.hello({ wrapperId: 'wr_2', allocationId })).toMatchObject({
        type: 'welcome',
      });
      await waitFor(() => expect(mintStarted).toBe(true));
      expect(await reconnected.next(50)).toBeNull();
      const heartbeatAt = Date.now();
      reconnected.heartbeat(false);
      await waitFor(async () =>
        expect((await readState(stub)).lastFrameAt).toBeGreaterThanOrEqual(heartbeatAt)
      );
      expect(await readState(stub)).toMatchObject({ kind: 'connected', allocationId });
      expect((await readRouteRow(stub, SESSION))?.state).toBe('preparing');
      expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(TIMERS.idleMs);
      expect(provider.stopCalls).toEqual([]);
      expect(provider.createCalls).toBe(1);

      await releaseGate(stub, () => releaseMint?.());
      expect(await reconnected.next()).toMatchObject({ type: 'session.prepare' });
      reconnected.send({ type: 'session.ready', sessionId: SESSION });
      await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
      expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(60_000);
      reconnected.heartbeat(false);
      await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    } finally {
      await releaseGate(stub, () => releaseMint?.());
      reconnected.close();
    }
  });

  it('keeps unattended work alive on active heartbeats but not idle heartbeats', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, 'code-review'));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    await setAllocationField(stub, { last_activity_at: Date.now() - 61_000 });
    const heartbeatAt = Date.now();
    wrapper.heartbeat(true);
    await waitFor(async () =>
      expect((await readState(stub)).lastActivityAt).toBeGreaterThanOrEqual(heartbeatAt)
    );
    await waitFor(() => expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]));
    await runAlarm(stub);
    expect((await readState(stub)).kind).toBe('connected');
    expect(provider.stopCalls).toEqual([]);

    const lastActivityAt = Date.now() - 30_000;
    await setAllocationField(stub, {
      last_activity_at: lastActivityAt,
      last_frame_at: Date.now() - 1_000,
    });
    const idleHeartbeatAt = Date.now();
    wrapper.heartbeat(false);
    await waitFor(async () =>
      expect((await readState(stub)).lastFrameAt).toBeGreaterThanOrEqual(idleHeartbeatAt)
    );
    expect((await readState(stub)).lastActivityAt).toBe(lastActivityAt);
    expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]);
    await setAllocationField(stub, { last_activity_at: Date.now() - 61_000 });
    await runAlarm(stub);
    expect((await readState(stub)).kind).toBe('connected');
    wrapper.heartbeat(false);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(provider.stopCalls).toEqual([provider.refs[0]]);
  });

  it('keeps the provider lease unchanged when the last unattended route is released', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, 'code-review'));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    wrapper.heartbeat(true);
    await waitFor(() => expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]));
    await stub.release({ sessionId: SESSION });
    expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]);
    expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(TIMERS.idleMs);

    await setAllocationField(stub, { last_activity_at: Date.now() - 121_000 });
    const idleHeartbeatAt = Date.now();
    wrapper.heartbeat(false);
    await waitFor(async () =>
      expect((await readState(stub)).lastFrameAt).toBeGreaterThanOrEqual(idleHeartbeatAt)
    );
    await runAlarm(stub);
    expect((await readState(stub)).kind).toBe('connected');
    expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]);
    expect(provider.stopCalls).toEqual([]);
    wrapper.close();
  });

  it('keeps the provider lease unchanged when a web session joins an unattended sandbox', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, 'code-review'));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    wrapper.heartbeat(true);
    await waitFor(() => expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]));
    await stub.prepare(prepareInput(SESSION_NEXT, 'cloud-agent-web'));
    expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION_NEXT });
    await waitFor(async () =>
      expect((await readRouteRow(stub, SESSION_NEXT))?.state).toBe('ready')
    );

    await setAllocationField(stub, { last_activity_at: Date.now() - 121_000 });
    const idleHeartbeatAt = Date.now();
    wrapper.heartbeat(false);
    await waitFor(async () =>
      expect((await readState(stub)).lastFrameAt).toBeGreaterThanOrEqual(idleHeartbeatAt)
    );
    await runAlarm(stub);
    expect((await readState(stub)).kind).toBe('connected');
    expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]);
    expect(provider.stopCalls).toEqual([]);
    wrapper.close();
  });

  it('keeps the unattended window when a session without an origin joins', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, 'code-review'));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    wrapper.heartbeat(true);
    await waitFor(() => expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]));
    await stub.prepare(prepareInput(SESSION_NEXT));
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION_NEXT });
    await waitFor(async () =>
      expect((await readRouteRow(stub, SESSION_NEXT))?.state).toBe('ready')
    );
    expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(60_000);
    expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]);

    const idleHeartbeatAt = Date.now();
    wrapper.heartbeat(false);
    await waitFor(async () =>
      expect((await readState(stub)).lastFrameAt).toBeGreaterThanOrEqual(idleHeartbeatAt)
    );
    await setAllocationField(stub, { last_activity_at: Date.now() - 61_000 });
    await runAlarm(stub);
    wrapper.heartbeat(false);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(provider.stopCalls).toEqual([provider.refs[0]]);
  });

  it('keeps the unattended window when invalid configuration inserts a route without credentials', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, 'code-review'));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(60_000);

    wrapper.heartbeat(true);
    await waitFor(() => expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]));
    expect(
      await stub.prepare({
        ...prepareInput(SESSION_NEXT, 'cloud-agent-web'),
        sandboxSelection: { provider: 'cloudflare-containers', egressMode: 'allowlist' },
      })
    ).toMatchObject({ state: 'failed', reason: 'invalid_configuration' });
    expect(await readRouteRow(stub, SESSION_NEXT)).toMatchObject({
      state: 'failed',
      credential_source: null,
    });
    expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(60_000);
    expect(provider.leaseCalls).toEqual([TIMERS.providerLeaseMs]);

    const idleHeartbeatAt = Date.now();
    wrapper.heartbeat(false);
    await waitFor(async () =>
      expect((await readState(stub)).lastFrameAt).toBeGreaterThanOrEqual(idleHeartbeatAt)
    );
    await setAllocationField(stub, { last_activity_at: Date.now() - 61_000 });
    await runAlarm(stub);
    wrapper.heartbeat(false);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(provider.stopCalls).toEqual([provider.refs[0]]);
  });

  it('preserves the web idle window in a mixed sandbox until the web route is released', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION, 'code-review'));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(60_000);
    await stub.prepare(prepareInput(SESSION_NEXT, 'cloud-agent-web'));
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION_NEXT });
    await waitFor(async () =>
      expect((await readRouteRow(stub, SESSION_NEXT))?.state).toBe('ready')
    );

    expect((await stub.getStatusSnapshot()).inactivityTimeoutMs).toBe(TIMERS.idleMs);
    await setAllocationField(stub, { last_activity_at: Date.now() - 61_000 });
    const idleHeartbeatAt = Date.now();
    wrapper.heartbeat(false);
    await waitFor(async () =>
      expect((await readState(stub)).lastFrameAt).toBeGreaterThanOrEqual(idleHeartbeatAt)
    );
    await runAlarm(stub);
    expect((await readState(stub)).kind).toBe('connected');
    expect(provider.stopCalls).toEqual([]);

    await stub.release({ sessionId: SESSION_NEXT });
    wrapper.heartbeat(false);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(provider.stopCalls).toEqual([provider.refs[0]]);
  });
});
