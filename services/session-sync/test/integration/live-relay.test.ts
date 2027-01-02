import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { type LiveEnvelope, liveEnvelopeSchema } from '@kilocode/session-ingest-contracts';
import {
  SESSION_SYNC_LIVE_AUDIENCE,
  sessionSyncRelayResource,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { eq, gte } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { app } from '../../src/app';
import * as auth from '../../src/auth';
import {
  relayCommands,
  relayRates,
  relayState,
  relayWatches,
} from '../../src/db/relay-sqlite-schema';
import { session } from '../../src/db/sqlite-schema';
import { getPresenceStub } from '../../src/dos/SessionPresenceDO';
import { getRelayStub, SessionRelayDO } from '../../src/dos/SessionRelayDO';
import { getSessionSyncDOStub } from '../../src/dos/SessionSyncDO';
import type { Env } from '../../src/env';
import { LIVE_LIMITS } from '../../src/live/protocol';
import {
  LIVE_AUTH_LEASE_CLOCK_SKEW_MS,
  LIVE_AUTH_LEASE_MAX_ENTRIES,
  LIVE_AUTH_LEASE_TTL_MS,
  getLiveAuthLease,
  invalidateAllLiveAuthLeases,
  invalidateLiveAuthLease,
  liveAuthLeaseCount,
  rememberLiveAuthLease,
} from '../../src/live/auth-lease';
import { mintTicket, type LiveRole, type LiveTicket } from '../../src/live/ticket';
import type { Principal } from '../../src/protocol';
import { client, grant, member, newSessionID, personal, testEnv } from '../helpers';

type Envelope = LiveEnvelope;
const sockets = new Map<WebSocket, Promise<CloseEvent>>();
const drainDeferred: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const ws of sockets.keys()) ws.close(1000, 'Test completed');
  await Promise.all(sockets.values());
  for (const drain of drainDeferred) await drain();
  sockets.clear();
  drainDeferred.length = 0;
  vi.restoreAllMocks();
});

type Inbox = { ws: WebSocket; next: (type: string) => Promise<Envelope> };

function inbox(ws: WebSocket): Inbox {
  const messages: Envelope[] = [];
  const pending: Array<{ type: string; resolve: (message: Envelope) => void }> = [];
  ws.addEventListener('message', event => {
    const message = liveEnvelopeSchema.parse(JSON.parse(String(event.data)));
    const index = pending.findIndex(item => item.type === message.type);
    const waiter = index < 0 ? undefined : pending.splice(index, 1)[0];
    if (waiter) waiter.resolve(message);
    else messages.push(message);
  });
  sockets.set(ws, whenClosed(ws));
  ws.accept();
  return {
    ws,
    next(type: string): Promise<Envelope> {
      const index = messages.findIndex(message => message.type === type);
      const message = index < 0 ? undefined : messages.splice(index, 1)[0];
      if (message) return Promise.resolve(message);
      const { promise, resolve } = Promise.withResolvers<Envelope>();
      pending.push({ type, resolve });
      return promise;
    },
  };
}

function whenClosed(ws: WebSocket): Promise<CloseEvent> {
  const { promise, resolve } = Promise.withResolvers<CloseEvent>();
  ws.addEventListener('close', resolve, { once: true });
  return promise;
}

function bearerHeader(token: string): string {
  return ['Bearer', token].join(' ');
}

/** Consume and release RPC capabilities even when an assertion only needs the status. */
async function rpcResponse(pending: Promise<Response>): Promise<Response> {
  const response = await pending;
  try {
    return new Response(await response.arrayBuffer(), {
      status: response.status,
      headers: new Headers(response.headers),
    });
  } finally {
    const dispose: unknown = Symbol.dispose in response ? response[Symbol.dispose] : undefined;
    if (typeof dispose === 'function') dispose.call(response);
  }
}

function setSocketExpiry(instance: unknown, state: DurableObjectState, exp: number): void {
  const relay = instance as { saveAttachment: (ws: WebSocket, attachment: unknown) => void };
  for (const ws of state.getWebSockets()) {
    const attachment = z
      .object({ ticket: z.object({ exp: z.number(), iat: z.number() }).passthrough() })
      .passthrough()
      .parse(ws.deserializeAttachment());
    const iat = Math.min(Math.max(attachment.ticket.iat, exp - 120), exp - 1);
    relay.saveAttachment(ws, { ...attachment, ticket: { ...attachment.ticket, exp, iat } });
  }
}

const socketAttachmentSchema = z
  .object({
    ticket: z.object({ role: z.string() }).passthrough(),
    subscribed: z.boolean(),
  })
  .passthrough();
type SocketAttachment = z.infer<typeof socketAttachmentSchema>;

function relaySocket(
  state: DurableObjectState,
  keep: (attachment: SocketAttachment) => boolean
): WebSocket {
  const server = state
    .getWebSockets()
    .find(ws => keep(socketAttachmentSchema.parse(ws.deserializeAttachment())));
  if (!server) throw new Error('Missing relay socket');
  return server;
}

/** Records the text frames the relay hands to one server-side socket. */
function captureRelaySend(server: WebSocket, frames: string[]): void {
  vi.spyOn(server, 'send').mockImplementation(raw => {
    if (typeof raw !== 'string') throw new Error('Relay sent a binary frame');
    frames.push(raw);
  });
}

async function setup() {
  const principal = personal(`relay-${crypto.randomUUID()}`);
  const sessionID = newSessionID();
  const stub = getRelayStub(testEnv, principal.tenant, sessionID);
  await runInDurableObject(stub, (_instance, state) => {
    const deferred = createExecutionContext();
    const originalWaitUntil = state.waitUntil.bind(state);
    state.waitUntil = promise => {
      deferred.waitUntil(promise);
      originalWaitUntil(promise);
    };
    drainDeferred.push(() =>
      runInDurableObject(stub, async () => {
        await waitOnExecutionContext(deferred);
        state.waitUntil = originalWaitUntil;
      })
    );
  });
  async function ticket(role: LiveRole, owner: Principal = principal, id = sessionID) {
    const request = new Request('https://session-sync.test/ticket', {
      headers: { authorization: `Bearer ${await grant(owner)}` },
    });
    return (await mintTicket(request, testEnv, owner, 'session-relay', role, id)).ticket;
  }
  async function connect(role: LiveRole) {
    const response = await stub.fetch(
      new Request('https://relay.test/', {
        headers: { upgrade: 'websocket', authorization: `Bearer ${await ticket(role)}` },
      })
    );
    expect(response.status).toBe(101);
    if (!response.webSocket) throw new Error('Relay did not upgrade');
    const stream = inbox(response.webSocket);
    const hello = await stream.next('hello');
    return { ...stream, hello };
  }
  const command = (
    commandID: string,
    body: unknown = { prompt: 'hello' },
    options: { liveOnly?: boolean; ttlMs?: number } = {}
  ) => ({ channel: 'commands', type: 'send_message', commandID, body, ...options });
  return { principal, sessionID, stub, ticket, connect, command };
}

async function reconstructRelay(state: DurableObjectState): Promise<SessionRelayDO> {
  const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
  try {
    const restored = new SessionRelayDO(state, testEnv);
    const initialization = initialize.mock.results.at(-1);
    if (initialization?.type !== 'return') throw new Error('Relay initialization was not captured');
    await initialization.value;
    return restored;
  } finally {
    initialize.mockRestore();
  }
}

function presenceWatchStub(
  namespace: Env['SESSION_PRESENCE_DO'],
  calls: boolean[],
  observe?: (watching: boolean) => void | Promise<void>
): Env['SESSION_PRESENCE_DO'] {
  return {
    idFromName: namespace.idFromName.bind(namespace),
    get: () => ({
      watch: async ({ watching }: { watching: boolean }) => {
        calls.push(watching);
        await observe?.(watching);
      },
    }),
  } as unknown as Env['SESSION_PRESENCE_DO'];
}

type RelayStub = DurableObjectStub<SessionRelayDO>;

/**
 * Records the SQL text of every statement the relay runs. Drizzle issues each of its statements
 * through `state.storage.sql.exec`, so the text names the table a statement touches. The spy keeps
 * the real implementation and stays installed for the rest of the test: the Durable Object keeps one
 * storage object across `runInDurableObject` calls.
 */
async function recordStatements(stub: RelayStub): Promise<() => string[]> {
  let recorded: (() => string[]) | undefined;
  await runInDurableObject(stub, (_instance, state) => {
    const queries = vi.spyOn(state.storage.sql, 'exec');
    recorded = () => queries.mock.calls.map(([statement]) => statement);
  });
  if (!recorded) throw new Error('SQL instrumentation was not installed');
  return recorded;
}

/**
 * Counts the rows of `relay_commands` that a statement writes. `total_changes()` counts rows in
 * every table, so it cannot attribute a change to this table; these triggers fire once per row this
 * table writes, and only the probe row's own maintenance changes the counter. A statement that
 * matches no row fires nothing, so an update that rewrites nothing adds nothing.
 */
async function countCommandWrites(stub: RelayStub): Promise<() => Promise<number>> {
  await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS relay_write_probe (n INTEGER NOT NULL)');
    sql.exec(
      'INSERT INTO relay_write_probe (n) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM relay_write_probe)'
    );
    for (const event of ['INSERT', 'UPDATE', 'DELETE'])
      sql.exec(
        `CREATE TRIGGER IF NOT EXISTS relay_command_${event.toLowerCase()} AFTER ${event} ON relay_commands
         BEGIN UPDATE relay_write_probe SET n = n + 1; END`
      );
  });
  return () =>
    runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql.exec<{ n: number }>('SELECT n FROM relay_write_probe').one().n
    );
}

/**
 * The hand-off write: the UPDATE that records a command as delivered. The expiry sweep also issues
 * `UPDATE relay_commands` statements on every connect, but those carry a status/payload predicate
 * instead of assigning `delivered_at`, so the timestamp assignment separates a delivery from a
 * sweep that matches no row.
 */
const recordsDelivery = (statement: string): boolean =>
  /update\s+[`"]?relay_commands/i.test(statement) && /set\s+[`"]?delivered_at/i.test(statement);

async function subscribe(stream: Inbox, afterSeq = 0) {
  stream.ws.send(JSON.stringify({ type: 'subscribe', afterSeq }));
  return stream.next('subscribed');
}

it('routes relay stubs by the canonical tenant/session object name', () => {
  const principal = personal(`relay-${crypto.randomUUID()}`);
  const sessionID = newSessionID();
  const stub = getRelayStub(testEnv, principal.tenant, sessionID);
  const canonical = JSON.stringify([principal.tenant.type, principal.tenant.id, sessionID]);
  expect(stub.id.equals(testEnv.SESSION_RELAY_DO.idFromName(canonical))).toBe(true);
  const otherSession = JSON.stringify([principal.tenant.type, principal.tenant.id, newSessionID()]);
  expect(stub.id.equals(testEnv.SESSION_RELAY_DO.idFromName(otherSession))).toBe(false);
});

it('verifies tickets inside the DO and rejects tickets routed to another tenant/session', async () => {
  const fixture = await setup();
  for (const token of [
    'invalid',
    await fixture.ticket('viewer', fixture.principal, newSessionID()),
    await fixture.ticket('viewer', personal(`other-${crypto.randomUUID()}`)),
  ]) {
    expect(
      (
        await fixture.stub.fetch(
          new Request('https://relay.test/', {
            headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
          })
        )
      ).status
    ).toBe(401);
  }
  expect((await fixture.stub.fetch(new Request('https://relay.test/'))).status).toBe(426);
});

it('upgrades a registered relay with its one-use viewer ticket', async () => {
  const { principal, sessionID } = await setup();
  const registered = await client(principal).register(sessionID, crypto.randomUUID());
  expect(registered.ok).toBe(true);
  await registered.arrayBuffer();
  vi.spyOn(auth, 'authorizeUtsAccount').mockResolvedValue(undefined);
  const token = 'A'.repeat(43);
  const marker = await sessionSyncRelayResource('viewer', sessionID);
  let used = false;
  const receiverEnv: Env = {
    ...testEnv,
    UTS_TICKETS: {
      async redeem(value, audience, purpose, resource) {
        if (
          used ||
          value !== token ||
          audience !== SESSION_SYNC_LIVE_AUDIENCE ||
          purpose !== 'stream' ||
          resource !== marker
        ) {
          return { status: 'invalid_ticket' };
        }
        used = true;
        return {
          status: 'redeemed',
          redemption: {
            sub: principal.userID,
            sid: crypto.randomUUID(),
            client_id: 'kilo-cli',
            purpose,
            audience,
            resource,
          },
        };
      },
    },
  };
  const connect = (role: 'viewer' | 'runner') =>
    app.request(
      `/v1/sessions/${sessionID}/live?role=${role}`,
      { headers: { upgrade: 'websocket', authorization: `Bearer ${token}` } },
      receiverEnv
    );
  expect((await connect('runner')).status).toBe(401);
  const response = await connect('viewer');
  expect(response.status).toBe(101);
  if (!response.webSocket) throw new Error('Missing relay WebSocket');
  expect((await inbox(response.webSocket).next('hello')).body).toMatchObject({
    runnerConnected: false,
  });
  expect((await connect('viewer')).status).toBe(401);
});

it('enforces live session authorization on legacy relay upgrades', async () => {
  const orgID = crypto.randomUUID();
  const owner = member(`relay-owner-${crypto.randomUUID()}`, orgID);
  const intruder = member(`relay-intruder-${crypto.randomUUID()}`, orgID);
  const sessionID = newSessionID();
  const registered = await client(owner).register(sessionID, crypto.randomUUID());
  expect(registered.status).toBe(201);
  await registered.arrayBuffer();

  const ticketResponse = await client(owner).send('POST', `/v1/sessions/${sessionID}/live-ticket`, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'viewer' }),
  });
  expect(ticketResponse.status).toBe(200);
  const { ticket: ownerTicket } = z
    .object({ ticket: z.string() })
    .parse(await ticketResponse.json());

  const connect = (id: string, token: string) =>
    app.request(
      `/v1/sessions/${id}/live`,
      { headers: { upgrade: 'websocket', authorization: `Bearer ${token}` } },
      testEnv
    );

  // Valid active legacy session upgrades transparently.
  const admitted = await connect(sessionID, ownerTicket);
  expect(admitted.status).toBe(101);
  if (!admitted.webSocket) throw new Error('Missing relay WebSocket');
  expect((await inbox(admitted.webSocket).next('hello')).body).toMatchObject({
    runnerConnected: false,
  });

  // A signed legacy ticket for another member in the same organization is rejected by session ACL.
  const intruderTicket = (
    await mintTicket(
      new Request('https://session-sync.test/ticket', {
        headers: { authorization: `Bearer ${await grant(intruder)}` },
      }),
      testEnv,
      intruder,
      'session-relay',
      'viewer',
      sessionID
    )
  ).ticket;
  const forbidden = await connect(sessionID, intruderTicket);
  expect(forbidden.status).toBe(403);
  expect(await forbidden.json()).toMatchObject({ error: { code: 'creator_mismatch' } });

  // A signed legacy ticket for an unregistered session is rejected before reaching the relay DO.
  const unregisteredID = newSessionID();
  const unregisteredTicket = (
    await mintTicket(
      new Request('https://session-sync.test/ticket', {
        headers: { authorization: `Bearer ${await grant(owner)}` },
      }),
      testEnv,
      owner,
      'session-relay',
      'viewer',
      unregisteredID
    )
  ).ticket;
  const missing = await connect(unregisteredID, unregisteredTicket);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ error: { code: 'session_not_found' } });

  // Deleting the session revokes upgrades even while the previously minted ticket is unexpired.
  const deleted = await client(owner).remove(sessionID);
  expect(deleted.status).toBe(200);
  await deleted.arrayBuffer();
  const revoked = await connect(sessionID, ownerTicket);
  expect(revoked.status).toBe(410);
  expect(await revoked.json()).toMatchObject({ error: { code: 'session_deleted' } });
});

