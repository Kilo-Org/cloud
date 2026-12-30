import { once } from 'node:events';
import type { Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { EgressRequest, EgressResponse } from '../src/egress';
import { createEgressServer, type EgressInternalErrorLog } from '../src/server';

function responseOf(
  body: string | Readable | null,
  init: { status?: number; headers?: Record<string, string> } = {}
): EgressResponse {
  return {
    status: init.status ?? 200,
    headers: new Headers(init.headers),
    body: typeof body === 'string' ? Readable.from([Buffer.from(body)]) : body,
  };
}

async function start(
  handle: (request: EgressRequest) => Promise<EgressResponse>,
  configure?: (server: Server) => void,
  options?: { onInternalError?: (line: EgressInternalErrorLog) => void; now?: () => number }
): Promise<{ server: Server; base: string }> {
  const server = createEgressServer(handle, options?.onInternalError, options?.now);
  configure?.(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${address.port}` };
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

const decode = (value: Uint8Array): string => new TextDecoder().decode(value);

describe('createEgressServer', () => {
  it('passes the request target and a streamed body to the handler', async () => {
    const { server, base } = await start(async request => {
      const chunks: Buffer[] = [];
      if (request.body !== null)
        for await (const chunk of request.body) chunks.push(Buffer.from(chunk));
      return responseOf(
        JSON.stringify({
          method: request.method,
          target: request.target,
          body: Buffer.concat(chunks).toString(),
        }),
        { headers: { 'content-type': 'application/json' } }
      );
    });
    try {
      const response = await fetch(`${base}/git-token-service/api.github.com/graphql?x=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"query":"{viewer{login}}"}',
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        method: 'POST',
        target: '/git-token-service/api.github.com/graphql?x=1',
        body: '{"query":"{viewer{login}}"}',
      });
    } finally {
      await close(server);
    }
  });

  it('streams the response body without buffering it', async () => {
    const gate = Promise.withResolvers<void>();
    const { server, base } = await start(async () => {
      const body = new PassThrough();
      body.write('first');
      void gate.promise.then(() => body.end('second'));
      return responseOf(body);
    });
    try {
      const response = await fetch(`${base}/git-token-service/api.github.com/repos`);
      const body = response.body;
      if (body === null) throw new Error('expected a response body');
      const reader = body.getReader();

      const first = await reader.read();
      if (first.done) throw new Error('expected the first chunk');
      expect(decode(first.value)).toBe('first');

      gate.resolve();
      const second = await reader.read();
      if (second.done) throw new Error('expected the second chunk');
      expect(decode(second.value)).toBe('second');
      await reader.read();
    } finally {
      await close(server);
    }
  });

  it('sends response headers before the first body chunk', async () => {
    const gate = Promise.withResolvers<void>();
    const { server, base } = await start(async () => {
      const body = new PassThrough();
      void gate.promise.then(() => body.end('late'));
      return responseOf(body);
    });
    try {
      const response = await fetch(`${base}/git-token-service/api.github.com/repos`);
      expect(response.status).toBe(200);

      gate.resolve();
      await expect(response.text()).resolves.toBe('late');
    } finally {
      gate.resolve();
      await close(server);
    }
  });

  it('aborts the handler signal when the caller disconnects', async () => {
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const { server, base } = await start(
      async request =>
        await new Promise<EgressResponse>(resolve => {
          started.resolve();
          request.signal.addEventListener(
            'abort',
            () => {
              aborted.resolve();
              resolve(responseOf(null, { status: 499 }));
            },
            { once: true }
          );
        })
    );
    try {
      const controller = new AbortController();
      const pending = fetch(`${base}/git-token-service/api.github.com/repos`, {
        signal: controller.signal,
      }).catch(() => undefined);
      await started.promise;
      controller.abort();
      await aborted.promise;
      await pending;
    } finally {
      await close(server);
    }
  });

  it('sets a keep-alive above the load balancer timeout and a slow-head bound below it', async () => {
    const { server } = await start(async () => responseOf(null, { status: 204 }));
    try {
      // The ALB idle timeout is 60 s; Node adds its keep-alive buffer to this value.
      expect(server.keepAliveTimeout).toBe(65_000);
      // The slow-head guard stays below the keep-alive value on purpose; see src/server.ts.
      expect(server.headersTimeout).toBe(10_000);
      expect(server.headersTimeout).toBeLessThan(server.keepAliveTimeout);
      // Node's parser timeout stays off; the handler owns the shared request deadline.
      expect(server.requestTimeout).toBe(0);
      // A connection flood is bounded per instance.
      expect(server.maxConnections).toBe(1024);
    } finally {
      await close(server);
    }
  });

  it('closes the connection instead of draining an unread body on a refused request', async () => {
    // The handler refuses without reading the body at all.
    const { server } = await start(async () =>
      responseOf(JSON.stringify({ error: 'unauthenticated' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })
    );
    const address = server.address() as AddressInfo;
    const socket = connect(address.port, '127.0.0.1');
    socket.on('error', () => undefined);
    const chunks: Buffer[] = [];
    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('socket stayed open; body was drained')),
        3_000
      );
      socket.on('data', chunk => chunks.push(Buffer.from(chunk)));
      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      await once(socket, 'connect');
      // Announce a large body but send only a few bytes, then stop: a server that drains will
      // keep the socket open waiting for the rest; a correct server closes after the refusal.
      socket.write(
        'POST /git-token-service/api.github.com/graphql HTTP/1.1\r\n' +
          'Host: 127.0.0.1\r\nContent-Length: 100000\r\nContent-Type: application/octet-stream\r\n' +
          'Connection: keep-alive\r\n\r\nhello'
      );
      await closed;
      const raw = Buffer.concat(chunks).toString('latin1');
      expect(raw).toContain('401');
      expect(raw.toLowerCase()).toContain('connection: close');
    } finally {
      socket.destroy();
      await close(server);
    }
  }, 5_000);

  it('logs bounded structured metadata when the handler throws', async () => {
    const lines: EgressInternalErrorLog[] = [];
    let clock = 1000;
    const { server, base } = await start(
      async () => {
        throw new Error(
          'handler failure in /git-token-service/api.github.com/repos?q=private-value'
        );
      },
      undefined,
      {
        onInternalError: line => lines.push(line),
        now: () => {
          const current = clock;
          clock += 25;
          return current;
        },
      }
    );
    try {
      const response = await fetch(
        `${base}/git-token-service/api.github.com/repos?q=private-value`,
        { method: 'POST', headers: { authorization: 'Bearer private-value' } }
      );
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: 'internal_error' });
      expect(lines).toEqual([
        {
          event: 'github_egress_internal_error',
          method: 'POST',
          route: 'github-egress-rest',
          status: 500,
          reason: 'internal_error',
          errorName: 'Error',
          ms: 25,
        },
      ]);
      const serialized = JSON.stringify(lines);
      expect(serialized).not.toContain('private-value');
      expect(serialized).not.toContain('repos');
    } finally {
      await close(server);
    }
  });

  it('bounds route and errorName for healthz, git, unknown subclasses, non-errors and unrelated targets', async () => {
    const lines: EgressInternalErrorLog[] = [];
    const thrown: unknown[] = [
      new Error('health'),
      new Error('git'),
      new (class CustomError extends Error {})(),
      'not an error',
    ];
    let calls = 0;
    const { server, base } = await start(
      async () => {
        throw thrown[calls++];
      },
      undefined,
      { onInternalError: line => lines.push(line) }
    );
    try {
      for (const target of [
        '/healthz?q=private-value',
        '/git-token-service/github.com/org/repo.git?q=private-value',
        '/git-token-service/api.github.com/private-segment?q=private-value',
        '/unknown/gist.github.com/private-segment?q=private-value',
      ]) {
        const response = await fetch(`${base}${target}`);
        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({ error: 'internal_error' });
      }
      expect(lines).toHaveLength(4);
      expect(lines[0]).toMatchObject({ route: 'healthz', errorName: 'Error' });
      expect(lines[1]).toMatchObject({ route: 'github-egress-git', errorName: 'Error' });
      expect(lines[2]).toMatchObject({ route: 'github-egress-rest', errorName: 'UnknownError' });
      expect(lines[3]).toMatchObject({ route: null, errorName: 'NonError' });
      for (const line of lines) {
        expect(line.status).toBe(500);
        expect(line.reason).toBe('internal_error');
        expect(line.ms).toBeGreaterThanOrEqual(0);
      }
      const serialized = JSON.stringify(lines);
      expect(serialized).not.toContain('private-value');
      expect(serialized).not.toContain('private-segment');
      expect(serialized).not.toContain('gist.github.com');
    } finally {
      await close(server);
    }
  });

  it('does not report internal errors when the handler answers normally', async () => {
    const lines: EgressInternalErrorLog[] = [];
    const { server, base } = await start(async () => responseOf('ok'), undefined, {
      onInternalError: line => lines.push(line),
    });
    try {
      const response = await fetch(`${base}/healthz`);
      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe('ok');
      expect(lines).toHaveLength(0);
    } finally {
      await close(server);
    }
  });

  it('cuts off a caller that sends the request head slowly', async () => {
    const timedOut = Promise.withResolvers<void>();
    const { server } = await start(
      async () => responseOf(null, { status: 204 }),
      server => {
        // The production bound is 10 s; shorten it and the check interval so the test is quick.
        server.headersTimeout = 100;
        // Node reads this property when it starts the connections checker on 'listening'.
        // @types/node declares the createServer option, not the runtime property.
        (server as Server & { connectionsCheckingInterval: number }).connectionsCheckingInterval =
          25;
      }
    );
    server.on('clientError', (error, socket) => {
      if ((error as NodeJS.ErrnoException).code === 'ERR_HTTP_REQUEST_TIMEOUT') timedOut.resolve();
      socket.destroy();
    });
    const address = server.address() as AddressInfo;
    const socket = connect(address.port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.once('connect', () => socket.write('GET / HTTP/1.1\r\nHost: example.test\r\n'));
    try {
      await timedOut.promise;
    } finally {
      socket.destroy();
      await close(server);
    }
  }, 2_000);
});
