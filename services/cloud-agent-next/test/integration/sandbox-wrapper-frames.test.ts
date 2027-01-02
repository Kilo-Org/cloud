import { reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { CONTROL_PLANE_PROTOCOL_VERSION } from '../../src/shared/control-plane-protocol.js';
import { logger } from '../../src/logger.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import {
  alarmAt,
  countOpenSockets,
  defaultTimers,
  deliverFrame,
  holdQueue,
  readProcess,
  rearm,
  seedAllocation,
  seedProcess,
  startConnectedSandbox,
  type SocketRole,
} from './helpers/sandbox-control.js';

/*
 * What each frame the wrapper sends does, by the socket it arrives on: the current connection, a
 * bound socket the allocation no longer names (a replaced connection the DO has not closed), and a
 * socket that has not said hello. Frames are handed to the DO the way the runtime delivers them and
 * the test waits until the DO has handled each one, so a frame that does nothing is seen to do
 * nothing rather than not yet.
 */

const SANDBOX_ID = 'sbx__wrapper_frames';
const SESSION = 'workspace_44444444-4444-4444-4444-444444444444';
const UNROUTED_SESSION = 'workspace_55555555-5555-5555-5555-555555555555';

/**
 * A sandbox with one preparing route and a wrapper bound to it. `hello` adds fields to the
 * wrapper's hello, for capabilities the fake wrapper does not name.
 */
function startConnected(hello: Record<string, unknown> = {}) {
  return startConnectedSandbox(SANDBOX_ID, SESSION, hello);
}

type Sender = 'current' | 'superseded' | 'unbound';

/**
 * Makes the socket a frame comes from `sender`: the bound socket stays current, or the allocation
 * moves on to another connection, or a second wrapper socket opens without a hello. `peer` is the
 * wrapper on that socket, which receives any reply to the frame.
 */
async function arrangeSender(
  sandbox: Awaited<ReturnType<typeof startConnected>>,
  sender: Sender
): Promise<{ role: SocketRole; peer: FakeWrapper }> {
  if (sender === 'unbound') {
    const peer = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: sandbox.credential,
    });
    return { role: 'unbound', peer };
  }
  if (sender === 'superseded') {
    await runInDurableObject(sandbox.stub, async (instance, state) => {
      const current = await instance.getAllocationState();
      seedAllocation(state, { ...current, connectionId: 'conn_superseded' });
    });
  }
  return { role: 'bound', peer: sandbox.wrapper };
}

function readRouteState(stub: DurableObjectStub<SandboxControlV2>) {
  return stub.status({ sessionId: SESSION }).then(status => status.view.state);
}

afterEach(async () => {
  await reset();
  vi.restoreAllMocks();
});

