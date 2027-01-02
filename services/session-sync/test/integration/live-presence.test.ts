import { SELF, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { eq, inArray, isNotNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import {
  getPresenceStub,
  SessionPresenceDO,
  type InstanceAdvertisement,
} from '../../src/dos/SessionPresenceDO';
import {
  presenceAdvertisements,
  presenceCommandRates,
  presenceCommandReceipts,
  presenceCommandRoutes,
} from '../../src/db/presence-sqlite-schema';
import type { Env } from '../../src/env';
import { LIVE_LIMITS, type LiveEnvelope } from '../../src/live/protocol';
import { mintTicket } from '../../src/live/ticket';
import type { Principal } from '../../src/protocol';
import { client, grant, member, newSessionID, personal, testEnv } from '../helpers';
import { sessionSyncTestSecrets } from '../sts-secrets';

type Connection = {
  ws: WebSocket;
  received: LiveEnvelope[];
  next(type: string): Promise<LiveEnvelope>;
  closed: Promise<CloseEvent>;
};
const connections: Connection[] = [];

afterEach(async () => {
  for (const connection of connections) {
    if (connection.ws.readyState < WebSocket.CLOSING) connection.ws.close(1000, 'Test finished');
  }
  await Promise.all(connections.map(connection => connection.closed));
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

async function connect(
  principal: Principal,
  role: 'runner' | 'viewer' | 'controller',
  transport: 'bearer' | 'subprotocol' = 'bearer'
): Promise<Connection> {
  return open(await ticket(principal, role), transport);
}

let nextTestClientIp = 1;

async function open(
  token: string,
  transport: 'bearer' | 'subprotocol' = 'bearer'
): Promise<Connection> {
  const protocol = `kilo-session-ticket.${token}`;
  const testIp = `198.51.100.${(nextTestClientIp++ % 250) + 1}`;
  const headers: HeadersInit =
    transport === 'bearer'
      ? { upgrade: 'websocket', authorization: `Bearer ${token}`, 'cf-connecting-ip': testIp }
      : { upgrade: 'websocket', 'sec-websocket-protocol': protocol, 'cf-connecting-ip': testIp };
  const response = await SELF.fetch('https://session-sync.test/v1/presence', { headers });
  if (transport === 'subprotocol')
    expect(response.headers.get('sec-websocket-protocol')).toBe(protocol);
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  if (!ws) throw new Error('Missing WebSocket');
  const queue: LiveEnvelope[] = [];
  const received: LiveEnvelope[] = [];
  let resolveNext: ((value: LiveEnvelope) => void) | undefined;
  ws.addEventListener('message', event => {
    const frame = JSON.parse(String(event.data)) as LiveEnvelope;
    received.push(frame);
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
    received,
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
    name: 'test-cli',
    projectName: 'native-relay',
    version: '2.0.0',
    kind: 'cli',
    startedAt: Date.now(),
    gitBranch: 'main',
    capabilities: ['remote'],
    sessions,
  };
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function advertisementOfBytes(bytes: number): InstanceAdvertisement {
  const base = { ...advertisement(), startedAt: 1_700_000_000_000, sessions: [] };
  const minimum = jsonBytes(base) + 599;
  const extra = bytes - minimum;
  if (extra < 0 || extra > 100 * 253) throw new Error(`Unsupported advertisement size ${bytes}`);
  const quotient = Math.floor(extra / 100);
  const remainder = extra % 100;
  const sessions = Array.from({ length: 100 }, (_, index) => {
    const length = 3 + quotient + (index < remainder ? 1 : 0);
    return `ses${'x'.repeat(length - 3)}`;
  });
  const result = { ...base, sessions };
  if (jsonBytes(result) !== bytes) throw new Error(`Advertisement size mismatch for ${bytes}`);
  return result;
}

async function heartbeat(connection: Connection, instanceID: string, ad = advertisement()) {
  connection.ws.send(JSON.stringify({ type: 'heartbeat', instanceID, advertisement: ad }));
  return connection.next('heartbeat_ack');
}

// This pool has no eviction API. Re-run the real constructor with the actual
// storage and accepted sockets, then invoke the reconstructed event handlers.
async function reconstruct(
  stub: DurableObjectStub<SessionPresenceDO>,
  callback: (instance: SessionPresenceDO, state: DurableObjectState) => Promise<void>,
  env: Env = testEnv
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
    let restored: SessionPresenceDO;
    try {
      restored = new SessionPresenceDO(state, env);
      const initialization = initialize.mock.results.at(-1);
      if (initialization?.type !== 'return')
        throw new Error('Constructor initialization was not captured');
      await initialization.value;
    } finally {
      initialize.mockRestore();
    }
    await callback(restored, state);
  });
}

/** Rate-limit windows are minute buckets, so pin the clock to avoid crossing a boundary mid-test. */
async function withFrozenNow<T>(callback: (now: number) => Promise<T>): Promise<T> {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    return await callback(now);
  } finally {
    clock.mockRestore();
  }
}

async function headlessHost(principal = personal(`usr-${crypto.randomUUID()}`)) {
  const stub = getPresenceStub(testEnv, principal.userID);
  const runner = await connect(principal, 'runner');
  const instanceID = 'headless-host';
  await heartbeat(runner, instanceID, { ...advertisement(), kind: 'remote' });
  const controller = await connect(principal, 'controller');
  return { principal, stub, runner, controller, instanceID };
}

function instanceCommand(instanceID: string, type = 'create_session', body: unknown = null) {
  return { channel: 'commands' as const, type, body, commandID: crypto.randomUUID(), instanceID };
}

/** Wait for a frame already delivered on a connection without leaving a dangling waiter. */
async function waitForFrame(
  connection: Connection,
  predicate: (frame: LiveEnvelope) => boolean,
  timeoutMs = 1_000
): Promise<LiveEnvelope | undefined> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const frame = connection.received.find(predicate);
    if (frame) return frame;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return undefined;
}

/** RPC responses can retain a remote execution context until consumed and disposed. */
async function commandResult(pending: Promise<Response>) {
  const response = await pending;
  try {
    return {
      status: response.status,
      headers: new Headers(response.headers),
      body: await response.json<unknown>(),
    };
  } finally {
    const dispose: unknown = Symbol.dispose in response ? response[Symbol.dispose] : undefined;
    if (typeof dispose === 'function') dispose.call(response);
  }
}

describe('live presence', () => {
  it('requires an upgrade and a verified ticket bound to this user object', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    expect((await stub.fetch('https://session-sync.test/')).status).toBe(426);
    expect(
      (await stub.fetch('https://session-sync.test/', { headers: { upgrade: 'websocket' } })).status
    ).toBe(401);
    expect(
      (
        await SELF.fetch('https://session-sync.test/v1/presence', {
          headers: { upgrade: 'websocket', authorization: 'Bearer invalid' },
        })
      ).status
    ).toBe(401);
    const token = await ticket(principal, 'viewer');
    const wrong = getPresenceStub(testEnv, `usr-${crypto.randomUUID()}`);
    expect(
      (
        await wrong.fetch('https://session-sync.test/', {
          headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
        })
      ).status
    ).toBe(401);
    const request = new Request('https://session-sync.test/', {
      headers: { authorization: `Bearer ${await grant(principal)}` },
    });
    const relay = await mintTicket(
      request,
      testEnv,
      principal,
      'session-relay',
      'runner',
      newSessionID()
    );
    expect(
      (
        await stub.fetch('https://session-sync.test/', {
          headers: { upgrade: 'websocket', authorization: `Bearer ${relay.ticket}` },
        })
      ).status
    ).toBe(401);
  });

  it('accepts and echoes the ticket subprotocol but rejects query-string credentials', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const token = await ticket(principal, 'viewer');
    const response = await SELF.fetch(
      `https://session-sync.test/v1/presence?ticket=${encodeURIComponent(token)}`,
      {
        headers: { upgrade: 'websocket' },
      }
    );
    expect(response.status).toBe(401);
    const viewer = await connect(principal, 'viewer', 'subprotocol');
    expect((await viewer.next('hello')).type).toBe('hello');
  });

  it('does not mark an unadvertised connection online and supplies bounded reconnect hints', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const runner = await connect(principal, 'runner');
    const hello = await runner.next('hello');
    expect(hello).toMatchObject({ v: 1, channel: 'control', from: 'server', seq: 1 });
    expect(hello.body).toMatchObject({
      heartbeatMs: LIVE_LIMITS.heartbeatMs,
      reconnectAfterMs: expect.any(Number),
      expiresAt: expect.any(String),
      reauthAt: expect.any(String),
    });
    const body = hello.body as { reconnectAfterMs: number };
    expect(body.reconnectAfterMs).toBeGreaterThanOrEqual(1000);
    expect(body.reconnectAfterMs).toBeLessThanOrEqual(60_000);
    expect(await getPresenceStub(testEnv, principal.userID).list()).toEqual([]);
  });

  it('publishes only after explicit subscribe and removes disconnected instances', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const viewer = await connect(principal, 'viewer');
    await viewer.next('hello');
    const runner = await connect(principal, 'runner');
    const ad = advertisement([newSessionID()]);
    await heartbeat(runner, 'instance-one', ad);
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    expect((await viewer.next('instances')).body).toEqual({
      instances: [
        {
          instanceID: 'instance-one',
          tenant: principal.tenant,
          advertisement: ad,
          online: true,
          lastHeartbeatAt: expect.any(Number),
        },
      ],
    });
    expect(viewer.received.filter(frame => frame.type === 'instances')).toHaveLength(1);
    const removed = viewer.next('instances');
    runner.ws.close(1000, 'Runner finished');
    await runner.closed;
    expect((await removed).body).toEqual({ instances: [] });
  });

  it('sends an instance snapshot only when a heartbeat changes what viewers see', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const runner = await connect(principal, 'runner');
    const viewer = await connect(principal, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    expect((await viewer.next('instances')).body).toEqual({ instances: [] });
    const ad = advertisement([newSessionID()]);
    await heartbeat(runner, 'steady-instance', ad);
    expect((await viewer.next('instances')).body).toMatchObject({
      instances: [expect.objectContaining({ instanceID: 'steady-instance', online: true })],
    });
    await heartbeat(runner, 'steady-instance', ad);
    await heartbeat(runner, 'steady-instance', ad);
    const changed = { ...ad, version: '2.0.1' };
    await heartbeat(runner, 'steady-instance', changed);
    expect((await viewer.next('instances')).body).toMatchObject({
      instances: [expect.objectContaining({ advertisement: changed })],
    });
    expect(viewer.received.filter(frame => frame.type === 'instances')).toHaveLength(3);
  });

  it('rechecks the snapshot budget when an unchanged heartbeat sees another runner go offline', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const count = 8;
    const ids = Array.from({ length: count }, (_, index) => `budget-${index}`);
    const selfID = ids[count - 1]!;
    const connections: Connection[] = [];
    for (let index = 0; index < count; index++) {
      connections.push(await connect(principal, 'runner'));
    }
    const nowAtBudget = Date.now() + 1000;
    const nowAfterStale = nowAtBudget + LIVE_LIMITS.staleMs - 10_000 + 1;
    const sample = advertisement();
    const shape = ids.map((instanceID, index) => ({
      instanceID,
      tenant: principal.tenant,
      advertisement: sample,
      online: true,
      lastHeartbeatAt: index === count - 1 ? nowAtBudget : nowAtBudget - 10_000,
    }));
    const metadata = jsonBytes({ instances: shape }) - count * jsonBytes(sample);
    const budget = LIVE_LIMITS.messageBytes - 512;
    const targetSum = budget - metadata;
    const perRunner = Math.floor(targetSum / count);
    const remaining = targetSum - perRunner * (count - 1);
    const ads = ids.map((_, index) =>
      advertisementOfBytes(index === count - 1 ? remaining : perRunner)
    );
    expect(
      jsonBytes({
        instances: ids.map((instanceID, index) => ({
          instanceID,
          tenant: principal.tenant,
          advertisement: ads[index],
          online: true,
          lastHeartbeatAt: index === count - 1 ? nowAtBudget : nowAtBudget - 10_000,
        })),
      })
    ).toBe(budget);
    for (let index = 0; index < count; index++) {
      await heartbeat(connections[index]!, ids[index]!, ads[index]);
    }
    await runInDurableObject(stub, async (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as {
          instanceID?: string;
          lastHeartbeatAt: number;
          ticket: { exp: number; iat: number };
        };
        const exp = Math.floor(nowAfterStale / 1000) + 60;
        saved.ticket.exp = exp;
        saved.ticket.iat = exp - 120;
        saved.lastHeartbeatAt =
          saved.instanceID === selfID ? nowAtBudget - 5000 : nowAtBudget - 10_000;
        ws.serializeAttachment(saved);
      }
    });
    await reconstruct(stub, async (restored, state) => {
      let runnerSocket: WebSocket | undefined;
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as { instanceID?: string };
        if (saved.instanceID === selfID) runnerSocket = ws;
      }
      if (!runnerSocket) throw new Error('Missing reconstructed budget runner socket');
      const emit = vi.spyOn(restored as unknown as { emit(...args: unknown[]): boolean }, 'emit');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(nowAtBudget);
      try {
        await restored.webSocketMessage(
          runnerSocket,
          JSON.stringify({
            type: 'heartbeat',
            instanceID: selfID,
            advertisement: ads[count - 1],
          })
        );
        clock.mockReturnValue(nowAfterStale);
        await restored.webSocketMessage(
          runnerSocket,
          JSON.stringify({
            type: 'heartbeat',
            instanceID: selfID,
            advertisement: ads[count - 1],
          })
        );
        expect(emit.mock.calls.map(call => call[2])).toEqual(['heartbeat_ack', 'error']);
        expect(emit.mock.calls[1]?.[3]).toEqual({
          code: 'invalid_request',
          message: 'Presence advertisement budget exceeded',
        });
      } finally {
        clock.mockRestore();
        emit.mockRestore();
      }
    });
  });

  it('serves steady-state heartbeats with one connection scan and broadcasts changes', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const runner = await connect(principal, 'runner');
    const viewer = await connect(principal, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await viewer.next('instances');
    const ad = advertisement([newSessionID()]);
    await heartbeat(runner, 'steady-instance', ad);
    await viewer.next('instances');
    await reconstruct(stub, async (restored, state) => {
      let runnerSocket: WebSocket | undefined;
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as { ticket: { role: string } };
        if (saved.ticket.role === 'runner') runnerSocket = ws;
      }
      if (!runnerSocket) throw new Error('Missing reconstructed runner socket');
      const connections = vi.spyOn(
        restored as unknown as { connections(): unknown },
        'connections'
      );
      const broadcast = vi.spyOn(
        restored as unknown as { broadcast(reason: string): void },
        'broadcast'
      );
      try {
        await restored.webSocketMessage(
          runnerSocket,
          JSON.stringify({ type: 'heartbeat', instanceID: 'steady-instance', advertisement: ad })
        );
        expect(connections.mock.calls.length).toBeLessThanOrEqual(2);
        expect(broadcast).not.toHaveBeenCalled();
        const changed = { ...ad, version: '2.0.1' };
        await restored.webSocketMessage(
          runnerSocket,
          JSON.stringify({
            type: 'heartbeat',
            instanceID: 'steady-instance',
            advertisement: changed,
          })
        );
        expect(broadcast).toHaveBeenCalledWith('heartbeat');
      } finally {
        connections.mockRestore();
        broadcast.mockRestore();
      }
    });
    expect((await viewer.next('instances')).body).toMatchObject({
      instances: [
        expect.objectContaining({
          advertisement: expect.objectContaining({ version: '2.0.1' }),
        }),
      ],
    });
  });

  it('does not publish when a subscribed controller disconnects', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const ad = advertisement();
    const runner = await connect(principal, 'runner');
    await heartbeat(runner, 'visible-instance', ad);
    const controller = await connect(principal, 'controller');
    controller.ws.send(JSON.stringify({ type: 'subscribe' }));
    expect((await controller.next('instances')).body).toMatchObject({
      instances: [expect.objectContaining({ instanceID: 'visible-instance' })],
    });
    const viewer = await connect(principal, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await viewer.next('instances');
    const changed = { ...ad, version: '2.0.1' };
    await reconstruct(stub, async (restored, state) => {
      let controllerSocket: WebSocket | undefined;
      let runnerSocket: WebSocket | undefined;
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as { ticket: { role: string } };
        if (saved.ticket.role === 'controller') controllerSocket = ws;
        if (saved.ticket.role === 'runner') runnerSocket = ws;
      }
      if (!controllerSocket || !runnerSocket) throw new Error('Missing presence sockets');
      await restored.webSocketClose(controllerSocket, 1000, 'Controller finished');
      await restored.webSocketMessage(
        runnerSocket,
        JSON.stringify({
          type: 'heartbeat',
          instanceID: 'visible-instance',
          advertisement: changed,
        })
      );
    });
    expect((await viewer.next('instances')).body).toMatchObject({
      instances: [expect.objectContaining({ advertisement: changed })],
    });
    expect(viewer.received.filter(frame => frame.type === 'instances')).toHaveLength(2);
  });

  it('publishes a removal when a server frame fails on a runner transport', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const sessionID = newSessionID();
    const runner = await connect(principal, 'runner');
    await heartbeat(runner, 'failed-transport', advertisement([sessionID]));
    const viewer = await connect(principal, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await viewer.next('instances');
    await runInDurableObject(stub, async (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as { ticket: { role: string } };
        if (saved.ticket.role === 'runner') {
          ws.send = () => {
            throw new Error('Synthetic transport failure');
          };
        }
      }
    });
    await stub.watch({ tenant: principal.tenant, sessionID, watching: true });
    expect((await viewer.next('instances')).body).toEqual({ instances: [] });
    expect(await stub.list()).toEqual([]);
  });

  it('records why each presence broadcast happened', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    await connect(principal, 'runner');
    const ad = advertisement();
    const reasons: string[] = [];
    const writeDataPoint = (point?: {
      blobs?: readonly ((ArrayBuffer | string) | null)[];
    }): void => {
      const blobs = point?.blobs ?? [];
      const reason = blobs[2];
      if (blobs[0] === 'presence_broadcast' && typeof reason === 'string') reasons.push(reason);
    };
    await reconstruct(
      stub,
      async (restored, state) => {
        let runnerSocket: WebSocket | undefined;
        for (const ws of state.getWebSockets()) {
          const saved = ws.deserializeAttachment() as { ticket: { role: string } };
          if (saved.ticket.role === 'runner') runnerSocket = ws;
        }
        if (!runnerSocket) throw new Error('Missing runner socket');
        const frame = (advertisementValue: InstanceAdvertisement) =>
          JSON.stringify({
            type: 'heartbeat',
            instanceID: 'metred-instance',
            advertisement: advertisementValue,
          });
        await restored.webSocketMessage(runnerSocket, frame(ad));
        await restored.webSocketMessage(runnerSocket, frame(ad));
        await restored.webSocketMessage(runnerSocket, frame({ ...ad, version: '2.0.1' }));
        await restored.webSocketMessage(runnerSocket, 'x'.repeat(LIVE_LIMITS.messageBytes + 1));
      },
      { ...testEnv, SESSION_SYNC_METRICS: { writeDataPoint } }
    );
    expect(reasons).toEqual(['heartbeat', 'heartbeat', 'message_too_large']);
  });

  it('completes the close handshake when the runner omits a close code', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const runner = await connect(principal, 'runner');
    await heartbeat(runner, 'code-less-close');
    const viewer = await connect(principal, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await viewer.next('instances');
    runner.ws.close();
    expect((await runner.closed).code).toBe(1000);
    expect((await viewer.next('instances')).body).toEqual({ instances: [] });
    expect(await getPresenceStub(testEnv, principal.userID).list()).toEqual([]);
  });

  it('separates advertisements and watch controls for the same user in different tenants', async () => {
    const userID = `usr-${crypto.randomUUID()}`;
    const a = member(userID, crypto.randomUUID());
    const b = member(userID, crypto.randomUUID());
    const sessionID = newSessionID();
    const runnerA = await connect(a, 'runner');
    const runnerB = await connect(b, 'runner');
    await heartbeat(runnerA, 'same-instance', advertisement([sessionID]));
    await heartbeat(runnerB, 'same-instance', advertisement([sessionID]));
    const viewer = await connect(a, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    const snapshot = (await viewer.next('instances')).body as { instances: { tenant: unknown }[] };
    expect(snapshot.instances).toHaveLength(1);
    expect(snapshot.instances[0].tenant).toEqual(a.tenant);
    const stub = getPresenceStub(testEnv, userID);
    await stub.watch({ tenant: a.tenant, sessionID, watching: true });
    expect((await runnerA.next('watch')).body).toEqual({
      tenant: a.tenant,
      sessionID,
      watching: true,
    });
    await heartbeat(runnerB, 'same-instance', advertisement([sessionID]));
    expect(runnerB.received.filter(frame => frame.type === 'watch')).toEqual([]);
    expect(await stub.list()).toHaveLength(2);
  });

  it('reloads persisted watches and socket advertisements through constructor reconstruction', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const sessionID = newSessionID();
    await stub.watch({ tenant: principal.tenant, sessionID, watching: true });
    const runner = await connect(principal, 'runner');
    const ad = advertisement([sessionID]);
    await heartbeat(runner, 'hibernating-instance', ad);
    expect((await runner.next('watch')).body).toMatchObject({ sessionID, watching: true });
    await reconstruct(stub, async (restored, state) => {
      const [ws] = state.getWebSockets();
      if (!ws) throw new Error('Runner socket missing after reconstruction');
      await restored.webSocketMessage(
        ws,
        JSON.stringify({
          type: 'heartbeat',
          instanceID: 'hibernating-instance',
          advertisement: ad,
        })
      );
      expect(await restored.list()).toEqual([
        expect.objectContaining({ instanceID: 'hibernating-instance', online: true }),
      ]);
      await restored.watch({ tenant: principal.tenant, sessionID, watching: false });
    });
    await runner.next('heartbeat_ack');
    expect((await runner.next('watch')).body).toMatchObject({ sessionID, watching: true });
    expect((await runner.next('watch')).body).toMatchObject({ sessionID, watching: false });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('watches')).toEqual([]);
      expect([...(await state.storage.list())].map(([key]) => key)).toEqual(['watches']);
    });
  });

  it('expires reconstructed stale sockets through the alarm and publishes the offline transition', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const runner = await connect(principal, 'runner');
    await heartbeat(runner, 'stale-instance');
    const viewer = await connect(principal, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await viewer.next('instances');
    await runInDurableObject(stub, async (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as {
          ticket: { role: string };
          lastHeartbeatAt: number;
        };
        if (saved.ticket.role === 'runner') {
          saved.lastHeartbeatAt = Date.now() - LIVE_LIMITS.staleMs - 1;
          ws.serializeAttachment(saved);
        }
      }
      await state.storage.setAlarm(Date.now() + 1);
    });
    await reconstruct(stub, async restored => {
      await restored.alarm();
    });
    expect((await runner.closed).code).toBe(4000);
    expect((await viewer.next('instances')).body).toEqual({ instances: [] });
    expect(viewer.received.filter(frame => frame.type === 'instances')).toHaveLength(2);
    expect(await stub.list()).toEqual([]);
  });

  it('closes sockets when their ticket expires even if the heartbeat was fresh', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const runner = await connect(principal, 'runner');
    await heartbeat(runner, 'expired-instance');
    await runInDurableObject(stub, async (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as { ticket: { exp: number; iat: number } };
        saved.ticket.exp = Math.floor(Date.now() / 1000) - 1;
        saved.ticket.iat = saved.ticket.exp - 120;
        ws.serializeAttachment(saved);
      }
      await state.storage.setAlarm(Date.now() + 1);
    });
    await reconstruct(stub, async restored => {
      await restored.alarm();
    });
    expect((await runner.closed).code).toBe(4001);
    expect(await stub.list()).toEqual([]);
  });

  it('rejects reconstructed sockets whose ticket exceeds the canonical lifetime', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const viewer = await connect(principal, 'viewer');
    const closed = viewer.closed;
    await runInDurableObject(stub, async (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as { ticket: { exp: number; iat: number } };
        saved.ticket.iat = saved.ticket.exp - 121;
        ws.serializeAttachment(saved);
      }
    });
    await reconstruct(stub, async () => {});
    expect((await closed).code).toBe(1008);
  });

  it('reauthorizes without losing subscriptions or changing socket identity', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const viewer = await connect(principal, 'viewer');
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    await viewer.next('instances');
    viewer.ws.send(JSON.stringify({ type: 'reauth', ticket: await ticket(principal, 'viewer') }));
    expect((await viewer.next('reauthorized')).body).toMatchObject({
      expiresAt: expect.any(String),
      reauthAt: expect.any(String),
    });
    const runner = await connect(principal, 'runner');
    await heartbeat(runner, 'after-reauth');
    expect((await viewer.next('instances')).body).toMatchObject({
      instances: [expect.objectContaining({ instanceID: 'after-reauth' })],
    });
    viewer.ws.send(JSON.stringify({ type: 'reauth', ticket: await ticket(principal, 'runner') }));
    expect((await viewer.closed).code).toBe(4001);
  });

  it('keeps an instance advertised when its heartbeat completes during renewal', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const runner = await connect(principal, 'runner');
    await runner.next('hello');
    const renewed = await ticket(principal, 'runner');
    const secret = sessionSyncTestSecrets.SESSION_SYNC_SECRET;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    await reconstruct(
      getPresenceStub(testEnv, principal.userID),
      async (restored, state) => {
        const [socket] = state.getWebSockets();
        if (!socket) throw new Error('Missing accepted runner socket');
        const reauth = restored.webSocketMessage(
          socket,
          JSON.stringify({ type: 'reauth', ticket: renewed })
        );
        await entered.promise;
        try {
          await restored.webSocketMessage(
            socket,
            JSON.stringify({
              type: 'heartbeat',
              instanceID: 'during-renewal',
              advertisement: advertisement(),
            })
          );
        } finally {
          release.resolve(secret);
          await reauth;
        }
        await expect(restored.list()).resolves.toMatchObject([
          { instanceID: 'during-renewal', online: true },
        ]);
      },
      {
        ...testEnv,
        SESSION_SYNC_LOCAL_SECRET_BINDINGS: 'true',
        SESSION_SYNC_SECRET: {
          get() {
            entered.resolve();
            return release.promise;
          },
        },
      }
    );
    expect(await runner.next('reauthorized')).toMatchObject({ type: 'reauthorized' });
  });

  it('rejects reauthorization into a different tenant for the same user', async () => {
    const userID = `usr-${crypto.randomUUID()}`;
    const a = member(userID, crypto.randomUUID());
    const b = member(userID, crypto.randomUUID());
    const runner = await connect(a, 'runner');
    runner.ws.send(JSON.stringify({ type: 'reauth', ticket: await ticket(b, 'runner') }));
    expect((await runner.closed).code).toBe(4001);
  });

  it('rejects malformed advertisements and viewer attempts to advertise', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const runner = await connect(principal, 'runner');
    runner.ws.send(
      JSON.stringify({
        type: 'heartbeat',
        instanceID: 'invalid',
        advertisement: { ...advertisement(), sessions: ['not-a-session'] },
      })
    );
    expect((await runner.next('error')).body).toMatchObject({ code: 'invalid_request' });
    expect(await getPresenceStub(testEnv, principal.userID).list()).toEqual([]);
    const viewer = await connect(principal, 'viewer');
    viewer.ws.send(
      JSON.stringify({ type: 'heartbeat', instanceID: 'forbidden', advertisement: advertisement() })
    );
    expect((await viewer.next('error')).body).toMatchObject({ code: 'forbidden' });
  });

  it('bounds frames and attachment metadata without accepting an oversized advertisement', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const runner = await connect(principal, 'runner');
    runner.ws.send(
      JSON.stringify({
        type: 'heartbeat',
        instanceID: 'too-big',
        advertisement: {
          ...advertisement(),
          sessions: Array.from({ length: 100 }, (_, index) => `ses${index}${'x'.repeat(220)}`),
        },
      })
    );
    expect((await runner.next('error')).body).toMatchObject({ code: 'invalid_request' });
    expect(await getPresenceStub(testEnv, principal.userID).list()).toEqual([]);
    runner.ws.send('x'.repeat(LIVE_LIMITS.messageBytes + 1));
    expect((await runner.closed).code).toBe(1009);
  });

  it('replaces an old process socket on reconnect and keeps process identity stable', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const first = await connect(principal, 'runner');
    const second = await connect(principal, 'runner');
    await heartbeat(first, 'stable-instance');
    await heartbeat(second, 'stable-instance');
    expect((await first.closed).code).toBe(4009);
    second.ws.send(
      JSON.stringify({
        type: 'heartbeat',
        instanceID: 'changed-instance',
        advertisement: advertisement(),
      })
    );
    expect((await second.next('error')).body).toMatchObject({ code: 'invalid_request' });
    expect(await getPresenceStub(testEnv, principal.userID).list()).toHaveLength(1);
  });

  it('allows replacement at thirty-two instances and bounds provisional runner sockets', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const active: Connection[] = [];
    for (let index = 0; index < 32; index++) {
      const runner = await connect(principal, 'runner');
      await heartbeat(runner, `instance-${index}`);
      active.push(runner);
    }
    const first = active[0];
    if (!first) throw new Error('Missing original runner');
    const replacement = await connect(principal, 'runner');
    await heartbeat(replacement, 'instance-0');
    expect((await first.closed).code).toBe(4009);
    expect(await stub.list()).toHaveLength(32);
    const extra = await connect(principal, 'runner');
    extra.ws.send(
      JSON.stringify({
        type: 'heartbeat',
        instanceID: 'instance-33',
        advertisement: advertisement(),
      })
    );
    expect((await extra.closed).code).toBe(1013);
    expect(await stub.list()).toHaveLength(32);
    for (let index = 0; index < 8; index++) await connect(principal, 'runner');
    const token = await ticket(principal, 'runner');
    const response = await SELF.fetch('https://session-sync.test/v1/presence', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).not.toBeNull();
  }, 30_000);

  it('isolates provisional runner sockets per tenant for the same user', async () => {
    const userID = `usr-${crypto.randomUUID()}`;
    const a = member(userID, crypto.randomUUID());
    const b = personal(userID);
    for (let index = 0; index < 8; index++) await connect(a, 'runner');
    const tokenA = await ticket(a, 'runner');
    const rejected = await SELF.fetch('https://session-sync.test/v1/presence', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${tokenA}` },
    });
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get('retry-after')).not.toBeNull();
    await connect(b, 'runner');
  }, 30_000);

  it('isolates advertised instances per tenant for the same user', async () => {
    const userID = `usr-${crypto.randomUUID()}`;
    const a = member(userID, crypto.randomUUID());
    const b = personal(userID);
    for (let index = 0; index < 32; index++) {
      const runner = await connect(a, 'runner');
      await heartbeat(runner, `instance-${index}`);
    }
    const extraA = await connect(a, 'runner');
    extraA.ws.send(
      JSON.stringify({
        type: 'heartbeat',
        instanceID: 'instance-33',
        advertisement: advertisement(),
      })
    );
    expect((await extraA.closed).code).toBe(1013);
    const runnerB = await connect(b, 'runner');
    await heartbeat(runnerB, 'instance-b');
    expect(await getPresenceStub(testEnv, userID).list()).toHaveLength(33);
  }, 30_000);

  it('isolates viewer and controller sockets per tenant for the same user', async () => {
    const userID = `usr-${crypto.randomUUID()}`;
    const a = member(userID, crypto.randomUUID());
    const b = personal(userID);
    for (let index = 0; index < 100; index++)
      await connect(a, index % 2 === 0 ? 'viewer' : 'controller');
    const tokenA = await ticket(a, 'viewer');
    const rejected = await SELF.fetch('https://session-sync.test/v1/presence', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${tokenA}` },
    });
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get('retry-after')).not.toBeNull();
    await connect(b, 'viewer');
    await connect(b, 'controller');
  }, 60_000);

  it('stores large advertisements in SQLite and avoids unchanged heartbeat writes after reconstruction', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const runner = await connect(principal, 'runner');
    const sessions = Array.from(
      { length: 70 },
      (_, index) => `ses${String(index).padStart(27, '0')}`
    );
    const ad = advertisement(sessions);
    await heartbeat(runner, 'large-instance', ad);
    expect(await stub.list()).toEqual([expect.objectContaining({ advertisement: ad })]);
    await reconstruct(stub, async (restored, state) => {
      const [ws] = state.getWebSockets();
      if (!ws) throw new Error('Missing reconstructed runner socket');
      const saved = ws.deserializeAttachment() as Record<string, unknown>;
      expect(saved).not.toHaveProperty('advertisement');
      expect(new TextEncoder().encode(JSON.stringify(saved)).byteLength).toBeLessThan(2048);
      const db = drizzle(state.storage, { logger: false });
      const rows = db.select().from(presenceAdvertisements).all();
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0].advertisement)).toEqual(ad);
      const queries = vi.spyOn(state.storage.sql, 'exec');
      const attachmentReads = vi.spyOn(ws, 'deserializeAttachment');
      try {
        await restored.webSocketMessage(
          ws,
          JSON.stringify({
            type: 'heartbeat',
            instanceID: 'large-instance',
            advertisement: ad,
          })
        );
        expect(
          queries.mock.calls.filter(([query]) =>
            ['insert', 'update', 'delete'].includes(query.trimStart().slice(0, 6).toLowerCase())
          )
        ).toEqual([]);
        expect(await restored.list()).toEqual([expect.objectContaining({ advertisement: ad })]);
        expect(attachmentReads).not.toHaveBeenCalled();
      } finally {
        queries.mockRestore();
        attachmentReads.mockRestore();
      }
    });
    await runner.next('heartbeat_ack');
  });

  it.each(['not JSON', JSON.stringify({ sessions: 42 })])(
    'deletes a corrupt advertisement on reconstruction and accepts a replacement heartbeat: %s',
    async encoded => {
      const principal = personal(`usr-${crypto.randomUUID()}`);
      const stub = getPresenceStub(testEnv, principal.userID);
      const runner = await connect(principal, 'runner');
      const ad = advertisement([newSessionID()]);
      await heartbeat(runner, 'corrupt-instance', ad);
      await runInDurableObject(stub, (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        db.update(presenceAdvertisements)
          .set({ advertisement: encoded })
          .where(isNotNull(presenceAdvertisements.connection_id))
          .run();
      });
      await reconstruct(stub, async (restored, state) => {
        const db = drizzle(state.storage, { logger: false });
        expect(db.select().from(presenceAdvertisements).all()).toEqual([]);
        expect(await restored.list()).toEqual([]);
        const [ws] = state.getWebSockets();
        if (!ws) throw new Error('Missing runner after corrupt advertisement recovery');
        await restored.webSocketMessage(
          ws,
          JSON.stringify({
            type: 'heartbeat',
            instanceID: 'corrupt-instance',
            advertisement: ad,
          })
        );
        expect(await restored.list()).toEqual([expect.objectContaining({ advertisement: ad })]);
        expect(db.select().from(presenceAdvertisements).all()).toHaveLength(1);
      });
      await runner.next('heartbeat_ack');
    }
  );

  it('expires orphaned watch leases and sends an explicit stop signal', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const sessionID = newSessionID();
    await stub.watch({ tenant: principal.tenant, sessionID, watching: true });
    const runner = await connect(principal, 'runner');
    await heartbeat(runner, 'watched-instance', advertisement([sessionID]));
    await runner.next('watch');
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('watches', [
        { tenant: principal.tenant, sessionID, expiresAt: Date.now() - 1 },
      ]);
    });
    await reconstruct(stub, async restored => {
      await restored.alarm();
    });
    expect((await runner.next('watch')).body).toEqual({
      tenant: principal.tenant,
      sessionID,
      watching: false,
    });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get('watches')).toEqual([]);
    });
  });

  it('enforces role rates across reconstructed socket state', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const viewer = await connect(principal, 'viewer');
    await runInDurableObject(stub, (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as { rateAt: number; rateCount: number };
        saved.rateAt = Date.now();
        saved.rateCount = LIVE_LIMITS.rates.viewer;
        ws.serializeAttachment(saved);
      }
    });
    await reconstruct(stub, async (restored, state) => {
      const [ws] = state.getWebSockets();
      if (!ws) throw new Error('Viewer socket missing after reconstruction');
      await restored.webSocketMessage(ws, JSON.stringify({ type: 'subscribe' }));
    });
    expect((await viewer.closed).code).toBe(1008);
  });
});

