import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import {
  AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES,
  type AwsStackProxyGrant,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { sourceAddress } from './grants.js';
import { logGitSignRefusal } from './stack-link.js';

/** A stalled signing body would hold its in-flight slot until the request deadline. */
const GIT_SIGN_BODY_READ_DEADLINE_MS = 15_000;

/** Bounds concurrent signing bodies so one sandbox cannot starve the stack's other endpoints. */
const GIT_SIGN_MAX_BODY_READS = 8;
const GIT_SIGN_MAX_BODY_READS_PER_SOURCE = 2;

/**
 * Bounds concurrent VM endpoint handlers per source and in total, leaving capacity for other
 * sources. Well above sequential boot polling (1 req/s to /ca.pem and /launch) and a single
 * /stopped on shutdown.
 */
const VM_MAX_IN_FLIGHT = 32;
const VM_MAX_IN_FLIGHT_PER_SOURCE = 4;

/**
 * Per-source rate limits (token buckets): capacity is the allowed burst, one token refills per
 * interval. Sustained rates stay at or above legitimate polling (1 req/s) for /ca.pem and /launch.
 */
const CA_RATE_CAPACITY = 30;
const CA_RATE_REFILL_MS = 1_000;
const LAUNCH_RATE_CAPACITY = 20;
const LAUNCH_RATE_REFILL_MS = 1_000;
const STOPPED_RATE_CAPACITY = 5;
const STOPPED_RATE_REFILL_MS = 10_000;
const STOPPED_ATTEMPT_CAPACITY = 20;
const STOPPED_ATTEMPT_REFILL_MS = 10_000;
/** Bounds remembered rate-limit sources per endpoint so the maps cannot grow without bound. */
const MAX_RATE_SOURCES = 1024;

/** Bounds active TCP connections per source to a share of server.maxConnections. */
const MAX_CONNECTIONS_PER_SOURCE = 16;

/**
 * Consumed launches outlive any single grant (and proxy restarts) without growing without bound.
 * Entries for allocations still in the grant registry are never evicted.
 */
const MAX_CONSUMED_LAUNCHES = 1024;
const STOP_HEADER = 'x-kilo-stop-token';
const STOP_DOMAIN = 'stop-v1';
const STOP_PROOF_PATTERN = /^v1\.([A-Za-z0-9_-]{43})$/;

type ConsumedLaunch = { instanceId: string; allocationId: string };

function launchKey(instanceId: string, allocationId: string) {
  return `${instanceId}\0${allocationId}`;
}

function consumedFilename(instanceId: string, allocationId: string) {
  return `${createHash('sha256').update(launchKey(instanceId, allocationId)).digest('hex')}.json`;
}

function stopProofDigest(
  mac: Uint8Array,
  grant: Pick<AwsStackProxyGrant, 'instanceId' | 'allocationId'>
) {
  return createHmac('sha256', mac)
    .update(`${STOP_DOMAIN}\0`)
    .update(JSON.stringify([grant.instanceId, grant.allocationId]))
    .digest();
}

/** Derives the per-stack stop HMAC material from the stack CA key across restarts and replacement. */
export function deriveStopMac(caMaterial: string): Buffer {
  return createHmac('sha256', caMaterial).update('stop-key-v1').digest();
}

function mintStopProof(mac: Uint8Array, grant: AwsStackProxyGrant) {
  return `v1.${stopProofDigest(mac, grant).toString('base64url')}`;
}

function verifyStopProof(
  mac: Uint8Array,
  grant: AwsStackProxyGrant,
  value: string | string[] | undefined
): 'ok' | 'malformed' | 'invalid' | 'missing' {
  if (typeof value !== 'string') return value === undefined ? 'missing' : 'malformed';
  const match = STOP_PROOF_PATTERN.exec(value);
  if (!match) return 'malformed';
  const provided = Buffer.from(match[1], 'base64url');
  if (provided.byteLength !== 32) return 'malformed';
  return timingSafeEqual(provided, stopProofDigest(mac, grant)) ? 'ok' : 'invalid';
}

/** A bounded in-flight counter, keyed by source, with an idempotent release. */
function createInFlightLimiter(maxTotal: number, maxPerSource: number) {
  const perSource = new Map<string, number>();
  let inFlight = 0;
  return {
    take(source: string): (() => void) | null {
      const active = perSource.get(source) ?? 0;
      if (active >= maxPerSource || inFlight >= maxTotal) return null;
      perSource.set(source, active + 1);
      inFlight += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inFlight -= 1;
        const remaining = (perSource.get(source) ?? 1) - 1;
        if (remaining === 0) perSource.delete(source);
        else perSource.set(source, remaining);
      };
    },
  };
}

