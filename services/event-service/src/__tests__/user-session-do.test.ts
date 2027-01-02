import { selectAccountRows } from './setup';
import { env, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect, vi } from 'vitest';
import { MAX_CONTEXTS } from '@kilocode/event-service';
import { createUtsFixture, type UtsFixture } from '@kilocode/worker-uts-auth/testing';
import {
  setUtsSocketHeaders,
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  utsSocketLivenessSchema,
  type UtsSocketRecord,
  type UtsSocketRevocationOutcome,
} from '../uts-session';

let activeUtsFixture: UtsFixture | undefined;
function installUtsFeed(fixture: UtsFixture): void {
  activeUtsFixture = fixture;
}
function restoreUtsFeed(): void {
  activeUtsFixture = undefined;
}

// Helper: connect a WebSocket to a DO stub for a given userId
async function connectWs(
  userId: string,
  deviceSessionId?: string
): Promise<{ ws: WebSocket; stub: ReturnType<typeof env.USER_SESSION_DO.get> }> {
  const id = env.USER_SESSION_DO.idFromName(userId);
  const stub = env.USER_SESSION_DO.get(id);
  const url = new URL('https://do/connect');
  if (deviceSessionId) url.searchParams.set('deviceSessionId', deviceSessionId);
  const res = await stub.fetch(url.toString(), {
    headers: { Upgrade: 'websocket' },
  });
  const ws = res.webSocket!;
  ws.accept();
  return { ws, stub };
}

// Helper: collect the next message from a WebSocket
function nextMessage(ws: WebSocket, timeoutMs = 500): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS message timeout')), timeoutMs);
    ws.addEventListener('message', (evt: MessageEvent) => {
      clearTimeout(timer);
      resolve(JSON.parse(evt.data as string));
    });
  });
}

