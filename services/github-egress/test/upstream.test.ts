import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  Agent as HttpAgent,
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type RequestOptions,
  type Server as TlsServer,
} from 'node:https';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, type Duplex } from 'node:stream';
import type { TLSSocket, TlsOptions } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  UPSTREAM_TLS_POLICY,
  UpstreamError,
  createUpstream,
  type HttpsRequestFactory,
  type UpstreamRequest,
} from '../src/upstream';

const SIGNAL = new AbortController().signal;

const ipv4 = (...octets: number[]) => octets.join('.');

async function listen(handler: RequestListener): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return { server, port: address.port };
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

let certDir = '';
let tlsCert = '';
let tlsKey = '';

beforeAll(() => {
  certDir = mkdtempSync(join(tmpdir(), 'github-egress-tls-'));
  const keyPath = join(certDir, 'key.pem');
  const certPath = join(certDir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=api.github.com',
      '-addext',
      'subjectAltName=DNS:api.github.com',
    ],
    { stdio: 'ignore' }
  );
  tlsKey = readFileSync(keyPath, 'utf8');
  tlsCert = readFileSync(certPath, 'utf8');
});

afterAll(() => {
  if (certDir !== '') rmSync(certDir, { recursive: true, force: true });
});

async function listenTls(
  handler: RequestListener,
  options: TlsOptions
): Promise<{ server: TlsServer; port: number; sockets: Set<Duplex> }> {
  const sockets = new Set<Duplex>();
  const server = createHttpsServer({ key: tlsKey, cert: tlsCert, ...options }, handler);
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return { server, port: address.port, sockets };
}

