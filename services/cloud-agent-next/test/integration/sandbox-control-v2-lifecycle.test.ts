import { describe, expect, it, vi } from 'vitest';
import { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  CUSTOM_ALLOCATION_NAME,
  CUTOVER_SANDBOX_ID,
  FakeWrapper,
  LEGACY_ALLOCATION_NAME,
  MINUTE,
  RETIRED_VERCEL_BILLING_CALLBACK,
  RETIRED_VERCEL_BILLING_SCHEDULE_KEY,
  SANDBOX_ID,
  TIMERS,
  awaitLaunch,
  awaitStarting,
  connectAndHello,
  countAllocationWrites,
  createFakeProvider,
  drizzle,
  eq,
  evictAllDurableObjects,
  evictDurableObject,
  expireAllocation,
  initialAllocationState,
  insertPreparingRoute,
  installFakeProvider,
  launchIdentity,
  logger,
  observeAlarmWrites,
  readAlarm,
  readProviderPin,
  readState,
  rearm,
  registerSandboxControlV2Cleanup,
  releaseGate,
  restart,
  routesTable,
  runAlarm,
  runInDurableObject,
  sandboxNamespace,
  seedAllocation,
  setDeadline,
  startAllocation,
  waitFor,
} from './helpers/sandbox-control-v2-test-support.js';

registerSandboxControlV2Cleanup();