describe('UserSessionDO', () => {
  it('accepts WebSocket upgrades with status 101', async () => {
    const id = env.USER_SESSION_DO.idFromName('user-upgrade-test');
    const stub = env.USER_SESSION_DO.get(id);
    const res = await stub.fetch('https://do/connect', {
      headers: { Upgrade: 'websocket' },
    });
    expect(res.status).toBe(101);
    expect(res.webSocket).not.toBeNull();
    const ws = res.webSocket!;
    ws.accept();
    ws.close();
  });

  it('rejects non-WebSocket requests with status 426', async () => {
    const id = env.USER_SESSION_DO.idFromName('user-reject-test');
    const stub = env.USER_SESSION_DO.get(id);
    const res = await stub.fetch('https://do/connect');
    expect(res.status).toBe(426);
  });

  it('delivers events to connections with matching context', async () => {
    const userId = 'user-event-match';
    const { ws, stub } = await connectWs(userId);

    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:abc'] }));

    await new Promise(r => setTimeout(r, 50));

    const msgPromise = nextMessage(ws);

    await stub.pushEvent('project:abc', 'task.created', { taskId: '1' });

    const msg = await msgPromise;
    expect(msg).toEqual({
      type: 'event',
      context: 'project:abc',
      event: 'task.created',
      payload: { taskId: '1' },
      seq: 1,
    });

    ws.close();
  });

  it('does NOT deliver events for non-matching contexts', async () => {
    const userId = 'user-event-no-match';
    const { ws, stub } = await connectWs(userId);

    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:abc'] }));

    await new Promise(r => setTimeout(r, 50));

    let received = false;
    ws.addEventListener('message', () => {
      received = true;
    });

    await stub.pushEvent('project:xyz', 'task.created', { taskId: '2' });

    // Wait briefly to ensure no message arrives
    await new Promise(r => setTimeout(r, 100));
    expect(received).toBe(false);

    ws.close();
  });

  it('pushEvent returns true when connection has matching context', async () => {
    const userId = 'user-present-match';
    const { ws, stub } = await connectWs(userId);

    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:present'] }));
    await new Promise(r => setTimeout(r, 50));

    const result = await stub.pushEvent('project:present', 'test', {});
    expect(result).toBe(true);

    ws.close();
  });

  it('pushEvent returns false when no matching context', async () => {
    const userId = 'user-present-no-match';
    const { ws, stub } = await connectWs(userId);

    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:a'] }));
    await new Promise(r => setTimeout(r, 50));

    const result = await stub.pushEvent('project:b', 'test', {});
    expect(result).toBe(false);

    ws.close();
  });

  it('pushEvent returns false when no connections', async () => {
    const id = env.USER_SESSION_DO.idFromName('user-present-no-connections');
    const stub = env.USER_SESSION_DO.get(id);

    const result = await stub.pushEvent('project:any', 'test', {});
    expect(result).toBe(false);
  });

  it('stops delivering after unsubscribe', async () => {
    const userId = 'user-event-unsub';
    const { ws, stub } = await connectWs(userId);

    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:abc'] }));
    await new Promise(r => setTimeout(r, 50));

    ws.send(JSON.stringify({ type: 'context.unsubscribe', contexts: ['project:abc'] }));
    await new Promise(r => setTimeout(r, 50));

    let received = false;
    ws.addEventListener('message', () => {
      received = true;
    });

    await stub.pushEvent('project:abc', 'task.created', { taskId: '3' });

    await new Promise(r => setTimeout(r, 100));
    expect(received).toBe(false);

    ws.close();
  });

  it('includes an incrementing seq in each event', async () => {
    const userId = 'user-seq-increment';
    const { ws, stub } = await connectWs(userId);

    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:seq'] }));
    await new Promise(r => setTimeout(r, 50));

    const msg1Promise = nextMessage(ws);
    await stub.pushEvent('project:seq', 'task.created', { taskId: '1' });
    const msg1 = await msg1Promise;
    expect(msg1).toMatchObject({ type: 'event', seq: 1 });

    const msg2Promise = nextMessage(ws);
    await stub.pushEvent('project:seq', 'task.updated', { taskId: '2' });
    const msg2 = await msg2Promise;
    expect(msg2).toMatchObject({ type: 'event', seq: 2 });

    const msg3Promise = nextMessage(ws);
    await stub.pushEvent('project:seq', 'task.deleted', { taskId: '3' });
    const msg3 = await msg3Promise;
    expect(msg3).toMatchObject({ type: 'event', seq: 3 });

    ws.close();
  });

  it('updates acked on receipt of an ack message', async () => {
    const userId = 'user-ack-update';
    const { ws, stub } = await connectWs(userId);

    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:ack'] }));
    await new Promise(r => setTimeout(r, 100));

    // Push two events and drain messages to ensure seq is built
    const msg1Promise = nextMessage(ws, 2000);
    await stub.pushEvent('project:ack', 'e1', {});
    await msg1Promise;

    const msg2Promise = nextMessage(ws, 2000);
    await stub.pushEvent('project:ack', 'e2', {});
    await msg2Promise;

    // Send ack for seq 2
    ws.send(JSON.stringify({ type: 'ack', seq: 2 }));
    await new Promise(r => setTimeout(r, 100));

    const ackState = await runInDurableObject(stub, async (_instance, state) => {
      const server = state.getWebSockets()[0]!;
      return server.deserializeAttachment() as Record<string, unknown>;
    });
    expect(ackState.seq).toBe(2);
    expect(ackState.acked).toBe(2);
    expect(ackState.ackReceived).toBe(true);

    // Push one more event — socket should still be open (gap is 1)
    const msg3Promise = nextMessage(ws, 2000);
    await stub.pushEvent('project:ack', 'e3', {});
    const msg3 = await msg3Promise;
    expect(msg3).toMatchObject({ type: 'event', seq: 3 });

    ws.close();
  });

  it(
    'closes socket with code 4002 when unacked gap exceeds threshold',
    { timeout: 30000 },
    async () => {
      const userId = 'user-zombie-close';
      const { ws, stub } = await connectWs(userId);

      ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:z'] }));
      await new Promise(r => setTimeout(r, 100));

      // Ack seq 0 — the socket is now eligible for zombie close
      ws.send(JSON.stringify({ type: 'ack', seq: 0 }));
      await new Promise(r => setTimeout(r, 100));

      const closePromise = new Promise<CloseEvent>(resolve => {
        ws.addEventListener('close', resolve);
      });

      // Push enough events to exceed UNACKED_THRESHOLD (1000).
      // seq starts at 0, increments each push. After N pushes seq = N.
      // Gap = seq - acked = N - 0. Need N > 1000.
      // Push 1100 events for margin.
      for (let i = 0; i < 1100; i++) {
        await stub.pushEvent('project:z', 'fill', {});
        if (i % 100 === 0) {
          // Periodically yield to let the DO process the close
          await new Promise(r => setTimeout(r, 10));
        }
        if (ws.readyState === 3 /* CLOSED */) break;
      }

      const closeEvent = await closePromise;
      expect(closeEvent.code).toBe(4002);
    }
  );

  it(
    'closes a socket that acknowledges an undelivered sequence and falls behind',
    { timeout: 30000 },
    async () => {
      const userId = 'user-ack-past-delivery';
      const { ws, stub } = await connectWs(userId);

      ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:past'] }));
      await new Promise(r => setTimeout(r, 100));

      // Two events are delivered, so the socket's sequence is 2.
      const msg1Promise = nextMessage(ws, 2000);
      await stub.pushEvent('project:past', 'e1', {});
      await msg1Promise;
      const msg2Promise = nextMessage(ws, 2000);
      await stub.pushEvent('project:past', 'e2', {});
      await msg2Promise;

      ws.send(JSON.stringify({ type: 'ack', seq: Number.MAX_SAFE_INTEGER }));
      await new Promise(r => setTimeout(r, 100));

      const { promise: closePromise, resolve: resolveClose } = Promise.withResolvers<CloseEvent>();
      ws.addEventListener('close', resolveClose);

      for (let i = 0; i < 1100; i++) {
        await stub.pushEvent('project:past', 'fill', {});
        if (i % 100 === 0) {
          // Yield so the DO can deliver the close frame.
          await new Promise(r => setTimeout(r, 10));
        }
        if (ws.readyState === 3 /* CLOSED */) break;
      }

      // The watermark stays within events written to the socket, so the
      // backlog bound still applies.
      const closeEvent = await closePromise;
      expect(closeEvent.code).toBe(4002);
    }
  );

  it(
    'closes a socket that renews its acknowledgement after a stored offset',
    { timeout: 30000 },
    async () => {
      const userId = 'user-stored-watermark';
      const { ws, stub } = await connectWs(userId);

      ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:stored'] }));
      await new Promise(r => setTimeout(r, 100));

      // Seed a stored watermark ahead of the socket sequence, then deliver
      // one event so the sequence is 1.
      await runInDurableObject(stub, async (_instance, state) => {
        const serverSocket = state.getWebSockets()[0]!;
        serverSocket.serializeAttachment({
          contexts: ['project:stored'],
          seq: 0,
          acked: 1_000_000,
          ackReceived: true,
        });
      });

      const msgPromise = nextMessage(ws, 2000);
      await stub.pushEvent('project:stored', 'e1', {});
      await msgPromise;

      const { promise: closePromise, resolve: resolveClose } = Promise.withResolvers<CloseEvent>();
      ws.addEventListener('close', resolveClose);

      // A renewed acknowledgement for the delivered sequence.
      ws.send(JSON.stringify({ type: 'ack', seq: 1 }));
      await new Promise(r => setTimeout(r, 100));

      for (let i = 0; i < 1100; i++) {
        await stub.pushEvent('project:stored', 'fill', {});
        if (i % 100 === 0) {
          // Yield so the DO can deliver the close frame.
          await new Promise(r => setTimeout(r, 10));
        }
        if (ws.readyState === 3 /* CLOSED */) break;
      }

      const closeEvent = await closePromise;
      expect(closeEvent.code).toBe(4002);
    }
  );

  it(
    'never closes a socket that has not acknowledged (old client compat)',
    { timeout: 25000 },
    async () => {
      const userId = 'user-no-ack-no-close';
      const { ws, stub } = await connectWs(userId);

      ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:noack'] }));
      await new Promise(r => setTimeout(r, 100));

      let closed = false;
      ws.addEventListener('close', () => {
        closed = true;
      });

      // Push events beyond the threshold without any ack — should never
      // trigger zombie close because the socket has never acknowledged.
      for (let i = 0; i < 1100; i++) {
        await stub.pushEvent('project:noack', 'fill', {});
        if (i % 100 === 0) {
          await new Promise(r => setTimeout(r, 10));
        }
        if (closed) break;
      }

      expect(closed).toBe(false);
      ws.close();
    }
  );

  it(
    'healthy high-volume clients survive with periodic acks in a 15s cadence',
    { timeout: 30000 },
    async () => {
      const userId = 'user-high-volume-ack';
      const { ws, stub } = await connectWs(userId);

      ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:hv'] }));
      await new Promise(r => setTimeout(r, 100));

      // Ack seq 0 — the socket is now eligible for zombie close
      ws.send(JSON.stringify({ type: 'ack', seq: 0 }));
      await new Promise(r => setTimeout(r, 100));

      let closed = false;
      ws.addEventListener('close', () => {
        closed = true;
      });

      // Push 200 events — far more than the old threshold of 50 — with
      // periodic acks that simulate a healthy 15s ack cadence. The high
      // threshold (1000) must not close the socket.
      for (let i = 0; i < 200; i++) {
        await stub.pushEvent('project:hv', 'fill', {});
        // Ack every 25 events to keep the gap well under 1000
        if (i > 0 && i % 25 === 0) {
          ws.send(JSON.stringify({ type: 'ack', seq: i }));
          await new Promise(r => setTimeout(r, 10));
        }
        await new Promise(r => setTimeout(r, 2));
        if (closed) break;
      }

      // Final ack to cover all remaining events
      ws.send(JSON.stringify({ type: 'ack', seq: 200 }));
      await new Promise(r => setTimeout(r, 50));

      expect(closed).toBe(false);
      ws.close();
    }
  );

  it('closes sockets that exceed the per-socket context limit', async () => {
    const userId = 'user-too-many-contexts';
    const { ws, stub } = await connectWs(userId);
    const contexts = Array.from({ length: 201 }, (_, idx) => `project:${idx}`);

    ws.send(JSON.stringify({ type: 'context.subscribe', contexts }));
    await new Promise(r => setTimeout(r, 50));

    expect(await stub.pushEvent('project:200', 'test', {})).toBe(false);
    ws.close();
  });

  it(
    'defaults counters to zero and emits sequence one with old attachment',
    { timeout: 25000 },
    async () => {
      // Load a WebSocket whose server-side attachment has only the old
      // shape: `{ contexts: ['project:old'] }`.  The DO fetches a new
      // attachment; we overwrite it with the old shape inside the DO.
      const userId = 'user-old-attachment';
      const id = env.USER_SESSION_DO.idFromName(userId);
      const stub = env.USER_SESSION_DO.get(id);

      const res = await stub.fetch('https://do/connect', {
        headers: { Upgrade: 'websocket' },
      });
      const ws = res.webSocket!;
      ws.accept();

      const rawState = await runInDurableObject(stub, async (_instance, state) => {
        const sockets = state.getWebSockets();
        const serverSocket = sockets[0]!;
        serverSocket.serializeAttachment({ contexts: ['project:old'] });
        return serverSocket.deserializeAttachment();
      });

      // The old attachment lacks seq, acked, and ackReceived.
      // getState defaults them to 0, 0, false.
      expect(rawState).toEqual({ contexts: ['project:old'] });

      // First event: the missing seq defaults to 0 → pushEvent emits seq=1.
      const msg1Promise = nextMessage(ws, 2000);
      await stub.pushEvent('project:old', 'test', {});
      const msg1 = await msg1Promise;
      expect(msg1).toMatchObject({ type: 'event', seq: 1 });

      // Second event: increments to seq=2.
      const msg2Promise = nextMessage(ws, 2000);
      await stub.pushEvent('project:old', 'test', {});
      const msg2 = await msg2Promise;
      expect(msg2).toMatchObject({ type: 'event', seq: 2 });

      // Without an ack the socket is never zombie-closed.
      let closed = false;
      ws.addEventListener('close', () => {
        closed = true;
      });

      for (let i = 0; i < 1100; i++) {
        await stub.pushEvent('project:old', 'fill', {});
        if (i % 100 === 0) {
          await new Promise(r => setTimeout(r, 10));
        }
        if (closed) break;
      }

      expect(closed).toBe(false);
      ws.close();
    }
  );
});

