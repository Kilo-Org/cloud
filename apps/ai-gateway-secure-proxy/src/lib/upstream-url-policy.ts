/**
 * Relay-hop SSRF guard and DNS-pinned HTTPS dialer for `ai-gateway-secure-proxy`.
 *
 * Every relayed request validates the target URL, resolves DNS once, requires
 * every resolved IPv4/IPv6 address to be publicly routable, and dials one of
 * those pinned addresses directly while preserving TLS `servername` (SNI),
 * certificate hostname verification, and the HTTP `Host` header. Redirects are
 * never followed.
 */
import { Resolver } from 'node:dns/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { Readable, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  isIpAddress,
  isPublicIp,
  normalizeUpstreamHostname,
} from '@kilocode/ai-gateway-secure-proxy-contracts';

export type UpstreamUrlViolation =
  | 'invalid_url'
  | 'non_https'
  | 'non_public_host'
  | 'dns_lookup_failed'
  | 'non_public_address';

/**
 * Resolves `hostname` to all its IP addresses. It must stop as soon as `signal`
 * aborts; the policy stops waiting for it then either way.
 */
export type ResolveHostAddresses = (hostname: string, signal: AbortSignal) => Promise<string[]>;

export type UpstreamUrlDecision =
  | { allowed: true; url: URL; hostname: string; addresses: readonly string[] }
  | { allowed: false; violation: UpstreamUrlViolation };

export type PinnedUpstreamRequest = {
  url: URL;
  hostname: string;
  addresses: readonly string[];
  lookup: LookupFunction;
  method: 'POST';
  headers: Headers;
  body: string;
  signal: AbortSignal;
};

export type HttpsRequestFactory = (options: HttpsRequestOptions) => ClientRequest;

export type UpstreamTransport = (request: PinnedUpstreamRequest) => Promise<Response>;

/** c-ares waits this long for the first answer and doubles it for each retry. */
const DNS_QUERY_TIMEOUT_MS = 1_000;
const DNS_QUERY_TRIES = 2;
/** Caps one validation's resolution, including the retry below. */
const DNS_LOOKUP_DEADLINE_MS = 5_000;
const DNS_LOOKUP_ATTEMPTS = 2;
const DNS_RETRY_DELAY_MS = 100;
/** Definitive answers that a retry would only repeat. */
const DNS_NO_RECORDS_CODES: Readonly<Record<string, true>> = {
  ENOTFOUND: true,
  ENODATA: true,
};

export class UpstreamAddressUnverifiedError extends Error {
  readonly code = 'ERR_UPSTREAM_ADDRESS_UNVERIFIED';

  constructor(hostname: string, detail: string) {
    super(`The upstream host ${hostname} was not verified: ${detail}.`);
    this.name = 'UpstreamAddressUnverifiedError';
  }
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  const settled = Promise.withResolvers<T>();
  const onAbort = () => settled.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  promise
    .then(settled.resolve, settled.reject)
    .finally(() => signal.removeEventListener('abort', onAbort));
  return settled.promise;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

/**
 * Resolves A and AAAA records with c-ares, skipping `/etc/hosts` and cancelling
 * immediately on `signal` abort so a slow attacker DNS server cannot tie up
 * libuv threads.
 */
async function resolveWithSystemResolver(hostname: string, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: DNS_QUERY_TIMEOUT_MS, tries: DNS_QUERY_TRIES });
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const answers = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    signal.throwIfAborted();
    const addresses = answers.flatMap(answer =>
      answer.status === 'fulfilled' ? answer.value : []
    );
    if (addresses.length > 0) return addresses;
    const failures = answers.flatMap(answer =>
      answer.status === 'rejected' ? [answer.reason as unknown] : []
    );
    throw (
      failures.find(failure => !DNS_NO_RECORDS_CODES[errorCode(failure) ?? '']) ??
      failures[0] ??
      Object.assign(new Error(`no address records for ${hostname}`), { code: 'ENODATA' })
    );
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function resolveWithRetry(
  hostname: string,
  resolveHostAddresses: ResolveHostAddresses,
  signal: AbortSignal | undefined
): Promise<string[] | null> {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(DNS_LOOKUP_DEADLINE_MS);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (let attempt = 1; ; attempt += 1) {
    let retryable: boolean;
    try {
      const addresses = await untilAborted(
        Promise.resolve().then(() => resolveHostAddresses(hostname, combined)),
        combined
      );
      if (addresses.length > 0) return addresses;
      retryable = false;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (deadline.aborted) return null;
      retryable = !DNS_NO_RECORDS_CODES[errorCode(error) ?? ''];
    }
    if (!retryable || attempt >= DNS_LOOKUP_ATTEMPTS) return null;
    try {
      const retryDelay = Promise.withResolvers<void>();
      const timer = setTimeout(retryDelay.resolve, DNS_RETRY_DELAY_MS);
      try {
        await untilAborted(retryDelay.promise, combined);
      } finally {
        clearTimeout(timer);
      }
    } catch {
      if (signal?.aborted) throw signal.reason;
      return null;
    }
  }
}

