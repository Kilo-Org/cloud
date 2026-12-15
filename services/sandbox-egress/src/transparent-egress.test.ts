import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { get } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { connect as connectTls } from 'node:tls';
import { connect as netConnect, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import type { EgressAuditRequest } from '@kilocode/worker-utils/egress-audit';
import { createHostCertificates, createProxyAuthority } from './host-certificates.js';
import { createGrantRegistry } from './grants.js';
import type { HttpsRequestFactory } from './https-transport.js';
import { createTransparentTlsServer } from './transparent-tls.js';
import { createTransparentHttpServer } from './transparent-http.js';

const grant: AwsStackProxyGrant = {
  address: '127.0.0.1',
  instanceId: 'i-1234567890abcdef0',
  sandboxId: 'sbx_test',
  allocationId: '11111111-1111-4111-8111-111111111111',
  allocationRef: 'allocation-1',
  audit: true,
  interceptedHosts: ['github.com'],
};
let directory: string;
let certificates: Awaited<ReturnType<typeof createHostCertificates>>;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ec2-proxy-egress-'));
  certificates = await createHostCertificates(directory, await createProxyAuthority(directory));
});
afterAll(async () => {
  await certificates?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});
function fixture(overrides: Partial<AwsStackProxyGrant> = {}) {
  const control = {
    audit: vi.fn(
      async (_grant: AwsStackProxyGrant, _row: EgressAuditRequest, _signal: AbortSignal) => {}
    ),
    forwardScm: vi.fn(
      async (_grant: AwsStackProxyGrant, _request: Request, _signal: AbortSignal) =>
        new Response('git-response')
    ),
    resolveSecret: vi.fn(
      async (
        _grant: AwsStackProxyGrant,
        _alias: string,
        _request: Request,
        _signal: AbortSignal
      ): Promise<unknown> => null
    ),
  };
  const resolve = vi.fn(async () => ['127.0.0.1']);
  const leases = createGrantRegistry(control);
  leases.replace([{ ...grant, ...overrides }], 30_000);
  return { control, resolve, leases };
}

