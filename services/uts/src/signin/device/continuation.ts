import { UTS_DEVICE_VERIFICATION_PATH } from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { base64url, sha256 } from '../../token/credentials';
import { formatUserCode, normalizeUserCode, type UserCodeKey } from './user-code';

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

function cookie(flow: string, value: string | null): string {
  const [cookieValue, maxAge] = value === null ? ['', 0] : [value, MAX_AGE_SECONDS];
  return `${COOKIE_PREFIX}${flow}=${cookieValue}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`;
}
/**
 * Where a continuation's code came from. A code the user typed on the entry page keeps its
 * `typed` source across a sign-in detour (its approval then passes on the recent sign-in); a
 * code from a link stays `link`. Only a server path that already received a typed POST may
 * mint the typed form: the cookie is HttpOnly and sealed here (see `newTypedContinuation`),
 * so a browser cannot forge it or retarget it to another account or pending row.
 */
export type ContinuationSource = 'link' | 'typed';

const TYPED_PREFIX = 'typed:';

/** A continuation for `value`: its page URL and the cookie that keeps it in one browser. */
function continuationForValue(value: string): { location: string; cookie: string } {
  const flow = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex');
  const query = new URLSearchParams({ [FLOW_PARAM]: flow }).toString();
  return {
    location: `${UTS_DEVICE_VERIFICATION_PATH}?${query}`,
    cookie: cookie(flow, value),
  };
}

/**
 * A new continuation of `normalized`: the cookie that keeps it and the page that reads it. The
 * link form stores the bare code, exactly as before.
 */
export function newContinuation(normalized: string): { location: string; cookie: string } {
  return continuationForValue(normalized);
}

/** What a typed continuation is bound to: the account that typed the code, its pending row, and the code. */
export type TypedContinuationBinding = { accountId: string; deviceCodeId: string; normalized: string };

const TypedBindingSchema = z.tuple([
  z.string().min(1).max(320),
  z.string().min(1).max(64),
  z.string().min(1).max(32),
]);

/**
 * A typed continuation sealed with the user-code key: the cookie carries the binding as
 * `typed:<base64url(JSON [accountId, deviceCodeId, normalized])>.<base64url(HMAC)>`. A browser
 * that switches account, or a newer pending row reusing the short code, cannot reuse it as
 * typed: the return verifies the MAC and both ids before honoring the source.
 */
export async function newTypedContinuation(
  key: UserCodeKey,
  binding: TypedContinuationBinding
): Promise<{ location: string; cookie: string }> {
  const payload = base64url(
    new TextEncoder().encode(
      JSON.stringify([binding.accountId, binding.deviceCodeId, binding.normalized])
    )
  );
  const mac = base64url(
    new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)))
  );
  return continuationForValue(`${TYPED_PREFIX}${payload}.${mac}`);
}

/**
 * The authenticated typed binding a request's continuation cookie carries, or null when the
 * cookie is absent, is not the sealed typed form, fails its MAC, or names a malformed code.
 * An unauthenticated typed value reads as no code at all, never as typed.
 */
export async function verifiedTypedBinding(
  request: Request,
  key: UserCodeKey
): Promise<TypedContinuationBinding | null> {
  const flow = new URL(request.url).searchParams.get(FLOW_PARAM);
  if (flow === null || !FLOW_FORMAT.test(flow)) return null;
  const value = deviceFlowCookieValue(request, flow);
  if (value === null || !value.startsWith(TYPED_PREFIX)) return null;
  const sealed = value.slice(TYPED_PREFIX.length);
  const dot = sealed.indexOf('.');
  if (dot <= 0) return null;
  const payload = sealed.slice(0, dot);
  const expected = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
  );
  const actual = Buffer.from(sealed.slice(dot + 1), 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, Buffer.from(expected))) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
  } catch {
    return null;
  }
  const binding = TypedBindingSchema.safeParse(parsed);
  if (!binding.success) return null;
  const normalized = normalizeUserCode(binding.data[2]);
  if (normalized === null || normalized !== binding.data[2]) return null;
  return { accountId: binding.data[0], deviceCodeId: binding.data[1], normalized };
}

export function deviceFlowOf(path: string): string | null {
  if (!path.startsWith(FLOW_RETURN_PREFIX)) return null;
  const flow = path.slice(FLOW_RETURN_PREFIX.length);
  return isDeviceFlow(flow) ? flow : null;
}

/** The one cookie value a validated flow id carries, or null when it is gone or repeated. */
function deviceFlowCookieValue(request: Request, flow: string): string | null {
  const name = `${COOKIE_PREFIX}${flow}=`;
  const values = (request.headers.get('Cookie') ?? '')
    .split(';')
    .map(part => part.trim())
    .filter(part => part.startsWith(name))
    .map(part => part.slice(name.length));
  return values.length === 1 ? values[0] : null;
}