/**
 * Validates `value` against the relay's HTTPS and public-address policy and
 * resolves its DNS records once. Rejects with `signal.reason` if `signal`
 * aborts during DNS resolution.
 */
export async function validateAndResolveUpstreamUrl(
  value: string,
  {
    resolveHostAddresses = resolveWithSystemResolver,
    signal,
  }: { resolveHostAddresses?: ResolveHostAddresses; signal?: AbortSignal } = {}
): Promise<UpstreamUrlDecision> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { allowed: false, violation: 'invalid_url' };
  }

  if (url.protocol !== 'https:') return { allowed: false, violation: 'non_https' };

  const hostname = normalizeUpstreamHostname(url.hostname);
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return { allowed: false, violation: 'non_public_host' };
  }

  if (isIpAddress(hostname)) {
    if (!isPublicIp(hostname)) return { allowed: false, violation: 'non_public_host' };
    const literal =
      hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    return { allowed: true, url, hostname: literal, addresses: [literal] };
  }

  const addresses = await resolveWithRetry(hostname, resolveHostAddresses, signal);
  if (!addresses) return { allowed: false, violation: 'dns_lookup_failed' };
  if (addresses.some(address => !isPublicIp(address))) {
    return { allowed: false, violation: 'non_public_address' };
  }

  return { allowed: true, url, hostname, addresses: [...addresses] };
}

function familyOf(address: string): 4 | 6 {
  return address.includes(':') ? 6 : 4;
}

function requestedFamily(family: number | string | undefined): 4 | 6 | null {
  if (family === 4 || family === 'IPv4') return 4;
  if (family === 6 || family === 'IPv6') return 6;
  return null;
}

/**
 * Returns a `net.LookupFunction` pinned strictly to `addresses` for
 * `expectedHostname`. It never performs a second DNS lookup and refuses any
 * mismatched hostname or non-public address.
 */
export function createPinnedLookup(
  expectedHostname: string,
  addresses: readonly string[]
): LookupFunction {
  const normalizedExpected = normalizeUpstreamHostname(expectedHostname);
  const pinned = [...addresses];
  if (pinned.length === 0) {
    throw new UpstreamAddressUnverifiedError(expectedHostname, 'no verified addresses');
  }
  const initialNonPublic = pinned.find(address => !isPublicIp(address));
  if (initialNonPublic !== undefined) {
    throw new UpstreamAddressUnverifiedError(
      expectedHostname,
      `${initialNonPublic} is not a public address`
    );
  }

  return (hostname, options, callback) => {
    if (normalizeUpstreamHostname(hostname) !== normalizedExpected) {
      callback(
        new UpstreamAddressUnverifiedError(hostname, 'hostname does not match pinned target'),
        ''
      );
      return;
    }
    const nonPublic = pinned.find(address => !isPublicIp(address));
    if (nonPublic !== undefined) {
      callback(
        new UpstreamAddressUnverifiedError(hostname, `${nonPublic} is not a public address`),
        ''
      );
      return;
    }
    const family = requestedFamily(options.family);
    const usable = family ? pinned.filter(address => familyOf(address) === family) : pinned;
    if (usable.length === 0) {
      callback(
        new UpstreamAddressUnverifiedError(hostname, `no verified IPv${family} address`),
        ''
      );
      return;
    }
    if (options.all === true) {
      callback(
        null,
        usable.map(address => ({ address, family: familyOf(address) }))
      );
      return;
    }
    const [address] = usable;
    callback(null, address, familyOf(address));
  };
}

function serializeRequestHeaders(
  headers: Headers,
  bodyByteLength: number,
  url: URL
): Record<string, string> {
  const serialized: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'content-length' || lower === 'transfer-encoding') return;
    serialized[key] = value;
  });
  serialized.host = url.host;
  serialized['content-length'] = String(bodyByteLength);
  return serialized;
}

