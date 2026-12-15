import { createServer, type IncomingMessage } from 'node:http';
import {
  AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES,
  type AwsStackProxyGrant,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { logGitSignRefusal } from './stack-link.js';
import { createSourceConnectionLimiter, defaultPerSourceLimit } from './source-limit.js';

/** A stalled signing body would hold its in-flight slot until the request deadline. */
const GIT_SIGN_BODY_READ_DEADLINE_MS = 15_000;

/** Bounds concurrent signing bodies so one sandbox cannot starve the stack's other endpoints. */
const GIT_SIGN_MAX_BODY_READS = 8;
const GIT_SIGN_MAX_BODY_READS_PER_SOURCE = 2;

type BodyRead =
  | { kind: 'bytes'; bytes: Uint8Array<ArrayBuffer> }
  | { kind: 'too_large' }
  | { kind: 'failed' };

/** Reads one bounded request body without decoding it. */
function readRequestBody(
  request: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal
): Promise<BodyRead> {
  return new Promise(resolve => {
    let buffer = new Uint8Array(Math.min(64 * 1024, maxBytes));
    let total = 0;
    let settled = false;
    const finish = (result: BodyRead) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      resolve(result);
    };
    const deadline = setTimeout(() => finish({ kind: 'failed' }), GIT_SIGN_BODY_READ_DEADLINE_MS);
    const abort = () => finish({ kind: 'failed' });
    const onData = (chunk: Buffer) => {
      if (total + chunk.byteLength > maxBytes) {
        // Stop reading; the connection closes after the 413 and the caller retries nothing.
        request.pause();
        finish({ kind: 'too_large' });
        return;
      }
      if (total + chunk.byteLength > buffer.byteLength) {
        const next = new Uint8Array(
          Math.min(maxBytes, Math.max(buffer.byteLength * 2, total + chunk.byteLength))
        );
        next.set(buffer.subarray(0, total));
        buffer = next;
      }
      buffer.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength), total);
      total += chunk.byteLength;
    };
    const onEnd = () =>
      finish({
        kind: 'bytes',
        bytes: total === buffer.byteLength ? buffer : buffer.slice(0, total),
      });
    const onError = () => finish({ kind: 'failed' });
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('error', onError);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** The bearer the sandbox presents: the runtime credential proxy handle it already holds. */
function bearerHandle(value: string | undefined): string | null {
  const match = value?.match(/^Bearer[ \t]+(\S{1,4096})$/i);
  return match?.[1] ?? null;
}

/**
 * Plain HTTP endpoints for sandbox VMs on AWS_STACK_PROXY_VM_PORT, reached before they trust the CA. The VM has no credential, so the source address selects its
 * grant. AWS source/destination checks stop a VM from using another VM's address.
 */
export function createVmEndpointServer(input: {
  lookup(source: string | undefined): AwsStackProxyGrant | undefined;
  certificateAuthority(): string;
  launch(grant: AwsStackProxyGrant, signal: AbortSignal): Promise<Response>;
  stopped(grant: AwsStackProxyGrant, signal: AbortSignal): Promise<void>;
  /** Signs one commit through the Worker link. The VM's grant and its bearer decide admission. */
  gitSign(
    grant: AwsStackProxyGrant,
    handle: string,
    commitBytes: Uint8Array<ArrayBuffer>,
    signal: AbortSignal
  ): Promise<Response>;
  /** The total for the listener. Defaults to 256. */
  maxConnections?: number;
  /** Per-source TCP cap enforced on acceptance, before headers are parsed. */
  maxConnectionsPerSource?: number;
}) {
  const maxConnections = input.maxConnections ?? 256;
  const sourceLimiter = createSourceConnectionLimiter(
    input.maxConnectionsPerSource ?? defaultPerSourceLimit(maxConnections, 16)
  );
  async function route(request: IncomingMessage, signal: AbortSignal): Promise<Response> {
    const path = request.url;
    if (path === '/ca.pem' && request.method === 'GET')
      return new Response(input.certificateAuthority(), {
        headers: { 'content-type': 'application/x-pem-file' },
      });
    if (path === '/git-sign') return gitSign(request, signal);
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

  /** Concurrent signing handlers are bounded per source and process-wide. */
  const bodyReads = new Map<string, number>();
  let bodyReadsInFlight = 0;
  function takeBodyRead(source: string): (() => void) | null {
    const active = bodyReads.get(source) ?? 0;
    if (
      active >= GIT_SIGN_MAX_BODY_READS_PER_SOURCE ||
      bodyReadsInFlight >= GIT_SIGN_MAX_BODY_READS
    )
      return null;
    bodyReads.set(source, active + 1);
    bodyReadsInFlight += 1;
    return () => {
      bodyReadsInFlight -= 1;
      const remaining = (bodyReads.get(source) ?? 1) - 1;
      if (remaining === 0) bodyReads.delete(source);
      else bodyReads.set(source, remaining);
    };
  }

  /**
   * The sandbox posts one raw commit object here with the runtime handle it already holds for the
   * facade. The proxy only forwards it over the authenticated link; the Worker decides admission
   * and the private key never leaves the token service.
   */
  async function gitSign(request: IncomingMessage, signal: AbortSignal): Promise<Response> {
    if (request.method !== 'POST') {
      logGitSignRefusal('method_not_allowed');
      return new Response(null, { status: 405 });
    }
    const grant = input.lookup(request.socket.remoteAddress);
    if (!grant) {
      logGitSignRefusal('grant_missing');
      return new Response(null, { status: 403 });
    }
    const handle = bearerHandle(request.headers.authorization);
    if (handle === null) {
      logGitSignRefusal('bearer_missing');
      return new Response(null, { status: 401 });
    }
    const declared = request.headers['content-length'];
    if (declared !== undefined) {
      if (
        !/^[0-9]+$/.test(declared) ||
        Number(declared) > AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES
      ) {
        logGitSignRefusal('declared_too_large');
        return new Response(null, { status: 413 });
      }
    }
    const release = takeBodyRead(grant.address);
    if (release === null) {
      logGitSignRefusal('in_flight_limit');
      return new Response(null, { status: 429 });
    }
    try {
      const read = await readRequestBody(
        request,
        AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES,
        signal
      );
      if (read.kind === 'too_large') {
        logGitSignRefusal('body_too_large');
        return new Response(null, { status: 413 });
      }
      if (read.kind === 'failed' || read.bytes.byteLength === 0) {
        logGitSignRefusal('body_unreadable');
        return new Response(null, { status: 400 });
      }
      return await input.gitSign(grant, handle, read.bytes, signal);
    } finally {
      release();
    }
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
  server.on('connection', socket => {
    sourceLimiter.admit(socket);
  });
  server.maxConnections = maxConnections;
  server.maxRequestsPerSocket = 1;
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('connect', (_request, socket) => socket.destroy());
  server.on('upgrade', (_request, socket) => socket.destroy());
  return server;
}
