import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { grant, newSessionID, personal, testEnv } from '../../test/helpers';
import { sessionSyncTestSecrets } from '../../test/sts-secrets';
import type { Env } from '../env';
import { forwardLiveTicket, mintTicket, ticketSchema, type LiveRole } from '../live/ticket';
import type { Principal } from '../protocol';
import {
  getPresenceStub,
  type InstanceAdvertisement,
  type SessionPresenceDO,
} from './SessionPresenceDO';
import { getRelayStub, type SessionRelayDO } from './SessionRelayDO';
import {
  getSessionNotificationsDOStub,
  type SessionNotificationsDO,
} from './SessionNotificationsDO';

type Frame = { type: string; body?: unknown };
type Connection = {
  ws: WebSocket;
  frames: Frame[];
  next(type: string): Promise<Frame>;
  closed: Promise<CloseEvent>;
};
type LiveStub =
  | DurableObjectStub<SessionRelayDO>
  | DurableObjectStub<SessionPresenceDO>
  | DurableObjectStub<SessionNotificationsDO>;

type RelayAttachment = {
  ticket: { exp: number; iat: number; role: string };
  subscribed: boolean;
  reauthNotified: boolean;
  closed: boolean;
};
type PresenceAttachment = {
  ticket: { exp: number; iat: number; role: string };
  subscribed: boolean;
  closed: boolean;
};
type NotificationsAttachment = {
  ticket: { exp: number; iat: number };
  closed: boolean;
};

const SECRET = sessionSyncTestSecrets.SESSION_SYNC_SECRET;
const connections: Connection[] = [];
const drains: Array<() => Promise<void>> = [];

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
    await Promise.race([closed, timeout]);
    for (const drain of drains) await drain();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    connections.length = 0;
    drains.length = 0;
    vi.restoreAllMocks();
  }
});

function accept(ws: WebSocket): Connection {
  const frames: Frame[] = [];
  const queue: Frame[] = [];
  const waiters: Array<{ type: string; resolve: (frame: Frame) => void }> = [];
  ws.addEventListener('message', event => {
    const frame = JSON.parse(String(event.data)) as Frame;
    frames.push(frame);
    const index = waiters.findIndex(waiter => waiter.type === frame.type);
    if (index >= 0) waiters.splice(index, 1)[0]?.resolve(frame);
    else queue.push(frame);
  });
  const closing = Promise.withResolvers<CloseEvent>();
  ws.addEventListener('close', event => closing.resolve(event), { once: true });
  ws.accept();
  const connection: Connection = {
    ws,
    frames,
    next(type) {
      const index = queue.findIndex(frame => frame.type === type);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]!);
      return new Promise((resolve, reject) => {
        const waiter = {
          type,
          resolve: (frame: Frame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        };
        const timer = setTimeout(() => {
          const waiterIndex = waiters.indexOf(waiter);
          if (waiterIndex >= 0) waiters.splice(waiterIndex, 1);
          reject(new Error(`Timed out waiting for ${type} frame`));
        }, 2_000);
        waiters.push(waiter);
      });
    },
    closed: closing.promise,
  };
  connections.push(connection);
  return connection;
}

function settle<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  return promise.then(
    value => ({ status: 'fulfilled' as const, value }),
    reason => ({ status: 'rejected' as const, reason })
  );
}

async function open(
  stub: { fetch(input: Request): Promise<Response> },
  token: string
): Promise<Connection> {
  const response = await stub.fetch(
    new Request('https://session-sync.test/', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
    })
  );
  expect(response.status).toBe(101);
  if (!response.webSocket) throw new Error('Missing WebSocket upgrade');
  return accept(response.webSocket);
}

async function legacyTicket(
  principal: Principal,
  audience: 'session-relay' | 'session-presence' | 'session-notifications',
  role: LiveRole,
  sessionID?: string
): Promise<string> {
  const request = new Request('https://session-sync.test/ticket', {
    headers: { authorization: `Bearer ${await grant(principal)}` },
  });
  return (await mintTicket(request, testEnv, principal, audience, role, sessionID)).ticket;
}