it.each(['relay', 'presence'])(
  'does not dispatch a %s command after its grant expires',
  async kind => {
    const { principal, sessionID, command } = await setup();
    const registered = await client(principal).register(sessionID, crypto.randomUUID());
    expect(registered.ok).toBe(true);
    await registered.arrayBuffer();
    const token = await grant(principal);
    const clock = vi.spyOn(Date, 'now');
    const later = Date.now() + 61_000;
    let read = false;
    const body = new ReadableStream(
      {
        pull(controller) {
          read = true;
          clock.mockReturnValue(later);
          controller.enqueue(new TextEncoder().encode(JSON.stringify(command('expired-grant'))));
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    const path =
      kind === 'relay'
        ? `/v1/sessions/${sessionID}/commands`
        : '/v1/presence/instances/fixture-instance/commands';
    const response = await app.request(
      path,
      { method: 'POST', headers: { authorization: `Bearer ${token}` }, body },
      testEnv
    );
    clock.mockRestore();
    expect(read).toBe(true);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_grant' } });
  }
);

it('accepts bearer tickets, replaces the same runner, and reports ISO reconnect/reauth deadlines', async () => {
  const fixture = await setup();
  const response = await fixture.stub.fetch(
    new Request('https://relay.test/', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${await fixture.ticket('runner')}` },
    })
  );
  expect(response.status).toBe(101);
  if (!response.webSocket) throw new Error('Missing runner WebSocket');
  const runner = inbox(response.webSocket);
  const hello = await runner.next('hello');
  expect(hello.body).toMatchObject({
    seq: 0,
    runnerConnected: true,
    reconnectAfterMs: expect.any(Number),
    reauthAt: expect.any(String),
    expiresAt: expect.any(String),
  });
  const closed = whenClosed(runner.ws);
  const replacement = await fixture.connect('runner');
  expect((await closed).code).toBe(4009);
  expect(replacement.hello.body).toMatchObject({ runnerConnected: true });
});

it('requires explicit subscribe and stamps opaque events without allowing sender spoofing', async () => {
  const fixture = await setup();
  const viewer = await fixture.connect('viewer');
  const runner = await fixture.connect('runner');
  runner.ws.send(
    JSON.stringify({ channel: 'events', type: 'delta', body: { syncPosition: 9, text: 'opaque' } })
  );
  // The subscribe barrier proves that the event is available as replay, not pre-subscribe delivery.
  await subscribe(viewer);
  expect(await viewer.next('delta')).toMatchObject({
    v: 1,
    channel: 'events',
    seq: 1,
    from: fixture.principal.userID,
    body: { syncPosition: 9, text: 'opaque' },
  });
  runner.ws.send(
    JSON.stringify({ channel: 'events', type: 'delta', body: null, seq: 100, from: 'spoofed' })
  );
  expect((await runner.next('error')).body).toMatchObject({ code: 'invalid_request' });
  runner.ws.send(
    JSON.stringify({ channel: 'events', type: 'second', body: ['untouched', { runID: 'r' }] })
  );
  expect(await viewer.next('second')).toMatchObject({
    seq: 2,
    body: ['untouched', { runID: 'r' }],
  });
});

it('replays after a cursor and resets stale or future cursors', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const first = await fixture.connect('viewer');
  await subscribe(first);
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'one', body: 1 }));
  await first.next('one');
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'two', body: 2 }));
  await first.next('two');
  const resumed = await fixture.connect('controller');
  await subscribe(resumed, 1);
  expect(await resumed.next('two')).toMatchObject({ seq: 2 });
  resumed.ws.send(JSON.stringify({ type: 'subscribe', afterSeq: 99 }));
  expect((await resumed.next('reset_required')).body).toMatchObject({ seq: 2 });
  await runInDurableObject(fixture.stub, instance => {
    const memory = instance as unknown as { ring: Array<{ at: number }>; replayFloor: number };
    for (const entry of memory.ring) entry.at = Date.now() - LIVE_LIMITS.ringMs - 1;
  });
  resumed.ws.send(JSON.stringify({ type: 'subscribe', afterSeq: 0 }));
  expect((await resumed.next('reset_required')).body).toMatchObject({ seq: 2 });
});

it('keeps a durable monotonic high-water when the replay ring is lost', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await subscribe(viewer);
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'before', body: null }));
  await viewer.next('before');
  await runInDurableObject(fixture.stub, (instance, state) => {
    const seq = drizzle(state.storage).select().from(relayState).get()?.seq;
    expect(seq).toBe(1024);
    const memory = instance as unknown as {
      seq: number;
      ring: unknown[];
      ringBytes: number;
      replayFloor: number;
    };
    memory.ring = [];
    memory.ringBytes = 0;
    memory.seq = seq ?? 0;
    memory.replayFloor = seq ?? 0;
  });
  viewer.ws.send(JSON.stringify({ type: 'subscribe', afterSeq: 0 }));
  expect((await viewer.next('reset_required')).body).toMatchObject({ seq: 1024 });
  await runInDurableObject(fixture.stub, (_instance, state) => {
    for (const ws of state.getWebSockets()) {
      const attachment: { ticket: { role: string }; subscribed: boolean } =
        ws.deserializeAttachment();
      if (attachment.ticket.role === 'viewer') expect(attachment.subscribed).toBe(false);
    }
  });
  await subscribe(viewer, 1024);
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'after', body: null }));
  expect(await viewer.next('after')).toMatchObject({ seq: 1025 });
});

it('bounds replay by bytes and requests a sync reset for evicted events', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await subscribe(viewer);
  for (let i = 0; i < 20; i++) {
    runner.ws.send(JSON.stringify({ channel: 'events', type: 'large', body: 'x'.repeat(60_000) }));
    await viewer.next('large');
  }
  await runInDurableObject(fixture.stub, instance => {
    const memory = instance as unknown as { ringBytes: number };
    expect(memory.ringBytes).toBeLessThanOrEqual(LIVE_LIMITS.ringBytes);
  });
  viewer.ws.send(JSON.stringify({ type: 'subscribe', afterSeq: 0 }));
  expect((await viewer.next('reset_required')).body).toMatchObject({ seq: 20 });
});

it('coalesces a repeated subscribe to the entries a socket has not received', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await subscribe(viewer);
  for (const type of ['one', 'two', 'three', 'four']) {
    runner.ws.send(JSON.stringify({ channel: 'events', type, body: type }));
    expect(await viewer.next(type)).toMatchObject({ seq: expect.any(Number) });
  }
  const repeat = await runInDurableObject(fixture.stub, async (instance, state) => {
    const relay = instance as unknown as {
      sweep: () => void;
      notifyWatch: (ticket: unknown) => Promise<void>;
    };
    const sweeping = vi.spyOn(relay, 'sweep');
    const watching = vi.spyOn(relay, 'notifyWatch');
    const server = relaySocket(state, saved => saved.ticket.role === 'viewer' && saved.subscribed);
    const frames: string[] = [];
    captureRelaySend(server, frames);
    try {
      await instance.webSocketMessage(server, JSON.stringify({ type: 'subscribe', afterSeq: 0 }));
      const sent = frames.map(frame => liveEnvelopeSchema.parse(JSON.parse(frame)));
      return {
        frames: sent.map(envelope => envelope.type),
        body: sent.at(-1)?.body,
        sweeps: sweeping.mock.calls.length,
        watches: watching.mock.calls.length,
      };
    } finally {
      vi.mocked(server.send).mockRestore();
      sweeping.mockRestore();
      watching.mockRestore();
    }
  });
  expect(repeat).toEqual({
    frames: ['subscribed'],
    body: { seq: 4, cursor: 4 },
    sweeps: 0,
    watches: 0,
  });
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'five', body: 5 }));
  expect((await viewer.next('five')).seq).toBe(5);
  const afterLive = await runInDurableObject(fixture.stub, async (instance, state) => {
    const server = relaySocket(state, saved => saved.ticket.role === 'viewer' && saved.subscribed);
    const frames: string[] = [];
    captureRelaySend(server, frames);
    try {
      await instance.webSocketMessage(server, JSON.stringify({ type: 'subscribe', afterSeq: 0 }));
      const sent = frames.map(frame => liveEnvelopeSchema.parse(JSON.parse(frame)));
      // Private relay state holds the delivered position this test needs to check.
      const relay = instance as unknown as { delivered: WeakMap<WebSocket, number> };
      return {
        frames: sent.map(envelope => envelope.type),
        body: sent.at(-1)?.body,
        delivered: relay.delivered.get(server),
        attachmentKeys: Object.keys(
          z.record(z.string(), z.unknown()).parse(server.deserializeAttachment())
        ).sort(),
      };
    } finally {
      vi.mocked(server.send).mockRestore();
    }
  });
  expect(afterLive).toEqual({
    frames: ['subscribed'],
    body: { seq: 5, cursor: 5 },
    delivered: 5,
    // The persisted attachment keeps the previous release's shape, so a rollback can still parse it.
    attachmentKeys: ['closed', 'reauthNotified', 'subscribed', 'ticket'],
  });
  await fixture.connect('viewer');
  const catchUp = await runInDurableObject(fixture.stub, async (instance, state) => {
    const server = relaySocket(state, saved => saved.ticket.role === 'viewer' && !saved.subscribed);
    const frames: string[] = [];
    captureRelaySend(server, frames);
    try {
      await instance.webSocketMessage(server, JSON.stringify({ type: 'subscribe', afterSeq: 3 }));
      return frames.map(frame => liveEnvelopeSchema.parse(JSON.parse(frame)).type);
    } finally {
      vi.mocked(server.send).mockRestore();
    }
  });
  expect(catchUp).toEqual(['four', 'five', 'subscribed']);
});

it('resumes a reconstructed subscribed socket from its valid cursor without a persisted position', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await subscribe(viewer);
  for (const type of ['one', 'two', 'three']) {
    runner.ws.send(JSON.stringify({ channel: 'events', type, body: type }));
    await viewer.next(type);
  }
  const resumed = await runInDurableObject(fixture.stub, async (_instance, state) => {
    const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
    try {
      const restored = new SessionRelayDO(state, testEnv);
      const initialization = initialize.mock.results.at(-1);
      if (initialization?.type !== 'return')
        throw new Error('Relay initialization was not captured');
      await initialization.value;
      // Reconstruction starts the replay floor at the stored sequence ceiling.
      const floor =
        drizzle(state.storage, { logger: false })
          .select()
          .from(relayState)
          .where(eq(relayState.id, 1))
          .get()?.seq ?? 0;
      const viewerServer = relaySocket(state, saved => saved.ticket.role === 'viewer');
      const runnerServer = relaySocket(state, saved => saved.ticket.role === 'runner');
      const frames: string[] = [];
      captureRelaySend(viewerServer, frames);
      const sent = () => frames.splice(0).map(frame => liveEnvelopeSchema.parse(JSON.parse(frame)));
      try {
        await restored.webSocketMessage(
          viewerServer,
          JSON.stringify({ type: 'subscribe', afterSeq: floor })
        );
        const atFloor = sent().map(envelope => ({ type: envelope.type, body: envelope.body }));
        await restored.webSocketMessage(
          runnerServer,
          JSON.stringify({ channel: 'events', type: 'four', body: 4 })
        );
        await restored.webSocketMessage(
          runnerServer,
          JSON.stringify({ channel: 'events', type: 'five', body: 5 })
        );
        const live = sent().map(envelope => ({ type: envelope.type, seq: envelope.seq }));
        await restored.webSocketMessage(
          viewerServer,
          JSON.stringify({ type: 'subscribe', afterSeq: 3 })
        );
        const belowFloor = sent().map(envelope => envelope.type);
        return { floor, atFloor, live, belowFloor };
      } finally {
        vi.mocked(viewerServer.send).mockRestore();
      }
    } finally {
      initialize.mockRestore();
    }
  });
  expect(resumed.floor).toBeGreaterThan(3);
  expect(resumed.atFloor).toEqual([
    { type: 'subscribed', body: { seq: resumed.floor, cursor: resumed.floor } },
  ]);
  expect(resumed.live).toEqual([
    { type: 'four', seq: resumed.floor + 1 },
    { type: 'five', seq: resumed.floor + 2 },
  ]);
  expect(resumed.belowFloor).toEqual(['reset_required']);
});

it('queues HTTP and socket commands together, delivers in order, dedupes, and removes payloads on ack', async () => {
  const fixture = await setup();
  const controller = await fixture.connect('controller');
  const token = await fixture.ticket('controller');
  expect(
    await (
      await rpcResponse(
        fixture.stub.command({
          ticket: token,
          command: fixture.command('one', { opaque: 'first' }),
        })
      )
    ).json()
  ).toEqual({ commandID: 'one', status: 'queued' });
  controller.ws.send(JSON.stringify(fixture.command('two', { opaque: 'second' })));
  expect((await controller.next('command_status')).body).toMatchObject({
    commandID: 'two',
    status: 'queued',
  });
  expect(
    await (
      await rpcResponse(
        fixture.stub.command({
          ticket: token,
          command: fixture.command('one', { changed: true }),
        })
      )
    ).json()
  ).toMatchObject({ status: 'queued' });
  const runner = await fixture.connect('runner');
  const first = await runner.next('send_message');
  const second = await runner.next('send_message');
  expect(first.body).toMatchObject({
    commandID: 'one',
    payload: { opaque: 'first' },
    liveOnly: false,
  });
  expect(second.body).toMatchObject({ commandID: 'two', payload: { opaque: 'second' } });
  expect((await controller.next('command_status')).body).toMatchObject({
    commandID: 'one',
    status: 'delivered',
  });
  expect((await controller.next('command_status')).body).toMatchObject({
    commandID: 'two',
    status: 'delivered',
  });
  runner.ws.send(JSON.stringify({ type: 'ack', commandID: 'one' }));
  expect((await controller.next('command_status')).body).toMatchObject({
    commandID: 'one',
    status: 'delivered',
  });
  expect(
    await (
      await rpcResponse(fixture.stub.commandStatus({ ticket: token, commandID: 'one' }))
    ).json()
  ).toEqual({ commandID: 'one', status: 'delivered' });
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const row = drizzle(state.storage)
      .select()
      .from(relayCommands)
      .where(eq(relayCommands.command_id, 'one'))
      .get();
    expect(row).toMatchObject({ status: 'delivered', payload: null, bytes: 0 });
  });
});

it('supports controller socket commands without re-reading the inserted row or formatting HTTP', async () => {
  const fixture = await setup();
  const controller = await fixture.connect('controller');
  const statements = await recordStatements(fixture.stub);
  const before = statements().length;
  controller.ws.send(JSON.stringify(fixture.command('direct', { prompt: 'direct' })));
  expect((await controller.next('command_status')).body).toEqual({
    commandID: 'direct',
    status: 'queued',
  });
  const commandLookups = statements()
    .slice(before)
    .filter(
      statement =>
        /^\s*select\b/i.test(statement) &&
        /\bfrom\s+[`"]?relay_commands\b/i.test(statement) &&
        /\bcommand_id\b/i.test(statement)
    );
  expect(commandLookups).toHaveLength(1);
  controller.ws.send(JSON.stringify({ channel: 'commands', type: 'send_message', body: null }));
  expect((await controller.next('error')).body).toEqual({
    code: 'invalid_request',
    message: 'Invalid command frame',
  });
});

it('redelivers unacknowledged queueable commands when the runner reconnects', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('controller');
  await rpcResponse(fixture.stub.command({ ticket: token, command: fixture.command('retry') }));
  const controller = await fixture.connect('controller');
  const runner = await fixture.connect('runner');
  expect((await runner.next('send_message')).body).toMatchObject({ commandID: 'retry' });
  await controller.next('runner_status');
  runner.ws.close();
  expect((await controller.next('runner_status')).body).toEqual({ runnerConnected: false });
  const replacement = await fixture.connect('runner');
  expect((await replacement.next('send_message')).body).toMatchObject({ commandID: 'retry' });
});

it('replays the retained mailbox on reconnect without rewriting delivered rows', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('controller');
  for (const id of ['replay-a', 'replay-b'])
    await rpcResponse(
      fixture.stub.command({ ticket: token, command: fixture.command(id, { prompt: id }) })
    );
  // The probe counts the rows this table writes, so a sweep statement that matches no row adds
  // nothing, and the statement text names the write that does land.
  const statements = await recordStatements(fixture.stub);
  const writes = await countCommandWrites(fixture.stub);
  const beforeFirst = { writes: await writes(), statements: statements().length };
  const runner = await fixture.connect('runner');
  const first = await runner.next('send_message');
  const second = await runner.next('send_message');
  expect(first.body).toMatchObject({ commandID: 'replay-a', payload: { prompt: 'replay-a' } });
  expect(second.body).toMatchObject({ commandID: 'replay-b', payload: { prompt: 'replay-b' } });
  // The first hand-off changes exactly two rows of `relay_commands`, one per retained command, and
  // exactly one batched statement assigns `delivered_at` for both rows. The gated expiry sweep
  // issues no write statements, so the statement text records only the hand-off.
  expect((await writes()) - beforeFirst.writes).toBe(2);
  expect(statements().slice(beforeFirst.statements).filter(recordsDelivery)).toHaveLength(1);
  runner.ws.close();
  const beforeReplay = { writes: await writes(), statements: statements().length };
  const replacement = await fixture.connect('runner');
  const replayFirst = await replacement.next('send_message');
  const replaySecond = await replacement.next('send_message');
  expect(replayFirst.body).toEqual(first.body);
  expect(replaySecond.body).toEqual(second.body);
  // Redelivery is not a state change: the second connection writes no row of `relay_commands`, no
  // statement of it records a delivery, and both rows keep the timestamp the first hand-off wrote.
  expect((await writes()) - beforeReplay.writes).toBe(0);
  expect(statements().slice(beforeReplay.statements).filter(recordsDelivery)).toEqual([]);
  await runInDurableObject(fixture.stub, (_instance, state) => {
    expect(
      drizzle(state.storage)
        .select()
        .from(relayCommands)
        .all()
        .map(row => ({ status: row.status, delivered_at: row.delivered_at }))
    ).toEqual([
      { status: 'delivered', delivered_at: expect.any(Number) },
      { status: 'delivered', delivered_at: expect.any(Number) },
    ]);
  });
});

it('keeps a queued command unrecorded when the runner hand-off send fails, then delivers it later', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('controller');
  await rpcResponse(
    fixture.stub.command({
      ticket: token,
      command: fixture.command('failed-hand-off', { prompt: 'hand-off' }),
    })
  );
  const controller = await fixture.connect('controller');
  const announced = Promise.withResolvers<'announced'>();
  const recordStatus = (event: MessageEvent) => {
    const frame = liveEnvelopeSchema.parse(JSON.parse(String(event.data)));
    if (frame.type === 'command_status') announced.resolve('announced');
  };
  controller.ws.addEventListener('message', recordStatus);
  const runnerToken = await fixture.ticket('runner');
  const originalSend = WebSocket.prototype.send;
  const closed = Promise.withResolvers<CloseEvent>();
  await runInDurableObject(fixture.stub, async instance => {
    // The relay creates the runner socket inside fetch, so only the prototype can fail its send
    // before the hand-off starts. Every other frame passes through untouched.
    const failing = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (
      this: WebSocket,
      raw
    ) {
      if (typeof raw === 'string' && raw.includes('failed-hand-off'))
        throw new Error('Synthetic command transport failure');
      originalSend.call(this, raw);
    });
    try {
      const response = await instance.fetch(
        new Request('https://relay.test/', {
          headers: { upgrade: 'websocket', authorization: `Bearer ${runnerToken}` },
        })
      );
      expect(response.status).toBe(101);
      if (!response.webSocket) throw new Error('Runner did not upgrade');
      response.webSocket.addEventListener('close', closed.resolve, { once: true });
      response.webSocket.accept();
    } finally {
      failing.mockRestore();
    }
  });
  // A transport failure closes the runner instead of recording anything as delivered.
  expect((await closed.promise).code).toBe(1011);
  const stored = () =>
    runInDurableObject(fixture.stub, (_instance, state) =>
      drizzle(state.storage)
        .select()
        .from(relayCommands)
        .where(eq(relayCommands.command_id, 'failed-hand-off'))
        .get()
    );
  expect(await stored()).toMatchObject({
    status: 'queued',
    payload: JSON.stringify({ prompt: 'hand-off' }),
    delivered_at: null,
  });
  // Real 100 ms, not fake timers: the bound covers the runtime's own buffered frame delivery, which
  // a faked clock cannot advance. It only ever exposes an announcement that never arrives.
  const silence = Promise.withResolvers<'timeout'>();
  setTimeout(() => silence.resolve('timeout'), 100);
  expect(await Promise.race([announced.promise, silence.promise])).toBe('timeout');
  controller.ws.removeEventListener('message', recordStatus);
  const replacement = await fixture.connect('runner');
  expect((await replacement.next('send_message')).body).toMatchObject({
    commandID: 'failed-hand-off',
    payload: { prompt: 'hand-off' },
  });
  expect((await controller.next('command_status')).body).toEqual({
    commandID: 'failed-hand-off',
    status: 'delivered',
  });
  expect(await stored()).toMatchObject({
    status: 'delivered',
    payload: JSON.stringify({ prompt: 'hand-off' }),
    delivered_at: expect.any(Number),
  });
});

