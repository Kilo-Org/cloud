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
import {
  Agent as HttpsAgent,
  request as httpsRequest,
  type RequestOptions as HttpsRequestOptions,
} from 'node:https';
import { isIP, type LookupFunction, type Socket } from 'node:net';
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

/** Bounded, short-lived cache of verified public DNS answers. */
const DNS_CACHE_MAX_ENTRIES = 512;
const DNS_CACHE_TTL_MS = 30_000;
/** Cap on reusable idle c-ares resolvers. */
const MAX_IDLE_RESOLVERS = 16;
/** Bounded keep-alive HTTPS agent pool for pinned upstream connections. */
const UPSTREAM_AGENT_POOL_MAX_ENTRIES = 64;
const UPSTREAM_AGENT_TTL_MS = 5 * 60 * 1000;
const UPSTREAM_AGENT_MAX_FREE_SOCKETS = 4;
const UPSTREAM_AGENT_IDLE_TIMEOUT_MS = 60_000;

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

const idleResolvers: Resolver[] = [];

function acquireResolver(): Resolver {
  return (
    idleResolvers.pop() ?? new Resolver({ timeout: DNS_QUERY_TIMEOUT_MS, tries: DNS_QUERY_TRIES })
  );
}

function releaseResolver(resolver: Resolver): void {
  if (idleResolvers.length < MAX_IDLE_RESOLVERS) idleResolvers.push(resolver);
}

/**
 * Resolves A and AAAA records with c-ares, skipping `/etc/hosts` and cancelling
 * immediately on `signal` abort so a slow attacker DNS server cannot tie up
 * libuv threads. Idle resolvers are reused; a cancelled resolver is discarded
 * so cancelling one host never interferes with another.
 */
async function resolveWithSystemResolver(hostname: string, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted();
  const resolver = acquireResolver();
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    resolver.cancel();
  };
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
    if (!cancelled && !signal.aborted) releaseResolver(resolver);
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

type DnsCacheEntry = { addresses: string[]; expiresAt: number };

type InflightDnsLookup = {
  promise: Promise<string[] | null>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
};

type DnsCacheState = {
  epoch: number;
  entries: Map<string, DnsCacheEntry>;
  inflight: Map<string, InflightDnsLookup>;
};

function createDnsCacheState(epoch: number): DnsCacheState {
  return { epoch, entries: new Map(), inflight: new Map() };
}

let dnsCacheEpoch = 0;
const defaultDnsCache = createDnsCacheState(dnsCacheEpoch);
const dnsCachesByResolver = new WeakMap<ResolveHostAddresses, DnsCacheState>();

function dnsCacheStateFor(resolveHostAddresses: ResolveHostAddresses): DnsCacheState {
  let state: DnsCacheState;
  if (resolveHostAddresses === resolveWithSystemResolver) {
    state = defaultDnsCache;
  } else {
    const existing = dnsCachesByResolver.get(resolveHostAddresses);
    if (existing) {
      state = existing;
    } else {
      state = createDnsCacheState(dnsCacheEpoch);
      dnsCachesByResolver.set(resolveHostAddresses, state);
    }
  }
  if (state.epoch !== dnsCacheEpoch) {
    state.entries.clear();
    state.inflight.clear();
    state.epoch = dnsCacheEpoch;
  }
  return state;
}

function storeDnsCacheEntry(
  state: DnsCacheState,
  hostname: string,
  addresses: readonly string[]
): void {
  state.entries.delete(hostname);
  if (state.entries.size >= DNS_CACHE_MAX_ENTRIES) {
    const oldest = state.entries.keys().next().value;
    if (oldest !== undefined) state.entries.delete(oldest);
  }
  state.entries.set(hostname, {
    addresses: [...addresses],
    expiresAt: Date.now() + DNS_CACHE_TTL_MS,
  });
}

/**
 * Resolves `hostname` through a bounded short-TTL cache with in-flight
 * coalescing. Cache hits revalidate every address and return defensive copies;
 * failures, empty answers, and non-public addresses are never cached.
 */