describe('live instance commands', () => {
  it('addresses a headless host before any session exists and returns only to its originating controller', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const other = await connect(principal, 'controller');
    controller.ws.send(JSON.stringify({ type: 'subscribe' }));
    expect((await controller.next('instances')).body).toMatchObject({
      instances: [
        expect.objectContaining({
          instanceID,
          advertisement: expect.objectContaining({ sessions: [] }),
        }),
      ],
    });
    const payload = { directory: '.', arbitrary: ['opaque', { model: null }] };
    const command = instanceCommand(instanceID, 'create_session', payload);
    controller.ws.send(JSON.stringify(command));
    const forwarded = await runner.next('create_session');
    expect(forwarded).toMatchObject({
      v: 1,
      channel: 'commands',
      from: principal.userID,
      at: expect.any(Number),
      seq: expect.any(Number),
      type: 'create_session',
      body: { commandID: command.commandID, instanceID, payload },
    });
    expect((await controller.next('command_status')).body).toEqual({
      commandID: command.commandID,
      instanceID,
      status: 'delivered',
    });
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const rows = db.select().from(presenceCommandRoutes).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        command_id: command.commandID,
        controller_connection_id: expect.any(String),
        runner_connection_id: expect.any(String),
        tenant_type: principal.tenant.type,
        tenant_id: principal.tenant.id,
        instance_id: instanceID,
        expires_at: expect.any(Number),
      });
      expect(JSON.stringify(rows)).not.toContain('arbitrary');
    });
    const outcome = { sessionID: newSessionID(), safe: { opaque: true } };
    runner.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID, body: outcome }));
    expect((await controller.next('reply')).body).toEqual({
      commandID: command.commandID,
      instanceID,
      payload: outcome,
    });
    expect(other.received.filter(frame => frame.type === 'reply')).toEqual([]);
    await runInDurableObject(stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(presenceCommandRoutes).all()).toEqual([]);
    });
  });

  it('defaults omitted command and reply bodies to null and rejects sender-stamp forgery', async () => {
    const { runner, controller, instanceID } = await headlessHost();
    const command = {
      channel: 'commands',
      type: 'list_models',
      commandID: crypto.randomUUID(),
      instanceID,
    };
    controller.ws.send(JSON.stringify({ ...command, from: 'forged', seq: 17, at: 0 }));
    expect((await controller.next('error')).body).toMatchObject({ code: 'invalid_request' });
    controller.ws.send(JSON.stringify(command));
    expect((await runner.next('list_models')).body).toEqual({
      commandID: command.commandID,
      instanceID,
      payload: null,
    });
    await controller.next('command_status');
    runner.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID }));
    expect((await controller.next('reply')).body).toEqual({
      commandID: command.commandID,
      instanceID,
      payload: null,
    });
  });

  it('does not expose a live instance in another tenant and rejects viewer commands', async () => {
    const userID = `usr-${crypto.randomUUID()}`;
    const a = member(userID, crypto.randomUUID());
    const b = member(userID, crypto.randomUUID());
    const { stub, runner, instanceID } = await headlessHost(a);
    const controllerB = await connect(b, 'controller');
    const command = instanceCommand(instanceID);
    controllerB.ws.send(JSON.stringify(command));
    expect((await controllerB.next('error')).body).toMatchObject({ code: 'instance_offline' });
    const response = await commandResult(
      stub.command({ ticket: await ticket(b, 'controller'), command })
    );
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'instance_offline' } });
    const viewer = await connect(a, 'viewer');
    viewer.ws.send(JSON.stringify(command));
    expect((await viewer.next('error')).body).toMatchObject({ code: 'forbidden' });
    expect(
      (await commandResult(stub.command({ ticket: await ticket(a, 'viewer'), command }))).status
    ).toBe(403);
    expect(runner.received.filter(frame => frame.channel === 'commands')).toEqual([]);
  });

  it('rejects offline and merely connected unadvertised runners without creating a mailbox', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    const stub = getPresenceStub(testEnv, principal.userID);
    const token = await ticket(principal, 'controller');
    const command = instanceCommand('not-advertised');
    expect((await commandResult(stub.command({ ticket: token, command }))).status).toBe(409);
    await connect(principal, 'runner');
    expect((await commandResult(stub.command({ ticket: token, command }))).status).toBe(409);
    await runInDurableObject(stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(presenceCommandRoutes).all()).toEqual([]);
    });
  });

  it('schedules rate cleanup after offline HTTP rejection even with no sockets', async () => {
    await withFrozenNow(async now => {
      const principal = personal(`usr-${crypto.randomUUID()}`);
      const stub = getPresenceStub(testEnv, principal.userID);
      const response = await commandResult(
        stub.command({
          ticket: await ticket(principal, 'controller'),
          command: instanceCommand('offline-host'),
        })
      );
      expect(response.status).toBe(409);
      await runInDurableObject(stub, async (_instance, state) => {
        expect(state.getWebSockets()).toEqual([]);
        const db = drizzle(state.storage);
        const rate = db.select().from(presenceCommandRates).get();
        if (!rate) throw new Error('Missing rejected-command rate metadata');
        expect(await state.storage.getAlarm()).toBe((rate.window + 1) * 60_000);
        db.update(presenceCommandRates)
          .set({ window: Math.floor(now / 60_000) - 1 })
          .where(eq(presenceCommandRates.key, rate.key))
          .run();
      });
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      await runInDurableObject(stub, async (_instance, state) => {
        expect(drizzle(state.storage).select().from(presenceCommandRates).all()).toEqual([]);
        expect(await state.storage.getAlarm()).toBeNull();
      });
    });
  });

  it('binds replies to the exact target runner connection and rejects duplicate pending command IDs', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const impostor = await connect(principal, 'runner');
    await heartbeat(impostor, 'other-host');
    const command = instanceCommand(instanceID);
    controller.ws.send(JSON.stringify(command));
    await runner.next('create_session');
    await controller.next('command_status');
    controller.ws.send(JSON.stringify(command));
    expect((await controller.next('error')).body).toMatchObject({ code: 'command_conflict' });
    const conflict = await commandResult(
      stub.command({ ticket: await ticket(principal, 'controller'), command })
    );
    expect(conflict.status).toBe(409);
    impostor.ws.send(
      JSON.stringify({ type: 'reply', commandID: command.commandID, body: 'spoofed' })
    );
    expect((await impostor.next('error')).body).toMatchObject({ code: 'command_not_found' });
    expect(controller.received.filter(frame => frame.type === 'reply')).toEqual([]);
    runner.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID, body: 'real' }));
    expect((await controller.next('reply')).body).toMatchObject({ payload: 'real' });
  });

  it('recovers socket reply routing from SQLite and hibernation attachments', async () => {
    const { stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'list_agents');
    controller.ws.send(JSON.stringify(command));
    await runner.next('list_agents');
    await controller.next('command_status');
    await reconstruct(stub, async (restored, state) => {
      const ws = state.getWebSockets().find(socket => {
        const saved = socket.deserializeAttachment() as { ticket: { role: string } };
        return saved.ticket.role === 'runner';
      });
      if (!ws) throw new Error('Missing target runner after reconstruction');
      await restored.webSocketMessage(
        ws,
        JSON.stringify({
          type: 'reply',
          commandID: command.commandID,
          body: { agents: ['opaque'] },
        })
      );
      expect(drizzle(state.storage).select().from(presenceCommandRoutes).all()).toEqual([]);
    });
    expect((await controller.next('reply')).body).toEqual({
      commandID: command.commandID,
      instanceID,
      payload: { agents: ['opaque'] },
    });
  });

  it.each([
    { metadata: 'corrupt', closeCode: 1008 },
    { metadata: 'closed', closeCode: 1000 },
  ])(
    'closes $metadata native sockets on reconstruction and prunes their routing state',
    async ({ metadata, closeCode }) => {
      const { principal, stub, runner, controller, instanceID } = await headlessHost();
      const command = instanceCommand(instanceID, 'list_agents');
      controller.ws.send(JSON.stringify(command));
      await runner.next('list_agents');
      await controller.next('command_status');
      await runInDurableObject(stub, (_instance, state) => {
        for (const ws of state.getWebSockets()) {
          const saved = ws.deserializeAttachment() as { ticket: { role: string }; closed: boolean };
          if (saved.ticket.role === 'runner') {
            ws.serializeAttachment(
              metadata === 'closed' ? { ...saved, closed: true } : { corrupt: true }
            );
          }
        }
      });
      await reconstruct(stub, async (restored, state) => {
        const db = drizzle(state.storage);
        expect(db.select().from(presenceAdvertisements).all()).toEqual([]);
        expect(db.select().from(presenceCommandRoutes).all()).toEqual([]);
        expect(await restored.list()).toEqual([]);
      });
      expect((await runner.closed).code).toBe(closeCode);
      expect((await controller.next('command_status')).body).toEqual({
        commandID: command.commandID,
        instanceID,
        status: 'unknown',
      });
      await runInDurableObject(stub, (_instance, state) => {
        expect(state.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN)).toHaveLength(
          1
        );
      });
      const replacement = await connect(principal, 'runner');
      await heartbeat(replacement, instanceID);
      await runInDurableObject(stub, (_instance, state) => {
        expect(state.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN)).toHaveLength(
          2
        );
      });
    }
  );

  it('returns an HTTP reply through the real instance-addressed Worker route', async () => {
    const { principal, runner, instanceID } = await headlessHost();
    const commandID = crypto.randomUUID();
    const pending = client(principal).send(
      'POST',
      `/v1/presence/instances/${instanceID}/commands`,
      {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'list_directories', commandID, body: { path: '.' } }),
      }
    );
    expect((await runner.next('list_directories')).body).toEqual({
      commandID,
      instanceID,
      payload: { path: '.' },
    });
    const directories = { directories: ['src', 'test'], opaque: true };
    runner.ws.send(JSON.stringify({ type: 'reply', commandID, body: directories }));
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      commandID,
      instanceID,
      status: 'replied',
      body: directories,
    });
  });

  it('returns HTTP unknown at the ten-second routing deadline and rejects late replies', async () => {
    const { principal, stub, runner, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'list_directories');
    const startedAt = Date.now();
    const pending = commandResult(
      stub.command({ ticket: await ticket(principal, 'controller'), command })
    );
    await runner.next('list_directories');
    await runInDurableObject(stub, async (instance: SessionPresenceDO, state) => {
      const db = drizzle(state.storage);
      const route = db
        .select()
        .from(presenceCommandRoutes)
        .where(eq(presenceCommandRoutes.command_id, command.commandID))
        .get();
      if (!route) throw new Error('Missing live HTTP route');
      expect(route.expires_at).toBeGreaterThanOrEqual(startedAt + 10_000);
      expect(route.expires_at).toBeLessThanOrEqual(Date.now() + 10_000);
      // Advance the persisted deadline, then run the real alarm handler rather than sleeping.
      db.update(presenceCommandRoutes)
        .set({ expires_at: Date.now() - 1 })
        .where(eq(presenceCommandRoutes.command_id, command.commandID))
        .run();
      await instance.alarm();
    });
    const response = await pending;
    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      commandID: command.commandID,
      instanceID,
      status: 'unknown',
    });
    runner.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID, body: 'late' }));
    expect((await runner.next('error')).body).toMatchObject({ code: 'command_not_found' });
  });

  it('shares the persistent per-principal tenant command budget across sockets and HTTP', async () => {
    await withFrozenNow(async now => {
      const { principal, stub, runner, controller, instanceID } = await headlessHost();
      const token = await ticket(principal, 'controller');
      const key = JSON.stringify([principal.userID, principal.tenant.type, principal.tenant.id]);
      await runInDurableObject(stub, (_instance, state) => {
        drizzle(state.storage)
          .insert(presenceCommandRates)
          .values({
            key,
            window: Math.floor(now / 60_000),
            count: 118,
          })
          .run();
      });
      const socketCommand = instanceCommand(instanceID, 'list_agents');
      controller.ws.send(JSON.stringify(socketCommand));
      await runner.next('list_agents');
      await controller.next('command_status');
      runner.ws.send(JSON.stringify({ type: 'reply', commandID: socketCommand.commandID }));
      await controller.next('reply');
      const httpCommand = instanceCommand(instanceID, 'list_models');
      const pending = commandResult(stub.command({ ticket: token, command: httpCommand }));
      await runner.next('list_models');
      runner.ws.send(JSON.stringify({ type: 'reply', commandID: httpCommand.commandID }));
      expect((await pending).status).toBe(200);
      const denied = await commandResult(
        stub.command({ ticket: token, command: instanceCommand(instanceID) })
      );
      expect(denied.status).toBe(429);
      expect(Number(denied.headers.get('retry-after'))).toBeGreaterThan(0);
      const reconnected = await connect(principal, 'controller');
      reconnected.ws.send(JSON.stringify(instanceCommand(instanceID)));
      expect((await reconnected.next('error')).body).toMatchObject({ code: 'rate_limit_exceeded' });
      await runInDurableObject(stub, (_instance, state) => {
        expect(
          drizzle(state.storage)
            .select()
            .from(presenceCommandRates)
            .where(eq(presenceCommandRates.key, key))
            .get()?.count
        ).toBe(120);
      });
    });
  });

  it('counts command frames toward the socket abuse limit even when persistent admission rejects them', async () => {
    const { principal, stub, controller, instanceID } = await headlessHost();
    await runInDurableObject(stub, (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as {
          ticket: { role: string };
          rateAt: number;
          rateCount: number;
        };
        if (saved.ticket.role === 'controller') {
          saved.rateAt = Date.now();
          saved.rateCount = LIVE_LIMITS.rates.controller - 1;
          ws.serializeAttachment(saved);
        }
      }
    });
    await reconstruct(stub, async (restored, state) => {
      const ws = state.getWebSockets().find(socket => {
        const saved = socket.deserializeAttachment() as { ticket: { role: string } };
        return saved.ticket.role === 'controller';
      });
      if (!ws) throw new Error('Missing abusive controller socket');
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        drizzle(state.storage)
          .insert(presenceCommandRates)
          .values({
            key: JSON.stringify([principal.userID, principal.tenant.type, principal.tenant.id]),
            window: Math.floor(now / 60_000),
            count: LIVE_LIMITS.rates.controller,
          })
          .run();
        await restored.webSocketMessage(ws, JSON.stringify(instanceCommand(instanceID)));
        await restored.webSocketMessage(ws, JSON.stringify(instanceCommand(instanceID)));
      } finally {
        clock.mockRestore();
      }
    });
    expect((await controller.next('error')).body).toMatchObject({ code: 'rate_limit_exceeded' });
    expect((await controller.closed).code).toBe(1008);
  });

  it('reports an unknown command status when the runner handoff transport throws', async () => {
    const { stub, runner, controller, instanceID } = await headlessHost();
    await reconstruct(stub, async (restored, state) => {
      let runnerSocket: WebSocket | undefined;
      let controllerSocket: WebSocket | undefined;
      for (const socket of state.getWebSockets()) {
        const saved = socket.deserializeAttachment() as { ticket: { role: string } };
        if (saved.ticket.role === 'runner') runnerSocket = socket;
        if (saved.ticket.role === 'controller') controllerSocket = socket;
      }
      if (!runnerSocket || !controllerSocket) throw new Error('Missing handoff sockets');
      const transport = vi.spyOn(runnerSocket, 'send').mockImplementation(() => {
        throw new Error('Injected unavailable runner transport');
      });
      try {
        await restored.webSocketMessage(
          controllerSocket,
          JSON.stringify(instanceCommand(instanceID))
        );
      } finally {
        transport.mockRestore();
      }
      expect(drizzle(state.storage).select().from(presenceCommandRoutes).all()).toEqual([]);
    });
    expect((await controller.next('command_status')).body).toMatchObject({
      status: 'unknown',
    });
    expect(controller.received.filter(frame => frame.type === 'error')).toEqual([]);
    expect((await runner.closed).code).toBe(1011);
  });

  it('keeps controller rate budgets separate between tenants', async () => {
    await withFrozenNow(async now => {
      const userID = `usr-${crypto.randomUUID()}`;
      const a = member(userID, crypto.randomUUID());
      const b = member(userID, crypto.randomUUID());
      const { stub, runner, controller, instanceID } = await headlessHost(b);
      await runInDurableObject(stub, (_instance, state) => {
        drizzle(state.storage)
          .insert(presenceCommandRates)
          .values({
            key: JSON.stringify([a.userID, a.tenant.type, a.tenant.id]),
            window: Math.floor(now / 60_000),
            count: 120,
          })
          .run();
      });
      expect(
        (
          await commandResult(
            stub.command({
              ticket: await ticket(a, 'controller'),
              command: instanceCommand(instanceID),
            })
          )
        ).status
      ).toBe(429);
      const command = instanceCommand(instanceID);
      controller.ws.send(JSON.stringify(command));
      await runner.next('create_session');
      await controller.next('command_status');
      runner.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID }));
      await controller.next('reply');
    });
  });

  it('bounds the forwarded command and reply envelopes, not just incoming payloads', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'list_models', '');
    const overhead = new TextEncoder().encode(JSON.stringify(command)).byteLength;
    command.body = 'x'.repeat(LIVE_LIMITS.messageBytes - overhead);
    expect(
      (
        await commandResult(
          stub.command({ ticket: await ticket(principal, 'controller'), command })
        )
      ).status
    ).toBe(413);
    controller.ws.send(JSON.stringify(command));
    expect((await controller.next('error')).body).toMatchObject({ code: 'message_too_large' });
    const small = instanceCommand(instanceID, 'list_models');
    controller.ws.send(JSON.stringify(small));
    await runner.next('list_models');
    await controller.next('command_status');
    const reply = { type: 'reply', commandID: small.commandID, body: '' };
    const replyOverhead = new TextEncoder().encode(JSON.stringify(reply)).byteLength;
    reply.body = 'x'.repeat(LIVE_LIMITS.messageBytes - replyOverhead);
    runner.ws.send(JSON.stringify(reply));
    expect((await runner.next('error')).body).toMatchObject({ code: 'message_too_large' });
    runner.ws.send(JSON.stringify({ type: 'reply', commandID: small.commandID, body: 'small' }));
    expect((await controller.next('reply')).body).toMatchObject({ payload: 'small' });
  });

  it('bounds outstanding routing metadata to one thousand entries', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    await runInDurableObject(stub, (_instance, state) => {
      let runnerID: string | undefined;
      let controllerID: string | undefined;
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as {
          connectionID: string;
          ticket: { role: string };
        };
        if (saved.ticket.role === 'runner') runnerID = saved.connectionID;
        if (saved.ticket.role === 'controller') controllerID = saved.connectionID;
      }
      if (!runnerID || !controllerID) throw new Error('Missing live routing identities');
      const row = {
        runner_connection_id: runnerID,
        controller_connection_id: controllerID,
        tenant_type: principal.tenant.type,
        tenant_id: principal.tenant.id,
        instance_id: instanceID,
        expires_at: Date.now() + 10_000,
      };
      const db = drizzle(state.storage);
      state.storage.transactionSync(() => {
        for (let index = 0; index < 1_000; index++) {
          db.insert(presenceCommandRoutes)
            .values({ ...row, command_id: `pending-${index}` })
            .run();
        }
      });
    });
    const response = await commandResult(
      stub.command({
        ticket: await ticket(principal, 'controller'),
        command: instanceCommand(instanceID),
      })
    );
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ error: { code: 'service_overloaded' } });
    expect(runner.received.filter(frame => frame.channel === 'commands')).toEqual([]);
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .delete(presenceCommandRoutes)
        .where(isNotNull(presenceCommandRoutes.command_id))
        .run();
    });
    expect(controller.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('does not replay pending commands to a replacement runner or accept its stale replies', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID);
    controller.ws.send(JSON.stringify(command));
    await runner.next('create_session');
    await controller.next('command_status');
    const replacement = await connect(principal, 'runner');
    await heartbeat(replacement, instanceID);
    expect((await runner.closed).code).toBe(4009);
    expect((await controller.next('command_status')).body).toEqual({
      commandID: command.commandID,
      instanceID,
      status: 'unknown',
    });
    expect(replacement.received.filter(frame => frame.channel === 'commands')).toEqual([]);
    replacement.ws.send(
      JSON.stringify({ type: 'reply', commandID: command.commandID, body: 'stale' })
    );
    expect((await replacement.next('error')).body).toMatchObject({ code: 'command_not_found' });
    await runInDurableObject(stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(presenceCommandRoutes).all()).toEqual([]);
    });
  });

  it('resolves HTTP unknown immediately when its target disconnects and drops disconnected controller routes', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const httpCommand = instanceCommand(instanceID, 'list_directories');
    const pending = commandResult(
      stub.command({
        ticket: await ticket(principal, 'controller'),
        command: httpCommand,
      })
    );
    await runner.next('list_directories');
    runner.ws.close(1000, 'Host exiting');
    await runner.closed;
    const response = await pending;
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      commandID: httpCommand.commandID,
      status: 'unknown',
    });
    const replacement = await connect(principal, 'runner');
    await heartbeat(replacement, instanceID);
    const command = instanceCommand(instanceID);
    controller.ws.send(JSON.stringify(command));
    await replacement.next('create_session');
    await controller.next('command_status');
    controller.ws.close(1000, 'Controller exiting');
    await controller.closed;
    replacement.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID }));
    expect((await replacement.next('error')).body).toMatchObject({ code: 'command_not_found' });
  });

  it('bulk-expires command routes, resolves HTTP waiters, and leaves live routes intact', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const expiredSocketCommands = Array.from({ length: 32 }, () =>
      instanceCommand(instanceID, 'expire_me')
    );
    for (const command of expiredSocketCommands) {
      controller.ws.send(JSON.stringify(command));
      await runner.next('expire_me');
      await controller.next('command_status');
    }
    const httpCommand = instanceCommand(instanceID, 'expire_http');
    const pending = commandResult(
      stub.command({ ticket: await ticket(principal, 'controller'), command: httpCommand })
    );
    await runner.next('expire_http');
    const liveCommand = instanceCommand(instanceID, 'keep_alive');
    controller.ws.send(JSON.stringify(liveCommand));
    await runner.next('keep_alive');
    await controller.next('command_status');

    await runInDurableObject(stub, async (instance: SessionPresenceDO, state) => {
      const db = drizzle(state.storage, { logger: false });
      db.update(presenceCommandRoutes)
        .set({ expires_at: Date.now() - 1 })
        .where(
          inArray(presenceCommandRoutes.command_id, [
            ...expiredSocketCommands.map(command => command.commandID),
            httpCommand.commandID,
          ])
        )
        .run();
      const exec = vi.spyOn(state.storage.sql, 'exec');
      try {
        await instance.alarm();
        const routeQueries = exec.mock.calls
          .map(([statement]) => String(statement))
          .filter(statement => statement.includes('presence_command_routes'));
        expect(routeQueries.length).toBeGreaterThan(0);
        expect(routeQueries.length).toBeLessThanOrEqual(4);
      } finally {
        exec.mockRestore();
      }
      expect(db.select().from(presenceCommandRoutes).all()).toEqual([
        expect.objectContaining({ command_id: liveCommand.commandID }),
      ]);
    });

    const response = await pending;
    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      commandID: httpCommand.commandID,
      instanceID,
      status: 'unknown',
    });
    const unknowns: string[] = [];
    for (let index = 0; index < expiredSocketCommands.length; index++) {
      const frame = await controller.next('command_status');
      expect(frame.body).toMatchObject({ instanceID, status: 'unknown' });
      unknowns.push((frame.body as { commandID: string }).commandID);
    }
    expect(new Set(unknowns)).toEqual(
      new Set(expiredSocketCommands.map(command => command.commandID))
    );
  });

  it('bulk-deletes routes orphaned before DO wake with bounded SQL queries', async () => {
    const { stub, runner, controller, instanceID } = await headlessHost();
    const commands = Array.from({ length: 40 }, () => instanceCommand(instanceID, 'orphan_me'));
    for (const command of commands) {
      controller.ws.send(JSON.stringify(command));
      await runner.next('orphan_me');
      await controller.next('command_status');
    }
    await runInDurableObject(stub, async (_instance, state) => {
      for (const ws of state.getWebSockets()) {
        const saved = ws.deserializeAttachment() as { ticket: { role: string } };
        if (saved.ticket.role === 'runner') ws.serializeAttachment({ corrupt: true });
      }
    });
    const statements = await runInDurableObject(stub, async (_instance, state) => {
      const exec = vi.spyOn(state.storage.sql, 'exec');
      const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
      try {
        new SessionPresenceDO(state, testEnv);
        const initialization = initialize.mock.results.at(-1);
        if (initialization?.type !== 'return')
          throw new Error('Presence initialization was not captured');
        await initialization.value;
        return exec.mock.calls.map(([statement]) => String(statement));
      } finally {
        exec.mockRestore();
        initialize.mockRestore();
      }
    });
    const routeQueries = statements.filter(statement =>
      statement.includes('presence_command_routes')
    );
    expect(routeQueries.length).toBeGreaterThan(0);
    expect(routeQueries.length).toBeLessThanOrEqual(8);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(
        drizzle(state.storage, { logger: false }).select().from(presenceCommandRoutes).all()
      ).toEqual([]);
    });
    const unknowns: string[] = [];
    for (let index = 0; index < commands.length; index++) {
      const frame = await controller.next('command_status');
      expect(frame.body).toMatchObject({ instanceID, status: 'unknown' });
      unknowns.push((frame.body as { commandID: string }).commandID);
    }
    expect(new Set(unknowns)).toEqual(new Set(commands.map(command => command.commandID)));
  });

  it('wakes an empty command-route table with a single probe query', async () => {
    const { stub } = await headlessHost();
    const statements = await runInDurableObject(stub, async (_instance, state) => {
      const exec = vi.spyOn(state.storage.sql, 'exec');
      const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
      try {
        new SessionPresenceDO(state, testEnv);
        const initialization = initialize.mock.results.at(-1);
        if (initialization?.type !== 'return')
          throw new Error('Presence initialization was not captured');
        await initialization.value;
        return exec.mock.calls.map(([statement]) => String(statement));
      } finally {
        exec.mockRestore();
        initialize.mockRestore();
      }
    });
    const routeQueries = statements.filter(statement =>
      statement.includes('presence_command_routes')
    );
    expect(routeQueries).toHaveLength(1);
  });

  it('clears command routes on wake when no sockets are active', async () => {
    const { stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'orphan_me');
    controller.ws.send(JSON.stringify(command));
    await runner.next('orphan_me');
    await controller.next('command_status');
    await runInDurableObject(stub, async (_instance, state) => {
      for (const ws of state.getWebSockets()) ws.serializeAttachment({ corrupt: true });
    });
    const statements = await runInDurableObject(stub, async (_instance, state) => {
      const exec = vi.spyOn(state.storage.sql, 'exec');
      const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
      try {
        new SessionPresenceDO(state, testEnv);
        const initialization = initialize.mock.results.at(-1);
        if (initialization?.type !== 'return')
          throw new Error('Presence initialization was not captured');
        await initialization.value;
        return exec.mock.calls.map(([statement]) => String(statement));
      } finally {
        exec.mockRestore();
        initialize.mockRestore();
      }
    });
    const routeQueries = statements.filter(statement =>
      statement.includes('presence_command_routes')
    );
    expect(routeQueries.length).toBeGreaterThan(0);
    expect(routeQueries.length).toBeLessThanOrEqual(2);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(
        drizzle(state.storage, { logger: false }).select().from(presenceCommandRoutes).all()
      ).toEqual([]);
    });
  });

  it('does not re-execute a command retried after its reply was lost', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'list_agents');
    controller.ws.send(JSON.stringify(command));
    await runner.next('list_agents');
    await controller.next('command_status');
    const outcome = { agents: ['opaque'], privateField: 'never persisted' };
    runner.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID, body: outcome }));
    await controller.next('reply');

    controller.ws.send(JSON.stringify(command));
    const conflict = await waitForFrame(
      controller,
      frame =>
        frame.type === 'error' && (frame.body as { code?: string }).code === 'command_conflict'
    );
    expect(conflict).toBeDefined();
    const httpConflict = await commandResult(
      stub.command({ ticket: await ticket(principal, 'controller'), command })
    );
    expect(httpConflict.status).toBe(409);
    expect(httpConflict.body).toMatchObject({ error: { code: 'command_conflict' } });
    expect(runner.received.filter(frame => frame.channel === 'commands')).toHaveLength(1);
    await runInDurableObject(stub, (_instance, state) => {
      const receipts = drizzle(state.storage).select().from(presenceCommandReceipts).all();
      expect(receipts).toEqual([
        expect.objectContaining({ command_id: command.commandID, status: 'replied' }),
      ]);
      expect(JSON.stringify(receipts)).not.toContain('opaque');
    });
  });

  it('retains an unknown receipt after an HTTP timeout and rejects retries offline', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'list_directories');
    const pending = commandResult(
      stub.command({ ticket: await ticket(principal, 'controller'), command })
    );
    await runner.next('list_directories');
    await runInDurableObject(stub, async (instance, state) => {
      drizzle(state.storage)
        .update(presenceCommandRoutes)
        .set({ expires_at: Date.now() - 1 })
        .where(eq(presenceCommandRoutes.command_id, command.commandID))
        .run();
      await instance.alarm();
    });
    const response = await pending;
    expect(response.status).toBe(202);
    expect(response.body).toEqual({
      commandID: command.commandID,
      instanceID,
      status: 'unknown',
    });

    runner.ws.close(1000, 'Runner offline');
    await runner.closed;
    controller.ws.send(JSON.stringify(command));
    const conflict = await waitForFrame(
      controller,
      frame =>
        frame.type === 'error' && (frame.body as { code?: string }).code === 'command_conflict'
    );
    expect(conflict).toBeDefined();
    const replacement = await connect(principal, 'runner');
    await heartbeat(replacement, instanceID);
    expect(replacement.received.filter(frame => frame.channel === 'commands')).toEqual([]);
  });

  it('records an unknown receipt when the runner transport throws and never re-delivers', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'create_session');
    await reconstruct(stub, async (restored, state) => {
      let runnerSocket: WebSocket | undefined;
      let controllerSocket: WebSocket | undefined;
      for (const socket of state.getWebSockets()) {
        const saved = socket.deserializeAttachment() as { ticket: { role: string } };
        if (saved.ticket.role === 'runner') runnerSocket = socket;
        if (saved.ticket.role === 'controller') controllerSocket = socket;
      }
      if (!runnerSocket || !controllerSocket) throw new Error('Missing handoff sockets');
      const transport = vi.spyOn(runnerSocket, 'send').mockImplementation(() => {
        throw new Error('Injected unavailable runner transport');
      });
      try {
        await restored.webSocketMessage(controllerSocket, JSON.stringify(command));
      } finally {
        transport.mockRestore();
      }
      const db = drizzle(state.storage);
      expect(db.select().from(presenceCommandRoutes).all()).toEqual([]);
      expect(db.select().from(presenceCommandReceipts).all()).toEqual([
        expect.objectContaining({ command_id: command.commandID, status: 'unknown' }),
      ]);
    });
    expect((await controller.next('command_status')).body).toEqual({
      commandID: command.commandID,
      instanceID,
      status: 'unknown',
    });
    expect(controller.received.filter(frame => frame.type === 'error')).toEqual([]);
    expect((await runner.closed).code).toBe(1011);

    const replacement = await connect(principal, 'runner');
    await heartbeat(replacement, instanceID);
    controller.ws.send(JSON.stringify(command));
    const conflict = await waitForFrame(
      controller,
      frame =>
        frame.type === 'error' && (frame.body as { code?: string }).code === 'command_conflict'
    );
    expect(conflict).toBeDefined();
    expect(replacement.received.filter(frame => frame.channel === 'commands')).toEqual([]);
  });

  it('returns HTTP 202 unknown when the runner transport throws', async () => {
    const { principal, stub, runner, instanceID } = await headlessHost();
    const token = await ticket(principal, 'controller');
    const command = instanceCommand(instanceID, 'list_models');
    await runInDurableObject(stub, async (instance, state) => {
      let runnerSocket: WebSocket | undefined;
      for (const socket of state.getWebSockets()) {
        const saved = socket.deserializeAttachment() as { ticket: { role: string } };
        if (saved.ticket.role === 'runner') runnerSocket = socket;
      }
      if (!runnerSocket) throw new Error('Missing runner socket');
      const transport = vi.spyOn(runnerSocket, 'send').mockImplementation(() => {
        throw new Error('Injected unavailable runner transport');
      });
      try {
        const response = await instance.command({ ticket: token, command });
        expect(response.status).toBe(202);
        await expect(response.json()).resolves.toEqual({
          commandID: command.commandID,
          instanceID,
          status: 'unknown',
        });
      } finally {
        transport.mockRestore();
      }
      const db = drizzle(state.storage);
      expect(db.select().from(presenceCommandRoutes).all()).toEqual([]);
      expect(db.select().from(presenceCommandReceipts).all()).toEqual([
        expect.objectContaining({ command_id: command.commandID, status: 'unknown' }),
      ]);
    });
    expect((await runner.closed).code).toBe(1011);
  });

  it('replaces a stale expired receipt when a command ID is reused before the alarm runs', async () => {
    await withFrozenNow(async now => {
      const { principal, stub, runner, controller, instanceID } = await headlessHost();
      const command = instanceCommand(instanceID, 'list_models');
      controller.ws.send(JSON.stringify(command));
      await runner.next('list_models');
      await controller.next('command_status');
      await runInDurableObject(stub, (_instance, state) => {
        drizzle(state.storage)
          .insert(presenceCommandReceipts)
          .values({
            command_id: command.commandID,
            tenant_type: principal.tenant.type,
            tenant_id: principal.tenant.id,
            instance_id: instanceID,
            status: 'unknown',
            expires_at: now - 1,
          })
          .run();
      });
      runner.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID, body: null }));
      await controller.next('reply');
      await runInDurableObject(stub, (_instance, state) => {
        const receipts = drizzle(state.storage).select().from(presenceCommandReceipts).all();
        expect(receipts).toEqual([
          expect.objectContaining({
            command_id: command.commandID,
            status: 'replied',
            expires_at: now + LIVE_LIMITS.mailboxMaxMs,
          }),
        ]);
      });
      controller.ws.send(JSON.stringify(command));
      const conflict = await waitForFrame(
        controller,
        frame =>
          frame.type === 'error' && (frame.body as { code?: string }).code === 'command_conflict'
      );
      expect(conflict).toBeDefined();
      expect(runner.received.filter(frame => frame.channel === 'commands')).toHaveLength(1);
    });
  });

  it('leaves no route or receipt when the attachment cannot be saved before emitting', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'list_models');
    await reconstruct(stub, async (restored, state) => {
      let runnerSocket: WebSocket | undefined;
      let controllerSocket: WebSocket | undefined;
      for (const socket of state.getWebSockets()) {
        const saved = socket.deserializeAttachment() as { ticket: { role: string } };
        if (saved.ticket.role === 'runner') runnerSocket = socket;
        if (saved.ticket.role === 'controller') controllerSocket = socket;
      }
      if (!runnerSocket || !controllerSocket) throw new Error('Missing handoff sockets');
      const attachment = vi.spyOn(runnerSocket, 'serializeAttachment').mockImplementation(() => {
        throw new Error('Injected attachment save failure');
      });
      try {
        await restored.webSocketMessage(controllerSocket, JSON.stringify(command));
      } finally {
        attachment.mockRestore();
      }
      const db = drizzle(state.storage);
      expect(db.select().from(presenceCommandRoutes).all()).toEqual([]);
      expect(db.select().from(presenceCommandReceipts).all()).toEqual([]);
    });
    expect((await controller.next('error')).body).toMatchObject({ code: 'instance_offline' });
    expect(controller.received.filter(frame => frame.type === 'command_status')).toEqual([]);
    expect((await runner.closed).code).toBe(1011);

    const replacement = await connect(principal, 'runner');
    await heartbeat(replacement, instanceID);
    controller.ws.send(JSON.stringify(command));
    expect((await replacement.next('list_models')).body).toMatchObject({
      commandID: command.commandID,
      instanceID,
    });
    expect((await controller.next('command_status')).body).toMatchObject({
      commandID: command.commandID,
      status: 'delivered',
    });
  });

  it('records an unknown receipt when wake cleanup removes an in-flight HTTP route without a controller connection', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'list_models');
    await runInDurableObject(stub, (_instance, state) => {
      let runnerID: string | undefined;
      for (const socket of state.getWebSockets()) {
        const saved = socket.deserializeAttachment() as {
          connectionID: string;
          ticket: { role: string };
        };
        if (saved.ticket.role === 'runner') runnerID = saved.connectionID;
      }
      if (!runnerID) throw new Error('Missing runner connection identity');
      drizzle(state.storage)
        .insert(presenceCommandRoutes)
        .values({
          command_id: command.commandID,
          controller_connection_id: null,
          runner_connection_id: runnerID,
          tenant_type: principal.tenant.type,
          tenant_id: principal.tenant.id,
          instance_id: instanceID,
          expires_at: Date.now() + 10_000,
        })
        .run();
    });
    await reconstruct(stub, async (_restored, state) => {
      const db = drizzle(state.storage);
      expect(db.select().from(presenceCommandRoutes).all()).toEqual([]);
      expect(db.select().from(presenceCommandReceipts).all()).toEqual([
        expect.objectContaining({ command_id: command.commandID, status: 'unknown' }),
      ]);
    });
    controller.ws.send(JSON.stringify(command));
    const conflict = await waitForFrame(
      controller,
      frame =>
        frame.type === 'error' && (frame.body as { code?: string }).code === 'command_conflict'
    );
    expect(conflict).toBeDefined();
    expect(runner.received.filter(frame => frame.channel === 'commands')).toEqual([]);
  });

  it('records unknown receipts on mid-flight disconnects and rejects retries after reconnect', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const runnerCommand = instanceCommand(instanceID, 'list_agents');
    controller.ws.send(JSON.stringify(runnerCommand));
    await runner.next('list_agents');
    await controller.next('command_status');
    runner.ws.close(1000, 'Runner crashed');
    await runner.closed;
    expect((await controller.next('command_status')).body).toEqual({
      commandID: runnerCommand.commandID,
      instanceID,
      status: 'unknown',
    });
    const replacement = await connect(principal, 'runner');
    await heartbeat(replacement, instanceID);
    controller.ws.send(JSON.stringify(runnerCommand));
    const runnerConflict = await waitForFrame(
      controller,
      frame =>
        frame.type === 'error' && (frame.body as { code?: string }).code === 'command_conflict'
    );
    expect(runnerConflict).toBeDefined();
    expect(replacement.received.filter(frame => frame.channel === 'commands')).toEqual([]);

    const controllerCommand = instanceCommand(instanceID, 'create_session');
    controller.ws.send(JSON.stringify(controllerCommand));
    await replacement.next('create_session');
    await controller.next('command_status');
    controller.ws.close(1000, 'Controller disconnected');
    await controller.closed;
    const nextController = await connect(principal, 'controller');
    nextController.ws.send(JSON.stringify(controllerCommand));
    const controllerConflict = await waitForFrame(
      nextController,
      frame =>
        frame.type === 'error' && (frame.body as { code?: string }).code === 'command_conflict'
    );
    expect(controllerConflict).toBeDefined();
    expect(replacement.received.filter(frame => frame.channel === 'commands')).toHaveLength(1);
    await runInDurableObject(stub, (_instance, state) => {
      const receipts = drizzle(state.storage).select().from(presenceCommandReceipts).all();
      expect(receipts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ command_id: runnerCommand.commandID, status: 'unknown' }),
          expect.objectContaining({ command_id: controllerCommand.commandID, status: 'unknown' }),
        ])
      );
    });
  });

  it('rejects cross-tenant command ID collisions with a generic conflict message', async () => {
    const userID = `usr-${crypto.randomUUID()}`;
    const a = member(userID, crypto.randomUUID());
    const b = member(userID, crypto.randomUUID());
    const hostA = await headlessHost(a);
    const hostB = await headlessHost(b);
    const commandA = instanceCommand(hostA.instanceID, 'list_models');
    hostA.controller.ws.send(JSON.stringify(commandA));
    await hostA.runner.next('list_models');
    await hostA.controller.next('command_status');
    hostA.runner.ws.send(
      JSON.stringify({ type: 'reply', commandID: commandA.commandID, body: 'done' })
    );
    await hostA.controller.next('reply');

    const collided = {
      ...instanceCommand(hostB.instanceID, 'list_models'),
      commandID: commandA.commandID,
    };
    hostB.controller.ws.send(JSON.stringify(collided));
    const conflict = await waitForFrame(
      hostB.controller,
      frame =>
        frame.type === 'error' && (frame.body as { code?: string }).code === 'command_conflict'
    );
    expect(conflict?.body).toEqual({
      code: 'command_conflict',
      message: 'The command ID is already in use',
    });
    expect(hostB.runner.received.filter(frame => frame.channel === 'commands')).toEqual([]);
  });

  it('evicts the oldest receipts when the receipt table reaches its bound', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      const baseExpiry = Date.now() + 60_000;
      const base = {
        tenant_type: principal.tenant.type,
        tenant_id: principal.tenant.id,
        instance_id: instanceID,
        status: 'replied' as const,
      };
      state.storage.transactionSync(() => {
        for (let index = 0; index < 1_000; index += 10) {
          db.insert(presenceCommandReceipts)
            .values(
              Array.from({ length: 10 }, (_, offset) => ({
                ...base,
                command_id: `seeded-receipt-${index + offset}`,
                expires_at: baseExpiry + index + offset,
              }))
            )
            .run();
        }
      });
    });
    const command = instanceCommand(instanceID, 'list_models');
    controller.ws.send(JSON.stringify(command));
    await runner.next('list_models');
    await controller.next('command_status');
    runner.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID, body: null }));
    await controller.next('reply');
    await runInDurableObject(stub, (_instance, state) => {
      const rows = drizzle(state.storage).select().from(presenceCommandReceipts).all();
      expect(rows).toHaveLength(1_000);
      expect(rows.some(row => row.command_id === 'seeded-receipt-0')).toBe(false);
      expect(rows.some(row => row.command_id === command.commandID)).toBe(true);
    });
  });

  it('coalesces receipt cleanup alarms instead of waking per receipt expiry', async () => {
    await withFrozenNow(async now => {
      const principal = personal(`usr-receipt-alarm-${crypto.randomUUID()}`);
      const stub = getPresenceStub(testEnv, principal.userID);
      const firstExpiry = now + 10_000;
      const secondExpiry = firstExpiry + 1;
      const alarm = await runInDurableObject(stub, async (instance, state) => {
        const db = drizzle(state.storage);
        const row = {
          tenant_type: principal.tenant.type,
          tenant_id: principal.tenant.id,
          instance_id: 'receipt-alarm-host',
          status: 'unknown' as const,
        };
        db.insert(presenceCommandReceipts)
          .values([
            { ...row, command_id: 'receipt-alarm-first', expires_at: firstExpiry },
            { ...row, command_id: 'receipt-alarm-second', expires_at: secondExpiry },
          ])
          .run();
        await (instance as unknown as { schedule(): Promise<void> }).schedule();
        return state.storage.getAlarm();
      });
      expect(alarm).toBeGreaterThan(secondExpiry);
    });
  });

  it('prunes expired receipts through the Durable Object alarm', async () => {
    const { stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'list_models');
    controller.ws.send(JSON.stringify(command));
    await runner.next('list_models');
    await controller.next('command_status');
    runner.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID, body: null }));
    await controller.next('reply');
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      expect(db.select().from(presenceCommandReceipts).all()).toEqual([
        expect.objectContaining({ command_id: command.commandID, status: 'replied' }),
      ]);
      db.update(presenceCommandReceipts)
        .set({ expires_at: Date.now() - 1 })
        .where(eq(presenceCommandReceipts.command_id, command.commandID))
        .run();
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(presenceCommandReceipts).all()).toEqual([]);
    });
    controller.ws.send(JSON.stringify(command));
    await runner.next('list_models');
    await controller.next('command_status');
  });

  it('prunes expired receipts during disconnect cleanup before recording unknown receipts', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'list_models');
    controller.ws.send(JSON.stringify(command));
    await runner.next('list_models');
    await controller.next('command_status');
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .insert(presenceCommandReceipts)
        .values({
          command_id: 'expired-before-disconnect',
          tenant_type: principal.tenant.type,
          tenant_id: principal.tenant.id,
          instance_id: instanceID,
          status: 'unknown',
          expires_at: Date.now() - 1,
        })
        .run();
    });
    runner.ws.close(1000, 'Runner offline');
    await runner.closed;
    expect((await controller.next('command_status')).body).toEqual({
      commandID: command.commandID,
      instanceID,
      status: 'unknown',
    });
    await runInDurableObject(stub, (_instance, state) => {
      const receipts = drizzle(state.storage).select().from(presenceCommandReceipts).all();
      expect(receipts).toEqual([
        expect.objectContaining({ command_id: command.commandID, status: 'unknown' }),
      ]);
    });
  });

  it('returns command_conflict instead of instance_offline for completed commands retried offline', async () => {
    const { principal, stub, runner, controller, instanceID } = await headlessHost();
    const command = instanceCommand(instanceID, 'list_models');
    controller.ws.send(JSON.stringify(command));
    await runner.next('list_models');
    await controller.next('command_status');
    runner.ws.send(JSON.stringify({ type: 'reply', commandID: command.commandID, body: null }));
    await controller.next('reply');
    runner.ws.close(1000, 'Runner offline');
    await runner.closed;
    const response = await commandResult(
      stub.command({ ticket: await ticket(principal, 'controller'), command })
    );
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: 'command_conflict' } });
    controller.ws.send(JSON.stringify(command));
    const conflict = await waitForFrame(
      controller,
      frame =>
        frame.type === 'error' && (frame.body as { code?: string }).code === 'command_conflict'
    );
    expect(conflict).toBeDefined();
  });
});