async function patchDOEnv(
  stub: LiveStub,
  patch: Record<string, unknown>
): Promise<() => Promise<void>> {
  let original: Env | undefined;
  const relayStub = stub as unknown as DurableObjectStub<SessionRelayDO>;
  await runInDurableObject(relayStub, instance => {
    const exposed = instance as unknown as { env: Env };
    original = exposed.env;
    exposed.env = { ...exposed.env, ...patch } as Env;
  });
  if (original === undefined) throw new Error('Missing Durable Object environment');
  const saved = original;
  return async () => {
    await runInDurableObject(relayStub, instance => {
      (instance as unknown as { env: Env }).env = saved;
    });
  };
}

function signingKeyOutage(get: () => Promise<string>): Record<string, unknown> {
  return {
    SESSION_SYNC_LOCAL_SECRET_BINDINGS: 'true',
    SESSION_SYNC_SECRET: { get },
  };
}

async function relaySnapshot(stub: DurableObjectStub<SessionRelayDO>) {
  return runInDurableObject(stub, async (instance, state) => {
    const attachments = (instance as unknown as { attachments: Map<WebSocket, RelayAttachment> })
      .attachments;
    const ws = state.getWebSockets()[0];
    const attachment = ws ? attachments.get(ws) : undefined;
    if (!attachment) throw new Error('Missing relay attachment');
    return {
      exp: attachment.ticket.exp,
      subscribed: attachment.subscribed,
      closed: attachment.closed,
      alarm: await state.storage.getAlarm(),
    };
  });
}

async function setRelayExp(stub: DurableObjectStub<SessionRelayDO>, exp: number): Promise<void> {
  await runInDurableObject(stub, (instance, state) => {
    const relay = instance as unknown as {
      attachments: Map<WebSocket, RelayAttachment>;
      saveAttachment(ws: WebSocket, state: RelayAttachment): boolean;
    };
    const ws = state.getWebSockets()[0];
    const attachment = ws ? relay.attachments.get(ws) : undefined;
    if (!ws || !attachment) throw new Error('Missing relay attachment');
    attachment.ticket.exp = exp;
    attachment.ticket.iat = exp - 120;
    if (!relay.saveAttachment(ws, attachment)) {
      throw new Error('Could not persist relay attachment');
    }
  });
}

async function presenceSnapshot(stub: DurableObjectStub<SessionPresenceDO>, role: string) {
  return runInDurableObject(stub, async (instance, state) => {
    const attachments = (instance as unknown as { attachments: Map<WebSocket, PresenceAttachment> })
      .attachments;
    const entry = [...attachments.entries()].find(
      ([, attachment]) => attachment.ticket.role === role
    );
    if (!entry) throw new Error(`Missing presence ${role} attachment`);
    const [ws, attachment] = entry;
    return {
      exp: attachment.ticket.exp,
      subscribed: attachment.subscribed,
      closed: attachment.closed,
      open: state.getWebSockets().includes(ws),
      alarm: await state.storage.getAlarm(),
    };
  });
}

async function setPresenceExp(
  stub: DurableObjectStub<SessionPresenceDO>,
  role: string,
  exp: number
): Promise<void> {
  await runInDurableObject(stub, instance => {
    const attachments = (instance as unknown as { attachments: Map<WebSocket, PresenceAttachment> })
      .attachments;
    const entry = [...attachments.entries()].find(
      ([, attachment]) => attachment.ticket.role === role
    );
    if (!entry) throw new Error(`Missing presence ${role} attachment`);
    const [ws, attachment] = entry;
    attachment.ticket.exp = exp;
    attachment.ticket.iat = exp - 120;
    ws.serializeAttachment(attachment);
  });
}

async function notificationsSnapshot(stub: DurableObjectStub<SessionNotificationsDO>) {
  return runInDurableObject(stub, async (instance, state) => {
    const attachments = (
      instance as unknown as { attachments: Map<WebSocket, NotificationsAttachment> }
    ).attachments;
    const ws = state.getWebSockets()[0];
    const attachment = ws ? attachments.get(ws) : undefined;
    if (!attachment) throw new Error('Missing notification attachment');
    return {
      exp: attachment.ticket.exp,
      closed: attachment.closed,
      alarm: await state.storage.getAlarm(),
    };
  });
}