function decodeResponseStream(incoming: IncomingMessage): Readable {
  const encoding = incoming.headers['content-encoding']?.toLowerCase().trim();
  if (!encoding || encoding === 'identity') return incoming;
  let decoder: Transform;
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    decoder = createGunzip();
  } else if (encoding === 'deflate') {
    decoder = createInflate();
  } else if (encoding === 'br') {
    decoder = createBrotliDecompress();
  } else {
    return incoming;
  }
  incoming.on('error', error => decoder.destroy(error));
  decoder.on('close', () => {
    if (!incoming.destroyed) incoming.destroy();
  });
  return incoming.pipe(decoder);
}

/**
 * Dials `request.url` over `node:https` using `request.lookup` so TCP connects
 * only to a validated pinned IP while preserving TLS `servername` (SNI),
 * certificate hostname verification, and the HTTP `Host` header. Never follows
 * redirects.
 */
export function pinnedHttpsRequest(
  request: PinnedUpstreamRequest,
  createHttpsRequest: HttpsRequestFactory = httpsRequest
): Promise<Response> {
  if (request.signal.aborted) {
    return Promise.reject(new TypeError('fetch failed', { cause: request.signal.reason }));
  }
  if (request.url.protocol !== 'https:') {
    return Promise.reject(
      new TypeError('fetch failed', {
        cause: new UpstreamAddressUnverifiedError(request.hostname, 'non-HTTPS protocol'),
      })
    );
  }
  if (request.addresses.length === 0 || request.addresses.some(address => !isPublicIp(address))) {
    return Promise.reject(
      new TypeError('fetch failed', {
        cause: new UpstreamAddressUnverifiedError(
          request.hostname,
          'addresses failed public IP verification'
        ),
      })
    );
  }

  const rawHostname =
    request.url.hostname.startsWith('[') && request.url.hostname.endsWith(']')
      ? request.url.hostname.slice(1, -1)
      : request.url.hostname;
  const bodyBuffer = Buffer.from(request.body, 'utf8');
  const headers = serializeRequestHeaders(request.headers, bodyBuffer.byteLength, request.url);
  const port = request.url.port ? Number(request.url.port) : 443;

  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  let settled = false;
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    reject(new TypeError('fetch failed', { cause: error }));
  };

  let upstream: ClientRequest;
  try {
    upstream = createHttpsRequest({
      protocol: 'https:',
      hostname: rawHostname,
      port,
      path: `${request.url.pathname}${request.url.search}`,
      method: request.method,
      headers,
      agent: false,
      lookup: request.lookup,
      signal: request.signal,
      // RFC 6066 forbids IP literals in TLS SNI; hostnames keep SNI and cert verification.
      ...(isIP(rawHostname) === 0 ? { servername: normalizeUpstreamHostname(rawHostname) } : {}),
    });
  } catch (error) {
    fail(error);
    return promise;
  }

  upstream.once('upgrade', (_response, socket) => {
    socket.destroy();
    fail(new Error('Upstream protocol upgrade is not allowed'));
  });

  upstream.on('error', error => {
    fail(error);
  });

  upstream.once('response', incoming => {
    if (settled) {
      incoming.destroy();
      return;
    }
    try {
      const responseHeaders = new Headers();
      for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
        const name = incoming.rawHeaders[index];
        const value = incoming.rawHeaders[index + 1];
        if (name !== undefined && value !== undefined) {
          responseHeaders.append(name, value);
        }
      }
      const status = incoming.statusCode ?? 502;
      const statusText = incoming.statusMessage ?? '';
      const isNullBodyStatus = status === 204 || status === 205 || status === 304;
      const body = isNullBodyStatus
        ? null
        : // Readable.toWeb returns the Node web ReadableStream, structurally identical to DOM ReadableStream.
          (Readable.toWeb(decodeResponseStream(incoming)) as unknown as ReadableStream<Uint8Array>);
      if (isNullBodyStatus) incoming.resume();
      const response = new Response(body, { status, statusText, headers: responseHeaders });
      settled = true;
      resolve(response);
    } catch (error) {
      incoming.destroy();
      upstream.destroy();
      fail(error);
    }
  });

  upstream.end(bodyBuffer);
  return promise;
}