/** A bounded-memory per-source token bucket; returns seconds until the next token is available. */
function createRateLimiter(capacity: number, refillMs: number, now: () => number) {
  const buckets = new Map<string, { tokens: number; updatedAt: number }>();
  return {
    /** Returns null when a token was consumed, otherwise seconds until the next token. */
    take(source: string): number | null {
      const at = now();
      let bucket = buckets.get(source);
      if (!bucket) {
        if (buckets.size >= MAX_RATE_SOURCES) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
        bucket = { tokens: capacity, updatedAt: at };
        buckets.set(source, bucket);
      } else {
        // Refresh insertion order so eviction drops the least-recently-used source.
        buckets.delete(source);
        buckets.set(source, bucket);
      }
      const elapsed = Math.max(0, at - bucket.updatedAt);
      const refilled = Math.min(capacity, bucket.tokens + elapsed / refillMs);
      bucket.tokens = refilled;
      if (at > bucket.updatedAt) bucket.updatedAt = at;
      if (refilled >= 1) {
        bucket.tokens = refilled - 1;
        return null;
      }
      const retryAfterMs = (1 - refilled) * refillMs;
      return Math.max(1, Math.ceil(retryAfterMs / 1000));
    },
  };
}

function tooManyRequests(retryAfterSeconds: number): Response {
  return new Response(null, {
    status: 429,
    headers: { 'Retry-After': String(retryAfterSeconds) },
  });
}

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
  /** Clock for rate-limit refill; injectable for deterministic tests. Defaults to a monotonic clock. */
  now?: () => number;
  lookup(source: string | undefined): AwsStackProxyGrant | undefined;
  certificateAuthority(): string;
  launch(grant: AwsStackProxyGrant, signal: AbortSignal): Promise<Response>;
  stopped(grant: AwsStackProxyGrant, signal: AbortSignal): Promise<void>;
  /** Material for per-allocation HMAC stop proofs; stack-proxy derives it from the stack CA key. */
  stopMac: Uint8Array;
  /** Directory for consumed-launch markers that survive proxy restarts. */
  consumedLaunchDir?: string;
  /** Bounds remembered consumed allocations; injectable for tests. */
  maxConsumedLaunches?: number;
  /** Whether an allocation is still active in the grant registry and must not be evicted. */
  isAllocationActive?(instanceId: string, allocationId: string): boolean;
  /**
   * Durably records that this allocation's launch document was delivered. Resolves false when
   * another instance already recorded it. Without it, only the local markers guard delivery.
   */
  consumeLaunch?: (grant: AwsStackProxyGrant, signal: AbortSignal) => Promise<boolean>;
  /** Signs one commit through the Worker link. The VM's grant and its bearer decide admission. */
  gitSign(
    grant: AwsStackProxyGrant,
    handle: string,
    commitBytes: Uint8Array<ArrayBuffer>,
    signal: AbortSignal
  ): Promise<Response>;
}) {
  const now = input.now ?? (() => performance.now());
  const maxConsumedLaunches = input.maxConsumedLaunches ?? MAX_CONSUMED_LAUNCHES;
  const isAllocationActive = (instanceId: string, allocationId: string) =>
    input.isAllocationActive?.(instanceId, allocationId) ?? false;
  const consumeLaunch = input.consumeLaunch;
  const consumed = new Map<string, ConsumedLaunch>();
  const launchLocks = new Map<string, Promise<void>>();
  let consumedLoaded: Promise<void> | undefined;

  function loadedConsumed(): Promise<void> {
    if (consumedLoaded) return consumedLoaded;
    const loading = (async () => {
      const directory = input.consumedLaunchDir;
      if (!directory) return;
      let names: string[];
      try {
        names = await readdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const name of names) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(await readFile(join(directory, name), 'utf8'));
        } catch {
          throw new Error('Unreadable consumed launch marker');
        }
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          typeof (parsed as ConsumedLaunch).instanceId !== 'string' ||
          typeof (parsed as ConsumedLaunch).allocationId !== 'string'
        )
          throw new Error('Malformed consumed launch marker');
        const entry = parsed as ConsumedLaunch;
        if (consumedFilename(entry.instanceId, entry.allocationId) !== name)
          throw new Error('Mismatched consumed launch marker');
        consumed.set(launchKey(entry.instanceId, entry.allocationId), entry);
      }
    })();
    consumedLoaded = loading;
    void loading.catch(() => {
      if (consumedLoaded === loading) consumedLoaded = undefined;
    });
    return loading;
  }

  let rememberTail: Promise<void> = Promise.resolve();

  function rememberLaunch(entry: ConsumedLaunch, signal: AbortSignal): Promise<boolean> {
    const run = async () => {
      const key = launchKey(entry.instanceId, entry.allocationId);
      if (consumed.has(key)) return false;
      if (signal.aborted) return false;
      let evicted: [string, ConsumedLaunch] | undefined;
      if (consumed.size >= maxConsumedLaunches) {
        for (const [candidateKey, candidate] of consumed) {
          if (isAllocationActive(candidate.instanceId, candidate.allocationId)) continue;
          evicted = [candidateKey, candidate];
          break;
        }
        if (!evicted) throw new Error('Consumed launch capacity exhausted');
      }
      const directory = input.consumedLaunchDir;
      const path = directory
        ? join(directory, consumedFilename(entry.instanceId, entry.allocationId))
        : undefined;
      const temporary = path ? `${path}.tmp-${process.pid}` : undefined;
      if (directory && path && temporary) {
        try {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await writeFile(temporary, JSON.stringify(entry), { mode: 0o600 });
          if (signal.aborted) {
            await rm(temporary, { force: true }).catch(() => {});
            return false;
          }
          await rename(temporary, path);
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => {});
          throw error;
        }
        if (evicted) {
          const [evictedKey, evictedEntry] = evicted;
          consumed.delete(evictedKey);
          await rm(
            join(directory, consumedFilename(evictedEntry.instanceId, evictedEntry.allocationId)),
            { force: true }
          ).catch(() => {});
        }
      } else {
        if (signal.aborted) return false;
        if (evicted) consumed.delete(evicted[0]);
      }
      consumed.set(key, entry);
      return true;
    };
    const result = rememberTail.then(run, run);
    rememberTail = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  async function serializeLaunch<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = launchLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    launchLocks.set(key, chained);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (launchLocks.get(key) === chained) launchLocks.delete(key);
    }
  }
  /** Concurrent signing handlers are bounded per source and process-wide. */
  const bodyReads = createInFlightLimiter(
    GIT_SIGN_MAX_BODY_READS,
    GIT_SIGN_MAX_BODY_READS_PER_SOURCE
  );
  /** Concurrent VM endpoint handlers are bounded per source and process-wide. */
  const vmInFlight = createInFlightLimiter(VM_MAX_IN_FLIGHT, VM_MAX_IN_FLIGHT_PER_SOURCE);
  const caRate = createRateLimiter(CA_RATE_CAPACITY, CA_RATE_REFILL_MS, now);
  const launchRate = createRateLimiter(LAUNCH_RATE_CAPACITY, LAUNCH_RATE_REFILL_MS, now);
  const stoppedRate = createRateLimiter(STOPPED_RATE_CAPACITY, STOPPED_RATE_REFILL_MS, now);
  const stoppedAttemptRate = createRateLimiter(
    STOPPED_ATTEMPT_CAPACITY,
    STOPPED_ATTEMPT_REFILL_MS,
    now
  );

  /** One per-source key for both IPv4 and IPv4-mapped IPv6 forms of the same address. */
  function sourceKey(request: IncomingMessage): string {
    const remote = request.socket.remoteAddress;
    return sourceAddress(remote) ?? remote ?? 'unknown';
  }

  async function route(request: IncomingMessage, signal: AbortSignal): Promise<Response> {
    const path = request.url;
    if (path === '/ca.pem' && request.method === 'GET') {
      const source = sourceKey(request);
      const release = vmInFlight.take(source);
      if (release === null) return tooManyRequests(1);
      try {
        const retryAfter = caRate.take(source);
        if (retryAfter !== null) return tooManyRequests(retryAfter);
        return new Response(input.certificateAuthority(), {
          headers: { 'content-type': 'application/x-pem-file' },
        });
      } finally {
        release();
      }
    }
    if (path === '/git-sign') return gitSign(request, signal);
    if (path !== '/launch' && path !== '/stopped') return new Response(null, { status: 404 });
    const grant = input.lookup(request.socket.remoteAddress);
    if (!grant) return new Response(null, { status: 403 });
    if (path === '/launch' && request.method === 'GET') {
      const source = sourceKey(request);
      const release = vmInFlight.take(source);
      if (release === null) return tooManyRequests(1);
      try {
        const retryAfter = launchRate.take(source);
        if (retryAfter !== null) return tooManyRequests(retryAfter);
        const key = launchKey(grant.instanceId, grant.allocationId);
        const consumedResponse = () => new Response(null, { status: 410 });
        return await serializeLaunch(key, async () => {
          await loadedConsumed();
          if (consumed.has(key)) return consumedResponse();
          if (signal.aborted) return new Response(null, { status: 503 });
          const response = await input.launch(grant, signal);
          if (signal.aborted) {
            await response.body?.cancel().catch(() => {});
            return new Response(null, { status: 503 });
          }
          if (response.status !== 200) return response;
          let durable = false;
          if (consumeLaunch) {
            let accepted: boolean;
            try {
              accepted = await consumeLaunch(grant, signal);
            } catch (error) {
              await response.body?.cancel().catch(() => {});
              throw error;
            }
            if (!accepted) {
              await response.body?.cancel().catch(() => {});
              return consumedResponse();
            }
            durable = true;
            if (signal.aborted) {
              await response.body?.cancel().catch(() => {});
              return consumedResponse();
            }
          }
          let remembered: boolean;
          try {
            remembered = await rememberLaunch(
              { instanceId: grant.instanceId, allocationId: grant.allocationId },
              signal
            );
          } catch (error) {
            if (!durable) {
              await response.body?.cancel().catch(() => {});
              throw error;
            }
            // Durable consumption already recorded this launch, so a local marker failure
            // must not block delivery.
            remembered = true;
          }
          if (!remembered) {
            await response.body?.cancel().catch(() => {});
            return durable || consumed.has(key)
              ? consumedResponse()
              : new Response(null, { status: 503 });
          }
          if (signal.aborted) {
            await response.body?.cancel().catch(() => {});
            return consumedResponse();
          }
          const headers = new Headers(response.headers);
          headers.set(STOP_HEADER, mintStopProof(input.stopMac, grant));
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        });
      } finally {
        release();
      }
    }
    const bodyless =
      (request.headers['content-length'] ?? '0') === '0' && !request.headers['transfer-encoding'];
    if (path === '/stopped') {
      const source = sourceKey(request);
      const release = vmInFlight.take(source);
      if (release === null) return tooManyRequests(1);
      try {
        const attemptRetry = stoppedAttemptRate.take(source);
        if (attemptRetry !== null) return tooManyRequests(attemptRetry);
        if (request.method !== 'POST' || !bodyless) return new Response(null, { status: 405 });
        const verdict = verifyStopProof(input.stopMac, grant, request.headers[STOP_HEADER]);
        if (verdict === 'missing' || verdict === 'malformed')
          return new Response(null, { status: 401 });
        if (verdict === 'invalid') return new Response(null, { status: 403 });
        const retryAfter = stoppedRate.take(source);
        if (retryAfter !== null) return tooManyRequests(retryAfter);
        await input.stopped(grant, signal);
        return new Response(null, { status: 204 });
      } finally {
        release();
      }
    }
    return new Response(null, { status: 405 });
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
    const release = bodyReads.take(grant.address);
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
  const connectionsPerSource = new Map<string, number>();
  server.on('connection', socket => {
    if (socket.destroyed) return;
    const remote = socket.remoteAddress;
    const source = sourceAddress(remote) ?? remote ?? 'unknown';
    const active = connectionsPerSource.get(source) ?? 0;
    if (active >= MAX_CONNECTIONS_PER_SOURCE) {
      socket.destroy();
      return;
    }
    connectionsPerSource.set(source, active + 1);
    socket.once('close', () => {
      const remaining = (connectionsPerSource.get(source) ?? 1) - 1;
      if (remaining === 0) connectionsPerSource.delete(source);
      else connectionsPerSource.set(source, remaining);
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
