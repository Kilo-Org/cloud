import {
  LOCAL_STS_ISSUER,
  STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE,
} from '@kilocode/sts-contracts';
import { serviceClaims, signToken, testSigner } from '@kilocode/sts-contracts/testing';
import { DEVICE_CLOSE_PATH } from '@kilocode/worker-utils/device-session-close';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { app } from '../../src/app';
import type { Env } from '../../src/env';
import { SESSION_INGEST_LOCAL_ORIGIN } from '../../src/internal-service-config';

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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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
  const closeAllSockets = vi.fn(async () => 0);
  const env = {
    HYPERDRIVE: { connectionString: 'postgres://unused' },
    WORKER_ENV: 'development',
    STS_ENVIRONMENT: 'development',
    STS_ISSUER: LOCAL_STS_ISSUER,
    UTS_FEED: fixture.feed,
    USER_CONNECTION_DO: { getByName: () => ({ fetch: forward, closeAllSockets }) },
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

  const signer = await testSigner();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== `${LOCAL_STS_ISSUER}/.well-known/jwks.json`) {
      throw new Error('unexpected fixture network request');
    }
    return Response.json(signer.jwks);
  });
  const serviceToken = await signToken(
    signer,
    serviceClaims({
      issuer: LOCAL_STS_ISSUER,
      environment: 'development',
      workload: 'web',
      ...STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE,
    })
  );
  state.blocked = true;
  const revocation = await app.fetch(
    new Request(`${SESSION_INGEST_LOCAL_ORIGIN}${DEVICE_CLOSE_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${serviceToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ kiloUserId: sub }),
    }),
    env
  );
  expect(revocation.status).toBe(204);
  expect(closeAllSockets).toHaveBeenCalledTimes(1);
  await expect(closed(await app.fetch(request(), env))).resolves.toBe(4401);
  expect(forward).toHaveBeenCalledTimes(1);
  const emitted = JSON.stringify(logs.mock.calls);
  expect(emitted.includes(token) || emitted.includes(canary)).toBe(false);
});
