import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { get, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import {
  connect as connectTcp,
  createServer as createTcpServer,
  Socket,
  type Server,
} from 'node:net';
import { connect as connectTls } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  AwsStackProxyEgressDiagnostics,
  AwsStackProxyGrant,
} from '@kilocode/worker-utils/aws-stack-proxy';
import type { EgressAuditRequest } from '@kilocode/worker-utils/egress-audit';
import { EgressTransportError } from './destination.js';
import { createEgressDiagnostics } from './egress-diagnostics.js';
import { createHostCertificates, createProxyAuthority } from './host-certificates.js';
import { createGrantRegistry } from './grants.js';
import type { HttpsRequestFactory } from './https-transport.js';
import { createPublicResolver } from './resolver.js';
import { createTransparentHttpServer } from './transparent-http.js';
import { createTransparentTlsServer } from './transparent-tls.js';

const publicAddress = vi.hoisted(() => '192.0.2.10');

// Synthesize a deterministic connection refusal without dialing a real listener,
// avoiding both ephemeral-port races and platform-specific port 0 errors.
function refusedSocket() {
  const socket = new Socket();
  process.nextTick(() =>
    socket.destroy(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
  );
  return socket;
}

interface DestinationModule {
  isPublicAddress: (address: string) => boolean;
  connectHostname: (authority: string | undefined) => string | null;
  EgressTransportError: typeof EgressTransportError;
}

vi.mock('./destination.js', async importOriginal => {
  const actual = await importOriginal<DestinationModule>();
  return {
    ...actual,
    // RFC 5737 fixture stays non-public in production; this test file admits only this address.
    isPublicAddress: (address: string) =>
      address === publicAddress || actual.isPublicAddress(address),
  };
});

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
  directory = await mkdtemp(join(tmpdir(), 'ec2-proxy-egress-diagnostics-'));
  certificates = await createHostCertificates(directory, await createProxyAuthority(directory));
});
afterAll(async () => {
  await certificates?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

function fixture(
  overrides: Partial<AwsStackProxyGrant> = {},
  options: { maxConnectionsPerAllocation?: number } = {}
) {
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
  const leases = createGrantRegistry({ ...control, ...options });
  leases.replace([{ ...grant, ...overrides }], 30_000);
  return { control, leases };
}

function diagnosticCollector() {
  const logs: string[] = [];
  const reports: AwsStackProxyEgressDiagnostics[] = [];
  const diagnostics = createEgressDiagnostics({
    workerHost: 'worker.example.com',
    intervalMs: 3_600_000,
    log: line => logs.push(line),
    onReport: report => reports.push(report),
  });
  return { diagnostics, logs, reports };
}

async function expectDiagnostic(
  collector: ReturnType<typeof diagnosticCollector>,
  expected: {
    reason: AwsStackProxyEgressDiagnostics['counts'][number]['reason'];
    destinationBucket: AwsStackProxyEgressDiagnostics['counts'][number]['destinationBucket'];
    protocol: AwsStackProxyEgressDiagnostics['counts'][number]['protocol'];
    count?: number;
  }
) {
  await vi.waitFor(
    () => {
      const seen = collector.logs
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .some(
          line =>
            line.event === 'aws_stack_proxy_egress_failure' &&
            line.reason === expected.reason &&
            line.destinationBucket === expected.destinationBucket &&
            line.protocol === expected.protocol
        );
      expect(seen).toBe(true);
    },
    { timeout: 5_000, interval: 20 }
  );
  const report = collector.diagnostics.flush();
  expect(report?.counts).toContainEqual(expect.objectContaining(expected));
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing listener address');
  return address.port;
}

function silentTlsSocket(port: number, servername: string) {
  const socket = connectTls({ host: '127.0.0.1', port, servername, ca: certificates.authority });
  socket.on('error', () => {});
  return socket;
}

async function statusOf(port: number, host: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const request = get({ hostname: '127.0.0.1', port, path: '/', headers: { host } }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    request.once('error', reject);
  });
}

function websocketRequest(host: string) {
  const key = Buffer.alloc(16, 7).toString('base64');
  return (
    `GET /ws HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
  );
}

describe('egress failure diagnostics at the transparent listeners', () => {
  it('records TLS listener cap rejections', async () => {
    const f = fixture();
    const c = diagnosticCollector();
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
      maxConnections: 1,
    });
    const port = await listen(proxy.server);
    const first = connectTcp({ host: '127.0.0.1', port });
    first.on('error', () => {});
    await once(first, 'connect');
    await new Promise(resolve => setTimeout(resolve, 50));
    const second = connectTcp({ host: '127.0.0.1', port });
    second.on('error', () => {});
    try {
      await expectDiagnostic(c, {
        reason: 'listener_max_connections',
        destinationBucket: 'unknown',
        protocol: 'https',
        count: 1,
      });
    } finally {
      first.destroy();
      second.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('records TLS per-source listener cap rejections', async () => {
    const f = fixture();
    const c = diagnosticCollector();
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
      maxConnections: 16,
      maxConnectionsPerSource: 1,
    });
    const port = await listen(proxy.server);
    const first = connectTcp({ host: '127.0.0.1', port });
    first.on('error', () => {});
    await once(first, 'connect');
    await new Promise(resolve => setTimeout(resolve, 50));
    const second = connectTcp({ host: '127.0.0.1', port });
    second.on('error', () => {});
    try {
      await expectDiagnostic(c, {
        reason: 'listener_max_connections',
        destinationBucket: 'unknown',
        protocol: 'https',
        count: 1,
      });
    } finally {
      first.destroy();
      second.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('records HTTP per-source listener cap rejections', async () => {
    const f = fixture({ allowlist: ['example.com'] });
    const c = diagnosticCollector();
    const proxy = createTransparentHttpServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      diagnostics: c.diagnostics,
      maxConnectionsPerSource: 1,
    });
    const port = await listen(proxy.server);
    const first = connectTcp({ host: '127.0.0.1', port });
    first.on('error', () => {});
    await once(first, 'connect');
    await new Promise(resolve => setTimeout(resolve, 50));
    const second = connectTcp({ host: '127.0.0.1', port });
    second.on('error', () => {});
    try {
      await expectDiagnostic(c, {
        reason: 'listener_max_connections',
        destinationBucket: 'unknown',
        protocol: 'http',
        count: 1,
      });
    } finally {
      first.destroy();
      second.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('records TLS ClientHello timeouts', async () => {
    const f = fixture();
    const c = diagnosticCollector();
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
      clientHelloTimeoutMs: 100,
    });
    const port = await listen(proxy.server);
    const socket = connectTcp({ host: '127.0.0.1', port });
    socket.on('error', () => {});
    await once(socket, 'connect');
    try {
      await expectDiagnostic(c, {
        reason: 'tls_client_hello_timeout',
        destinationBucket: 'unknown',
        protocol: 'https',
        count: 1,
      });
    } finally {
      socket.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('records missing grants on TLS and HTTP listeners', async () => {
    const c = diagnosticCollector();
    const leases = createGrantRegistry({
      audit: vi.fn(async () => {}),
      forwardScm: vi.fn(async () => new Response('no')),
      resolveSecret: vi.fn(async () => null),
    });
    const tls = createTransparentTlsServer({
      leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
    });
    const tlsPort = await listen(tls.server);
    const socket = silentTlsSocket(tlsPort, 'github.com');
    const http = createTransparentHttpServer({
      leases,
      resolve: async () => [publicAddress],
      diagnostics: c.diagnostics,
    });
    const httpPort = await listen(http.server);
    try {
      await expectDiagnostic(c, {
        reason: 'grant_unavailable',
        destinationBucket: 'scm',
        protocol: 'https',
        count: 1,
      });
      expect(await statusOf(httpPort, 'example.com')).toBe(503);
      await expectDiagnostic(c, {
        reason: 'grant_unavailable',
        destinationBucket: 'other',
        protocol: 'http',
        count: 1,
      });
    } finally {
      socket.destroy();
      tls.close();
      http.close();
      leases.close();
      c.diagnostics.close();
    }
  });

  it('separates the per-allocation connection limit from a missing grant', async () => {
    const f = fixture({}, { maxConnectionsPerAllocation: 1 });
    const c = diagnosticCollector();
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
    });
    const port = await listen(proxy.server);
    const first = connectTls({
      host: '127.0.0.1',
      port,
      servername: 'github.com',
      ca: certificates.authority,
    });
    first.on('error', () => {});
    const second = silentTlsSocket(port, 'github.com');
    try {
      await once(first, 'secureConnect');
      await expectDiagnostic(c, {
        reason: 'grant_connection_limit',
        destinationBucket: 'scm',
        protocol: 'https',
        count: 1,
      });
    } finally {
      first.destroy();
      second.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('records rejected audits separately from unavailable grants', async () => {
    const f = fixture({ allowlist: ['example.com'] });
    f.control.audit.mockRejectedValueOnce(new Error('audit rejected'));
    const c = diagnosticCollector();
    const proxy = createTransparentHttpServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      diagnostics: c.diagnostics,
    });
    const port = await listen(proxy.server);
    try {
      expect(await statusOf(port, 'example.com')).toBe(503);
      await expectDiagnostic(c, {
        reason: 'audit_failed',
        destinationBucket: 'other',
        protocol: 'http',
        count: 1,
      });
    } finally {
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('records DoH resolution failures', async () => {
    const f = fixture();
    const c = diagnosticCollector();
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: createPublicResolver(async () => new Response(null, { status: 503 })),
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
    });
    const port = await listen(proxy.server);
    const socket = silentTlsSocket(port, 'example.com');
    try {
      await expectDiagnostic(c, {
        reason: 'doh_resolution_failed',
        destinationBucket: 'other',
        protocol: 'https',
        count: 1,
      });
    } finally {
      socket.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('records SCM forwarding connection and DNS failures', async () => {
    for (const [code, reason] of [
      ['connection_failed', 'upstream_connect_or_tls_failed'],
      ['dns_unavailable', 'doh_resolution_failed'],
    ] as const) {
      const f = fixture();
      f.control.forwardScm.mockRejectedValueOnce(new EgressTransportError(code));
      const c = diagnosticCollector();
      const proxy = createTransparentTlsServer({
        leases: f.leases,
        resolve: async () => [publicAddress],
        certificate: host => certificates.certificate(host),
        diagnostics: c.diagnostics,
      });
      const port = await listen(proxy.server);
      const socket = connectTls({
        host: '127.0.0.1',
        port,
        servername: 'github.com',
        ca: certificates.authority,
      });
      socket.on('error', () => {});
      try {
        await once(socket, 'secureConnect');
        socket.write(
          'GET /o/r.git/info/refs HTTP/1.1\r\nHost: github.com\r\nConnection: close\r\n\r\n'
        );
        const chunks: Buffer[] = [];
        for await (const chunk of socket) chunks.push(chunk as Buffer);
        expect(Buffer.concat(chunks).toString()).toContain('503');
        await expectDiagnostic(c, {
          reason,
          destinationBucket: 'scm',
          protocol: 'https',
          count: 1,
        });
      } finally {
        socket.destroy();
        proxy.close();
        f.leases.close();
        c.diagnostics.close();
      }
    }
  });

  it('records transparent tunnel connect failures', async () => {
    const f = fixture();
    const c = diagnosticCollector();
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
      tunnelConnect: () => refusedSocket(),
    });
    const port = await listen(proxy.server);
    const socket = silentTlsSocket(port, 'example.com');
    try {
      await expectDiagnostic(c, {
        reason: 'upstream_connect_or_tls_failed',
        destinationBucket: 'other',
        protocol: 'https',
        count: 1,
      });
    } finally {
      socket.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('records terminated upstream connection failures', async () => {
    const f = fixture({ allowlist: ['api.example.com'] });
    const c = diagnosticCollector();
    const send: HttpsRequestFactory = options =>
      httpsRequest({ ...options, agent: undefined, createConnection: refusedSocket });
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      send,
      diagnostics: c.diagnostics,
    });
    const port = await listen(proxy.server);
    const socket = silentTlsSocket(port, 'api.example.com');
    try {
      await once(socket, 'secureConnect');
      socket.write('GET / HTTP/1.1\r\nHost: api.example.com\r\nConnection: close\r\n\r\n');
      await expectDiagnostic(c, {
        reason: 'upstream_connect_or_tls_failed',
        destinationBucket: 'other',
        protocol: 'https',
        count: 1,
      });
    } finally {
      socket.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('ignores HTTP client cancellation but counts a real upstream failure', async () => {
    const f = fixture({ allowlist: ['example.com'] });
    const c = diagnosticCollector();
    const aborted = Promise.withResolvers<void>();
    let calls = 0;
    const forward = vi.fn(async (request: Request) => {
      calls += 1;
      if (calls === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener(
            'abort',
            () => {
              aborted.resolve();
              reject(new EgressTransportError('connection_failed'));
            },
            { once: true }
          );
        });
      }
      throw new EgressTransportError('connection_failed');
    });
    const proxy = createTransparentHttpServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      forward,
      diagnostics: c.diagnostics,
    });
    const port = await listen(proxy.server);
    const cancelled = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/',
      headers: { host: 'example.com' },
    });
    cancelled.on('error', () => {});
    cancelled.end();
    try {
      await vi.waitFor(() => expect(forward).toHaveBeenCalledTimes(1));
      cancelled.destroy();
      await aborted.promise;
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(c.diagnostics.flush()?.counts).toEqual([]);

      expect(await statusOf(port, 'example.com')).toBe(503);
      await expectDiagnostic(c, {
        reason: 'upstream_connect_or_tls_failed',
        destinationBucket: 'other',
        protocol: 'http',
        count: 1,
      });
    } finally {
      cancelled.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('ignores terminated TLS client cancellation', async () => {
    const f = fixture({ allowlist: ['api.example.com'] });
    const c = diagnosticCollector();
    const accepted = Promise.withResolvers<void>();
    const hanging = createTcpServer(socket => {
      socket.on('error', () => {});
      accepted.resolve();
    });
    const hangingPort = await listen(hanging);
    const send: HttpsRequestFactory = options =>
      httpsRequest({ ...options, hostname: '127.0.0.1', port: hangingPort });
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      send,
      diagnostics: c.diagnostics,
    });
    const port = await listen(proxy.server);
    const socket = silentTlsSocket(port, 'api.example.com');
    try {
      await once(socket, 'secureConnect');
      socket.write('GET / HTTP/1.1\r\nHost: api.example.com\r\nConnection: close\r\n\r\n');
      await accepted.promise;
      socket.destroy();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(c.diagnostics.flush()?.counts).toEqual([]);
    } finally {
      socket.destroy();
      proxy.close();
      hanging.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('counts a WebSocket upstream failure and ignores client cancellation', async () => {
    const f = fixture({ allowlist: ['api.example.com'] });
    const c = diagnosticCollector();
    const failing = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      send: options =>
        httpsRequest({ ...options, agent: undefined, createConnection: refusedSocket }),
      diagnostics: c.diagnostics,
    });
    const failingPort = await listen(failing.server);
    const accepted = Promise.withResolvers<void>();
    const hanging = createTcpServer(socket => {
      socket.on('error', () => {});
      accepted.resolve();
    });
    const hangingPort = await listen(hanging);
    const cancelling = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      send: options => httpsRequest({ ...options, hostname: '127.0.0.1', port: hangingPort }),
      diagnostics: c.diagnostics,
    });
    const cancellingPort = await listen(cancelling.server);
    let failedClient: Socket | undefined;
    let cancelledClient: Socket | undefined;
    try {
      // Start the client only after the other servers are listening: its TLS
      // handshake can otherwise complete before `once` subscribes to it.
      failedClient = silentTlsSocket(failingPort, 'api.example.com');
      await once(failedClient, 'secureConnect');
      failedClient.write(websocketRequest('api.example.com'));
      await expectDiagnostic(c, {
        reason: 'upstream_connect_or_tls_failed',
        destinationBucket: 'other',
        protocol: 'https',
        count: 1,
      });
      cancelledClient = silentTlsSocket(cancellingPort, 'api.example.com');
      await once(cancelledClient, 'secureConnect');
      cancelledClient.write(websocketRequest('api.example.com'));
      await accepted.promise;
      cancelledClient.destroy();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(c.diagnostics.flush()?.counts).toEqual([]);
    } finally {
      failedClient?.destroy();
      cancelledClient?.destroy();
      failing.close();
      cancelling.close();
      hanging.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('records tunnel closes before any response', async () => {
    const f = fixture();
    const c = diagnosticCollector();
    const upstream = createTcpServer(socket => {
      setTimeout(() => socket.destroy(), 50);
    });
    const upstreamPort = await listen(upstream);
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
      tunnelConnect: options => connectTcp({ ...options, host: '127.0.0.1', port: upstreamPort }),
    });
    const port = await listen(proxy.server);
    const socket = silentTlsSocket(port, 'example.com');
    try {
      await expectDiagnostic(c, {
        reason: 'tunnel_closed_before_response',
        destinationBucket: 'other',
        protocol: 'https',
        count: 1,
      });
    } finally {
      socket.destroy();
      proxy.close();
      upstream.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('does not record a tunnel close after upstream response data', async () => {
    const f = fixture();
    const c = diagnosticCollector();
    const accepted = Promise.withResolvers<void>();
    const upstream = createTcpServer(socket => {
      accepted.resolve();
      socket.end('response data');
    });
    const upstreamPort = await listen(upstream);
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
      tunnelConnect: options => connectTcp({ ...options, host: '127.0.0.1', port: upstreamPort }),
    });
    const port = await listen(proxy.server);
    const socket = silentTlsSocket(port, 'example.com');
    try {
      await accepted.promise;
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(c.diagnostics.flush()?.counts).toEqual([]);
    } finally {
      socket.destroy();
      proxy.close();
      upstream.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('tunnels unrestricted public TLS through the checked upstream address', async () => {
    const f = fixture();
    const c = diagnosticCollector();
    const material = await certificates.certificate('example.com');
    const upstream = createHttpsServer(
      { key: material.privateKey, cert: material.certificate },
      (_request, response) => response.end('tunnel-response')
    );
    const upstreamPort = await listen(upstream);
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
      tunnelConnect: options => connectTcp({ ...options, host: '127.0.0.1', port: upstreamPort }),
    });
    const port = await listen(proxy.server);
    const socket = connectTls({
      host: '127.0.0.1',
      port,
      servername: 'example.com',
      ca: certificates.authority,
    });
    socket.on('error', () => {});
    try {
      await once(socket, 'secureConnect');
      socket.write('GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n');
      const chunks: Buffer[] = [];
      for await (const chunk of socket) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).toString()).toContain('tunnel-response');
      expect(c.diagnostics.flush()?.counts).toEqual([]);
    } finally {
      socket.destroy();
      proxy.close();
      upstream.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('reports quiet TLS and HTTP listener capacity with zero failures and zero rejections', async () => {
    const f = fixture();
    const c = diagnosticCollector();
    const tls = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
      maxConnections: 4,
    });
    const http = createTransparentHttpServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      diagnostics: c.diagnostics,
      maxConnections: 3,
      maxConnectionsPerSource: 3,
    });
    await Promise.all([listen(tls.server), listen(http.server)]);
    try {
      const report = c.diagnostics.flush();
      expect(report?.counts).toEqual([]);
      expect(report?.capacity).toEqual([
        {
          protocol: 'http',
          limit: 3,
          activeSockets: 0,
          peakSockets: 0,
          peakUtilization: 0,
          rejected: 0,
          sustainedHighUtilization: false,
        },
        {
          protocol: 'https',
          limit: 4,
          activeSockets: 0,
          peakSockets: 0,
          peakUtilization: 0,
          rejected: 0,
          sustainedHighUtilization: false,
        },
      ]);
    } finally {
      tls.close();
      http.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('reports busy HTTP capacity from real sockets and counts each rejection once', async () => {
    const f = fixture({ allowlist: ['example.com'] });
    const c = diagnosticCollector();
    const proxy = createTransparentHttpServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      diagnostics: c.diagnostics,
      maxConnections: 2,
      maxConnectionsPerSource: 2,
    });
    const port = await listen(proxy.server);
    const accepted = [
      connectTcp({ host: '127.0.0.1', port }),
      connectTcp({ host: '127.0.0.1', port }),
    ];
    for (const socket of accepted) socket.on('error', () => {});
    let rejected: Socket | undefined;
    try {
      await Promise.all(accepted.map(socket => once(socket, 'connect')));
      await new Promise(resolve => setTimeout(resolve, 50));
      rejected = connectTcp({ host: '127.0.0.1', port });
      rejected.on('error', () => {});
      await vi.waitFor(
        () =>
          expect(
            c.logs
              .map(line => JSON.parse(line) as Record<string, unknown>)
              .some(
                line =>
                  line.event === 'aws_stack_proxy_egress_failure' &&
                  line.reason === 'listener_max_connections' &&
                  line.protocol === 'http'
              )
          ).toBe(true),
        { timeout: 5_000, interval: 20 }
      );
      const busy = c.diagnostics.flush();
      expect(busy?.counts).toEqual([
        {
          reason: 'listener_max_connections',
          destinationBucket: 'unknown',
          protocol: 'http',
          count: 1,
        },
      ]);
      expect(busy?.capacity).toEqual([
        {
          protocol: 'http',
          limit: 2,
          activeSockets: 2,
          peakSockets: 2,
          peakUtilization: 1,
          rejected: 1,
          sustainedHighUtilization: false,
        },
      ]);
      // The rejection is mirrored in capacity, not counted as an extra connection or failure.
      expect(busy?.capacity?.[0].rejected).toBe(busy?.counts[0].count);
      expect(busy?.capacity?.[0].peakSockets).toBe(2);

      for (const socket of accepted) socket.destroy();
      rejected?.destroy();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(c.diagnostics.flush()?.capacity?.[0]).toMatchObject({
        activeSockets: 0,
        peakSockets: 2,
        peakUtilization: 1,
        rejected: 0,
      });
      expect(c.diagnostics.flush()?.capacity?.[0]).toMatchObject({
        activeSockets: 0,
        peakSockets: 0,
        peakUtilization: 0,
        rejected: 0,
      });
    } finally {
      for (const socket of accepted) socket.destroy();
      rejected?.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });

  it('reports busy TLS capacity from real sockets and warns before drops', async () => {
    const f = fixture();
    const c = diagnosticCollector();
    const proxy = createTransparentTlsServer({
      leases: f.leases,
      resolve: async () => [publicAddress],
      certificate: host => certificates.certificate(host),
      diagnostics: c.diagnostics,
      maxConnections: 5,
      maxConnectionsPerSource: 5,
    });
    const port = await listen(proxy.server);
    const sockets = Array.from({ length: 4 }, () => {
      const socket = connectTcp({ host: '127.0.0.1', port });
      socket.on('error', () => {});
      return socket;
    });
    let fifth: Socket | undefined;
    let overCap: Socket | undefined;
    try {
      await Promise.all(sockets.map(socket => once(socket, 'connect')));
      await new Promise(resolve => setTimeout(resolve, 50));
      const first = c.diagnostics.flush();
      expect(first?.counts).toEqual([]);
      expect(first?.capacity).toEqual([
        {
          protocol: 'https',
          limit: 5,
          activeSockets: 4,
          peakSockets: 4,
          peakUtilization: 0.8,
          rejected: 0,
          sustainedHighUtilization: false,
        },
      ]);
      expect(c.logs).toEqual([]);
      const second = c.diagnostics.flush();
      expect(second?.capacity?.[0].sustainedHighUtilization).toBe(true);
      expect(
        c.logs
          .map(line => JSON.parse(line) as Record<string, unknown>)
          .some(
            line =>
              line.event === 'aws_stack_proxy_listener_capacity_warning' &&
              line.protocol === 'https'
          )
      ).toBe(true);

      fifth = connectTcp({ host: '127.0.0.1', port });
      fifth.on('error', () => {});
      await once(fifth, 'connect');
      overCap = connectTcp({ host: '127.0.0.1', port });
      overCap.on('error', () => {});
      await vi.waitFor(
        () =>
          expect(
            c.logs
              .map(line => JSON.parse(line) as Record<string, unknown>)
              .some(
                line =>
                  line.event === 'aws_stack_proxy_egress_failure' &&
                  line.reason === 'listener_max_connections' &&
                  line.protocol === 'https'
              )
          ).toBe(true),
        { timeout: 5_000, interval: 20 }
      );
      const busy = c.diagnostics.flush();
      expect(busy?.counts).toEqual([
        {
          reason: 'listener_max_connections',
          destinationBucket: 'unknown',
          protocol: 'https',
          count: 1,
        },
      ]);
      expect(busy?.capacity?.[0]).toMatchObject({
        limit: 5,
        activeSockets: 5,
        peakSockets: 5,
        peakUtilization: 1,
        rejected: 1,
        sustainedHighUtilization: true,
      });
      expect(busy?.capacity?.[0].rejected).toBe(busy?.counts[0].count);

      for (const socket of [...sockets, fifth, overCap]) socket?.destroy();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(c.diagnostics.flush()?.capacity?.[0]).toMatchObject({
        activeSockets: 0,
        peakSockets: 5,
        rejected: 0,
      });
      const idle = c.diagnostics.flush();
      expect(idle?.counts).toEqual([]);
      expect(idle?.capacity?.[0]).toMatchObject({
        activeSockets: 0,
        peakSockets: 0,
        peakUtilization: 0,
        rejected: 0,
      });
    } finally {
      for (const socket of [...sockets, fifth, overCap]) socket?.destroy();
      proxy.close();
      f.leases.close();
      c.diagnostics.close();
    }
  });
});