describe('Cloud Agent presence runner tickets', () => {
  const ORIGIN_PROOF = 'synthetic-origin-proof-AAAAAAAAAAAAAAAAAAAA';

  async function hosted(
    options: { organizationID?: string; userID?: string; expiresAt?: number } = {}
  ) {
    const userID = options.userID ?? `usr-${crypto.randomUUID()}`;
    const instanceID = `hosted-${crypto.randomUUID()}` as const;
    const handle = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience('cloud-agent-next:runtime-credential-proxy')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('synthetic-hosted-presence-handle-secret'));
    let outcome: 'allow' | 'deny' | 'fail' | 'expired' = 'allow';
    const authorizeUpload = vi.fn(async () => ({ userID, expiresAt: Date.now() + 3_600_000 }));
    const authorizePresenceRunner = vi.fn(
      async (input: { handle: string; originProof: string }) => {
        if (outcome === 'fail') throw new Error('Synthetic binding failure');
        if (outcome === 'deny' || input.handle !== handle) return null;
        return {
          userID,
          instanceID,
          ...(options.organizationID ? { organizationID: options.organizationID } : {}),
          expiresAt:
            outcome === 'expired'
              ? Date.now() - 60_000
              : (options.expiresAt ?? Date.now() + 3_600_000),
        };
      }
    );
    const env: Env = {
      ...testEnv,
      CLOUD_AGENT_SYNC_AUTH: { authorizeUpload, authorizePresenceRunner },
    };
    const request = (
      path: string,
      body: unknown,
      {
        proof = true,
        binding = env,
        overrides,
        raw,
        clientIp,
        cf,
        ctx,
      }: {
        proof?: boolean;
        binding?: Env;
        overrides?: Partial<Env>;
        raw?: string;
        clientIp?: string;
        cf?: unknown;
        ctx?: ExecutionContext;
      } = {}
    ) => {
      const incoming = new Request(`https://session-sync.test${path}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${handle}`,
          'content-type': 'application/json',
          ...(proof ? { 'x-kilo-runtime-proxy-origin': ORIGIN_PROOF } : {}),
          ...(clientIp === undefined ? {} : { 'CF-Connecting-IP': clientIp }),
        },
        body: raw ?? JSON.stringify(body),
      });
      if (cf !== undefined) Object.defineProperty(incoming, 'cf', { value: cf });
      return app.fetch(incoming, { ...binding, ...overrides }, ctx);
    };
    return {
      userID,
      instanceID,
      handle,
      authorizeUpload,
      authorizePresenceRunner,
      request,
      set: (next: typeof outcome) => {
        outcome = next;
      },
    };
  }

  async function runnerTicket(h: Awaited<ReturnType<typeof hosted>>) {
    const response = await h.request('/v1/presence/ticket', { role: 'runner' });
    expect(response.status).toBe(200);
    return response.json<{ ticket: string; expiresAt: string }>();
  }

  it('lets a sandbox mint a runner ticket and advertise itself instead of returning 401', async () => {
    const organizationID = crypto.randomUUID();
    const expiresAt = (Math.floor(Date.now() / 1000) + 45) * 1000;
    const h = await hosted({ organizationID, expiresAt });
    const { ticket: token, expiresAt: ticketExpiry } = await runnerTicket(h);
    expect(ticketExpiry).toBe(new Date(expiresAt).toISOString());
    expect(h.authorizePresenceRunner).toHaveBeenCalledExactlyOnceWith({
      handle: h.handle,
      originProof: ORIGIN_PROOF,
    });
    expect(h.authorizeUpload).not.toHaveBeenCalled();
    const principal = member(h.userID, organizationID);
    const viewer = await connect(principal, 'viewer');
    await viewer.next('hello');
    const runner = await open(token);
    await runner.next('hello');
    const ad = advertisement([newSessionID()]);
    await heartbeat(runner, 'sandbox-instance', ad);
    viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
    expect((await viewer.next('instances')).body).toEqual({
      instances: [
        {
          instanceID: h.instanceID,
          tenant: principal.tenant,
          advertisement: ad,
          online: true,
          lastHeartbeatAt: expect.any(Number),
        },
      ],
    });
    runner.ws.send(JSON.stringify({ type: 'subscribe' }));
    expect((await runner.next('error')).body).toMatchObject({ code: 'forbidden' });
  });

  it('routes by allocation and lets only the rightful hosted runner replace its connection', async () => {
    const organizationID = crypto.randomUUID();
    const host = await hosted({ organizationID });
    const other = await hosted({ organizationID, userID: host.userID });
    const principal = member(host.userID, organizationID);
    const controller = await connect(principal, 'controller');
    const original = await open((await runnerTicket(host)).ticket);
    const second = await open((await runnerTicket(other)).ticket);
    const label = 'local-runner';
    await heartbeat(original, label);
    second.ws.send(
      JSON.stringify({
        type: 'heartbeat',
        instanceID: host.instanceID,
        advertisement: advertisement(),
      })
    );
    expect((await second.next('error')).body).toMatchObject({ code: 'forbidden' });
    await heartbeat(second, label);

    const legacy = await connect(principal, 'runner');
    legacy.ws.send(
      JSON.stringify({
        type: 'heartbeat',
        instanceID: host.instanceID,
        advertisement: advertisement(),
      })
    );
    expect((await legacy.next('error')).body).toMatchObject({ code: 'forbidden' });

    async function commandAt(runner: Connection, runnerLabel: string) {
      const command = instanceCommand(host.instanceID);
      controller.ws.send(JSON.stringify(command));
      expect((await runner.next(command.type)).body).toMatchObject({
        commandID: command.commandID,
        instanceID: runnerLabel,
      });
      runner.ws.send(
        JSON.stringify({ type: 'reply', commandID: command.commandID, body: 'synthetic-result' })
      );
      expect((await controller.next('reply')).body).toMatchObject({
        commandID: command.commandID,
        instanceID: host.instanceID,
      });
    }
    await commandAt(original, label);

    second.ws.send(JSON.stringify({ type: 'reauth', ticket: (await runnerTicket(host)).ticket }));
    expect((await second.closed).code).toBe(4001);
    original.ws.send(JSON.stringify({ type: 'reauth', ticket: (await runnerTicket(host)).ticket }));
    await original.next('reauthorized');

    const replacement = await open((await runnerTicket(host)).ticket);
    const replacementLabel = 'reconnected-runner';
    await heartbeat(replacement, replacementLabel);
    expect((await original.closed).code).toBe(4009);
    await commandAt(replacement, replacementLabel);
  });

  it.each([
    ['not-json', 400, 'invalid_request'],
    [JSON.stringify({ role: 'other' }), 400, 'invalid_request'],
    [JSON.stringify({ role: 'runner', extra: 'x'.repeat(1024) }), 413, 'request_too_large'],
  ] as const)(
    'preserves parser errors for hosted tickets (status %s)',
    async (raw, status, code) => {
      const h = await hosted();
      const response = await h.request('/v1/presence/ticket', undefined, { raw });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
      expect(h.authorizePresenceRunner).not.toHaveBeenCalled();
    }
  );

  it('returns 429 and records a keyed denial without credential or address data', async () => {
    const h = await hosted();
    const warn = vi.spyOn(console, 'warn');
    try {
      const pending: Promise<unknown>[] = [];
      const response = await h.request(
        '/v1/presence/ticket',
        { role: 'runner' },
        {
          overrides: {
            USER_REQUEST_LIMITER: { limit: async () => ({ success: false }) },
            CLIENT_GEO_HASH_KEY: 'synthetic-client-geo-key',
          },
          clientIp: '203.0.113.77',
          cf: { asn: 64512, country: 'US' },
          ctx: {
            waitUntil: (work: Promise<unknown>) => void pending.push(work),
          } as unknown as ExecutionContext,
        }
      );
      expect(response.status).toBe(429);
      expect(await response.json()).toMatchObject({ error: { code: 'rate_limited' } });
      await Promise.allSettled(pending);
      const logged = warn.mock.calls
        .map(([value]) => value)
        .find(
          (value): value is Record<string, unknown> =>
            typeof value === 'object' &&
            value !== null &&
            'event' in value &&
            value.event === 'cloud_agent_presence_runner_denied'
        );
      expect(logged).toMatchObject({
        code: 'rate_limited',
        status: 429,
        cfAsn: 64512,
        cfCountry: 'US',
      });
      expect(logged?.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
      expect(JSON.stringify(logged)).not.toContain('203.0.113.77');
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['viewer', 'controller'])('refuses a %s ticket for a Cloud Agent handle', async role => {
    const h = await hosted();
    const response = await h.request('/v1/presence/ticket', { role });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'runner_only' } });
    expect(h.authorizePresenceRunner).not.toHaveBeenCalled();
  });

  it('refuses a handle without the sandbox origin proof', async () => {
    const h = await hosted();
    const response = await h.request('/v1/presence/ticket', { role: 'runner' }, { proof: false });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_credential' } });
    expect(h.authorizePresenceRunner).not.toHaveBeenCalled();
  });

  it('maps binding rejection to 401 and binding unavailability to 503', async () => {
    const h = await hosted();
    h.set('deny');
    const denied = await h.request('/v1/presence/ticket', { role: 'runner' });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ error: { code: 'invalid_credential' } });
    h.set('expired');
    const expired = await h.request('/v1/presence/ticket', { role: 'runner' });
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ error: { code: 'invalid_credential' } });
    h.set('fail');
    const failed = await h.request('/v1/presence/ticket', { role: 'runner' });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ error: { code: 'auth_unavailable' } });
    const unbound = await h.request(
      '/v1/presence/ticket',
      { role: 'runner' },
      { binding: { ...testEnv, CLOUD_AGENT_SYNC_AUTH: { authorizeUpload: h.authorizeUpload } } }
    );
    expect(unbound.status).toBe(503);
    expect(await unbound.json()).toMatchObject({ error: { code: 'auth_unavailable' } });
    expect(h.authorizeUpload).not.toHaveBeenCalled();
  });

  it('keeps instance commands on a sync grant', async () => {
    const h = await hosted();
    const response = await h.request('/v1/presence/instances/sandbox-instance/commands', {
      type: 'list_directories',
      commandID: crypto.randomUUID(),
    });
    expect(response.status).toBe(401);
    expect(h.authorizePresenceRunner).not.toHaveBeenCalled();
    expect(h.authorizeUpload).not.toHaveBeenCalled();
  });

  it('still issues every role for a sync grant', async () => {
    const principal = personal(`usr-${crypto.randomUUID()}`);
    for (const role of ['viewer', 'runner', 'controller'] as const) {
      expect(await ticket(principal, role)).toEqual(expect.any(String));
    }
  });
});

