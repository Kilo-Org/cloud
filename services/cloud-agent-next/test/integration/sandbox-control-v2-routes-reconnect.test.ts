import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTROL_PLANE_PROTOCOL_VERSION } from '../../src/shared/control-plane-protocol.js';
import { SANDBOX_NOTIFICATION_LIMITS } from '../../src/control-plane/sandbox/notifications.js';
import { doCapabilityArgs } from '../../src/do-capability.js';
import { logger } from '../../src/logger.js';
import { createFakeCredentialBroker } from './helpers/fake-credentials.js';
import { createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { pendingNativeStart } from './helpers/pending-native-start.js';
import { supervisorStartup } from '../fixtures/supervisor-startup.js';
import { waitFor } from './wait-for.js';
import { failSocketWrites } from './helpers/sandbox-control.js';
import { installFakeProvider } from './helpers/sandbox-seams.js';
import {
  SANDBOX_ID,
  SESSION,
  SESSION_NEXT,
  SHARED_DIRECTORY,
  TIMERS,
  configuredPrepareInput,
  connectAndHello,
  createFakeProvider,
  framesHandled,
  kiloSessionIdFor,
  notificationLosses,
  prepareInput,
  promptPayload,
  readAlarm,
  readRouteRow,
  readState,
  releaseGate,
  runAlarm,
  setAllocationField,
  setRouteDeadline,
  setup,
} from './helpers/sandbox-control-v2-routes-helpers.js';

afterEach(async () => {
  await reset();
});

describe('SandboxControlV2 routes and forwarding', () => {
  it('bounds flood retention while heartbeat, reconnect, alarm and physical stop bypass a held peer', async () => {
    const floodBatches = 20;
    // Each flood batch's text starts with its index, so the peer can tell which ones it got.
    const chunk = (index: number) => `${index}:`.padEnd(500_000, 'x');
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper, credential, allocationId } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
        expect.objectContaining({ state: 'ready' })
      )
    );
    let release: (() => void) | undefined;
    let entered = false;
    // The flood batches the peer received after the held first batch, and their text.
    const delivered: number[] = [];
    let deliveredText = 0;
    await runInDurableObject(stub, instance => {
      instance.sessionPeerFor = (_owner, sessionId) => ({
        ...peer.forSession(sessionId),
        onEvents: async notification => {
          if (!entered) {
            entered = true;
            await new Promise<void>(resolve => {
              release = resolve;
            });
            return;
          }
          for (const event of notification.events) {
            const text = typeof event.properties.text === 'string' ? event.properties.text : '';
            if (text === 'held') continue;
            delivered.push(Number(text.slice(0, text.indexOf(':'))));
            deliveredText += text.length;
          }
        },
      });
    });
    const fields = vi.spyOn(logger, 'withFields');
    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'held' } }],
    });
    await waitFor(() => expect(entered).toBe(true));
    // A flood larger than the retained-bytes bound queues behind the held batch.
    for (let index = 0; index < floodBatches; index++) {
      wrapper.send({
        type: 'session.events',
        sessionId: SESSION,
        events: [{ type: 'text', properties: { text: chunk(index) } }],
      });
    }
    const before = await readState(stub);
    wrapper.heartbeat(true);
    // The heartbeat is ordered after twenty 500 KB flood frames, so give the
    // runtime the standard poll budget to parse and handle them first. A
    // heartbeat blocked behind the held peer still never lands until release.
    await waitFor(async () =>
      expect((await readState(stub)).lastFrameAt).toBeGreaterThan(before.lastFrameAt ?? 0)
    );
    const reconnect = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    expect(await reconnect.hello({ wrapperId: 'wr_1', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    expect((await readState(stub)).kind).toBe('connected');
    await setAllocationField(stub, { last_activity_at: Date.now() - TIMERS.idleMs - 1 });
    await runAlarm(stub);
    await waitFor(() => expect(provider.stopCalls).toHaveLength(1), { timeout: 500 });
    expect((await readState(stub)).kind).toBe('stopped');
    await releaseGate(stub, () => release?.());
    // The bound dropped the oldest flood batches and kept the newest, which reach the peer once
    // it answers: every batch is delivered or counted lost, and the peer never got more than the
    // bound retains. The cap on retained entries is in notifications.test.ts, since a flood that
    // reaches it would need over a thousand frames.
    const capacityLost = () =>
      notificationLosses(fields)
        .filter(loss => loss.cause === 'capacity')
        .reduce((sum, loss) => sum + Number(loss.eventCount), 0);
    await waitFor(() => expect(delivered.length + capacityLost()).toBe(floodBatches), {
      timeout: 5_000,
    });
    expect(capacityLost()).toBeGreaterThan(0);
    expect(delivered.length).toBeGreaterThan(0);
    expect(delivered).toEqual(
      Array.from({ length: delivered.length }, (_, index) => capacityLost() + index)
    );
    expect(deliveredText).toBeLessThanOrEqual(SANDBOX_NOTIFICATION_LIMITS.bytes);
    wrapper.close();
    reconnect.close();
  });

  it('keeps surviving events before outcome and delivers a transcript batch after its deadline', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    const held = Promise.withResolvers<void>();
    const lostResponse = Promise.withResolvers<void>();
    let heldEntered = false;
    const retryAttempts: Array<{ delivery: { id: string; expiresAt: number }; startedAt: number }> =
      [];
    await runInDurableObject(stub, instance => {
      instance.sessionPeerFor = (_owner, sessionId) => {
        const target = peer.forSession(sessionId);
        return {
          ...target,
          onEvents: async notification => {
            if (notification.events.some(event => event.properties.text === 'held')) {
              heldEntered = true;
              await held.promise;
            }
            if (notification.events.some(event => event.properties.text === 'retry')) {
              if (!notification.delivery) throw new Error('Missing transcript delivery');
              retryAttempts.push({ delivery: notification.delivery, startedAt: Date.now() });
              if (retryAttempts.length === 1) return lostResponse.promise;
            }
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
    await waitFor(() => expect(heldEntered).toBe(true));
    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'a' } }],
    });
    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'b' } }],
    });
    wrapper.send({
      type: 'session.outcome',
      sessionId: SESSION,
      status: 'completed',
      lastMessageId: 'msg-order',
    });
    // Both batches coalesce into one entry queued ahead of the outcome.
    await framesHandled(stub, wrapper);
    await releaseGate(stub, held.resolve);
    await waitFor(() => expect(peer.outcomes).toHaveLength(1));
    expect(
      peer.events.flatMap(entry => entry.notification.events.map(event => event.properties.text))
    ).toEqual(['held', 'a', 'b']);
    expect(peer.received.slice(-3).map(entry => entry.kind)).toEqual([
      'events',
      'events',
      'outcome',
    ]);

    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'text', properties: { text: 'retry' } }],
    });
    await waitFor(() =>
      expect(
        peer.events.flatMap(entry => entry.notification.events.map(event => event.properties.text))
      ).toEqual(['held', 'a', 'b', 'retry'])
    );
    await releaseGate(stub, lostResponse.resolve);
    wrapper.close();
    expect(retryAttempts).toHaveLength(2);
    const [first, retry] = retryAttempts;
    expect(first.delivery).toEqual({ id: expect.any(String), expiresAt: expect.any(Number) });
    expect(retry.delivery).toEqual(first.delivery);
    expect(first.startedAt).toBeLessThan(first.delivery.expiresAt);
    expect(retry.startedAt).toBeGreaterThanOrEqual(first.delivery.expiresAt);
  });

  it('accounts for wrapper events_dropped internally without forwarding a public marker', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    const before = peer.received.length;
    const fields = vi.spyOn(logger, 'withFields');
    wrapper.send({ type: 'events_dropped', dropped: 321 });
    // The loss is reported once the reporting budget has passed.
    await waitFor(
      () =>
        expect(notificationLosses(fields)).toContainEqual(
          expect.objectContaining({
            cause: 'wrapper',
            droppedCount: 321,
            eventCount: 0,
            attempts: 0,
            droppedBytes: 0,
            maxQueueAgeMs: 0,
          })
        ),
      { timeout: 5_000 }
    );
    expect(peer.received).toHaveLength(before);
    wrapper.close();
  });

  it('replays the workspace configuration when the wrapper is replaced', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(configuredPrepareInput(SESSION, SHARED_DIRECTORY));
    const { wrapper, credential, allocationId } = await connectAndHello(provider, 'wr_1', {
      workspaceConfiguration: true,
    });
    const first = await wrapper.next();
    if (first?.type !== 'session.attach') throw new Error('expected session.attach');
    expect(first.workspace).toBeDefined();
    expect(first.workspace.runtimeInstructions).toEqual([
      { name: 'profile-proof', content: 'SYNTHETIC_ENABLED_PROFILE_INSTRUCTION' },
    ]);
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    wrapper.close();
    await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));
    const replacement = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential,
      workspaceConfiguration: true,
      runtimeInstructions: true,
    });
    try {
      expect(
        await replacement.hello({
          wrapperId: 'wr_2',
          allocationId,
        })
      ).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });

      const replay = await replacement.next();
      expect(replay?.type).toBe('session.attach');
      if (replay?.type !== 'session.attach') throw new Error('expected session.attach');
      expect(replay.spec.sessionId).toBe(SESSION);
      expect(replay.workspace).toEqual(first.workspace);
    } finally {
      replacement.close();
    }
  });

  it('keeps the full legacy session.prepare spec without workspace configuration support', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(configuredPrepareInput(SESSION, SHARED_DIRECTORY));
    const { wrapper } = await connectAndHello(provider);

    const frame = await wrapper.next();
    expect(frame?.type).toBe('session.prepare');
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(frame.spec.setupCommands).toEqual(['echo shared']);
    expect(frame.spec.runtimeInstructions).toEqual([
      { name: 'profile-proof', content: 'SYNTHETIC_ENABLED_PROFILE_INSTRUCTION' },
    ]);
    expect(frame.spec.runtimeAgents).toEqual([{ slug: 'helper', name: 'Helper', config: {} }]);
    expect(frame.spec.modelContextLimits).toEqual({ 'example/model': 50_000 });
    expect(frame.spec.kiloCommands).toEqual([{ name: 'review', template: 'Review the change' }]);
  });

  it('gives a re-prepare after a wrapper restart a fresh attempt', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper, credential, allocationId } = await connectAndHello(provider, 'wr_1');
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    const before = await readRouteRow(stub, SESSION);
    const wrapper2 = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await wrapper2.hello({ wrapperId: 'wr_2', allocationId });
    expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });

    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
        state: 'lost',
        attemptId: before?.attempt_id,
        reason: 'agent_restarted',
      })
    );
    const after = await readRouteRow(stub, SESSION);
    expect(after?.state).toBe('preparing');
    expect(after?.attempt_id).not.toBe(before?.attempt_id);
    expect(after?.attempt_deadline_at).toBeGreaterThan(before?.attempt_deadline_at ?? 0);

    const reprepareFrame = await wrapper2.next();
    expect(reprepareFrame).toMatchObject({ type: 'session.prepare' });
    if (reprepareFrame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(reprepareFrame.spec.attemptId).toBe(after?.attempt_id);
  });

  it('carries the latest saved worktree recovery into a wrapper restart', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    const initial = prepareInput(SESSION);
    initial.spec = {
      ...initial.spec,
      worktreeRecovery: {
        files: [{ path: 'old.txt', status: 'added', patch: 'old patch' }],
      },
    };
    await stub.prepare(initial);
    const { wrapper, credential, allocationId } = await connectAndHello(provider, 'wr_1');
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    const latest = {
      files: [{ path: 'src/latest.ts', status: 'modified' as const, patch: 'latest patch' }],
    };
    const reprepare = prepareInput(SESSION);
    reprepare.spec = { ...reprepare.spec, worktreeRecovery: latest };
    await stub.prepare(reprepare);
    const row = await readRouteRow(stub, SESSION);
    expect(row).not.toBeNull();
    expect(JSON.parse(row?.spec ?? '{}').worktreeRecovery).toEqual(latest);

    wrapper.close();
    await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));
    const wrapper2 = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    await wrapper2.hello({ wrapperId: 'wr_2', allocationId });
    const frame = await wrapper2.next();
    expect(frame).toMatchObject({ type: 'session.prepare' });
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(frame.spec.worktreeRecovery).toEqual(latest);
    wrapper2.close();
    wrapper.close();
  });

  it('adopts a later saved worktree recovery while the route is still preparing', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    const prepared = {
      files: [{ path: 'old.txt', status: 'added' as const, patch: 'old patch' }],
    };
    const initial = prepareInput(SESSION);
    initial.spec = { ...initial.spec, worktreeRecovery: prepared };
    await stub.prepare(initial);
    expect((await readRouteRow(stub, SESSION))?.state).toBe('preparing');

    const late = {
      files: [{ path: 'src/late.ts', status: 'modified' as const, patch: 'late patch' }],
    };
    const reprepare = prepareInput(SESSION);
    reprepare.spec = { ...reprepare.spec, worktreeRecovery: late };
    await stub.prepare(reprepare);
    const row = await readRouteRow(stub, SESSION);
    expect(JSON.parse(row?.spec ?? '{}').worktreeRecovery).toEqual(late);

    const { wrapper } = await connectAndHello(provider, 'wr_1');
    const frame = await wrapper.next();
    expect(frame).toMatchObject({ type: 'session.prepare' });
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(frame.spec.worktreeRecovery).toEqual(late);
    wrapper.close();
  });

  it('re-notifies ready for the same wrapperId after a reconnect', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper, credential, allocationId } = await connectAndHello(provider, 'wr_1');
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    wrapper.close();
    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
        expect.objectContaining({ state: 'reconnecting' })
      )
    );
    expect(await readState(stub)).toMatchObject({ kind: 'disconnected' });

    const wrapper2 = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await wrapper2.hello({ wrapperId: 'wr_1', allocationId });
    expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });

    await waitFor(() => {
      const readyCount = peer
        .routeUpdatesFor(SESSION)
        .filter(update => update.state === 'ready').length;
      expect(readyCount).toBeGreaterThanOrEqual(2);
    });
  });

  it('preserves delivered work and the ready route across disconnect, eviction and same-wrapper reconnect', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper, credential, allocationId } = await connectAndHello(provider, 'wr_1');
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    const messageId = 'message-before-reset';
    expect(await stub.deliver({ sessionId: SESSION, messages: [promptPayload(messageId)] })).toBe(
      'sent'
    );
    expect(await wrapper.next()).toMatchObject({ type: 'session.prompt', payload: { messageId } });
    const routeBefore = await readRouteRow(stub, SESSION);

    wrapper.close();
    await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));
    const allocationBefore = await readState(stub);
    const alarmBefore = await readAlarm(stub);
    await evictAllDurableObjects();
    expect(await readState(stub)).toEqual(allocationBefore);
    expect(await readRouteRow(stub, SESSION)).toEqual(routeBefore);
    expect(await readAlarm(stub)).toBe(alarmBefore);
    await runInDurableObject(stub, instance => {
      installFakeProvider(instance, provider.adapter);
      instance.sessionPeerFor = (_ownerId, sessionId) => peer.forSession(sessionId);
    });

    const reconnected = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    expect(await reconnected.hello({ wrapperId: 'wr_1', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    await waitFor(async () => expect((await readState(stub)).kind).toBe('connected'));
    expect(await readRouteRow(stub, SESSION)).toEqual(routeBefore);
    expect((await readState(stub)).lastActivityAt).toBe(allocationBefore.lastActivityAt);
    expect(await reconnected.next(50)).toBeNull();
    reconnected.send({
      type: 'session.outcome',
      sessionId: SESSION,
      status: 'completed',
      lastMessageId: messageId,
    });
    await waitFor(() =>
      expect(peer.outcomes).toContainEqual(
        expect.objectContaining({
          sessionId: SESSION,
          status: 'completed',
          lastMessageId: messageId,
        })
      )
    );
    expect(peer.routeUpdatesFor(SESSION).some(update => update.state === 'lost')).toBe(false);
    expect(provider.createCalls).toBe(1);
    expect(provider.launchEnvs).toHaveLength(1);
    expect(provider.stopCalls).toEqual([]);
    reconnected.close();
  });

  it('returns the current view from prepare so a lost notification cannot wedge the session', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    // The Session DO may have missed the ready notification; prepare reports it.
    expect(await stub.prepare(prepareInput(SESSION))).toEqual({
      state: 'ready',
      attemptId: expect.any(String),
    });

    wrapper.close();
    await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));
    expect(await stub.prepare(prepareInput(SESSION))).toEqual({
      state: 'reconnecting',
      attemptId: expect.any(String),
    });
  });

  it('removes the route on release and tells the wrapper', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    await stub.release({ sessionId: SESSION });

    expect(await readRouteRow(stub, SESSION)).toBeNull();
    expect(await wrapper.next()).toMatchObject({ type: 'session.release', sessionId: SESSION });
    expect(await stub.status({ sessionId: SESSION })).toEqual({
      sessionId: SESSION,
      view: { state: 'unknown' },
      workspacePreparing: false,
      workspaceStopEpoch: 0,
      workspaceStopAt: 0,
    });
  });

  it('interrupts native preparation before its probe completes and waits only for destroy', async () => {
    const fields = vi.spyOn(logger, 'withFields');
    const native = await pendingNativeStart();
    const provider = createFakeProvider();
    provider.adapter.launch = async (ref, { env: launchEnv }) => {
      provider.launchEnvs.push({ ...launchEnv });
      await native.stub.launchWrapper({
        allocationRef: ref,
        command: supervisorStartup(),
        env: {},
        instance: 'standard-4',
        nativeImage: 'runtime-free',
      });
      return { startSource: 'image' };
    };
    provider.adapter.stop = async ref => {
      provider.stopCalls.push(ref);
      return ref === null ? 'terminal' : native.stub.stop(ref);
    };
    const { stub } = await setup(provider);
    try {
      await stub.prepare(prepareInput(SESSION));
      await waitFor(() => expect(native.container.probes).toBe(1));
      expect((await readState(stub)).kind).toBe('creating');

      await stub.cancelWorkspace({ sessionId: SESSION, requestedAt: Date.now() });
      await stub.prepare({ ...prepareInput(SESSION), stopEpoch: 1 });

      // The readiness read is still blocked. Destroy must already have started.
      await waitFor(() => expect(native.container.destroys).toBe(1));
      expect((await readState(stub)).kind).toBe('stopping');
      expect(native.container.starts).toBe(1);
      expect(provider.createCalls).toBe(1);

      native.releaseDestroy();
      await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
      expect(native.container.starts).toBe(2);
      const replacement = await readState(stub);
      expect(replacement.providerRef).toBe(provider.refs[1]);

      native.releaseProbe();
      await new Promise(resolve => setTimeout(resolve, 25));
      expect((await readState(stub)).allocationId).toBe(replacement.allocationId);
      expect(native.container.starts).toBe(2);
      const diagnostics = fields.mock.calls.map(([record]) => record.diagnosticEvent);
      expect(diagnostics).toContain('launch_interrupted');
      expect(diagnostics).not.toContain('create_failed');
      expect(diagnostics).not.toContain('snapshot_launch_failed');
    } finally {
      native.releaseProbe();
      native.releaseDestroy();
    }
  });

  it('returns at once and stores a new route when prepare runs during stopping', async () => {
    const provider = createFakeProvider({ gateStop: true });
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    // Drop the route so prepare must create one while the sandbox is stopping.
    await stub.release({ sessionId: SESSION });
    await wrapper.next();
    expect(await readRouteRow(stub, SESSION)).toBeNull();

    await setAllocationField(stub, {
      last_activity_at: Date.now() - (TIMERS.idleMs + 1_000),
    });
    await runAlarm(stub);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopping'));

    const stopping = await readState(stub);
    expect(await stub.prepare(prepareInput(SESSION))).toEqual({
      state: 'preparing',
      attemptId: expect.any(String),
      step: 'sandbox_create',
      detail: 'Waiting for the previous sandbox to stop',
    });
    expect((await readState(stub)).kind).toBe('stopping');
    const created = await readRouteRow(stub, SESSION);
    expect(created?.state).toBe('preparing');
    expect(created?.attempt_deadline_at ?? 0).toBeGreaterThan(Date.now());

    await releaseGate(stub, () => provider.stopGates[0]('terminal'));
    await waitFor(async () => {
      const state = await readState(stub);
      expect(state.allocationId).not.toBe(stopping.allocationId);
      expect(state.kind).toBe('starting');
    });
  });

  it('ignores session frames from a socket superseded by stopping', async () => {
    const provider = createFakeProvider({ gateStop: true });
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();

    await setAllocationField(stub, {
      last_activity_at: Date.now() - (TIMERS.idleMs + 1_000),
    });
    await runAlarm(stub);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopping'));

    // The old socket stays open during stopping; it must not move the route.
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect((await readRouteRow(stub, SESSION))?.state).toBe('preparing');
    expect(peer.routeUpdatesFor(SESSION).filter(update => update.state === 'ready')).toHaveLength(
      0
    );

    await releaseGate(stub, () => provider.stopGates[0]('terminal'));
  });

  it('keeps the attempt deadline armed while the wrapper is connected and active', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();

    // Active heartbeats keep the allocation alarm short, but an earlier route
    // deadline must still win the single alarm.
    wrapper.heartbeat(true);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('connected'));

    const deadline = Date.now() + 5_000;
    await setRouteDeadline(stub, SESSION, deadline);
    wrapper.heartbeat(true);
    await waitFor(async () => expect(await readAlarm(stub)).toBe(deadline));

    await setRouteDeadline(stub, SESSION, Date.now() - 1);
    await runAlarm(stub);
    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
        expect.objectContaining({
          state: 'failed',
          reason: 'preparation_timeout',
        })
      )
    );
    expect((await readRouteRow(stub, SESSION))?.state).toBe('failed');
  });

  it('fails a route with a session.failed subtype and ignores a late ready', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;

    // Capture the diagnostic the Sandbox DO writes for the failure the wrapper
    // reports over the socket: forwarding the count is the behaviour under test.
    const failedDiagnostics: Record<string, unknown>[] = [];
    const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      const bounded = fields as unknown as Record<string, unknown>;
      if (bounded.diagnosticEvent === 'route_failed') failedDiagnostics.push(bounded);
      return logger;
    });
    try {
      wrapper.send({
        type: 'session.failed',
        sessionId: SESSION,
        reason: 'workspace_setup_failed',
        step: 'checkout',
        subtype: 'git_branch_missing',
        // The wrapper's clone ref count must survive the frame's strict parse.
        remoteBranchRefCount: 4,
      });
      await waitFor(() =>
        expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
          state: 'failed',
          attemptId,
          reason: 'workspace_setup_failed',
          subtype: 'git_branch_missing',
        })
      );
      const failedRow = await readRouteRow(stub, SESSION);
      expect(failedRow?.state).toBe('failed');
      expect(failedRow?.failure_subtype).toBe('git_branch_missing');
      expect(failedDiagnostics).toContainEqual(
        expect.objectContaining({
          diagnosticEvent: 'route_failed',
          subtype: 'git_branch_missing',
          remoteBranchRefCount: 4,
        })
      );
    } finally {
      withFields.mockRestore();
    }

    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect((await readRouteRow(stub, SESSION))?.state).toBe('failed');
    expect(peer.routeUpdatesFor(SESSION).filter(update => update.state === 'ready')).toHaveLength(
      0
    );
  });

  it('logs partial review timings when the shared clone budget expires during fetch', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    const reviewCheckout = {
      rootLfsRule: 'unknown',
      cloneScope: 'review_base',
      cloneMs: 310_000,
      reviewRefFetchMs: 50_000,
      checkoutMs: 0,
      reviewTimeoutPhase: 'review_ref_fetch',
      reviewTimeoutSource: 'shared_budget',
    } as const;
    const fields = vi.spyOn(logger, 'withFields');
    try {
      wrapper.send({
        type: 'session.failed',
        sessionId: SESSION,
        reason: 'workspace_setup_failed',
        step: 'checkout',
        subtype: 'git_clone_timeout',
        reviewCheckout,
      });
      await waitFor(() =>
        expect(fields).toHaveBeenCalledWith(
          expect.objectContaining({
            diagnosticEvent: 'route_failed',
            subtype: 'git_clone_timeout',
            ...reviewCheckout,
          })
        )
      );
    } finally {
      fields.mockRestore();
    }
  });

  it('logs the closed git classifier evidence and step on an unmatched failure', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;

    // Capture the diagnostic the Sandbox DO writes for the frame the wrapper
    // reports over the socket: the closed evidence must reach route_failed.
    const failedDiagnostics: Record<string, unknown>[] = [];
    const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      const bounded = fields as unknown as Record<string, unknown>;
      if (bounded.diagnosticEvent === 'route_failed') failedDiagnostics.push(bounded);
      return logger;
    });
    try {
      wrapper.send({
        type: 'session.failed',
        sessionId: SESSION,
        reason: 'workspace_setup_failed',
        step: 'clone',
        subtype: 'workspace_setup_unknown',
        gitFailure: {
          matcher: 'unmatched',
          operation: 'clone',
          route: 'managed',
          termination: 'nonzero_exit',
          errorClass: 'repository_not_found',
          httpStatus: 404,
        },
      });
      await waitFor(() =>
        expect(peer.routeUpdatesFor(SESSION)).toContainEqual({
          state: 'failed',
          attemptId,
          reason: 'workspace_setup_failed',
          subtype: 'workspace_setup_unknown',
        })
      );
      expect(failedDiagnostics).toContainEqual(
        expect.objectContaining({
          diagnosticEvent: 'route_failed',
          subtype: 'workspace_setup_unknown',
          step: 'clone',
          gitMatcher: 'unmatched',
          gitOperation: 'clone',
          gitRoute: 'managed',
          gitTermination: 'nonzero_exit',
          gitErrorClass: 'repository_not_found',
          httpStatus: 404,
        })
      );
    } finally {
      withFields.mockRestore();
    }
  });

  it('forwards wrapper events and outcomes to the session peer', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();

    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'kilo.chunk', properties: { text: 'hi' } }],
    });
    await waitFor(() => expect(peer.events).toHaveLength(1));
    expect(peer.events[0]).toEqual({
      sessionId: SESSION,
      notification: {
        events: [{ type: 'kilo.chunk', properties: { text: 'hi' } }],
        delivery: { id: expect.any(String), expiresAt: expect.any(Number) },
      },
    });

    wrapper.send({
      type: 'session.outcome',
      sessionId: SESSION,
      status: 'failed',
      reason: 'assistant said no',
      assistantReason: 'model_unavailable',
      providerOwnership: 'byok',
      lastMessageId: 'msg-1',
    });
    await waitFor(() => expect(peer.outcomes).toHaveLength(1));
    expect(peer.outcomes[0]).toEqual({
      sessionId: SESSION,
      status: 'failed',
      reason: 'assistant said no',
      assistantReason: 'model_unavailable',
      providerOwnership: 'byok',
      lastMessageId: 'msg-1',
    });
  });

  it('delivers route, workspace settlement, events, and outcome notifications in order', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    // The sandbox create/start progress precedes the wrapper's notifications.
    await waitFor(() =>
      expect(peer.routeUpdatesFor(SESSION)).toContainEqual(
        expect.objectContaining({ state: 'preparing', step: 'sandbox_start' })
      )
    );
    const before = peer.received.length;

    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'kilo.chunk', properties: { text: 'hi' } }],
    });
    wrapper.send({
      type: 'session.outcome',
      sessionId: SESSION,
      status: 'completed',
      lastMessageId: 'm1',
    });

    await waitFor(() => expect(peer.received).toHaveLength(before + 4));
    expect(peer.received.slice(before).map(entry => entry.kind)).toEqual([
      'route',
      'workspace-preparation-settled',
      'events',
      'outcome',
    ]);
  });

  it('does not block prepare on a hanging events notification', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    const mint = createRuntimeProxyMintingPeer(env, sessionId => ({
      userId: 'user_123',
      kiloSessionId: kiloSessionIdFor(sessionId),
    }));
    await runInDurableObject(stub, instance => {
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => ({
          ...mint(sessionId),
          onRoute: async () => {},
          onEvents: () => new Promise<void>(() => {}),
          onOutcome: async () => {},
        }),
      });
    });
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();

    wrapper.send({
      type: 'session.events',
      sessionId: SESSION,
      events: [{ type: 'kilo.chunk', properties: {} }],
    });
    await new Promise(resolve => setTimeout(resolve, 100));

    const started = Date.now();
    const view = await stub.prepare(prepareInput(SESSION_NEXT));
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(view.state).toBe('preparing');
  });

  it('sends abort and answer when connected and reports not_connected otherwise', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);

    expect(await stub.abort({ sessionId: SESSION })).toBe('not_connected');
    expect(
      await stub.answer({ sessionId: SESSION, reply: { action: 'reject', questionId: 'q1' } })
    ).toBe('not_connected');

    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();

    expect(await stub.abort({ sessionId: SESSION })).toBe('sent');
    expect(await wrapper.next()).toMatchObject({ type: 'session.abort', sessionId: SESSION });

    const reply = {
      action: 'permission' as const,
      permissionId: 'p1',
      response: 'once' as const,
    };
    expect(await stub.answer({ sessionId: SESSION, reply })).toBe('sent');
    expect(await wrapper.next()).toMatchObject({
      type: 'session.answer',
      sessionId: SESSION,
      reply,
    });
  });

  it('refuses session operations that carry another sandbox capability', async () => {
    const keyed = { CLOUD_AGENT_DO_CAPABILITY_KEY: 'k'.repeat(32) };
    const refused = 'Durable Object capability refused';
    const provider = createFakeProvider();
    const { stub } = await setup(provider, createFakeCredentialBroker(), keyed);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    await runInDurableObject(stub, async instance => {
      const foreign = doCapabilityArgs(keyed, 'SandboxControl', 'abort', 'another-sandbox');
      const reply = { action: 'reject' as const, questionId: 'q1' };

      await expect(instance.abort({ sessionId: SESSION }, ...foreign)).rejects.toThrow(refused);
      await expect(instance.answer({ sessionId: SESSION, reply }, ...foreign)).rejects.toThrow(
        refused
      );
      await expect(
        instance.deliver({ sessionId: SESSION, messages: [] }, ...foreign)
      ).rejects.toThrow(refused);
      await expect(instance.release({ sessionId: SESSION }, ...foreign)).rejects.toThrow(refused);

      const own = doCapabilityArgs(keyed, 'SandboxControl', 'abort', SANDBOX_ID);
      expect(await instance.abort({ sessionId: SESSION }, ...own)).toBe('sent');
    });
    expect(await wrapper.next()).toMatchObject({ type: 'session.abort', sessionId: SESSION });
  });

  it('returns not_ready when the prompt write fails', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    const delivered = await runInDurableObject(stub, async (instance, state) => {
      const restore = failSocketWrites(state);
      try {
        return await instance.deliver({ sessionId: SESSION, messages: [promptPayload('m1')] });
      } finally {
        restore();
      }
    });
    expect(delivered).toBe('not_ready');
    // A plain write failure keeps the route `ready`: the next send or `onRoute`
    // retries delivery. Only a credential-policy failure with no due grant left
    // fails the route.
    expect(await stub.status({ sessionId: SESSION })).toEqual({
      sessionId: SESSION,
      view: { state: 'ready', attemptId: expect.any(String) },
      workspacePreparing: false,
      workspaceStopEpoch: 0,
      workspaceStopAt: 0,
    });
    expect(peer.routeUpdatesFor(SESSION).some(update => update.state === 'failed')).toBe(false);
  });

  it('starts a new attempt when prepare follows a failed route', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({
      type: 'session.failed',
      sessionId: SESSION,
      reason: 'workspace_setup_failed',
    });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('failed'));
    const failed = await readRouteRow(stub, SESSION);

    expect(await stub.prepare(prepareInput(SESSION))).toEqual({
      state: 'preparing',
      attemptId: expect.any(String),
    });
    const reprepared = await readRouteRow(stub, SESSION);
    expect(reprepared?.state).toBe('preparing');
    expect(reprepared?.attempt_id).not.toBe(failed?.attempt_id);
    expect(reprepared?.attempt_deadline_at ?? 0).toBeGreaterThan(failed?.attempt_deadline_at ?? 0);
    expect(await wrapper.next()).toMatchObject({ type: 'session.prepare' });
  });

  it('stops after the reconnect window and loses ready routes with connection_lost', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    const attemptId = (await readRouteRow(stub, SESSION))?.attempt_id;

    wrapper.close();
    await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));
    await setAllocationField(stub, {
      last_frame_at: Date.now() - (TIMERS.reconnectMs + 1_000),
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
    expect(await readRouteRow(stub, SESSION)).toBeNull();
  });

  it('drops a hanging notification within its deadline without blocking prepare', async () => {
    const provider = createFakeProvider();
    const { stub } = await setup(provider);
    const mint = createRuntimeProxyMintingPeer(env, sessionId => ({
      userId: 'user_123',
      kiloSessionId: kiloSessionIdFor(sessionId),
    }));
    await runInDurableObject(stub, instance => {
      Object.assign(instance, {
        sessionPeerFor: (_ownerId: string, sessionId: string) => ({
          ...mint(sessionId),
          onRoute: () => new Promise<void>(() => {}),
          onEvents: async () => {},
          onOutcome: async () => {},
        }),
      });
    });
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();

    const started = Date.now();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));
    // Prepare queues after the dropped notification; it must not hang on it.
    const view = await stub.prepare(prepareInput(SESSION_NEXT));
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(4_000);
    expect(view).toEqual({ state: 'preparing', attemptId: expect.any(String) });
  });

  it('logs a GitHub publication result and drops it from the session events', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const logged = () =>
      withFields.mock.calls
        .map(call => call[0] as Record<string, unknown>)
        .filter(fields => fields.event === 'code_review_github_publication_result');
    const rejected = () =>
      withFields.mock.calls
        .map(call => call[0] as Record<string, unknown>)
        .filter(fields => fields.event === 'code_review_github_publication_result_invalid');
    const forwarded = () => peer.events.flatMap(entry => entry.notification.events);
    try {
      wrapper.send({
        type: 'session.events',
        sessionId: SESSION,
        events: [
          {
            type: 'review_publication_result',
            properties: { signal: 'error', errorCode: 'rate_limited', recovery: 'sealed' },
          },
          { type: 'text', properties: { text: 'kept' } },
        ],
      });
      await waitFor(() =>
        expect(forwarded()).toEqual([{ type: 'text', properties: { text: 'kept' } }])
      );
      expect(logged()).toEqual([
        {
          event: 'code_review_github_publication_result',
          sessionId: SESSION,
          signal: 'error',
          errorCode: 'rate_limited',
          recovery: 'sealed',
        },
      ]);
      expect(warn).toHaveBeenCalledWith('GitHub review publication not verified');
      expect(rejected()).toHaveLength(0);

      // A payload outside the strict schema is neither logged nor forwarded.
      wrapper.send({
        type: 'session.events',
        sessionId: SESSION,
        events: [
          {
            type: 'review_publication_result',
            properties: { signal: 'verified', recovery: 'sealed', commentBody: 'secret' },
          },
          { type: 'text', properties: { text: 'kept-again' } },
        ],
      });
      await waitFor(() => expect(forwarded()).toHaveLength(2));
      expect(forwarded().at(-1)).toEqual({ type: 'text', properties: { text: 'kept-again' } });
      expect(logged()).toHaveLength(1);
      expect(rejected()).toEqual([
        { event: 'code_review_github_publication_result_invalid', sessionId: SESSION },
      ]);
      expect(JSON.stringify(withFields.mock.calls)).not.toContain('secret');
    } finally {
      withFields.mockRestore();
      info.mockRestore();
      warn.mockRestore();
    }
    wrapper.close();
  });

  it('logs a Bitbucket recovery warning with its provider event name', async () => {
    const provider = createFakeProvider();
    const { stub, peer } = await setup(provider);
    await stub.prepare(prepareInput(SESSION));
    const { wrapper } = await connectAndHello(provider);
    await wrapper.next();
    wrapper.send({ type: 'session.ready', sessionId: SESSION });
    await waitFor(async () => expect((await readRouteRow(stub, SESSION))?.state).toBe('ready'));

    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      wrapper.send({
        type: 'session.events',
        sessionId: SESSION,
        events: [
          {
            type: 'error',
            properties: {
              error: 'Review publication recovery failed',
              fatal: false,
              gitLabReviewRecoveryWarning: 'recovery_failed',
              reviewPublicationRecoveryProvider: 'bitbucket',
              reviewPublicationSummaryWrite: 'attempted_exit_nonzero',
              reviewPublicationSummaryWriteErrorClass: 'diffstat_limit',
            },
          },
        ],
      });
      await waitFor(() =>
        expect(peer.events.flatMap(entry => entry.notification.events)).toHaveLength(1)
      );
      expect(
        withFields.mock.calls
          .map(call => call[0] as Record<string, unknown>)
          .filter(fields => fields.event === 'code_review_bitbucket_publication_recovery_warning')
      ).toEqual([
        {
          event: 'code_review_bitbucket_publication_recovery_warning',
          sessionId: SESSION,
          reason: 'recovery_failed',
          summaryWrite: 'attempted_exit_nonzero',
          summaryWriteErrorClass: 'diffstat_limit',
        },
      ]);
      expect(warn).toHaveBeenCalledWith('Review publication recovery warning');
      // Both values are log-only: the forwarded warning keeps its text and provider.
      expect(
        peer.events
          .flatMap(entry => entry.notification.events)
          .map(event => [
            'reviewPublicationSummaryWrite' in event.properties,
            'reviewPublicationSummaryWriteErrorClass' in event.properties,
          ])
      ).toEqual([[false, false]]);

      // A value outside the fixed enum is dropped, so command text cannot reach the log.
      wrapper.send({
        type: 'session.events',
        sessionId: SESSION,
        events: [
          {
            type: 'error',
            properties: {
              error: 'Review publication recovery failed',
              fatal: false,
              gitLabReviewRecoveryWarning: 'unverified',
              reviewPublicationRecoveryProvider: 'bitbucket',
              reviewPublicationSummaryWrite: 'bb comments create 42',
              reviewPublicationSummaryWriteErrorClass: 'diffstat_limit',
            },
          },
        ],
      });
      await waitFor(() =>
        expect(peer.events.flatMap(entry => entry.notification.events)).toHaveLength(2)
      );
      expect(
        withFields.mock.calls
          .map(call => call[0] as Record<string, unknown>)
          .filter(fields => fields.event === 'code_review_bitbucket_publication_recovery_warning')
      ).toHaveLength(2);
      expect(
        withFields.mock.calls
          .map(call => call[0] as Record<string, unknown>)
          .filter(fields => fields.event === 'code_review_bitbucket_publication_recovery_warning')
          .at(-1)
      ).toEqual({
        event: 'code_review_bitbucket_publication_recovery_warning',
        sessionId: SESSION,
        reason: 'unverified',
      });
      expect(JSON.stringify(withFields.mock.calls)).not.toContain('bb comments create');

      // An invalid error class is dropped while the valid summary write value stays.
      wrapper.send({
        type: 'session.events',
        sessionId: SESSION,
        events: [
          {
            type: 'error',
            properties: {
              error: 'Review publication recovery failed',
              fatal: false,
              gitLabReviewRecoveryWarning: 'unverified',
              reviewPublicationRecoveryProvider: 'bitbucket',
              reviewPublicationSummaryWrite: 'attempted_exit_nonzero',
              reviewPublicationSummaryWriteErrorClass: 'provider secret detail',
            },
          },
        ],
      });
      await waitFor(() =>
        expect(peer.events.flatMap(entry => entry.notification.events)).toHaveLength(3)
      );
      expect(
        withFields.mock.calls
          .map(call => call[0] as Record<string, unknown>)
          .filter(fields => fields.event === 'code_review_bitbucket_publication_recovery_warning')
          .at(-1)
      ).toEqual({
        event: 'code_review_bitbucket_publication_recovery_warning',
        sessionId: SESSION,
        reason: 'unverified',
        summaryWrite: 'attempted_exit_nonzero',
      });
      expect(JSON.stringify(withFields.mock.calls)).not.toContain('provider secret detail');
      expect(
        peer.events
          .flatMap(entry => entry.notification.events)
          .map(event => [
            'reviewPublicationSummaryWrite' in event.properties,
            'reviewPublicationSummaryWriteErrorClass' in event.properties,
          ])
      ).toEqual([
        [false, false],
        [false, false],
        [false, false],
      ]);

      // A GitLab warning keeps the fields it had before the stop signal existed.
      wrapper.send({
        type: 'session.events',
        sessionId: SESSION,
        events: [
          {
            type: 'error',
            properties: {
              error: 'Review publication recovery failed',
              fatal: false,
              gitLabReviewRecoveryWarning: 'recovery_failed',
              reviewPublicationRecoveryProvider: 'gitlab',
              reviewPublicationSummaryWrite: 'attempted_exit_nonzero',
              reviewPublicationSummaryWriteErrorClass: 'diffstat_limit',
            },
          },
        ],
      });
      await waitFor(() =>
        expect(peer.events.flatMap(entry => entry.notification.events)).toHaveLength(4)
      );
      expect(
        withFields.mock.calls
          .map(call => call[0] as Record<string, unknown>)
          .filter(fields => fields.event === 'code_review_gitlab_publication_recovery_warning')
      ).toEqual([
        { event: 'code_review_gitlab_publication_recovery_warning', reason: 'recovery_failed' },
      ]);
    } finally {
      withFields.mockRestore();
      warn.mockRestore();
    }
    wrapper.close();
  });
});