it('reports expired status when a live-only command hand-off fails and closes the runner', async () => {
  const fixture = await setup();
  const controller = await fixture.connect('controller');
  const runner = await fixture.connect('runner');
  const token = await fixture.ticket('controller');
  const closed = whenClosed(runner.ws);
  const originalSend = WebSocket.prototype.send;
  const failing = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (
    this: WebSocket,
    raw
  ) {
    if (
      typeof raw === 'string' &&
      raw.includes('"channel":"commands"') &&
      raw.includes('live-only-fail')
    )
      throw new Error('Synthetic live-only command transport failure');
    originalSend.call(this, raw);
  });
  try {
    const response = await rpcResponse(
      fixture.stub.command({
        ticket: token,
        command: fixture.command('live-only-fail', { prompt: 'live' }, { liveOnly: true }),
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ commandID: 'live-only-fail', status: 'expired' });
    expect((await controller.next('command_status')).body).toEqual({
      commandID: 'live-only-fail',
      status: 'expired',
    });
  } finally {
    failing.mockRestore();
  }
  expect((await closed).code).toBe(1011);
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const row = drizzle(state.storage)
      .select()
      .from(relayCommands)
      .where(eq(relayCommands.command_id, 'live-only-fail'))
      .get();
    expect(row).toMatchObject({ status: 'expired', payload: null, bytes: 0 });
  });
});

