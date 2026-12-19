import { selectAccountRows } from './setup';
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SESSION,
  FIXTURE_SESSION,
} from '@kilocode/worker-uts-auth/testing';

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

describe('UserSessionDO UTS session enforcement', () => {
  const feedDescriptor = Object.getOwnPropertyDescriptor(env, 'UTS_FEED');
  const stsDescriptor = Object.getOwnPropertyDescriptor(env, 'STS');

  afterEach(() => {
    if (feedDescriptor === undefined) Reflect.deleteProperty(env, 'UTS_FEED');
    else Object.defineProperty(env, 'UTS_FEED', feedDescriptor);
    if (stsDescriptor === undefined) Reflect.deleteProperty(env, 'STS');
    else Object.defineProperty(env, 'STS', stsDescriptor);
  });

  function serveFeed(feed: unknown): void {
    Object.defineProperty(env, 'UTS_FEED', { configurable: true, value: feed });
    // The feed fixture reads without STS auth; use a bundle-only binding so the production
    // feed-auth path does not try to mint a service token through the test STS stub.
    Object.defineProperty(env, 'STS', { configurable: true, value: {} });
  }

  function utsHeaders(
    userId: string,
    overrides: {
      sub?: string;
      sid?: string;
      issuedAt?: number;
      expiresAt?: number;
      kid?: string;
    } = {}
  ): Record<string, string> {
    const now = Math.floor(Date.now() / 1000);
    const headers: Record<string, string> = {
      Upgrade: 'websocket',
      'x-kilo-uts-sub': overrides.sub ?? userId,
      'x-kilo-uts-sid': overrides.sid ?? FIXTURE_SESSION,
      'x-kilo-uts-issued-at': String(overrides.issuedAt ?? now),
      'x-kilo-uts-expires-at': String(overrides.expiresAt ?? now + 600),
    };
    if (overrides.kid !== undefined) headers['x-kilo-uts-kid'] = overrides.kid;
    return headers;
  }

  async function connectUts(
    userId: string,
    headers: Record<string, string>
  ): Promise<{
    stub: ReturnType<typeof env.USER_SESSION_DO.get>;
    res: Response;
    ws: WebSocket | null;
  }> {
    const stub = env.USER_SESSION_DO.get(env.USER_SESSION_DO.idFromName(userId));
    const res = await stub.fetch('https://do/connect', { headers });
    const ws = res.webSocket;
    ws?.accept();
    return { stub, res, ws };
  }

  function closeEvent(ws: WebSocket): Promise<{ code: number; reason: string }> {
    return new Promise(resolve => {
      ws.addEventListener('close', event => resolve({ code: event.code, reason: event.reason }), {
        once: true,
      });
    });
  }

  it('rejects a UTS upgrade bound to another user or carrying an expired token', async () => {
    const fixture = await createUtsFixture('production');
    serveFeed(fixture.feed);
    const userId = 'user-uts-admission';
    const now = Math.floor(Date.now() / 1000);
    const mismatch = await connectUts(userId, utsHeaders(userId, { sub: 'other-user' }));
    expect(mismatch.res.status).toBe(401);
    mismatch.ws?.close();

    const expired = await connectUts(
      userId,
      utsHeaders(userId, { issuedAt: now - 100, expiresAt: now - 1 })
    );
    expect(expired.res.status).toBe(401);
    expired.ws?.close();
  });

  it.each<[string, { sid?: string; kid?: string }, boolean]>([
    ['revoked session with key', { sid: FIXTURE_REVOKED_SESSION, kid: 'uts-token-fixture' }, false],
    ['revoked session without key', { sid: FIXTURE_REVOKED_SESSION }, false],
    ['revoked signing key', { sid: FIXTURE_SESSION, kid: 'uts-token-revoked' }, true],
  ])('rejects a %s at upgrade with 401', async (_name, record, revokeKey) => {
    const fixture = await createUtsFixture('production');
    if (revokeKey) await fixture.setRevokedKids(['uts-token-revoked']);
    serveFeed(fixture.feed);
    const userId = 'user-uts-revoked-admission';
    const { res, ws } = await connectUts(userId, utsHeaders(userId, record));
    expect(res.status).toBe(401);
    ws?.close();
  });

  it('answers 503 Retry-After when the UTS feed is unavailable at upgrade', async () => {
    const fixture = await createUtsFixture('production');
    fixture.setAvailable(false);
    serveFeed(fixture.feed);
    const userId = 'user-uts-feed-unavailable';
    const { res, ws } = await connectUts(userId, utsHeaders(userId, { kid: 'uts-token-fixture' }));
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    ws?.close();
  });

  it('closes an expired UTS socket with 1008 before delivering events', async () => {
    const fixture = await createUtsFixture('production');
    serveFeed(fixture.feed);
    const userId = 'user-uts-expired-push';
    const now = Math.floor(Date.now() / 1000);
    const { stub, ws } = await connectUts(
      userId,
      utsHeaders(userId, { issuedAt: now, expiresAt: now + 60, kid: 'uts-token-fixture' })
    );
    expect(ws).not.toBeNull();
    const socket = ws!;
    socket.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:uts'] }));
    await new Promise(r => setTimeout(r, 50));

    const closed = closeEvent(socket);
    let received = false;
    socket.addEventListener('message', () => {
      received = true;
    });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now + 61) * 1000);
    try {
      await expect(stub.pushEvent('project:uts', 'sample', {})).resolves.toBe(false);
      await expect(closed).resolves.toEqual({ code: 1008, reason: 'Session expired' });
      expect(received).toBe(false);
    } finally {
      clock.mockRestore();
      socket.close();
    }
  });

  it('closes an expired UTS socket when hasContext checks liveness', async () => {
    const fixture = await createUtsFixture('production');
    serveFeed(fixture.feed);
    const userId = 'user-uts-expired-has-context';
    const now = Math.floor(Date.now() / 1000);
    const { stub, ws } = await connectUts(
      userId,
      utsHeaders(userId, { issuedAt: now, expiresAt: now + 60, kid: 'uts-token-fixture' })
    );
    expect(ws).not.toBeNull();
    const socket = ws!;
    socket.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:has'] }));
    await new Promise(r => setTimeout(r, 50));

    const closed = closeEvent(socket);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now + 61) * 1000);
    try {
      await expect(stub.hasContext('project:has')).resolves.toBe(false);
      await expect(closed).resolves.toEqual({ code: 1008, reason: 'Session expired' });
    } finally {
      clock.mockRestore();
      socket.close();
    }
  });

  it('rechecks revocation before pushEvent and closes a revoked socket with 1008', async () => {
    const fixture = await createUtsFixture('production');
    serveFeed(fixture.feed);
    const userId = 'user-uts-revoked-push';
    const now = Math.floor(Date.now() / 1000);
    const { stub, ws } = await connectUts(
      userId,
      utsHeaders(userId, { issuedAt: now, expiresAt: now + 3600, kid: 'uts-token-fixture' })
    );
    expect(ws).not.toBeNull();
    const socket = ws!;
    socket.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:revoke'] }));
    await new Promise(r => setTimeout(r, 50));

    const closed = closeEvent(socket);
    let received = false;
    socket.addEventListener('message', () => {
      received = true;
    });
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 31_000);
    try {
      await fixture.setRevokedSessions([FIXTURE_SESSION]);
      await expect(stub.pushEvent('project:revoke', 'sample', {})).resolves.toBe(false);
      await expect(closed).resolves.toEqual({ code: 1008, reason: 'Session revoked' });
      expect(received).toBe(false);
    } finally {
      clock.mockRestore();
      socket.close();
    }
  });

  it('rejects a UTS ticket that expires while admission awaits the revocation feed', async () => {
    const fixture = await createUtsFixture('production');
    const userId = 'user-uts-expired-during-admission';
    const before = Date.now();
    const now = Math.floor(before / 1000);
    const expiresAt = now + 1;
    const headers = utsHeaders(userId, { issuedAt: now, expiresAt, kid: 'uts-token-fixture' });
    let currentNow = before;
    let advanced = false;
    const advance = () => {
      if (advanced) return;
      advanced = true;
      currentNow = Math.max(currentNow, expiresAt * 1000);
    };
    const feed = {
      ...fixture.feed,
      head: async (...args: Parameters<typeof fixture.feed.head>) => {
        advance();
        return fixture.feed.head(...args);
      },
      list: async (...args: Parameters<typeof fixture.feed.list>) => {
        advance();
        return fixture.feed.list(...args);
      },
      bootstrap: async (...args: Parameters<typeof fixture.feed.bootstrap>) => {
        advance();
        return fixture.feed.bootstrap(...args);
      },
      jwks: async (...args: Parameters<typeof fixture.feed.jwks>) => {
        advance();
        return fixture.feed.jwks(...args);
      },
    };
    serveFeed(feed);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => currentNow);
    try {
      const { res, ws } = await connectUts(userId, headers);
      expect(advanced).toBe(true);
      expect(res.status).toBe(401);
      ws?.close();
    } finally {
      clock.mockRestore();
    }
  });

  it('closes with 1013 before pushEvent when the revocation recheck is unavailable', async () => {
    const fixture = await createUtsFixture('production');
    serveFeed(fixture.feed);
    const userId = 'user-uts-unavailable-push';
    const now = Math.floor(Date.now() / 1000);
    const { stub, ws } = await connectUts(
      userId,
      utsHeaders(userId, { issuedAt: now, expiresAt: now + 3600, kid: 'uts-token-fixture' })
    );
    expect(ws).not.toBeNull();
    const socket = ws!;
    socket.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:unavailable'] }));
    await new Promise(r => setTimeout(r, 50));

    const closed = closeEvent(socket);
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 31_000);
    try {
      fixture.setAvailable(false);
      await expect(stub.pushEvent('project:unavailable', 'sample', {})).resolves.toBe(false);
      await expect(closed).resolves.toEqual({ code: 1013, reason: 'Session check unavailable' });
    } finally {
      clock.mockRestore();
      socket.close();
    }
  });

  it('closes an expired UTS socket when the Durable Object alarm runs', async () => {
    const fixture = await createUtsFixture('production');
    serveFeed(fixture.feed);
    const userId = 'user-uts-alarm';
    const now = Math.floor(Date.now() / 1000);
    const { stub, ws } = await connectUts(
      userId,
      utsHeaders(userId, { issuedAt: now, expiresAt: now + 60, kid: 'uts-token-fixture' })
    );
    expect(ws).not.toBeNull();
    const socket = ws!;
    socket.send(JSON.stringify({ type: 'context.subscribe', contexts: ['project:alarm'] }));
    await new Promise(r => setTimeout(r, 50));

    const closed = closeEvent(socket);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now + 61) * 1000);
    try {
      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });
      await expect(closed).resolves.toEqual({ code: 1008, reason: 'Session expired' });
      await expect(stub.pushEvent('project:alarm', 'sample', {})).resolves.toBe(false);
    } finally {
      clock.mockRestore();
      socket.close();
    }
  });
});
