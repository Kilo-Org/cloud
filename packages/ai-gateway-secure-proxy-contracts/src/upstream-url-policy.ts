/**
 * Runtime-agnostic upstream URL policy shared by the AI gateway and the secure
 * proxy relay: violation typing, DNS timeout/retry constants, host pre-validation,
 * bounded DNS retry/abort handling, and system resolver error prioritization.
 */
import { isIpAddress, isPublicIp } from './ip-address';
import { normalizeUpstreamHostname } from './upstream-hostname';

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

/** c-ares waits this long for the first answer and doubles it for each retry. */
export const UPSTREAM_DNS_QUERY_TIMEOUT_MS = 1_000;
export const UPSTREAM_DNS_QUERY_TRIES = 2;
/** Caps one validation's resolution, including the retry below. */
export const UPSTREAM_DNS_LOOKUP_DEADLINE_MS = 5_000;
export const UPSTREAM_DNS_LOOKUP_ATTEMPTS = 2;
export const UPSTREAM_DNS_RETRY_DELAY_MS = 100;
/** Definitive answers that a retry would only repeat. */
export const UPSTREAM_DNS_NO_RECORDS_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA']);

export type UpstreamUrlHostDecision =
  | { allowed: true; hostname: string; literalAddress: string | null }
  | { allowed: false; violation: 'non_public_host' };

/**
 * Validates a URL hostname against the public-host policy. Returns the normalized
 * hostname, or the debracketed IP literal when the host is a public IP literal.
 */
export function validateUpstreamUrlHost(rawHostname: string): UpstreamUrlHostDecision {
  const hostname = normalizeUpstreamHostname(rawHostname);
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return { allowed: false, violation: 'non_public_host' };
  }

  // WHATWG URL parsing already canonicalizes obfuscated literals such as
  // `2130706433` or `0x7f.1` to `127.0.0.1`, so they cannot slip past here.
  if (isIpAddress(hostname)) {
    if (!isPublicIp(hostname)) return { allowed: false, violation: 'non_public_host' };
    // `URL.hostname` keeps the brackets of an IPv6 literal; a dialable address
    // does not have them.
    const literal = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname;
    return { allowed: true, hostname, literalAddress: literal };
  }

  return { allowed: true, hostname, literalAddress: null };
}

export class UpstreamAddressUnverifiedError extends Error {
  readonly code = 'ERR_UPSTREAM_ADDRESS_UNVERIFIED';

  constructor(hostname: string, detail: string) {
    super(`The upstream host ${hostname} was not verified: ${detail}.`);
    this.name = 'UpstreamAddressUnverifiedError';
  }
}

export function familyOfIp(address: string): 4 | 6 {
  return address.includes(':') ? 6 : 4;
}

export function requestedAddressFamily(family: number | string | undefined): 4 | 6 | null {
  if (family === 4 || family === 'IPv4') return 4;
  if (family === 6 || family === 'IPv6') return 6;
  return null;
}

export function validatePinnedUpstreamAddresses(
  hostname: string,
  addresses: readonly string[],
  {
    emptyDetail = 'no verified addresses',
    isPublicAddress = isPublicIp,
  }: {
    emptyDetail?: string;
    isPublicAddress?: (address: string) => boolean;
  } = {}
): void {
  if (addresses.length === 0) {
    throw new UpstreamAddressUnverifiedError(hostname, emptyDetail);
  }
  const nonPublic = addresses.find(address => !isPublicAddress(address));
  if (nonPublic !== undefined) {
    throw new UpstreamAddressUnverifiedError(hostname, `${nonPublic} is not a public address`);
  }
}

export function selectPinnedUpstreamAddresses(
  hostname: string,
  addresses: readonly string[],
  family: 4 | 6 | null,
  {
    missingDetail = family === null ? 'no verified address' : `no verified IPv${family} address`,
  }: { missingDetail?: string } = {}
): readonly string[] {
  const usable = family ? addresses.filter(address => familyOfIp(address) === family) : addresses;
  if (usable.length === 0) {
    throw new UpstreamAddressUnverifiedError(hostname, missingDetail);
  }
  return usable;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

/**
 * Picks the failure a system DNS lookup should report: a transient failure over a
 * definitive "no records" answer, so the caller retries.
 */
export function pickSystemResolverError(hostname: string, failures: readonly unknown[]): unknown {
  return (
    failures.find(failure => !UPSTREAM_DNS_NO_RECORDS_CODES.has(errorCode(failure) ?? '')) ??
    failures[0] ??
    Object.assign(new Error(`no address records for ${hostname}`), { code: 'ENODATA' })
  );
}

export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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

/**
 * Resolves `hostname` within `UPSTREAM_DNS_LOOKUP_DEADLINE_MS`. One retry absorbs a
 * transient failure such as SERVFAIL; a definitive "no records" answer is not
 * retried. Resolves null when no address was found in time. An abort of
 * `signal` (client disconnect or the request budget) rejects at once with its
 * reason and cancels the queries.
 */
export async function resolveUpstreamHostWithRetry(
  hostname: string,
  resolveHostAddresses: ResolveHostAddresses,
  signal: AbortSignal | undefined
): Promise<string[] | null> {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(UPSTREAM_DNS_LOOKUP_DEADLINE_MS);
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
      retryable = !UPSTREAM_DNS_NO_RECORDS_CODES.has(errorCode(error) ?? '');
    }
    if (!retryable || attempt >= UPSTREAM_DNS_LOOKUP_ATTEMPTS) return null;
    try {
      const retryDelay = Promise.withResolvers<void>();
      const timer = setTimeout(retryDelay.resolve, UPSTREAM_DNS_RETRY_DELAY_MS);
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