it('sends no frame and changes no row when a runner connects to an empty mailbox', async () => {
  const fixture = await setup();
  const statements = await recordStatements(fixture.stub);
  const writes = await countCommandWrites(fixture.stub);
  const before = { writes: await writes(), statements: statements().length };
  const runner = await fixture.connect('runner');
  // Explicit bound on a real clock: the frame would already have been buffered by the runtime, so a
  // faked clock cannot advance it, and the wait only lets a real `send_message` surface.
  const emptyMailboxWaitMs = 100;
  const silence = Promise.withResolvers<'timeout'>();
  setTimeout(() => silence.resolve('timeout'), emptyMailboxWaitMs);
  const observed = await Promise.race([runner.next('send_message'), silence.promise]);
  expect(observed).toBe('timeout');
  const window = statements().slice(before.statements);
  // The gated expiry sweep writes nothing when no deadline is due, so a connect to an empty
  // mailbox runs neither a delivery write nor an insert.
  expect((await writes()) - before.writes).toBe(0);
  expect(window.filter(recordsDelivery)).toEqual([]);
  expect(
    window.filter(statement => /insert\s+into\s+[`"]?relay_commands/i.test(statement))
  ).toEqual([]);
});

it('skips SQLite and socket scans when cached relay deadlines are not due', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await subscribe(viewer);
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'warm' }));
  await viewer.next('warm');
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const relay = instance as unknown as {
      nextRateExpiryAt: number | null | undefined;
      sweep: (force?: boolean) => void;
      schedule: () => Promise<void>;
    };
    // Clear the viewer's rate window and cached expiry so a minute-boundary crossing cannot make
    // the zero-I/O sweep due during this assertion.
    drizzle(state.storage).delete(relayRates).run();
    relay.nextRateExpiryAt = null;
    const queries = vi.spyOn(state.storage.sql, 'exec');
    const socketReads = vi.spyOn(state, 'getWebSockets');
    try {
      relay.sweep();
      await relay.schedule();
      expect(queries).not.toHaveBeenCalled();
      expect(socketReads).not.toHaveBeenCalled();
    } finally {
      queries.mockRestore();
      socketReads.mockRestore();
    }
  });
});

it('batches mailbox replay updates in bounded chunks of at most 90 commands', async () => {
  const fixture = await setup();
  const now = Date.now();
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    for (let i = 0; i < 95; i++)
      db.insert(relayCommands)
        .values({
          command_id: `chunk-${i}`,
          from: fixture.principal.userID,
          type: 'send_message',
          payload: JSON.stringify({ index: i }),
          bytes: 4,
          live_only: false,
          created_at: now,
          expires_at: now + LIVE_LIMITS.mailboxDefaultMs,
          delivered_at: null,
          status: 'queued',
          finished_at: null,
        })
        .run();
  });
  const statements = await recordStatements(fixture.stub);
  const runner = await fixture.connect('runner');
  for (let i = 0; i < 95; i++) {
    expect((await runner.next('send_message')).body).toMatchObject({ commandID: `chunk-${i}` });
  }
  const delivery = statements().filter(recordsDelivery);
  expect(delivery).toHaveLength(2);
  expect(delivery.every(statement => (statement.match(/\?/g) ?? []).length <= 92)).toBe(true);
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const rows = drizzle(state.storage).select().from(relayCommands).all();
    expect(rows.every(row => row.status === 'delivered' && row.delivered_at !== null)).toBe(true);
  });
});

it('stops a batched mailbox hand-off at the failing command without recording unsent rows', async () => {
  const fixture = await setup();
  const now = Date.now();
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    for (const commandID of ['batch-1', 'batch-2', 'batch-3'])
      db.insert(relayCommands)
        .values({
          command_id: commandID,
          from: fixture.principal.userID,
          type: 'send_message',
          payload: JSON.stringify({ commandID }),
          bytes: 4,
          live_only: false,
          created_at: now,
          expires_at: now + LIVE_LIMITS.mailboxDefaultMs,
          delivered_at: null,
          status: 'queued',
          finished_at: null,
        })
        .run();
  });
  const runnerToken = await fixture.ticket('runner');
  const originalSend = WebSocket.prototype.send;
  const seen: string[] = [];
  const closed = Promise.withResolvers<CloseEvent>();
  await runInDurableObject(fixture.stub, async instance => {
    const failing = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (
      this: WebSocket,
      raw
    ) {
      if (typeof raw === 'string') {
        seen.push(raw);
        if (raw.includes('batch-2')) throw new Error('Synthetic mid-batch transport failure');
      }
      originalSend.call(this, raw);
    });
    try {
      const response = await instance.fetch(
        new Request('https://relay.test/', {
          headers: { upgrade: 'websocket', authorization: `Bearer ${runnerToken}` },
        })
      );
      expect(response.status).toBe(101);
      if (!response.webSocket) throw new Error('Runner did not upgrade');
      response.webSocket.addEventListener('close', closed.resolve, { once: true });
      response.webSocket.accept();
    } finally {
      failing.mockRestore();
    }
  });
  expect((await closed.promise).code).toBe(1011);
  expect(seen.some(raw => raw.includes('batch-1'))).toBe(true);
  expect(seen.some(raw => raw.includes('batch-3'))).toBe(false);
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const rows = drizzle(state.storage)
      .select()
      .from(relayCommands)
      .all()
      .map(row => ({ commandID: row.command_id, status: row.status, delivered: row.delivered_at }));
    expect(rows).toEqual([
      { commandID: 'batch-1', status: 'delivered', delivered: expect.any(Number) },
      { commandID: 'batch-2', status: 'queued', delivered: null },
      { commandID: 'batch-3', status: 'queued', delivered: null },
    ]);
  });
});

it('commits already-sent mailbox commands before runner close cleanup on mid-batch failure', async () => {
  const fixture = await setup();
  const controller = await fixture.connect('controller');
  const observed: Array<{ type: string; body: unknown }> = [];
  const onMessage = (event: MessageEvent) => {
    const frame = liveEnvelopeSchema.parse(JSON.parse(String(event.data)));
    observed.push({ type: frame.type, body: frame.body });
  };
  controller.ws.addEventListener('message', onMessage);
  const now = Date.now();
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    for (const item of [
      { commandID: 'live-1', liveOnly: true },
      { commandID: 'live-2', liveOnly: true },
      { commandID: 'durable-3', liveOnly: false },
    ]) {
      db.insert(relayCommands)
        .values({
          command_id: item.commandID,
          from: fixture.principal.userID,
          type: 'send_message',
          payload: JSON.stringify({ commandID: item.commandID }),
          bytes: 8,
          live_only: item.liveOnly,
          created_at: now,
          expires_at: now + LIVE_LIMITS.mailboxDefaultMs,
          delivered_at: null,
          status: 'queued',
          finished_at: null,
        })
        .run();
    }
  });
  const runnerToken = await fixture.ticket('runner');
  const originalSend = WebSocket.prototype.send;
  const closed = Promise.withResolvers<CloseEvent>();
  await runInDurableObject(fixture.stub, async instance => {
    const failing = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (
      this: WebSocket,
      raw
    ) {
      if (typeof raw === 'string' && raw.includes('"channel":"commands"') && raw.includes('live-2'))
        throw new Error('Synthetic mid-batch live-only transport failure');
      originalSend.call(this, raw);
    });
    try {
      const response = await instance.fetch(
        new Request('https://relay.test/', {
          headers: { upgrade: 'websocket', authorization: `Bearer ${runnerToken}` },
        })
      );
      expect(response.status).toBe(101);
      if (!response.webSocket) throw new Error('Runner did not upgrade');
      response.webSocket.addEventListener('close', closed.resolve, { once: true });
      response.webSocket.accept();
    } finally {
      failing.mockRestore();
    }
  });
  expect((await closed.promise).code).toBe(1011);
  // Wait for the final runner_status frame to arrive on the controller socket.
  expect((await controller.next('runner_status')).body).toEqual({ runnerConnected: false });
  controller.ws.removeEventListener('message', onMessage);
  expect(observed).toEqual([
    { type: 'command_status', body: { commandID: 'live-1', status: 'delivered' } },
    { type: 'command_status', body: { commandID: 'live-2', status: 'expired' } },
    { type: 'runner_status', body: { runnerConnected: false } },
  ]);
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const rows = drizzle(state.storage)
      .select()
      .from(relayCommands)
      .all()
      .map(row => ({
        commandID: row.command_id,
        status: row.status,
        delivered: row.delivered_at !== null,
        hasPayload: row.payload !== null,
      }));
    expect(rows).toEqual([
      { commandID: 'live-1', status: 'delivered', delivered: true, hasPayload: false },
      { commandID: 'live-2', status: 'expired', delivered: false, hasPayload: false },
      { commandID: 'durable-3', status: 'queued', delivered: false, hasPayload: true },
    ]);
  });
});

it('removes failed control sockets from attachment caches and prunes stale entries on sweep', async () => {
  const fixture = await setup();
  const viewer = await fixture.connect('viewer');
  const closed = whenClosed(viewer.ws);
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const db = drizzle(state.storage);
    const server = relaySocket(state, attachment => attachment.ticket.role === 'viewer');
    const relay = instance as unknown as {
      attachments: Map<WebSocket, unknown>;
      earliestSocketExpAt: number | null;
      earliestViewerExpAt: number | null;
      earliestReauthAt: number | null;
      watchSerial: Promise<void>;
      sweep: (force?: boolean) => void;
      schedule: () => Promise<void>;
    };
    await relay.watchSerial;
    db.delete(relayRates).where(gte(relayRates.count, 0)).run();
    db.delete(relayWatches).where(gte(relayWatches.user_id, '')).run();
    // Place the viewer inside the reauth window so alarm() sends reauth_required.
    setSocketExpiry(instance, state, Math.floor(Date.now() / 1000) + 5);
    const failing = vi.spyOn(server, 'send').mockImplementation(() => {
      throw new Error('Synthetic control transport failure');
    });
    try {
      await instance.alarm();
    } finally {
      failing.mockRestore();
    }
    expect(relay.attachments.size).toBe(0);
    expect(relay.earliestSocketExpAt).toBeNull();
    expect(relay.earliestViewerExpAt).toBeNull();
    expect(relay.earliestReauthAt).toBeNull();
    // Alarm must not enter a 1ms loop for the failed socket; only the 75s watch refresh remains
    // until watch(false) completes.
    const scheduledAfterFailure = await state.storage.getAlarm();
    expect(scheduledAfterFailure === null || scheduledAfterFailure > Date.now() + 10_000).toBe(
      true
    );
    await relay.watchSerial;
    await relay.schedule();
    expect(await state.storage.getAlarm()).toBeNull();
  });
  expect((await closed).code).toBe(1011);

  // Verify sweep() prunes stale attachment entries not present in ctx.getWebSockets() and restores
  // the zero-I/O gate once pruned.
  const staleFixture = await setup();
  await staleFixture.connect('runner');
  await runInDurableObject(staleFixture.stub, async (instance, state) => {
    const relay = instance as unknown as {
      attachments: Map<WebSocket, unknown>;
      earliestSocketExpAt: number | null;
      recomputeSocketDeadlines: () => void;
      sweep: (force?: boolean) => void;
      schedule: () => Promise<void>;
    };
    const fakeSocket = {} as WebSocket;
    relay.attachments.set(fakeSocket, {
      ticket: {
        version: 1,
        aud: 'session-relay',
        env: 'test',
        tenant: staleFixture.principal.tenant,
        sessionID: staleFixture.sessionID,
        userID: staleFixture.principal.userID,
        role: 'viewer',
        exp: Math.floor(Date.now() / 1000) - 10,
        iat: Math.floor(Date.now() / 1000) - 60,
      },
      subscribed: false,
      reauthNotified: false,
      closed: false,
    });
    relay.recomputeSocketDeadlines();
    expect(relay.earliestSocketExpAt).not.toBeNull();
    relay.sweep();
    expect(relay.attachments.has(fakeSocket)).toBe(false);
    expect(relay.earliestSocketExpAt).toBeGreaterThan(Date.now());
    const queries = vi.spyOn(state.storage.sql, 'exec');
    const socketReads = vi.spyOn(state, 'getWebSockets');
    try {
      relay.sweep();
      await relay.schedule();
      expect(queries).not.toHaveBeenCalled();
      expect(socketReads).not.toHaveBeenCalled();
    } finally {
      queries.mockRestore();
      socketReads.mockRestore();
    }
  });
});

it('rejects offline liveOnly commands and clears delivered payloads without replaying after disconnection', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('controller');
  expect(
    (
      await rpcResponse(
        fixture.stub.command({
          ticket: token,
          command: fixture.command('offline', null, { liveOnly: true }),
        })
      )
    ).status
  ).toBe(409);
  const controller = await fixture.connect('controller');
  const runner = await fixture.connect('runner');
  await controller.next('runner_status');
  await rpcResponse(
    fixture.stub.command({
      ticket: token,
      command: fixture.command('approval', { approvalID: 'a' }, { liveOnly: true }),
    })
  );
  expect((await runner.next('send_message')).body).toMatchObject({
    commandID: 'approval',
    liveOnly: true,
  });
  runner.ws.close();
  expect((await controller.next('command_status')).body).toEqual({
    commandID: 'approval',
    status: 'delivered',
  });
  expect((await controller.next('runner_status')).body).toEqual({ runnerConnected: false });
  await runInDurableObject(fixture.stub, (_instance, state) => {
    expect(
      drizzle(state.storage)
        .select()
        .from(relayCommands)
        .where(eq(relayCommands.command_id, 'approval'))
        .get()
    ).toMatchObject({
      status: 'delivered',
      payload: null,
      bytes: 0,
      delivered_at: expect.any(Number),
    });
  });
  expect(
    await (
      await rpcResponse(fixture.stub.commandStatus({ ticket: token, commandID: 'approval' }))
    ).json()
  ).toMatchObject({ status: 'delivered' });
});

it('validates TTL, expires opaque payloads on alarms, and retains only bounded status tombstones', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('controller');
  for (const ttlMs of [0, -1, LIVE_LIMITS.mailboxMaxMs + 1]) {
    expect(
      (
        await rpcResponse(
          fixture.stub.command({
            ticket: token,
            command: fixture.command(`bad-${ttlMs}`, null, { ttlMs }),
          })
        )
      ).status
    ).toBe(400);
  }
  const before = Date.now();
  await rpcResponse(fixture.stub.command({ ticket: token, command: fixture.command('default') }));
  await rpcResponse(
    fixture.stub.command({
      ticket: token,
      command: fixture.command('max', null, { ttlMs: LIVE_LIMITS.mailboxMaxMs }),
    })
  );
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    const row = db
      .select()
      .from(relayCommands)
      .where(eq(relayCommands.command_id, 'default'))
      .get();
    expect(row?.expires_at).toBeGreaterThanOrEqual(before + LIVE_LIMITS.mailboxDefaultMs);
    db.update(relayCommands)
      .set({ expires_at: Date.now() - 1 })
      .where(eq(relayCommands.command_id, 'default'))
      .run();
  });
  await runDurableObjectAlarm(fixture.stub);
  expect(
    await (
      await rpcResponse(fixture.stub.commandStatus({ ticket: token, commandID: 'default' }))
    ).json()
  ).toMatchObject({ status: 'expired' });
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    expect(
      db.select().from(relayCommands).where(eq(relayCommands.command_id, 'default')).get()
    ).toMatchObject({ payload: null, bytes: 0 });
    db.update(relayCommands)
      .set({ finished_at: Date.now() - LIVE_LIMITS.mailboxMaxMs - 1 })
      .where(eq(relayCommands.command_id, 'default'))
      .run();
  });
  await runDurableObjectAlarm(fixture.stub);
  expect(
    (await rpcResponse(fixture.stub.commandStatus({ ticket: token, commandID: 'default' }))).status
  ).toBe(404);
});

it('enforces mailbox item and byte limits without dropping existing commands', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('controller');
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    const rows = Array.from({ length: LIVE_LIMITS.mailboxItems }, (_, i) => ({
      command_id: `existing-${i}`,
      from: 'owner',
      type: 'opaque',
      payload: '{}',
      bytes: 2,
      live_only: false,
      created_at: Date.now(),
      expires_at: Date.now() + 60_000,
      status: 'queued' as const,
      finished_at: null,
    }));
    for (const row of rows) db.insert(relayCommands).values(row).run();
  });
  expect(
    (
      await rpcResponse(
        fixture.stub.command({ ticket: token, command: fixture.command('overflow') })
      )
    ).status
  ).toBe(503);
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    db.delete(relayCommands).where(gte(relayCommands.ordinal, 0)).run();
    db.insert(relayCommands)
      .values({
        command_id: 'full-bytes',
        from: 'owner',
        type: 'opaque',
        payload: '{}',
        bytes: LIVE_LIMITS.mailboxBytes,
        live_only: false,
        created_at: Date.now(),
        expires_at: Date.now() + 60_000,
        status: 'queued',
        finished_at: null,
      })
      .run();
  });
  expect(
    (
      await rpcResponse(
        fixture.stub.command({ ticket: token, command: fixture.command('overflow-bytes') })
      )
    ).status
  ).toBe(503);
});

it('evicts old finished receipts before admitting new commands, never queued payloads', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('controller');
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    const now = Date.now();
    for (let i = 0; i < LIVE_LIMITS.mailboxItems; i++) {
      db.insert(relayCommands)
        .values({
          command_id: `receipt-${i}`,
          from: 'owner',
          type: 'opaque',
          payload: i === 0 ? '{}' : null,
          bytes: i === 0 ? 2 : 0,
          live_only: false,
          created_at: now,
          expires_at: now + 60_000,
          status: i === 0 ? 'queued' : 'delivered',
          finished_at: i === 0 ? null : now - i,
        })
        .run();
    }
  });
  expect(
    (await rpcResponse(fixture.stub.command({ ticket: token, command: fixture.command('new') })))
      .status
  ).toBe(200);
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const rows = drizzle(state.storage).select().from(relayCommands).all();
    expect(rows).toHaveLength(LIVE_LIMITS.mailboxItems);
    expect(rows.find(row => row.command_id === 'receipt-0')?.payload).toBe('{}');
    expect(
      rows.find(row => row.command_id === `receipt-${LIVE_LIMITS.mailboxItems - 1}`)
    ).toBeUndefined();
    expect(rows.find(row => row.command_id === 'new')?.status).toBe('queued');
  });
});

it('enforces shared per-user role limits across sockets, reconnects, and HTTP', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('controller');
  const controller = await fixture.connect('controller');
  await runInDurableObject(fixture.stub, (_instance, state) => {
    drizzle(state.storage)
      .insert(relayRates)
      .values({
        key: JSON.stringify([fixture.principal.userID, 'controller', 'write']),
        window: Math.floor(Date.now() / 60_000),
        count: LIVE_LIMITS.rates.controller,
      })
      .onConflictDoUpdate({ target: relayRates.key, set: { count: LIVE_LIMITS.rates.controller } })
      .run();
  });
  expect(
    (
      await rpcResponse(
        fixture.stub.command({ ticket: token, command: fixture.command('limited') })
      )
    ).status
  ).toBe(429);
  controller.ws.send(JSON.stringify(fixture.command('also-limited')));
  expect((await controller.next('error')).body).toEqual({ code: 'rate_limit_exceeded' });
  expect(
    (
      await fixture.stub.fetch(
        new Request('https://relay.test/', {
          headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
        })
      )
    ).status
  ).toBe(429);
});

it('caps viewer/controller sockets at 100 and rejects binary and oversized messages', async () => {
  const fixture = await setup();
  // Each connection consumes the same viewer rate budget, below the 120/minute bound.
  for (let i = 0; i < LIVE_LIMITS.viewers; i++)
    await fixture.connect(i % 2 === 0 ? 'viewer' : 'controller');
  expect(
    (
      await fixture.stub.fetch(
        new Request('https://relay.test/', {
          headers: {
            upgrade: 'websocket',
            authorization: `Bearer ${await fixture.ticket('viewer')}`,
          },
        })
      )
    ).status
  ).toBe(503);
  const runner = await fixture.connect('runner');
  const closed = whenClosed(runner.ws);
  runner.ws.send(new Uint8Array([1, 2]).buffer);
  expect((await closed).code).toBe(1009);
  const replacement = await fixture.connect('runner');
  const oversized = whenClosed(replacement.ws);
  replacement.ws.send('x'.repeat(LIVE_LIMITS.messageBytes + 1));
  expect((await oversized).code).toBe(1009);
});

it('prevents viewers publishing commands and controllers acknowledging their own mailbox', async () => {
  const fixture = await setup();
  const viewer = await fixture.connect('viewer');
  const controller = await fixture.connect('controller');
  viewer.ws.send(JSON.stringify(fixture.command('forbidden')));
  expect((await viewer.next('error')).body).toEqual({ code: 'forbidden' });
  expect(
    (
      await rpcResponse(
        fixture.stub.command({
          ticket: await fixture.ticket('viewer'),
          command: fixture.command('http-forbidden'),
        })
      )
    ).status
  ).toBe(403);
  controller.ws.send(JSON.stringify({ type: 'ack', commandID: 'forbidden' }));
  expect((await controller.next('error')).body).toEqual({ code: 'forbidden' });
  controller.ws.send(JSON.stringify({ channel: 'events', type: 'spoof', body: null }));
  expect((await controller.next('error')).body).toMatchObject({ code: 'invalid_request' });
});

it('reauthorizes matching scope and rejects a role or session change', async () => {
  const fixture = await setup();
  const viewer = await fixture.connect('viewer');
  viewer.ws.send(JSON.stringify({ type: 'reauth', ticket: await fixture.ticket('viewer') }));
  expect((await viewer.next('reauthorized')).body).toMatchObject({ expiresAt: expect.any(String) });
  const closed = whenClosed(viewer.ws);
  viewer.ws.send(JSON.stringify({ type: 'reauth', ticket: await fixture.ticket('controller') }));
  expect((await closed).code).toBe(1008);
  const another = await fixture.connect('viewer');
  const otherClosed = whenClosed(another.ws);
  another.ws.send(
    JSON.stringify({
      type: 'reauth',
      ticket: await fixture.ticket('viewer', fixture.principal, newSessionID()),
    })
  );
  expect((await otherClosed).code).toBe(1008);
});

it('signals reauth deadlines and closes expired sockets on alarms and active events', async () => {
  const fixture = await setup();
  const viewer = await fixture.connect('viewer');
  await runInDurableObject(fixture.stub, (instance, state) => {
    setSocketExpiry(instance, state, Math.floor(Date.now() / 1000) + 5);
  });
  await runDurableObjectAlarm(fixture.stub);
  expect((await viewer.next('reauth_required')).body).toMatchObject({
    expiresAt: expect.any(String),
  });
  await runInDurableObject(fixture.stub, (instance, state) => {
    setSocketExpiry(instance, state, Math.floor(Date.now() / 1000) - 1);
  });
  const expired = whenClosed(viewer.ws);
  viewer.ws.send(JSON.stringify({ type: 'subscribe', afterSeq: 0 }));
  expect((await expired).code).toBe(1008);
  const next = await fixture.connect('viewer');
  const alarmExpired = whenClosed(next.ws);
  await runInDurableObject(fixture.stub, (instance, state) => {
    setSocketExpiry(instance, state, Math.floor(Date.now() / 1000) - 1);
  });
  await runDurableObjectAlarm(fixture.stub);
  expect((await alarmExpired).code).toBe(1008);
});

it('notifies Presence on first controller attach and last viewer leave', async () => {
  const fixture = await setup();
  const request = new Request('https://presence.test/ticket', {
    headers: { authorization: `Bearer ${await grant(fixture.principal)}` },
  });
  const token = (
    await mintTicket(request, testEnv, fixture.principal, 'session-presence', 'runner')
  ).ticket;
  const presence = getPresenceStub(testEnv, fixture.principal.userID);
  const response = await presence.fetch(
    new Request('https://presence.test/', {
      headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
    })
  );
  if (!response.webSocket) throw new Error('Missing presence WebSocket');
  const runner = inbox(response.webSocket);
  await runner.next('hello');
  runner.ws.send(
    JSON.stringify({
      type: 'heartbeat',
      instanceID: 'watch-instance',
      advertisement: {
        name: 'test',
        projectName: 'isolated',
        version: '2',
        kind: 'cli',
        startedAt: Date.now(),
        gitBranch: 'test',
        capabilities: [],
        sessions: [fixture.sessionID],
      },
    })
  );
  await runner.next('heartbeat_ack');
  const controller = await fixture.connect('controller');
  expect((await runner.next('watch')).body).toMatchObject({
    sessionID: fixture.sessionID,
    watching: true,
  });
  await runInDurableObject(fixture.stub, instance => {
    const relay = instance as unknown as { watchRefreshAt: number };
    relay.watchRefreshAt = Date.now();
  });
  await runDurableObjectAlarm(fixture.stub);
  expect((await runner.next('watch')).body).toMatchObject({
    sessionID: fixture.sessionID,
    watching: true,
  });
  controller.ws.close();
  expect((await runner.next('watch')).body).toMatchObject({
    sessionID: fixture.sessionID,
    watching: false,
  });
});

it('rejects query-string tickets and negotiates the browser ticket subprotocol', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('viewer');
  expect(
    (
      await fixture.stub.fetch(
        new Request(`https://relay.test/?ticket=${token}`, {
          headers: { upgrade: 'websocket' },
        })
      )
    ).status
  ).toBe(401);
  const protocol = `kilo-session-ticket.${token}`;
  const response = await fixture.stub.fetch(
    new Request('https://relay.test/', {
      headers: { upgrade: 'websocket', 'Sec-WebSocket-Protocol': protocol },
    })
  );
  expect(response.status).toBe(101);
  expect(response.headers.get('Sec-WebSocket-Protocol')).toBe(protocol);
  if (!response.webSocket) throw new Error('Missing browser WebSocket');
  await inbox(response.webSocket).next('hello');
});