it.each([1004, 0])('normalizes a peer close code the wire rejects: %i', async code => {
  const principal = personal(`usr-${crypto.randomUUID()}`);
  const stub = getPresenceStub(testEnv, principal.userID);
  const runner = await connect(principal, 'runner');
  const closed = runner.closed;
  await runInDurableObject(stub, (instance, state) => {
    const ws = state.getWebSockets()[0];
    if (!ws) throw new Error('Missing presence socket');
    return instance.webSocketClose(ws, code, 'Peer sent a reserved code');
  });
  expect((await closed).code).toBe(1000);
});

it('cuts an over-long peer close reason on a character boundary', async () => {
  const principal = personal(`usr-${crypto.randomUUID()}`);
  const stub = getPresenceStub(testEnv, principal.userID);
  const runner = await connect(principal, 'runner');
  const closed = runner.closed;
  await runInDurableObject(stub, (instance, state) => {
    const ws = state.getWebSockets()[0];
    if (!ws) throw new Error('Missing presence socket');
    return instance.webSocketClose(ws, 1000, '🎉'.repeat(50));
  });
  const event = await closed;
  expect(event.code).toBe(1000);
  const bytes = new TextEncoder().encode(event.reason).length;
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThanOrEqual(123);
});

it('finishes presence cleanup when the transport close throws', async () => {
  const principal = personal(`usr-${crypto.randomUUID()}`);
  const stub = getPresenceStub(testEnv, principal.userID);
  const runner = await connect(principal, 'runner');
  await heartbeat(runner, 'closing-instance', advertisement([newSessionID()]));
  expect(await stub.list()).toHaveLength(1);
  await runInDurableObject(stub, async (instance, state) => {
    const ws = state.getWebSockets()[0];
    if (!ws) throw new Error('Missing presence socket');
    expect(await state.storage.getAlarm()).not.toBeNull();
    const realClose = ws.close.bind(ws);
    ws.close = () => {
      throw new Error('Synthetic already-closed transport');
    };
    try {
      await expect(instance.webSocketClose(ws, 1000, 'gone')).resolves.toBeUndefined();
      expect(ws.deserializeAttachment()).toMatchObject({ closed: true });
      const db = drizzle(state.storage, { logger: false });
      expect(db.select().from(presenceAdvertisements).all()).toEqual([]);
      expect(await state.storage.getAlarm()).toBeNull();
    } finally {
      ws.close = realClose;
      realClose(1000, 'Test finished');
    }
  });
  expect(await stub.list()).toEqual([]);
  await runner.closed;
});

