import { SELF, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { presenceAdvertisements, presenceCommandRoutes } from '../db/presence-sqlite-schema';
import type { LiveEnvelope } from '../live/protocol';
import type { Principal } from '../protocol';
import { client, member, personal, testEnv } from '../../test/helpers';
import { getPresenceStub, type InstanceAdvertisement } from './SessionPresenceDO';

type Connection = {
  ws: WebSocket;
  next(type: string): Promise<LiveEnvelope>;
  closed: Promise<CloseEvent>;
};

type TestAttachment = {
  connectionID: string;
  ticket: {
    role: string;
    tenant: { type: 'user' | 'organization'; id: string };
  };
  subscribed: boolean;
  seq: number;
  rateCount: number;
  closed: boolean;
};

type TestRoute = {
  command_id: string;
  controller_connection_id: string | null;
  runner_connection_id: string;
  tenant_type: 'user' | 'organization';
  tenant_id: string;
  instance_id: string;
  expires_at: number;
};

type StateLike = { getWebSockets(): WebSocket[] };

type Internals = {
  attachments: Map<WebSocket, TestAttachment>;
  httpWaiters: Map<string, { resolve: (response: Response) => void; cancel: () => void }>;
  close(ws: WebSocket, state: TestAttachment, code: number, reason: string): void;
  closeAndBroadcast(
    ws: WebSocket,
    state: TestAttachment,
    code: number,
    reason: string,
    broadcastReason: string
  ): void;
  emit(
    ws: WebSocket,
    state: TestAttachment,
    type: string,
    body: unknown,
    channel?: 'commands' | 'control',
    from?: string
  ): boolean;
  notifyUnknown(routes: TestRoute[]): void;
};

const connections: Connection[] = [];
const sessionID = 'ses_dead_socket_fault';

afterEach(async () => {
  for (const connection of connections) {
    if (connection.ws.readyState < WebSocket.CLOSING) connection.ws.close(1000, 'Test finished');
  }
  const closed = Promise.all(connections.map(connection => connection.closed));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, 500);
  });
  try {
    // A broken implementation can throw while closing a faulted socket and skip its close frame.
    await Promise.race([closed, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  connections.length = 0;
});

async function ticket(
  principal: Principal,
  role: 'runner' | 'viewer' | 'controller'
): Promise<string> {
  const response = await client(principal).send('POST', '/v1/presence/ticket', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role }),
  });
  expect(response.status).toBe(200);
  return (await response.json<{ ticket: string }>()).ticket;
}