describe('SandboxControlV2 allocation lifecycle', () => {
  it('acknowledges negotiated current heartbeats but not invalid or unbound frames', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    const { credential, allocationId } = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    wrapper.heartbeat(true);
    wrapper.send({
      type: 'hello',
      wrapperId: 'wr_ack',
      allocationId,
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
      heartbeatAck: true,
    });
    expect(await wrapper.next()).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
      heartbeatAck: true,
    });
    const before = await readState(stub);
    wrapper.send({
      type: 'hello',
      wrapperId: 'wr_ack',
      allocationId,
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    expect(await wrapper.next(20)).toBeNull();
    expect(await readState(stub)).toEqual(before);
    wrapper.send({ type: 'heartbeat', active: 'invalid', degraded: false });
    expect(await wrapper.next(20)).toBeNull();
    expect(await readState(stub)).toEqual(before);
    wrapper.heartbeat(false);
    expect(await wrapper.next()).toEqual({ type: 'heartbeat_ack' });
    expect((await readState(stub)).lastActivityAt).toBe(before.lastActivityAt);
    wrapper.heartbeat(true);
    expect(await wrapper.next()).toEqual({ type: 'heartbeat_ack' });
    expect(provider.leaseCalls).toHaveLength(1);
    const legacy = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    expect(await legacy.hello({ wrapperId: 'wr_legacy', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    legacy.heartbeat(false);
    expect(await legacy.next(20)).toBeNull();
    const current = await readState(stub);
    await runInDurableObject(stub, async instance => {
      const send = vi.fn();
      const stale = {
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => ({
          credential: null,
          allocationId,
          connectionId: before.connectionId,
          wrapperId: 'wr_ack',
          heartbeatAck: true,
        }),
        send,
      } as unknown as WebSocket;
      await instance.webSocketMessage(
        stale,
        JSON.stringify({ type: 'heartbeat', active: true, degraded: false })
      );
      expect(send).not.toHaveBeenCalled();
    });
    expect(await readState(stub)).toEqual(current);
    legacy.close();
    await expireAllocation(stub);
    await runInDurableObject(stub, async instance => {
      const send = vi.fn();
      const terminal = {
        readyState: WebSocket.OPEN,
        deserializeAttachment: () => ({
          credential: null,
          allocationId,
          connectionId: current.connectionId,
          wrapperId: 'wr_legacy',
          heartbeatAck: true,
        }),
        send,
      } as unknown as WebSocket;
      await instance.webSocketMessage(
        terminal,
        JSON.stringify({ type: 'heartbeat', active: true, degraded: false })
      );
      expect(send).not.toHaveBeenCalled();
    });
    expect((await readState(stub)).kind).toBe('stopped');
  });

  it.each(['socket', 'allocation'] as const)(
    'rechecks %s identity after applying a negotiated heartbeat',
    async identity => {
      const provider = createFakeProvider();
      const stub = await startAllocation(provider);
      await awaitStarting(provider, stub);
      await connectAndHello(provider, stub);
      const current = await readState(stub);
      const sent = await runInDurableObject(stub, async (instance, state) => {
        const attachment = {
          credential: null,
          allocationId: current.allocationId,
          connectionId: current.connectionId,
          wrapperId: current.wrapperId,
          heartbeatAck: true,
        };
        const send = vi.fn();
        const socket = {
          readyState: WebSocket.OPEN,
          deserializeAttachment: () => attachment,
          serializeAttachment: (next: object) => Object.assign(attachment, next),
          send,
        } as unknown as WebSocket;
        const exec = state.storage.sql.exec;
        if (identity === 'socket') {
          // The socket is superseded once the heartbeat's liveness is written.
          state.storage.sql.exec = ((query: string, ...bindings: unknown[]) => {
            const cursor = exec.call(state.storage.sql, query, ...bindings);
            if (/^\s*(insert into|update) "allocation"/i.test(query)) {
              attachment.connectionId = 'superseded';
            }
            return cursor;
          }) as typeof exec;
        } else {
          // An idle heartbeat stops the allocation it was applied to.
          seedAllocation(state, { ...current, lastActivityAt: 1 });
        }
        try {
          await instance.webSocketMessage(
            socket,
            JSON.stringify({ type: 'heartbeat', active: false, degraded: false })
          );
        } finally {
          state.storage.sql.exec = exec;
        }
        return send.mock.calls.map(([frame]) => JSON.parse(String(frame)).type as string);
      });
      expect(sent).not.toContain('heartbeat_ack');
      if (identity === 'allocation') expect((await readState(stub)).kind).not.toBe('connected');
    }
  );

  it('creates, launches and accepts a hello as connected', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));

    const starting = await readState(stub);
    expect(starting.provider).toBe('cloudflare-containers');
    // An earlier obligation, such as the artifact sweep, can already be
    // pending; the start deadline is only the later bound.
    expect(starting.firstConnectDeadlineAt).not.toBeNull();
    const armedForStart = await readAlarm(stub);
    expect(armedForStart).not.toBeNull();
    expect(armedForStart!).toBeLessThanOrEqual(starting.firstConnectDeadlineAt!);
    expect(armedForStart!).toBeGreaterThan(Date.now());

    const { credential, allocationId } = launchIdentity(provider);
    expect(credential.length).toBeGreaterThan(0);
    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await wrapper.hello({ wrapperId: 'wr_hello', allocationId });
    expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });

    const state = await readState(stub);
    expect(state.kind).toBe('connected');
    expect(state.wrapperId).toBe('wr_hello');
    expect(state.allocationId).toBe(allocationId);
    expect(state.providerRef).toBe(provider.refs[0]);
    // The unbound-socket hello deadline armed at the upgrade can still be
    // pending; the heartbeat watchdog is only the later bound.
    const armed = await readAlarm(stub);
    expect(armed).not.toBeNull();
    expect(armed!).toBeLessThanOrEqual((state.lastFrameAt ?? 0) + TIMERS.heartbeatMs);
    expect(armed!).toBeGreaterThan(Date.now());
  });

  it('passes billing and containment into the create intent', async () => {
    const provider = createFakeProvider();
    const billing = { marker: 'billing' };
    await startAllocation(provider, { billing, containment: { kilocode: true } });
    await awaitLaunch(provider);

    expect(provider.createInputs[0]?.billing).toEqual(billing);
    expect(provider.createInputs[0]?.containment).toEqual({
      kilocode: true,
      github: true,
      worktreeScoped: true,
    });
  });

  it('stops the sandbox when the wrapper never connects within the first-connect window', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);

    await setDeadline(stub, { first_connect_deadline_at: Date.now() - 1 });
    await runAlarm(stub);

    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(provider.stopCalls).toEqual([provider.refs[0]]);
    expect(await readAlarm(stub)).toBeNull();
  });

  it('treats a missing heartbeat as a lost socket and marks the allocation disconnected', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { wrapper } = await connectAndHello(provider, stub);

    await setDeadline(stub, { last_frame_at: Date.now() - 60_000 });
    await runAlarm(stub);

    await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));
    await expect(wrapper.waitForClose()).resolves.toBe(1000);
    const state = await readState(stub);
    expect(await readAlarm(stub)).toBe((state.lastFrameAt ?? 0) + TIMERS.reconnectMs);
  });

  it('reconnects while the last frame is inside the reconnect window', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { credential, allocationId } = await connectAndHello(provider, stub);

    await setDeadline(stub, { last_frame_at: Date.now() - 60_000 });
    await runAlarm(stub);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));
    const disconnected = await readState(stub);

    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await wrapper.hello({ wrapperId: 'wr_reconnect', allocationId });
    expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });

    const state = await readState(stub);
    expect(state.kind).toBe('connected');
    expect(state.wrapperId).toBe('wr_reconnect');
    // M3: reconnecting refreshes liveness but must not extend the idle window.
    expect(state.lastActivityAt).toBe(disconnected.lastActivityAt);
    // The reconnect deadline armed before the hello may still be pending; a
    // pending alarm is kept rather than replaced by the later watchdog.
    const armed = await readAlarm(stub);
    expect(armed).not.toBeNull();
    expect(armed!).toBeLessThanOrEqual((state.lastFrameAt ?? 0) + TIMERS.heartbeatMs);
    expect(armed!).toBeGreaterThan(Date.now());
    expect(provider.stopCalls).toEqual([]);
  });

  it('stops the sandbox after the reconnect window elapses in silence', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    await connectAndHello(provider, stub);

    await setDeadline(stub, { last_frame_at: Date.now() - 60_000 });
    await runAlarm(stub);
    await waitFor(async () => expect((await readState(stub)).kind).toBe('disconnected'));

    await setDeadline(stub, { last_frame_at: Date.now() - (TIMERS.reconnectMs + 1_000) });
    await runAlarm(stub);

    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(provider.stopCalls).toEqual([provider.refs[0]]);
  });

  it('rejects a stale hello with shutdown and closes the socket', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { credential } = launchIdentity(provider);

    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await wrapper.hello({ wrapperId: 'wr_stale', allocationId: 'stale-allocation' });
    expect(reply).toEqual({ type: 'shutdown', reason: 'hello_rejected' });
    await expect(wrapper.waitForClose()).resolves.toBe(1008);

    expect((await readState(stub)).kind).toBe('starting');
  });

  it('rejects an unsupported protocol version with shutdown', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { credential, allocationId } = launchIdentity(provider);

    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await wrapper.hello({
      wrapperId: 'wr_old',
      allocationId,
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION - 1,
    });
    expect(reply).toEqual({ type: 'shutdown', reason: 'unsupported_protocol_version' });
    await expect(wrapper.waitForClose()).resolves.toBe(1008);
    expect((await readState(stub)).kind).toBe('starting');
  });

  it('sends shutdown (not 401) for a bad credential hello', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { allocationId } = launchIdentity(provider);

    const wrapper = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: 'wrong-credential',
    });
    const reply = await wrapper.hello({ wrapperId: 'wr_bad', allocationId });
    expect(reply).toEqual({ type: 'shutdown', reason: 'hello_rejected' });
    await expect(wrapper.waitForClose()).resolves.toBe(1008);
    expect((await readState(stub)).kind).toBe('starting');
  });

  it('ignores a pre-hello heartbeat sent on a second socket while connected', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { credential } = await connectAndHello(provider, stub, 'wr_a');

    const other = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    other.heartbeat(true);
    // Ordering on one socket: the heartbeat is processed before this hello.
    const reply = await other.hello({ wrapperId: 'wr_b', allocationId: 'stale' });
    expect(reply).toEqual({ type: 'shutdown', reason: 'hello_rejected' });
    await other.waitForClose();

    expect(provider.leaseCalls).toHaveLength(0);
    const state = await readState(stub);
    expect(state.kind).toBe('connected');
    expect(state.wrapperId).toBe('wr_a');
  });

  it('does not disconnect when a replaced socket closes', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { credential, allocationId } = await connectAndHello(provider, stub, 'wr_first');
    const firstConnectionId = (await readState(stub)).connectionId;
    expect(firstConnectionId).not.toBeNull();

    const replacement = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await replacement.hello({ wrapperId: 'wr_second', allocationId });
    expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
    await waitFor(async () => expect((await readState(stub)).wrapperId).toBe('wr_second'));

    // Deliver the replaced socket's close directly, with its stale connection id.
    await runInDurableObject(stub, async instance => {
      const stale = {
        deserializeAttachment: () => ({
          credential: null,
          allocationId,
          connectionId: firstConnectionId,
          wrapperId: 'wr_first',
        }),
      } as unknown as WebSocket;
      await instance.webSocketClose(stale);
    });

    const state = await readState(stub);
    expect(state.kind).toBe('connected');
    expect(state.wrapperId).toBe('wr_second');
  });

  it('does not disconnect when a rejected socket closes', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { credential } = await connectAndHello(provider, stub);

    const rejected = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await rejected.hello({ wrapperId: 'wr_rejected', allocationId: 'stale' });
    expect(reply).toEqual({ type: 'shutdown', reason: 'hello_rejected' });
    await rejected.waitForClose();

    expect((await readState(stub)).kind).toBe('connected');
  });

  it('renews the provider lease for an active heartbeat but not an idle one', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { wrapper } = await connectAndHello(provider, stub);

    wrapper.heartbeat(true);
    await waitFor(() => expect(provider.leaseCalls).toHaveLength(1));
    const activeState = await readState(stub);
    expect(activeState.lastActivityAt).not.toBeNull();

    const activityBefore = activeState.lastActivityAt;
    wrapper.heartbeat(false);
    await waitFor(async () => {
      const state = await readState(stub);
      expect(state.lastFrameAt).not.toBe(activeState.lastFrameAt);
    });

    expect(provider.leaseCalls).toHaveLength(1);
    expect((await readState(stub)).lastActivityAt).toBe(activityBefore);
  });

  it('renews an active heartbeat through the connected lease when the provider offers it', async () => {
    const provider = createFakeProvider({ connectedLease: true });
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { wrapper } = await connectAndHello(provider, stub);
    const ref = (await readState(stub)).providerRef;
    expect(ref).not.toBeNull();

    wrapper.heartbeat(true);
    await waitFor(() => expect(provider.renewalCalls).toEqual([TIMERS.providerLeaseMs]));

    expect(provider.renewalRefs).toEqual([ref]);
    // The heartbeat renewal must not fall back to the strict launch lease.
    expect(provider.leaseCalls).toEqual([]);
    expect((await readState(stub)).kind).toBe('connected');
  });

  it('logs a failed lease renewal without disconnecting the allocation', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { wrapper } = await connectAndHello(provider, stub);

    const renewal = vi
      .spyOn(provider.adapter, 'ensureLeaseAtLeast')
      .mockRejectedValue(new Error('provider lease failed'));
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      // An active heartbeat renews the lease.
      wrapper.heartbeat(true);
      await waitFor(() =>
        expect(withFields).toHaveBeenCalledWith(
          expect.objectContaining({
            diagnosticEvent: 'lease_renewal_failed',
            allocationName: SANDBOX_ID,
            errorName: 'Error',
            cause: 'provider_lease_failed',
          })
        )
      );
      expect(warn).toHaveBeenCalledWith('Sandbox control diagnostic');
      expect((await readState(stub)).kind).toBe('connected');
    } finally {
      renewal.mockRestore();
      withFields.mockRestore();
      warn.mockRestore();
    }
  });

  it('persists liveness on the heartbeat, not on every event frame', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitLaunch(provider);
    const { wrapper } = await connectAndHello(provider, stub);
    const leasesBefore = provider.leaseCalls.length;
    const frameSentAt = Date.now();

    const writes = await countAllocationWrites(stub, async () => {
      // An event frame only means the socket is alive and persists nothing.
      wrapper.send({ type: 'session.progress', sessionId: 'sess-no-route', step: 'clone' });
      // The heartbeat is the periodic write the timers rely on, and the barrier
      // that proves the event frame ahead of it was processed.
      wrapper.heartbeat(true);
      await waitFor(() => expect(provider.leaseCalls.length).toBeGreaterThan(leasesBefore));
    });

    // Exactly one write: the heartbeat. The event frame persists nothing.
    expect(writes).toBe(1);

    const persisted = await readState(stub);
    expect(persisted.lastFrameAt).toBeGreaterThanOrEqual(frameSentAt);
    // The heartbeat moves the watchdog later. A pending earlier alarm is kept,
    // so the heartbeat must not have postponed it.
    const armed = await readAlarm(stub);
    expect(armed).not.toBeNull();
    expect(armed!).toBeLessThanOrEqual((persisted.lastFrameAt ?? 0) + TIMERS.heartbeatMs);
    expect(armed!).toBeGreaterThan(Date.now());
  });

  it('retries a failed create while a route attempt deadline remains', async () => {
    const provider = createFakeProvider({ failFirstCreate: true });
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await insertPreparingRoute(stub, {
      sessionId: 'sess-1',
      // The real 12-min attempt deadline outlasts the 5-min first-connect
      // deadline, so the allocation alarm stays the earlier of the two.
      attemptDeadlineAt: Date.now() + 12 * MINUTE,
    });
    await startAllocation(provider);

    await waitFor(async () => expect((await readState(stub)).kind).toBe('creating'));
    let state = await readState(stub);
    expect(provider.createCalls).toBe(1);
    expect(state.providerRef).toBeNull();
    const firstAllocationId = state.allocationId;

    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);

    await waitFor(() => expect(provider.createCalls).toBe(2));
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
    state = await readState(stub);
    expect(state.allocationId).not.toBe(firstAllocationId);
    // The retry pause armed before the create may still be pending; it must
    // not be moved to the later first-connect deadline.
    expect(state.firstConnectDeadlineAt).not.toBeNull();
    const armed = await readAlarm(stub);
    expect(armed).not.toBeNull();
    expect(armed!).toBeLessThanOrEqual(state.firstConnectDeadlineAt!);
    expect(armed!).toBeGreaterThan(Date.now());
  });

  it('stops after a failed create when only a passed route deadline remains', async () => {
    const provider = createFakeProvider({ failFirstCreate: true });
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await insertPreparingRoute(stub, {
      sessionId: 'sess-passed',
      attemptDeadlineAt: Date.now() - 1_000,
    });
    await startAllocation(provider);

    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(provider.createCalls).toBe(1);
    expect(await readAlarm(stub)).toBeNull();
  });

  it('keeps retrying when another route has a later deadline', async () => {
    const provider = createFakeProvider({ failFirstCreate: true });
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await insertPreparingRoute(stub, {
      sessionId: 'sess-passed',
      attemptDeadlineAt: Date.now() - 1_000,
    });
    await insertPreparingRoute(stub, {
      sessionId: 'sess-later',
      attemptDeadlineAt: Date.now() + 5 * MINUTE,
    });
    await startAllocation(provider);

    await waitFor(async () => expect((await readState(stub)).kind).toBe('creating'));
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);

    await waitFor(() => expect(provider.createCalls).toBe(2));
  });

  it('re-issues exactly one stop per backstop and ignores a superseded result', async () => {
    const provider = createFakeProvider({ gateStop: true });
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);

    await setDeadline(stub, { first_connect_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    await waitFor(() => expect(provider.stopGates).toHaveLength(1));
    let state = await readState(stub);
    expect(state.kind).toBe('stopping');
    expect(state.stopAttempt).toBe(1);

    // Backstop fires while attempt 1 is still in flight: supersede once.
    await setDeadline(stub, { stop_at: Date.now() - 1 });
    await runAlarm(stub);
    await waitFor(() => expect(provider.stopGates).toHaveLength(2));
    expect(provider.stopCalls).toHaveLength(2);
    state = await readState(stub);
    expect(state.stopAttempt).toBe(2);
    const stopAtAfter = state.stopAt;

    // A late result for the superseded attempt must not advance the ladder.
    await releaseGate(stub, () => provider.stopGates[0]('retryable'));
    state = await readState(stub);
    expect(state.stopAttempt).toBe(2);
    expect(state.stopAt).toBe(stopAtAfter);
    expect(provider.stopCalls).toHaveLength(2);

    await releaseGate(stub, () => provider.stopGates[1]('terminal'));
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(await readAlarm(stub)).toBeNull();
  });

  it('does not overlap create attempts', async () => {
    const provider = createFakeProvider({ gateCreate: true, gateLaunch: true });
    const stub = await startAllocation(provider);
    await waitFor(() => expect(provider.createGates).toHaveLength(1));

    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    expect(provider.createCalls).toBe(1);

    await setDeadline(stub, { create_deadline_at: Date.now() + MINUTE });
    await releaseGate(stub, () => provider.createGates[0]({ providerRef: provider.refs[0] }));
    await waitFor(() => expect(provider.launchGates).toHaveLength(1));

    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    expect(provider.createCalls).toBe(1);
    expect(provider.launchGates).toHaveLength(1);

    await setDeadline(stub, { create_deadline_at: Date.now() + MINUTE });
    await releaseGate(stub, () => provider.launchGates[0]());
    await waitFor(async () => expect((await readState(stub)).kind).toBe('starting'));
  });

  it('bounds create and launch together by the create deadline', async () => {
    const provider = createFakeProvider({ gateCreate: true, gateLaunch: true });
    const stub = await startAllocation(provider);
    await waitFor(() => expect(provider.createGates).toHaveLength(1));

    // The shared bound is already short when create resolves; launch must obey it.
    await setDeadline(stub, { create_deadline_at: Date.now() + 150 });
    await releaseGate(stub, () => provider.createGates[0]({ providerRef: provider.refs[0] }));
    await waitFor(() => expect(provider.launchGates).toHaveLength(1));

    await waitFor(() => expect(provider.stopCalls).toContain(provider.refs[0]));
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
  });

  it('accepts a hello during creating and keeps the persisted ref for a later stop', async () => {
    const provider = createFakeProvider({ gateLaunch: true });
    const stub = await startAllocation(provider);
    await waitFor(() => expect(provider.launchGates).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);

    let state = await readState(stub);
    expect(state.kind).toBe('creating');
    expect(state.providerRef).toBe(provider.refs[0]);

    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await wrapper.hello({ wrapperId: 'wr_early', allocationId });
    expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
    state = await readState(stub);
    expect(state.kind).toBe('connected');
    expect(state.providerRef).toBe(provider.refs[0]);

    await releaseGate(stub, () => provider.launchGates[0]());
    expect((await readState(stub)).kind).toBe('connected');

    await setDeadline(stub, { last_activity_at: Date.now() - (10 * MINUTE + 1_000) });
    await runAlarm(stub);
    await waitFor(() => expect(provider.stopCalls).toContain(provider.refs[0]));
  });

  it.each(['standard-3', 'standard-4', undefined] as const)(
    'reports the pinned Containers instance %s without provider calls and after eviction',
    async instance => {
      const provider = createFakeProvider();
      const stub = await startAllocation(provider, {
        provider: 'cloudflare-containers',
        ...(instance === undefined
          ? {}
          : { configuration: { provider: 'cloudflare-containers', instance } }),
      });
      await awaitStarting(provider, stub);
      expect((await stub.getStatusSnapshot()).runtime).toBeUndefined();
      await runInDurableObject(stub, (_instance, state) =>
        state.storage.put('control_plane_owner', 'owner-1')
      );
      const providerCalls = [
        vi.spyOn(provider.adapter, 'create'),
        vi.spyOn(provider.adapter, 'launch'),
        vi.spyOn(provider.adapter, 'observe'),
        vi.spyOn(provider.adapter, 'stop'),
        vi.spyOn(provider.adapter, 'ensureLeaseAtLeast'),
        vi.spyOn(provider.adapter, 'ensureBillingAdmission'),
      ];
      const expectedRuntime = {
        sandboxType: instance === 'standard-4' ? 'containers-standard-4' : 'containers-standard-3',
        kiloCliVersion: null,
        wrapperVersion: null,
        startedAt: null,
        stoppedAt: null,
      };
      const before = await readState(stub);
      const alarm = await readAlarm(stub);
      expect(await stub.getStatusSnapshot()).toMatchObject({
        status: 'starting',
        provider: 'Cloudflare Containers',
        runtime: expectedRuntime,
      });
      expect(await readState(stub)).toEqual(before);
      expect(await readAlarm(stub)).toEqual(alarm);
      for (const call of providerCalls) expect(call).not.toHaveBeenCalled();

      await evictAllDurableObjects();
      expect(await stub.getStatusSnapshot()).toMatchObject({
        provider: 'Cloudflare Containers',
        runtime: expectedRuntime,
      });
      expect((await readState(stub)).allocationId).toBe(before.allocationId);
    }
  );

  it.each([
    { provider: 'cloudflare-containers', instance: 'standard-3' },
    { provider: 'cloudflare-containers', instance: 'standard-4' },
  ] as const)('reads the persisted $provider configuration after eviction', async configuration => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, {
      provider: configuration.provider,
      configuration,
    });
    await awaitStarting(provider, stub);
    expect((await stub.getAllocationState()).configuration).toEqual(configuration);
    await evictAllDurableObjects();
    expect((await stub.getAllocationState()).configuration).toEqual(configuration);
  });

  it('rebuilds its provider adapter from the stored pin after eviction', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { allocationName: CUSTOM_ALLOCATION_NAME });
    await awaitLaunch(provider);
    const { allocationId } = await connectAndHello(provider, stub);
    const before = await readState(stub);
    expect(before.provider).toBe('cloudflare-containers');

    await evictAllDurableObjects();
    // No fake re-install: the reloaded instance must rebuild from the pin.
    await runInDurableObject(stub, instance => instance.getAllocationState());

    const after = await readState(stub);
    expect(after.providerRef).toBe(before.providerRef);
    expect(after.allocationId).toBe(allocationId);
    expect(after.provider).toBe('cloudflare-containers');
    expect(JSON.parse((await readProviderPin(stub)) ?? '{}').allocationName).toBe(
      CUSTOM_ALLOCATION_NAME
    );
    const pin = await readProviderPin(stub);
    expect(pin === null ? null : JSON.parse(pin)).toMatchObject({
      provider: 'cloudflare-containers',
      allocationName: CUSTOM_ALLOCATION_NAME,
    });
  });

  it('renews the lease after eviction using the persisted ref', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { allocationName: CUSTOM_ALLOCATION_NAME });
    await awaitLaunch(provider);
    const { credential, allocationId } = await connectAndHello(provider, stub);
    const before = await readState(stub);

    await evictAllDurableObjects();
    await runInDurableObject(stub, async instance => {
      await instance.getAllocationState();
      // Observe the lease call without hiding the rebuild assertion above.
      installFakeProvider(instance, provider.adapter);
    });

    const reconnected = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await reconnected.hello({ wrapperId: 'wr_after_evict', allocationId });
    expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
    await waitFor(async () => expect((await readState(stub)).kind).toBe('connected'));

    reconnected.heartbeat(true);
    await waitFor(() => expect(provider.leaseRefs.length).toBeGreaterThan(0));
    expect(provider.leaseRefs[0]).toBe(before.providerRef);
  });

  it('does not destroy a sandbox that connected while launch was failing', async () => {
    const provider = createFakeProvider({ gateLaunch: true });
    const stub = await startAllocation(provider);
    await waitFor(() => expect(provider.launchGates).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);

    const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
    const reply = await wrapper.hello({ wrapperId: 'wr_n5', allocationId });
    expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
    expect((await readState(stub)).kind).toBe('connected');

    await releaseGate(stub, () => provider.launchGates[0](new Error('launch failed')));

    const state = await readState(stub);
    expect(state.kind).toBe('connected');
    expect(state.providerRef).toBe(provider.refs[0]);
    expect(provider.stopCalls).toEqual([]);
  });

  it('wipes old-plane storage and stops the old allocation before any create', async () => {
    let stub = sandboxNamespace.getByName(CUTOVER_SANDBOX_ID);
    // First access establishes the V2 generation and tables.
    await runInDurableObject(stub, instance => instance.getAllocationState());

    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.delete('control_plane_generation');
      await state.storage.put('provider_kind', 'cloudflare');
      await state.storage.put('provider_configuration', { provider: 'cloudflare' });
      await state.storage.put('sandbox_allocation_state', {
        state: {
          kind: 'allocated',
          target: {
            providerRef: 'legacy-provider-ref',
            allocationName: LEGACY_ALLOCATION_NAME,
          },
        },
      });
    });

    // Evict so the cutover wipe runs, and evict again before the stop so the
    // stop must read the persisted provider ref rather than in-memory state.
    await evictAllDurableObjects();
    stub = sandboxNamespace.getByName(CUTOVER_SANDBOX_ID);
    await runInDurableObject(stub, instance => instance.getAllocationState());
    await evictAllDurableObjects();
    stub = sandboxNamespace.getByName(CUTOVER_SANDBOX_ID);

    const provider = createFakeProvider();
    await runInDurableObject(stub, async instance => {
      await instance.getAllocationState();
      installFakeProvider(instance, provider.adapter);
      await instance.ensureAllocation({
        provider: 'cloudflare',
        allocationName: LEGACY_ALLOCATION_NAME,
      });
    });

    const stopping = await readState(stub);
    expect(stopping.kind).toBe('stopping');
    expect(stopping.providerRef).toBe('legacy-provider-ref');
    expect(await readAlarm(stub)).not.toBeNull();
    expect(provider.createCalls).toBe(0);

    const persistedPin = await readProviderPin(stub);
    expect(persistedPin === null ? null : JSON.parse(persistedPin)).toMatchObject({
      provider: 'cloudflare',
      allocationName: LEGACY_ALLOCATION_NAME,
      configuration: { provider: 'cloudflare' },
    });
    expect(stopping.provider).toBe('cloudflare');

    // Move the backstop into the past and let the alarm run the stop ladder.
    await setDeadline(stub, { stop_at: Date.now() - 1 });
    await runAlarm(stub);
    await waitFor(() => expect(provider.stopCalls).toEqual(['legacy-provider-ref']));
    await waitFor(async () => expect((await readState(stub)).kind).toBe('stopped'));
    expect(provider.createCalls).toBe(0);
    expect(provider.launchEnvs).toHaveLength(0);

    const leftovers = await runInDurableObject(stub, async (_instance, state) => ({
      kind: await state.storage.get('provider_kind'),
      configuration: await state.storage.get('provider_configuration'),
      allocation: await state.storage.get('sandbox_allocation_state'),
    }));
    expect(leftovers.kind).toBeUndefined();
    expect(leftovers.configuration).toBeUndefined();
    expect(leftovers.allocation).toBeUndefined();
  });

  it('preserves the provider ref when the stop ladder is exhausted without confirmation', async () => {
    const provider = createFakeProvider({ gateStop: true });
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);

    await setDeadline(stub, { first_connect_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    await waitFor(() => expect(provider.stopGates).toHaveLength(1));

    const maxAttempts = TIMERS.providerStopLadderMs.length + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      await waitFor(() => expect(provider.stopGates).toHaveLength(attempt));
      await releaseGate(stub, () => provider.stopGates[attempt - 1]('retryable'));
      if (attempt < maxAttempts) {
        await waitFor(async () => expect((await readState(stub)).stopPending).toBe(true));
        await setDeadline(stub, { stop_at: Date.now() - 1 });
        await runAlarm(stub);
      }
    }

    let stopAt: number | null | undefined;
    await waitFor(async () => {
      const state = await readState(stub);
      expect(state.kind).toBe('stopped');
      expect(state.providerRef).toBeNull();
      expect(state.unconfirmedProviderRef).toBe(provider.refs[0]);
      stopAt = state.stopAt;
    });
    expect(stopAt).toBeGreaterThan(Date.now());
    const armedAlarm = await readAlarm(stub);
    expect(armedAlarm).not.toBeNull();
    expect(armedAlarm).toBeLessThanOrEqual(stopAt!);
    expect(provider.stopCalls).toHaveLength(maxAttempts);
  });

  it('preserves retired Vercel billing history without rearming its continuation during legacy cutover', async () => {
    const sandboxId = `ses-${'e'.repeat(48)}`;
    let stub = sandboxNamespace.getByName(sandboxId);
    const billing = {
      sandboxId,
      subject: { type: 'user' as const, id: 'owner-1' },
      actor: { type: 'user' as const, id: 'owner-1' },
      sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
      metadata: { origin: 'cloud-agent' },
      enforcementRequested: true,
    };
    const dueAtMs = Date.now() + MINUTE;
    await runInDurableObject(stub, instance => instance.getAllocationState());
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.delete('control_plane_generation');
      await state.storage.put('provider_kind', 'vercel');
      await state.storage.put('billing_input', billing);
      await state.storage.put(RETIRED_VERCEL_BILLING_SCHEDULE_KEY, {
        [RETIRED_VERCEL_BILLING_CALLBACK]: {
          dueAtMs,
          payload: 'generation-1',
        },
      });
      await state.storage.put('container-usage:start-ack-generation:v1', 'generation-1');
    });
    await evictAllDurableObjects();
    stub = sandboxNamespace.getByName(sandboxId);
    await stub.getAllocationState();
    const retained = await runInDurableObject(stub, async (_instance, state) => ({
      schedule: await state.storage.get<Record<string, { dueAtMs: number }>>(
        RETIRED_VERCEL_BILLING_SCHEDULE_KEY
      ),
      acknowledgement: await state.storage.get('container-usage:start-ack-generation:v1'),
    }));
    expect(retained.schedule?.[RETIRED_VERCEL_BILLING_CALLBACK]?.dueAtMs).toBe(dueAtMs);
    expect(retained.acknowledgement).toBe('generation-1');
    expect(await readAlarm(stub)).toBeNull();
    const { enforcementRequested: _retiredFlag, ...expectedBilling } = billing;
    expect(JSON.parse((await readProviderPin(stub)) ?? '{}').billing).toEqual(expectedBilling);
  });

  it('keeps a legacy sandbox recoverable when its optional billing input is malformed', async () => {
    const sandboxId = `ses-${'e'.repeat(47)}f`;
    let stub = sandboxNamespace.getByName(sandboxId);
    await runInDurableObject(stub, instance => instance.getAllocationState());
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.delete('control_plane_generation');
      await state.storage.put('provider_kind', 'vercel');
      await state.storage.put('billing_input', { invalid: true });
    });
    await evictAllDurableObjects();
    stub = sandboxNamespace.getByName(sandboxId);
    expect((await stub.getAllocationState()).kind).toBe('stopped');
    expect(JSON.parse((await readProviderPin(stub)) ?? '{}').billing).toBeNull();
  });

  it('retries a transient launch failure after the retry pause', async () => {
    const provider = createFakeProvider({
      failFirstLaunch: 'runtime bootstrap failed without a phase receipt',
    });
    const stub = await startAllocation(provider, {
      preparingRoute: 'workspace_cold_retry',
      timers: { providerCreateRetryMs: MINUTE },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const firstAttempt = launchIdentity(provider);
    // The first attempt fails after committing its ref; cleanup stops that ref
    // and the reducer enters the short retry pause with a null ref.
    await waitFor(async () => {
      const state = await readState(stub);
      expect(state.allocationId).not.toBe(firstAttempt.allocationId);
      expect(state.providerRef).toBeNull();
    });
    await setDeadline(stub, { create_deadline_at: Date.now() - 1 });
    await runAlarm(stub);
    // A transient launch failure must retain the retry: a second attempt starts.
    await waitFor(() => expect(provider.createCalls).toBe(2));
    const view = (await stub.status({ sessionId: 'workspace_cold_retry' })).view;
    expect(view.state).not.toBe('failed');
  }, 20_000);
});

