import type { ClientRequest } from 'node:http';
import { request, createServer } from 'node:https';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHostCertificates,
  createProxyAuthority,
  type HostTlsMaterial,
} from './host-certificates.js';
import { fetchAtAddress, type HttpsRequestFactory } from './https-transport.js';

let directory: string;
let certificates: Awaited<ReturnType<typeof createHostCertificates>>;
let material: HostTlsMaterial;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ec2-host-transport-'));
  certificates = await createHostCertificates(directory, await createProxyAuthority(directory));
  material = await certificates.certificate('api.github.com');
});
afterAll(async () => {
  await certificates?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe('actual pinned HTTPS transport', () => {
  it.each(['DELETE', 'OPTIONS'])('frames a streamed %s body on the wire', async method => {
    const server = createServer(
      { key: material.privateKey, cert: material.certificate },
      async (incoming, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(chunk);
        response.end(
          JSON.stringify({
            framing: incoming.headers['transfer-encoding'],
            body: Buffer.concat(chunks).toString(),
          })
        );
      }
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    try {
      const response = await fetchAtAddress(
        new Request('https://api.github.com/fixture', { method, body: 'fixture' }),
        '1.1.1.1',
        options =>
          request({
            ...options,
            hostname: '127.0.0.1',
            port: address.port,
            ca: certificates.authority,
          })
      );
      await expect(response.json()).resolves.toEqual({ framing: 'chunked', body: 'fixture' });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('rejects an invalid WHATWG status without throwing from its response callback', async () => {
    const server = createServer(
      { key: material.privateKey, cert: material.certificate },
      (_incoming, response) => {
        response.writeHead(600).end('nonstandard upstream status');
      }
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const factory: HttpsRequestFactory = options => {
      expect(options.hostname).toBe('1.1.1.1');
      expect(options.servername).toBe('api.github.com');
      return request({
        ...options,
        hostname: '127.0.0.1',
        port: address.port,
        ca: certificates.authority,
      });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(
        Promise.race([
          fetchAtAddress(new Request('https://api.github.com/fixture'), '1.1.1.1', factory),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('response conversion stalled')), 1000);
          }),
        ])
      ).rejects.toThrow('connection_failed');
    } finally {
      if (timer) clearTimeout(timer);
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('stops pulling an incomplete upload on an early error response before the response body ends', async () => {
    const finishResponse = Promise.withResolvers<void>();
    let serverChunks = 0;
    const server = createServer(
      { key: material.privateKey, cert: material.certificate },
      (incoming, response) => {
        incoming.on('data', () => {
          serverChunks += 1;
          if (serverChunks > 1) return;
          response.writeHead(413, { 'content-type': 'text/plain' });
          response.write('payload ');
          void finishResponse.promise.then(() => response.end('too large'));
        });
      }
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    let pulls = 0;
    let cancelled = false;
    const nextChunkGate = Promise.withResolvers<void>();
    const upload = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(new TextEncoder().encode('first-chunk'));
            return;
          }
          await nextChunkGate.promise;
          if (pulls > 10) {
            controller.close();
            return;
          }
          // Exceed Readable.fromWeb's 16 KiB highWaterMark so a paused reader stops pulling once
          // its internal buffer fills instead of draining the remaining upload stream.
          controller.enqueue(new Uint8Array(32 * 1024));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: upload,
      duplex: 'half',
    };
    const created: ClientRequest[] = [];
    try {
      const response = await fetchAtAddress(
        new Request('https://api.github.com/graphql', init),
        '1.1.1.1',
        options => {
          const req = request({
            ...options,
            hostname: '127.0.0.1',
            port: address.port,
            ca: certificates.authority,
          });
          created.push(req);
          return req;
        }
      );
      expect(response.status).toBe(413);
      // Before the 413 response body finishes or is consumed, pausing the upload must leave the
      // source uncancelled (so an IncomingMessage client socket is not torn down early) and must
      // stop forwarding additional upload chunks upstream.
      expect(cancelled).toBe(false);
      const pullsAtResponse = pulls;
      const serverChunksAtResponse = serverChunks;
      nextChunkGate.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      // At most one buffered read may settle after pause, and zero additional chunks reach upstream.
      expect(pulls).toBeLessThanOrEqual(pullsAtResponse + 1);
      expect(serverChunks).toBe(serverChunksAtResponse);

      finishResponse.resolve();
      await expect(response.text()).resolves.toBe('payload too large');
      expect(created[0]?.destroyed).toBe(true);
    } finally {
      nextChunkGate.resolve();
      finishResponse.resolve();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('keeps streaming an incomplete upload when the upstream flushes 200 headers early', async () => {
    const firstChunkSeen = Promise.withResolvers<void>();
    const server = createServer(
      { key: material.privateKey, cert: material.certificate },
      (incoming, response) => {
        const chunks: Buffer[] = [];
        incoming.once('data', () => {
          // Flush 200 response headers before the request body finishes arriving (full-duplex).
          response.writeHead(200, { 'content-type': 'text/plain' });
          response.flushHeaders();
          firstChunkSeen.resolve();
        });
        incoming.on('data', chunk => chunks.push(Buffer.from(chunk)));
        incoming.on('end', () => {
          response.end(`received:${Buffer.concat(chunks).toString()}`);
        });
      }
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const gate = Promise.withResolvers<void>();
    let step = 0;
    const upload = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (step === 0) {
          step = 1;
          controller.enqueue(new TextEncoder().encode('part-1-'));
          return;
        }
        if (step === 1) {
          step = 2;
          await gate.promise;
          controller.enqueue(new TextEncoder().encode('part-2'));
          return;
        }
        controller.close();
      },
    });
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      body: upload,
      duplex: 'half',
    };
    try {
      const response = await fetchAtAddress(
        new Request('https://api.github.com/stream', init),
        '1.1.1.1',
        options =>
          request({
            ...options,
            hostname: '127.0.0.1',
            port: address.port,
            ca: certificates.authority,
          })
      );
      await firstChunkSeen.promise;
      expect(response.status).toBe(200);
      gate.resolve();
      await expect(response.text()).resolves.toBe('received:part-1-part-2');
    } finally {
      gate.resolve();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
