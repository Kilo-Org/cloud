import { UTS_PAR_EXPIRES_IN_SECONDS, UTS_PAR_REQUEST_URI_PREFIX } from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { GrantsAccess } from '../grants/store';
import { openContinuation, sealContinuation } from '../signin/continuation-seal';
import { randomCredential, sha256 } from '../token/credentials';
import { classifyFailure } from './errors';

/**
 * RFC 9126 pushed authorization requests. A pushed request is sealed into its own `request_uri`
 * (AES-GCM under the server key, `uts.par.request.v1`), so no table holds it: the URI carries the
 * client id, the validated parameters, a random id and the expiry. `/authorize` opens it once: the
 * id goes into the `dpop_proofs` single-use ledger under a fixed 32-byte namespace that no key
 * thumbprint can equal, so a replayed URI is refused, and the ledger's maintenance deletes the row
 * after the URI expires.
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

/** The pushed parameters a sealed URI may carry, so the URI stays well under URL limits. */
export const MAX_PUSHED_PARAMS_LENGTH = 8 * 1024;

const PushedRequestSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  clientId: z.string().min(1),
  /** Unix seconds after which the URI is refused. */
  exp: z.number().int().positive(),
  params: z.string().max(MAX_PUSHED_PARAMS_LENGTH),
});

export function isPushedRequestUri(value: string): boolean {
  return value.startsWith(UTS_PAR_REQUEST_URI_PREFIX);
}

/** The `request_uri` of `params`, pushed by `clientId`, valid for `UTS_PAR_EXPIRES_IN_SECONDS`. */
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
  | { status: 'unavailable' }
  | { status: 'failed' };

/**
 * Opens `requestUri` for `clientId` and spends it (RFC 9126 section 4). The id is spent only after
 * the client and expiry checks pass, so a client that names another's URI cannot use it up.
 */
export async function resolvePushedRequest(
  sealKey: SealKey | undefined,
  grants: GrantsAccess,
  clientId: string,
  requestUri: string,
  nowMs: number
): Promise<PushedRequestResolution> {
  if (sealKey?.status === 'unavailable') return { status: 'unavailable' };
  if (sealKey === undefined || !isPushedRequestUri(requestUri)) return { status: 'refused' };
  const sealed = requestUri.slice(UTS_PAR_REQUEST_URI_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(sealed)) return { status: 'refused' };
  const plain = await openContinuation(sealKey.key, PURPOSE, sealed);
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
  let fresh: boolean;
  try {
    const jkt = await sha256(LEDGER_NAMESPACE);
    fresh = await grants(store =>
      store.consumeJti({ jkt, jti: pushed.data.id, expiresAt: new Date(pushed.data.exp * 1000) })
    );
  } catch (error) {
    return classifyFailure(error, 'authorize') === 'retryable'
      ? { status: 'unavailable' }
      : { status: 'failed' };
  }
  return fresh
    ? { status: 'resolved', params: new URLSearchParams(pushed.data.params) }
    : { status: 'refused' };
}