it('defaults missing event/command bodies to null and returns delivered on live handoff', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await subscribe(viewer);
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'bodyless' }));
  expect((await viewer.next('bodyless')).body).toBeNull();
  const response = await rpcResponse(
    fixture.stub.command({
      ticket: await fixture.ticket('controller'),
      command: { channel: 'commands', type: 'interrupt', commandID: 'bodyless-command' },
    })
  );
  expect(await response.json()).toEqual({ commandID: 'bodyless-command', status: 'delivered' });
  const command = await runner.next('interrupt');
  expect(command.body).toMatchObject({ payload: null, expiresAt: expect.any(String) });
});

it('reserves sequence blocks and makes steady-state runner events query/write free', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await subscribe(viewer);
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'warm', body: null }));
  await viewer.next('warm');
  let checkStorage: (() => void) | undefined;
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const queries = vi.spyOn(state.storage.sql, 'exec');
    const alarmWrites = vi.spyOn(state.storage, 'setAlarm');
    const alarmDeletes = vi.spyOn(state.storage, 'deleteAlarm');
    const attachmentReads = state.getWebSockets().map(ws => vi.spyOn(ws, 'deserializeAttachment'));
    checkStorage = () => {
      expect(queries).not.toHaveBeenCalled();
      expect(alarmWrites).not.toHaveBeenCalled();
      expect(alarmDeletes).not.toHaveBeenCalled();
      for (const reads of attachmentReads) expect(reads).not.toHaveBeenCalled();
      queries.mockRestore();
      alarmWrites.mockRestore();
      alarmDeletes.mockRestore();
      for (const reads of attachmentReads) reads.mockRestore();
    };
  });
  for (let i = 0; i < 20; i++) {
    runner.ws.send(JSON.stringify({ channel: 'events', type: 'steady', body: i }));
    await viewer.next('steady');
  }
  if (!checkStorage) throw new Error('Storage instrumentation was not installed');
  checkStorage();
  await runInDurableObject(fixture.stub, (instance, state) => {
    expect(drizzle(state.storage).select().from(relayState).get()?.seq).toBe(1024);
    const memory = instance as unknown as { seq: number };
    memory.seq = 1024;
  });
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'next-block' }));
  expect(await viewer.next('next-block')).toMatchObject({ seq: 1025 });
  await runInDurableObject(fixture.stub, (_instance, state) => {
    expect(drizzle(state.storage).select().from(relayState).get()?.seq).toBe(2048);
  });
});

it('gives status polling an independent durable rate budget', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('controller');
  await runInDurableObject(fixture.stub, (_instance, state) => {
    drizzle(state.storage)
      .insert(relayRates)
      .values({
        key: JSON.stringify([fixture.principal.userID, 'controller', 'status']),
        window: Math.floor(Date.now() / 60_000),
        count: LIVE_LIMITS.rates.controller,
      })
      .run();
  });
  expect(
    (
      await rpcResponse(
        fixture.stub.command({ ticket: token, command: fixture.command('send-budget') })
      )
    ).status
  ).toBe(200);
  expect(
    (await rpcResponse(fixture.stub.commandStatus({ ticket: token, commandID: 'send-budget' })))
      .status
  ).toBe(429);
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    db.update(relayRates)
      .set({ count: 0 })
      .where(eq(relayRates.key, JSON.stringify([fixture.principal.userID, 'controller', 'status'])))
      .run();
    db.update(relayRates)
      .set({ count: LIVE_LIMITS.rates.controller })
      .where(eq(relayRates.key, JSON.stringify([fixture.principal.userID, 'controller', 'write'])))
      .run();
  });
  expect(
    (await rpcResponse(fixture.stub.commandStatus({ ticket: token, commandID: 'send-budget' })))
      .status
  ).toBe(200);
  expect(
    (
      await rpcResponse(
        fixture.stub.command({ ticket: token, command: fixture.command('limited-send') })
      )
    ).status
  ).toBe(429);
});

it('retains delivered status when an unacknowledged handed-off payload reaches TTL', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const token = await fixture.ticket('controller');
  expect(
    await (
      await rpcResponse(
        fixture.stub.command({ ticket: token, command: fixture.command('late-ack') })
      )
    ).json()
  ).toMatchObject({ status: 'delivered' });
  await runner.next('send_message');
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    expect(
      db.select().from(relayCommands).where(eq(relayCommands.command_id, 'late-ack')).get()
    ).toMatchObject({
      status: 'delivered',
      delivered_at: expect.any(Number),
      payload: expect.any(String),
    });
    db.update(relayCommands)
      .set({ expires_at: Date.now() - 1 })
      .where(eq(relayCommands.command_id, 'late-ack'))
      .run();
  });
  await runDurableObjectAlarm(fixture.stub);
  expect(
    await (
      await rpcResponse(fixture.stub.commandStatus({ ticket: token, commandID: 'late-ack' }))
    ).json()
  ).toEqual({ commandID: 'late-ack', status: 'delivered' });
  await runInDurableObject(fixture.stub, (_instance, state) => {
    expect(
      drizzle(state.storage)
        .select()
        .from(relayCommands)
        .where(eq(relayCommands.command_id, 'late-ack'))
        .get()
    ).toMatchObject({ payload: null, bytes: 0, status: 'delivered' });
  });
  runner.ws.send(JSON.stringify({ type: 'ack', commandID: 'late-ack' }));
});

it('reports watch admission failures to viewers without rejected deferred work', async () => {
  const fixture = await setup();
  let originalEnv: Env | undefined;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await runInDurableObject(fixture.stub, instance => {
    const exposed = instance as unknown as { env: Env };
    originalEnv = exposed.env;
    const namespace = exposed.env.SESSION_PRESENCE_DO;
    exposed.env = {
      ...exposed.env,
      SESSION_PRESENCE_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          watch: async () => {
            throw new Error('Synthetic watch budget exhausted');
          },
        }),
      } as unknown as Env['SESSION_PRESENCE_DO'],
    };
  });
  const viewer = await fixture.connect('viewer');
  expect((await viewer.next('error')).body).toMatchObject({ code: 'watch_unavailable' });
  await runInDurableObject(fixture.stub, (instance, state) => {
    expect(drizzle(state.storage).select().from(relayWatches).all()).toHaveLength(1);
    if (!originalEnv) throw new Error('Original relay environment was not captured');
    const exposed = instance as unknown as { env: Env };
    exposed.env = originalEnv;
  });
});

