import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import { UTS_CLIENT_ATTESTATION_CHALLENGE_HEADER } from '@kilocode/uts-contracts';
import type { DpopNonceRead } from '../oauth/dpop-nonce';
import { oauthError, temporarilyUnavailable } from '../oauth/errors';
import { jsonResponse } from '../responses';
import type { ClientAttesters } from './client-attestation';

/**
 * Stateless challenges for OAuth 2.0 Attestation-Based Client Authentication
 * (draft-ietf-oauth-attestation-based-client-auth-11 section 7).
 *
 * A challenge is `<bucket>.<salt>.<tag>`: the 5-minute time bucket, 16 random base64url bytes,
 * and an HMAC-SHA256 tag over a domain-separated message keyed by the direct Worker secret
 * (`UTS_DO_RPC_HMAC_KEY`, read via `DpopNonceRead`). Any isolate verifies it without a database
 * write, and the domain label keeps its tags disjoint from DPoP nonces and DO RPC auth tags.
 * Challenges from the current or previous bucket are accepted (5 to 10 minutes).
 */

export const ATTESTATION_CHALLENGE_BUCKET_SECONDS = 300;
const DOMAIN = 'uts-client-attestation-challenge-v1';
const CHALLENGE_PATTERN =
  /^(0|[1-9][0-9]{0,11})\.([A-Za-z0-9_-]{21}[AQgw])\.([A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;

async function tagOf(key: CryptoKey, bucket: number, salt: string): Promise<Uint8Array> {
  const message = new TextEncoder().encode(`${DOMAIN}\n${bucket}\n${salt}`);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
}

/** Issues a fresh stateless attestation challenge for `nowSeconds`. */
export async function issueAttestationChallenge(
  key: CryptoKey,
  nowSeconds: number
): Promise<string> {
  const bucket = Math.floor(nowSeconds / ATTESTATION_CHALLENGE_BUCKET_SECONDS);
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const salt = Buffer.from(saltBytes).toString('base64url');
  const tag = Buffer.from(await tagOf(key, bucket, salt)).toString('base64url');
  return `${bucket}.${salt}.${tag}`;
}

/** True for an untampered attestation challenge from the current or previous 5-minute bucket. */
export async function attestationChallengeIsValid(
  key: CryptoKey,
  challenge: string,
  nowSeconds: number
): Promise<boolean> {
  const match = CHALLENGE_PATTERN.exec(challenge);
  if (match === null) return false;
  const bucket = Number(match[1]);
  const current = Math.floor(nowSeconds / ATTESTATION_CHALLENGE_BUCKET_SECONDS);
  if (bucket !== current && bucket !== current - 1) return false;
  const presented = Buffer.from(match[3], 'base64url');
  const expected = await tagOf(key, bucket, match[2]);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

export type AttestationChallengeDeps = {
  clientAttesters?: () => ClientAttesters;
  dpopNonce?: DpopNonceRead;
  nowSeconds?: () => number;
};

/**
 * `POST /attestation/challenge` (draft-ietf-oauth-attestation-based-client-auth-11 section 7):
 * returns a fresh stateless `attestation_challenge` in the JSON body and in the
 * `OAuth-Client-Attestation-Challenge` header. Returns `404` when `UTS_CLIENT_ATTESTERS` is not
 * ready, and `503` when the HMAC key is unavailable.
 */
export async function handleAttestationChallenge(
  request: Request,
  deps: AttestationChallengeDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  }
  if (deps.clientAttesters?.().status !== 'ready') {
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  const nonceState =
    deps.dpopNonce === undefined ? { status: 'off' as const } : await deps.dpopNonce();
  if (nonceState.status !== 'on') return temporarilyUnavailable();
  const nowSeconds = deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
  const challenge = await issueAttestationChallenge(nonceState.key, nowSeconds);
  return jsonResponse({ attestation_challenge: challenge }, 200, {
    [UTS_CLIENT_ATTESTATION_CHALLENGE_HEADER]: challenge,
  });
}
