import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import type { EgressRequest } from '../src/egress';
import { createEgressServer } from '../src/server';

async function start(
  handle: (request: EgressRequest) => Promise<Response>
): Promise<{ server: Server; base: string }> {
  const server = createEgressServer(handle);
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
      return Response.json({
        method: request.method,
        target: request.target,
        body: Buffer.concat(chunks).toString(),
      });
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
    const encoder = new TextEncoder();
    const { server, base } = await start(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('first'));
              void gate.promise.then(() => {
                controller.enqueue(encoder.encode('second'));
                controller.close();
              });
            },
          }),
          { status: 200 }
        )
    );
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
    const { server, base } = await start(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              await gate.promise;
              controller.enqueue(new TextEncoder().encode('late'));
              controller.close();
            },
          }),
          { status: 200 }
        )
    );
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
        await new Promise<Response>(resolve => {
          started.resolve();
          request.signal.addEventListener(
            'abort',
            () => {
              aborted.resolve();
              resolve(new Response(null, { status: 499 }));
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
});