describe('transparent HTTP ingress', () => {
  it('forwards ordinary HTTP to a checked address and denies unmanaged destinations', async () => {
    const f = fixture({ allowlist: ['example.com', 'github.com'] });
    const forward = vi.fn(async (_request: Request, _address: string) => new Response('ok'));
    const proxy = createTransparentHttpServer({
      leases: f.leases,
      resolve: async () => ['1.1.1.1'],
      forward,
    });
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const address = proxy.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const throughHost = (host: string) =>
      new Promise<{ status?: number; body: string }>((resolve, reject) => {
        const request = get(
          { hostname: '127.0.0.1', port: address.port, path: '/artifact', headers: { host } },
          async response => {
            try {
              const chunks: Buffer[] = [];
              for await (const chunk of response) chunks.push(chunk);
              resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() });
            } catch (error) {
              reject(error);
            }
          }
        );
        request.once('error', reject);
      });
    try {
      const allowed = await throughHost('example.com');
      expect(allowed).toEqual({ status: 200, body: 'ok' });
      expect(forward.mock.calls[0]?.[0].url).toBe('http://example.com/artifact');
      expect(forward.mock.calls[0]?.[1]).toBe('1.1.1.1');
      for (const host of ['example.net', 'github.com']) {
        const blocked = await throughHost(host);
        expect(blocked.status).toBe(403);
      }
      expect(forward).toHaveBeenCalledTimes(1);
      expect(f.control.audit.mock.calls.map(([, row]) => row.decision)).toEqual([
        'allowed',
        'denied',
        'denied',
      ]);
    } finally {
      proxy.close();
      f.leases.close();
    }
  });

  it('bounds stalled connections per source so one source cannot exhaust the listener', async () => {
    const f = fixture();
    const proxy = createTransparentHttpServer({
      leases: f.leases,
      resolve: f.resolve,
      maxConnections: 4,
      maxConnectionsPerSource: 2,
    });
    proxy.server.listen(0);
    await once(proxy.server, 'listening');
    const address = proxy.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const sockets: Socket[] = [];
    const loopback = (last: number) => [127, 0, 0, last].join('.');
    const firstSource = loopback(1);
    const openStalled = async (localAddress: string) => {
      const socket = netConnect({ host: firstSource, port: address.port, localAddress });
      sockets.push(socket);
      socket.on('error', () => {});
      await once(socket, 'connect');
      return socket;
    };
    const closedWithin = async (socket: Socket, ms: number) => {
      if (socket.closed || socket.destroyed) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          once(socket, 'close').then(() => true),
          new Promise<false>(resolve => {
            timer = setTimeout(() => resolve(false), ms);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    try {
      await openStalled(firstSource);
      await openStalled(firstSource);
      const excess = [await openStalled(firstSource), await openStalled(firstSource)];
      for (const socket of excess) expect(await closedWithin(socket, 2_000)).toBe(true);
      const other = await openStalled(loopback(2));
      expect(await closedWithin(other, 250)).toBe(false);
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      f.leases.close();
    }
  });
});

describe('transparent TLS ingress', () => {
  it('bounds stalled connections per source so one source cannot exhaust the listener', async () => {
    const f = fixture();
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: f.resolve,
      certificate: host => certificates.certificate(host),
      maxConnections: 4,
      maxConnectionsPerSource: 2,
    });
    proxy.server.listen(0);
    await once(proxy.server, 'listening');
    const address = proxy.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const sockets: Socket[] = [];
    const loopback = (last: number) => [127, 0, 0, last].join('.');
    const firstSource = loopback(1);
    // Bind the client source explicitly: the destination alone does not
    // select which loopback source address the socket originates from.
    const openStalled = async (localAddress: string) => {
      const socket = netConnect({ host: firstSource, port: address.port, localAddress });
      sockets.push(socket);
      socket.on('error', () => {});
      await once(socket, 'connect');
      return socket;
    };
    const closedWithin = async (socket: Socket, ms: number) => {
      if (socket.closed || socket.destroyed) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          once(socket, 'close').then(() => true),
          new Promise<false>(resolve => {
            timer = setTimeout(() => resolve(false), ms);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    try {
      const stalled = [await openStalled(firstSource), await openStalled(firstSource)];
      const excess = [await openStalled(firstSource), await openStalled(firstSource)];
      for (const socket of excess) expect(await closedWithin(socket, 2_000)).toBe(true);
      const other = await openStalled(loopback(2));
      expect(await closedWithin(other, 250)).toBe(false);
      for (const socket of stalled) socket.destroy();
      await Promise.all(stalled.map(socket => closedWithin(socket, 2_000)));
      // Capacity is released once sockets close.
      await new Promise(resolve => setTimeout(resolve, 50));
      const regained = await openStalled(firstSource);
      expect(await closedWithin(regained, 250)).toBe(false);
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      f.leases.close();
    }
  });

  it('brokers a normal Git HTTPS stream for the source grant', async () => {
    const f = fixture();
    const certificate = vi.fn((host: string) => certificates.certificate(host));
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: f.resolve,
      certificate,
    });
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const address = proxy.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const socket = connectTls({
      host: '127.0.0.1',
      port: address.port,
      servername: 'github.com',
      ca: certificates.authority,
    });
    try {
      await once(socket, 'secureConnect');
      socket.write(
        'GET /o/r.git/info/refs HTTP/1.1\r\nHost: github.com\r\nConnection: close\r\n\r\n'
      );
      const chunks: Buffer[] = [];
      for await (const chunk of socket) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toContain('git-response');
      expect(f.control.forwardScm.mock.calls[0][0]).toMatchObject({
        allocationId: grant.allocationId,
      });
      expect(f.control.forwardScm.mock.calls[0][1].url).toBe(
        'https://github.com/o/r.git/info/refs'
      );
      expect(f.resolve).not.toHaveBeenCalled();
      expect(certificate).toHaveBeenCalledWith('github.com');
      expect(f.control.audit).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({ scope: 'connection', method: 'CONNECT' }),
        expect.anything()
      );
    } finally {
      socket.destroy();
      proxy.close();
      f.leases.close();
    }
  });

  it('closes a live Git stream on revoke and refuses new connections', async () => {
    const f = fixture();
    const cancelled = Promise.withResolvers<void>();
    f.control.forwardScm.mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('git-stream-started'));
          },
          cancel() {
            cancelled.resolve();
          },
        })
      )
    );
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: f.resolve,
      certificate: host => certificates.certificate(host),
    });
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const address = proxy.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const connect = () =>
      connectTls({
        host: '127.0.0.1',
        port: address.port,
        servername: 'github.com',
        ca: certificates.authority,
      });
    const active = connect();
    try {
      await once(active, 'secureConnect');
      active.write('GET /o/r.git/info/refs HTTP/1.1\r\nHost: github.com\r\n\r\n');
      let received = '';
      const started = Promise.withResolvers<void>();
      active.on('data', chunk => {
        received += chunk.toString();
        if (received.includes('git-stream-started')) started.resolve();
      });
      await started.promise;

      const closed = once(active, 'close');
      f.leases.revoke(grant.address, grant.allocationId);
      const refused = connect();
      try {
        await expect(once(refused, 'secureConnect')).rejects.toThrow();
      } finally {
        refused.destroy();
      }
      await Promise.all([closed, cancelled.promise]);
      expect(f.control.forwardScm).toHaveBeenCalledTimes(1);
    } finally {
      active.destroy();
      proxy.close();
      f.leases.close();
    }
  });
});