describe.each<Sender>(['current', 'superseded', 'unbound'])(
  'a wrapper frame from the %s socket',
  sender => {
    const acts = sender === 'current';
    const background = acts ? 'some' : 'none';

    it(acts ? 'forwards session.events' : 'does not forward session.events', async () => {
      const sandbox = await startConnected();
      const { role } = await arrangeSender(sandbox, sender);
      const events = [{ type: 'kilo.chunk', properties: { text: 'hi' } }];
      await deliverFrame(
        sandbox.stub,
        role,
        { type: 'session.events', sessionId: SESSION, events },
        background
      );
      expect(sandbox.peer.events).toEqual(
        acts
          ? [
              {
                sessionId: SESSION,
                notification: { events, delivery: expect.any(Object) },
              },
            ]
          : []
      );
    });

    it(acts ? 'forwards session.outcome' : 'does not forward session.outcome', async () => {
      const sandbox = await startConnected();
      const { role } = await arrangeSender(sandbox, sender);
      const outcome = { sessionId: SESSION, status: 'completed', lastMessageId: 'msg-1' };
      await deliverFrame(sandbox.stub, role, { type: 'session.outcome', ...outcome }, background);
      expect(sandbox.peer.outcomes).toEqual(acts ? [outcome] : []);
    });

    it(acts ? 'reports events_dropped' : 'does not report events_dropped', async () => {
      const sandbox = await startConnected();
      const { role } = await arrangeSender(sandbox, sender);
      const fields = vi.spyOn(logger, 'withFields');
      // A current report settles only once its reporting budget has passed.
      await deliverFrame(sandbox.stub, role, { type: 'events_dropped', dropped: 321 }, background);
      const losses = fields.mock.calls
        .map(([entry]) => entry as Record<string, unknown>)
        .filter(entry => entry.cause === 'wrapper');
      expect(losses).toEqual(
        acts ? [expect.objectContaining({ cause: 'wrapper', droppedCount: 321 })] : []
      );
    });

    it(acts ? 'moves the route on session.progress' : 'ignores session.progress', async () => {
      const sandbox = await startConnected();
      const { role } = await arrangeSender(sandbox, sender);
      const before = sandbox.peer.routeUpdatesFor(SESSION).length;
      await deliverFrame(
        sandbox.stub,
        role,
        { type: 'session.progress', sessionId: SESSION, step: 'clone' },
        background
      );
      expect(sandbox.peer.routeUpdatesFor(SESSION).slice(before)).toEqual(
        acts ? [expect.objectContaining({ state: 'preparing', step: 'clone' })] : []
      );
    });

    it(acts ? 'readies the route on session.ready' : 'ignores session.ready', async () => {
      const sandbox = await startConnected();
      const { role } = await arrangeSender(sandbox, sender);
      await deliverFrame(
        sandbox.stub,
        role,
        { type: 'session.ready', sessionId: SESSION },
        background
      );
      expect(await readRouteState(sandbox.stub)).toBe(acts ? 'ready' : 'preparing');
    });

    it(acts ? 'fails the route on session.failed' : 'ignores session.failed', async () => {
      const sandbox = await startConnected();
      const { role } = await arrangeSender(sandbox, sender);
      await deliverFrame(
        sandbox.stub,
        role,
        { type: 'session.failed', sessionId: SESSION, reason: 'workspace_setup_failed' },
        background
      );
      expect(await readRouteState(sandbox.stub)).toBe(acts ? 'failed' : 'preparing');
    });

    it(acts ? 'answers workspace.capture' : 'does not answer workspace.capture', async () => {
      const sandbox = await startConnected();
      const { role } = await arrangeSender(sandbox, sender);
      const sent = await deliverFrame(
        sandbox.stub,
        role,
        { type: 'workspace.capture', sessionId: SESSION },
        'none'
      );
      expect(sent).toEqual(
        acts ? [{ type: 'workspace.captured', sessionId: SESSION, ok: false }] : []
      );
    });

    it(acts ? 'answers wakeup.request' : 'does not answer wakeup.request', async () => {
      const sandbox = await startConnected();
      const { role } = await arrangeSender(sandbox, sender);
      const requestId = crypto.randomUUID();
      const sent = await deliverFrame(
        sandbox.stub,
        role,
        {
          type: 'wakeup.request',
          requestId,
          sessionId: SESSION,
          kiloSessionId: sandbox.kiloSessionId,
          command: { action: 'cancel', id: 'wakeup-1' },
        },
        'none'
      );
      // The route is still preparing, so the current connection is told no.
      expect(sent).toEqual(
        acts
          ? [{ type: 'wakeup.result', requestId, result: expect.objectContaining({ ok: false }) }]
          : []
      );
    });

    it(acts ? 'answers history.recent' : 'does not answer history.recent', async () => {
      const sandbox = await startConnected();
      const { role } = await arrangeSender(sandbox, sender);
      const sent = await deliverFrame(
        sandbox.stub,
        role,
        { type: 'history.recent', requestId: 'req-recent', sessionId: 'workspace_unknown' },
        background
      );
      expect(sent).toEqual(
        acts ? [{ type: 'history.result', requestId: 'req-recent', ok: true, page: [] }] : []
      );
    });

    it(acts ? 'answers history.page' : 'does not answer history.page', async () => {
      const sandbox = await startConnected();
      const { role } = await arrangeSender(sandbox, sender);
      const sent = await deliverFrame(
        sandbox.stub,
        role,
        {
          type: 'history.page',
          requestId: 'req-page',
          sessionId: SESSION,
          kiloSessionId: 'ses_not_this_route',
        },
        background
      );
      expect(sent).toEqual(
        acts
          ? [
              {
                type: 'history.result',
                requestId: 'req-page',
                ok: false,
                error: expect.objectContaining({ code: 'not_found' }),
              },
            ]
          : []
      );
    });

    it(acts ? 'answers transfer.grant' : 'does not answer transfer.grant', async () => {
      const sandbox = await startConnected({ transferGrants: true });
      const { role, peer } = await arrangeSender(sandbox, sender);
      await deliverFrame(
        sandbox.stub,
        role,
        { type: 'transfer.grant', requestId: 'req-grant' },
        'none'
      );
      // The grant is answered after a secret read the DO does not wait for. A refused frame gets
      // no reply on the socket it came from, nor on the bound one.
      if (acts) {
        await expect(peer.next(2_000)).resolves.toMatchObject({
          type: 'transfer.grant.result',
          requestId: 'req-grant',
        });
      } else {
        await expect(peer.next(100)).resolves.toBeNull();
        if (peer !== sandbox.wrapper) await expect(sandbox.wrapper.next(100)).resolves.toBeNull();
      }
    });

    it(
      acts
        ? 'marks a started process running on its sandbox.result'
        : 'leaves a started process starting on a sandbox.result',
      async () => {
        const sandbox = await startConnected();
        await runInDurableObject(sandbox.stub, (_instance, state) =>
          seedProcess(state, 'proc-1', sandbox.allocationId)
        );
        const { role } = await arrangeSender(sandbox, sender);
        await deliverFrame(
          sandbox.stub,
          role,
          {
            type: 'sandbox.result',
            requestId: 'proc-1',
            ok: true,
            result: { processId: 'proc-1' },
          },
          'none'
        );
        const process = await runInDurableObject(sandbox.stub, (_instance, state) =>
          readProcess(state, 'proc-1')
        );
        expect(process?.status).toBe(acts ? 'running' : 'starting');
      }
    );

    it(
      sender === 'unbound'
        ? 'ignores a sandbox.process.exit'
        : 'records a sandbox.process.exit of its own allocation',
      async () => {
        const sandbox = await startConnected();
        await runInDurableObject(sandbox.stub, (_instance, state) =>
          seedProcess(state, 'proc-1', sandbox.allocationId)
        );
        const { role } = await arrangeSender(sandbox, sender);
        // The current connection's exit counts as activity, which starts no background work.
        await deliverFrame(
          sandbox.stub,
          role,
          { type: 'sandbox.process.exit', processId: 'proc-1', exitCode: 3 },
          'none'
        );
        const process = await runInDurableObject(sandbox.stub, (_instance, state) =>
          readProcess(state, 'proc-1')
        );
        expect(process).toMatchObject(
          sender === 'unbound' ? { status: 'starting' } : { status: 'exited', exitCode: 3 }
        );
      }
    );

    it(acts ? 'records a heartbeat' : 'ignores a heartbeat', async () => {
      const sandbox = await startConnected();
      await runInDurableObject(sandbox.stub, (_instance, state) =>
        seedProcess(state, 'proc-1', sandbox.allocationId)
      );
      const { role } = await arrangeSender(sandbox, sender);
      const before = (await sandbox.stub.getAllocationState()).lastFrameAt ?? 0;
      await new Promise(resolve => setTimeout(resolve, 2));
      await deliverFrame(
        sandbox.stub,
        role,
        {
          type: 'heartbeat',
          active: false,
          degraded: false,
          processes: [{ processId: 'proc-1', status: 'running' }],
        },
        'none'
      );
      const after = (await sandbox.stub.getAllocationState()).lastFrameAt ?? 0;
      if (acts) expect(after).toBeGreaterThan(before);
      else expect(after).toBe(before);
      // The process inventory a heartbeat carries is read only from the current connection.
      const process = await runInDurableObject(sandbox.stub, (_instance, state) =>
        readProcess(state, 'proc-1')
      );
      expect(process?.status).toBe(acts ? 'running' : 'starting');
    });
  }
);

