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
 * * Three things start a continuation. A link of the query form (`/device?user_code=`, issued
 *   before the fragment form) does, only when the navigation came from no site or from this
 *   origin (`Sec-Fetch-Site`), so another site cannot put its code into a browser. A finished
 *   email sign-in does when its stored return path holds a sealed code: the sign-in page's email
 *   form posts the tab's code (`device_code`, in the body) or names the device-flow cookie. The
 *   start seals the code with AES-256-GCM under a key derived from `SIGNIN_EMAIL_HASH_KEY` into
 *   the email row's return path. Code or link completion opens it, even in a different tab or
 *   browser. A finished sign-in with an older query-form return path (`/device?user_code=`) also
 *   starts a continuation, so its redirect holds no code. The sign-in's own state and binder,
 *   not `Sec-Fetch-Site`, tie that redirect to the browser that started it.
 * * No stored return path reaches a URL as stored when it names the device page: every one is
 *   opened (`openReturnPath`, `continuedReturnPath`) or stripped (`plainReturnPath`) first, so the
 *   sealed value and a query code never leave the server, and no GET route opens a sealed value.
 */

const FLOW_PARAM = 'flow';
const FLOW_RETURN_PREFIX = `${UTS_DEVICE_VERIFICATION_PATH}?${FLOW_PARAM}=`;
const SEALED_PARAM = 'continuation';
const FLOW_FORMAT = /^[0-9a-f]{32}$/;
const COOKIE_PREFIX = '__Host-uts_device_';
const MAX_AGE_SECONDS = 600;
const SEAL_LABEL = 'kilo-uts-device-continuation';
const IV_BYTES = 12;

/** True for a continuation id this issuer mints (16 random bytes in hex; never a secret). */
export function isDeviceFlow(value: string): boolean {
  return FLOW_FORMAT.test(value);
}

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

function returnFlow(path: string): string | null {
  if (!path.startsWith(FLOW_RETURN_PREFIX)) return null;
  const flow = path.slice(FLOW_RETURN_PREFIX.length);
  return isDeviceFlow(flow) ? flow : null;
}

function cookieCodeOf(request: Request, flow: string): string | null {
  const name = `${COOKIE_PREFIX}${flow}=`;
  const values = (request.headers.get('Cookie') ?? '')
    .split(';')
    .map(part => part.trim())
    .filter(part => part.startsWith(name))
    .map(part => part.slice(name.length));
  return values.length === 1 ? normalizeUserCode(values[0]) : null;
}

/** The code from the one valid cookie named by a device return path. */
export function deviceReturnCookieCode(request: Request, returnTo: string): string | null {
  const flow = returnFlow(returnTo);
  return flow === null ? null : cookieCodeOf(request, flow);
}

/**
 * The continuation a device page request names (`?flow=`): its formatted code, or null when the
 * cookie is gone, repeated or malformed, the cookie that ends it, and the page URL that names it
 * again (only the validated id, never a code), for a way back that keeps it. Null without a valid
 * id.
 */
export function continuationOf(
  request: Request
): { code: string | null; endCookie: string; location: string } | null {
  const flow = new URL(request.url).searchParams.get(FLOW_PARAM);
  if (flow === null || !FLOW_FORMAT.test(flow)) return null;
  const normalized = cookieCodeOf(request, flow);
  return {
    code: normalized === null ? null : formatUserCode(normalized),
    endCookie: cookie(flow, null),
    location: `${UTS_DEVICE_VERIFICATION_PATH}?${new URLSearchParams({ [FLOW_PARAM]: flow }).toString()}`,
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

/**
 * A return path to the device page: its sealed code and its query-form code (null when absent or
 * malformed). Null for a return path to any other page.
 */
function deviceReturnOf(
  path: string
): { sealed: string | null; queryCode: string | null; continuation: string | null } | null {
  const url = new URL(path, 'https://issuer.invalid');
  if (url.pathname !== UTS_DEVICE_VERIFICATION_PATH) return null;
  const queryCode = url.searchParams.get('user_code');
  const flow = url.searchParams.get(FLOW_PARAM);
  return {
    sealed: url.searchParams.get(SEALED_PARAM),
    queryCode: queryCode === null ? null : normalizeUserCode(queryCode),
    continuation: flow !== null && FLOW_FORMAT.test(flow) ? flow : null,
  };
}

/** A return path without any code, for a page's way back: the device page's is the bare `/device`. */
export function plainReturnPath(path: string): string {
  return deviceReturnOf(path) === null ? path : UTS_DEVICE_VERIFICATION_PATH;
}

/**
 * The return path an SSO start keeps: the device page's tab-bound continuation, and nothing else
 * from the query — no code and no sealed value travel with it — or the plain return path.
 */
export function ssoReturnPath(path: string): string {
  const device = deviceReturnOf(path);
  return device !== null && device.continuation !== null
    ? `${UTS_DEVICE_VERIFICATION_PATH}?${FLOW_PARAM}=${device.continuation}`
    : plainReturnPath(path);
}

/**
 * The return path an email sign-in stores: seal the device code if the path is the bare device
 * page or names only a device flow. Leave other paths unchanged.
 */
export async function emailReturnPath(
  hashKey: Uint8Array,
  returnTo: string,
  deviceCode: string | null
): Promise<string> {
  if (
    deviceCode === null ||
    (returnTo !== UTS_DEVICE_VERIFICATION_PATH && returnFlow(returnTo) === null)
  ) {
    return returnTo;
  }
  const code = normalizeUserCode(deviceCode);
  return code === null ? returnTo : await sealedReturnPath(hashKey, code);
}

/**
 * Where a finished sign-in returns when it cannot open a sealed value (a provider or SSO flow): a
 * query-form code becomes a new continuation in this browser, any other device return path the
 * bare `/device`, and any other page returns as stored.
 */
export function continuedReturnPath(stored: string): { returnTo: string; cookies: string[] } {
  const device = deviceReturnOf(stored);
  if (device === null) return { returnTo: stored, cookies: [] };
  // A live continuation (a step-up tile kept the browser's cookie) returns to its own page.
  if (device.continuation !== null) return { returnTo: stored, cookies: [] };
  if (device.queryCode === null) return { returnTo: UTS_DEVICE_VERIFICATION_PATH, cookies: [] };
  const continuation = newContinuation(device.queryCode);
  return { returnTo: continuation.location, cookies: [continuation.cookie] };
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
 * Where a finished email sign-in returns: a sealed code opens into a new continuation in this
 * browser; any other return path goes as `continuedReturnPath` sends it.
 */
export async function openReturnPath(
  hashKey: Uint8Array,
  stored: string
): Promise<{ returnTo: string; cookies: string[] }> {
  const sealed = deviceReturnOf(stored)?.sealed ?? null;
  if (sealed === null) return continuedReturnPath(stored);
  const normalized = await opened(hashKey, sealed);
  if (normalized === null) return { returnTo: UTS_DEVICE_VERIFICATION_PATH, cookies: [] };
  const continuation = newContinuation(normalized);
  return { returnTo: continuation.location, cookies: [continuation.cookie] };
}
