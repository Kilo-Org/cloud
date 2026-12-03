import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { app } from '../../src/app';
import type { Env } from '../../src/env';

const state = vi.hoisted(() => ({ blocked: false }));
vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [
            { api_token_pepper: null, blocked_reason: state.blocked ? 'blocked' : null },
          ],
        }),
      }),
    }),
  }),
}));

afterEach(() => vi.restoreAllMocks());

it('strips query and header canaries before the internal upgrade and never forwards a blocked account', async () => {
  const fixture = await createUtsFixture();
  const sub = 'synthetic-relay-account';
  const token = await fixture.mint({
    aud: 'session-ingest',
    scope: 'session-ingest:live.connect',
    sub,
  });
  const canary = crypto.randomUUID();
  const forward = vi.fn(async (_request: Request) => {
    const pair = new WebSocketPair();
    pair[1].accept();
    pair[1].close(1000, 'fixture accepted');
    return new Response(null, { status: 101, webSocket: pair[0] });
  });
  const env = {
    HYPERDRIVE: { connectionString: 'postgres://unused' },
    USER_BEARER_ACCEPT: 'legacy-and-uts',
    WORKER_ENV: 'development',
    UTS_FEED: fixture.feed,
    USER_CONNECTION_DO: { idFromName: (id: string) => id, get: () => ({ fetch: forward }) },
  } as unknown as Env;
  const logs = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const request = () =>
    new Request(
      `http://local/api/user/cli?token=${encodeURIComponent(token)}&connectionId=relay&extra=${canary}`,
      {
        headers: { Upgrade: 'websocket', Cookie: `extra=${canary}`, 'X-Canary': canary },
      }
    );

  const closed = async (response: Response) => {
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (!socket) throw new Error('missing websocket');
    const { promise, resolve } = Promise.withResolvers<number>();
    socket.addEventListener(
      'close',
      event => {
        resolve(event.code);
      },
      { once: true }
    );
    socket.accept();
    return promise;
  };

  await expect(closed(await app.fetch(request(), env))).resolves.toBe(1000);
  const forwarded = forward.mock.calls[0]?.[0];
  if (!forwarded) throw new Error('no internal upgrade');
  expect([...new URL(forwarded.url).searchParams]).toEqual([
    ['connectionId', 'relay'],
    ['kiloUserId', sub],
  ]);
  const forwardedHeaders = JSON.stringify([...forwarded.headers]);
  expect(forwardedHeaders.includes(token) || forwardedHeaders.includes(canary)).toBe(false);
  expect(forwarded.headers.has('authorization')).toBe(false);
  expect(forwarded.headers.has('cookie')).toBe(false);

  state.blocked = true;
  await expect(closed(await app.fetch(request(), env))).resolves.toBe(4401);
  expect(forward).toHaveBeenCalledTimes(1);
  const emitted = JSON.stringify(logs.mock.calls);
  expect(emitted.includes(token) || emitted.includes(canary)).toBe(false);
});