async function setNotificationsExp(
  stub: DurableObjectStub<SessionNotificationsDO>,
  exp: number
): Promise<void> {
  await runInDurableObject(stub, (instance, state) => {
    const attachments = (
      instance as unknown as { attachments: Map<WebSocket, NotificationsAttachment> }
    ).attachments;
    const ws = state.getWebSockets()[0];
    const attachment = ws ? attachments.get(ws) : undefined;
    if (!ws || !attachment) throw new Error('Missing notification attachment');
    attachment.ticket.exp = exp;
    attachment.ticket.iat = exp - 120;
    ws.serializeAttachment(attachment);
  });
}

async function trackRelayWaitUntil(stub: DurableObjectStub<SessionRelayDO>): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    const deferred = createExecutionContext();
    const originalWaitUntil = state.waitUntil.bind(state);
    state.waitUntil = promise => {
      deferred.waitUntil(promise);
      originalWaitUntil(promise);
    };
    drains.push(() =>
      runInDurableObject(stub, async () => {
        try {
          await waitOnExecutionContext(deferred);
        } finally {
          state.waitUntil = originalWaitUntil;
        }
      })
    );
  });
}

async function relayFixture() {
  const principal = personal(`relay-reauth-${crypto.randomUUID()}`);
  const sessionID = newSessionID();
  const stub = getRelayStub(testEnv, principal.tenant, sessionID);
  await trackRelayWaitUntil(stub);
  const token = await legacyTicket(principal, 'session-relay', 'viewer', sessionID);
  const connection = await open(stub, token);
  await connection.next('hello');
  connection.ws.send(JSON.stringify({ type: 'subscribe', afterSeq: 0 }));
  await connection.next('subscribed');
  return { principal, sessionID, stub, connection };
}

const advertisement: InstanceAdvertisement = {
  name: 'reauth-fault-cli',
  projectName: 'reauth-fault',
  version: '1.0.0',
  kind: 'cli',
  startedAt: 1_700_000_000_000,
  gitBranch: 'main',
  capabilities: ['remote'],
  sessions: [],
};

async function presenceFixture() {
  const principal = personal(`presence-reauth-${crypto.randomUUID()}`);
  const stub = getPresenceStub(testEnv, principal.userID);
  const runnerToken = await legacyTicket(principal, 'session-presence', 'runner');
  const runner = await open(stub, runnerToken);
  await runner.next('hello');
  runner.ws.send(JSON.stringify({ type: 'heartbeat', instanceID: 'inst-fault', advertisement }));
  await runner.next('heartbeat_ack');
  const viewerToken = await legacyTicket(principal, 'session-presence', 'viewer');
  const viewer = await open(stub, viewerToken);
  await viewer.next('hello');
  viewer.ws.send(JSON.stringify({ type: 'subscribe' }));
  await viewer.next('instances');
  return { principal, stub, runner, viewer };
}

async function notificationsFixture() {
  const principal = personal(`notify-reauth-${crypto.randomUUID()}`);
  const stub = getSessionNotificationsDOStub(testEnv, principal.userID);
  const token = await legacyTicket(principal, 'session-notifications', 'viewer');
  const connection = await open(stub, token);
  await connection.next('hello');
  return { principal, stub, token, connection };
}