/** The code a flow's cookie carries, in either stored form, or null. */
export function deviceFlowCookieCode(request: Request, flow: string): string | null {
  return deviceFlowCookie(request, flow).code;
}

/** The code and source a flow's cookie carries; an absent or malformed cookie is a link of no code. */
export function deviceFlowCookie(
  request: Request,
  flow: string
): { code: string | null; source: ContinuationSource } {
  const value = deviceFlowCookieValue(request, flow);
  if (value === null) return { code: null, source: 'link' };
  const typed = value.startsWith(TYPED_PREFIX);
  const normalized = normalizeUserCode(typed ? value.slice(TYPED_PREFIX.length) : value);
  return {
    code: normalized,
    source: typed && normalized !== null ? 'typed' : 'link',
  };
}

/**
 * The continuation a device page request names (`?flow=`): its formatted code and source, or
 * null when the cookie is gone, repeated or malformed, the cookie that ends it, and the page URL
 * that names it again (only the validated id, never a code), for a way back that keeps it. Null
 * without a valid id.
 */
export function continuationOf(request: Request): {
  code: string | null;
  source: ContinuationSource;
  endCookie: string;
  location: string;
} | null {
  const flow = new URL(request.url).searchParams.get(FLOW_PARAM);
  if (flow === null || !FLOW_FORMAT.test(flow)) return null;
  const { code: normalized, source } = deviceFlowCookie(request, flow);
  return {
    code: normalized === null ? null : formatUserCode(normalized),
    source,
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

/** The internal query parameter that binds a device renewal, server-side only. */
const RENEWAL_PARAM = 'uts_device_renew';

/** The account and session pair a renewal marker encodes, as `[accountId, sessionId]`. */
const RENEWAL_BINDING = z.tuple([z.string().min(1).max(320), z.string().min(1).max(64)]);

/**
 * The proof an approval page or a recovery form was rendered for a browser session, without the
 * cookie or its store hash leaving the server.
 */
export async function approvalSession(cookie: string): Promise<string> {
  return base64url(await sha256(`uts-device-approval:${cookie}`));
}

/** The account and issuer session an automatic device renewal started for. */
export type DeviceRenewalBinding = { accountId: string; sessionId: string };

export type DeviceRenewalRead =
  | { kind: 'none'; returnTo: string }
  | { kind: 'bound'; binding: DeviceRenewalBinding; returnTo: string }
  | { kind: 'invalid'; returnTo: string };

/**
 * The stored return path that binds a device renewal to its initiating account and session. The
 * marker lives only in the flow row, never in a page, a `Location` or a cookie, so no browser can
 * omit it to downgrade the renewal into an ordinary sign-in.
 */
export function deviceRenewalReturnTo(returnTo: string, binding: DeviceRenewalBinding): string {
  const url = new URL(returnTo, 'https://issuer.invalid');
  url.searchParams.set(
    RENEWAL_PARAM,
    Buffer.from(JSON.stringify([binding.accountId, binding.sessionId])).toString('base64url')
  );
  return `${url.pathname}?${url.searchParams.toString()}`;
}

/**
 * The renewal binding a stored return path carries, and that path without the marker. Only the
 * device page may carry one: a marker on any other path is ignored and left untouched, so a
 * caller-controlled `/authorize?...` value can never bind or fail an ordinary sign-in.
 */
export function readDeviceRenewal(returnTo: string): DeviceRenewalRead | null {
  const url = new URL(returnTo, 'https://issuer.invalid');
  if (url.pathname !== UTS_DEVICE_VERIFICATION_PATH) return null;
  const value = url.searchParams.get(RENEWAL_PARAM);
  if (value === null) return { kind: 'none', returnTo };
  url.searchParams.delete(RENEWAL_PARAM);
  const query = url.searchParams.toString();
  const plain = `${url.pathname}${query === '' ? '' : `?${query}`}${url.hash}`;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return { kind: 'invalid', returnTo: plain };
  }
  const parsed = RENEWAL_BINDING.safeParse(decoded);
  if (!parsed.success) return { kind: 'invalid', returnTo: plain };
  const [accountId, sessionId] = parsed.data;
  return { kind: 'bound', binding: { accountId, sessionId }, returnTo: plain };
}

/** A return path without any code, for a page's way back: the device page's is the bare `/device`. */
export function plainReturnPath(path: string): string {
  const stored = readDeviceRenewal(path)?.returnTo ?? path;
  return deviceReturnOf(stored) === null ? stored : UTS_DEVICE_VERIFICATION_PATH;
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
    (returnTo !== UTS_DEVICE_VERIFICATION_PATH && deviceFlowOf(returnTo) === null)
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
export function continuedReturnPath(path: string): { returnTo: string; cookies: string[] } {
  // The renewal binding is server-only: every device page a browser receives leaves without it.
  const stored = readDeviceRenewal(path)?.returnTo ?? path;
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