function summaryCapture(stub: DurableObjectStub<SandboxControlV2>) {
  return stub.worktreeCapture({
    operation: 'summary',
    session: {
      sessionId: SESSION,
      kiloSessionId: 'ses_capture',
      directory: `/workspace/${SESSION}`,
    },
    payload: { revision: 1 },
  });
}

async function nextRequestId(wrapper: FakeWrapper): Promise<string> {
  const frame = await wrapper.next();
  if (frame?.type !== 'worktree.summary') throw new Error('Missing worktree request');
  return frame.requestId;
}

describe('wrapper frames on the current socket', () => {
  it('ignores a frame that is not JSON or not in the protocol and keeps the socket', async () => {
    const sandbox = await startConnected();
    const before = await sandbox.stub.getAllocationState();
    for (const message of ['not json', JSON.stringify({ type: 'nope' }), '[]']) {
      expect(await deliverFrame(sandbox.stub, 'bound', message, 'none')).toEqual([]);
    }
    expect(await sandbox.stub.getAllocationState()).toEqual(before);
    expect(await countOpenSockets(sandbox.stub, 'bound')).toBe(1);
  });

  it('drops session.events for a session that has no route', async () => {
    const sandbox = await startConnected();
    const events = [{ type: 'kilo.chunk', properties: { text: 'forged' } }];
    await deliverFrame(
      sandbox.stub,
      'bound',
      { type: 'session.events', sessionId: UNROUTED_SESSION, events },
      'none'
    );
    // A routed frame afterwards drains the shared notification queue, so an enqueued
    // forged batch would have reached the Session peer by the time this returns.
    const sentinel = [{ type: 'kilo.chunk', properties: { text: 'sentinel' } }];
    await deliverFrame(
      sandbox.stub,
      'bound',
      { type: 'session.events', sessionId: SESSION, events: sentinel },
      'some'
    );
    expect(sandbox.peer.events).toEqual([
      {
        sessionId: SESSION,
        notification: { events: sentinel, delivery: expect.any(Object) },
      },
    ]);
    expect(sandbox.peer.received.filter(entry => entry.sessionId === UNROUTED_SESSION)).toEqual([]);
  });

  it('drops session.outcome for a session that has no route', async () => {
    const sandbox = await startConnected();
    await deliverFrame(
      sandbox.stub,
      'bound',
      {
        type: 'session.outcome',
        sessionId: UNROUTED_SESSION,
        status: 'completed',
        lastMessageId: 'msg-forged',
      },
      'none'
    );
    // Drain the notification queue with a routed outcome on the sibling session.
    const sentinel = { sessionId: SESSION, status: 'completed', lastMessageId: 'msg-sentinel' };
    await deliverFrame(sandbox.stub, 'bound', { type: 'session.outcome', ...sentinel }, 'some');
    expect(sandbox.peer.outcomes).toEqual([sentinel]);
    expect(sandbox.peer.received.filter(entry => entry.sessionId === UNROUTED_SESSION)).toEqual([]);
  });

  it('drops session.events and session.outcome for a released session', async () => {
    const sandbox = await startConnected();
    await sandbox.stub.release({ sessionId: SESSION });
    const events = [{ type: 'kilo.chunk', properties: { text: 'after release' } }];
    await deliverFrame(
      sandbox.stub,
      'bound',
      { type: 'session.events', sessionId: SESSION, events },
      'none'
    );
    await deliverFrame(
      sandbox.stub,
      'bound',
      {
        type: 'session.outcome',
        sessionId: SESSION,
        status: 'completed',
        lastMessageId: 'msg-after-release',
      },
      'none'
    );
    expect(
      sandbox.peer.received.filter(
        entry =>
          (entry.kind === 'events' || entry.kind === 'outcome') && entry.sessionId === SESSION
      )
    ).toEqual([]);
  });

  it('reads a binary frame as its JSON text', async () => {
    const sandbox = await startConnected();
    const events = [{ type: 'kilo.chunk', properties: { text: 'bytes' } }];
    const bytes = new TextEncoder().encode(
      JSON.stringify({ type: 'session.events', sessionId: SESSION, events })
    );
    await deliverFrame(sandbox.stub, 'bound', bytes.buffer, 'some');
    expect(sandbox.peer.events).toEqual([
      { sessionId: SESSION, notification: { events, delivery: expect.any(Object) } },
    ]);
  });

  it('closes the socket on a frame of the retired protocol', async () => {
    const sandbox = await startConnected();
    await deliverFrame(sandbox.stub, 'bound', { type: 'event', id: 'e1' }, 'none');
    expect(await sandbox.wrapper.waitForClose()).toBe(1008);
  });

  it('ignores a second hello on a bound socket', async () => {
    const sandbox = await startConnected();
    const before = await sandbox.stub.getAllocationState();
    const sent = await deliverFrame(
      sandbox.stub,
      'bound',
      {
        type: 'hello',
        wrapperId: 'wr_again',
        allocationId: sandbox.allocationId,
        protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
      },
      'none'
    );
    expect(sent).toEqual([]);
    expect(await sandbox.stub.getAllocationState()).toEqual(before);
  });

  it('takes process output from the bound socket without the serial queue, and from no other', async () => {
    const sandbox = await startConnected();
    await runInDurableObject(sandbox.stub, (_instance, state) =>
      seedProcess(state, 'proc-1', sandbox.allocationId)
    );
    const output = (seq: number) => ({
      type: 'sandbox.process.output',
      processId: 'proc-1',
      seq,
      stream: 'stdout',
      data: btoa('hi'),
    });
    const lastSeq = () =>
      runInDurableObject(sandbox.stub, (_instance, state) => readProcess(state, 'proc-1')?.lastSeq);
    const release = await runInDurableObject(sandbox.stub, instance =>
      holdQueue(instance, sandbox.adapter)
    );
    try {
      // A coalesced output mark holds its flush with waitUntil until it persists.
      await deliverFrame(sandbox.stub, 'bound', output(0), 'some');
      expect(await lastSeq()).toBe(1);
    } finally {
      await runInDurableObject(sandbox.stub, () => release());
    }
    await arrangeSender(sandbox, 'superseded');
    await deliverFrame(sandbox.stub, 'bound', output(1), 'none');
    expect(await lastSeq()).toBe(1);
  });

  it('settles a control request on its reply while the serial queue is held', async () => {
    const sandbox = await startConnected();
    const capture = summaryCapture(sandbox.stub);
    const requestId = await nextRequestId(sandbox.wrapper);
    const release = await runInDurableObject(sandbox.stub, instance =>
      holdQueue(instance, sandbox.adapter)
    );
    try {
      sandbox.wrapper.send({ type: 'worktree.result', requestId, ok: true, result: { n: 1 } });
      expect(await capture).toEqual({ ok: true, result: { n: 1 } });
    } finally {
      await runInDurableObject(sandbox.stub, () => release());
    }
  });

  it('settles a control request on a reply from its own socket after that socket stopped being current', async () => {
    const sandbox = await startConnected();
    const capture = summaryCapture(sandbox.stub);
    const requestId = await nextRequestId(sandbox.wrapper);
    await arrangeSender(sandbox, 'superseded');
    await deliverFrame(
      sandbox.stub,
      'bound',
      { type: 'worktree.result', requestId, ok: true, result: { n: 2 } },
      'none'
    );
    expect(await capture).toEqual({ ok: true, result: { n: 2 } });
  });

  it('on a new hello for the allocation, replaces the bound socket and failing its requests, then welcomes and re-prepares', async () => {
    const sandbox = await startConnected();
    const before = await sandbox.stub.getAllocationState();
    const capture = summaryCapture(sandbox.stub);
    await nextRequestId(sandbox.wrapper);
    const next = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: sandbox.credential,
      runtimeInstructions: true,
    });
    expect(await next.hello({ wrapperId: 'wr_2', allocationId: sandbox.allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    expect(await next.next()).toMatchObject({ type: 'session.prepare' });
    expect(await sandbox.wrapper.waitForClose()).toBe(1000);
    expect(await capture).toMatchObject({ ok: false, error: { code: 'not_ready' } });
    const after = await sandbox.stub.getAllocationState();
    expect(after).toMatchObject({ kind: 'connected', allocationId: sandbox.allocationId });
    expect(after.connectionId).not.toBe(before.connectionId);
    expect(await sandbox.stub.getWrapperId()).toBe('wr_2');
  });
});

/** Opens a status socket as the owner's Session DO forwards one, and says when it closes. */
async function openStatusSocket(stub: DurableObjectStub<SandboxControlV2>) {
  const response = await stub.fetch(
    new Request(`https://sandbox.internal/status-stream?ownerId=user_123&sessionId=${SESSION}`, {
      headers: { Upgrade: 'websocket' },
    })
  );
  const socket = response.webSocket;
  if (!socket) throw new Error(`Status socket refused: ${response.status}`);
  socket.accept();
  return socket;
}

function readAlarm(stub: DurableObjectStub<SandboxControlV2>) {
  return runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
}

describe('status sockets beside the wrapper', () => {
  it('take no hello deadline and no handshake slot', async () => {
    const sandbox = await startConnected();
    await runInDurableObject(sandbox.stub, instance => rearm(instance));
    const alarm = await readAlarm(sandbox.stub);
    await openStatusSocket(sandbox.stub);
    await openStatusSocket(sandbox.stub);
    expect(await countOpenSockets(sandbox.stub, 'status')).toBe(2);
    await runInDurableObject(sandbox.stub, instance => rearm(instance));
    expect(await readAlarm(sandbox.stub)).toBe(alarm);
    await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential: sandbox.credential });
    await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential: sandbox.credential });
    expect(await countOpenSockets(sandbox.stub, 'unbound')).toBe(2);
  });

  it('stay open through the hello timeout, the heartbeat timeout and a wrapper replacement', async () => {
    const sandbox = await startConnected();
    await openStatusSocket(sandbox.stub);
    const candidate = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: sandbox.credential,
    });
    const timers = defaultTimers();
    await alarmAt(sandbox.stub, Date.now() + timers.wrapperHelloMs + 1);
    expect(await candidate.waitForClose()).toBe(1008);
    expect(await countOpenSockets(sandbox.stub, 'status')).toBe(1);

    const replacement = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: sandbox.credential,
      runtimeInstructions: true,
    });
    await replacement.hello({ wrapperId: 'wr_2', allocationId: sandbox.allocationId });
    expect(await sandbox.wrapper.waitForClose()).toBe(1000);
    expect(await countOpenSockets(sandbox.stub, 'status')).toBe(1);

    const { lastFrameAt } = await sandbox.stub.getAllocationState();
    await alarmAt(sandbox.stub, (lastFrameAt ?? 0) + timers.heartbeatMs + 1);
    expect(await replacement.waitForClose()).toBe(1000);
    expect(await countOpenSockets(sandbox.stub, 'status')).toBe(1);
  });

  it('never carry a control request', async () => {
    const sandbox = await startConnected();
    await openStatusSocket(sandbox.stub);
    const capture = summaryCapture(sandbox.stub);
    const requestId = await nextRequestId(sandbox.wrapper);
    // A reply on the status socket settles nothing, so the request takes the wrapper's later one.
    await deliverFrame(
      sandbox.stub,
      'status',
      { type: 'worktree.result', requestId, ok: true, result: { n: 1 } },
      'none'
    );
    sandbox.wrapper.send({ type: 'worktree.result', requestId, ok: true, result: { n: 2 } });
    expect(await capture).toEqual({ ok: true, result: { n: 2 } });
  });

  it('ignore wrapper frames sent on them', async () => {
    const sandbox = await startConnected();
    await openStatusSocket(sandbox.stub);
    const hello = {
      type: 'hello',
      wrapperId: 'wr_status',
      allocationId: sandbox.allocationId,
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    };
    expect(await deliverFrame(sandbox.stub, 'status', hello, 'none')).toEqual([]);
    expect(
      await deliverFrame(
        sandbox.stub,
        'status',
        { type: 'session.ready', sessionId: SESSION },
        'none'
      )
    ).toEqual([]);
    expect(await countOpenSockets(sandbox.stub, 'status')).toBe(1);
    expect(await readRouteState(sandbox.stub)).toBe('preparing');
  });
});