describe('live reauthorization fault handling', () => {
  it('keeps a relay viewer subscribed through a signing-key outage, then renews after recovery', async () => {
    const { principal, sessionID, stub, connection } = await relayFixture();
    const target = Math.floor(Date.now() / 1000) + 45;
    await setRelayExp(stub, target);
    await runInDurableObject(stub, instance => instance.alarm());
    const before = await relaySnapshot(stub);
    expect(before).toMatchObject({ exp: target, subscribed: true, closed: false });
    expect(before.alarm).not.toBeNull();

    const restore = await patchDOEnv(
      stub,
      signingKeyOutage(async () => {
        throw new Error('Synthetic signing-key outage');
      })
    );
    const renewal = await legacyTicket(principal, 'session-relay', 'viewer', sessionID);
    connection.ws.send(JSON.stringify({ type: 'reauth', ticket: renewal }));
    const error = await connection.next('error');
    expect(error.body).toEqual({
      code: 'auth_unavailable',
      message: 'Authentication is temporarily unavailable',
    });
    const during = await relaySnapshot(stub);
    expect(during).toMatchObject({ exp: target, subscribed: true, closed: false });
    expect(during.alarm).not.toBeNull();
    connection.ws.send(JSON.stringify({ type: 'subscribe', afterSeq: 0 }));
    await connection.next('subscribed');

    await restore();
    connection.ws.send(JSON.stringify({ type: 'reauth', ticket: renewal }));
    const renewed = await connection.next('reauthorized');
    expect(renewed.body).toMatchObject({
      expiresAt: expect.any(String),
      reauthAt: expect.any(String),
    });
    const after = await relaySnapshot(stub);
    expect(after.exp).toBeGreaterThan(target);
    expect(after).toMatchObject({ subscribed: true, closed: false });
  });

  it('keeps a UTS relay socket open when ticket redemption is unavailable or crashes', async () => {
    const principal = personal(`relay-uts-reauth-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getRelayStub(testEnv, principal.tenant, sessionID);
    await trackRelayWaitUntil(stub);
    const now = Math.floor(Date.now() / 1000);
    const ticket = ticketSchema.parse({
      version: 1,
      aud: 'session-relay',
      env: testEnv.ENVIRONMENT,
      tenant: principal.tenant,
      sessionID,
      userID: principal.userID,
      role: 'viewer',
      sid: '00000000-0000-4000-8000-000000000001',
      iat: now,
      exp: now + 120,
    });
    const forwarded = await forwardLiveTicket(
      new Request('https://session-sync.test/'),
      testEnv,
      ticket
    );
    const handoff = forwarded.headers.get('authorization')?.replace(/^Bearer /, '');
    if (!handoff) throw new Error('Missing handoff ticket');
    const connection = await open(stub, handoff);
    await connection.next('hello');
    const target = now + 45;
    await setRelayExp(stub, target);
    await runInDurableObject(stub, instance => instance.alarm());
    const before = await relaySnapshot(stub);
    expect(before).toMatchObject({ exp: target, closed: false });
    expect(before.alarm).not.toBeNull();

    const unavailable = {
      redeem: vi.fn(async () => ({ status: 'unavailable' })),
    };
    const restore = await patchDOEnv(stub, { UTS_TICKETS: unavailable });
    connection.ws.send(JSON.stringify({ type: 'reauth', ticket: 'B'.repeat(43) }));
    expect((await connection.next('error')).body).toEqual({
      code: 'auth_unavailable',
      message: 'Authentication is temporarily unavailable',
    });
    expect(unavailable.redeem).toHaveBeenCalledOnce();
    const unavailableSnapshot = await relaySnapshot(stub);
    expect(unavailableSnapshot).toMatchObject({ exp: target, closed: false });
    expect(unavailableSnapshot.alarm).not.toBeNull();

    const crashed = {
      redeem: vi.fn(async () => {
        throw new Error('Synthetic ticket service crash');
      }),
    };
    await restore();
    await patchDOEnv(stub, { UTS_TICKETS: crashed });
    connection.ws.send(JSON.stringify({ type: 'reauth', ticket: 'C'.repeat(43) }));
    expect((await connection.next('error')).body).toEqual({
      code: 'auth_unavailable',
      message: 'Authentication is temporarily unavailable',
    });
    expect(crashed.redeem).toHaveBeenCalledOnce();
    const crashedSnapshot = await relaySnapshot(stub);
    expect(crashedSnapshot).toMatchObject({ exp: target, closed: false });
    expect(crashedSnapshot.alarm).not.toBeNull();
  });

  it('ignores a stale relay outage after a concurrent renewal already succeeded', async () => {
    const { principal, sessionID, stub, connection } = await relayFixture();
    const target = Math.floor(Date.now() / 1000) + 30;
    await setRelayExp(stub, target);
    const slowToken = await legacyTicket(principal, 'session-relay', 'viewer', sessionID);
    const fastToken = await legacyTicket(principal, 'session-relay', 'viewer', sessionID);

    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as {
        attachments: Map<WebSocket, RelayAttachment>;
        env: Env;
      };
      const ws = state.getWebSockets()[0];
      if (!ws) throw new Error('Missing relay socket');
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<string>();
      let calls = 0;
      relay.env = {
        ...relay.env,
        ...signingKeyOutage(() => {
          calls++;
          if (calls === 1) {
            entered.resolve();
            return release.promise;
          }
          return Promise.resolve(SECRET);
        }),
      } as Env;
      const slow = instance.webSocketMessage(
        ws,
        JSON.stringify({ type: 'reauth', ticket: slowToken })
      );
      await entered.promise;
      const fast = instance.webSocketMessage(
        ws,
        JSON.stringify({ type: 'reauth', ticket: fastToken })
      );
      expect(await settle(fast)).toEqual({ status: 'fulfilled', value: undefined });
      release.reject(new Error('Synthetic auth outage'));
      expect(await settle(slow)).toEqual({ status: 'fulfilled', value: undefined });
    });

    await connection.next('reauthorized');
    connection.ws.send(JSON.stringify({ type: 'subscribe', afterSeq: 0 }));
    await connection.next('subscribed');
    expect(connection.frames.filter(frame => frame.type === 'error')).toEqual([]);
    const snapshot = await relaySnapshot(stub);
    expect(snapshot.exp).toBeGreaterThan(target);
    expect(snapshot).toMatchObject({ subscribed: true, closed: false });
  });

  it('closes a relay socket at its hard ticket expiry even during a retryable outage', async () => {
    const { principal, sessionID, stub, connection } = await relayFixture();
    const renewal = await legacyTicket(principal, 'session-relay', 'viewer', sessionID);
    let outcome: PromiseSettledResult<void> = { status: 'fulfilled', value: undefined };
    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as {
        attachments: Map<WebSocket, RelayAttachment>;
        env: Env;
      };
      const ws = state.getWebSockets()[0];
      const attachment = ws ? relay.attachments.get(ws) : undefined;
      if (!ws || !attachment) throw new Error('Missing relay attachment');
      const exp = Math.floor(Date.now() / 1000) + 5;
      attachment.ticket.exp = exp;
      attachment.ticket.iat = exp - 120;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<string>();
      relay.env = {
        ...relay.env,
        ...signingKeyOutage(() => {
          entered.resolve();
          return release.promise;
        }),
      } as Env;
      const clock = vi.spyOn(Date, 'now');
      const pending = instance.webSocketMessage(
        ws,
        JSON.stringify({ type: 'reauth', ticket: renewal })
      );
      try {
        await entered.promise;
        clock.mockReturnValue(exp * 1000 + 1);
        release.reject(new Error('Synthetic auth outage'));
        outcome = await settle(pending);
      } finally {
        clock.mockRestore();
      }
    });
    expect(outcome).toEqual({ status: 'fulfilled', value: undefined });
    const close = await connection.closed;
    expect(close.code).toBe(1008);
    expect(close.reason).toBe('Relay ticket expired');
  });

  it('closes a relay socket on a definitive reauthorization rejection', async () => {
    const { sessionID, connection } = await relayFixture();
    const other = personal(`relay-other-${crypto.randomUUID()}`);
    const wrongIdentity = await legacyTicket(other, 'session-relay', 'viewer', sessionID);
    connection.ws.send(JSON.stringify({ type: 'reauth', ticket: wrongIdentity }));
    const close = await connection.closed;
    expect(close.code).toBe(1008);
    expect(close.reason).toBe('Invalid reauthorization');
  });

  it('keeps presence subscriptions and runner advertisements through a signing outage', async () => {
    const { principal, stub, runner, viewer } = await presenceFixture();
    const target = Math.floor(Date.now() / 1000) + 30;
    await setPresenceExp(stub, 'runner', target);
    await runInDurableObject(stub, instance => instance.alarm());
    const before = await presenceSnapshot(stub, 'runner');
    expect(before).toMatchObject({ exp: target, closed: false, open: true });
    expect(before.alarm).not.toBeNull();

    const restore = await patchDOEnv(
      stub,
      signingKeyOutage(async () => {
        throw new Error('Synthetic signing-key outage');
      })
    );
    const renewal = await legacyTicket(principal, 'session-presence', 'runner');
    runner.ws.send(JSON.stringify({ type: 'reauth', ticket: renewal }));
    expect((await runner.next('error')).body).toEqual({
      code: 'auth_unavailable',
      message: 'Authentication is temporarily unavailable',
    });
    const during = await presenceSnapshot(stub, 'runner');
    expect(during).toMatchObject({
      exp: target,
      subscribed: before.subscribed,
      closed: false,
      open: true,
    });
    expect(during.alarm).not.toBeNull();
    expect(viewer.frames.filter(frame => frame.type === 'instances')).toHaveLength(1);
    expect(await stub.list()).toEqual([
      expect.objectContaining({ instanceID: 'inst-fault', online: true }),
    ]);

    await restore();
    runner.ws.send(JSON.stringify({ type: 'reauth', ticket: renewal }));
    expect((await runner.next('reauthorized')).body).toMatchObject({
      expiresAt: expect.any(String),
      reauthAt: expect.any(String),
    });
    const after = await presenceSnapshot(stub, 'runner');
    expect(after.exp).toBeGreaterThan(target);
    expect(after).toMatchObject({ closed: false, open: true });
    expect(await stub.list()).toEqual([
      expect.objectContaining({ instanceID: 'inst-fault', online: true }),
    ]);
    runner.ws.send(
      JSON.stringify({
        type: 'heartbeat',
        instanceID: 'inst-fault',
        advertisement: { ...advertisement, gitBranch: 'feature/reauth' },
      })
    );
    await runner.next('heartbeat_ack');
    const instances = await viewer.next('instances');
    expect(instances.body).toMatchObject({
      instances: [
        expect.objectContaining({
          instanceID: 'inst-fault',
          online: true,
          advertisement: expect.objectContaining({ gitBranch: 'feature/reauth' }),
        }),
      ],
    });
  });

  it('ignores a stale presence outage after a concurrent renewal already succeeded', async () => {
    const { principal, stub, runner } = await presenceFixture();
    const target = Math.floor(Date.now() / 1000) + 30;
    await setPresenceExp(stub, 'runner', target);
    const slowToken = await legacyTicket(principal, 'session-presence', 'runner');
    const fastToken = await legacyTicket(principal, 'session-presence', 'runner');

    await runInDurableObject(stub, async instance => {
      const presence = instance as unknown as {
        attachments: Map<WebSocket, PresenceAttachment>;
        env: Env;
      };
      const entry = [...presence.attachments.entries()].find(
        ([, attachment]) => attachment.ticket.role === 'runner'
      );
      if (!entry) throw new Error('Missing runner attachment');
      const [ws] = entry;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<string>();
      let calls = 0;
      presence.env = {
        ...presence.env,
        ...signingKeyOutage(() => {
          calls++;
          if (calls === 1) {
            entered.resolve();
            return release.promise;
          }
          return Promise.resolve(SECRET);
        }),
      } as Env;
      const slow = instance.webSocketMessage(
        ws,
        JSON.stringify({ type: 'reauth', ticket: slowToken })
      );
      await entered.promise;
      const fast = instance.webSocketMessage(
        ws,
        JSON.stringify({ type: 'reauth', ticket: fastToken })
      );
      expect(await settle(fast)).toEqual({ status: 'fulfilled', value: undefined });
      release.reject(new Error('Synthetic auth outage'));
      expect(await settle(slow)).toEqual({ status: 'fulfilled', value: undefined });
    });

    await runner.next('reauthorized');
    runner.ws.send(JSON.stringify({ type: 'heartbeat', instanceID: 'inst-fault', advertisement }));
    await runner.next('heartbeat_ack');
    expect(runner.frames.filter(frame => frame.type === 'error')).toEqual([]);
    const snapshot = await presenceSnapshot(stub, 'runner');
    expect(snapshot.exp).toBeGreaterThan(target);
    expect(snapshot).toMatchObject({ closed: false, open: true });
    expect(await stub.list()).toEqual([
      expect.objectContaining({ instanceID: 'inst-fault', online: true }),
    ]);
  });

  it('closes an expired presence socket and publishes the offline transition during an outage', async () => {
    const { principal, stub, runner, viewer } = await presenceFixture();
    const renewal = await legacyTicket(principal, 'session-presence', 'runner');
    let outcome: PromiseSettledResult<void> = { status: 'fulfilled', value: undefined };
    await runInDurableObject(stub, async instance => {
      const presence = instance as unknown as {
        attachments: Map<WebSocket, PresenceAttachment>;
        env: Env;
      };
      const entry = [...presence.attachments.entries()].find(
        ([, attachment]) => attachment.ticket.role === 'runner'
      );
      if (!entry) throw new Error('Missing runner attachment');
      const [ws, attachment] = entry;
      const exp = Math.floor(Date.now() / 1000) + 5;
      attachment.ticket.exp = exp;
      attachment.ticket.iat = exp - 120;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<string>();
      presence.env = {
        ...presence.env,
        ...signingKeyOutage(() => {
          entered.resolve();
          return release.promise;
        }),
      } as Env;
      const clock = vi.spyOn(Date, 'now');
      const pending = instance.webSocketMessage(
        ws,
        JSON.stringify({ type: 'reauth', ticket: renewal })
      );
      try {
        await entered.promise;
        clock.mockReturnValue(exp * 1000 + 1);
        release.reject(new Error('Synthetic auth outage'));
        outcome = await settle(pending);
      } finally {
        clock.mockRestore();
      }
    });
    expect(outcome).toEqual({ status: 'fulfilled', value: undefined });
    const close = await runner.closed;
    expect(close.code).toBe(4001);
    expect(close.reason).toBe('Ticket expired');
    expect((await viewer.next('instances')).body).toEqual({ instances: [] });
    expect(await stub.list()).toEqual([]);
  });

  it('closes a presence socket on a definitive reauthorization rejection', async () => {
    const { runner } = await presenceFixture();
    const other = personal(`presence-other-${crypto.randomUUID()}`);
    const wrongIdentity = await legacyTicket(other, 'session-presence', 'runner');
    runner.ws.send(JSON.stringify({ type: 'reauth', ticket: wrongIdentity }));
    const close = await runner.closed;
    expect(close.code).toBe(4001);
    expect(close.reason).toBe('Invalid reauthorization');
  });

  it('keeps a notification socket open through a signing outage, then renews after recovery', async () => {
    const { principal, stub, connection } = await notificationsFixture();
    const target = Math.floor(Date.now() / 1000) + 30;
    await setNotificationsExp(stub, target);
    await runInDurableObject(stub, instance => instance.alarm());
    const before = await notificationsSnapshot(stub);
    expect(before).toMatchObject({ exp: target, closed: false });
    expect(before.alarm).not.toBeNull();

    const restore = await patchDOEnv(
      stub,
      signingKeyOutage(async () => {
        throw new Error('Synthetic signing-key outage');
      })
    );
    const renewal = await legacyTicket(principal, 'session-notifications', 'viewer');
    connection.ws.send(JSON.stringify({ type: 'reauth', ticket: renewal }));
    expect((await connection.next('error')).body).toEqual({
      code: 'auth_unavailable',
      message: 'Authentication is temporarily unavailable',
    });
    const during = await notificationsSnapshot(stub);
    expect(during).toMatchObject({ exp: target, closed: false });
    expect(during.alarm).not.toBeNull();
    connection.ws.send(JSON.stringify({ type: 'ping' }));
    await connection.next('pong');

    await restore();
    connection.ws.send(JSON.stringify({ type: 'reauth', ticket: renewal }));
    expect((await connection.next('reauthorized')).body).toMatchObject({
      expiresAt: expect.any(String),
      reauthAt: expect.any(String),
    });
    const after = await notificationsSnapshot(stub);
    expect(after.exp).toBeGreaterThan(target);
    expect(after).toMatchObject({ closed: false });
    connection.ws.send(JSON.stringify({ type: 'ping' }));
    await connection.next('pong');
  });

  it('ignores a stale notification outage after a concurrent renewal already succeeded', async () => {
    const { principal, stub, connection } = await notificationsFixture();
    const target = Math.floor(Date.now() / 1000) + 30;
    await setNotificationsExp(stub, target);
    const slowToken = await legacyTicket(principal, 'session-notifications', 'viewer');
    const fastToken = await legacyTicket(principal, 'session-notifications', 'viewer');

    await runInDurableObject(stub, async (instance, state) => {
      const notifications = instance as unknown as {
        attachments: Map<WebSocket, NotificationsAttachment>;
        env: Env;
      };
      const ws = state.getWebSockets()[0];
      if (!ws) throw new Error('Missing notification socket');
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<string>();
      let calls = 0;
      notifications.env = {
        ...notifications.env,
        ...signingKeyOutage(() => {
          calls++;
          if (calls === 1) {
            entered.resolve();
            return release.promise;
          }
          return Promise.resolve(SECRET);
        }),
      } as Env;
      const slow = instance.webSocketMessage(
        ws,
        JSON.stringify({ type: 'reauth', ticket: slowToken })
      );
      await entered.promise;
      const fast = instance.webSocketMessage(
        ws,
        JSON.stringify({ type: 'reauth', ticket: fastToken })
      );
      expect(await settle(fast)).toEqual({ status: 'fulfilled', value: undefined });
      release.reject(new Error('Synthetic auth outage'));
      expect(await settle(slow)).toEqual({ status: 'fulfilled', value: undefined });
    });

    await connection.next('reauthorized');
    connection.ws.send(JSON.stringify({ type: 'ping' }));
    await connection.next('pong');
    expect(connection.frames.filter(frame => frame.type === 'error')).toEqual([]);
    const snapshot = await notificationsSnapshot(stub);
    expect(snapshot.exp).toBeGreaterThan(target);
    expect(snapshot).toMatchObject({ closed: false });
  });

  it('closes an expired notification socket during a retryable outage', async () => {
    const { principal, stub, connection } = await notificationsFixture();
    const renewal = await legacyTicket(principal, 'session-notifications', 'viewer');
    let outcome: PromiseSettledResult<void> = { status: 'fulfilled', value: undefined };
    await runInDurableObject(stub, async (instance, state) => {
      const notifications = instance as unknown as {
        attachments: Map<WebSocket, NotificationsAttachment>;
        env: Env;
      };
      const ws = state.getWebSockets()[0];
      const attachment = ws ? notifications.attachments.get(ws) : undefined;
      if (!ws || !attachment) throw new Error('Missing notification attachment');
      const exp = Math.floor(Date.now() / 1000) + 5;
      attachment.ticket.exp = exp;
      attachment.ticket.iat = exp - 120;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<string>();
      notifications.env = {
        ...notifications.env,
        ...signingKeyOutage(() => {
          entered.resolve();
          return release.promise;
        }),
      } as Env;
      const clock = vi.spyOn(Date, 'now');
      const pending = instance.webSocketMessage(
        ws,
        JSON.stringify({ type: 'reauth', ticket: renewal })
      );
      try {
        await entered.promise;
        clock.mockReturnValue(exp * 1000 + 1);
        release.reject(new Error('Synthetic auth outage'));
        outcome = await settle(pending);
      } finally {
        clock.mockRestore();
      }
    });
    expect(outcome).toEqual({ status: 'fulfilled', value: undefined });
    const close = await connection.closed;
    expect(close.code).toBe(4001);
    expect(close.reason).toBe('Ticket expired');
  });

  it('closes a notification socket on a definitive reauthorization rejection', async () => {
    const { connection } = await notificationsFixture();
    const other = personal(`notify-other-${crypto.randomUUID()}`);
    const wrongIdentity = await legacyTicket(other, 'session-notifications', 'viewer');
    connection.ws.send(JSON.stringify({ type: 'reauth', ticket: wrongIdentity }));
    const close = await connection.closed;
    expect(close.code).toBe(1008);
    expect(close.reason).toBe('Invalid reauthorization');
  });
});
