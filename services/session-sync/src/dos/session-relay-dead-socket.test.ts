import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { relayWatches } from '../db/relay-sqlite-schema';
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
  saveAttachment(ws: WebSocket, state: TestAttachment): boolean;
  close(ws: WebSocket, state: TestAttachment, code: number, reason: string): void;
};

const sockets: WebSocket[] = [];
const drains: Array<() => Promise<void>> = [];

afterEach(async () => {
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
  for (const drain of drains) await drain();
  sockets.length = 0;
  drains.length = 0;
  vi.restoreAllMocks();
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
        await waitOnExecutionContext(deferred);
        state.waitUntil = originalWaitUntil;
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
  return { principal, sessionID, stub, connect };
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

      // Repeated close on an already-closed attachment is a no-op without duplicate fanout.
      const callsBefore = healthySend.mock.calls.length;
      expect(() => relay.close(deadSocket, dead, 1011, 'Duplicate close')).not.toThrow();
      expect(healthySend.mock.calls.length).toBe(callsBefore);
    });
  });

  it('closes and evicts a viewer whose subscribe attachment write fails and still schedules', async () => {
    const { stub, connect } = await setup();
    await connect('viewer');

    await runInDurableObject(stub, async (instance, state) => {
      const relay = instance as unknown as Internals;
      const [ws, persisted] = serverSockets(state)[0] ?? [];
      if (!ws || !persisted) throw new Error('Missing viewer socket');
      const attachment = relay.attachments.get(ws) ?? persisted;
      failAttachmentWrites(ws);

      await expect(
        instance.webSocketMessage(ws, JSON.stringify({ type: 'subscribe', afterSeq: 0 }))
      ).resolves.toBeUndefined();

      expect(attachment.closed).toBe(true);
      expect(relay.attachments.has(ws)).toBe(false);
      expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
    });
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
