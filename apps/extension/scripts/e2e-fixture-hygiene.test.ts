/* eslint-disable import/no-nodejs-modules, vitest/no-hooks, vitest/require-top-level-describe -- the fixture-hygiene probes open loopback sockets and close every started fixture after each case */
import { request } from 'node:http';
import { connect } from 'node:net';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeHub } from '../tests/e2e/local-agents-hub-fixture';
import type { FakeHub } from '../tests/e2e/local-agents-hub-fixture';
import {
  startMcpFixtureServer,
  startOAuthMcpFixtureServer,
} from '../tests/e2e/remote-mcp-e2e-helpers';

const TIMEOUT_MS = 2000;

const withTimeout = async <Value>(promise: Promise<Value>, label: string): Promise<Value> => {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    reject(new Error(`${label} did not settle within ${String(TIMEOUT_MS)} ms`));
  }, TIMEOUT_MS);

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const postRaw = (
  url: string,
  body: string,
  headers: Record<string, string> = {}
): Promise<number> => {
  const deferred = Promise.withResolvers<number>();
  const target = new URL(url);
  const outgoing = request(
    {
      headers: { 'content-length': String(Buffer.byteLength(body)), ...headers },
      hostname: target.hostname,
      method: 'POST',
      path: `${target.pathname}${target.search}`,
      port: target.port,
    },
    response => {
      response.resume();
      response.once('end', () => {
        deferred.resolve(response.statusCode ?? 0);
      });
    }
  );

  outgoing.once('error', deferred.reject);
  outgoing.end(body);

  return deferred.promise;
};

const openWebSocket = (url: string): Promise<WebSocket> => {
  const deferred = Promise.withResolvers<WebSocket>();
  const socket = new WebSocket(url, { headers: { Origin: 'http://extension.test' } });

  socket.once('open', () => {
    deferred.resolve(socket);
  });
  socket.once('error', deferred.reject);

  return deferred.promise;
};

const openTcpConnection = (port: number): Promise<ReturnType<typeof connect>> => {
  const deferred = Promise.withResolvers<ReturnType<typeof connect>>();
  const socket = connect(port, '127.0.0.1');

  socket.once('connect', () => {
    deferred.resolve(socket);
  });
  socket.once('error', deferred.reject);

  return deferred.promise;
};

const waitForEvent = (emitter: {
  once(event: 'close', listener: () => void): unknown;
}): Promise<void> => {
  const deferred = Promise.withResolvers<void>();

  emitter.once('close', () => {
    deferred.resolve();
  });

  return deferred.promise;
};

const liveHubs: FakeHub[] = [];
const liveMcpFixtures: { close: () => Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all([
    ...liveHubs.splice(0).map(hub => hub.close()),
    ...liveMcpFixtures.splice(0).map(fixture => fixture.close()),
  ]);
});

describe('e2e fixture hygiene', () => {
  it('answers a malformed fake-hub pairing request instead of dropping it', async () => {
    const hub = await startFakeHub();

    liveHubs.push(hub);
    hub.setAllowedOrigin('http://extension.test');

    const status = await withTimeout(
      postRaw(`http://127.0.0.1:${String(hub.port)}/__kilo_browser_pair/key`, '{', {
        origin: 'http://extension.test',
      }),
      'malformed pairing request'
    );

    expect(status).toBe(400);
  });

  it('closes a fake hub with an open WebSocket and stays idempotent', async () => {
    const hub = await startFakeHub();

    liveHubs.push(hub);
    const socket = await openWebSocket(hub.wsUrl);

    const socketClosed = waitForEvent(socket);
    const firstClose = hub.close();

    expect(hub.close()).toBe(firstClose);
    await withTimeout(Promise.all([firstClose, hub.close()]), 'concurrent fake-hub close');
    await withTimeout(socketClosed, 'WebSocket close after fake-hub teardown');
    expect(hub.close()).toBe(firstClose);
    await withTimeout(firstClose, 'repeated fake-hub close');
    expect(socket.readyState).toBe(WebSocket.CLOSED);
  });

  const probeMcpFixture = async (
    fixture: { readonly close: () => Promise<void>; readonly url: string },
    malformedUrl: string
  ) => {
    liveMcpFixtures.push(fixture);
    const status = await withTimeout(postRaw(malformedUrl, '{'), 'malformed MCP request');
    const socket = await openTcpConnection(Number(new URL(fixture.url).port));
    const socketClosed = waitForEvent(socket);
    const firstClose = fixture.close();
    const concurrentClose = fixture.close();

    await withTimeout(Promise.all([firstClose, concurrentClose]), 'concurrent MCP fixture close');
    await withTimeout(socketClosed, 'active connection close after MCP fixture teardown');
    const repeatedClose = fixture.close();

    await withTimeout(repeatedClose, 'repeated MCP fixture close');

    return {
      concurrentSame: concurrentClose === firstClose,
      repeatedSame: repeatedClose === firstClose,
      status,
    };
  };

  it('answers a malformed MCP request and force-closes active connections once', async () => {
    const fixture = await startMcpFixtureServer();

    await expect(probeMcpFixture(fixture, fixture.url)).resolves.toStrictEqual({
      concurrentSame: true,
      repeatedSame: true,
      status: 400,
    });
  });

  it('answers a malformed OAuth MCP register request and force-closes active connections once', async () => {
    const fixture = await startOAuthMcpFixtureServer();

    await expect(
      probeMcpFixture(fixture, `${new URL(fixture.url).origin}/register`)
    ).resolves.toStrictEqual({
      concurrentSame: true,
      repeatedSame: true,
      status: 400,
    });
  });
});
