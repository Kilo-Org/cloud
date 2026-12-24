import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import { request as httpRequest, type ClientRequest } from 'node:http';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { EgressTransportError, isPublicAddress } from './destination.js';
import { isIncomingMessageBody } from './http-message.js';

export type HttpsRequestFactory = (options: HttpsRequestOptions) => ClientRequest;

// Public sandbox egress reaches arbitrary third-party hosts that may still speak TLS 1.2.
// Prefer TLS 1.3 + CNSA 2.0/1.0 hybrid curves first, and restrict any TLS 1.2 fallback to ECDHE+AEAD only (NSA CSA REQ-2.8).
export const publicEgressTls = {
  minVersion: 'TLSv1.2',
  ecdhCurve: 'SecP384r1MLKEM1024:secp384r1:X25519MLKEM768:X25519:prime256v1',
  ciphers:
    'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256',
} as const;

export type PublicResolver = (hostname: string, signal: AbortSignal) => Promise<readonly string[]>;

/** Connect to a checked address while verifying TLS against the original hostname. Never follows redirects. */
export function fetchAtAddress(
  request: Request,
  address: string,
  createRequest: HttpsRequestFactory = httpsRequest
): Promise<Response> {
  return requestAtAddress(request, address, 'https:', createRequest);
}

export function fetchHttpAtAddress(
  request: Request,
  address: string,
  createRequest: HttpsRequestFactory = httpRequest
): Promise<Response> {
  return requestAtAddress(request, address, 'http:', createRequest);
}

function requestAtAddress(
  request: Request,
  address: string,
  protocol: 'https:' | 'http:',
  createRequest: HttpsRequestFactory
): Promise<Response> {
  const url = new URL(request.url);
  if (
    url.protocol !== protocol ||
    url.port ||
    url.username ||
    url.password ||
    !isPublicAddress(address)
  )
    return Promise.reject(new EgressTransportError('destination_denied'));
  return new Promise((resolve, reject) => {
    const headers = Object.fromEntries(request.headers);
    headers.host = url.host;
    delete headers['transfer-encoding'];
    if (!request.body) delete headers['content-length'];
    else if (headers['content-length'] === undefined) headers['transfer-encoding'] = 'chunked';
    let upstream: ClientRequest;
    try {
      upstream = createRequest({
        hostname: address,
        port: protocol === 'https:' ? 443 : 80,
        path: url.pathname + url.search,
        method: request.method,
        headers,
        agent: false,
        signal: request.signal,
        maxHeaderSize: 32_768,
        ...(protocol === 'https:' && { servername: url.hostname, ...publicEgressTls }),
      });
    } catch {
      reject(new EgressTransportError('connection_failed'));
      return;
    }
    upstream.once('upgrade', (_response, socket) => {
      clearTimeout(headerDeadline);
      socket.destroy();
      reject(new EgressTransportError('connection_failed'));
    });
    const headerDeadline = setTimeout(() => upstream.destroy(new Error('header deadline')), 15_000);
    upstream.setTimeout(120_000, () => upstream.destroy(new Error('idle deadline')));
    let requestBody: Readable | undefined;
    let bodyErrorIgnored = false;
    const preserveCallerBody = isIncomingMessageBody(request.body);
    const onBodyError = () => upstream.destroy(new Error('request body failed'));
    const ignoreBodyError = () => {};
    // For IncomingMessage-backed streams, unpipe and pause instead of destroying so cancelling the
    // stream never tears down the client socket before an error response flushes. Non-socket
    // streams (such as buffered stack-link uploads) are destroyed immediately so their buffers and
    // slots are released as soon as the upstream closes or refuses early.
    const stopRequestBody = () => {
      if (!requestBody) return;
      if (!bodyErrorIgnored) {
        bodyErrorIgnored = true;
        requestBody.on('error', ignoreBodyError);
      }
      requestBody.removeListener('error', onBodyError);
      requestBody.unpipe(upstream);
      if (preserveCallerBody) {
        if (!requestBody.readableEnded) requestBody.pause();
      } else if (!requestBody.destroyed) {
        requestBody.destroy();
      }
    };
    upstream.once('error', () => {
      clearTimeout(headerDeadline);
      stopRequestBody();
      reject(new EgressTransportError('connection_failed'));
    });
    upstream.once('response', incoming => {
      clearTimeout(headerDeadline);
      try {
        const status = incoming.statusCode ?? 502;
        const abortIncompleteUpload =
          status >= 400 && requestBody !== undefined && !upstream.writableFinished;
        if (abortIncompleteUpload) stopRequestBody();
        const responseHeaders = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2)
          responseHeaders.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
        const body =
          request.method === 'HEAD' || [204, 205, 304].includes(status)
            ? null
            : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
        if (body === null) incoming.resume();
        if (abortIncompleteUpload) {
          const destroyUpstream = () => {
            incoming.removeListener('end', destroyUpstream);
            incoming.removeListener('close', destroyUpstream);
            incoming.removeListener('error', destroyUpstream);
            upstream.on('error', () => undefined);
            if (!upstream.destroyed) upstream.destroy();
          };
          if (body === null || incoming.readableEnded || incoming.destroyed) {
            destroyUpstream();
          } else {
            incoming.once('end', destroyUpstream);
            incoming.once('close', destroyUpstream);
            incoming.once('error', destroyUpstream);
          }
        }
        resolve(new Response(body, { status, headers: responseHeaders }));
      } catch {
        incoming.destroy();
        upstream.destroy();
        reject(new EgressTransportError('connection_failed'));
      }
    });
    if (request.body) {
      requestBody = Readable.fromWeb(request.body as NodeReadableStream<Uint8Array>);
      requestBody.once('error', onBodyError);
      upstream.once('close', stopRequestBody);
      requestBody.pipe(upstream);
    } else upstream.end();
  });
}

/** Every request gets a fresh checked resolution and a socket pinned to that result. */
export function publicHttpsFetch(resolve: PublicResolver) {
  return async (request: Request): Promise<Response> => {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    const addresses = await resolve(new URL(request.url).hostname, signal);
    if (!addresses.length || addresses.some(address => !isPublicAddress(address)))
      throw new EgressTransportError('destination_denied');
    return fetchAtAddress(request, addresses[0]);
  };
}
