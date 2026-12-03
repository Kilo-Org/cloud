import { createServer, type IncomingMessage } from 'node:http';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';

/**
 * Plain HTTP endpoints for sandbox VMs on AWS_STACK_PROXY_VM_PORT, reached before they trust the CA. The VM has no credential, so the source address selects its
 * grant. AWS source/destination checks stop a VM from using another VM's address.
 */
export function createVmEndpointServer(input: {
  lookup(source: string | undefined): AwsStackProxyGrant | undefined;
  certificateAuthority(): string;
  launch(grant: AwsStackProxyGrant, signal: AbortSignal): Promise<Response>;
  stopped(grant: AwsStackProxyGrant, signal: AbortSignal): Promise<void>;
}) {
  function route(request: IncomingMessage, signal: AbortSignal): Promise<Response> | Response {
    const path = request.url;
    if (path === '/ca.pem' && request.method === 'GET')
      return new Response(input.certificateAuthority(), {
        headers: { 'content-type': 'application/x-pem-file' },
      });
    if (path !== '/launch' && path !== '/stopped') return new Response(null, { status: 404 });
    const grant = input.lookup(request.socket.remoteAddress);
    if (!grant) return new Response(null, { status: 403 });
    if (path === '/launch' && request.method === 'GET') return input.launch(grant, signal);
    const bodyless =
      (request.headers['content-length'] ?? '0') === '0' && !request.headers['transfer-encoding'];
    if (path === '/stopped' && request.method === 'POST' && bodyless)
      return input.stopped(grant, signal).then(() => new Response(null, { status: 204 }));
    return new Response(null, { status: 405 });
  }

  const server = createServer({ maxHeaderSize: 8_192 }, (request, response) => {
    response.shouldKeepAlive = false;
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    void (async () => {
      const result = await route(request, controller.signal);
      const body = result.body ? Buffer.from(await result.arrayBuffer()) : undefined;
      response.writeHead(result.status, {
        Connection: 'close',
        'Cache-Control': 'no-store',
        ...Object.fromEntries(result.headers),
      });
      response.end(body);
    })().catch(() => {
      if (!response.headersSent) response.writeHead(503, { Connection: 'close' }).end();
      else response.destroy();
    });
  });
  server.maxConnections = 256;
  server.maxRequestsPerSocket = 1;
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('connect', (_request, socket) => socket.destroy());
  server.on('upgrade', (_request, socket) => socket.destroy());
  return server;
}
