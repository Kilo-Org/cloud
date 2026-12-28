import { readBoundedBody, withTimeoutSignal } from '@kilocode/worker-utils';
import { z } from 'zod';

/**
 * GitHub's secret scanning partner keys (docs.github.com, "Secret scanning partner program"): the
 * ECDSA P-256 public keys whose `key_identifier` a partner alert names in
 * `Github-Public-Key-Identifier`, and whose signature over the raw body it carries base64 DER in
 * `Github-Public-Key-Signature`.
 */
export const GITHUB_SECRET_SCANNING_KEYS_URL =
  'https://api.github.com/meta/public_keys/secret_scanning';

/** GitHub's `Github-Public-Key-Identifier` bound; shared with route header pre-validation. */
export const MAX_KEY_IDENTIFIER_LENGTH = 256;
/** GitHub's `Github-Public-Key-Signature` bound; shared with route header pre-validation. */
export const MAX_SIGNATURE_LENGTH = 256;

export const KEYS_FETCH_TIMEOUT_MS = 5_000;
const MAX_KEYS_BYTES = 64 * 1024;
/** A fetched key set serves this long before the next alert refreshes it. */
export const KEYS_TTL_MS = 60 * 60 * 1000;
/** Hard upper bound on serving stale cached keys when GitHub key refreshes keep failing. */
export const KEYS_MAX_STALE_MS = 24 * 60 * 60 * 1000;
/**
 * An unknown identifier refreshes a fresh set at most this often: a forged identifier never drives
 * more than one GitHub fetch per 10 minutes per isolate, and the unauthenticated rate limit holds.
 */
export const UNKNOWN_REFRESH_INTERVAL_MS = 10 * 60_000;
/** After a failed fetch no request fetches again for this long, so an outage is not hammered. */
export const FAILURE_BACKOFF_MS = 30_000;

const KeysSchema = z.object({
  public_keys: z
    .array(
      z.object({
        key_identifier: z.string().min(1).max(MAX_KEY_IDENTIFIER_LENGTH),
        key: z.string().min(1).max(4096),
      })
    )
    .max(64),
});

export type KeysFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * One isolate's key set, as plain data only: no request ever waits on another request's fetch,
 * because a Workers request cannot settle a Promise another request created.
 */
export type GithubKeyCache = {
  keys: ReadonlyMap<string, CryptoKey> | null;
  /** The `ETag` of `keys`, sent as `If-None-Match` so an unchanged set costs no quota. */
  etag: string | null;
  fetchedAt: number;
  failedAt: number;
  unknownRefreshedAt: number;
  /**
   * Plain-timestamp lease while another request in this isolate is fetching GitHub keys: prevents
   * concurrent cold or stale requests from fanning out outbound fetches without sharing a Promise
   * across Workers requests.
   */
  fetchingUntil: number;
};

export function githubKeyCache(): GithubKeyCache {
  return {
    keys: null,
    etag: null,
    fetchedAt: Number.NEGATIVE_INFINITY,
    failedAt: Number.NEGATIVE_INFINITY,
    unknownRefreshedAt: Number.NEGATIVE_INFINITY,
    fetchingUntil: Number.NEGATIVE_INFINITY,
  };
}

export type KeyLookup =
  | { status: 'key'; key: CryptoKey }
  | { status: 'unknown' }
  | { status: 'unavailable' };

const PEM_BODY = /-----BEGIN PUBLIC KEY-----([A-Za-z0-9+/=\s]+)-----END PUBLIC KEY-----/;

async function importPem(pem: string): Promise<CryptoKey | null> {
  const body = PEM_BODY.exec(pem)?.[1];
  if (body === undefined) return null;
  try {
    const der = Uint8Array.from(atob(body.replace(/\s+/g, '')), char => char.charCodeAt(0));
    return await crypto.subtle.importKey(
      'spki',
      der,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
  } catch {
    return null;
  }
}

type KeysFetched =
  | { status: 'not_modified' }
  | { status: 'keys'; keys: ReadonlyMap<string, CryptoKey>; etag: string | null };

/** One bounded fetch of this request's own; `etag` makes an unchanged set answer `304`. */
async function fetchKeys(fetcher: KeysFetch, etag: string | null): Promise<KeysFetched> {
  const read = await withTimeoutSignal(KEYS_FETCH_TIMEOUT_MS, async signal => {
    const headers: Record<string, string> = {
      'User-Agent': 'kilo-uts',
      Accept: 'application/json',
    };
    if (etag !== null) headers['If-None-Match'] = etag;
    const response = await fetcher(GITHUB_SECRET_SCANNING_KEYS_URL, {
      headers,
      redirect: 'manual',
      signal,
    });
    if (response.status === 304 && etag !== null) {
      void response.body?.cancel().catch(() => undefined);
      return { status: 'not_modified' } as const;
    }
    if (response.status !== 200 || response.body === null) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`github keys answered ${response.status}`);
    }
    const body = await readBoundedBody(response.body, MAX_KEYS_BYTES, { signal });
    if (!body.ok) throw new Error(`github keys body ${body.reason}`);
    return {
      status: 'body',
      text: new TextDecoder().decode(body.bytes),
      etag: response.headers.get('etag'),
    } as const;
  });
  if (read.status === 'not_modified') return read;
  const parsed = KeysSchema.parse(JSON.parse(read.text));
  const keys = new Map<string, CryptoKey>();
  for (const entry of parsed.public_keys) {
    const key = await importPem(entry.key);
    if (key !== null) keys.set(entry.key_identifier, key);
  }
  return { status: 'keys', keys, etag: read.etag };
}

