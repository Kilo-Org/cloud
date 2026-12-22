import { UTS_PAR_EXPIRES_IN_SECONDS, UTS_PAR_REQUEST_URI_PREFIX } from '@kilocode/uts-contracts';
import type { JtiUse } from '../bff/client-auth';
import type { GrantsAccess } from '../grants/store';
import { anonymousWriter } from '../signin/network';
import { randomCredential, sha256 } from '../token/credentials';
import { type Window, windowRetryAfter } from '../windows';
import { classifyFailure } from './errors';

/**
 * RFC 9126 pushed authorization requests. `POST /par` stores the validated request parameters in
 * `uts.pushed_authorization_requests` keyed by the SHA-256 of a 43-char random opaque id and
 * returns a short `urn:ietf:params:oauth:request_uri:<id>` URI. `/authorize` atomically consumes
 * the row once for the matching `client_id` before expiry; `maintainOAuthRows` prunes expired
 * rows.
 */

/**
 * The server seal key (`SIGNIN_EMAIL_HASH_KEY`) for continuation sealing: `on` with the key, or
 * `unavailable` while STS gave no usable bundle, so a caller answers a retryable 503. A deployment
 * without the key passes none.
 */
export type SealKey = { status: 'on'; key: Uint8Array } | { status: 'unavailable' };

/**
 * The pushed parameters a PAR request may carry: the expanded request goes back through
 * `/authorize` and the sign-in pages' return URL, which holds at most 4096 characters.
 */
export const MAX_PUSHED_PARAMS_LENGTH = 3072;

/**
 * Pushed requests one network (an IPv4 address or an IPv6 /48, as `anonymousWriter` counts it) may
 * spend at this isolate a minute. Anyone can push a public client's request, so the cap bounds the
 * ledger rows an unauthenticated caller writes; past it the caller waits, and nothing is spent.
 */
const RESOLUTIONS_PER_NETWORK = 60;
const resolutionWindows = new Map<string, Window>();

const OPAQUE_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const pushWindows = new Map<string, Window>();

export function isPushedRequestUri(value: string): boolean {
  return value.startsWith(UTS_PAR_REQUEST_URI_PREFIX);
}

/** Per-network push budget matching the resolution budget so anonymous PAR writes stay bounded. */
export function pushedRequestWriteRetryAfter(
  clientIp: string | null,
  nowMs: number
): number | null {
  return windowRetryAfter(
    pushWindows,
    RESOLUTIONS_PER_NETWORK,
    anonymousWriter(clientIp) ?? 'unknown',
    nowMs
  );
}

/**
 * Stores a pushed authorization request server-side in `uts.pushed_authorization_requests` and
 * returns a short opaque RFC 9126 `request_uri` (77 chars total: 34-char URN prefix + 43-char
 * random id). When `dpopProof` is given, proof `jti` consumption and row insertion run in one
 * transaction so a retryable store error never burns the proof `jti`.
 */
export async function storePushedRequestUri(
  grants: GrantsAccess,
  clientId: string,
  params: URLSearchParams,
  nowMs: number,
  dpopProof?: JtiUse
): Promise<{ status: 'stored'; requestUri: string } | { status: 'dpop_replayed' }> {
  const expiresAt = new Date(nowMs + UTS_PAR_EXPIRES_IN_SECONDS * 1000);
  const serialized = params.toString();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const id = randomCredential();
    const requestHash = await sha256(id);
    const result = await grants(store =>
      store.storePushedRequest({
        requestHash,
        clientId,
        params: serialized,
        expiresAt,
        ...(dpopProof !== undefined ? { dpopProof } : {}),
      })
    );
    if (result === 'stored') {
      return { status: 'stored', requestUri: `${UTS_PAR_REQUEST_URI_PREFIX}${id}` };
    }
    if (result === 'dpop_replayed') {
      return { status: 'dpop_replayed' };
    }
  }
  throw new Error('pushed request hash collision');
}

export type PushedRequestResolution =
  | { status: 'resolved'; params: URLSearchParams }
  /** Unknown, expired, replayed, or pushed by another client: one answer for all, no oracle. */
  | { status: 'refused' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'unavailable' }
  | { status: 'failed' };

/**
 * Resolves `requestUri` for `clientId` and spends it atomically (RFC 9126 section 4) from
 * `uts.pushed_authorization_requests`.
 */
export async function resolvePushedRequest(
  grants: GrantsAccess,
  clientId: string,
  requestUri: string,
  clientIp: string | null,
  nowMs: number
): Promise<PushedRequestResolution> {
  if (!isPushedRequestUri(requestUri)) return { status: 'refused' };
  const suffix = requestUri.slice(UTS_PAR_REQUEST_URI_PREFIX.length);
  if (!OPAQUE_ID_PATTERN.test(suffix)) return { status: 'refused' };

  const retryAfterSeconds = windowRetryAfter(
    resolutionWindows,
    RESOLUTIONS_PER_NETWORK,
    anonymousWriter(clientIp) ?? 'unknown',
    nowMs
  );
  if (retryAfterSeconds !== null) return { status: 'rate_limited', retryAfterSeconds };
  try {
    const requestHash = await sha256(suffix);
    const storedParams = await grants(store =>
      store.consumePushedRequest({ requestHash, clientId })
    );
    return storedParams !== null
      ? { status: 'resolved', params: new URLSearchParams(storedParams) }
      : { status: 'refused' };
  } catch (error) {
    return classifyFailure(error, 'authorize') === 'retryable'
      ? { status: 'unavailable' }
      : { status: 'failed' };
  }
}