async function resolveHostnameCached(
  hostname: string,
  resolveHostAddresses: ResolveHostAddresses,
  signal: AbortSignal | undefined
): Promise<string[] | null> {
  signal?.throwIfAborted();
  const state = dnsCacheStateFor(resolveHostAddresses);
  const cached = state.entries.get(hostname);
  if (cached) {
    if (cached.expiresAt > Date.now() && cached.addresses.every(address => isPublicIp(address))) {
      state.entries.delete(hostname);
      state.entries.set(hostname, cached);
      return [...cached.addresses];
    }
    state.entries.delete(hostname);
  }

  let inflight = state.inflight.get(hostname);
  if (!inflight) {
    const controller = new AbortController();
    const epochAtStart = state.epoch;
    const lookup: InflightDnsLookup = {
      promise: Promise.resolve(null),
      controller,
      waiters: 0,
      settled: false,
    };
    const promise = resolveWithRetry(hostname, resolveHostAddresses, controller.signal).then(
      addresses => {
        lookup.settled = true;
        if (state.inflight.get(hostname) === lookup) state.inflight.delete(hostname);
        if (
          addresses &&
          addresses.length > 0 &&
          addresses.every(address => isPublicIp(address)) &&
          state.epoch === epochAtStart &&
          state.epoch === dnsCacheEpoch
        ) {
          storeDnsCacheEntry(state, hostname, addresses);
        }
        return addresses;
      },
      error => {
        lookup.settled = true;
        if (state.inflight.get(hostname) === lookup) state.inflight.delete(hostname);
        throw error;
      }
    );
    // A lookup cancelled after every waiter left must not become an unhandled rejection.
    void promise.catch(() => undefined);
    lookup.promise = promise;
    state.inflight.set(hostname, lookup);
    inflight = lookup;
  }

  const entry = inflight;
  entry.waiters += 1;
  try {
    return signal ? await untilAborted(entry.promise, signal) : await entry.promise;
  } finally {
    entry.waiters -= 1;
    if (entry.waiters === 0 && !entry.settled) {
      if (state.inflight.get(hostname) === entry) state.inflight.delete(hostname);
      entry.controller.abort(
        signal?.aborted ? signal.reason : new Error(`DNS lookup for ${hostname} was abandoned`)
      );
    }
  }
}

/**
 * Clears cached DNS answers, bumps the cache epoch so in-flight lookups cannot
 * repopulate it, and discards idle c-ares resolvers.
 */