async function closeTls(server: TlsServer, sockets: Set<Duplex>): Promise<void> {
  for (const socket of sockets) socket.destroy();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

/**
 * Connects the transport's pinned-address TLS request to a local HTTPS fixture. `extraCiphers`
 * lets a test make a TLS 1.2 suite available without relaxing the transport's policy, so a version
 * floor is observable rather than masked by the TLS 1.3 cipher restriction.
 */
function localTlsFactory(port: number, extraCiphers?: string): HttpsRequestFactory {
  return options =>
    httpsRequest({
      ...options,
      ciphers:
        extraCiphers === undefined ? options.ciphers : `${options.ciphers ?? ''}:${extraCiphers}`,
      hostname: '127.0.0.1',
      port,
      ca: tlsCert,
      agent: false,
    });
}

/** Connects the transport's pinned-address request to a local plain-HTTP fixture. */
function localFactory(port: number): HttpsRequestFactory {
  return options => httpRequest({ ...options, hostname: '127.0.0.1', port, agent: false });
}

/** Keeps a per-host HTTP agent, so a finished request returns its socket to the pool. */
function pooledFactory(port: number): HttpsRequestFactory {
  const agent = new HttpAgent({ keepAlive: true, maxSockets: 64 });
  return options => httpRequest({ ...options, hostname: '127.0.0.1', port, agent });
}

function upstreamRequest(overrides: Partial<UpstreamRequest> = {}): UpstreamRequest {
  return {
    host: 'api.github.com',
    path: '/repos/o/r?per_page=1',
    method: 'GET',
    headers: new Headers({
      authorization: 'Bearer example-installation-token',
      accept: 'application/vnd.github+json',
    }),
    body: null,
    signal: SIGNAL,
    ...overrides,
  };
}

const NO_HOOKS = { responseTooLarge: () => undefined };

async function readBody(body: Readable | null): Promise<string> {
  if (body === null) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}

describe('createUpstream', () => {
  it('forwards the method, path and allowlisted headers', async () => {
    const seen = Promise.withResolvers<{
      method: string | undefined;
      url: string | undefined;
      headers: IncomingMessage['headers'];
    }>();
    const { server, port } = await listen((request: IncomingMessage, response: ServerResponse) => {
      seen.resolve({
        method: request.method,
        url: request.url,
        headers: request.headers,
      });
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('hello');
    });
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localFactory(port),
      });
      const response = await forward(upstreamRequest(), NO_HOOKS);

      expect(response.status).toBe(200);
      await expect(readBody(response.body)).resolves.toBe('hello');
      const recorded = await seen.promise;
      expect(recorded.method).toBe('GET');
      expect(recorded.url).toBe('/repos/o/r?per_page=1');
      expect(recorded.headers.host).toBe('api.github.com');
      expect(recorded.headers.accept).toBe('application/vnd.github+json');
      expect(recorded.headers.authorization).toBe('Bearer example-installation-token');
    } finally {
      await close(server);
    }
  });

  it('returns a redirect without following it', async () => {
    let requests = 0;
    const { server, port } = await listen((_request, response) => {
      requests += 1;
      response.writeHead(302, { location: 'https://evil.example/' });
      response.end();
    });
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localFactory(port),
      });
      const response = await forward(upstreamRequest(), NO_HOOKS);

      expect(response.status).toBe(302);
      expect(requests).toBe(1);
      response.body?.destroy();
    } finally {
      await close(server);
    }
  });

  it('streams a request body without waiting for it to end', async () => {
    const seen = Promise.withResolvers<string>();
    const { server, port } = await listen((request, response) => {
      request.once('data', chunk => {
        seen.resolve(chunk.toString());
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('accepted');
      });
    });
    const body = new PassThrough();
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localFactory(port),
      });
      const forwarding = forward(
        upstreamRequest({ method: 'POST', path: '/graphql', body }),
        NO_HOOKS
      );
      body.write('{"query":"{viewer{login}}"}');

      const response = await forwarding;
      expect(response.status).toBe(200);
      await expect(readBody(response.body)).resolves.toBe('accepted');
      await expect(seen.promise).resolves.toContain('viewer');
    } finally {
      body.end();
      await close(server);
    }
  });

  it('stops piping and destroys an incomplete upload when upstream responds early with a body', async () => {
    const { server, port } = await listen((request, response) => {
      request.once('data', () => {
        response.writeHead(413, { 'content-type': 'text/plain' });
        response.end('payload too large');
      });
    });
    const created: ClientRequest[] = [];
    const body = new PassThrough();
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: options => {
          const req = localFactory(port)(options);
          created.push(req);
          return req;
        },
      });
      const forwarding = forward(
        upstreamRequest({ method: 'POST', path: '/graphql', body }),
        NO_HOOKS
      );
      body.write('first-chunk');

      const response = await forwarding;
      expect(response.status).toBe(413);
      await expect(readBody(response.body)).resolves.toBe('payload too large');
      // Even though the caller body never ended, the unfinished upload is destroyed and not left
      // open holding a socket, while the caller stream itself stays paused (not destroyed).
      expect(created[0]?.destroyed).toBe(true);
      expect(body.destroyed).toBe(false);
    } finally {
      body.destroy();
      await close(server);
    }
  });

  it('immediately destroys an incomplete upload on an early bodyless response', async () => {
    const { server, port } = await listen((request, response) => {
      request.once('data', () => {
        response.writeHead(204);
        response.end();
      });
    });
    const created: ClientRequest[] = [];
    const body = new PassThrough();
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: options => {
          const req = localFactory(port)(options);
          created.push(req);
          return req;
        },
      });
      const forwarding = forward(
        upstreamRequest({ method: 'POST', path: '/graphql', body }),
        NO_HOOKS
      );
      body.write('first-chunk');

      const response = await forwarding;
      expect(response.status).toBe(204);
      expect(response.body).toBeNull();
      expect(created[0]?.destroyed).toBe(true);
      expect(body.destroyed).toBe(false);
    } finally {
      body.destroy();
      await close(server);
    }
  });

  it('times out and destroys an incomplete upload when an early response body stalls', async () => {
    const { server, port } = await listen((request, response) => {
      request.once('data', () => {
        response.writeHead(413, { 'content-type': 'text/plain' });
        response.write('partial-');
        // Never ends the response while the upload is still open.
      });
    });
    const created: ClientRequest[] = [];
    const body = new PassThrough();
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: options => {
          const req = localFactory(port)(options);
          created.push(req);
          return req;
        },
        connectTimeoutMs: 60,
        upstreamTimeoutMs: 10_000,
      });
      const started = Date.now();
      const forwarding = forward(
        upstreamRequest({ method: 'POST', path: '/graphql', body }),
        NO_HOOKS
      );
      body.write('first-chunk');

      const response = await forwarding;
      expect(response.status).toBe(413);
      await expect(readBody(response.body)).rejects.toThrow();
      expect(created[0]?.destroyed).toBe(true);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      body.destroy();
      await close(server);
    }
  });

  it('does not apply the response deadline to a long upload', async () => {
    const { server, port } = await listen((request, response) => {
      request.resume();
      request.once('end', () => {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('accepted');
      });
    });
    const body = new PassThrough();
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localFactory(port),
        upstreamTimeoutMs: 100,
      });
      const forwarding = forward(
        upstreamRequest({ method: 'POST', path: '/graphql', body }),
        NO_HOOKS
      );
      // The upload outlives the response deadline; the interval stays under the idle bound.
      for (let index = 0; index < 6; index += 1) {
        body.write('.');
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      body.end();

      const response = await forwarding;
      expect(response.status).toBe(200);
      await expect(readBody(response.body)).resolves.toBe('accepted');
    } finally {
      body.destroy();
      await close(server);
    }
  });

  it('times out a stuck upload', async () => {
    const { server, port } = await listen(request => {
      request.resume();
    });
    const body = new PassThrough();
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localFactory(port),
        connectTimeoutMs: 50,
        upstreamTimeoutMs: 10_000,
      });
      const started = Date.now();
      const pending = forward(
        upstreamRequest({ method: 'POST', path: '/graphql', body }),
        NO_HOOKS
      );
      body.write('.');

      await expect(pending).rejects.toMatchObject({ code: 'timeout' });
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      body.destroy();
      await close(server);
    }
  });

  it('times out a request queued behind a full socket pool', async () => {
    const paths: string[] = [];
    const { server, port } = await listen(request => {
      paths.push(request.url ?? '');
    });
    const forward = createUpstream({
      resolve: async () => '140.82.112.3',
      request: pooledFactory(port),
      connectTimeoutMs: 100,
      upstreamTimeoutMs: 10_000,
    });
    try {
      const held = Array.from({ length: 64 }, () => forward(upstreamRequest(), NO_HOOKS));
      await expect(
        forward(upstreamRequest({ path: '/late-start' }), NO_HOOKS)
      ).rejects.toMatchObject({ code: 'timeout' });
      server.closeAllConnections();
      await Promise.allSettled(held);
      await new Promise(resolve => setTimeout(resolve, 20));
      // A request that timed out while queued must never reach the origin later.
      expect(paths).not.toContain('/late-start');
    } finally {
      server.closeAllConnections();
      await close(server);
    }
  }, 10_000);

  it('times out a request whose socket never connects', async () => {
    const forward = createUpstream({
      resolve: async () => '140.82.112.3',
      request: options =>
        httpRequest({
          ...options,
          hostname: 'stalled.example.test',
          lookup: () => undefined,
          agent: false,
        }),
      connectTimeoutMs: 100,
      upstreamTimeoutMs: 10_000,
    });
    const started = Date.now();
    await expect(forward(upstreamRequest(), NO_HOOKS)).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('negotiates TLS 1.3 with TLS_AES_256_GCM_SHA384', async () => {
    const negotiated = Promise.withResolvers<{ protocol: string | null; cipher: string }>();
    const { server, port, sockets } = await listenTls((request, response) => {
      negotiated.resolve({
        protocol: (request.socket as TLSSocket).getProtocol(),
        cipher: (request.socket as TLSSocket).getCipher().name,
      });
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('secure');
    }, {});
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localTlsFactory(port),
      });
      const response = await forward(upstreamRequest(), NO_HOOKS);
      expect(response.status).toBe(200);
      await expect(readBody(response.body)).resolves.toBe('secure');
      expect(await negotiated.promise).toEqual({
        protocol: 'TLSv1.3',
        cipher: 'TLS_AES_256_GCM_SHA384',
      });
    } finally {
      await closeTls(server, sockets);
    }
  });

  it('passes the pinned TLS policy to the request factory', async () => {
    const seen = Promise.withResolvers<RequestOptions>();
    const { server, port, sockets } = await listenTls(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('secure');
      },
      { minVersion: 'TLSv1.3', ciphers: 'TLS_AES_256_GCM_SHA384' }
    );
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: options => {
          seen.resolve(options);
          return localTlsFactory(port)(options);
        },
      });
      const response = await forward(upstreamRequest(), NO_HOOKS);
      expect(response.status).toBe(200);
      await expect(readBody(response.body)).resolves.toBe('secure');
      expect(await seen.promise).toMatchObject(UPSTREAM_TLS_POLICY);
    } finally {
      await closeTls(server, sockets);
    }
  });

  it('rejects a TLS 1.2-only server as a TLS failure', async () => {
    const { server, port, sockets } = await listenTls(
      (_request, response) => {
        response.writeHead(200);
        response.end('legacy');
      },
      {
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        ciphers: 'ECDHE-RSA-AES256-GCM-SHA384',
      }
    );
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        // Give the client a TLS 1.2 suite so only the TLS 1.3 version floor rejects this server.
        request: localTlsFactory(port, 'ECDHE-RSA-AES256-GCM-SHA384'),
      });
      await expect(forward(upstreamRequest(), NO_HOOKS)).rejects.toMatchObject({
        code: 'tls_failed',
      });
    } finally {
      await closeTls(server, sockets);
    }
  });

  it('rejects a server offering only TLS_AES_128_GCM_SHA256 as a TLS failure', async () => {
    const { server, port, sockets } = await listenTls(
      (_request, response) => {
        response.writeHead(200);
        response.end('wrong-cipher');
      },
      {
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        ciphers: 'TLS_AES_128_GCM_SHA256',
      }
    );
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localTlsFactory(port),
      });
      await expect(forward(upstreamRequest(), NO_HOOKS)).rejects.toMatchObject({
        code: 'tls_failed',
      });
    } finally {
      await closeTls(server, sockets);
    }
  });

  it('falls back to X25519 or prime256v1 for TLS 1.3 key exchange', async () => {
    const negotiated = Promise.withResolvers<{ protocol: string | null; cipher: string }>();
    const { server, port, sockets } = await listenTls(
      (request, response) => {
        negotiated.resolve({
          protocol: (request.socket as TLSSocket).getProtocol(),
          cipher: (request.socket as TLSSocket).getCipher().name,
        });
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('fallback');
      },
      {
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        ciphers: 'TLS_AES_256_GCM_SHA384',
        ecdhCurve: 'X25519:prime256v1',
      }
    );
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localTlsFactory(port),
      });
      const response = await forward(upstreamRequest(), NO_HOOKS);
      expect(response.status).toBe(200);
      await expect(readBody(response.body)).resolves.toBe('fallback');
      expect(await negotiated.promise).toEqual({
        protocol: 'TLSv1.3',
        cipher: 'TLS_AES_256_GCM_SHA384',
      });
    } finally {
      await closeTls(server, sockets);
    }
  });

  it('times out TLS setup that never completes', async () => {
    const sockets = new Set<Socket>();
    const server = createNetServer(socket => {
      sockets.add(socket);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: options => httpsRequest({ ...options, hostname: '127.0.0.1', port }),
        connectTimeoutMs: 100,
        upstreamTimeoutMs: 10_000,
      });
      const started = Date.now();
      await expect(forward(upstreamRequest(), NO_HOOKS)).rejects.toMatchObject({ code: 'timeout' });
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('clears the setup bound when a pooled socket is reused', async () => {
    const ports: Array<number | undefined> = [];
    const { server, port } = await listen((request, response) => {
      ports.push(request.socket.remotePort);
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('ok');
    });
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: pooledFactory(port),
        connectTimeoutMs: 50,
        upstreamTimeoutMs: 5_000,
      });
      await expect(readBody((await forward(upstreamRequest(), NO_HOOKS)).body)).resolves.toBe('ok');
      await new Promise(resolve => setTimeout(resolve, 100));
      await expect(readBody((await forward(upstreamRequest(), NO_HOOKS)).body)).resolves.toBe('ok');
      expect(ports[0]).toBe(ports[1]);
    } finally {
      await close(server);
    }
  });

  it('bounds a slow upload on a reused socket by the connect budget', async () => {
    const { server, port } = await listen((request, response) => {
      if (request.url === '/slow') {
        request.resume();
        return;
      }
      request.resume();
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('ok');
    });
    const body = new PassThrough();
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: pooledFactory(port),
        connectTimeoutMs: 50,
        upstreamTimeoutMs: 10_000,
      });
      const firstResponse = await forward(upstreamRequest(), NO_HOOKS);
      await expect(readBody(firstResponse.body)).resolves.toBe('ok');
      const started = Date.now();
      const forwarding = forward(
        upstreamRequest({ method: 'POST', path: '/slow', body }),
        NO_HOOKS
      );
      // The upload stays active but outlives the single connect budget.
      const writer = setInterval(() => body.write('.'), 10);
      try {
        await expect(forwarding).rejects.toMatchObject({ code: 'timeout' });
      } finally {
        clearInterval(writer);
      }
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      body.destroy();
      await close(server);
    }
  });

  it('streams a response body as it arrives', async () => {
    const gate = Promise.withResolvers<void>();
    const { server, port } = await listen(async (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('first');
      await gate.promise;
      response.end('second');
    });
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localFactory(port),
      });
      const response = await forward(upstreamRequest(), NO_HOOKS);
      const body = response.body;
      if (body === null) throw new Error('expected a response body');
      expect(body).toBeInstanceOf(Readable);
      const iterator = body[Symbol.asyncIterator]();
      const first = await iterator.next();
      if (first.done) throw new Error('expected the first chunk');
      expect(Buffer.from(first.value).toString()).toBe('first');

      gate.resolve();
      const second = await iterator.next();
      if (second.done) throw new Error('expected the second chunk');
      expect(Buffer.from(second.value).toString()).toBe('second');
      await expect(iterator.next()).resolves.toMatchObject({ done: true });
    } finally {
      gate.resolve();
      await close(server);
    }
  });

  it('fails a response body that passes the configured limit', async () => {
    const tooLarge = Promise.withResolvers<void>();
    const { server, port } = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('abcdef');
    });
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localFactory(port),
        maxResponseBytes: 4,
      });
      const response = await forward(upstreamRequest(), {
        responseTooLarge: () => tooLarge.resolve(),
      });
      await expect(readBody(response.body)).rejects.toThrow();
      await tooLarge.promise;
    } finally {
      await close(server);
    }
  });

  it('fails with timeout when the headers do not arrive', async () => {
    const { server, port } = await listen(() => undefined);
    try {
      const forward = createUpstream({
        resolve: async () => '140.82.112.3',
        request: localFactory(port),
        upstreamTimeoutMs: 50,
      });
      await expect(forward(upstreamRequest(), NO_HOOKS)).rejects.toMatchObject({
        code: 'timeout',
      });
    } finally {
      await close(server);
    }
  });

  it('refuses a resolved private address before connecting', async () => {
    const forward = createUpstream({
      resolve: async () => '10.0.0.1',
      request: () => {
        throw new Error('must not connect');
      },
    });
    await expect(forward(upstreamRequest(), NO_HOOKS)).rejects.toMatchObject({
      code: 'destination_denied',
    });
  });

  it('fails the connect deadline while DNS is pending and never connects on a late answer', async () => {
    const dns = Promise.withResolvers<string>();
    let requests = 0;
    const forward = createUpstream({
      resolve: () => dns.promise,
      request: () => {
        requests += 1;
        throw new Error('must not connect');
      },
      connectTimeoutMs: 30,
    });

    await expect(forward(upstreamRequest(), NO_HOOKS)).rejects.toMatchObject({
      code: 'timeout',
    });
    dns.resolve('140.82.112.3');
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(requests).toBe(0);
  });

  it('shares the connect budget between DNS and socket setup', async () => {
    const forward = createUpstream({
      resolve: async () => {
        await new Promise(resolve => setTimeout(resolve, 400));
        return ipv4(140, 82, 112, 3);
      },
      request: options =>
        httpRequest({
          ...options,
          hostname: 'stalled.example.test',
          lookup: () => undefined,
          agent: false,
        }),
      connectTimeoutMs: 500,
      upstreamTimeoutMs: 10_000,
    });
    const started = Date.now();
    await expect(forward(upstreamRequest(), NO_HOOKS)).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(750);
  });

  it('honors the caller abort while DNS is pending', async () => {
    const dns = Promise.withResolvers<string>();
    const controller = new AbortController();
    let requests = 0;
    const forward = createUpstream({
      resolve: () => dns.promise,
      request: () => {
        requests += 1;
        throw new Error('must not connect');
      },
    });

    const pending = forward(upstreamRequest({ signal: controller.signal }), NO_HOOKS);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
    dns.resolve('140.82.112.3');
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(requests).toBe(0);
  });

  it('refuses a non-public IPv6 answer before connecting', async () => {
    const forward = createUpstream({
      resolve: async () => 'fec0::1',
      request: () => {
        throw new Error('must not connect');
      },
    });
    await expect(forward(upstreamRequest(), NO_HOOKS)).rejects.toMatchObject({
      code: 'destination_denied',
    });
  });

  describe('DNS deadline cleanup', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    function dnsForward(
      signal: AbortSignal,
      resolve: (hostname: string) => Promise<string>
    ): Promise<unknown> {
      return createUpstream({
        resolve,
        request: () => {
          throw new Error('must not connect');
        },
        connectTimeoutMs: 25_000,
      })(upstreamRequest({ signal }), NO_HOOKS);
    }

    it('clears its timer and abort listener after DNS resolves', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      vi.spyOn(AbortSignal, 'timeout');
      vi.spyOn(AbortSignal, 'any');

      await expect(dnsForward(controller.signal, async () => '10.0.0.1')).rejects.toMatchObject({
        code: 'destination_denied',
      });

      expect(vi.getTimerCount()).toBe(0);
      expect(AbortSignal.timeout).not.toHaveBeenCalled();
      expect(AbortSignal.any).not.toHaveBeenCalled();
      expect(add).toHaveBeenCalledTimes(1);
      const listener = add.mock.calls[0]?.[1];
      expect(remove).toHaveBeenCalledWith('abort', listener);
    });

    it('clears its timer and abort listener after DNS rejects', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');

      await expect(
        dnsForward(controller.signal, async () => {
          throw new Error('resolver down');
        })
      ).rejects.toMatchObject({ code: 'dns_unavailable' });

      expect(vi.getTimerCount()).toBe(0);
      const listener = add.mock.calls[0]?.[1];
      expect(remove).toHaveBeenCalledWith('abort', listener);
    });

    it('clears its timer and abort listener after DNS throws synchronously', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');

      await expect(
        dnsForward(controller.signal, () => {
          throw new Error('resolver threw');
        })
      ).rejects.toMatchObject({ code: 'dns_unavailable' });

      expect(vi.getTimerCount()).toBe(0);
      const listener = add.mock.calls[0]?.[1];
      expect(remove).toHaveBeenCalledWith('abort', listener);
    });

    it('clears its timer and abort listener when the deadline expires', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      const dns = Promise.withResolvers<string>();

      const pending = dnsForward(controller.signal, () => dns.promise);
      const rejected = expect(pending).rejects.toMatchObject({ code: 'timeout' });
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(25_000);
      await rejected;

      expect(vi.getTimerCount()).toBe(0);
      const listener = add.mock.calls[0]?.[1];
      expect(remove).toHaveBeenCalledWith('abort', listener);
      dns.resolve('10.0.0.1');
    });

    it('clears its timer and abort listener when the caller aborts', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      const dns = Promise.withResolvers<string>();

      const pending = dnsForward(controller.signal, () => dns.promise);
      const rejected = expect(pending).rejects.toMatchObject({ code: 'aborted' });
      controller.abort();
      await rejected;

      expect(vi.getTimerCount()).toBe(0);
      const listener = add.mock.calls[0]?.[1];
      expect(remove).toHaveBeenCalledWith('abort', listener);
      dns.resolve('10.0.0.1');
    });

    it('creates no timer or listener when the signal is already aborted', async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      controller.abort();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const resolve = vi.fn(async () => '10.0.0.1');

      await expect(dnsForward(controller.signal, resolve)).rejects.toMatchObject({
        code: 'aborted',
      });

      expect(vi.getTimerCount()).toBe(0);
      expect(add).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    });

    it('times out immediately without a timer when the deadline has passed', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const resolve = vi.fn(async () => '10.0.0.1');

      await expect(
        createUpstream({
          resolve,
          request: () => {
            throw new Error('must not connect');
          },
          connectTimeoutMs: 0,
        })(upstreamRequest({ signal: controller.signal }), NO_HOOKS)
      ).rejects.toMatchObject({ code: 'timeout' });

      expect(vi.getTimerCount()).toBe(0);
      expect(add).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    });

    it('keeps live timers bounded by in-flight lookups across repeated requests', async () => {
      vi.useFakeTimers();
      const pendingDns = Promise.withResolvers<string>();
      const forward = createUpstream({
        resolve: () => pendingDns.promise,
        request: () => {
          throw new Error('must not connect');
        },
        upstreamTimeoutMs: 25_000,
      });

      const inFlight = Array.from({ length: 3 }, () =>
        forward(upstreamRequest(), NO_HOOKS).catch((error: unknown) => error)
      );
      expect(vi.getTimerCount()).toBe(3);

      pendingDns.resolve('10.0.0.1');
      const settled = await Promise.all(inFlight);
      expect(settled.every(error => error instanceof UpstreamError)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('reports a DNS failure as unavailable', async () => {
    const forward = createUpstream({
      resolve: async () => {
        throw new Error('resolver down');
      },
      request: () => {
        throw new Error('must not connect');
      },
    });
    await expect(forward(upstreamRequest(), NO_HOOKS)).rejects.toMatchObject({
      code: 'dns_unavailable',
    });
  });

  it('reports a refused connection as unavailable', async () => {
    const { server, port } = await listen(() => undefined);
    await close(server);
    const forward = createUpstream({
      resolve: async () => '140.82.112.3',
      request: localFactory(port),
    });
    const error = await forward(upstreamRequest(), NO_HOOKS).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(error).toMatchObject({ code: 'connection_failed' });
  });

  it('destroys the detached socket on an unexpected protocol upgrade', async () => {
    const started = Promise.withResolvers<ClientRequest>();
    const forward = createUpstream({
      resolve: async () => ipv4(0x8c, 0x52, 0x70, 0x03),
      request: () => {
        const request = Object.assign(new EventEmitter(), {
          socket: undefined,
          setTimeout: vi.fn(),
          destroy: vi.fn(),
          end: vi.fn(),
        });
        const created = request as unknown as ClientRequest;
        started.resolve(created);
        return created;
      },
    });

    const pending = forward(upstreamRequest(), NO_HOOKS);
    const created = await started.promise;
    const socket = { destroy: vi.fn() } as unknown as Duplex;
    created.emit('upgrade', {}, socket, Buffer.alloc(0));

    await expect(pending).rejects.toMatchObject({ code: 'connection_failed' });
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });

  it('destroys an upgraded socket even after the exchange has settled', async () => {
    const started = Promise.withResolvers<ClientRequest>();
    const forward = createUpstream({
      resolve: async () => ipv4(0x8c, 0x52, 0x70, 0x03),
      request: () => {
        const request = Object.assign(new EventEmitter(), {
          socket: undefined,
          setTimeout: vi.fn(),
          destroy: vi.fn(),
          end: vi.fn(),
        });
        const created = request as unknown as ClientRequest;
        started.resolve(created);
        return created;
      },
    });

    const pending = forward(upstreamRequest({ method: 'HEAD' }), NO_HOOKS);
    const created = await started.promise;
    created.emit('response', {
      statusCode: 200,
      rawHeaders: [],
      resume: vi.fn(),
      destroy: vi.fn(),
    });
    await expect(pending).resolves.toMatchObject({ status: 200, body: null });

    const socket = { destroy: vi.fn() } as unknown as Duplex;
    created.emit('upgrade', {}, socket, Buffer.alloc(0));
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });

  describe('address invalidation', () => {
    function fakeRequestFactory(): {
      factory: HttpsRequestFactory;
      started: Promise<ClientRequest>;
    } {
      const started = Promise.withResolvers<ClientRequest>();
      const factory: HttpsRequestFactory = () => {
        const request = Object.assign(new EventEmitter(), {
          socket: undefined,
          setTimeout: vi.fn(),
          destroy: vi.fn(),
          end: vi.fn(),
        });
        const created = request as unknown as ClientRequest;
        started.resolve(created);
        return created;
      };
      return { factory, started: started.promise };
    }

    it.each(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'])(
      'invalidates the resolved address on %s',
      async code => {
        const invalidateAddress = vi.fn();
        const { factory, started } = fakeRequestFactory();
        const forward = createUpstream({
          resolve: async () => '2606:50c0::153',
          invalidateAddress,
          request: factory,
        });

        const pending = forward(upstreamRequest(), NO_HOOKS);
        const created = await started;
        created.emit('error', Object.assign(new Error('connect failed'), { code }));

        await expect(pending).rejects.toMatchObject({ code: 'connection_failed' });
        expect(invalidateAddress).toHaveBeenCalledTimes(1);
        expect(invalidateAddress).toHaveBeenCalledWith('api.github.com', '2606:50c0::153');
      }
    );

    it('does not invalidate on ECONNRESET', async () => {
      const invalidateAddress = vi.fn();
      const { factory, started } = fakeRequestFactory();
      const forward = createUpstream({
        resolve: async () => '2606:50c0::153',
        invalidateAddress,
        request: factory,
      });

      const pending = forward(upstreamRequest(), NO_HOOKS);
      const created = await started;
      created.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));

      await expect(pending).rejects.toMatchObject({ code: 'connection_failed' });
      expect(invalidateAddress).not.toHaveBeenCalled();
    });

    it('does not invalidate when the caller aborts', async () => {
      const invalidateAddress = vi.fn();
      const { factory, started } = fakeRequestFactory();
      const controller = new AbortController();
      const forward = createUpstream({
        resolve: async () => '2606:50c0::153',
        invalidateAddress,
        request: factory,
      });

      const pending = forward(upstreamRequest({ signal: controller.signal }), NO_HOOKS);
      const created = await started;
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: 'aborted' });
      created.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      expect(invalidateAddress).not.toHaveBeenCalled();
    });

    it('does not invalidate on a caller body error', async () => {
      const invalidateAddress = vi.fn();
      const { factory, started } = fakeRequestFactory();
      const body = new PassThrough();
      const forward = createUpstream({
        resolve: async () => '2606:50c0::153',
        invalidateAddress,
        request: factory,
      });

      const pending = forward(
        upstreamRequest({ method: 'POST', path: '/graphql', body }),
        NO_HOOKS
      );
      const created = await started;
      body.emit('error', new Error('caller body failed'));
      await expect(pending).rejects.toMatchObject({ code: 'connection_failed' });
      created.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      expect(invalidateAddress).not.toHaveBeenCalled();
    });

    it('does not invalidate on a setup timeout', async () => {
      const invalidateAddress = vi.fn();
      const { factory, started } = fakeRequestFactory();
      const forward = createUpstream({
        resolve: async () => '2606:50c0::153',
        invalidateAddress,
        request: factory,
        connectTimeoutMs: 20,
        upstreamTimeoutMs: 10_000,
      });

      const pending = forward(upstreamRequest(), NO_HOOKS);
      const created = await started;
      await expect(pending).rejects.toMatchObject({ code: 'timeout' });
      created.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
      expect(invalidateAddress).not.toHaveBeenCalled();
    });
  });
});
