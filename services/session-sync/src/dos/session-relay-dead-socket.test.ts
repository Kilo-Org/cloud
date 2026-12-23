import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { gte } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { relayRates, relayWatches } from '../db/relay-sqlite-schema';
import { mintTicket, type LiveRole } from '../live/ticket';
import type { Principal } from '../protocol';
import { grant, newSessionID, personal, testEnv } from '../../test/helpers';
import { getRelayStub } from './SessionRelayDO';

type TestAttachment = {
  ticket: { exp: number; iat: number; role: string };
  subscribed: boolean;
  reauthNotified: boolean;
  closed: boolean;
};

type StateLike = { getWebSockets(): WebSocket[] };

type Internals = {
  attachments: Map<WebSocket, TestAttachment>;
  watchRefreshAt: number | null;
  hasWatches: boolean | undefined;
  earliestSocketExpAt: number | null;
  earliestViewerExpAt: number | null;
  earliestReauthAt: number | null;
  nextRateExpiryAt: number | null | undefined;
  saveAttachment(ws: WebSocket, state: TestAttachment): boolean;
  close(ws: WebSocket, state: TestAttachment, code: number, reason: string): void;
  notifyWatch(ticket: unknown): Promise<void>;
  schedule(): Promise<void>;
};

const sockets: WebSocket[] = [];
const drains: Array<() => Promise<void>> = [];

