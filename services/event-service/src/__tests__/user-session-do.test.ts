import { selectAccountRows } from './setup';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { createUtsFixture, type UtsFixture } from '@kilocode/worker-uts-auth/testing';
import {
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  setUtsSocketHeaders,
  type UtsSocketRecord,
} from '../uts-socket-revocation';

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

describe('UserSessionDO UTS socket enforcement', () => {
  let openClock: { mockReturnValue(value: number): unknown; mockRestore(): void };
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  beforeEach(() => {
    openClock = vi.spyOn(Date, 'now');
  });

  afterEach(() => {
    openClock.mockRestore();
  });

  async function installFeed(
    stub: ReturnType<typeof env.USER_SESSION_DO.get>,
    feed: UtsFixture['feed']
  ): Promise<void> {
    await runInDurableObject(stub, instance => {
      const durableEnv = (instance as unknown as { env: Record<string, unknown> }).env;
      // The local fixture serves the feed directly; drop the test pool's STS stub so the
      // production feed-auth path does not try to mint a service token for it.
      Object.defineProperty(durableEnv, 'UTS_FEED', { configurable: true, value: feed });
      Object.defineProperty(durableEnv, 'STS', { configurable: true, value: undefined });
      Object.defineProperty(durableEnv, 'STS_BROKER_CALLER_HMAC_KEY', {
        configurable: true,
        value: undefined,
      });
    });
  }

  async function connectUts(
    userId: string,
    record: UtsSocketRecord,
    fixture: UtsFixture
  ): Promise<{
    res: Response;
    ws: WebSocket | null;
    stub: ReturnType<typeof env.USER_SESSION_DO.get>;
  }> {
    const id = env.USER_SESSION_DO.idFromName(userId);
    const stub = env.USER_SESSION_DO.get(id);
    await installFeed(stub, fixture.feed);
    const headers = new Headers({ Upgrade: 'websocket' });
    setUtsSocketHeaders(headers, record);
    const res = await stub.fetch(new Request('https://do/connect', { headers }));
    const ws = res.webSocket;
    ws?.accept();
    return { res, ws, stub };
  }

  function recordFor(userId: string, overrides: Partial<UtsSocketRecord> = {}): UtsSocketRecord {
    return {
      sub: userId,
      sid: crypto.randomUUID(),
      issuedAt: nowSeconds(),
      expiresAt: nowSeconds() + 600,
      ...overrides,
    };
  }

  function closeEvent(ws: WebSocket): Promise<{ code: number; reason: string }> {
    return new Promise(resolve => {
      ws.addEventListener('close', event => resolve({ code: event.code, reason: event.reason }));
    });
  }

  it('rejects mismatched, expired, revoked, and uncheckable UTS upgrades', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'uts-upgrade-user';
    const mismatch = await connectUts(userId, recordFor('other-user'), fixture);
    expect(mismatch.res.status).toBe(401);

    const expired = await connectUts(
      userId,
      recordFor(userId, { expiresAt: nowSeconds() - 1 }),
      fixture
    );
    expect(expired.res.status).toBe(401);

    const revokedSid = crypto.randomUUID();
    await fixture.setRevokedSessions([revokedSid]);
    const revoked = await connectUts(userId, recordFor(userId, { sid: revokedSid }), fixture);
    expect(revoked.res.status).toBe(401);

    const revokedKid = 'revoked-signing-key';
    await fixture.setRevokedKids([revokedKid]);
    const revokedKey = await connectUts(userId, recordFor(userId, { kid: revokedKid }), fixture);
    expect(revokedKey.res.status).toBe(401);

    const unavailableFixture = await createUtsFixture('production');
    unavailableFixture.setAvailable(false);
    const unavailable = await connectUts(userId, recordFor(userId), unavailableFixture);
    expect(unavailable.res.status).toBe(503);
    expect(unavailable.res.headers.get('retry-after')).toBe('5');

    const valid = await connectUts(userId, recordFor(userId), fixture);
    expect(valid.res.status).toBe(101);
    valid.ws?.close();
  });

  it('preserves UTS liveness fields across subscribe, ack, and pushEvent', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'uts-attachment-user';
    const record = recordFor(userId);
    const { ws, stub } = await connectUts(userId, record, fixture);
    if (!ws) throw new Error('expected a UTS WebSocket');

    const attachment = () =>
      runInDurableObject(stub, (_instance, state) =>
        state.getWebSockets()[0]?.deserializeAttachment()
      );
    const initial = (await attachment()) as Record<string, unknown>;
    expect(initial).toMatchObject({
      utsSub: userId,
      utsSid: record.sid,
      utsIssuedAt: record.issuedAt,
      utsExpiresAt: record.expiresAt,
    });
    expect(typeof initial.utsRevocationCheckedAt).toBe('number');

    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:uts'] }));
    await new Promise(r => setTimeout(r, 50));
    expect(await attachment()).toMatchObject({ utsSid: record.sid, utsSub: userId });

    ws.send(JSON.stringify({ type: 'ack', seq: 0 }));
    await new Promise(r => setTimeout(r, 50));
    expect(await attachment()).toMatchObject({ utsSid: record.sid, utsSub: userId });

    await stub.pushEvent('project:uts', 'sample', {});
    expect(await attachment()).toMatchObject({ utsSid: record.sid, utsSub: userId });

    const attachmentAfter = (await attachment()) as Record<string, unknown>;
    expect(attachmentAfter).toMatchObject({
      utsSub: userId,
      utsSid: record.sid,
      utsIssuedAt: record.issuedAt,
      utsExpiresAt: record.expiresAt,
      utsAuthorizedAt: initial.utsAuthorizedAt,
      utsRevocationCheckedAt: initial.utsRevocationCheckedAt,
    });
    ws.close();
  });

  it('rechecks a UTS socket before pushEvent and closes revoked sessions', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'uts-revoked-user';
    const record = recordFor(userId);
    const { ws, stub } = await connectUts(userId, record, fixture);
    if (!ws) throw new Error('expected a UTS WebSocket');
    const closed = closeEvent(ws);
    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:revoked'] }));
    await new Promise(r => setTimeout(r, 50));

    await fixture.setRevokedSessions([record.sid]);
    const realNow = Date.now();
    openClock.mockReturnValue(realNow + UTS_SOCKET_RECHECK_INTERVAL_MS + 1000);
    await expect(stub.pushEvent('project:revoked', 'sample', {})).resolves.toBe(false);
    await expect(closed).resolves.toEqual({ code: 1008, reason: 'Session revoked' });
  });

  it('closes a UTS socket with a retryable code when the feed is unavailable', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'uts-unavailable-user';
    const record = recordFor(userId);
    const { ws, stub } = await connectUts(userId, record, fixture);
    if (!ws) throw new Error('expected a UTS WebSocket');
    const closed = closeEvent(ws);
    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:unavailable'] }));
    await new Promise(r => setTimeout(r, 50));

    fixture.setAvailable(false);
    const realNow = Date.now();
    // Past the verifier's 55 s held-head limit, so the failed refresh can no longer serve
    // the previously fetched snapshot and the feed read answers unavailable.
    openClock.mockReturnValue(realNow + 60_000);
    await expect(stub.pushEvent('project:unavailable', 'sample', {})).resolves.toBe(false);
    await expect(closed).resolves.toEqual({
      code: 1013,
      reason: 'Session check unavailable',
    });
  });

  it('enforces token expiration in hasContext', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'uts-expiring-user';
    const record = recordFor(userId, { expiresAt: nowSeconds() + 60 });
    const { ws, stub } = await connectUts(userId, record, fixture);
    if (!ws) throw new Error('expected a UTS WebSocket');
    const closed = closeEvent(ws);
    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:expiring'] }));
    await new Promise(r => setTimeout(r, 50));

    openClock.mockReturnValue((record.expiresAt ?? 0) * 1000 + 1000);
    await expect(stub.hasContext('project:expiring')).resolves.toBe(false);
    await expect(closed).resolves.toEqual({ code: 1008, reason: 'Session expired' });
  });

  it('closes a revoked idle UTS socket on its liveness alarm', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'uts-alarm-revoked-user';
    const record = recordFor(userId);
    const { ws, stub } = await connectUts(userId, record, fixture);
    if (!ws) throw new Error('expected a UTS WebSocket');
    const closed = closeEvent(ws);
    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:alarm'] }));
    await new Promise(r => setTimeout(r, 50));
    const realNow = Date.now();
    await fixture.setRevokedSessions([record.sid]);
    openClock.mockReturnValue(realNow + UTS_SOCKET_RECHECK_INTERVAL_MS + 1000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await expect(closed).resolves.toEqual({ code: 1008, reason: 'Session revoked' });
  });

  it('closeDeviceSockets closes a UTS socket whose session id was revoked', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'uts-device-revoke-user';
    const record = recordFor(userId);
    const { ws, stub } = await connectUts(userId, record, fixture);
    if (!ws) throw new Error('expected a UTS WebSocket');
    const closed = closeEvent(ws);
    expect(await stub.closeDeviceSockets(record.sid)).toBe(1);
    await expect(closed).resolves.toEqual({ code: 1000, reason: 'device session revoked' });
  });

  function deferFeed(fixture: UtsFixture): { started: Promise<void>; release: () => void } {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const feed = fixture.feed as unknown as Record<
      'head' | 'list' | 'bootstrap' | 'jwks',
      (...args: unknown[]) => Promise<unknown>
    >;
    for (const method of ['head', 'list', 'bootstrap', 'jwks'] as const) {
      const original = feed[method].bind(fixture.feed);
      feed[method] = async (...args: unknown[]) => {
        started.resolve();
        await release.promise;
        return original(...args);
      };
    }
    return { started: started.promise, release: () => release.resolve() };
  }

  it('schedules the earliest UTS liveness alarm across open sockets', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'uts-multi-socket-alarm-user';
    const firstRecord = recordFor(userId, { expiresAt: nowSeconds() + 5 });
    const first = await connectUts(userId, firstRecord, fixture);
    if (!first.ws) throw new Error('expected a UTS WebSocket');
    const second = await connectUts(userId, recordFor(userId), fixture);
    if (!second.ws) throw new Error('expected a UTS WebSocket');

    const alarm = await runInDurableObject(first.stub, (_instance, state) =>
      state.storage.getAlarm()
    );
    expect(alarm).toBe((firstRecord.expiresAt ?? 0) * 1000);
    first.ws.close();
    second.ws.close();
  });

  it.each(['device', 'all'])(
    'does not attach a UTS socket after an in-flight %s close',
    async mode => {
      const fixture = await createUtsFixture('production');
      const userId = `uts-inflight-${mode}-close-user`;
      const record = recordFor(userId);
      const { started, release } = deferFeed(fixture);
      const id = env.USER_SESSION_DO.idFromName(userId);
      const stub = env.USER_SESSION_DO.get(id);
      await installFeed(stub, fixture.feed);
      const headers = new Headers({ Upgrade: 'websocket' });
      setUtsSocketHeaders(headers, record);

      await runInDurableObject(stub, async (instance, state) => {
        const upgrade = instance.fetch(new Request('https://do/connect', { headers }));
        await started;
        const closed =
          mode === 'all'
            ? await instance.closeAllSockets()
            : await instance.closeDeviceSockets(record.sid);
        expect(closed).toBe(0);
        release();

        expect((await upgrade).status).toBe(401);
        expect(state.getWebSockets()).toHaveLength(0);
      });
    }
  );

  it('rejects a UTS grant that expires while its revocation check is in flight', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'uts-inflight-expiry-user';
    const record = recordFor(userId, { expiresAt: nowSeconds() + 60 });
    const { started, release } = deferFeed(fixture);
    const id = env.USER_SESSION_DO.idFromName(userId);
    const stub = env.USER_SESSION_DO.get(id);
    await installFeed(stub, fixture.feed);
    const headers = new Headers({ Upgrade: 'websocket' });
    setUtsSocketHeaders(headers, record);

    await runInDurableObject(stub, async (instance, state) => {
      const upgrade = instance.fetch(new Request('https://do/connect', { headers }));
      await started;
      openClock.mockReturnValue((record.expiresAt ?? 0) * 1000 + 1000);
      release();

      expect((await upgrade).status).toBe(401);
      expect(state.getWebSockets()).toHaveLength(0);
    });
  });

  it('does not deliver pushEvent to a socket that unsubscribed during its UTS recheck', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'uts-push-unsubscribe-user';
    const record = recordFor(userId);
    const { ws, stub } = await connectUts(userId, record, fixture);
    if (!ws) throw new Error('expected a UTS WebSocket');
    const { started, release } = deferFeed(fixture);

    await runInDurableObject(stub, async (instance, state) => {
      const server = state.getWebSockets()[0];
      if (!server) throw new Error('expected an accepted UTS socket');
      await instance.webSocketMessage(
        server,
        JSON.stringify({ type: 'context.subscribe', contexts: ['project:race'] })
      );

      const realNow = Date.now();
      openClock.mockReturnValue(realNow + 60_000);
      const pushed = instance.pushEvent('project:race', 'sample', {});
      await started;

      openClock.mockReturnValue(realNow);
      await instance.webSocketMessage(
        server,
        JSON.stringify({ type: 'context.unsubscribe', contexts: ['project:race'] })
      );
      expect(server.deserializeAttachment()).toMatchObject({ contexts: [] });

      release();
      await expect(pushed).resolves.toBe(false);
    });
    ws.close();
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
    const id = env.USER_SESSION_DO.idFromName('user-1');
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
});