describe('UserSessionDO socket message attachment work', () => {
  type AttachmentCounters = { reads: number; writes: number };

  async function runMessages(
    userId: string,
    attachment: Record<string, unknown>,
    messages: unknown[]
  ): Promise<{ counters: AttachmentCounters; attachment: Record<string, unknown> }> {
    const { ws, stub } = await connectWs(userId);
    try {
      return await runInDurableObject(stub, async (instance, state) => {
        const server = state.getWebSockets()[0]!;
        server.serializeAttachment(attachment);
        const counters: AttachmentCounters = { reads: 0, writes: 0 };
        const originalDeserialize = server.deserializeAttachment.bind(server);
        const originalSerialize = server.serializeAttachment.bind(server);
        const measuredDeserialize: typeof server.deserializeAttachment = () => {
          counters.reads += 1;
          return originalDeserialize();
        };
        const measuredSerialize: typeof server.serializeAttachment = value => {
          counters.writes += 1;
          originalSerialize(value);
        };
        server.deserializeAttachment = measuredDeserialize;
        server.serializeAttachment = measuredSerialize;
        for (const message of messages) {
          await instance.webSocketMessage(server, JSON.stringify(message));
        }
        return {
          counters,
          attachment: originalDeserialize() as Record<string, unknown>,
        };
      });
    } finally {
      ws.close();
    }
  }

  it('skips writes for no-op subscribe, unsubscribe and ack frames', async () => {
    const result = await runMessages(
      'user-socket-noop-work',
      {
        contexts: ['project:existing'],
        seq: 10,
        acked: 10,
        ackReceived: true,
      },
      [
        { type: 'context.subscribe', contexts: ['project:existing'] },
        { type: 'context.unsubscribe', contexts: ['project:missing'] },
        { type: 'ack', seq: 10 },
      ]
    );

    expect(result.counters).toEqual({ reads: 3, writes: 0 });
    expect(result.attachment).toEqual({
      contexts: ['project:existing'],
      seq: 10,
      acked: 10,
      ackReceived: true,
    });
  });

  it('persists state-changing subscribe, unsubscribe and ack frames once', async () => {
    const result = await runMessages(
      'user-socket-changing-work',
      {
        contexts: [],
        seq: 5,
        acked: 0,
        ackReceived: false,
      },
      [
        { type: 'context.subscribe', contexts: ['project:new'] },
        { type: 'context.unsubscribe', contexts: ['project:new'] },
        { type: 'ack', seq: 99 },
      ]
    );

    expect(result.counters).toEqual({ reads: 3, writes: 3 });
    expect(result.attachment).toEqual({
      contexts: [],
      seq: 5,
      acked: 5,
      ackReceived: true,
    });
  });

  it('delivers overflow errors without rewriting a full context set', async () => {
    const userId = 'user-socket-overflow-work';
    const { ws, stub } = await connectWs(userId);
    try {
      const contexts = Array.from({ length: MAX_CONTEXTS }, (_, index) => `project:${index}`);
      const errorPromise = nextMessage(ws);
      const counters = await runInDurableObject(stub, async (instance, state) => {
        const server = state.getWebSockets()[0]!;
        server.serializeAttachment({
          contexts,
          seq: 0,
          acked: 0,
          ackReceived: false,
        });
        const originalDeserialize = server.deserializeAttachment.bind(server);
        const originalSerialize = server.serializeAttachment.bind(server);
        const attachmentCounters: AttachmentCounters = { reads: 0, writes: 0 };
        const measuredDeserialize: typeof server.deserializeAttachment = () => {
          attachmentCounters.reads += 1;
          return originalDeserialize();
        };
        const measuredSerialize: typeof server.serializeAttachment = value => {
          attachmentCounters.writes += 1;
          originalSerialize(value);
        };
        server.deserializeAttachment = measuredDeserialize;
        server.serializeAttachment = measuredSerialize;
        await instance.webSocketMessage(
          server,
          JSON.stringify({ type: 'context.subscribe', contexts: ['project:overflow'] })
        );
        return attachmentCounters;
      });

      expect(await errorPromise).toEqual({
        type: 'error',
        code: 'too_many_contexts',
        max: MAX_CONTEXTS,
      });
      expect(counters).toEqual({ reads: 1, writes: 0 });
    } finally {
      ws.close();
    }
  });

  it('runs zombie close for an ack that does not change state', async () => {
    const userId = 'user-socket-noop-ack-zombie';
    const { ws, stub } = await connectWs(userId);
    try {
      await runInDurableObject(stub, async (_instance, state) => {
        const server = state.getWebSockets()[0]!;
        server.serializeAttachment({
          contexts: [],
          seq: 1001,
          acked: 0,
          ackReceived: true,
        });
      });
      const closed = new Promise<CloseEvent>(resolve => {
        ws.addEventListener('close', resolve);
      });
      ws.send(JSON.stringify({ type: 'ack', seq: 0 }));
      expect(await closed).toMatchObject({ code: 4002, reason: 'too many unacked events' });
    } finally {
      ws.close();
    }
  });
});

describe('UserSessionDO device session closure', () => {
  function closeEvent(ws: WebSocket): Promise<{ code: number; reason: string }> {
    return new Promise(resolve => {
      ws.addEventListener('close', event => resolve({ code: event.code, reason: event.reason }));
    });
  }

  it.each(['device', 'all'])('does not attach a socket after an in-flight %s close', async mode => {
    const deviceSessionId = crypto.randomUUID();
    const id = env.USER_SESSION_DO.idFromName(`user-in-flight-${mode}`);
    const stub = env.USER_SESSION_DO.get(id);
    const started = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<Awaited<ReturnType<typeof selectAccountRows>>>();
    selectAccountRows.mockImplementationOnce(() => {
      started.resolve();
      return lookup.promise;
    });
    await runInDurableObject(stub, async (instance, state) => {
      const response = instance.fetch(
        new Request(`https://do/connect?deviceSessionId=${deviceSessionId}`, {
          headers: { Upgrade: 'websocket' },
        })
      );
      try {
        const first = await Promise.race([
          started.promise.then(() => 'lookup_started'),
          response.then(() => 'upgrade_completed'),
        ]);
        expect(first).toBe('lookup_started');
        expect(
          await (mode === 'all'
            ? instance.closeAllSockets()
            : instance.closeDeviceSockets(deviceSessionId))
        ).toBe(0);
      } finally {
        lookup.resolve([{ api_token_pepper: null, blocked_at: null, blocked_reason: null }]);
      }
      expect((await response).status).toBe(401);
      expect(state.getWebSockets()).toHaveLength(0);
    });
  });

  it('refuses a new upgrade after a positive device read and a completed close', async () => {
    const deviceSessionId = crypto.randomUUID();
    const { ws, stub } = await connectWs('user-1', deviceSessionId);
    const closed = closeEvent(ws);
    selectAccountRows.mockResolvedValueOnce([]);
    expect(await stub.closeDeviceSockets(deviceSessionId)).toBe(1);
    await closed;
    const upgrade = (id: string) =>
      stub.fetch(`https://do/connect?deviceSessionId=${id}`, { headers: { Upgrade: 'websocket' } });
    expect((await upgrade(deviceSessionId)).status).toBe(401);
    selectAccountRows.mockRejectedValueOnce(new Error('fixture unavailable'));
    expect((await upgrade(deviceSessionId)).status).toBe(503);
    const active = await upgrade(crypto.randomUUID());
    expect(active.status).toBe(101);
    active.webSocket?.accept();
    active.webSocket?.close();
  });

  it('closes only sockets minted from the revoked device session', async () => {
    const userId = 'user-device-close';
    const revokedDevice = '11111111-1111-4111-8111-111111111111';
    const otherDevice = '22222222-2222-4222-8222-222222222222';
    const first = await connectWs(userId, revokedDevice);
    const second = await connectWs(userId, otherDevice);

    const firstClosed = closeEvent(first.ws);
    const secondClosed = vi.fn();
    second.ws.addEventListener('close', secondClosed);

    const closed = await first.stub.closeDeviceSockets(revokedDevice);

    expect(closed).toBe(1);
    await expect(firstClosed).resolves.toEqual({
      code: 1000,
      reason: 'device session revoked',
    });
    expect(secondClosed).not.toHaveBeenCalled();
    second.ws.close();
  });

  it('closes legacy sockets when all user sockets are revoked', async () => {
    const userId = 'user-device-close-all';
    const withDevice = await connectWs(userId, '11111111-1111-4111-8111-111111111111');
    const legacy = await connectWs(userId);

    const withDeviceClosed = closeEvent(withDevice.ws);
    const legacyClosed = closeEvent(legacy.ws);

    expect(await withDevice.stub.closeAllSockets()).toBe(2);
    await expect(withDeviceClosed).resolves.toEqual({
      code: 1000,
      reason: 'device session revoked',
    });
    await expect(legacyClosed).resolves.toEqual({
      code: 1000,
      reason: 'device session revoked',
    });
  });

  it('rejects upgrades without deviceSessionId minted at or before the revocation watermark', async () => {
    const userId = 'user-revocation-watermark';
    const id = env.USER_SESSION_DO.idFromName(userId);
    const stub = env.USER_SESSION_DO.get(id);
    const revokedAt = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(revokedAt);
    try {
      await stub.closeAllSockets();
    } finally {
      nowSpy.mockRestore();
    }
    const upgrade = (mintedAt?: string) => {
      const url = new URL('https://do/connect');
      if (mintedAt !== undefined) url.searchParams.set('mintedAt', mintedAt);
      return stub.fetch(url.toString(), { headers: { Upgrade: 'websocket' } });
    };
    for (const mintedAt of [
      undefined,
      '',
      'abc',
      '1.5',
      String(revokedAt - 1),
      String(revokedAt),
    ]) {
      expect((await upgrade(mintedAt)).status, String(mintedAt)).toBe(401);
    }
    const accepted = await upgrade(String(revokedAt + 1));
    expect(accepted.status).toBe(101);
    accepted.webSocket?.accept();
    accepted.webSocket?.close();
  });
});