it('skips the migrator when the presence schema already holds the newest entry', async () => {
  const principal = personal(`usr-${crypto.randomUUID()}`);
  const stub = getPresenceStub(testEnv, principal.userID);
  await connect(principal, 'runner');
  const statements = await runInDurableObject(stub, async (_instance, state) => {
    const exec = vi.spyOn(state.storage.sql, 'exec');
    const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
    try {
      new SessionPresenceDO(state, testEnv);
      const initialization = initialize.mock.results.at(-1);
      if (initialization?.type !== 'return')
        throw new Error('Presence initialization was not captured');
      await initialization.value;
      return exec.mock.calls.map(([statement]) => String(statement));
    } finally {
      exec.mockRestore();
      initialize.mockRestore();
    }
  });
  const migrationTable = statements.filter(statement => statement.includes('__drizzle_migrations'));
  expect(migrationTable).toHaveLength(1);
  expect(migrationTable[0]).toMatch(/^select created_at from __drizzle_migrations/i);
});

it('runs the migrator when the presence schema is absent', async () => {
  const principal = personal(`usr-${crypto.randomUUID()}`);
  const stub = getPresenceStub(testEnv, principal.userID);
  const statements = await runInDurableObject(stub, async (_instance, state) => {
    for (const table of [
      'presence_advertisements',
      'presence_command_rates',
      'presence_command_receipts',
      'presence_command_routes',
      '__drizzle_migrations',
    ])
      state.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
    const exec = vi.spyOn(state.storage.sql, 'exec');
    const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
    try {
      new SessionPresenceDO(state, testEnv);
      const initialization = initialize.mock.results.at(-1);
      if (initialization?.type !== 'return')
        throw new Error('Presence initialization was not captured');
      await initialization.value;
      return exec.mock.calls.map(([statement]) => String(statement));
    } finally {
      exec.mockRestore();
      initialize.mockRestore();
    }
  });
  expect(
    statements.some(
      statement => /create table/i.test(statement) && statement.includes('presence_advertisements')
    )
  ).toBe(true);
});