afterEach(async () => {
  let failure: unknown;
  try {
    for (const ws of sockets) {
      if (ws.readyState < WebSocket.CLOSING) ws.close(1000, 'Test finished');
    }
    const closed = Promise.all(
      sockets.map(
        ws =>
          new Promise<void>(resolve => {
            if (ws.readyState === WebSocket.CLOSED) resolve();
            else ws.addEventListener('close', () => resolve(), { once: true });
          })
      )
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(resolve, 500);
    });
    try {
      await Promise.race([closed, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    for (const drain of drains) {
      try {
        await drain();
      } catch (error) {
        failure ??= error;
      }
    }
  } catch (error) {
    failure ??= error;
  } finally {
    sockets.length = 0;
    drains.length = 0;
    vi.restoreAllMocks();
  }
  if (failure !== undefined) throw failure;
});

async function setup() {
  const principal = personal(`relay-dead-${crypto.randomUUID()}`);
  const sessionID = newSessionID();
  const stub = getRelayStub(testEnv, principal.tenant, sessionID);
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
  async function ticket(role: LiveRole, owner: Principal = principal) {
    const request = new Request('https://session-sync.test/ticket', {
      headers: { authorization: `Bearer ${await grant(owner)}` },
    });
    return (await mintTicket(request, testEnv, owner, 'session-relay', role, sessionID)).ticket;
  }
  async function connect(role: LiveRole) {
    const response = await stub.fetch(
      new Request('https://relay.test/', {
        headers: { upgrade: 'websocket', authorization: `Bearer ${await ticket(role)}` },
      })
    );
    expect(response.status).toBe(101);
    const ws = response.webSocket;
    if (!ws) throw new Error('Relay did not upgrade');
    ws.addEventListener('message', () => {});
    ws.accept();
    sockets.push(ws);
    return ws;
  }
  return { principal, sessionID, stub, connect, ticket };
}

function serverSockets(state: StateLike): [WebSocket, TestAttachment][] {
  return state.getWebSockets().map(ws => {
    const attachment = ws.deserializeAttachment() as TestAttachment;
    return [ws, attachment];
  });
}

/**
 * Simulates a live transport whose WebSocket can no longer serialize hibernation state.
 * The initial upgrade write already succeeded, so patching here targets later updates.
 */
function failAttachmentWrites(ws: WebSocket): void {
  (ws as unknown as { serializeAttachment(value: unknown): void }).serializeAttachment = () => {
    throw new Error('Injected dead-socket attachment failure');
  };
}

function sentTypes(send: { mock: { calls: unknown[][] } }): string[] {
  return send.mock.calls
    .map(([raw]) => (typeof raw === 'string' ? (JSON.parse(raw) as { type?: string }) : null))
    .map(frame => frame?.type)
    .filter((type): type is string => typeof type === 'string');
}

describe('SessionRelayDO dead socket fault isolation', () => {
  it('evicts a dead viewer during alarm reauth without aborting fanout, watch refresh, or rescheduling', async () => {
    const { principal, sessionID, stub, connect } = await setup();
    await connect('viewer');
    await connect('viewer');

    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const [deadSocket, healthySocket] = state.getWebSockets();
      if (!deadSocket || !healthySocket) throw new Error('Missing viewer sockets');
      const dead = relay.attachments.get(deadSocket);
      const healthy = relay.attachments.get(healthySocket);
      if (!dead || !healthy) throw new Error('Missing viewer attachments');

      const exp = Math.floor(Date.now() / 1000) + 15;
      for (const [ws, attachment] of [
        [deadSocket, dead],
        [healthySocket, healthy],
      ] as const) {
        attachment.ticket.exp = exp;
        attachment.ticket.iat = exp - 120;
        expect(relay.saveAttachment(ws, attachment)).toBe(true);
      }

      failAttachmentWrites(deadSocket);
      const healthySend = vi.spyOn(healthySocket, 'send');
      const db = drizzle(state.storage);
      db.delete(relayRates).where(gte(relayRates.count, 0)).run();
      db.insert(relayWatches)
        .values({
          user_id: principal.userID,
          tenant: principal.tenant,
          session_id: sessionID,
        })
        .onConflictDoNothing()
        .run();
      relay.hasWatches = true;
      relay.watchRefreshAt = 0;

      await expect(instance.alarm()).resolves.toBeUndefined();

      expect(dead.closed).toBe(true);
      expect(relay.attachments.has(deadSocket)).toBe(false);
      expect(healthy.reauthNotified).toBe(true);
      expect(sentTypes(healthySend)).toContain('reauth_required');
      expect(relay.watchRefreshAt).toBeGreaterThan(Date.now());
      expect(await state.storage.getAlarm()).toBe(exp * 1000);

      // Repeated close on an already-closed attachment is a no-op without duplicate work.
      const notifyWatch = vi.spyOn(relay, 'notifyWatch');
      const deadlinesBefore = [
        relay.earliestSocketExpAt,
        relay.earliestViewerExpAt,
        relay.earliestReauthAt,
      ] as const;
      const callsBefore = healthySend.mock.calls.length;
      expect(() => relay.close(deadSocket, dead, 1011, 'Duplicate close')).not.toThrow();
      expect(healthySend.mock.calls.length).toBe(callsBefore);
      expect(notifyWatch).not.toHaveBeenCalled();
      expect([
        relay.earliestSocketExpAt,
        relay.earliestViewerExpAt,
        relay.earliestReauthAt,
      ]).toEqual(deadlinesBefore);
    });
  });

  it('closes and evicts a viewer whose subscribe attachment write fails and still schedules', async () => {
    const { principal, sessionID, stub, connect } = await setup();
    await connect('viewer');

    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const [ws, persisted] = serverSockets(state)[0] ?? [];
      if (!ws || !persisted) throw new Error('Missing viewer socket');
      const attachment = relay.attachments.get(ws) ?? persisted;
      attachment.ticket.exp = Math.floor(Date.now() / 1000) + 3600;
      expect(relay.saveAttachment(ws, attachment)).toBe(true);

      const db = drizzle(state.storage);
      db.delete(relayRates).where(gte(relayRates.count, 0)).run();
      db.insert(relayWatches)
        .values({
          user_id: principal.userID,
          tenant: principal.tenant,
          session_id: sessionID,
        })
        .onConflictDoNothing()
        .run();
      relay.hasWatches = true;
      relay.nextRateExpiryAt = null;
      relay.watchRefreshAt = Date.now() + 75_000;
      await relay.schedule();
      const alarmBefore = await state.storage.getAlarm();
      expect(alarmBefore).toBe(relay.watchRefreshAt);

      failAttachmentWrites(ws);

      await expect(
        instance.webSocketMessage(ws, JSON.stringify({ type: 'subscribe', afterSeq: 0 }))
      ).resolves.toBeUndefined();

      expect(attachment.closed).toBe(true);
      expect(relay.attachments.has(ws)).toBe(false);
      expect(relay.earliestSocketExpAt).toBeNull();
      expect(relay.earliestViewerExpAt).toBeNull();
      expect(relay.earliestReauthAt).toBeNull();
      const rate = db.select({ window: relayRates.window }).from(relayRates).limit(1).get();
      if (!rate) throw new Error('Missing viewer rate row');
      const rateExpiry = (rate.window + 1) * 60_000;
      expect(rateExpiry).not.toBe(alarmBefore);
      expect(await state.storage.getAlarm()).toBe(rateExpiry);
    });
  });

  it('rejects a handshake with 503 when initial attachment persistence fails', async () => {
    const { stub, ticket } = await setup();
    const token = await ticket('viewer');
    const failing = vi.spyOn(WebSocket.prototype, 'serializeAttachment').mockImplementation(() => {
      throw new Error('Injected handshake attachment failure');
    });
    try {
      const response = await stub.fetch(
        new Request('https://example.test/', {
          headers: { upgrade: 'websocket', authorization: `Bearer ${token}` },
        })
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBeTruthy();
      expect(await response.json()).toEqual({
        error: { code: 'service_unavailable', message: 'Relay transport unavailable' },
      });
    } finally {
      failing.mockRestore();
    }
  });

  it('reports saveAttachment failure for closed sockets and keeps deadlines coherent', async () => {
    const { stub, connect } = await setup();
    await connect('viewer');

    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const [ws, persisted] = serverSockets(state)[0] ?? [];
      if (!ws || !persisted) throw new Error('Missing viewer socket');
      const attachment = relay.attachments.get(ws) ?? persisted;
      failAttachmentWrites(ws);
      attachment.closed = true;
      expect(relay.saveAttachment(ws, attachment)).toBe(false);
      expect(relay.attachments.has(ws)).toBe(false);
      expect(relay.earliestSocketExpAt).toBeNull();
      expect(relay.earliestViewerExpAt).toBeNull();
      expect(relay.earliestReauthAt).toBeNull();
    });
  });
});
