import { UTS_DEVICE_VERIFICATION_PATH } from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { formatUserCode, normalizeUserCode } from './user-code';

/**
 * How a user code from a link reaches the device page without a URL holding it after the first
 * request.
 *
 * * `verification_uri_complete` is `/device#user_code=XXXX-XXXX` (RFC 8628 section 3.3.1 allows
 *   any URI). The browser never sends the fragment; the page script (src/signin/script.ts) moves
 *   the code into the tab's `sessionStorage` and drops the fragment, so the code is per tab.
 * * A continuation hands a code from the server to one page load in one browser: a cookie named
 *   after a random id (`__Host-uts_device_<32 hex>`, 10 minutes, the life of a device code) and a
 *   303 to `/device?flow=<id>`. That GET renders the code for the script (`#device-code-handoff`),
 *   which keeps it in the tab's `sessionStorage`, and the response ends the cookie. The id is not
 *   a secret: it only names a cookie that the browser holds, so a log reader who copies the URL
 *   gets nothing. Each continuation has its own cookie, so two never overwrite each other.
 * * Two things start a continuation. A link of the query form (`/device?user_code=`, issued
 *   before the fragment form) does, only when the navigation came from no site or from this
 *   origin (`Sec-Fetch-Site`), so another site cannot put its code into a browser. A finished
 *   email sign-in does when its stored return path holds a sealed code: the sign-in page's email
 *   form posts the tab's code (`device_code`, in the body), the start seals it with AES-256-GCM
 *   under a key derived from `SIGNIN_EMAIL_HASH_KEY` into the email row's return path, and the
 *   code or link completion opens it in the browser that finished the sign-in. So a link opened in
 *   another tab or browser lands on a filled page. The sealed value never reaches a URL: every
 *   stored return path is opened (`openReturnPath`) or stripped (`plainReturnPath`) first, and no
 *   GET route opens one.
 */

const FLOW_PARAM = 'flow';
const SEALED_PARAM = 'continuation';
const FLOW_FORMAT = /^[0-9a-f]{32}$/;
const COOKIE_PREFIX = '__Host-uts_device_';
const MAX_AGE_SECONDS = 600;
const SEAL_LABEL = 'kilo-uts-device-continuation';
const IV_BYTES = 12;

function cookie(flow: string, normalized: string | null): string {
  const [value, maxAge] = normalized === null ? ['', 0] : [normalized, MAX_AGE_SECONDS];
  return `${COOKIE_PREFIX}${flow}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}

/** A new continuation of `normalized`: the cookie that keeps it and the page that reads it. */
export function newContinuation(normalized: string): { location: string; cookie: string } {
  const flow = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex');
  const query = new URLSearchParams({ [FLOW_PARAM]: flow }).toString();
  return { location: `${UTS_DEVICE_VERIFICATION_PATH}?${query}`, cookie: cookie(flow, normalized) };
}

/**
 * The continuation a device page request names (`?flow=`): its formatted code, or null when the
 * cookie is gone, repeated or malformed, and the cookie that ends it. Null without a valid id.
 */
export function continuationOf(
  request: Request
): { code: string | null; endCookie: string } | null {
  const flow = new URL(request.url).searchParams.get(FLOW_PARAM);
  if (flow === null || !FLOW_FORMAT.test(flow)) return null;
  const name = `${COOKIE_PREFIX}${flow}=`;
  const values = (request.headers.get('Cookie') ?? '')
    .split(';')
    .map(part => part.trim())
    .filter(part => part.startsWith(name))
    .map(part => part.slice(name.length));
  const normalized = values.length === 1 ? normalizeUserCode(values[0]) : null;
  return {
    code: normalized === null ? null : formatUserCode(normalized),
    endCookie: cookie(flow, null),
  };
}

async function sealKey(hashKey: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', hashKey, 'HKDF', false, ['deriveKey']);
  return await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0),
      info: new TextEncoder().encode(SEAL_LABEL),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/** The return path an email sign-in stores for a device page with `normalized` in its tab. */
export async function sealedReturnPath(hashKey: Uint8Array, normalized: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(SEAL_LABEL) },
    await sealKey(hashKey),
    new TextEncoder().encode(normalized)
  );
  const value = Buffer.concat([iv, new Uint8Array(sealed)]).toString('base64url');
  const query = new URLSearchParams({ [SEALED_PARAM]: value }).toString();
  return `${UTS_DEVICE_VERIFICATION_PATH}?${query}`;
}

/** The sealed value of a stored return path, or null when it holds none. */
function sealedOf(stored: string): string | null {
  const url = new URL(stored, 'https://issuer.invalid');
  return url.pathname === UTS_DEVICE_VERIFICATION_PATH ? url.searchParams.get(SEALED_PARAM) : null;
}

/** A stored return path without its sealed code, for a page's way back. */
export function plainReturnPath(stored: string): string {
  return sealedOf(stored) === null ? stored : UTS_DEVICE_VERIFICATION_PATH;
}

async function opened(hashKey: Uint8Array, sealed: string): Promise<string | null> {
  const bytes = Buffer.from(sealed, 'base64url');
  if (bytes.length <= IV_BYTES) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bytes.subarray(0, IV_BYTES),
        additionalData: new TextEncoder().encode(SEAL_LABEL),
      },
      await sealKey(hashKey),
      bytes.subarray(IV_BYTES)
    );
    return normalizeUserCode(new TextDecoder().decode(plain));
  } catch {
    // A value sealed under another key (a rotated SIGNIN_EMAIL_HASH_KEY) or altered fails the
    // GCM tag; the sign-in still returns to the device page, which then asks for the code.
    return null;
  }
}

/**
 * Where a finished email sign-in returns: a stored return path with a sealed code becomes a new
 * continuation in this browser; any other returns as stored.
 */
export async function openReturnPath(
  hashKey: Uint8Array,
  stored: string
): Promise<{ returnTo: string; cookies: string[] }> {
  const sealed = sealedOf(stored);
  if (sealed === null) return { returnTo: stored, cookies: [] };
  const normalized = await opened(hashKey, sealed);
  if (normalized === null) return { returnTo: UTS_DEVICE_VERIFICATION_PATH, cookies: [] };
  const continuation = newContinuation(normalized);
  return { returnTo: continuation.location, cookies: [continuation.cookie] };
}