const alias = `kcp1.sbx_test.secret.${'a'.repeat(64)}`;
const secret = {
  type: 'network',
  key: 'API_TOKEN',
  allowedHosts: ['api.example.com'],
  locations: ['header'],
  value: 'invented-secret-value',
};

/** A real HTTPS upstream behind the pinned public address, so the proxy's Node request path runs. */
async function upstreamServer() {
  const received: Array<{ host?: string; authorization?: string; body: string }> = [];
  const material = await certificates.certificate('api.example.com');
  const server = createHttpsServer(
    { key: material.privateKey, cert: material.certificate },
    async (incoming, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk);
      received.push({
        host: incoming.headers.host,
        authorization: incoming.headers.authorization,
        body: Buffer.concat(chunks).toString(),
      });
      response.writeHead(200).end('upstream-ok');
    }
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing upstream address');
  const send: HttpsRequestFactory = options =>
    httpsRequest({
      ...options,
      hostname: '127.0.0.1',
      port: address.port,
      ca: certificates.authority,
      checkServerIdentity: () => undefined,
    });
  return { received, send, close: () => server.close() };
}

async function secretProxy(overrides: Partial<AwsStackProxyGrant>) {
  const f = fixture(overrides);
  f.control.resolveSecret.mockResolvedValue(secret);
  const upstream = await upstreamServer();
  const proxy = createTransparentTlsServer({
    leases: f.leases,
    resolve: async () => ['1.1.1.1'],
    certificate: host => certificates.certificate(host),
    send: upstream.send,
  });
  proxy.server.listen(0, '127.0.0.1');
  await once(proxy.server, 'listening');
  const listening = proxy.server.address();
  if (!listening || typeof listening === 'string') throw new Error('Missing proxy address');
  const { port } = listening;
  async function post(hostname: string, body: string) {
    const socket = connectTls({
      host: '127.0.0.1',
      port,
      servername: hostname,
      ca: certificates.authority,
      checkServerIdentity: () => undefined,
    });
    try {
      await once(socket, 'secureConnect');
      socket.write(
        `POST /v1/items HTTP/1.1\r\nHost: ${hostname}\r\nAuthorization: Bearer ${alias}\r\n` +
          `Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
          `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n0\r\n\r\n`
      );
      const chunks: Buffer[] = [];
      for await (const chunk of socket) chunks.push(chunk);
      return Buffer.concat(chunks).toString();
    } finally {
      socket.destroy();
    }
  }
  return {
    ...f,
    upstream,
    post,
    close() {
      proxy.close();
      upstream.close();
      f.leases.close();
    },
  };
}

describe('network secrets at the stack proxy', () => {
  it('replaces the placeholder for a bound host and keeps a streamed body intact', async () => {
    const f = await secretProxy({ networkSecretHosts: ['api.example.com'] });
    try {
      const body = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => `item-${i}`) });
      expect(await f.post('api.example.com', body)).toContain('upstream-ok');
      expect(f.upstream.received).toEqual([
        { host: 'api.example.com', authorization: 'Bearer invented-secret-value', body },
      ]);
      const [, presented, request] = f.control.resolveSecret.mock.calls[0];
      expect(presented).toBe(alias);
      expect(request.url).toBe('https://api.example.com/v1/items');
    } finally {
      f.close();
    }
  });

  it('denies a placeholder sent to an allowlisted host the secret is not bound to', async () => {
    const f = await secretProxy({ allowlist: ['other.example.com'] });
    try {
      const response = await f.post('other.example.com', '{}');
      expect(response).toMatch(/^HTTP\/1\.1 403/);
      expect(response).toContain('network_secret_host_mismatch');
      expect(response).not.toContain('invented-secret-value');
      expect(f.upstream.received).toEqual([]);
    } finally {
      f.close();
    }
  });
});
