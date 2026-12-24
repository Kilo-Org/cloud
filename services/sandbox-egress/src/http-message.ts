import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { cleanEgressHeaders } from '@kilocode/worker-utils/egress-http';

function headersOf(request: IncomingMessage) {
  const headers = new Headers();
  for (let i = 0; i < request.rawHeaders.length; i += 2)
    headers.append(request.rawHeaders[i], request.rawHeaders[i + 1]);
  return cleanEgressHeaders(headers);
}
export function sendHttpResponse(
  response: Response,
  outgoing: ServerResponse,
  signal: AbortSignal
) {
  const headers = cleanEgressHeaders(response.headers);
  if (!outgoing.shouldKeepAlive) headers.set('connection', 'close');
  const rawHeaders: string[] = [];
  for (const [key, value] of headers) if (key !== 'set-cookie') rawHeaders.push(key, value);
  for (const value of headers.getSetCookie()) rawHeaders.push('set-cookie', value);
  outgoing.writeHead(response.status, rawHeaders);
  if (!response.body) {
    outgoing.end();
    return;
  }
  const body = Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>, { signal });
  body.once('error', () => outgoing.destroy());
  outgoing.once('close', () => body.destroy());
  body.pipe(outgoing);
}

const forbiddenMethods = new Set(['TRACE', 'TRACK', 'CONNECT']);
const UNREAD_SOCKET_CLOSE_GRACE_MS = 2_000;
const UNREAD_SOCKET_MAX_DRAIN_BYTES = 256 * 1024;
const incomingMessageBodies = new WeakSet<ReadableStream<Uint8Array>>();

export function markIncomingMessageBody(body: ReadableStream<Uint8Array> | null): void {
  if (body !== null) incomingMessageBodies.add(body);
}

export function isIncomingMessageBody(body: ReadableStream<Uint8Array> | null): boolean {
  return body !== null && incomingMessageBodies.has(body);
}

/**
 * Gracefully half-closes a client socket that still has unread request body bytes after the
 * response finishes flushing, so the peer can finish reading an early error response without a TCP
 * RST, while bounding both how many unread bytes are drained and how long the socket can stay open.
 */
export function closeAfterResponseWithUnreadBody(
  request: IncomingMessage,
  response: ServerResponse
): void {
  response.shouldKeepAlive = false;
  const socket = request.socket;
  if (!socket || socket.destroyed) return;

  // Node's internal `onResponseFinish` invokes `socket.destroySoon()` before our `finish`
  // listener runs, destroying the socket immediately on write finish without waiting for peer
  // EOF. Half-close cleanly here and let the bounded grace window below destroy the socket.
  socket.destroySoon = () => {
    if (!socket.destroyed && !socket.writableEnded) socket.end();
  };

  let drained = 0;
  let drainExceeded = false;
  let responseFinished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let cleanedUp = false;

  const armPostFinishGrace = () => {
    if (cleanedUp || timer !== undefined) return;
    timer = setTimeout(forceDestroy, UNREAD_SOCKET_CLOSE_GRACE_MS);
    timer.unref?.();
  };

  const armBackpressureStallTimer = () => {
    if (cleanedUp || stallTimer !== undefined) return;
    // Only destroy a pre-finish connection if outbound writes stop making progress for 15 s.
    let lastBytesWritten = socket.bytesWritten;
    const checkProgress = () => {
      stallTimer = undefined;
      if (cleanedUp || responseFinished || socket.destroyed) return;
      if (socket.bytesWritten > lastBytesWritten) {
        lastBytesWritten = socket.bytesWritten;
        stallTimer = setTimeout(checkProgress, 15_000);
        stallTimer.unref?.();
        return;
      }
      forceDestroy();
    };
    stallTimer = setTimeout(checkProgress, 15_000);
    stallTimer.unref?.();
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearTimeout(timer);
    clearTimeout(stallTimer);
    socket.removeListener('data', onData);
    socket.removeListener('end', onPeerEnd);
    socket.removeListener('finish', forceDestroy);
    socket.removeListener('close', cleanup);
    response.removeListener('finish', onResponseFinish);
  };

  const forceDestroy = () => {
    cleanup();
    if (!socket.destroyed) socket.destroy();
  };

  const destroyWhenFlushed = () => {
    if (socket.writableFinished) {
      forceDestroy();
    } else {
      socket.once('finish', forceDestroy);
      if (!socket.writableEnded && !socket.destroyed) socket.end();
    }
  };

  const onPeerEnd = () => {
    if (!responseFinished) return;
    destroyWhenFlushed();
  };

  const onData = (chunk: Buffer | string) => {
    drained += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
    if (drained > UNREAD_SOCKET_MAX_DRAIN_BYTES) {
      drainExceeded = true;
      // Stop reading unread upload bytes into userland without immediately RSTing the socket; let
      // the bounded grace window finish delivering the response before destroying the socket.
      socket.pause();
      if (!responseFinished) armBackpressureStallTimer();
    }
  };

  const onResponseFinish = () => {
    if (cleanedUp || socket.destroyed) return;
    responseFinished = true;
    clearTimeout(stallTimer);
    armPostFinishGrace();
    if (socket.readableEnded) {
      destroyWhenFlushed();
      return;
    }
    if (!socket.writableEnded) socket.end();
    if (!drainExceeded) socket.resume();
  };

  // Drain bounded unread upload bytes while the response streams so backpressured clients do not
  // deadlock, but defer socket teardown and the 2 s post-finish grace timer until `response` ends.
  socket.once('close', cleanup);
  socket.on('data', onData);
  socket.once('end', onPeerEnd);
  response.once('finish', onResponseFinish);
  socket.resume();
}

/** Forward origin-form requests without hop-by-hop headers. */
export function incomingRequest(request: IncomingMessage, target: URL, signal: AbortSignal) {
  if (request.method && forbiddenMethods.has(request.method.toUpperCase())) return null;
  const hasBody =
    request.headers['transfer-encoding'] !== undefined ||
    Number(request.headers['content-length']) > 0;
  if (hasBody && (request.method === 'GET' || request.method === 'HEAD')) return null;
  try {
    const headers = headersOf(request);
    if (!hasBody) headers.delete('content-length');
    const options: RequestInit & { duplex: 'half' } = {
      method: request.method,
      headers,
      redirect: 'manual',
      signal,
      duplex: 'half',
      ...(hasBody ? { body: Readable.toWeb(request) as ReadableStream<Uint8Array> } : {}),
    };
    const outgoing = new Request(target, options);
    markIncomingMessageBody(outgoing.body);
    return outgoing;
  } catch {
    return null;
  }
}
