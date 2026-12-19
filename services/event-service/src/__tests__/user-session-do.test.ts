import { selectAccountRows } from './setup';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, it, expect, vi } from 'vitest';
import { createUtsFixture, FIXTURE_SESSION } from '@kilocode/worker-uts-auth/testing';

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

describe('UserSessionDO UTS session enforcement', () => {
  const UTS_KID = 'uts-token-00-test';

  function utsParams(
    userId: string,
    overrides: Record<string, string | null> = {}
  ): URLSearchParams {
    const now = Date.now();
    const params = new URLSearchParams({
      utsSub: userId,
      utsSid: FIXTURE_SESSION,
      utsIssuedAt: String(Math.floor(now / 1000) - 10),
      utsExpiresAt: String(Math.floor(now / 1000) + 600),
      utsKid: UTS_KID,
      utsFeedHeadAt: String(now),
    });
    for (const [name, value] of Object.entries(overrides)) {
      if (value === null) params.delete(name);
      else params.set(name, value);
    }
    return params;
  }

  async function connectUtsWs(userId: string, overrides: Record<string, string | null> = {}) {
    const id = env.USER_SESSION_DO.idFromName(userId);
    const stub = env.USER_SESSION_DO.get(id);
    const url = new URL('https://do/connect');
    for (const [name, value] of utsParams(userId, overrides)) {
      url.searchParams.set(name, value);
    }
    const res = await stub.fetch(url.toString(), {
      headers: { Upgrade: 'websocket' },
    });
    res.webSocket?.accept();
    return { res, ws: res.webSocket, stub };
  }

  async function makeStale(stub: Awaited<ReturnType<typeof connectUtsWs>>['stub']) {
    await runInDurableObject(stub, async (_instance, state) => {
      const serverSocket = state.getWebSockets()[0]!;
      const raw = serverSocket.deserializeAttachment() as Record<string, unknown>;
      serverSocket.serializeAttachment({ ...raw, utsCheckBy: Date.now() - 1 });
    });
  }

  function installUtsFeed(fixture: Awaited<ReturnType<typeof createUtsFixture>>) {
    const previous = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
    Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: fixture.feed });
    return async (stub: Awaited<ReturnType<typeof connectUtsWs>>['stub']) => {
      let restoreInstance = () => undefined;
      await runInDurableObject(stub, async instance => {
        const doEnv = (instance as unknown as { env: Record<string, unknown> }).env;
        const previousFeed = Object.getOwnPropertyDescriptor(doEnv, 'UTS_FEED');
        const previousSts = Object.getOwnPropertyDescriptor(doEnv, 'STS');
        Object.defineProperty(doEnv, 'UTS_FEED', { configurable: true, value: fixture.feed });
        Object.defineProperty(doEnv, 'STS', { configurable: true, value: undefined });
        restoreInstance = () => {
          if (previousFeed === undefined) Reflect.deleteProperty(doEnv, 'UTS_FEED');
          else Object.defineProperty(doEnv, 'UTS_FEED', previousFeed);
          if (previousSts === undefined) Reflect.deleteProperty(doEnv, 'STS');
          else Object.defineProperty(doEnv, 'STS', previousSts);
        };
      });
      return () => {
        restoreInstance();
        if (previous === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
        else Object.defineProperty(env, 'UTS_FEED', previous);
      };
    };
  }

  it.each<[string, (now: number) => Record<string, string | null>]>([
    ['subject mismatch', () => ({ utsSub: 'someone-else' })],
    ['expired token', now => ({ utsExpiresAt: String(Math.floor(now / 1000) - 1) })],
    ['stale feed head', now => ({ utsFeedHeadAt: String(now - 31_000) })],
    ['future feed head', now => ({ utsFeedHeadAt: String(now + 31_000) })],
    ['missing session id', () => ({ utsSid: null })],
  ])('refuses a WebSocket upgrade with %s', async (_label, makeOverrides) => {
    const { res } = await connectUtsWs('user-uts-invalid', makeOverrides(Date.now()));
    expect(res.status).toBe(401);
  });

  it('persists UTS metadata and keeps the earliest alarm across sockets', async () => {
    const userId = 'user-uts-alarm-min';
    const now = Date.now();
    const firstFeedHead = now - 15_000;
    const first = await connectUtsWs(userId, {
      utsFeedHeadAt: String(firstFeedHead),
    });
    expect(first.res.status).toBe(101);

    const firstAlarm = await runInDurableObject(first.stub, async (_instance, state) => {
      const socket = state.getWebSockets()[0]!;
      return {
        alarm: await state.storage.getAlarm(),
        attachment: socket.deserializeAttachment(),
      };
    });
    expect(firstAlarm.alarm).toBe(firstFeedHead + 30_000);
    expect(firstAlarm.attachment).toMatchObject({
      utsSession: {
        sub: userId,
        sid: FIXTURE_SESSION,
        kid: UTS_KID,
      },
      utsAuthorizedAt: expect.any(Number),
      utsCheckBy: firstFeedHead + 30_000,
    });

    const second = await connectUtsWs(userId, {
      utsFeedHeadAt: String(now - 1_000),
    });
    expect(second.res.status).toBe(101);
    const alarmAfterSecond = await runInDurableObject(second.stub, async (_instance, state) => ({
      alarm: await state.storage.getAlarm(),
      sockets: state.getWebSockets().length,
    }));
    expect(alarmAfterSecond.sockets).toBe(2);
    expect(alarmAfterSecond.alarm).toBe(firstFeedHead + 30_000);

    first.ws!.close();
    second.ws!.close();
  });

  it('refuses to deliver events to an expired UTS socket and closes it with 1008', async () => {
    const userId = 'user-uts-expired';
    const { ws, stub } = await connectWs(userId);
    const now = Date.now();
    await runInDurableObject(stub, async (_instance, state) => {
      const serverSocket = state.getWebSockets()[0]!;
      serverSocket.serializeAttachment({
        contexts: ['project:uts'],
        seq: 0,
        acked: 0,
        ackReceived: false,
        utsSession: {
          sub: userId,
          sid: 'f15358d0-b1a0-4db6-bbef-4dc7c3acfe91',
          issuedAt: Math.floor(now / 1000) - 60,
          expiresAt: Math.floor(now / 1000) - 1,
          kid: 'uts-token-00-test',
        },
        utsAuthorizedAt: now - 60_000,
        utsCheckBy: now + 30_000,
      });
    });

    const { promise: closePromise, resolve: resolveClose } = Promise.withResolvers<CloseEvent>();
    ws.addEventListener('close', resolveClose, { once: true });
    let received = false;
    ws.addEventListener('message', () => {
      received = true;
    });

    await expect(stub.pushEvent('project:uts', 'test', {})).resolves.toBe(false);
    const close = await closePromise;
    expect(close.code).toBe(1008);
    expect(received).toBe(false);
  });

  it('rechecks a stale UTS socket against the revocation feed before delivering and closes it with 1008', async () => {
    const fixture = await createUtsFixture('production');
    const attachFeed = installUtsFeed(fixture);
    let restoreFeed: () => void = () => undefined;
    try {
      const userId = 'user-uts-revoked-push';
      const { ws, stub } = await connectUtsWs(userId);
      restoreFeed = await attachFeed(stub);
      ws!.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:uts'] }));
      await new Promise(r => setTimeout(r, 50));
      await makeStale(stub);
      await fixture.setRevokedSessions([FIXTURE_SESSION]);

      const { promise: closePromise, resolve: resolveClose } = Promise.withResolvers<CloseEvent>();
      ws!.addEventListener('close', resolveClose, { once: true });
      let received = false;
      ws!.addEventListener('message', () => {
        received = true;
      });

      await expect(stub.pushEvent('project:uts', 'test', {})).resolves.toBe(false);
      const close = await closePromise;
      expect(close.code).toBe(1008);
      expect(received).toBe(false);
      expect(fixture.calls.head + fixture.calls.bootstrap + fixture.calls.list).toBeGreaterThan(0);
    } finally {
      restoreFeed();
    }
  });

  it('closes a stale UTS socket with 1013 when the revocation feed is unavailable', async () => {
    const fixture = await createUtsFixture('production');
    const attachFeed = installUtsFeed(fixture);
    let restoreFeed: () => void = () => undefined;
    try {
      const userId = 'user-uts-feed-outage';
      const { ws, stub } = await connectUtsWs(userId);
      restoreFeed = await attachFeed(stub);
      ws!.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:uts'] }));
      await new Promise(r => setTimeout(r, 50));
      await makeStale(stub);
      fixture.setAvailable(false);

      const { promise: closePromise, resolve: resolveClose } = Promise.withResolvers<CloseEvent>();
      ws!.addEventListener('close', resolveClose, { once: true });
      let received = false;
      ws!.addEventListener('message', () => {
        received = true;
      });

      await expect(stub.pushEvent('project:uts', 'test', {})).resolves.toBe(false);
      expect((await closePromise).code).toBe(1013);
      expect(received).toBe(false);
    } finally {
      restoreFeed();
    }
  });

  it('closes revoked UTS sockets from the alarm and clears the alarm', async () => {
    const fixture = await createUtsFixture('production');
    const attachFeed = installUtsFeed(fixture);
    let restoreFeed: () => void = () => undefined;
    try {
      const userId = 'user-uts-revoked-alarm';
      const { ws, stub } = await connectUtsWs(userId);
      restoreFeed = await attachFeed(stub);
      ws!.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:uts'] }));
      await new Promise(r => setTimeout(r, 50));
      await makeStale(stub);
      await fixture.setRevokedSessions([FIXTURE_SESSION]);

      const { promise: closePromise, resolve: resolveClose } = Promise.withResolvers<CloseEvent>();
      ws!.addEventListener('close', resolveClose, { once: true });
      let received = false;
      ws!.addEventListener('message', () => {
        received = true;
      });

      await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
      expect((await closePromise).code).toBe(1008);
      expect(received).toBe(false);
      const alarm = await runInDurableObject(stub, async (_instance, state) => ({
        alarm: await state.storage.getAlarm(),
        sockets: state.getWebSockets().filter(socket => socket.readyState === 1).length,
      }));
      expect(alarm.sockets).toBe(0);
      expect(alarm.alarm).toBeNull();
    } finally {
      restoreFeed();
    }
  });

  it('does not process client frames from an expired UTS socket', async () => {
    const userId = 'user-uts-expired-message';
    const { ws, stub } = await connectWs(userId);
    const now = Date.now();
    await runInDurableObject(stub, async (_instance, state) => {
      const serverSocket = state.getWebSockets()[0]!;
      serverSocket.serializeAttachment({
        contexts: [],
        seq: 0,
        acked: 0,
        ackReceived: false,
        utsSession: {
          sub: userId,
          sid: FIXTURE_SESSION,
          issuedAt: Math.floor(now / 1000) - 60,
          expiresAt: Math.floor(now / 1000) - 1,
          kid: UTS_KID,
        },
        utsAuthorizedAt: now - 60_000,
        utsCheckBy: now + 30_000,
      });
    });

    const { promise: closePromise, resolve: resolveClose } = Promise.withResolvers<CloseEvent>();
    ws.addEventListener('close', resolveClose, { once: true });
    ws.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:uts'] }));
    expect((await closePromise).code).toBe(1008);
    await expect(stub.hasContext('project:uts')).resolves.toBe(false);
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