it('permanently purges payloads, sockets, rate budgets, and persisted watch cleanup intents', async () => {
  const fixture = await setup();
  const token = await fixture.ticket('controller');
  const viewerToken = await fixture.ticket('viewer');
  const runner = await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await rpcResponse(fixture.stub.command({ ticket: token, command: fixture.command('purged') }));
  await runner.next('send_message');
  const runnerClosed = whenClosed(runner.ws);
  const viewerClosed = whenClosed(viewer.ws);
  await fixture.stub.purge();
  expect((await runnerClosed).code).toBe(4001);
  expect((await viewerClosed).code).toBe(4001);
  await fixture.stub.purge();
  await runInDurableObject(fixture.stub, (_instance, state) => {
    const db = drizzle(state.storage);
    expect(db.select().from(relayState).get()).toMatchObject({ seq: 0, purged: true });
    expect(db.select().from(relayCommands).all()).toEqual([]);
    expect(db.select().from(relayRates).all()).toEqual([]);
    expect(db.select().from(relayWatches).all()).toEqual([]);
  });
  expect(
    (
      await fixture.stub.fetch(
        new Request('https://relay.test/', {
          headers: { upgrade: 'websocket', authorization: `Bearer ${viewerToken}` },
        })
      )
    ).status
  ).toBe(401);
  expect(
    (
      await rpcResponse(
        fixture.stub.command({ ticket: token, command: fixture.command('cannot-repopulate') })
      )
    ).status
  ).toBe(403);
  expect(
    (await rpcResponse(fixture.stub.commandStatus({ ticket: token, commandID: 'purged' }))).status
  ).toBe(403);
});

it('fences fetch, command, and status calls already awaiting ticket verification when purged', async () => {
  for (const operation of ['fetch', 'command', 'status'] as const) {
    const fixture = await setup();
    const token = await fixture.ticket('controller');
    await runInDurableObject(fixture.stub, async (instance, state) => {
      const exposed = instance as unknown as {
        authorize: (ticket: string) => Promise<LiveTicket | undefined>;
      };
      const original = exposed.authorize.bind(exposed);
      exposed.authorize = async ticket => {
        const value = await original(ticket);
        await instance.purge();
        return value;
      };
      try {
        let waiting: Promise<Response>;
        if (operation === 'fetch') {
          waiting = instance.fetch(
            new Request('https://relay.test/', {
              headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
            })
          );
        } else if (operation === 'command') {
          waiting = instance.command({ ticket: token, command: fixture.command('inflight') });
        } else {
          waiting = instance.commandStatus({ ticket: token, commandID: 'inflight' });
        }
        expect((await waiting).status).toBe(operation === 'fetch' ? 401 : 403);
        expect(drizzle(state.storage).select().from(relayCommands).all()).toEqual([]);
        expect(state.getWebSockets()).toHaveLength(0);
      } finally {
        exposed.authorize = original;
      }
    });
  }
});

it('retains failed watch cleanup for an idempotent purge retry after sockets are gone', async () => {
  const fixture = await setup();
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const calls: boolean[] = [];
    let fail = true;
    drizzle(state.storage)
      .insert(relayWatches)
      .values({
        user_id: fixture.principal.userID,
        tenant: fixture.principal.tenant,
        session_id: fixture.sessionID,
      })
      .run();
    const exposed = instance as unknown as { env: Env };
    const namespace = exposed.env.SESSION_PRESENCE_DO;
    exposed.env = {
      ...exposed.env,
      SESSION_PRESENCE_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          watch: async ({ watching }: { watching: boolean }) => {
            calls.push(watching);
            if (fail) throw new Error('Synthetic failed watch cleanup');
          },
        }),
      } as unknown as Env['SESSION_PRESENCE_DO'],
    };
    try {
      await expect(instance.purge()).rejects.toThrow('Synthetic failed watch cleanup');
      expect(drizzle(state.storage).select().from(relayWatches).all()).toHaveLength(1);
      expect(drizzle(state.storage).select().from(relayState).get()?.purged).toBe(true);
      fail = false;
      await instance.purge();
      expect(calls).toEqual([false, false]);
      expect(drizzle(state.storage).select().from(relayWatches).all()).toEqual([]);
    } finally {
      exposed.env = { ...exposed.env, SESSION_PRESENCE_DO: namespace };
    }
  });
});

it('keeps runner-only relays alarm-free and enforces expiry on the next active message', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  await runInDurableObject(fixture.stub, async (instance, state) => {
    setSocketExpiry(instance, state, Math.floor(Date.now() / 1000) + 120);
    const relay = instance as unknown as { schedule: () => Promise<void> };
    await relay.schedule();
    expect(await state.storage.getAlarm()).toBeNull();
    expect(drizzle(state.storage).select().from(relayRates).all()).toEqual([]);
  });
  const expired = whenClosed(runner.ws);
  await runInDurableObject(fixture.stub, (instance, state) => {
    setSocketExpiry(instance, state, Math.floor(Date.now() / 1000) - 1);
  });
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'expired' }));
  expect((await expired).code).toBe(1008);
  await runInDurableObject(fixture.stub, async (_instance, state) => {
    expect(await state.storage.getAlarm()).toBeNull();
  });
});

it('replaces a runner without a false offline flap and still discards liveOnly payloads', async () => {
  const fixture = await setup();
  const viewer = await fixture.connect('viewer');
  const original = await fixture.connect('runner');
  expect((await viewer.next('runner_status')).body).toEqual({ runnerConnected: true });
  await rpcResponse(
    fixture.stub.command({
      ticket: await fixture.ticket('controller'),
      command: fixture.command('replace-live', null, { liveOnly: true }),
    })
  );
  await original.next('send_message');
  const replaced = whenClosed(original.ws);
  await fixture.connect('runner');
  expect((await replaced).code).toBe(4009);
  expect((await viewer.next('runner_status')).body).toEqual({ runnerConnected: true });
  await runInDurableObject(fixture.stub, (_instance, state) => {
    expect(
      drizzle(state.storage)
        .select()
        .from(relayCommands)
        .where(eq(relayCommands.command_id, 'replace-live'))
        .get()
    ).toMatchObject({ status: 'delivered', payload: null });
  });
});

it('rebuilds attachment caches from hibernation metadata and keeps subscription/reauth state coherent', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await subscribe(viewer);
  await runInDurableObject(fixture.stub, (instance, state) => {
    const relay = instance as unknown as {
      attachments: Map<WebSocket, unknown>;
      attachment: (ws: WebSocket) => unknown;
    };
    relay.attachments.clear();
    for (const ws of state.getWebSockets()) relay.attachment(ws);
    expect(relay.attachments.size).toBe(2);
  });
  viewer.ws.send(JSON.stringify({ type: 'reauth', ticket: await fixture.ticket('viewer') }));
  await viewer.next('reauthorized');
  runner.ws.send(JSON.stringify({ channel: 'events', type: 'cached' }));
  expect(await viewer.next('cached')).toMatchObject({ seq: 1, body: null });
  await runInDurableObject(fixture.stub, instance => {
    const relay = instance as unknown as {
      attachments: Map<
        WebSocket,
        { ticket: { role: string }; subscribed: boolean; reauthNotified: boolean }
      >;
    };
    const state = [...relay.attachments.values()].find(
      attachment => attachment.ticket.role === 'viewer'
    );
    expect(state).toMatchObject({ subscribed: true, reauthNotified: false });
  });
  const closed = whenClosed(viewer.ws);
  viewer.ws.close();
  await closed;
  await runInDurableObject(fixture.stub, instance => {
    const relay = instance as unknown as { attachments: Map<WebSocket, unknown> };
    expect(relay.attachments.size).toBe(1);
  });
});

it('recomputes cached socket deadlines when persisting a live attachment rejects', async () => {
  const fixture = await setup();
  await fixture.connect('viewer');
  await runInDurableObject(fixture.stub, (instance, state) => {
    const relay = instance as unknown as {
      attachments: Map<
        WebSocket,
        { ticket: { exp: number }; reauthNotified: boolean; closed: boolean }
      >;
      earliestViewerExpAt: number | null;
      earliestReauthAt: number | null;
      saveAttachment: (ws: WebSocket, state: unknown) => boolean;
    };
    const ws = state.getWebSockets()[0];
    const attachment = ws && relay.attachments.get(ws);
    if (!ws || !attachment) throw new Error('Missing viewer attachment');
    vi.spyOn(ws, 'serializeAttachment').mockImplementation(() => {
      throw new Error('Socket closed during attachment persistence');
    });
    const exp = Math.floor(Date.now() / 1000) + 120;
    attachment.ticket.exp = exp;
    attachment.reauthNotified = true;
    expect(relay.saveAttachment(ws, attachment)).toBe(false);
    expect(relay.earliestViewerExpAt).toBe(exp * 1000);
    expect(relay.earliestReauthAt).toBeNull();
  });
});

it('hydrates hibernated sockets before sweeping, broadcasting, and scheduling', async () => {
  const fixture = await setup();
  await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await subscribe(viewer);
  const now = Date.now();
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const db = drizzle(state.storage);
    db.insert(relayCommands)
      .values({
        command_id: 'cold-live-only',
        from: fixture.principal.userID,
        type: 'send_message',
        payload: JSON.stringify({ cold: true }),
        bytes: 12,
        live_only: true,
        created_at: now,
        expires_at: now + LIVE_LIMITS.mailboxDefaultMs,
        delivered_at: null,
        status: 'queued',
        finished_at: null,
      })
      .run();
    const relay = instance as unknown as {
      attachments: Map<WebSocket, unknown>;
      socketsHydrated: boolean;
      earliestSocketExpAt: number | null;
      earliestViewerExpAt: number | null;
      earliestReauthAt: number | null;
      runnerConnected: boolean;
      hasWatches: boolean | undefined;
      nextCommandExpiryAt: number | null | undefined;
      nextReceiptExpiryAt: number | null | undefined;
      nextRateExpiryAt: number | null | undefined;
      hasLiveOnlyPayload: boolean | undefined;
      sweep: () => void;
      schedule: () => Promise<void>;
      broadcastControl: (type: string, body: unknown) => void;
    };
    const resetCaches = () => {
      relay.attachments.clear();
      relay.socketsHydrated = false;
      relay.earliestSocketExpAt = null;
      relay.earliestViewerExpAt = null;
      relay.earliestReauthAt = null;
      relay.runnerConnected = false;
      relay.hasWatches = undefined;
      relay.nextCommandExpiryAt = undefined;
      relay.nextReceiptExpiryAt = undefined;
      relay.nextRateExpiryAt = undefined;
      relay.hasLiveOnlyPayload = undefined;
    };

    resetCaches();
    const viewerServer = relaySocket(state, attachment => attachment.ticket.role === 'viewer');
    const frames: string[] = [];
    captureRelaySend(viewerServer, frames);
    relay.broadcastControl('runner_status', { runnerConnected: true });
    const frame = liveEnvelopeSchema.parse(JSON.parse(frames[0] ?? '{}'));
    expect(frame).toMatchObject({ channel: 'control', type: 'runner_status' });

    resetCaches();
    relay.sweep();
    const command = db
      .select()
      .from(relayCommands)
      .where(eq(relayCommands.command_id, 'cold-live-only'))
      .get();
    expect(command).toMatchObject({ status: 'queued' });

    db.delete(relayCommands).where(gte(relayCommands.ordinal, 0)).run();
    db.delete(relayWatches).where(gte(relayWatches.user_id, '')).run();
    resetCaches();
    await relay.schedule();
    expect(relay.earliestViewerExpAt).not.toBeNull();
    expect(await state.storage.getAlarm()).not.toBeNull();
  });

  const offline = await setup();
  await runInDurableObject(offline.stub, (instance, state) => {
    const db = drizzle(state.storage);
    db.insert(relayCommands)
      .values({
        command_id: 'offline-live-only',
        from: offline.principal.userID,
        type: 'send_message',
        payload: JSON.stringify({ cold: true }),
        bytes: 12,
        live_only: true,
        created_at: now,
        expires_at: now + LIVE_LIMITS.mailboxDefaultMs,
        delivered_at: null,
        status: 'queued',
        finished_at: null,
      })
      .run();
    const relay = instance as unknown as {
      attachments: Map<WebSocket, unknown>;
      socketsHydrated: boolean;
      earliestSocketExpAt: number | null;
      earliestViewerExpAt: number | null;
      earliestReauthAt: number | null;
      runnerConnected: boolean;
      hasWatches: boolean | undefined;
      nextCommandExpiryAt: number | null | undefined;
      nextReceiptExpiryAt: number | null | undefined;
      nextRateExpiryAt: number | null | undefined;
      hasLiveOnlyPayload: boolean | undefined;
      sweep: () => void;
    };
    relay.attachments.clear();
    relay.socketsHydrated = false;
    relay.earliestSocketExpAt = null;
    relay.earliestViewerExpAt = null;
    relay.earliestReauthAt = null;
    relay.runnerConnected = false;
    relay.hasWatches = undefined;
    relay.nextCommandExpiryAt = undefined;
    relay.nextReceiptExpiryAt = undefined;
    relay.nextRateExpiryAt = undefined;
    relay.hasLiveOnlyPayload = undefined;
    relay.sweep();
    const command = db
      .select()
      .from(relayCommands)
      .where(eq(relayCommands.command_id, 'offline-live-only'))
      .get();
    expect(command).toMatchObject({ status: 'expired', payload: null });
  });
});

it('retains watch renewal debt when a viewer reconnects during watch(false)', async () => {
  const fixture = await setup();
  await fixture.connect('viewer');
  const token = await fixture.ticket('viewer');
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const relay = instance as unknown as { env: Env; watchSerial: Promise<void> };
    await relay.watchSerial;
    const originalEnv = relay.env;
    const namespace = originalEnv.SESSION_PRESENCE_DO;
    const stopEntered = Promise.withResolvers<void>();
    const stopRelease = Promise.withResolvers<void>();
    const startEntered = Promise.withResolvers<void>();
    const startRelease = Promise.withResolvers<void>();
    const calls: boolean[] = [];
    relay.env = {
      ...originalEnv,
      SESSION_PRESENCE_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          watch: async ({ watching }: { watching: boolean }) => {
            calls.push(watching);
            if (watching) {
              startEntered.resolve();
              await startRelease.promise;
            } else {
              stopEntered.resolve();
              await stopRelease.promise;
            }
          },
        }),
      } as unknown as Env['SESSION_PRESENCE_DO'],
    };
    const server = state.getWebSockets()[0];
    if (!server) throw new Error('Missing original viewer socket');
    let replacement: WebSocket | undefined;
    const replacementClosed = Promise.withResolvers<CloseEvent>();
    const closing = instance.webSocketClose(server, 1000, 'Viewer left', true);
    const stopping = relay.watchSerial;
    try {
      await stopEntered.promise;
      const response = await instance.fetch(
        new Request('https://relay.test/', {
          headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
        })
      );
      if (!response.webSocket) throw new Error('Replacement viewer did not upgrade');
      replacement = response.webSocket;
      replacement.addEventListener('close', replacementClosed.resolve, { once: true });
      replacement.accept();
      const refreshing = relay.watchSerial;
      stopRelease.resolve();
      await stopping;
      await startEntered.promise;
      expect(drizzle(state.storage).select().from(relayWatches).all()).toHaveLength(1);
      startRelease.resolve();
      await refreshing;
      expect(calls).toEqual([false, true]);
      expect(drizzle(state.storage).select().from(relayWatches).all()).toHaveLength(1);
    } finally {
      stopRelease.resolve();
      startRelease.resolve();
      await closing;
      if (replacement) {
        replacement.close(1000, 'Test completed');
        await replacementClosed.promise;
      }
      await relay.watchSerial;
      relay.env = originalEnv;
    }
  });
});

