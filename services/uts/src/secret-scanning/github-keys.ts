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

const KEYS_FETCH_TIMEOUT_MS = 5_000;
const MAX_KEYS_BYTES = 64 * 1024;
/** A fetched key set serves this long before the next alert refreshes it. */
const KEYS_TTL_MS = 60 * 60 * 1000;
/**
 * An unknown identifier refreshes the set at most this often: a forged identifier never drives
 * more than one GitHub fetch a minute per isolate, and the unauthenticated rate limit holds.
 */
const UNKNOWN_REFRESH_INTERVAL_MS = 60_000;

const KeysSchema = z.object({
  public_keys: z
    .array(
      z.object({
        key_identifier: z.string().min(1).max(256),
        key: z.string().min(1).max(4096),
      })
    )
    .max(64),
});

export type KeysFetch = (url: string, init: RequestInit) => Promise<Response>;

/** One isolate's key set: plain data, never shared across isolates. */
export type GithubKeyCache = {
  keys: ReadonlyMap<string, CryptoKey> | null;
  fetchedAt: number;
  refreshing: Promise<ReadonlyMap<string, CryptoKey>> | null;
};

export function githubKeyCache(): GithubKeyCache {
  return { keys: null, fetchedAt: 0, refreshing: null };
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

async function fetchKeys(fetcher: KeysFetch): Promise<ReadonlyMap<string, CryptoKey>> {
  const text = await withTimeoutSignal(KEYS_FETCH_TIMEOUT_MS, async signal => {
    const response = await fetcher(GITHUB_SECRET_SCANNING_KEYS_URL, {
      headers: { 'User-Agent': 'kilo-uts', Accept: 'application/json' },
      redirect: 'manual',
      signal,
    });
    if (response.status !== 200 || response.body === null) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`github keys answered ${response.status}`);
    }
    const read = await readBoundedBody(response.body, MAX_KEYS_BYTES, { signal });
    if (!read.ok) throw new Error(`github keys body ${read.reason}`);
    return new TextDecoder().decode(read.bytes);
  });
  const parsed = KeysSchema.parse(JSON.parse(text));
  const keys = new Map<string, CryptoKey>();
  for (const entry of parsed.public_keys) {
    const key = await importPem(entry.key);
    if (key !== null) keys.set(entry.key_identifier, key);
  }
  return keys;
}

function refresh(cache: GithubKeyCache, fetcher: KeysFetch, now: number) {
  cache.refreshing ??= fetchKeys(fetcher)
    .then(keys => {
      cache.keys = keys;
      cache.fetchedAt = now;
      return keys;
    })
    .finally(() => {
      cache.refreshing = null;
    });
  return cache.refreshing;
}

/**
 * The key for `identifier`: from the cached set while it is fresh; otherwise, and once a minute
 * for an identifier the cached set lacks (GitHub rotated), from one coalesced fetch. A failed fetch
 * still serves a key the stale set holds and is `unavailable` otherwise, so an alert is never
 * accepted on a key that was not GitHub's.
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
  if (fresh && now - cache.fetchedAt < UNKNOWN_REFRESH_INTERVAL_MS) return { status: 'unknown' };
  try {
    const key = (await refresh(cache, fetcher, now)).get(identifier);
    return key === undefined ? { status: 'unknown' } : { status: 'key', key };
  } catch (error) {
    console.error(
      JSON.stringify({ event: 'uts.secret_scanning.keys_unavailable', error: String(error) })
    );
    return cached === undefined ? { status: 'unavailable' } : { status: 'key', key: cached };
  }
}

/** One DER INTEGER of an ECDSA signature as its 32-byte big-endian value; null if malformed. */
function readInteger(der: Uint8Array, at: number): { value: Uint8Array; next: number } | null {
  if (der[at] !== 0x02) return null;
  const length = der[at + 1];
  if (length === undefined || length < 1 || length > 33 || at + 2 + length > der.length)
    return null;
  let bytes = der.subarray(at + 2, at + 2 + length);
  if (bytes[0] === 0 && bytes.length > 1) bytes = bytes.subarray(1);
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
  if (signature.length > 256 || !BASE64.test(signature)) return false;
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