describe('UserSessionDO UTS socket liveness', () => {
  type SessionStub = ReturnType<typeof env.USER_SESSION_DO.get>;

  async function attachUtsFeed(stub: SessionStub, fixture: UtsFixture): Promise<void> {
    await runInDurableObject(stub, instance => {
      Object.assign((instance as unknown as { env: Env }).env, {
        UTS_FEED: fixture.feed,
        STS: undefined,
      });
    });
  }

  function buildUtsHeaders(
    userId: string,
    options: { sid?: string; expiresAt?: number; kid?: string } = {}
  ): { headers: Headers; sid: string } {
    const now = Math.floor(Date.now() / 1000);
    const sid = options.sid ?? crypto.randomUUID();
    const headers = new Headers({ Upgrade: 'websocket' });
    setUtsSocketHeaders(headers, {
      sub: userId,
      sid,
      issuedAt: now - 10,
      expiresAt: options.expiresAt ?? now + 600,
      kid: options.kid ?? 'uts-token-00-test',
    });
    return { headers, sid };
  }

  async function connectUtsWs(
    userId: string,
    options: { sid?: string; expiresAt?: number; kid?: string } = {}
  ): Promise<{ ws: WebSocket; stub: SessionStub; sid: string }> {
    const id = env.USER_SESSION_DO.idFromName(userId);
    const stub = env.USER_SESSION_DO.get(id);
    if (activeUtsFixture !== undefined) await attachUtsFeed(stub, activeUtsFixture);
    const { headers, sid } = buildUtsHeaders(userId, options);
    const res = await stub.fetch('https://do/connect', { headers });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    return { ws, stub, sid };
  }

  async function mutateServerAttachment(
    stub: SessionStub,
    patch: Record<string, unknown>
  ): Promise<void> {
    await runInDurableObject(stub, async (_instance, state) => {
      const server = state.getWebSockets()[0]!;
      const attachment = server.deserializeAttachment() as Record<string, unknown>;
      server.serializeAttachment({ ...attachment, ...patch });
    });
  }

  function closeEvent(ws: WebSocket): Promise<{ code: number; reason: string }> {
    return new Promise(resolve => {
      ws.addEventListener('close', event => resolve({ code: event.code, reason: event.reason }));
    });
  }

  it('fails closed on malformed, mismatched or expired UTS headers', async () => {
    const userId = 'user-uts-bad-headers';
    const id = env.USER_SESSION_DO.idFromName(userId);
    const stub = env.USER_SESSION_DO.get(id);
    const partial = await stub.fetch('https://do/connect', {
      headers: { Upgrade: 'websocket', 'x-kilo-uts-sub': userId },
    });
    expect(partial.status).toBe(401);

    const now = Math.floor(Date.now() / 1000);
    const mismatchHeaders = new Headers({ Upgrade: 'websocket' });
    setUtsSocketHeaders(mismatchHeaders, {
      sub: 'someone-else',
      sid: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 600,
    });
    expect((await stub.fetch('https://do/connect', { headers: mismatchHeaders })).status).toBe(401);

    const expiredHeaders = new Headers({ Upgrade: 'websocket' });
    setUtsSocketHeaders(expiredHeaders, {
      sub: userId,
      sid: crypto.randomUUID(),
      issuedAt: now - 10,
      expiresAt: now - 1,
    });
    expect((await stub.fetch('https://do/connect', { headers: expiredHeaders })).status).toBe(401);

    const missingExpiryHeaders = new Headers({ Upgrade: 'websocket' });
    setUtsSocketHeaders(missingExpiryHeaders, {
      sub: userId,
      sid: crypto.randomUUID(),
      issuedAt: now - 10,
    });
    expect((await stub.fetch('https://do/connect', { headers: missingExpiryHeaders })).status).toBe(
      401
    );
  });

  it('accepts a live UTS socket, persists liveness and schedules its alarm', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-live';
      const { ws, stub, sid } = await connectUtsWs(userId);
      try {
        const state = await runInDurableObject(stub, async (_instance, storageState) => ({
          attachment: storageState.getWebSockets()[0]?.deserializeAttachment(),
          alarm: await storageState.storage.getAlarm(),
        }));
        expect(state.attachment).toMatchObject({
          utsSid: sid,
          utsSub: userId,
          utsKid: 'uts-token-00-test',
        });
        expect(state.attachment).toHaveProperty('utsAuthorizedAt');
        expect(state.attachment).toHaveProperty('utsRevocationCheckedAt');
        expect(state.alarm).toBeTypeOf('number');

        ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:uts'] }));
        await new Promise(r => setTimeout(r, 50));
        const msgPromise = nextMessage(ws);
        await stub.pushEvent('project:uts', 'task.created', { taskId: '1' });
        expect(await msgPromise).toMatchObject({
          type: 'event',
          context: 'project:uts',
          seq: 1,
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('reads a fresh UTS socket attachment once when no recheck is due', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-read-once';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await mutateServerAttachment(stub, { contexts: ['project:uts-read-once'] });
        await runInDurableObject(stub, async (instance, storageState) => {
          const target = instance as unknown as {
            getState: (socket: WebSocket) => unknown;
          };
          const originalGetState = target.getState.bind(instance);
          let stateReads = 0;
          target.getState = (socket: WebSocket) => {
            stateReads += 1;
            return originalGetState(socket);
          };
          const server = storageState.getWebSockets()[0]!;
          const originalDeserialize = server.deserializeAttachment.bind(server);
          let attachmentReads = 0;
          server.deserializeAttachment = () => {
            attachmentReads += 1;
            return originalDeserialize();
          };
          expect(await instance.pushEvent('project:uts-read-once', 'task.created', {})).toBe(true);
          expect(stateReads).toBe(1);
          expect(attachmentReads).toBe(1);
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('keeps the freshest state when a push shares an in-flight UTS recheck', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-shared-recheck';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        const staleCheckedAt = Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1000;
        await mutateServerAttachment(stub, {
          contexts: ['project:uts-shared'],
          utsRevocationCheckedAt: staleCheckedAt,
        });
        await runInDurableObject(stub, async (instance, storageState) => {
          const target = instance as unknown as {
            checkUtsRecord: (record: UtsSocketRecord) => Promise<UtsSocketRevocationOutcome>;
          };
          const checked = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          target.checkUtsRecord = async () => {
            checked.resolve();
            await release.promise;
            return 'live';
          };
          const first = instance.pushEvent('project:uts-shared', 'task.created', {});
          await checked.promise;
          const second = instance.pushEvent('project:uts-shared', 'task.created', {});
          release.resolve();
          expect(await Promise.all([first, second])).toEqual([true, true]);
          const attachment = storageState.getWebSockets()[0]!.deserializeAttachment() as {
            seq: number;
            utsRevocationCheckedAt?: number;
          };
          expect(attachment.seq).toBe(2);
          expect(attachment.utsRevocationCheckedAt).toBeGreaterThan(staleCheckedAt);
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('keeps both concurrent frame updates when they share an in-flight UTS recheck', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-shared-frame-recheck';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await mutateServerAttachment(stub, {
          utsRevocationCheckedAt: Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1000,
        });
        await runInDurableObject(stub, async (instance, storageState) => {
          const target = instance as unknown as {
            checkUtsRecord: (record: UtsSocketRecord) => Promise<UtsSocketRevocationOutcome>;
          };
          const checked = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          target.checkUtsRecord = async () => {
            checked.resolve();
            await release.promise;
            return 'live';
          };
          const server = storageState.getWebSockets()[0]!;
          const first = instance.webSocketMessage(
            server,
            JSON.stringify({ type: 'context.subscribe', contexts: ['project:a'] })
          );
          await checked.promise;
          const second = instance.webSocketMessage(
            server,
            JSON.stringify({ type: 'context.subscribe', contexts: ['project:b'] })
          );
          const third = instance.webSocketMessage(
            server,
            JSON.stringify({ type: 'context.subscribe', contexts: ['project:c'] })
          );
          release.resolve();
          await Promise.all([first, second, third]);
          const attachment = server.deserializeAttachment() as { contexts: string[] };
          expect(new Set(attachment.contexts)).toEqual(
            new Set(['project:a', 'project:b', 'project:c'])
          );
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('persists every canonical UTS liveness field on saveState without leaking extras', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-liveness-picker';
      const sid = crypto.randomUUID();
      const { ws, stub } = await connectUtsWs(userId, { sid });
      try {
        const now = Date.now();
        const nowSeconds = Math.floor(now / 1000);
        const expected = {
          utsSid: sid,
          utsSub: userId,
          utsOrg: 'org_liveness',
          utsIssuedAt: nowSeconds - 10,
          utsExpiresAt: nowSeconds + 600,
          utsKid: 'uts-token-00-test',
          utsAuthorizedAt: now,
          utsRevocationCheckedAt: now,
        };
        expect(Object.keys(expected).sort()).toEqual(
          Object.keys(utsSocketLivenessSchema.shape).sort()
        );
        await mutateServerAttachment(stub, { ...expected, unrelatedExtra: 'must-not-persist' });

        ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:uts-pick'] }));
        const attachment = await vi.waitFor(async () => {
          const current = await runInDurableObject(stub, async (_instance, state) => {
            return state.getWebSockets()[0]?.deserializeAttachment() as Record<string, unknown>;
          });
          expect(current.contexts).toContain('project:uts-pick');
          return current;
        });
        for (const key of Object.keys(utsSocketLivenessSchema.shape)) {
          expect(attachment[key]).toEqual(expected[key as keyof typeof expected]);
        }
        expect(attachment).not.toHaveProperty('unrelatedExtra');
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('closes an expired UTS socket with 1008 before delivering events', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-expired-socket';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:uts-exp'] }));
        await new Promise(r => setTimeout(r, 50));
        await runInDurableObject(stub, async (_instance, state) => {
          const server = state.getWebSockets()[0]!;
          const attachment = server.deserializeAttachment() as Record<string, unknown>;
          server.serializeAttachment({
            ...attachment,
            utsExpiresAt: Math.floor(Date.now() / 1000) - 1,
          });
        });
        const closed = new Promise<number>(resolve => {
          ws.addEventListener('close', event => resolve(event.code));
        });
        expect(await stub.pushEvent('project:uts-exp', 'task.created', {})).toBe(false);
        expect(await closed).toBe(1008);
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('arms the UTS alarm once per sweep across multiple open sockets', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-alarm-single-arm';
      const first = await connectUtsWs(userId);
      const second = await connectUtsWs(userId);
      try {
        await runInDurableObject(first.stub, async instance => {
          const target = instance as unknown as { armUtsAlarm: () => Promise<void> };
          const arm = target.armUtsAlarm.bind(instance);
          let calls = 0;
          target.armUtsAlarm = async () => {
            calls += 1;
            await arm();
          };
          await instance.alarm();
          expect(calls).toBe(1);
        });
        const alarm = await runInDurableObject(first.stub, (_instance, state) =>
          state.storage.getAlarm()
        );
        expect(alarm).toBeTypeOf('number');
      } finally {
        first.ws.close();
        second.ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('rechecks revocation in alarm and closes a revoked UTS socket with 1008', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-revoked-socket';
      const sid = crypto.randomUUID();
      const { ws, stub } = await connectUtsWs(userId, { sid });
      try {
        await mutateServerAttachment(stub, {
          utsRevocationCheckedAt: Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1000,
        });
        fixture.setHeadAgeSeconds(0);
        await fixture.setRevokedSessions([sid]);
        const closed = new Promise<number>(resolve => {
          ws.addEventListener('close', event => resolve(event.code));
        });
        await runInDurableObject(stub, async instance => {
          await instance.alarm();
        });
        expect(await closed).toBe(1008);
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('closes a UTS socket with retryable 1013 when the feed is unavailable', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-feed-unavailable';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await mutateServerAttachment(stub, {
          utsRevocationCheckedAt: Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1000,
        });
        fixture.setAvailable(false);
        const closed = new Promise<number>(resolve => {
          ws.addEventListener('close', event => resolve(event.code));
        });
        await runInDurableObject(stub, async instance => {
          await instance.alarm();
        });
        expect(await closed).toBe(1013);
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('closes a UTS socket with retryable 1013 during alarm past the max unchecked gap', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-alarm-gap';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await mutateServerAttachment(stub, {
          utsAuthorizedAt: Date.now(),
          utsRevocationCheckedAt: Date.now() - UTS_SOCKET_MAX_UNCHECKED_MS - 1000,
        });
        const closed = closeEvent(ws);
        await runInDurableObject(stub, async instance => {
          await instance.alarm();
        });
        expect(await closed).toEqual({ code: 1013, reason: 'Session revalidation required' });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('does not recheck revocation during alarm for a non-due UTS socket', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-alarm-not-due';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await mutateServerAttachment(stub, { utsRevocationCheckedAt: Date.now() });
        fixture.calls.head = 0;
        fixture.calls.list = 0;
        fixture.calls.bootstrap = 0;
        fixture.calls.jwks = 0;
        await runInDurableObject(stub, async (instance, state) => {
          await instance.alarm();
          expect(await state.storage.getAlarm()).toBeTypeOf('number');
        });
        expect(fixture.calls).toEqual({ head: 0, list: 0, bootstrap: 0, jwks: 0 });
        expect(ws.readyState).toBe(1 /* OPEN */);
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('revalidates only the due UTS socket during alarm across multiple open sockets', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-alarm-mixed-due';
      const dueSid = crypto.randomUUID();
      const freshSid = crypto.randomUUID();
      const due = await connectUtsWs(userId, { sid: dueSid });
      const fresh = await connectUtsWs(userId, { sid: freshSid });
      try {
        const dueCheckedAt = Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1000;
        const freshCheckedAt = Date.now() - 1000;
        await runInDurableObject(due.stub, async (_instance, state) => {
          for (const server of state.getWebSockets()) {
            const attachment = server.deserializeAttachment() as Record<string, unknown>;
            if (attachment.utsSid === dueSid) {
              server.serializeAttachment({ ...attachment, utsRevocationCheckedAt: dueCheckedAt });
            } else if (attachment.utsSid === freshSid) {
              server.serializeAttachment({ ...attachment, utsRevocationCheckedAt: freshCheckedAt });
            }
          }
        });
        fixture.setHeadAgeSeconds(0);
        fixture.calls.head = 0;
        fixture.calls.list = 0;
        fixture.calls.bootstrap = 0;
        fixture.calls.jwks = 0;
        await runInDurableObject(due.stub, async (instance, state) => {
          await instance.alarm();
          expect(await state.storage.getAlarm()).toBeTypeOf('number');
          const attachments = new Map(
            state.getWebSockets().map(server => {
              const attachment = server.deserializeAttachment() as Record<string, unknown>;
              return [attachment.utsSid, attachment] as const;
            })
          );
          expect(attachments.get(dueSid)?.utsRevocationCheckedAt).toBeGreaterThan(dueCheckedAt);
          expect(attachments.get(freshSid)?.utsRevocationCheckedAt).toBe(freshCheckedAt);
        });
        expect(fixture.calls).toEqual({ head: 1, list: 0, bootstrap: 0, jwks: 0 });
        expect(due.ws.readyState).toBe(1 /* OPEN */);
        expect(fresh.ws.readyState).toBe(1 /* OPEN */);
      } finally {
        due.ws.close();
        fresh.ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('hasContext excludes UTS sockets past their authorization deadline without side effects', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-has-context-expired';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:uts-hc'] }));
        await new Promise(r => setTimeout(r, 50));
        expect(await stub.hasContext('project:uts-hc')).toBe(true);
        await runInDurableObject(stub, async (instance, state) => {
          const server = state.getWebSockets()[0]!;
          const attachment = server.deserializeAttachment() as Record<string, unknown>;
          server.serializeAttachment({
            ...attachment,
            utsAuthorizedAt: 1,
            utsRevocationCheckedAt: Date.now(),
          });
          const before = server.deserializeAttachment();
          const alarmBefore = await state.storage.getAlarm();
          expect(await instance.hasContext('project:uts-hc')).toBe(false);
          expect(server.deserializeAttachment()).toEqual(before);
          expect(await state.storage.getAlarm()).toBe(alarmBefore);
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('refuses revoked UTS upgrades with 401 and feed outages with 503', async () => {
    const revokedFixture = await createUtsFixture('production');
    revokedFixture.setHeadAgeSeconds(2);
    const downFixture = await createUtsFixture('production');
    downFixture.setHeadAgeSeconds(2);
    try {
      const revokedUser = 'user-uts-fetch-revoked';
      const revokedStub = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(revokedUser));
      await attachUtsFeed(revokedStub, revokedFixture);
      const revoked = buildUtsHeaders(revokedUser);
      await revokedFixture.setRevokedSessions([revoked.sid]);
      revokedFixture.setHeadAgeSeconds(0);
      const revokedRes = await revokedStub.fetch('https://do/connect', {
        headers: revoked.headers,
      });
      expect(revokedRes.status).toBe(401);

      const downUser = 'user-uts-fetch-down';
      const downStub = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(downUser));
      await attachUtsFeed(downStub, downFixture);
      const down = buildUtsHeaders(downUser);
      downFixture.setAvailable(false);
      const downRes = await downStub.fetch('https://do/connect', { headers: down.headers });
      expect(downRes.status).toBe(503);
      expect(downRes.headers.get('retry-after')).toBe('5');
    } finally {
      restoreUtsFeed();
    }
  });

  it('rejects an upgrade revoked while its UTS feed check is in flight', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-fetch-inflight-revoked';
      const stub = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(userId));
      await attachUtsFeed(stub, fixture);
      const { headers } = buildUtsHeaders(userId);
      await runInDurableObject(stub, async instance => {
        const target = instance as unknown as {
          checkUtsRecord: (record: UtsSocketRecord) => Promise<UtsSocketRevocationOutcome>;
        };
        const checked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        target.checkUtsRecord = async () => {
          checked.resolve();
          await release.promise;
          return 'live';
        };
        const pending = instance.fetch(new Request('https://do/connect', { headers }));
        await checked.promise;
        await instance.closeAllSockets();
        release.resolve();
        expect((await pending).status).toBe(401);
      });
    } finally {
      restoreUtsFeed();
    }
  });

  it('rejects an upgrade whose UTS session expires while its feed check is in flight', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    const realNow = Date.now;
    const clock = vi.spyOn(Date, 'now');
    let now = realNow();
    clock.mockImplementation(() => now);
    try {
      const userId = 'user-uts-fetch-inflight-expired';
      const stub = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(userId));
      await attachUtsFeed(stub, fixture);
      const expiresAt = Math.floor(now / 1000) + 5;
      const { headers } = buildUtsHeaders(userId, { expiresAt });
      await runInDurableObject(stub, async instance => {
        const target = instance as unknown as {
          checkUtsRecord: (record: UtsSocketRecord) => Promise<UtsSocketRevocationOutcome>;
        };
        const checked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        target.checkUtsRecord = async () => {
          checked.resolve();
          await release.promise;
          return 'live';
        };
        const pending = instance.fetch(new Request('https://do/connect', { headers }));
        await checked.promise;
        now = expiresAt * 1000;
        release.resolve();
        expect((await pending).status).toBe(401);
      });
    } finally {
      clock.mockRestore();
      restoreUtsFeed();
    }
  });

  it('closes an expired UTS socket and ignores its frame', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-frame-expired';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await mutateServerAttachment(stub, {
          contexts: ['project:kept'],
          utsAuthorizedAt: 1,
          utsRevocationCheckedAt: Date.now(),
        });
        const closed = closeEvent(ws);
        ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:ignored'] }));
        expect(await closed).toEqual({ code: 1008, reason: 'Session expired' });
        await runInDurableObject(stub, (_instance, state) => {
          const contexts = state.getWebSockets().flatMap(socket => {
            const attachment = socket.deserializeAttachment() as { contexts?: string[] };
            return attachment.contexts ?? [];
          });
          expect(contexts).not.toContain('project:ignored');
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('rechecks revocation on a client frame and ignores it when revoked', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-frame-revoked';
      const sid = crypto.randomUUID();
      const { ws, stub } = await connectUtsWs(userId, { sid });
      try {
        await mutateServerAttachment(stub, {
          contexts: ['project:kept'],
          utsRevocationCheckedAt: Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1000,
        });
        fixture.setHeadAgeSeconds(0);
        await fixture.setRevokedSessions([sid]);
        const closed = closeEvent(ws);
        ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:ignored'] }));
        expect(await closed).toEqual({ code: 1008, reason: 'Session revoked' });
        await runInDurableObject(stub, (_instance, state) => {
          const contexts = state.getWebSockets().flatMap(socket => {
            const attachment = socket.deserializeAttachment() as { contexts?: string[] };
            return attachment.contexts ?? [];
          });
          expect(contexts).not.toContain('project:ignored');
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('closes a UTS socket with 1013 and ignores its frame past the max unchecked gap', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-frame-gap';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await mutateServerAttachment(stub, {
          contexts: ['project:kept'],
          utsAuthorizedAt: Date.now(),
          utsRevocationCheckedAt: Date.now() - UTS_SOCKET_MAX_UNCHECKED_MS - 1000,
        });
        const closed = closeEvent(ws);
        ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:ignored'] }));
        expect(await closed).toEqual({ code: 1013, reason: 'Session revalidation required' });
        await runInDurableObject(stub, (_instance, state) => {
          const contexts = state.getWebSockets().flatMap(socket => {
            const attachment = socket.deserializeAttachment() as { contexts?: string[] };
            return attachment.contexts ?? [];
          });
          expect(contexts).not.toContain('project:ignored');
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('rechecks revocation before delivering an event and closes a revoked socket with 1008', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-push-revoked';
      const sid = crypto.randomUUID();
      const { ws, stub } = await connectUtsWs(userId, { sid });
      try {
        await mutateServerAttachment(stub, {
          contexts: ['project:push'],
          utsRevocationCheckedAt: Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1000,
        });
        fixture.setHeadAgeSeconds(0);
        await fixture.setRevokedSessions([sid]);
        let received = false;
        ws.addEventListener('message', () => {
          received = true;
        });
        const closed = closeEvent(ws);
        expect(await stub.pushEvent('project:push', 'task.created', {})).toBe(false);
        expect(await closed).toEqual({ code: 1008, reason: 'Session revoked' });
        expect(received).toBe(false);
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('closes a UTS socket with 1013 before delivering when the feed is unavailable', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-push-unavailable';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await mutateServerAttachment(stub, {
          contexts: ['project:push-down'],
          utsRevocationCheckedAt: Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1000,
        });
        fixture.setAvailable(false);
        let received = false;
        ws.addEventListener('message', () => {
          received = true;
        });
        const closed = closeEvent(ws);
        expect(await stub.pushEvent('project:push-down', 'task.created', {})).toBe(false);
        expect((await closed).code).toBe(1013);
        expect(received).toBe(false);
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('closes a UTS socket with 1013 before delivering past the max unchecked gap', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-push-gap';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await mutateServerAttachment(stub, {
          contexts: ['project:push-gap'],
          utsAuthorizedAt: Date.now(),
          utsRevocationCheckedAt: Date.now() - UTS_SOCKET_MAX_UNCHECKED_MS - 1000,
        });
        const closed = closeEvent(ws);
        expect(await stub.pushEvent('project:push-gap', 'task.created', {})).toBe(false);
        expect(await closed).toEqual({ code: 1013, reason: 'Session revalidation required' });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it.each(['pushEvent', 'alarm'] as const)(
    'closes a UTS socket past its 12h authorization deadline during %s',
    async operation => {
      const fixture = await createUtsFixture('production');
      fixture.setHeadAgeSeconds(2);
      installUtsFeed(fixture);
      try {
        const userId = `user-uts-deadline-${operation}`;
        const expiresAt = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
        const { ws, stub } = await connectUtsWs(userId, { expiresAt });
        try {
          await mutateServerAttachment(stub, {
            contexts: ['project:deadline'],
            utsAuthorizedAt: Date.now() - UTS_SOCKET_AUTHORIZATION_DEADLINE_MS - 1000,
            utsRevocationCheckedAt: Date.now(),
          });
          const closed = closeEvent(ws);
          if (operation === 'pushEvent') {
            expect(await stub.pushEvent('project:deadline', 'task.created', {})).toBe(false);
          } else {
            await runInDurableObject(stub, async instance => {
              await instance.alarm();
            });
          }
          expect(await closed).toEqual({ code: 1008, reason: 'Session expired' });
        } finally {
          ws.close();
        }
      } finally {
        restoreUtsFeed();
      }
    }
  );

  it('hasContext excludes UTS sockets past the max unchecked gap without side effects', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-has-context-gap';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await mutateServerAttachment(stub, {
          contexts: ['project:uts-hc-gap'],
          utsAuthorizedAt: Date.now(),
          utsRevocationCheckedAt: Date.now() - UTS_SOCKET_MAX_UNCHECKED_MS - 1000,
        });
        await runInDurableObject(stub, async (instance, state) => {
          const server = state.getWebSockets()[0]!;
          const before = server.deserializeAttachment();
          const alarmBefore = await state.storage.getAlarm();
          expect(await instance.hasContext('project:uts-hc-gap')).toBe(false);
          expect(server.deserializeAttachment()).toEqual(before);
          expect(await state.storage.getAlarm()).toBe(alarmBefore);
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  async function subscribeUtsContexts(
    sockets: { ws: WebSocket; stub: SessionStub }[],
    context: string
  ): Promise<void> {
    for (const socket of sockets) {
      socket.ws.send(JSON.stringify({ type: 'context.subscribe', contexts: [context] }));
    }
    const stub = sockets[0]!.stub;
    await vi.waitFor(async () => {
      const contexts = await runInDurableObject(stub, (_instance, state) =>
        state
          .getWebSockets()
          .map(server => (server.deserializeAttachment() as { contexts?: string[] }).contexts ?? [])
      );
      expect(contexts).toHaveLength(sockets.length);
      for (const entries of contexts) expect(entries).toContain(context);
    });
  }

  async function markAllSocketsDue(stub: SessionStub): Promise<void> {
    const staleCheckedAt = Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1000;
    await runInDurableObject(stub, (_instance, state) => {
      for (const server of state.getWebSockets()) {
        const attachment = server.deserializeAttachment() as Record<string, unknown>;
        server.serializeAttachment({ ...attachment, utsRevocationCheckedAt: staleCheckedAt });
      }
    });
  }

  it('starts independent UTS revalidations concurrently and arms the alarm once per push', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-concurrent-revalidation';
      const firstSid = crypto.randomUUID();
      const secondSid = crypto.randomUUID();
      const first = await connectUtsWs(userId, { sid: firstSid });
      const second = await connectUtsWs(userId, { sid: secondSid });
      try {
        await subscribeUtsContexts([first, second], 'project:concurrent');
        await markAllSocketsDue(first.stub);
        await runInDurableObject(first.stub, async (instance, state) => {
          const target = instance as unknown as {
            checkUtsRecord: (record: UtsSocketRecord) => Promise<UtsSocketRevocationOutcome>;
            armUtsAlarm: () => Promise<void>;
          };
          const started: string[] = [];
          const release = Promise.withResolvers<void>();
          target.checkUtsRecord = async record => {
            started.push(record.sid);
            await release.promise;
            return 'live';
          };
          const arm = target.armUtsAlarm.bind(instance);
          let arms = 0;
          target.armUtsAlarm = async () => {
            arms += 1;
            await arm();
          };
          const pending = instance.pushEvent('project:concurrent', 'task.created', {});
          try {
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(new Set(started)).toEqual(new Set([firstSid, secondSid]));
            expect(arms).toBe(0);
          } finally {
            release.resolve();
          }
          expect(await pending).toBe(true);
          expect(arms).toBe(1);
          const seqs = state
            .getWebSockets()
            .map(server => (server.deserializeAttachment() as { seq: number }).seq)
            .sort();
          expect(seqs).toEqual([1, 1]);
        });
      } finally {
        first.ws.close();
        second.ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('delivers a ready UTS socket before an unrelated slow check settles', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-early-delivery';
      const fastSid = crypto.randomUUID();
      const slowSid = crypto.randomUUID();
      const fast = await connectUtsWs(userId, { sid: fastSid });
      const slow = await connectUtsWs(userId, { sid: slowSid });
      try {
        await subscribeUtsContexts([fast, slow], 'project:early');
        await markAllSocketsDue(fast.stub);
        await runInDurableObject(fast.stub, async (instance, state) => {
          const target = instance as unknown as {
            checkUtsRecord: (record: UtsSocketRecord) => Promise<UtsSocketRevocationOutcome>;
          };
          const slowStarted = Promise.withResolvers<void>();
          const releaseSlow = Promise.withResolvers<void>();
          target.checkUtsRecord = async record => {
            if (record.sid === slowSid) {
              slowStarted.resolve();
              await releaseSlow.promise;
            }
            return 'live';
          };
          const pending = instance.pushEvent('project:early', 'task.created', {});
          await slowStarted.promise;
          const seqFor = (sid: string): number | undefined => {
            const server = state
              .getWebSockets()
              .find(
                socket => (socket.deserializeAttachment() as { utsSid?: string }).utsSid === sid
              );
            return (server?.deserializeAttachment() as { seq?: number } | undefined)?.seq;
          };
          await vi.waitFor(() => expect(seqFor(fastSid)).toBe(1));
          expect(seqFor(slowSid)).toBe(0);
          releaseSlow.resolve();
          expect(await pending).toBe(true);
          expect(seqFor(fastSid)).toBe(1);
          expect(seqFor(slowSid)).toBe(1);
        });
      } finally {
        fast.ws.close();
        slow.ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('handles mixed live, revoked and unavailable UTS sockets in one push', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-mixed-outcomes';
      const liveSid = crypto.randomUUID();
      const revokedSid = crypto.randomUUID();
      const unavailableSid = crypto.randomUUID();
      const live = await connectUtsWs(userId, { sid: liveSid });
      const revoked = await connectUtsWs(userId, { sid: revokedSid });
      const unavailable = await connectUtsWs(userId, { sid: unavailableSid });
      try {
        await subscribeUtsContexts([live, revoked, unavailable], 'project:mixed');
        await markAllSocketsDue(live.stub);
        const revokedClosed = closeEvent(revoked.ws);
        const unavailableClosed = closeEvent(unavailable.ws);
        await runInDurableObject(live.stub, async (instance, state) => {
          const target = instance as unknown as {
            checkUtsRecord: (record: UtsSocketRecord) => Promise<UtsSocketRevocationOutcome>;
            armUtsAlarm: () => Promise<void>;
          };
          target.checkUtsRecord = async record => {
            if (record.sid === liveSid) return 'live';
            if (record.sid === revokedSid) return 'revoked';
            return 'unavailable';
          };
          const arm = target.armUtsAlarm.bind(instance);
          let arms = 0;
          target.armUtsAlarm = async () => {
            arms += 1;
            await arm();
          };
          expect(await instance.pushEvent('project:mixed', 'task.created', {})).toBe(true);
          expect(arms).toBe(1);
          const attachments = state.getWebSockets().map(server => {
            return server.deserializeAttachment() as { utsSid?: string; seq: number };
          });
          expect(attachments.find(attachment => attachment.utsSid === liveSid)?.seq).toBe(1);
        });
        expect(await revokedClosed).toEqual({ code: 1008, reason: 'Session revoked' });
        expect(await unavailableClosed).toEqual({
          code: 1013,
          reason: 'Session check unavailable',
        });
        expect(live.ws.readyState).toBe(1 /* OPEN */);
      } finally {
        live.ws.close();
        revoked.ws.close();
        unavailable.ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('deduplicates a shared-record UTS check across sockets and arms the alarm once', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-shared-record';
      const stub = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(userId));
      await attachUtsFeed(stub, fixture);
      const { headers } = buildUtsHeaders(userId);
      const firstRes = await stub.fetch('https://do/connect', { headers: new Headers(headers) });
      const secondRes = await stub.fetch('https://do/connect', { headers: new Headers(headers) });
      expect(firstRes.status).toBe(101);
      expect(secondRes.status).toBe(101);
      const firstWs = firstRes.webSocket!;
      const secondWs = secondRes.webSocket!;
      firstWs.accept();
      secondWs.accept();
      try {
        await subscribeUtsContexts(
          [
            { ws: firstWs, stub },
            { ws: secondWs, stub },
          ],
          'project:shared-record'
        );
        await markAllSocketsDue(stub);
        fixture.setHeadAgeSeconds(0);
        fixture.calls.head = 0;
        fixture.calls.list = 0;
        fixture.calls.bootstrap = 0;
        fixture.calls.jwks = 0;
        await runInDurableObject(stub, async (instance, state) => {
          const target = instance as unknown as { armUtsAlarm: () => Promise<void> };
          const arm = target.armUtsAlarm.bind(instance);
          let arms = 0;
          target.armUtsAlarm = async () => {
            arms += 1;
            await arm();
          };
          expect(await instance.pushEvent('project:shared-record', 'task.created', {})).toBe(true);
          expect(arms).toBe(1);
          const seqs = state
            .getWebSockets()
            .map(server => (server.deserializeAttachment() as { seq: number }).seq);
          expect(seqs).toEqual([1, 1]);
        });
        expect(fixture.calls).toEqual({ head: 1, list: 0, bootstrap: 0, jwks: 0 });
      } finally {
        firstWs.close();
        secondWs.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('skips delivery when a UTS socket unsubscribes during its revalidation', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-concurrent-unsubscribe';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await subscribeUtsContexts([{ ws, stub }], 'project:unsubscribe');
        await markAllSocketsDue(stub);
        await runInDurableObject(stub, async (instance, state) => {
          const target = instance as unknown as {
            checkUtsRecord: (record: UtsSocketRecord) => Promise<UtsSocketRevocationOutcome>;
          };
          const started = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          target.checkUtsRecord = async () => {
            started.resolve();
            await release.promise;
            return 'live';
          };
          const pending = instance.pushEvent('project:unsubscribe', 'task.created', {});
          await started.promise;
          const server = state.getWebSockets()[0]!;
          const attachment = server.deserializeAttachment() as Record<string, unknown>;
          server.serializeAttachment({ ...attachment, contexts: [] });
          release.resolve();
          expect(await pending).toBe(false);
          const updated = server.deserializeAttachment() as { contexts: string[]; seq: number };
          expect(updated.contexts).toEqual([]);
          expect(updated.seq).toBe(0);
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('preserves concurrent ack state across overlapping pushes sharing a UTS recheck', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-overlapping-pushes';
      const { ws, stub } = await connectUtsWs(userId);
      try {
        await subscribeUtsContexts([{ ws, stub }], 'project:overlap');
        await markAllSocketsDue(stub);
        await runInDurableObject(stub, async (instance, state) => {
          const target = instance as unknown as {
            checkUtsRecord: (record: UtsSocketRecord) => Promise<UtsSocketRevocationOutcome>;
          };
          const started = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          let checks = 0;
          target.checkUtsRecord = async () => {
            checks += 1;
            started.resolve();
            await release.promise;
            return 'live';
          };
          const first = instance.pushEvent('project:overlap', 'task.created', {});
          await started.promise;
          const second = instance.pushEvent('project:overlap', 'task.updated', {});
          const server = state.getWebSockets()[0]!;
          const attachment = server.deserializeAttachment() as Record<string, unknown>;
          server.serializeAttachment({ ...attachment, acked: 0, ackReceived: true });
          release.resolve();
          expect(await Promise.all([first, second])).toEqual([true, true]);
          expect(checks).toBe(1);
          const updated = server.deserializeAttachment() as {
            seq: number;
            acked: number;
            ackReceived: boolean;
            contexts: string[];
          };
          expect(updated.seq).toBe(2);
          expect(updated.acked).toBe(0);
          expect(updated.ackReceived).toBe(true);
          expect(updated.contexts).toContain('project:overlap');
        });
      } finally {
        ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });

  it('restores the UTS alarm when one concurrent push check rejects', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setHeadAgeSeconds(2);
    installUtsFeed(fixture);
    try {
      const userId = 'user-uts-push-check-rejected';
      const rejectedSid = crypto.randomUUID();
      const revokedSid = crypto.randomUUID();
      const rejected = await connectUtsWs(userId, { sid: rejectedSid });
      const revoked = await connectUtsWs(userId, { sid: revokedSid });
      try {
        await subscribeUtsContexts([rejected, revoked], 'project:rejected');
        await markAllSocketsDue(rejected.stub);
        const revokedClosed = closeEvent(revoked.ws);
        await runInDurableObject(rejected.stub, async instance => {
          const target = instance as unknown as {
            checkUtsRecord: (record: UtsSocketRecord) => Promise<UtsSocketRevocationOutcome>;
            revalidateUtsSocket: (...args: unknown[]) => Promise<unknown>;
            armUtsAlarm: () => Promise<void>;
          };
          target.checkUtsRecord = async record => (record.sid === revokedSid ? 'revoked' : 'live');
          const revalidate = target.revalidateUtsSocket.bind(instance) as (
            ...args: unknown[]
          ) => Promise<unknown>;
          target.revalidateUtsSocket = async (ws, ...rest) => {
            const attachment = (ws as WebSocket).deserializeAttachment() as { utsSid?: string };
            if (attachment.utsSid === rejectedSid) throw new Error('check rejected');
            return revalidate(ws, ...rest);
          };
          const arm = target.armUtsAlarm.bind(instance);
          let arms = 0;
          target.armUtsAlarm = async () => {
            arms += 1;
            await arm();
          };
          await expect(instance.pushEvent('project:rejected', 'task.created', {})).rejects.toThrow(
            'check rejected'
          );
          expect(arms).toBe(1);
        });
        expect(await revokedClosed).toEqual({ code: 1008, reason: 'Session revoked' });
      } finally {
        rejected.ws.close();
        revoked.ws.close();
      }
    } finally {
      restoreUtsFeed();
    }
  });
});