it('keeps watch stop debt until watch(false) succeeds after a stale watch(true)', async () => {
  const fixture = await setup();
  await fixture.connect('viewer');
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const relay = instance as unknown as {
      env: Env;
      watchSerial: Promise<void>;
      notifyWatch: (subject: {
        userID: string;
        tenant: Principal['tenant'];
        sessionID: string;
      }) => Promise<void>;
    };
    await relay.watchSerial;
    const originalEnv = relay.env;
    const namespace = originalEnv.SESSION_PRESENCE_DO;
    const startEntered = Promise.withResolvers<void>();
    const startRelease = Promise.withResolvers<void>();
    const stopEntered = Promise.withResolvers<void>();
    const stopRelease = Promise.withResolvers<void>();
    relay.env = {
      ...originalEnv,
      SESSION_PRESENCE_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          watch: async ({ watching }: { watching: boolean }) => {
            if (watching) {
              startEntered.resolve();
              await startRelease.promise;
            } else {
              stopEntered.resolve();
              await stopRelease.promise;
            }
          },
        }),
      } as unknown as Env['SESSION_PRESENCE_DO'],
    };
    try {
      const refreshing = relay.notifyWatch({ ...fixture.principal, sessionID: fixture.sessionID });
      await startEntered.promise;
      const server = state.getWebSockets()[0];
      if (!server) throw new Error('Missing viewer socket');
      await instance.webSocketClose(server, 1000, 'Viewer left', true);
      startRelease.resolve();
      await refreshing;
      await stopEntered.promise;
      expect(drizzle(state.storage).select().from(relayWatches).all()).toHaveLength(1);
      stopRelease.resolve();
      await relay.watchSerial;
      expect(drizzle(state.storage).select().from(relayWatches).all()).toEqual([]);
    } finally {
      startRelease.resolve();
      stopRelease.resolve();
      await relay.watchSerial;
      relay.env = originalEnv;
    }
  });
});

it('refreshes an active viewer watch after a due alarm wakes a reconstructed relay', async () => {
  const fixture = await setup();
  const viewer = await fixture.connect('viewer');
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const relay = instance as unknown as { watchSerial: Promise<void> };
    await relay.watchSerial;
    // Force the persisted watch deadline due before reconstructing the object.
    await state.storage.put('watchRefreshAt', Date.now() - 1);
  });
  const calls: boolean[] = [];
  let persistedBeforeDispatch: number | undefined;
  await runInDurableObject(fixture.stub, async (_instance, state) => {
    const restored = await reconstructRelay(state);
    const exposed = restored as unknown as { env: Env; watchSerial: Promise<void> };
    const originalEnv = exposed.env;
    exposed.env = {
      ...originalEnv,
      SESSION_PRESENCE_DO: presenceWatchStub(
        originalEnv.SESSION_PRESENCE_DO,
        calls,
        async watching => {
          if (watching) {
            persistedBeforeDispatch = await state.storage.get<number>('watchRefreshAt');
          }
        }
      ),
    };
    try {
      await restored.alarm();
      await exposed.watchSerial;
    } finally {
      exposed.env = originalEnv;
    }
  });
  expect(calls).toEqual([true]);
  expect(persistedBeforeDispatch).toBeGreaterThan(Date.now());
  expect(viewer.ws.readyState).toBe(WebSocket.OPEN);
});

it('retries failed watch(false) cleanup on wake and clears the persisted deadline and alarm', async () => {
  const fixture = await setup();
  await fixture.connect('viewer');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const failedCalls: boolean[] = [];
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const relay = instance as unknown as { env: Env; watchSerial: Promise<void> };
    await relay.watchSerial;
    const originalEnv = relay.env;
    relay.env = {
      ...originalEnv,
      SESSION_PRESENCE_DO: presenceWatchStub(
        originalEnv.SESSION_PRESENCE_DO,
        failedCalls,
        watching => {
          if (!watching) throw new Error('Synthetic presence outage');
        }
      ),
    };
    try {
      const server = relaySocket(state, attachment => attachment.ticket.role === 'viewer');
      await instance.webSocketClose(server, 1000, 'Viewer left', true);
      await relay.watchSerial;
      expect(failedCalls).toEqual([false]);
      expect(drizzle(state.storage).select().from(relayWatches).all()).toHaveLength(1);
      // Remove unrelated deadlines and simulate hibernating until the watch deadline is due.
      drizzle(state.storage).delete(relayRates).where(gte(relayRates.count, 0)).run();
      await state.storage.put('watchRefreshAt', Date.now() - 1);
    } finally {
      relay.env = originalEnv;
    }
  });
  const calls: boolean[] = [];
  await runInDurableObject(fixture.stub, async (_instance, state) => {
    const restored = await reconstructRelay(state);
    const exposed = restored as unknown as { env: Env; watchSerial: Promise<void> };
    const originalEnv = exposed.env;
    exposed.env = {
      ...originalEnv,
      SESSION_PRESENCE_DO: presenceWatchStub(originalEnv.SESSION_PRESENCE_DO, calls),
    };
    try {
      await restored.alarm();
      await exposed.watchSerial;
      expect(calls).toEqual([false]);
      expect(drizzle(state.storage).select().from(relayWatches).all()).toEqual([]);
      expect(await state.storage.get('watchRefreshAt')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    } finally {
      exposed.env = originalEnv;
    }
  });
});

it('treats pre-existing watch rows without a persisted deadline as due on the next alarm', async () => {
  const fixture = await setup();
  await runInDurableObject(fixture.stub, async (_instance, state) => {
    await state.storage.delete('watchRefreshAt');
    drizzle(state.storage)
      .insert(relayWatches)
      .values({
        user_id: fixture.principal.userID,
        tenant: fixture.principal.tenant,
        session_id: fixture.sessionID,
      })
      .run();
  });
  const calls: boolean[] = [];
  await runInDurableObject(fixture.stub, async (_instance, state) => {
    const restored = await reconstructRelay(state);
    const exposed = restored as unknown as { env: Env; watchSerial: Promise<void> };
    const originalEnv = exposed.env;
    exposed.env = {
      ...originalEnv,
      SESSION_PRESENCE_DO: presenceWatchStub(originalEnv.SESSION_PRESENCE_DO, calls),
    };
    try {
      await restored.alarm();
      await exposed.watchSerial;
      expect(calls).toEqual([false]);
      expect(drizzle(state.storage).select().from(relayWatches).all()).toEqual([]);
      expect(await state.storage.get('watchRefreshAt')).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    } finally {
      exposed.env = originalEnv;
    }
  });
});

it('does not refresh watches when an early alarm fires before the persisted deadline', async () => {
  const fixture = await setup();
  await fixture.connect('viewer');
  const calls: boolean[] = [];
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const relay = instance as unknown as { watchSerial: Promise<void> };
    await relay.watchSerial;
    const before = await state.storage.get<number>('watchRefreshAt');
    const restored = await reconstructRelay(state);
    const exposed = restored as unknown as { env: Env; watchSerial: Promise<void> };
    const originalEnv = exposed.env;
    exposed.env = {
      ...originalEnv,
      SESSION_PRESENCE_DO: presenceWatchStub(originalEnv.SESSION_PRESENCE_DO, calls),
    };
    try {
      await restored.alarm();
      await exposed.watchSerial;
      expect(calls).toEqual([]);
      expect(await state.storage.get<number>('watchRefreshAt')).toBe(before);
    } finally {
      exposed.env = originalEnv;
    }
  });
});

it('contains a failed raw replay send, closes that viewer, and still schedules cleanup', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const viewer = await fixture.connect('viewer');
  await subscribe(viewer);
  runner.ws.send(
    JSON.stringify({ channel: 'events', type: 'replay-fixture', body: { text: 'opaque' } })
  );
  await viewer.next('replay-fixture');
  const replay = await fixture.connect('viewer');
  const closed = whenClosed(replay.ws);
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const server = state.getWebSockets().find(ws => {
      const saved = ws.deserializeAttachment() as {
        ticket: { role: string };
        subscribed: boolean;
      };
      return saved.ticket.role === 'viewer' && !saved.subscribed;
    });
    if (!server) throw new Error('Missing replay viewer socket');
    const relay = instance as unknown as { schedule: () => Promise<void> };
    const scheduling = vi.spyOn(relay, 'schedule');
    const sending = vi.spyOn(server, 'send').mockImplementation(() => {
      throw new Error('Synthetic replay transport failure');
    });
    try {
      await expect(
        instance.webSocketMessage(server, JSON.stringify({ type: 'subscribe', afterSeq: 0 }))
      ).resolves.toBeUndefined();
      expect(sending).toHaveBeenCalled();
      expect(scheduling).toHaveBeenCalled();
    } finally {
      sending.mockRestore();
      scheduling.mockRestore();
    }
  });
  expect((await closed).code).toBe(1011);
});

it.each(['invalid', 'closed', 'deserialize-throws'] as const)(
  'closes a native socket with %s attachment metadata during real constructor reconstruction',
  async corruption => {
    const fixture = await setup();
    const viewer = await fixture.connect('viewer');
    const closed = whenClosed(viewer.ws);
    await runInDurableObject(fixture.stub, async (_instance, state) => {
      const server = state.getWebSockets()[0];
      if (!server) throw new Error('Missing native viewer socket');
      if (corruption === 'invalid') server.serializeAttachment({ ticket: 'invalid' });
      if (corruption === 'closed') {
        const saved = server.deserializeAttachment() as Record<string, unknown>;
        server.serializeAttachment({ ...saved, closed: true });
      }
      const reading =
        corruption === 'deserialize-throws'
          ? vi.spyOn(server, 'deserializeAttachment').mockImplementation(() => {
              throw new Error('Synthetic invalid native attachment');
            })
          : undefined;
      const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
      try {
        const restored = new SessionRelayDO(state, testEnv);
        const initialization = initialize.mock.results.at(-1);
        if (initialization?.type !== 'return')
          throw new Error('Relay initialization was not captured');
        await initialization.value;
        const cache = restored as unknown as { attachments: Map<WebSocket, unknown> };
        expect(cache.attachments.size).toBe(0);
        expect(state.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN)).toEqual([]);
      } finally {
        initialize.mockRestore();
        reading?.mockRestore();
      }
    });
    expect((await closed).code).toBe(corruption === 'closed' ? 1000 : 1008);
  }
);

it.each(['invalid', 'closed', 'deserialize-throws'] as const)(
  'continues reconstructing remaining sockets when closing a %s attachment throws',
  async corruption => {
    const fixture = await setup();
    await fixture.connect('viewer');
    await fixture.connect('runner');
    await runInDurableObject(fixture.stub, async (_instance, state) => {
      const server = relaySocket(state, attachment => attachment.ticket.role === 'viewer');
      if (corruption === 'invalid') server.serializeAttachment({ ticket: 'invalid' });
      if (corruption === 'closed') {
        const saved = server.deserializeAttachment() as Record<string, unknown>;
        server.serializeAttachment({ ...saved, closed: true });
      }
      const reading =
        corruption === 'deserialize-throws'
          ? vi.spyOn(server, 'deserializeAttachment').mockImplementation(() => {
              throw new Error('Synthetic invalid native attachment');
            })
          : undefined;
      const realClose = server.close.bind(server);
      server.close = () => {
        throw new Error('Synthetic already-closed transport');
      };
      try {
        const restored = await reconstructRelay(state);
        const cache = restored as unknown as { attachments: Map<WebSocket, unknown> };
        expect(cache.attachments.size).toBe(1);
        expect(cache.attachments.has(server)).toBe(false);
        expect(state.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN)).toHaveLength(
          2
        );
      } finally {
        reading?.mockRestore();
        server.close = realClose;
        realClose(1000, 'Test finished');
      }
    });
  }
);

it('rejects reconstructed attachments whose ticket exceeds the canonical lifetime', async () => {
  const fixture = await setup();
  const viewer = await fixture.connect('viewer');
  const closed = whenClosed(viewer.ws);
  await runInDurableObject(fixture.stub, async (_instance, state) => {
    const server = state.getWebSockets()[0];
    if (!server) throw new Error('Missing native viewer socket');
    const saved = server.deserializeAttachment() as {
      ticket: { exp: number; iat: number };
    };
    server.serializeAttachment({
      ...saved,
      ticket: { ...saved.ticket, iat: saved.ticket.exp - 121 },
    });
    const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
    try {
      const restored = new SessionRelayDO(state, testEnv);
      const initialization = initialize.mock.results.at(-1);
      if (initialization?.type !== 'return')
        throw new Error('Relay initialization was not captured');
      await initialization.value;
      const cache = restored as unknown as { attachments: Map<WebSocket, unknown> };
      expect(cache.attachments.size).toBe(0);
    } finally {
      initialize.mockRestore();
    }
  });
  expect((await closed).code).toBe(1008);
});

it.each([1004, 0])('normalizes a peer close code the wire rejects: %i', async code => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const closed = whenClosed(runner.ws);
  await runInDurableObject(fixture.stub, (instance, state) =>
    instance.webSocketClose(
      relaySocket(state, attachment => attachment.ticket.role === 'runner'),
      code,
      'Peer sent a reserved code',
      false
    )
  );
  expect((await closed).code).toBe(1000);
});

it('cuts an over-long peer close reason on a character boundary', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const closed = whenClosed(runner.ws);
  await runInDurableObject(fixture.stub, (instance, state) =>
    instance.webSocketClose(
      relaySocket(state, attachment => attachment.ticket.role === 'runner'),
      1000,
      '🎉'.repeat(50),
      false
    )
  );
  const event = await closed;
  expect(event.code).toBe(1000);
  const bytes = new TextEncoder().encode(event.reason).length;
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThanOrEqual(123);
});