describe('SandboxControlV2 cold-start alarm', () => {
  const alarmScheduleLines = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls
      .map(([fields]) => fields as { diagnosticEvent?: string })
      .filter(fields => fields.diagnosticEvent === 'alarm_schedule');

  it('keeps an earlier pending alarm instead of re-arming it', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, {
      preparingRoute: 'waiting',
      preparingRouteDeadlineAt: Date.now() + TIMERS.routePreparationMs,
    });
    await awaitStarting(provider, stub);
    // The allocation owns its own deadlines, all later than this alarm, so a
    // constructor re-arm would move the alarm later and cancel its delivery.
    const pending = Date.now() + 10_000;
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(pending));
    const scheduled = vi.spyOn(logger, 'withFields');

    await evictDurableObject(stub);
    await readState(stub);

    expect(await readAlarm(stub)).toBe(pending);
    // A cold start that keeps the pending alarm writes nothing, so the
    // diagnostic stays at one line per write.
    expect(alarmScheduleLines(scheduled)).toEqual([]);
  });

  it('arms a missing alarm on a cold start', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const armed = await readAlarm(stub);
    expect(armed).not.toBeNull();
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    const scheduled = vi.spyOn(logger, 'withFields');

    await evictDurableObject(stub);
    await readState(stub);

    expect(await readAlarm(stub)).toBe(armed);
    expect(alarmScheduleLines(scheduled)).toEqual([
      expect.objectContaining({
        entrypoint: 'SandboxControl',
        objectName: SANDBOX_ID,
        source: 'cold_start',
        alarmAt: armed,
        replacedAt: null,
      }),
    ]);
  });

  it('records a task arm with the object and both instants', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const scheduled = vi.spyOn(logger, 'withFields');

    const written = await runInDurableObject(stub, async (instance, state) => {
      const stopped = initialAllocationState();
      seedAllocation(state, stopped);
      const later = Date.now() + 5 * MINUTE;
      await state.storage.setAlarm(later);
      const replacedAt = await state.storage.getAlarm();
      await rearm(instance);
      return { replacedAt, alarmAt: await state.storage.getAlarm() };
    });

    expect(written.replacedAt).not.toBeNull();
    expect(written.alarmAt).not.toBe(written.replacedAt);
    expect(alarmScheduleLines(scheduled)).toEqual([
      expect.objectContaining({
        entrypoint: 'SandboxControl',
        objectName: SANDBOX_ID,
        source: 'arm',
        alarmAt: written.alarmAt,
        replacedAt: written.replacedAt,
      }),
    ]);
  });

  it('keeps a stopped allocation retry across a cold start and starts it on the alarm', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, {
      preparingRoute: 'waiting',
      preparingRouteDeadlineAt: Date.now() + TIMERS.routePreparationMs,
    });
    await awaitStarting(provider, stub);
    // A stopped allocation with attempt time on its route retries every
    // providerCreateRetryMs. The incident re-armed this instant on each cold
    // start, so the retry never ran.
    const retryAt = await runInDurableObject(stub, async (instance, state) => {
      const stopped = initialAllocationState();
      seedAllocation(state, stopped);
      await rearm(instance);
      return state.storage.getAlarm();
    });
    expect(retryAt).not.toBeNull();
    expect(retryAt!).toBeGreaterThan(Date.now());
    expect(retryAt!).toBeLessThanOrEqual(Date.now() + TIMERS.providerCreateRetryMs);

    await evictDurableObject(stub);
    await readState(stub);
    expect(await readAlarm(stub)).toBe(retryAt);

    // The eviction drops the injected adapter; restore it to observe the create.
    await runInDurableObject(stub, async instance => {
      await instance.getAllocationState();
      installFakeProvider(instance, provider.adapter);
    });
    const creates = provider.createCalls;
    await runAlarm(stub);
    await waitFor(() => expect(provider.createCalls).toBe(creates + 1));
    expect(['creating', 'starting']).toContain((await readState(stub)).kind);
  });

  it('advances a later alarm to the stop that retires legacy credential grants', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const later = Date.now() + 5 * MINUTE;
    const armed = await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .update(routesTable)
        .set({ grant: '{"legacy":true}' })
        .where(eq(routesTable.session_id, 'waiting'));
      await state.storage.setAlarm(later);
      await restart(instance, state, fresh => installFakeProvider(fresh, provider.adapter));
      return state.storage.getAlarm();
    });

    expect(armed).not.toBeNull();
    expect(armed!).toBeLessThan(later);
    expect(armed!).toBeLessThanOrEqual(Date.now());
    expect((await readState(stub)).kind).toBe('stopping');
  });

  it('keeps an alarm that is already due when it retires legacy credential grants', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const armed = await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .update(routesTable)
        .set({ grant: '{"legacy":true}' })
        .where(eq(routesTable.session_id, 'waiting'));
      // The runtime clamps a past instant to now, so this is the due alarm.
      await state.storage.setAlarm(Date.now() - MINUTE);
      const due = await state.storage.getAlarm();
      await restart(instance, state, fresh => installFakeProvider(fresh, provider.adapter));
      return { due, after: await state.storage.getAlarm() };
    });

    expect(armed.due).not.toBeNull();
    expect(armed.after).toBe(armed.due);
  });

  it('keeps a recently due alarm when the cold-start stop instant is earlier', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.setAlarm(Date.now() - 1_000);
      const due = await state.storage.getAlarm();
      if (due === null) throw new Error('Expected a due alarm');
      const current = await instance.getAllocationState();
      seedAllocation(state, {
        ...current,
        kind: 'stopping',
        stopAttempt: 1,
        stopPending: true,
        stopAt: due - 1_000,
      });
      const writes: number[] = [];
      observeAlarmWrites(state, () => writes.push(Date.now()));
      await restart(instance, state, fresh => installFakeProvider(fresh, provider.adapter));
      return { due, after: await state.storage.getAlarm(), writes };
    });

    expect(outcome.after).toBe(outcome.due);
    expect(outcome.writes).toEqual([]);
  });
});