/**
 * The key for `identifier`: from the cached set while it is fresh; otherwise from a fetch this
 * request makes itself, revalidated by `ETag`. A fresh set that lacks the identifier (GitHub
 * rotated) refetches at most once per `UNKNOWN_REFRESH_INTERVAL_MS`, and no request fetches for
 * `FAILURE_BACKOFF_MS` after a failed fetch. Without GitHub's answer a key the stale set holds
 * still serves, and anything else is `unavailable`: an alert is never accepted on a key that was
 * not GitHub's.
 */
export async function githubPublicKey(
  identifier: string,
  cache: GithubKeyCache,
  fetcher: KeysFetch,
  now: number
): Promise<KeyLookup> {
  const cached = cache.keys?.get(identifier);
  const fresh = cache.keys !== null && now - cache.fetchedAt < KEYS_TTL_MS;
  if (cached !== undefined && fresh) return { status: 'key', key: cached };
  const usableStale = cached !== undefined && now - cache.fetchedAt < KEYS_MAX_STALE_MS;
  const withoutGithub: KeyLookup = usableStale
    ? { status: 'key', key: cached }
    : { status: 'unavailable' };
  if (now - cache.failedAt < FAILURE_BACKOFF_MS) return withoutGithub;
  if (fresh && now - cache.unknownRefreshedAt < UNKNOWN_REFRESH_INTERVAL_MS) {
    return { status: 'unknown' };
  }
  if (now < cache.fetchingUntil) return withoutGithub;
  // Claim a plain-timestamp lease synchronously before awaiting so concurrent cold/stale requests
  // in this isolate never fan out outbound fetches to GitHub. Only a completed refresh updates
  // `unknownRefreshedAt`, so a failed rotation refresh retries after `FAILURE_BACKOFF_MS` (503)
  // rather than rejecting the new key as `unknown` (401) for 10 minutes.
  const leaseUntil = now + KEYS_FETCH_TIMEOUT_MS;
  cache.fetchingUntil = leaseUntil;
  let fetched: KeysFetched;
  try {
    fetched = await fetchKeys(fetcher, cache.keys === null ? null : cache.etag);
  } catch (error) {
    if (now >= cache.fetchedAt) cache.failedAt = now;
    if (cache.fetchingUntil === leaseUntil) cache.fetchingUntil = Number.NEGATIVE_INFINITY;
    console.error(
      JSON.stringify({ event: 'uts.secret_scanning.keys_unavailable', error: String(error) })
    );
    return withoutGithub;
  }
  if (now >= cache.fetchedAt) {
    if (fetched.status === 'keys') {
      cache.keys = fetched.keys;
      cache.etag = fetched.etag;
    }
    cache.fetchedAt = now;
    cache.unknownRefreshedAt = now;
    cache.failedAt = Number.NEGATIVE_INFINITY;
  }
  if (cache.fetchingUntil === leaseUntil) cache.fetchingUntil = Number.NEGATIVE_INFINITY;
  const key = cache.keys?.get(identifier);
  return key === undefined ? { status: 'unknown' } : { status: 'key', key };
}

/** One DER INTEGER of an ECDSA signature as its 32-byte big-endian value; null if malformed. */
function readInteger(der: Uint8Array, at: number): { value: Uint8Array; next: number } | null {
  if (der[at] !== 0x02) return null;
  const length = der[at + 1];
  if (length === undefined || length < 1 || length > 33 || at + 2 + length > der.length)
    return null;
  let bytes = der.subarray(at + 2, at + 2 + length);
  if ((bytes[0] & 0x80) !== 0) return null;
  if (bytes[0] === 0 && bytes.length > 1) {
    if ((bytes[1] & 0x80) === 0) return null;
    bytes = bytes.subarray(1);
  }
  if (bytes.length > 32) return null;
  const value = new Uint8Array(32);
  value.set(bytes, 32 - bytes.length);
  return { value, next: at + 2 + length };
}

/** A DER `SEQUENCE { r INTEGER, s INTEGER }` as the IEEE P1363 `r || s` WebCrypto verifies. */
export function derToP1363(der: Uint8Array): Uint8Array | null {
  if (der.length < 8 || der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  const r = readInteger(der, 2);
  if (r === null) return null;
  const s = readInteger(der, r.next);
  if (s === null || s.next !== der.length) return null;
  const raw = new Uint8Array(64);
  raw.set(r.value, 0);
  raw.set(s.value, 32);
  return raw;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Whether `signature` (base64 DER) is `key`'s ECDSA P-256 SHA-256 signature over `body`. */
export async function verifyGithubSignature(
  key: CryptoKey,
  signature: string,
  body: Uint8Array
): Promise<boolean> {
  if (signature.length > MAX_SIGNATURE_LENGTH || !BASE64.test(signature)) return false;
  let der: Uint8Array;
  try {
    der = Uint8Array.from(atob(signature), char => char.charCodeAt(0));
  } catch {
    return false;
  }
  const raw = derToP1363(der);
  if (raw === null) return false;
  return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, body);
}
