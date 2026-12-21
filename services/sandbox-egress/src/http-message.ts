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
    return new Request(target, options);
  } catch {
    return null;
  }
}