describe('SandboxControlV2 pending alarm', () => {
  it('keeps a due alarm when a heartbeat re-arm computes a later instant', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    await connectAndHello(provider, stub);
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      await state.storage.setAlarm(Date.now() - MINUTE);
      const due = await state.storage.getAlarm();
      const socket = state.getWebSockets()[0];
      if (!socket) throw new Error('Missing wrapper socket');
      const reArmed: Array<number | null> = [];
      // Each heartbeat refreshes lastFrameAt, so the recomputed watchdog
      // instant moves later. The due delivery must survive every re-arm.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await instance.webSocketMessage(
          socket,
          JSON.stringify({ type: 'heartbeat', active: true, degraded: false })
        );
        reArmed.push(await state.storage.getAlarm());
      }
      // The runtime clears the delivered alarm before it invokes the handler.
      await state.storage.deleteAlarm();
      await instance.alarm();
      return { due, reArmed, next: await state.storage.getAlarm() };
    });

    expect(outcome.due).not.toBeNull();
    expect(outcome.reArmed).toEqual([outcome.due, outcome.due, outcome.due]);
    expect(outcome.next).not.toBeNull();
    expect(outcome.next!).toBeGreaterThan(Date.now());
  }, 20_000);

  it('keeps a due alarm when a stopped route retry re-arms a later instant', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, {
      preparingRoute: 'waiting',
      preparingRouteDeadlineAt: Date.now() + TIMERS.routePreparationMs,
    });
    await awaitStarting(provider, stub);
    const creates = provider.createCalls;
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      seedAllocation(state, initialAllocationState());
      await state.storage.setAlarm(Date.now() - MINUTE);
      const due = await state.storage.getAlarm();
      const reArmed: Array<number | null> = [];
      // A stopped allocation with a retryable route computes a fresh
      // now + providerCreateRetryMs on every event.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await instance.endWakeup('waiting', `wakeup-${attempt}`);
        reArmed.push(await state.storage.getAlarm());
      }
      // The runtime clears the delivered alarm before it invokes the handler.
      await state.storage.deleteAlarm();
      await instance.alarm();
      return { due, reArmed, next: await state.storage.getAlarm() };
    });

    expect(outcome.due).not.toBeNull();
    expect(outcome.reArmed).toEqual([outcome.due, outcome.due, outcome.due]);
    // The kept delivery runs the route retry the alarm was armed for.
    await waitFor(() => expect(provider.createCalls).toBe(creates + 1));
    expect(outcome.next).not.toBeNull();
    expect(outcome.next!).toBeGreaterThan(Date.now());
  }, 20_000);

  it('skips wakeup reconciliation on the first alarm after a cold-start reconcile', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    type WakeupInternals = {
      reconcileWakeups(): Promise<void>;
      bumpWakeupRevision(): void;
    };
    const internals = SandboxControlV2.prototype as unknown as WakeupInternals;
    const originalReconcile = internals.reconcileWakeups;
    const originalBump = internals.bumpWakeupRevision;
    let reconciles = 0;
    vi.spyOn(internals, 'reconcileWakeups').mockImplementation(async function (
      this: SandboxControlV2
    ) {
      reconciles += 1;
      await originalReconcile.call(this);
      // A wakeup applied or ended by the reconcile advances the revision it used to compare.
      originalBump.call(this);
    });
    await runInDurableObject(stub, async (instance, state) => {
      const fresh = await restart(instance, state, next =>
        installFakeProvider(next, provider.adapter)
      );
      expect(reconciles).toBe(1);
      await fresh.alarm();
      expect(reconciles).toBe(1);
      await fresh.alarm();
      expect(reconciles).toBe(2);
    });
  });

  it('reconciles on the first alarm after a wakeup mutation following cold start', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider);
    await awaitStarting(provider, stub);
    type WakeupInternals = {
      reconcileWakeups(): Promise<void>;
    };
    const internals = SandboxControlV2.prototype as unknown as WakeupInternals;
    const originalReconcile = internals.reconcileWakeups;
    let reconciles = 0;
    vi.spyOn(internals, 'reconcileWakeups').mockImplementation(async function (
      this: SandboxControlV2
    ) {
      reconciles += 1;
      await originalReconcile.call(this);
    });
    await runInDurableObject(stub, async (instance, state) => {
      const fresh = await restart(instance, state, next =>
        installFakeProvider(next, provider.adapter)
      );
      expect(reconciles).toBe(1);
      await fresh.endWakeup('sess-none', 'wakeup-none');
      await fresh.alarm();
      expect(reconciles).toBe(2);
    });
  });

  it('advances a later alarm to an earlier stop on a non-handler re-arm', async () => {
    const provider = createFakeProvider();
    const stub = await startAllocation(provider, { preparingRoute: 'waiting' });
    await awaitStarting(provider, stub);
    const later = Date.now() + 5 * MINUTE;
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      await db
        .update(routesTable)
        .set({ grant: '{"legacy":true}' })
        .where(eq(routesTable.session_id, 'waiting'));
      // Keep the stop alarm in the future so the runtime does not deliver it while the test
      // observes a routine re-arm; an already-due alarm is clamped to a new instant when armed.
      const current = await instance.getAllocationState();
      const stopAt = Date.now() + TIMERS.providerStopAttemptMs;
      seedAllocation(state, {
        ...initialAllocationState(),
        kind: 'stopping',
        allocationId: current.allocationId,
        providerRef: current.providerRef,
        stopAttempt: 1,
        stopPending: true,
        stopAt,
      });
      await state.storage.setAlarm(later);
      const fresh = await restart(instance, state, next =>
        installFakeProvider(next, provider.adapter)
      );
      const armed = await state.storage.getAlarm();
      // A routine re-arm must not push the urgent stop back.
      await fresh.endWakeup('waiting', 'wakeup-1');
      return {
        armed,
        after: await state.storage.getAlarm(),
        kind: (await fresh.getAllocationState()).kind,
      };
    });

    expect(outcome.armed).not.toBeNull();
    expect(outcome.armed!).toBeLessThan(later);
    expect(outcome.after).toBe(outcome.armed);
    expect(outcome.kind).toBe('stopping');
  }, 20_000);
});
