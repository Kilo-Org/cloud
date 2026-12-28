import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { get, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { connect as connectTcp, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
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

  it('rejects TRACE with 400 and keeps serving later requests', async () => {
    const f = fixture({ allowlist: ['example.com'] });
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
    const throughMethod = (method: string) =>
      new Promise<{ status?: number; connection?: string; body: string }>(
        (resolvePromise, rejectPromise) => {
          const request = httpRequest(
            {
              hostname: '127.0.0.1',
              port: address.port,
              path: '/artifact',
              method,
              headers: { host: 'example.com' },
            },
            async response => {
              try {
                const chunks: Buffer[] = [];
                for await (const chunk of response) chunks.push(chunk);
                resolvePromise({
                  status: response.statusCode,
                  connection: response.headers.connection,
                  body: Buffer.concat(chunks).toString(),
                });
              } catch (error) {
                rejectPromise(error);
              }
            }
          );
          request.once('error', rejectPromise);
          request.end();
        }
      );
    try {
      const rejected = await throughMethod('TRACE');
      expect(rejected.status).toBe(400);
      expect(rejected.connection).toBe('close');
      expect(forward).not.toHaveBeenCalled();
      expect(f.control.audit).not.toHaveBeenCalled();
      const allowed = await throughMethod('GET');
      expect(allowed.status).toBe(200);
      expect(allowed.body).toBe('ok');
      expect(forward).toHaveBeenCalledTimes(1);
    } finally {
      proxy.close();
      f.leases.close();
    }
  });
});

describe('transparent HTTP pre-header per-source socket cap', () => {
  it('caps idle sockets per source before headers, leaves capacity for other sources, and reclaims slots on close', async () => {
    const f = fixture({ allowlist: ['example.com'] });
    const forward = vi.fn(async (_request: Request, _address: string) => new Response('ok'));
    const proxy = createTransparentHttpServer({
      leases: f.leases,
      resolve: async () => ['1.1.1.1'],
      forward,
      maxConnections: 16,
      maxConnectionsPerSource: 2,
    });
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const address = proxy.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const sockets: Socket[] = [];
    const connectRaw = (localAddress?: string) =>
      new Promise<Socket>((resolve, reject) => {
        const socket = connectTcp({
          port: address.port,
          host: '127.0.0.1',
          ...(localAddress ? { localAddress } : {}),
        });
        sockets.push(socket);
        socket.once('connect', () => resolve(socket));
        socket.once('error', reject);
      });
    const closed = (socket: Socket) =>
      socket.destroyed ? Promise.resolve() : once(socket, 'close');
    const expectClosedSoon = async (socket: Socket) => {
      await Promise.race([
        closed(socket),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('socket was not closed by the per-source cap')), 1000)
        ),
      ]);
      expect(socket.destroyed).toBe(true);
    };
    const expectStillOpen = async (socket: Socket) => {
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(socket.destroyed).toBe(false);
    };
    try {
      // Two idle (pre-header) sockets from one source fill its bucket.
      const first = await connectRaw('127.0.0.1');
      const second = await connectRaw('127.0.0.1');
      await expectStillOpen(first);
      await expectStillOpen(second);
      // A third pre-header socket from the same source is destroyed on connection.
      const excess = await connectRaw('127.0.0.1');
      await expectClosedSoon(excess);
      // Another source still has capacity on the shared listener.
      const other = await connectRaw('127.0.0.2');
      await expectStillOpen(other);
      other.destroy();
      await closed(other);
      // Closing the idle sockets promptly restores capacity for real requests.
      first.destroy();
      second.destroy();
      await Promise.all([closed(first), closed(second)]);
      await new Promise(resolve => setTimeout(resolve, 50));
      const body = await new Promise<string>((resolve, reject) => {
        const request = get(
          {
            hostname: '127.0.0.1',
            port: address.port,
            path: '/artifact',
            headers: { host: 'example.com' },
          },
          async response => {
            try {
              const chunks: Buffer[] = [];
              for await (const chunk of response) chunks.push(chunk);
              resolve(Buffer.concat(chunks).toString());
            } catch (error) {
              reject(error);
            }
          }
        );
        request.once('error', reject);
      });
      expect(body).toBe('ok');
      expect(forward).toHaveBeenCalledTimes(1);
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      f.leases.close();
    }
  });

  it('destroys excess pre-header sockets from an ungranted source', async () => {
    const leases = createGrantRegistry({
      audit: vi.fn(async () => {}),
      forwardScm: vi.fn(async () => new Response('no')),
      resolveSecret: vi.fn(async () => null),
    });
    const proxy = createTransparentHttpServer({
      leases,
      resolve: async () => ['1.1.1.1'],
      maxConnectionsPerSource: 1,
    });
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const address = proxy.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const sockets: Socket[] = [];
    const connectRaw = () =>
      new Promise<Socket>((resolve, reject) => {
        const socket = connectTcp({ port: address.port, host: '127.0.0.1' });
        sockets.push(socket);
        socket.once('connect', () => resolve(socket));
        socket.once('error', reject);
      });
    try {
      const first = await connectRaw();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(first.destroyed).toBe(false);
      const excess = await connectRaw();
      await Promise.race([
        excess.destroyed ? Promise.resolve() : once(excess, 'close'),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('excess socket was not closed')), 1000)
        ),
      ]);
      expect(excess.destroyed).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      leases.close();
    }
  });
});