export function clearUpstreamDnsCache(): void {
  dnsCacheEpoch += 1;
  defaultDnsCache.epoch = dnsCacheEpoch;
  defaultDnsCache.entries.clear();
  defaultDnsCache.inflight.clear();
  idleResolvers.length = 0;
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

  const addresses = await resolveHostnameCached(hostname, resolveHostAddresses, signal);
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

function destroyIdleSocket(this: Socket): void {
  this.destroy();
}

/** Applies the idle timeout only while a socket sits in the free list. */
class UpstreamHttpsAgent extends HttpsAgent {
  override keepSocketAlive(socket: Socket): boolean {
    // Node returns whether the socket may be kept alive; @types/node still
    // declares the hook as returning void.
    const keepAlive = (super.keepSocketAlive(socket) as unknown) !== false;
    if (keepAlive) {
      // setTimeout only emits 'timeout'; destroy the socket ourselves. Replace
      // any prior listener so reuses never accumulate handlers.
      socket.removeListener('timeout', destroyIdleSocket);
      socket.once('timeout', destroyIdleSocket);
      socket.setTimeout(UPSTREAM_AGENT_IDLE_TIMEOUT_MS);
    }
    return keepAlive;
  }

  override reuseSocket(socket: Socket, request: ClientRequest): void {
    super.reuseSocket(socket, request);
    // Active requests and streaming responses must not be timed out by the pool.
    socket.removeListener('timeout', destroyIdleSocket);
    socket.setTimeout(0);
  }
}

type UpstreamAgentPoolEntry = { agent: HttpsAgent; lastUsedAt: number };

const upstreamAgentPool = new Map<string, UpstreamAgentPoolEntry>();

function drainUpstreamAgent(agent: HttpsAgent): void {
  // Stop returning sockets to the free list, but never abort in-flight requests.
  agent.maxFreeSockets = 0;
  const freeSockets = agent.freeSockets as Record<string, Array<{ destroy: () => void }>>;
  for (const sockets of Object.values(freeSockets)) {
    for (const socket of sockets) socket.destroy();
  }
}

function purgeExpiredUpstreamAgents(now: number): void {
  for (const [key, entry] of upstreamAgentPool) {
    if (now - entry.lastUsedAt >= UPSTREAM_AGENT_TTL_MS) {
      upstreamAgentPool.delete(key);
      drainUpstreamAgent(entry.agent);
    }
  }
}

function agentPoolKey(
  url: URL,
  servername: string | undefined,
  addresses: readonly string[]
): string {
  const host = `${url.hostname}:${url.port || '443'}`;
  const addressSet = [...new Set(addresses)].sort().join(',');
  return `${url.protocol}//${host}|${servername ?? ''}|${addressSet}`;
}

function getUpstreamAgent(key: string): HttpsAgent {
  const now = Date.now();
  purgeExpiredUpstreamAgents(now);
  const existing = upstreamAgentPool.get(key);
  if (existing) {
    upstreamAgentPool.delete(key);
    existing.lastUsedAt = now;
    upstreamAgentPool.set(key, existing);
    return existing.agent;
  }
  while (upstreamAgentPool.size >= UPSTREAM_AGENT_POOL_MAX_ENTRIES) {
    const oldestKey = upstreamAgentPool.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = upstreamAgentPool.get(oldestKey);
    upstreamAgentPool.delete(oldestKey);
    if (oldest) drainUpstreamAgent(oldest.agent);
  }
  // Leave maxSockets unbounded: active relay streams must not queue behind each
  // other, matching the previous per-request agent behavior. Only idle sockets
  // are bounded (maxFreeSockets and the idle timeout above).
  const agent = new UpstreamHttpsAgent({
    keepAlive: true,
    maxFreeSockets: UPSTREAM_AGENT_MAX_FREE_SOCKETS,
    scheduling: 'lifo',
  });
  upstreamAgentPool.set(key, { agent, lastUsedAt: now });
  return agent;
}

/**
 * Clears the keep-alive agent pool. By default only idle sockets are drained;
 * pass `{ destroy: true }` to tear down active connections too.
 */
export function clearUpstreamAgentPool({ destroy = false }: { destroy?: boolean } = {}): void {
  for (const entry of upstreamAgentPool.values()) {
    if (destroy) entry.agent.destroy();
    else drainUpstreamAgent(entry.agent);
  }
  upstreamAgentPool.clear();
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
 * Dials `request.url` over `node:https` using a lookup pinned to
 * `request.addresses` so TCP connects only to a validated pinned IP while preserving TLS `servername` (SNI),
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
  // RFC 6066 forbids IP literals in TLS SNI; hostnames keep SNI and cert verification.
  const servername = isIP(rawHostname) === 0 ? normalizeUpstreamHostname(rawHostname) : undefined;
  const agent = getUpstreamAgent(agentPoolKey(request.url, servername, request.addresses));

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
      agent,
      lookup: createPinnedLookup(request.hostname, request.addresses),
      signal: request.signal,
      ...(servername !== undefined ? { servername } : {}),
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
      incoming.on('error', () => {});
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
      if (isNullBodyStatus) incoming.on('error', () => {});
      const body = isNullBodyStatus
        ? null
        : // Readable.toWeb returns the Node web ReadableStream, structurally identical to DOM ReadableStream.
          (Readable.toWeb(decodeResponseStream(incoming)) as unknown as ReadableStream<Uint8Array>);
      const response = new Response(body, { status, statusText, headers: responseHeaders });
      settled = true;
      if (isNullBodyStatus) {
        if (status === 205) {
          incoming.destroy();
          upstream.destroy();
        } else {
          incoming.resume();
        }
      }
      resolve(response);
    } catch (error) {
      incoming.on('error', () => {});
      incoming.destroy();
      upstream.destroy();
      fail(error);
    }
  });

  upstream.end(bodyBuffer);
  return promise;
}