it('finishes relay cleanup when the transport close throws', async () => {
  const fixture = await setup();
  const runner = await fixture.connect('runner');
  const closed = whenClosed(runner.ws);
  await runInDurableObject(fixture.stub, async (instance, state) => {
    const server = relaySocket(state, attachment => attachment.ticket.role === 'runner');
    const realClose = server.close.bind(server);
    server.close = () => {
      throw new Error('Synthetic already-closed transport');
    };
    try {
      await expect(instance.webSocketClose(server, 1000, 'gone', false)).resolves.toBeUndefined();
    } finally {
      server.close = realClose;
      realClose(1000, 'Test finished');
    }
  });
  await closed;
});

it('skips the migrator when the relay schema already holds the newest entry', async () => {
  const fixture = await setup();
  const statements = await runInDurableObject(fixture.stub, async (_instance, state) => {
    const exec = vi.spyOn(state.storage.sql, 'exec');
    const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
    try {
      new SessionRelayDO(state, testEnv);
      const initialization = initialize.mock.results.at(-1);
      if (initialization?.type !== 'return')
        throw new Error('Relay initialization was not captured');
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

it('runs the migrator when the relay schema is absent', async () => {
  const principal = personal(`relay-${crypto.randomUUID()}`);
  const stub = getRelayStub(testEnv, principal.tenant, newSessionID());
  const statements = await runInDurableObject(stub, async (_instance, state) => {
    for (const table of [
      'relay_state',
      'relay_commands',
      'relay_rates',
      'relay_watches',
      '__drizzle_migrations',
    ])
      state.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
    const exec = vi.spyOn(state.storage.sql, 'exec');
    const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
    try {
      new SessionRelayDO(state, testEnv);
      const initialization = initialize.mock.results.at(-1);
      if (initialization?.type !== 'return')
        throw new Error('Relay initialization was not captured');
      await initialization.value;
      return exec.mock.calls.map(([statement]) => String(statement));
    } finally {
      exec.mockRestore();
      initialize.mockRestore();
    }
  });
  expect(
    statements.some(
      statement => /create table/i.test(statement) && statement.includes('relay_state')
    )
  ).toBe(true);
});

it('bounds, expires, and invalidates live authorization leases deterministically', () => {
  const env = {
    SESSION_SYNC_DO: {} as Env['SESSION_SYNC_DO'],
  } as Pick<Env, 'SESSION_SYNC_DO'>;
  const principal = personal('lease-owner');
  const now = 1_000;
  const lease = rememberLiveAuthLease(
    env,
    { principal, sessionID: 'ses_lease_a', credentialExpiresAt: 1_000 },
    now
  );
  expect(lease?.expiresAt).toBe(now + LIVE_AUTH_LEASE_TTL_MS);
  expect(
    getLiveAuthLease(env, { principal, sessionID: 'ses_lease_a' }, now + LIVE_AUTH_LEASE_TTL_MS - 1)
  ).toBeDefined();
  expect(
    getLiveAuthLease(env, { principal, sessionID: 'ses_lease_a' }, now + LIVE_AUTH_LEASE_TTL_MS)
  ).toBeUndefined();

  const capped = rememberLiveAuthLease(
    env,
    { principal, sessionID: 'ses_lease_cap', credentialExpiresAt: 105 },
    100_000
  );
  expect(capped?.expiresAt).toBe(105_000);
  expect(
    rememberLiveAuthLease(
      env,
      { principal, sessionID: 'ses_lease_expired', credentialExpiresAt: 99 },
      100_000
    )
  ).toBeUndefined();

  for (let index = 0; index < LIVE_AUTH_LEASE_MAX_ENTRIES + 10; index++) {
    rememberLiveAuthLease(
      env,
      {
        principal,
        sessionID: `ses_lease_${String(index).padStart(32, '0')}`,
        credentialExpiresAt: 2_000,
      },
      now
    );
  }
  expect(liveAuthLeaseCount(env)).toBe(LIVE_AUTH_LEASE_MAX_ENTRIES);

  rememberLiveAuthLease(
    env,
    { principal, sessionID: 'ses_lease_delete', credentialExpiresAt: 2_000 },
    now
  );
  invalidateLiveAuthLease(env, {
    tenant: principal.tenant,
    sessionID: 'ses_lease_delete',
    userID: principal.userID,
  });
  expect(getLiveAuthLease(env, { principal, sessionID: 'ses_lease_delete' }, now)).toBeUndefined();
  invalidateAllLiveAuthLeases(env);
  expect(liveAuthLeaseCount(env)).toBe(0);
});

it('reuses a bounded live authorization lease across command and status requests', async () => {
  const principal = personal(`command-lease-${crypto.randomUUID()}`);
  const sessionID = newSessionID();
  const registered = await client(principal).register(sessionID, crypto.randomUUID());
  expect(registered.status).toBe(201);
  await registered.arrayBuffer();

  const syncNamespace = testEnv.SESSION_SYNC_DO;
  const relayNamespace = testEnv.SESSION_RELAY_DO;
  let syncGets = 0;
  let authorizeLives = 0;
  let revalidateLives = 0;
  const relayInputs: Array<Record<string, unknown>> = [];
  const env = {
    ...testEnv,
    SESSION_SYNC_DO: {
      idFromName: (name: string) => syncNamespace.idFromName(name),
      get: (id: DurableObjectId) => {
        syncGets++;
        const stub = syncNamespace.get(id) as unknown as {
          authorizeLive: (...args: unknown[]) => Promise<unknown>;
          revalidateLive: (...args: unknown[]) => Promise<unknown>;
        };
        return {
          authorizeLive: (...args: unknown[]) => {
            authorizeLives++;
            return stub.authorizeLive(...args);
          },
          revalidateLive: (...args: unknown[]) => {
            revalidateLives++;
            return stub.revalidateLive(...args);
          },
        };
      },
    },
    SESSION_RELAY_DO: {
      idFromName: (name: string) => relayNamespace.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = relayNamespace.get(id) as unknown as {
          command: (input: Record<string, unknown>, metadata?: unknown) => Promise<Response>;
          commandStatus: (input: Record<string, unknown>, metadata?: unknown) => Promise<Response>;
        };
        return {
          command: (input: Record<string, unknown>, metadata?: unknown) => {
            relayInputs.push(input);
            return stub.command(input, metadata);
          },
          commandStatus: (input: Record<string, unknown>, metadata?: unknown) => {
            relayInputs.push(input);
            return stub.commandStatus(input, metadata);
          },
        };
      },
    },
  } as unknown as Env;
  const sendCommand = async (commandID: string) => {
    const authorization = bearerHeader(await grant(principal));
    const response = await app.request(
      `/v1/sessions/${sessionID}/commands`,
      {
        method: 'POST',
        headers: {
          authorization,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          channel: 'commands',
          type: 'send_message',
          commandID,
          body: { prompt: 'hello' },
        }),
      },
      env
    );
    await response.arrayBuffer();
    return response;
  };
  const getStatus = async (commandID: string) => {
    const authorization = bearerHeader(await grant(principal));
    const response = await app.request(
      `/v1/sessions/${sessionID}/commands/${commandID}`,
      { headers: { authorization } },
      env
    );
    await response.arrayBuffer();
    return response;
  };

  expect((await sendCommand('lease-command-1')).status).toBe(200);
  expect((await sendCommand('lease-command-2')).status).toBe(200);
  expect((await getStatus('lease-command-1')).status).toBe(200);
  expect(syncGets).toBe(3);
  expect(authorizeLives).toBe(1);
  expect(revalidateLives).toBe(2);
  expect(relayInputs).toHaveLength(3);
  expect(typeof relayInputs[0]?.ticket).toBe('string');
  expect(relayInputs[0]?.lease).toBeUndefined();
  expect(relayInputs[1]?.ticket).toBeUndefined();
  expect(relayInputs[1]?.lease).toMatchObject({
    version: 1,
    userID: principal.userID,
    sessionID,
    role: 'controller',
  });
  expect(relayInputs[2]?.ticket).toBeUndefined();
  expect(relayInputs[2]?.lease).toMatchObject({ sessionID, role: 'controller' });

  // A relay 404 invalidates the lease immediately, so the next request reauthorizes.
  expect((await getStatus('missing-command')).status).toBe(404);
  expect(syncGets).toBe(4);
  expect(revalidateLives).toBe(3);
  expect((await sendCommand('lease-command-3')).status).toBe(200);
  expect(syncGets).toBe(5);
  expect(authorizeLives).toBe(2);
  expect(typeof relayInputs[4]?.ticket).toBe('string');
});

it('revalidates a lease without waiting on the admission queue or activating the relay', async () => {
  const principal = personal(`lease-readonly-${crypto.randomUUID()}`);
  const sessionID = newSessionID();
  const registered = await client(principal).register(sessionID, crypto.randomUUID());
  expect(registered.status).toBe(201);
  await registered.arrayBuffer();

  const sync = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
  await runInDurableObject(sync, async (instance, state) => {
    const exposed = instance as unknown as {
      quotaGate: Promise<void>;
      admissionQueueDepth: number;
    };
    const hold = Promise.withResolvers<void>();
    exposed.quotaGate = hold.promise;
    try {
      const pending = instance.revalidateLive({ principal, sessionID });
      expect(exposed.admissionQueueDepth).toBe(0);
      await expect(pending).resolves.toEqual({ ok: true, value: { role: 'owner' } });
      expect(await state.storage.get('relayUsed')).toBeUndefined();
    } finally {
      hold.resolve();
    }
  });
});

it('revalidates a cached live authorization lease after the session is deleted', async () => {
  const principal = personal(`command-lease-delete-${crypto.randomUUID()}`);
  const sessionID = newSessionID();
  const registered = await client(principal).register(sessionID, crypto.randomUUID());
  expect(registered.status).toBe(201);
  await registered.arrayBuffer();

  const syncNamespace = testEnv.SESSION_SYNC_DO;
  const relayNamespace = testEnv.SESSION_RELAY_DO;
  let syncGets = 0;
  let authorizeLives = 0;
  let revalidateLives = 0;
  let relayCommands = 0;
  const env = {
    ...testEnv,
    SESSION_SYNC_DO: {
      idFromName: (name: string) => syncNamespace.idFromName(name),
      get: (id: DurableObjectId) => {
        syncGets++;
        const stub = syncNamespace.get(id) as unknown as {
          authorizeLive: (...args: unknown[]) => Promise<unknown>;
          revalidateLive: (...args: unknown[]) => Promise<unknown>;
        };
        return {
          authorizeLive: (...args: unknown[]) => {
            authorizeLives++;
            return stub.authorizeLive(...args);
          },
          revalidateLive: (...args: unknown[]) => {
            revalidateLives++;
            return stub.revalidateLive(...args);
          },
        };
      },
    },
    SESSION_RELAY_DO: {
      idFromName: (name: string) => relayNamespace.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = relayNamespace.get(id) as unknown as {
          command: (input: Record<string, unknown>, metadata?: unknown) => Promise<Response>;
        };
        return {
          command: (input: Record<string, unknown>, metadata?: unknown) => {
            relayCommands++;
            return stub.command(input, metadata);
          },
        };
      },
    },
  } as unknown as Env;
  const sendCommand = async (commandID: string) => {
    const authorization = bearerHeader(await grant(principal));
    const response = await app.request(
      `/v1/sessions/${sessionID}/commands`,
      {
        method: 'POST',
        headers: {
          authorization,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          channel: 'commands',
          type: 'send_message',
          commandID,
          body: { prompt: 'hello' },
        }),
      },
      env
    );
    const copy = response.clone();
    await response.arrayBuffer();
    return copy;
  };

  expect((await sendCommand('lease-delete-1')).status).toBe(200);
  expect(syncGets).toBe(1);
  expect(authorizeLives).toBe(1);
  expect(revalidateLives).toBe(0);
  expect(relayCommands).toBe(1);

  // Tombstone the session while leaving the relay purge pending, as a failed purge does.
  const sync = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
  await runInDurableObject(sync, async (instance, state) => {
    const exposed = instance as unknown as { env: Env };
    const original = exposed.env;
    const relay = original.SESSION_RELAY_DO;
    exposed.env = {
      ...original,
      SESSION_RELAY_DO: {
        idFromName: relay.idFromName.bind(relay),
        get: () => ({
          purge: async () => {
            throw new Error('Synthetic relay purge failure');
          },
        }),
      } as unknown as Env['SESSION_RELAY_DO'],
    };
    try {
      expect(await instance.deleteSession({ principal, sessionID })).toMatchObject({ ok: false });
    } finally {
      exposed.env = original;
    }
    expect(drizzle(state.storage).select().from(session).get()?.deleted_at).not.toBeNull();
  });

  const rejected = await sendCommand('lease-delete-2');
  expect(rejected.status).toBe(410);
  expect(await rejected.json()).toMatchObject({ error: { code: 'session_deleted' } });
  expect(syncGets).toBe(2);
  expect(authorizeLives).toBe(1);
  expect(revalidateLives).toBe(1);
  expect(relayCommands).toBe(1);
});

it('accepts a fresh live authorization lease when the relay clock lags the route', async () => {
  const fixture = await setup();
  const routeNow = 1_000_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(routeNow);
  const lease = {
    version: 1 as const,
    userID: fixture.principal.userID,
    tenant: fixture.principal.tenant,
    sessionID: fixture.sessionID,
    role: 'controller' as const,
    expiresAt: routeNow + LIVE_AUTH_LEASE_TTL_MS,
  };
  clock.mockReturnValue(routeNow - 1);
  expect(
    (
      await rpcResponse(
        fixture.stub.command({ lease, command: fixture.command('skew-lag-command') })
      )
    ).status
  ).toBe(200);

  clock.mockReturnValue(routeNow - LIVE_AUTH_LEASE_CLOCK_SKEW_MS);
  expect(
    (
      await rpcResponse(
        fixture.stub.command({ lease, command: fixture.command('skew-limit-command') })
      )
    ).status
  ).toBe(200);

  clock.mockReturnValue(routeNow - LIVE_AUTH_LEASE_CLOCK_SKEW_MS - 1);
  expect(
    (
      await rpcResponse(
        fixture.stub.command({ lease, command: fixture.command('skew-rejected-command') })
      )
    ).status
  ).toBe(403);
});
