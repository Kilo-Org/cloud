import { UTS_PAR_EXPIRES_IN_SECONDS, UTS_PAR_REQUEST_URI_PREFIX } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { CLIENT_ASSERTION_SKEW_SECONDS, type JtiUse } from '../bff/client-auth';
import type { GrantsAccess } from '../grants/store';
import { openContinuation, sealContinuation } from '../signin/continuation-seal';
import { anonymousWriter } from '../signin/network';
import { randomCredential, sha256 } from '../token/credentials';
import { type Window, windowRetryAfter } from '../windows';
import { classifyFailure } from './errors';

/**
 * RFC 9126 pushed authorization requests. `POST /par` stores the validated request parameters in
 * `uts.pushed_authorization_requests` keyed by the SHA-256 of a 43-char random opaque id and
 * returns a short `urn:ietf:params:oauth:request_uri:<id>` URI. `/authorize` atomically consumes
 * the row once for the matching `client_id` before expiry; `maintainOAuthRows` prunes expired
 * rows. Legacy AES-GCM sealed URIs remain resolvable while `sealKey` is configured during rollout.
 */

const PURPOSE = 'uts.par.request.v1';
/** The ledger namespace of pushed request ids (`dpop_proofs.jkt`). */
const LEDGER_NAMESPACE = 'uts.par.request_uri.v1';

/**
 * The server seal key (`SIGNIN_EMAIL_HASH_KEY`) as `/authorize` and `/par` see it: `on` with the
 * key, or `unavailable` while STS gave no usable bundle, so a caller answers a retryable 503. A
 * deployment without the key passes none.
 */
export type SealKey = { status: 'on'; key: Uint8Array } | { status: 'unavailable' };

/**
 * The pushed parameters a sealed URI may carry: the expanded request goes back through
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

const PushedRequestSchema = z.strictObject({
  id: z.string().regex(OPAQUE_ID_PATTERN),
  clientId: z.string().min(1),
  /** Unix seconds after which the URI is refused. */
  exp: z.number().int().positive(),
  params: z.string().max(MAX_PUSHED_PARAMS_LENGTH),
});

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

/** Legacy AES-GCM sealed `request_uri` builder kept for zero-downtime rollover tests. */
export async function sealPushedRequest(
  key: Uint8Array,
  clientId: string,
  params: URLSearchParams,
  nowMs: number
): Promise<string> {
  const sealed = await sealContinuation(
    key,
    PURPOSE,
    JSON.stringify({
      id: randomCredential(),
      clientId,
      exp: Math.floor(nowMs / 1000) + UTS_PAR_EXPIRES_IN_SECONDS,
      params: params.toString(),
    })
  );
  return `${UTS_PAR_REQUEST_URI_PREFIX}${sealed}`;
}

export type PushedRequestResolution =
  | { status: 'resolved'; params: URLSearchParams }
  /** Unknown, expired, replayed, or pushed by another client: one answer for all, no oracle. */
  | { status: 'refused' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'unavailable' }
  | { status: 'failed' };

/**
 * Resolves `requestUri` for `clientId` and spends it atomically (RFC 9126 section 4).
 * - Short 43-char opaque URIs are consumed directly from `uts.pushed_authorization_requests`.
 * - Longer legacy AES-GCM sealed URIs remain accepted during zero-downtime rollouts while
 *   `sealKey` is configured.
 */
export async function resolvePushedRequest(
  sealKey: SealKey | undefined,
  grants: GrantsAccess,
  clientId: string,
  requestUri: string,
  clientIp: string | null,
  nowMs: number
): Promise<PushedRequestResolution> {
  if (!isPushedRequestUri(requestUri)) return { status: 'refused' };
  const suffix = requestUri.slice(UTS_PAR_REQUEST_URI_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(suffix)) return { status: 'refused' };

  if (OPAQUE_ID_PATTERN.test(suffix)) {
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

  // Legacy sealed request_uri drain path.
  if (sealKey?.status === 'unavailable') return { status: 'unavailable' };
  if (sealKey === undefined) return { status: 'refused' };
  const plain = await openContinuation(sealKey.key, PURPOSE, suffix);
  if (plain === null) return { status: 'refused' };
  let value: unknown;
  try {
    value = JSON.parse(plain);
  } catch {
    return { status: 'refused' };
  }
  const pushed = PushedRequestSchema.safeParse(value);
  if (!pushed.success || pushed.data.clientId !== clientId || pushed.data.exp * 1000 <= nowMs) {
    return { status: 'refused' };
  }
  const retryAfterSeconds = windowRetryAfter(
    resolutionWindows,
    RESOLUTIONS_PER_NETWORK,
    anonymousWriter(clientIp) ?? 'unknown',
    nowMs
  );
  if (retryAfterSeconds !== null) return { status: 'rate_limited', retryAfterSeconds };
  const expiresAt = new Date((pushed.data.exp + CLIENT_ASSERTION_SKEW_SECONDS) * 1000);
  let fresh: boolean;
  try {
    const jkt = await sha256(LEDGER_NAMESPACE);
    fresh = await grants(store => store.consumeJti({ jkt, jti: pushed.data.id, expiresAt }));
  } catch (error) {
    return classifyFailure(error, 'authorize') === 'retryable'
      ? { status: 'unavailable' }
      : { status: 'failed' };
  }
  return fresh
    ? { status: 'resolved', params: new URLSearchParams(pushed.data.params) }
    : { status: 'refused' };
}
