import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type Server as HttpsServer,
} from 'node:https';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHostCertificates,
  createProxyAuthority,
  type HostTlsMaterial,
} from './host-certificates.js';
import type { HttpsRequestFactory } from './https-transport.js';
import { openWebSocketAtAddress } from './websocket-at-address.js';

const websocketKey = Buffer.from('0123456789abcdef').toString('base64');
const websocketGuid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

let directory: string;
let certificates: Awaited<ReturnType<typeof createHostCertificates>>;
let material: HostTlsMaterial;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ec2-websocket-at-address-'));
  certificates = await createHostCertificates(directory, await createProxyAuthority(directory));
  material = await certificates.certificate('api.github.com');
});
afterAll(async () => {
  await certificates?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function listen(server: HttpServer | HttpsServer) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server address');
  return address.port;
}

function trackSockets(server: HttpServer | HttpsServer) {
  const sockets = new Set<Duplex>();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return sockets;
}

async function closeServer(server: HttpServer | HttpsServer, sockets: Iterable<Duplex>) {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function startProxy(upstreamPort: number, onUpstreamFailure: () => void) {
  const send: HttpsRequestFactory = options =>
    httpsRequest({
      ...options,
      hostname: '127.0.0.1',
      port: upstreamPort,
      ca: certificates.authority,
    });
  const server = createHttpServer((_request, response) => response.writeHead(400).end());
  const sockets = trackSockets(server);
  server.on('upgrade', (request, socket, head) => {
    openWebSocketAtAddress({
      request,
      target: new URL('https://api.github.com/socket'),
      socket,
      head,
      address: '1.1.1.1',
      signal: new AbortController().signal,
      send,
      onUpstreamFailure,
    });
  });
  const port = await listen(server);
  return { port, close: () => closeServer(server, sockets) };
}

function connectClient(port: number) {
  const socket = connect({ host: '127.0.0.1', port });
  let received = '';
  const listeners = new Set<() => void>();
  socket.on('data', chunk => {
    received += chunk.toString('latin1');
    for (const listener of listeners) listener();
  });
  socket.on('error', () => {});
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
  const waitFor = (text: string, timeoutMs = 5000) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (!received.includes(text)) return;
        clearTimeout(timer);
        listeners.delete(check);
        resolve();
      };
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`Timed out waiting for ${JSON.stringify(text)}`));
      }, timeoutMs);
      listeners.add(check);
      check();
    });
  socket.write(
    [
      'GET /socket HTTP/1.1',
      'Host: api.github.com',
      'Connection: Upgrade',
      'Upgrade: websocket',
      `Sec-WebSocket-Key: ${websocketKey}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n')
  );
  return { socket, closed, waitFor, received: () => received };
}

async function withTimeout(promise: Promise<void>, timeoutMs: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe('openWebSocketAtAddress upstream TLS policy', () => {
  it('rejects a TLS 1.2 upstream that offers only non-AEAD ciphers', async () => {
    let upgradeReached = false;
    const upstream = createHttpsServer(
      {
        key: material.privateKey,
        cert: material.certificate,
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        ciphers: 'ECDHE-ECDSA-AES256-SHA384',
      },
      (_request, response) => response.writeHead(500).end()
    );
    const upstreamSockets = trackSockets(upstream);
    upstream.on('upgrade', (_request, socket) => {
      upgradeReached = true;
      socket.destroy();
    });
    const upstreamPort = await listen(upstream);

    let failureCount = 0;
    const proxy = await startProxy(upstreamPort, () => {
      failureCount += 1;
    });
    const client = connectClient(proxy.port);
    try {
      await withTimeout(client.closed, 5000, 'client socket did not close');
      expect(client.received()).not.toContain('101 Switching Protocols');
      expect(failureCount).toBe(1);
      expect(upgradeReached).toBe(false);
    } finally {
      client.socket.destroy();
      await proxy.close();
      await closeServer(upstream, upstreamSockets);
    }
  });

  it('completes a TLS 1.2 ECDHE+AEAD WebSocket upgrade and forwards both directions', async () => {
    let upstreamData = '';
    const upstream = createHttpsServer(
      {
        key: material.privateKey,
        cert: material.certificate,
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        ciphers: 'ECDHE-ECDSA-AES256-GCM-SHA384',
      },
      (_request, response) => response.writeHead(500).end()
    );
    const upstreamSockets = trackSockets(upstream);
    upstream.on('upgrade', (request, socket, _head) => {
      upstreamSockets.add(socket);
      socket.once('close', () => upstreamSockets.delete(socket));
      const key = String(request.headers['sec-websocket-key']);
      const accept = createHash('sha1')
        .update(key + websocketGuid)
        .digest('base64');
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Connection: Upgrade',
          'Upgrade: websocket',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          '',
        ].join('\r\n')
      );
      socket.on('data', chunk => {
        upstreamData += chunk.toString('latin1');
        socket.write(chunk);
      });
    });
    const upstreamPort = await listen(upstream);

    let failureCount = 0;
    const proxy = await startProxy(upstreamPort, () => {
      failureCount += 1;
    });
    const client = connectClient(proxy.port);
    try {
      await client.waitFor('HTTP/1.1 101 Switching Protocols');
      const accept = createHash('sha1')
        .update(websocketKey + websocketGuid)
        .digest('base64');
      expect(client.received()).toContain(`sec-websocket-accept: ${accept}`);
      expect(failureCount).toBe(0);

      client.socket.write('client-to-upstream');
      await client.waitFor('client-to-upstream');
      expect(upstreamData).toContain('client-to-upstream');
      expect(failureCount).toBe(0);
    } finally {
      client.socket.destroy();
      await proxy.close();
      await closeServer(upstream, upstreamSockets);
    }
  });
});