async function open(
  principal: Principal,
  role: 'runner' | 'viewer' | 'controller'
): Promise<Connection> {
  const token = await ticket(principal, role);
  const response = await SELF.fetch('https://session-sync.test/v1/presence', {
    headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  if (!ws) throw new Error('Missing WebSocket');
  const queue: LiveEnvelope[] = [];
  let resolveNext: ((value: LiveEnvelope) => void) | undefined;
  ws.addEventListener('message', event => {
    const frame = JSON.parse(String(event.data)) as LiveEnvelope;
    const resolve = resolveNext;
    if (resolve) {
      resolveNext = undefined;
      resolve(frame);
    } else queue.push(frame);
  });
  const closing = Promise.withResolvers<CloseEvent>();
  ws.addEventListener(
    'close',
    event => {
      ws.close(event.code === 1005 ? 1000 : event.code, event.reason);
      closing.resolve(event);
    },
    { once: true }
  );
  ws.accept();
  const connection: Connection = {
    ws,
    closed: closing.promise,
    async next(type) {
      while (true) {
        let frame = queue.shift();
        if (!frame) {
          const pending = Promise.withResolvers<LiveEnvelope>();
          resolveNext = pending.resolve;
          frame = await pending.promise;
        }
        if (frame.type === type) return frame;
      }
    },
  };
  connections.push(connection);
  return connection;
}

function advertisement(sessions: string[] = []): InstanceAdvertisement {
  return {
    name: 'fault-test-cli',
    projectName: 'presence-dead-socket',
    version: '2.0.0',
    kind: 'cli',
    startedAt: 1_700_000_000_000,
    gitBranch: 'main',
    capabilities: ['remote'],
    sessions,
  };
}

async function heartbeat(
  connection: Connection,
  instanceID: string,
  value = advertisement()
): Promise<void> {
  connection.ws.send(JSON.stringify({ type: 'heartbeat', instanceID, advertisement: value }));
  await connection.next('heartbeat_ack');
}

function internals(instance: unknown): Internals {
  return instance as Internals;
}

function attachmentOf(ws: WebSocket): TestAttachment {
  return ws.deserializeAttachment() as TestAttachment;
}

function socketFor(state: StateLike, role: string, tenantID?: string): [WebSocket, TestAttachment] {
  for (const ws of state.getWebSockets()) {
    const saved = attachmentOf(ws);
    if (
      saved.ticket.role === role &&
      (tenantID === undefined || saved.ticket.tenant.id === tenantID)
    )
      return [ws, saved];
  }
  throw new Error(`Missing ${role} socket`);
}

function viewerSockets(state: StateLike): [WebSocket, TestAttachment][] {
  return state
    .getWebSockets()
    .map(ws => [ws, attachmentOf(ws)] as [WebSocket, TestAttachment])
    .filter(([, saved]) => saved.ticket.role === 'viewer');
}

/**
 * Simulates a transport whose WebSocket can no longer serialize hibernation state.
 * The first `allowedWrites` writes succeed so a test can target a later attachment update.
 */
function failAttachmentWrites(ws: WebSocket, allowedWrites = 0): void {
  const original = ws.serializeAttachment.bind(ws);
  let writes = 0;
  (ws as unknown as { serializeAttachment(value: unknown): void }).serializeAttachment = value => {
    if (writes < allowedWrites) {
      writes++;
      original(value);
      return;
    }
    throw new Error('Injected dead-socket attachment failure');
  };
}

type ParsedEnvelope = {
  type: string;
  body: {
    instances?: { advertisement: InstanceAdvertisement }[];
    commandID?: string;
    status?: string;
  };
};

function parseSentEnvelope(send: { mock: { calls: unknown[][] } }): ParsedEnvelope {
  const raw = send.mock.calls.at(-1)?.[0];
  if (typeof raw !== 'string') throw new Error('Expected a text presence envelope');
  return JSON.parse(raw) as ParsedEnvelope;
}

function instanceCommand(instanceID: string, commandID: string) {
  return {
    channel: 'commands' as const,
    type: 'create_session',
    body: null,
    commandID,
    instanceID,
  };
}

describe('SessionPresenceDO dead socket fault isolation', () => {
  it('cleans up a dead runner, notifies waiters once, and broadcasts removal without throwing', async () => {
    const principal = personal('usr-dead-runner-close');
    const stub = getPresenceStub(testEnv, principal.userID);
    const instanceID = 'dead-runner-close';
    const runner = await open(principal, 'runner');
    await heartbeat(runner, instanceID, advertisement([sessionID]));
    const controller = await open(principal, 'controller');
    const command = instanceCommand(instanceID, 'cmd-dead-runner-close');
    controller.ws.send(JSON.stringify(command));
    await runner.next('create_session');
    await controller.next('command_status');
    const viewer = await open(principal, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await viewer.next('instances');

    await runInDurableObject(stub, async (instance, state) => {
      const [runnerSocket] = socketFor(state, 'runner');
      const [controllerSocket] = socketFor(state, 'controller');
      const [viewerSocket] = socketFor(state, 'viewer');
      const live = internals(instance);
      const runnerAttachment = live.attachments.get(runnerSocket);
      if (!runnerAttachment) throw new Error('Missing runner attachment');
      const viewerSend = vi.spyOn(viewerSocket, 'send');
      const controllerSend = vi.spyOn(controllerSocket, 'send');
      failAttachmentWrites(runnerSocket);

      await expect(
        instance.webSocketClose(runnerSocket, 1000, 'Runner transport lost')
      ).resolves.toBeUndefined();

      expect(runnerAttachment.closed).toBe(true);
      expect(live.attachments.has(runnerSocket)).toBe(false);
      expect(viewerSend).toHaveBeenCalledTimes(1);
      expect(controllerSend).toHaveBeenCalledTimes(1);
      expect(parseSentEnvelope(controllerSend)).toMatchObject({
        type: 'command_status',
        body: {
          commandID: command.commandID,
          instanceID,
          status: 'unknown',
        },
      });

      // Repeated cleanup on an already-closed socket is a no-op, not a duplicate broadcast.
      expect(() =>
        live.close(runnerSocket, runnerAttachment, 1011, 'Duplicate close')
      ).not.toThrow();
      expect(() =>
        live.closeAndBroadcast(
          runnerSocket,
          runnerAttachment,
          1011,
          'Duplicate cleanup',
          'socket_error'
        )
      ).not.toThrow();
      expect(viewerSend).toHaveBeenCalledTimes(1);
      expect(controllerSend).toHaveBeenCalledTimes(1);

      const db = drizzle(state.storage);
      expect(db.select().from(presenceAdvertisements).all()).toEqual([]);
      expect(db.select().from(presenceCommandRoutes).all()).toEqual([]);
    });

    expect((await viewer.next('instances')).body).toEqual({ instances: [] });
    expect((await controller.next('command_status')).body).toEqual({
      commandID: command.commandID,
      instanceID,
      status: 'unknown',
    });
    expect(await stub.list()).toEqual([]);
    expect((await runner.closed).code).toBe(1000);
  });

  it('evicts a dead subscribed viewer and keeps broadcasting to healthy viewers', async () => {
    const principal = personal('usr-dead-viewer-broadcast');
    const stub = getPresenceStub(testEnv, principal.userID);
    const instanceID = 'dead-viewer-broadcast';
    const runner = await open(principal, 'runner');
    const firstViewer = await open(principal, 'viewer');
    firstViewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await firstViewer.next('instances');
    const secondViewer = await open(principal, 'viewer');
    secondViewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await secondViewer.next('instances');
    await heartbeat(runner, instanceID, advertisement());

    await runInDurableObject(stub, async (instance, state) => {
      const [runnerSocket] = socketFor(state, 'runner');
      const viewers = viewerSockets(state);
      expect(viewers).toHaveLength(2);
      const [deadSocket] = viewers[0]!;
      const [healthySocket] = viewers[1]!;
      const live = internals(instance);
      const deadAttachment = live.attachments.get(deadSocket);
      if (!deadAttachment) throw new Error('Missing dead viewer attachment');
      failAttachmentWrites(deadSocket);
      const deadSend = vi.spyOn(deadSocket, 'send');
      const healthySend = vi.spyOn(healthySocket, 'send');

      const second = { ...advertisement(), version: '2.0.1' };
      await instance.webSocketMessage(
        runnerSocket,
        JSON.stringify({ type: 'heartbeat', instanceID, advertisement: second })
      );

      expect(deadAttachment.closed).toBe(true);
      expect(live.attachments.has(deadSocket)).toBe(false);
      expect(deadSend).not.toHaveBeenCalled();
      expect(healthySend).toHaveBeenCalledTimes(1);
      expect(parseSentEnvelope(healthySend)).toMatchObject({
        type: 'instances',
        body: {
          instances: [
            {
              instanceID,
              advertisement: second,
            },
          ],
        },
      });

      // A closed socket is skipped before any serialization or send attempt.
      expect(live.emit(deadSocket, deadAttachment, 'instances', { instances: [] })).toBe(false);
      expect(healthySend).toHaveBeenCalledTimes(1);

      const third = { ...advertisement(), version: '2.0.2' };
      await instance.webSocketMessage(
        runnerSocket,
        JSON.stringify({ type: 'heartbeat', instanceID, advertisement: third })
      );

      expect(healthySend).toHaveBeenCalledTimes(2);
      expect(parseSentEnvelope(healthySend)).toMatchObject({
        type: 'instances',
        body: {
          instances: [
            {
              instanceID,
              advertisement: third,
            },
          ],
        },
      });
      expect(deadSend).not.toHaveBeenCalled();
    });
  });

  it('returns 409 instance_offline without an orphaned route when the runner attachment fails', async () => {
    const principal = personal('usr-dead-runner-command');
    const stub = getPresenceStub(testEnv, principal.userID);
    const instanceID = 'dead-runner-command';
    const runner = await open(principal, 'runner');
    await heartbeat(runner, instanceID);
    const controllerTicket = await ticket(principal, 'controller');
    const command = instanceCommand(instanceID, 'cmd-dead-runner-command');

    await runInDurableObject(stub, async (instance, state) => {
      const [runnerSocket] = socketFor(state, 'runner');
      const live = internals(instance);
      failAttachmentWrites(runnerSocket);

      const response = await instance.command({ ticket: controllerTicket, command });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: { code: 'instance_offline' },
      });
      expect(live.attachments.has(runnerSocket)).toBe(false);

      const db = drizzle(state.storage);
      expect(db.select().from(presenceAdvertisements).all()).toEqual([]);
      expect(db.select().from(presenceCommandRoutes).all()).toEqual([]);
    });

    expect(await stub.list()).toEqual([]);
    expect((await runner.closed).code).toBe(1011);
  });

  it('isolates a dead controller while notifying remaining controllers and HTTP waiters', async () => {
    const userID = 'usr-dead-controller-notify';
    const deadPrincipal = member(userID, '00000000-0000-0000-0000-000000000000');
    const healthyPrincipal = personal(userID);
    const stub = getPresenceStub(testEnv, userID);
    const deadController = await open(deadPrincipal, 'controller');
    const healthyController = await open(healthyPrincipal, 'controller');

    await runInDurableObject(stub, async (instance, state) => {
      const [deadSocket, deadSaved] = socketFor(state, 'controller', deadPrincipal.tenant.id);
      const [healthySocket, healthySaved] = socketFor(
        state,
        'controller',
        healthyPrincipal.tenant.id
      );
      const live = internals(instance);
      const deadAttachment = live.attachments.get(deadSocket);
      if (!deadAttachment) throw new Error('Missing dead controller attachment');
      failAttachmentWrites(deadSocket);
      const deadSend = vi.spyOn(deadSocket, 'send');
      const healthySend = vi.spyOn(healthySocket, 'send');
      const waiterResponses: Response[] = [];
      const cancelWaiter = vi.fn();
      live.httpWaiters.set('cmd-dead-controller-waiter', {
        resolve: response => waiterResponses.push(response),
        cancel: cancelWaiter,
      });
      const expiresAt = Date.now() + 10_000;
      const routes: TestRoute[] = [
        {
          command_id: 'cmd-dead-controller',
          controller_connection_id: deadSaved.connectionID,
          runner_connection_id: 'runner-gone',
          tenant_type: deadPrincipal.tenant.type,
          tenant_id: deadPrincipal.tenant.id,
          instance_id: 'dead-controller-instance',
          expires_at: expiresAt,
        },
        {
          command_id: 'cmd-healthy-controller',
          controller_connection_id: healthySaved.connectionID,
          runner_connection_id: 'runner-gone',
          tenant_type: healthyPrincipal.tenant.type,
          tenant_id: healthyPrincipal.tenant.id,
          instance_id: 'healthy-controller-instance',
          expires_at: expiresAt,
        },
        {
          command_id: 'cmd-dead-controller-waiter',
          controller_connection_id: null,
          runner_connection_id: 'runner-gone',
          tenant_type: healthyPrincipal.tenant.type,
          tenant_id: healthyPrincipal.tenant.id,
          instance_id: 'waiter-instance',
          expires_at: expiresAt,
        },
      ];

      expect(() => live.notifyUnknown(routes)).not.toThrow();

      expect(deadAttachment.closed).toBe(true);
      expect(live.attachments.has(deadSocket)).toBe(false);
      expect(live.attachments.has(healthySocket)).toBe(true);
      expect(deadSend).not.toHaveBeenCalled();
      expect(healthySend).toHaveBeenCalledTimes(1);
      expect(parseSentEnvelope(healthySend)).toMatchObject({
        type: 'command_status',
        body: {
          commandID: 'cmd-healthy-controller',
          instanceID: 'healthy-controller-instance',
          status: 'unknown',
        },
      });

      expect(live.httpWaiters.has('cmd-dead-controller-waiter')).toBe(false);
      expect(cancelWaiter).toHaveBeenCalledTimes(1);
      expect(waiterResponses).toHaveLength(1);
      const waiterResponse = waiterResponses[0];
      if (!waiterResponse) throw new Error('Missing waiter response');
      expect(waiterResponse.status).toBe(202);
      await expect(waiterResponse.json()).resolves.toEqual({
        commandID: 'cmd-dead-controller-waiter',
        instanceID: 'waiter-instance',
        status: 'unknown',
      });
    });

    expect((await deadController.closed).code).toBe(1011);
    expect(healthyController.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('rolls back a heartbeat whose runner attachment save fails without leaking advertisements', async () => {
    const principal = personal('usr-dead-runner-heartbeat');
    const stub = getPresenceStub(testEnv, principal.userID);
    const instanceID = 'dead-runner-heartbeat';
    const runner = await open(principal, 'runner');
    const viewer = await open(principal, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await viewer.next('instances');

    await runInDurableObject(stub, async (instance, state) => {
      const [runnerSocket] = socketFor(state, 'runner');
      const [viewerSocket] = socketFor(state, 'viewer');
      const live = internals(instance);
      const viewerSend = vi.spyOn(viewerSocket, 'send');
      // The rate-limit attachment write succeeds; the heartbeat-state write fails.
      failAttachmentWrites(runnerSocket, 1);

      await expect(
        instance.webSocketMessage(
          runnerSocket,
          JSON.stringify({
            type: 'heartbeat',
            instanceID,
            advertisement: advertisement([sessionID]),
          })
        )
      ).resolves.toBeUndefined();

      expect(live.attachments.has(runnerSocket)).toBe(false);
      const db = drizzle(state.storage);
      expect(db.select().from(presenceAdvertisements).all()).toEqual([]);
      expect(db.select().from(presenceCommandRoutes).all()).toEqual([]);
      expect(viewerSend).toHaveBeenCalledTimes(1);
      expect(parseSentEnvelope(viewerSend)).toMatchObject({
        type: 'instances',
        body: { instances: [] },
      });
    });

    expect((await viewer.next('instances')).body).toEqual({ instances: [] });
    expect((await runner.closed).code).toBe(1011);
    const replacement = await open(principal, 'runner');
    await heartbeat(replacement, 'healthy-replacement');
    expect((await viewer.next('instances')).body).toMatchObject({
      instances: [expect.objectContaining({ instanceID: 'healthy-replacement', online: true })],
    });
  });

  it('stops after a failed heartbeat acknowledgement instead of broadcasting a removal twice', async () => {
    const principal = personal('usr-dead-runner-heartbeat-ack');
    const stub = getPresenceStub(testEnv, principal.userID);
    const instanceID = 'dead-runner-heartbeat-ack';
    const runner = await open(principal, 'runner');
    const viewer = await open(principal, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await viewer.next('instances');
    await heartbeat(runner, instanceID, advertisement([sessionID]));
    await stub.watch({ tenant: principal.tenant, sessionID, watching: true });
    await runner.next('watch');
    await viewer.next('instances');
    const changed = { ...advertisement([sessionID]), version: '2.0.1' };

    await runInDurableObject(stub, async (instance, state) => {
      const [runnerSocket] = socketFor(state, 'runner');
      const [viewerSocket] = socketFor(state, 'viewer');
      const live = internals(instance);
      const runnerSend = vi.spyOn(runnerSocket, 'send');
      const viewerSend = vi.spyOn(viewerSocket, 'send');
      // The rate-limit and heartbeat-state writes succeed; the ACK serialization fails.
      failAttachmentWrites(runnerSocket, 2);

      await expect(
        instance.webSocketMessage(
          runnerSocket,
          JSON.stringify({ type: 'heartbeat', instanceID, advertisement: changed })
        )
      ).resolves.toBeUndefined();

      expect(live.attachments.has(runnerSocket)).toBe(false);
      // No watch frame is emitted to the closed runner after the failed ACK.
      expect(runnerSend).not.toHaveBeenCalled();
      expect(viewerSend).toHaveBeenCalledTimes(1);
      expect(parseSentEnvelope(viewerSend)).toMatchObject({
        type: 'instances',
        body: { instances: [] },
      });
      const db = drizzle(state.storage);
      expect(db.select().from(presenceAdvertisements).all()).toEqual([]);
      expect(db.select().from(presenceCommandRoutes).all()).toEqual([]);
    });

    expect((await viewer.next('instances')).body).toEqual({ instances: [] });
    expect((await runner.closed).code).toBe(1011);
    expect(await stub.list()).toEqual([]);
  });

  it('evicts a viewer whose rate-limit attachment update fails without emitting a snapshot', async () => {
    const principal = personal('usr-dead-viewer-rate-limit');
    const stub = getPresenceStub(testEnv, principal.userID);
    const viewer = await open(principal, 'viewer');

    await runInDurableObject(stub, async (instance, state) => {
      const [viewerSocket] = socketFor(state, 'viewer');
      const live = internals(instance);
      const viewerSend = vi.spyOn(viewerSocket, 'send');
      failAttachmentWrites(viewerSocket);

      await expect(
        instance.webSocketMessage(viewerSocket, JSON.stringify({ type: 'subscribe' }))
      ).resolves.toBeUndefined();

      expect(live.attachments.has(viewerSocket)).toBe(false);
      expect(viewerSend).not.toHaveBeenCalled();
    });

    expect((await viewer.closed).code).toBe(1011);
    expect(await stub.list()).toEqual([]);
  });
});