describe('transparent TLS ingress', () => {
  // 256 handshakes are CPU-bound; leave headroom for parallel workspace suites.
  it('serves a catalog request while 32 sandboxes hold eight TLS connections each', async () => {
    const f = fixture();
    const upstream = await upstreamServer();
    const grants = Array.from({ length: 32 }, (_, i) => ({
      ...grant,
      address: `127.0.0.${i + 2}`,
      allocationId: crypto.randomUUID(),
      allowlist: ['api.example.com'],
    }));
    f.leases.replace([...grants, { ...grant, allowlist: ['api.example.com'] }], 30_000);
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => ['1.1.1.1'],
      certificate: host => certificates.certificate(host),
      send: upstream.send,
    });
    const sockets: Socket[] = [];
    try {
      proxy.server.listen(0, '127.0.0.1');
      await once(proxy.server, 'listening');
      const address = proxy.server.address();
      if (!address || typeof address === 'string') throw new Error('Missing proxy address');
      const open = async (localAddress: string) => {
        const socket = connectTcp({
          host: '127.0.0.1',
          port: address.port,
          localAddress,
        });
        await once(socket, 'connect');
        const secured = connectTls({
          socket,
          servername: 'api.example.com',
          ca: certificates.authority,
        });
        sockets.push(secured);
        await once(secured, 'secureConnect');
        return secured;
      };
      for (const sandbox of grants) {
        await Promise.all(Array.from({ length: 8 }, () => open(sandbox.address)));
      }
      const request = await open(grant.address);
      request.write('GET /models HTTP/1.1\r\nHost: api.example.com\r\nConnection: close\r\n\r\n');
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      expect(Buffer.concat(chunks).toString()).toContain('upstream-ok');
      expect(upstream.received).toHaveLength(1);
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      upstream.close();
      f.leases.close();
    }
  }, 30_000);

  it('brokers Git over TLS 1.3 and rejects TLS 1.2', async () => {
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
    const options = {
      host: '127.0.0.1',
      port: address.port,
      servername: 'github.com',
      ca: certificates.authority,
    };
    const socket = connectTls(options);
    try {
      await once(socket, 'secureConnect');
      expect(socket.getProtocol()).toBe('TLSv1.3');
      expect(socket.getCipher().name).toBe('TLS_AES_256_GCM_SHA384');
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

      const legacy = connectTls({ ...options, maxVersion: 'TLSv1.2' });
      try {
        await expect(once(legacy, 'secureConnect')).rejects.toThrow(/protocol version/i);
      } finally {
        legacy.destroy();
      }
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

describe('transparent TLS pre-ClientHello per-source socket cap', () => {
  it('caps idle sockets per source, keeps other sources available, and reclaims slots on close', async () => {
    const f = fixture({ allowlist: ['api.example.com'] });
    f.leases.replace(
      [
        { ...grant, allowlist: ['api.example.com'] },
        { ...grant, address: '127.0.0.2', allowlist: ['api.example.com'] },
      ],
      30_000
    );
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => ['1.1.1.1'],
      certificate: host => certificates.certificate(host),
      maxConnections: 16,
      maxConnectionsPerSource: 2,
    });
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const address = proxy.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const sockets: Socket[] = [];
    const connectRaw = (localAddress: string) =>
      new Promise<Socket>((resolve, reject) => {
        const socket = connectTcp({ port: address.port, host: '127.0.0.1', localAddress });
        sockets.push(socket);
        socket.once('connect', () => resolve(socket));
        socket.once('error', reject);
      });
    const closed = (socket: Socket) =>
      socket.destroyed ? Promise.resolve() : once(socket, 'close');
    const expectClosedSoon = async (socket: Socket) => {
      await Promise.race([
        closed(socket),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('socket was not closed by the per-source cap')), 1000)
        ),
      ]);
      expect(socket.destroyed).toBe(true);
    };
    const expectStillOpen = async (socket: Socket) => {
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(socket.destroyed).toBe(false);
    };
    const handshake = async (localAddress: string) => {
      const raw = await connectRaw(localAddress);
      const secured = connectTls({
        socket: raw,
        servername: 'api.example.com',
        ca: certificates.authority,
      });
      secured.on('error', () => {});
      try {
        await once(secured, 'secureConnect');
        return true;
      } catch {
        return false;
      }
    };
    try {
      const first = await connectRaw('127.0.0.1');
      const second = await connectRaw('127.0.0.1');
      await expectStillOpen(first);
      await expectStillOpen(second);
      const excess = await connectRaw('127.0.0.1');
      await expectClosedSoon(excess);
      // Another source still completes a TLS handshake while the first source is saturated.
      expect(await handshake('127.0.0.2')).toBe(true);
      // Closing the idle sockets promptly restores capacity for the first source.
      first.destroy();
      second.destroy();
      await Promise.all([closed(first), closed(second)]);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(await handshake('127.0.0.1')).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      f.leases.close();
    }
  });

  it('destroys excess pre-ClientHello sockets from an ungranted source', async () => {
    const leases = createGrantRegistry({
      audit: vi.fn(async () => {}),
      forwardScm: vi.fn(async () => new Response('no')),
      resolveSecret: vi.fn(async () => null),
    });
    const proxy = createTransparentTlsServer({
      leases,
      resolve: async () => ['1.1.1.1'],
      certificate: host => certificates.certificate(host),
      maxConnectionsPerSource: 1,
    });
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const address = proxy.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing proxy address');
    const sockets: Socket[] = [];
    const connectRaw = () =>
      new Promise<Socket>((resolve, reject) => {
        const socket = connectTcp({ port: address.port, host: '127.0.0.1' });
        sockets.push(socket);
        socket.once('connect', () => resolve(socket));
        socket.once('error', reject);
      });
    try {
      const first = await connectRaw();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(first.destroyed).toBe(false);
      const excess = await connectRaw();
      await Promise.race([
        excess.destroyed ? Promise.resolve() : once(excess, 'close'),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('excess socket was not closed')), 1000)
        ),
      ]);
      expect(excess.destroyed).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.close();
      leases.close();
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
    port,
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

  it('records substituted network secret metadata in egress audit', async () => {
    const f = await secretProxy({ networkSecretHosts: ['api.example.com'] });
    try {
      expect(await f.post('api.example.com', '{}')).toContain('upstream-ok');
      const requestAudits = f.control.audit.mock.calls
        .map(([, row]) => row)
        .filter(row => row.scope !== 'connection');
      expect(requestAudits).toHaveLength(1);
      expect(requestAudits[0]).toMatchObject({
        method: 'POST',
        hostname: 'api.example.com',
        decision: 'allowed',
        credentialKey: 'API_TOKEN',
        credentialDecision: 'substituted',
      });
    } finally {
      f.close();
    }
  });

  it('records denied network secret metadata in egress audit for host mismatch and unknown alias', async () => {
    const mismatch = await secretProxy({ allowlist: ['other.example.com'] });
    try {
      const response = await mismatch.post('other.example.com', '{}');
      expect(response).toMatch(/^HTTP\/1\.1 403/);
      const requestAudits = mismatch.control.audit.mock.calls
        .map(([, row]) => row)
        .filter(row => row.scope !== 'connection');
      expect(requestAudits).toHaveLength(1);
      expect(requestAudits[0]).toMatchObject({
        method: 'POST',
        hostname: 'other.example.com',
        decision: 'denied',
        credentialKey: 'API_TOKEN',
        credentialDecision: 'denied_host_mismatch',
      });
    } finally {
      mismatch.close();
    }

    const unknown = await secretProxy({ networkSecretHosts: ['api.example.com'] });
    unknown.control.resolveSecret.mockResolvedValue(null);
    try {
      const response = await unknown.post('api.example.com', '{}');
      expect(response).toMatch(/^HTTP\/1\.1 403/);
      expect(response).toContain('network_secret_unknown');
      const requestAudits = unknown.control.audit.mock.calls
        .map(([, row]) => row)
        .filter(row => row.scope !== 'connection');
      expect(requestAudits).toHaveLength(1);
      expect(requestAudits[0]).toMatchObject({
        method: 'POST',
        hostname: 'api.example.com',
        decision: 'denied',
        credentialDecision: 'denied_unknown',
      });
      expect(requestAudits[0].credentialKey).toBeUndefined();
      expect(unknown.upstream.received).toEqual([]);
    } finally {
      unknown.close();
    }
  });

  it('fails closed when auditing a substituted network secret fails', async () => {
    const f = await secretProxy({ networkSecretHosts: ['api.example.com'] });
    f.control.audit
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('audit unavailable'));
    try {
      const response = await f.post('api.example.com', '{}');
      expect(response).toMatch(/^HTTP\/1\.1 503/);
      expect(f.upstream.received).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('records denied_location in egress audit when a WebSocket upgrade carries a network secret alias', async () => {
    const f = await secretProxy({ networkSecretHosts: ['api.example.com'] });
    const socket = connectTls({
      host: '127.0.0.1',
      port: f.port,
      servername: 'api.example.com',
      ca: certificates.authority,
      checkServerIdentity: () => undefined,
    });
    socket.on('error', () => {});
    try {
      await once(socket, 'secureConnect');
      const key = Buffer.alloc(16, 7).toString('base64');
      const closed = once(socket, 'close');
      socket.write(
        `GET /ws HTTP/1.1\r\nHost: api.example.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Authorization: Bearer ${alias}\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      );
      await closed;
      const requestAudits = f.control.audit.mock.calls
        .map(([, row]) => row)
        .filter(row => row.scope !== 'connection');
      expect(requestAudits).toHaveLength(1);
      expect(requestAudits[0]).toMatchObject({
        method: 'GET',
        hostname: 'api.example.com',
        decision: 'denied',
        credentialDecision: 'denied_location',
      });
      expect(f.upstream.received).toEqual([]);
    } finally {
      socket.destroy();
      f.close();
    }
  });

  it('delivers an early 413 response to the sandbox while its request upload is still open', async () => {
    const f = fixture({ allowlist: ['api.example.com'] });
    const material = await certificates.certificate('api.example.com');
    const upstream = createHttpsServer(
      { key: material.privateKey, cert: material.certificate },
      (incoming, response) => {
        incoming.once('data', () => {
          response.writeHead(413, { 'content-type': 'text/plain' });
          response.end('entity too large');
        });
      }
    );
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upstreamAddress = upstream.address();
    if (!upstreamAddress || typeof upstreamAddress === 'string')
      throw new Error('Missing upstream address');
    const send: HttpsRequestFactory = options =>
      httpsRequest({
        ...options,
        hostname: '127.0.0.1',
        port: upstreamAddress.port,
        ca: certificates.authority,
        checkServerIdentity: () => undefined,
      });
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => ['1.1.1.1'],
      certificate: host => certificates.certificate(host),
      send,
    });
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const listening = proxy.server.address();
    if (!listening || typeof listening === 'string') throw new Error('Missing proxy address');
    const socket = connectTls({
      host: '127.0.0.1',
      port: listening.port,
      servername: 'api.example.com',
      ca: certificates.authority,
      checkServerIdentity: () => undefined,
    });
    socket.on('error', () => {});
    try {
      await once(socket, 'secureConnect');
      // Send headers + partial body without terminating the chunked upload; the sandbox must still
      // receive the full 413 error response rather than a reset socket.
      socket.write(
        'POST /v1/upload HTTP/1.1\r\nHost: api.example.com\r\nTransfer-Encoding: chunked\r\n\r\n' +
          '5\r\nhello\r\n'
      );
      const chunks: Buffer[] = [];
      for await (const chunk of socket) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString();
      expect(raw).toMatch(/^HTTP\/1\.1 413/);
      expect(raw.toLowerCase()).toContain('connection: close');
      expect(raw).toContain('entity too large');
    } finally {
      socket.destroy();
      proxy.close();
      upstream.close();
      f.leases.close();
    }
  });

  it('delivers a large early 413 response completely while the client keeps uploading and delays reading', async () => {
    const largeErrorBody = `err:${'E'.repeat(64 * 1024)}:end`;
    const responseSent = Promise.withResolvers<void>();
    const f = fixture({ allowlist: ['api.example.com'] });
    const material = await certificates.certificate('api.example.com');
    const upstream = createHttpsServer(
      { key: material.privateKey, cert: material.certificate },
      (incoming, response) => {
        incoming.once('data', () => {
          response.writeHead(413, {
            'content-type': 'text/plain',
            'content-length': String(Buffer.byteLength(largeErrorBody)),
          });
          response.end(largeErrorBody, () => responseSent.resolve());
        });
      }
    );
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upstreamAddress = upstream.address();
    if (!upstreamAddress || typeof upstreamAddress === 'string')
      throw new Error('Missing upstream address');
    const send: HttpsRequestFactory = options =>
      httpsRequest({
        ...options,
        hostname: '127.0.0.1',
        port: upstreamAddress.port,
        ca: certificates.authority,
        checkServerIdentity: () => undefined,
      });
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => ['1.1.1.1'],
      certificate: host => certificates.certificate(host),
      send,
    });
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const listening = proxy.server.address();
    if (!listening || typeof listening === 'string') throw new Error('Missing proxy address');
    const socket = connectTls({
      host: '127.0.0.1',
      port: listening.port,
      servername: 'api.example.com',
      ca: certificates.authority,
      checkServerIdentity: () => undefined,
    });
    socket.on('error', () => {});
    try {
      await once(socket, 'secureConnect');
      // Delay reading the response while continuing to write upload chunks so unread bytes sit on
      // the proxy socket when the 413 response flushes.
      socket.pause();
      const extraChunk = 'u'.repeat(16 * 1024);
      socket.write(
        'POST /v1/upload HTTP/1.1\r\nHost: api.example.com\r\nTransfer-Encoding: chunked\r\n\r\n' +
          '5\r\nhello\r\n'
      );
      await responseSent.promise;
      socket.write(`${extraChunk.length.toString(16)}\r\n${extraChunk}\r\n`);
      socket.write(`${extraChunk.length.toString(16)}\r\n${extraChunk}\r\n`);
      socket.end();

      const chunks: Buffer[] = [];
      for await (const chunk of socket) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString();
      expect(raw).toMatch(/^HTTP\/1\.1 413/);
      expect(raw.toLowerCase()).toContain('connection: close');
      expect(raw).toContain(largeErrorBody);
    } finally {
      socket.destroy();
      proxy.close();
      upstream.close();
      f.leases.close();
    }
  });

  it('does not pause or cut off an early 200 full-duplex upload exceeding the 256 KiB drain cap', async () => {
    const f = fixture({ allowlist: ['api.example.com'] });
    let upstreamBodyBytes = 0;
    const headersSent = Promise.withResolvers<void>();
    const material = await certificates.certificate('api.example.com');
    const upstream = createHttpsServer(
      { key: material.privateKey, cert: material.certificate },
      (incoming, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.flushHeaders();
        headersSent.resolve();
        incoming.on('data', (chunk: Buffer) => {
          upstreamBodyBytes += chunk.length;
        });
        incoming.on('end', () => {
          res.end(`received:${upstreamBodyBytes}`);
        });
      }
    );
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upstreamAddress = upstream.address();
    if (!upstreamAddress || typeof upstreamAddress === 'string')
      throw new Error('Missing upstream');

    const send: HttpsRequestFactory = options =>
      httpsRequest({
        ...options,
        hostname: '127.0.0.1',
        port: upstreamAddress.port,
        ca: certificates.authority,
        checkServerIdentity: () => undefined,
      });
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => ['1.1.1.1'],
      certificate: host => certificates.certificate(host),
      send,
    });
    proxy.server.listen(0, '127.0.0.1');
    await once(proxy.server, 'listening');
    const listening = proxy.server.address();
    if (!listening || typeof listening === 'string') throw new Error('Missing proxy address');

    const socket = connectTls({
      host: '127.0.0.1',
      port: listening.port,
      servername: 'api.example.com',
      ca: certificates.authority,
      checkServerIdentity: () => undefined,
    });
    try {
      await once(socket, 'secureConnect');
      const initialChunk = 'hello';
      const remainingBytes = 512 * 1024;
      const totalBytes = initialChunk.length + remainingBytes;
      const chunk = 'b'.repeat(32 * 1024);
      socket.write(
        'POST /v1/duplex HTTP/1.1\r\nHost: api.example.com\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n' +
          `${initialChunk.length.toString(16)}\r\n${initialChunk}\r\n`
      );
      await headersSent.promise;
      for (let written = 0; written < remainingBytes; written += chunk.length) {
        socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
      }
      socket.write('0\r\n\r\n');
      const chunks: Buffer[] = [];
      for await (const data of socket) chunks.push(Buffer.from(data));
      const raw = Buffer.concat(chunks).toString();
      expect(raw).toMatch(/^HTTP\/1\.1 200/);
      expect(raw).toContain(`received:${totalBytes}`);
      expect(upstreamBodyBytes).toBe(totalBytes);
    } finally {
      socket.destroy();
      proxy.close();
      upstream.close();
      f.leases.close();
    }
  });
});
