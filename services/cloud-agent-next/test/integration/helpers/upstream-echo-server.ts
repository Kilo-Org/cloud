import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

let server: Server | undefined;

type GlobalSetupProject = { provide: (key: string, value: unknown) => void };

/**
 * Runs in Node, not in the Workers runtime: a real receiving server for the one check that
 * needs wire framing. A `fetch` mock sees the outgoing Request object, not its framing.
 */
export async function setup(project: GlobalSetupProject) {
  const listening = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk as Buffer));
    request.on('end', () => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          transferEncoding: request.headers['transfer-encoding'] ?? null,
          contentLength: request.headers['content-length'] ?? null,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      );
    });
  });
  await new Promise<void>(resolve => listening.listen(0, '127.0.0.1', () => resolve()));
  server = listening;
  const { port } = listening.address() as AddressInfo;
  project.provide('scmUpstreamEchoUrl', `http://127.0.0.1:${port}`);
}

export async function teardown() {
  const listening = server;
  server = undefined;
  if (listening) await new Promise<void>(resolve => listening.close(() => resolve()));
}
