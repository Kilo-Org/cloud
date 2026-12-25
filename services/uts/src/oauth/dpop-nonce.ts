import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import { directDoRpcSigningKey } from '../dos/rpc-auth';
import type { UtsConfig } from '../env';
import type { SecretsEnv } from '../secrets';

/**
 * Stateless DPoP server nonces (RFC 9449, section 8). A nonce is `<bucket>.<tag>`: the 5-minute
 * time bucket it was issued in and an HMAC-SHA256 tag over a domain-separated message, so any
 * isolate verifies it without a database write. A nonce of the current bucket or one of the
 * previous three buckets is accepted, so a nonce lives 15 to 20 minutes, covering the 10-minute
 * access-token lifetime between refreshes.
 */

export const DPOP_NONCE_BUCKET_SECONDS = 300;
export const DPOP_NONCE_ACCEPTED_PAST_BUCKETS = 3;
const DOMAIN = 'uts-dpop-nonce-v1';
const NONCE_PATTERN = /^([0-9]{1,12})\.([A-Za-z0-9_-]{43})$/;

/**
 * The nonce key and enforcement. The key is the direct `UTS_DO_RPC_HMAC_KEY` Worker secret, never
 * the STS bundle, so a refresh never reads STS; the domain label separates its nonce tags from
 * every DO RPC tag. `strict` refuses a proof without a nonce; otherwise only a proof that carries
 * a nonce has it checked.
 */
export type DpopNonceConfig = { key: CryptoKey; strict: boolean };

/**
 * One request's nonce handling. `off`: no key and not strict, so no nonce is issued or checked.
 * `unavailable`: strict but no valid direct key, so a first-party proof fails closed (503).
 */
export type DpopNonceState =
  | { status: 'off' }
  | { status: 'unavailable' }
  | ({ status: 'on' } & DpopNonceConfig);

/** One request's memoized nonce handling (`OAuthDeps.dpopNonce`). */
export type DpopNonceRead = () => Promise<DpopNonceState>;

/** Resolves the nonce key from the direct Worker secret alone, with no STS read. */
export async function readDpopNonce(
  env: Pick<SecretsEnv, 'UTS_DO_RPC_HMAC_KEY'>,
  config: Pick<UtsConfig, 'dpopNonceStrict'>
): Promise<DpopNonceState> {
  const key = await directDoRpcSigningKey(env);
  const strict = config.dpopNonceStrict === true;
  if (key !== null) return { status: 'on', key, strict };
  if (!strict) return { status: 'off' };
  console.error(JSON.stringify({ event: 'uts.dpop.nonce_key_unavailable' }));
  return { status: 'unavailable' };
}

async function tagOf(key: CryptoKey, bucket: number): Promise<Uint8Array> {
  const message = new TextEncoder().encode(`${DOMAIN}\n${bucket}`);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
}

/** A fresh nonce of the current bucket. */
export async function issueDpopNonce(config: DpopNonceConfig, nowSeconds: number): Promise<string> {
  const bucket = Math.floor(nowSeconds / DPOP_NONCE_BUCKET_SECONDS);
  return `${bucket}.${Buffer.from(await tagOf(config.key, bucket)).toString('base64url')}`;
}

/** True for an untampered nonce of the current or one of the previous three buckets. */
export async function dpopNonceIsValid(
  config: DpopNonceConfig,
  nonce: string,
  nowSeconds: number
): Promise<boolean> {
  const match = NONCE_PATTERN.exec(nonce);
  if (match === null) return false;
  const bucket = Number(match[1]);
  const current = Math.floor(nowSeconds / DPOP_NONCE_BUCKET_SECONDS);
  if (bucket > current || current - bucket > DPOP_NONCE_ACCEPTED_PAST_BUCKETS) return false;
  const presented = Buffer.from(match[2], 'base64url');
  const expected = await tagOf(config.key, bucket);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** Adds a fresh `DPoP-Nonce` to a DPoP endpoint's answer unless it carries one already. */
export async function withDpopNonce(
  response: Response,
  nonce: DpopNonceState,
  nowSeconds: number
): Promise<Response> {
  if (nonce.status !== 'on' || response.headers.has('DPoP-Nonce')) return response;
  const headers = new Headers(response.headers);
  headers.set('DPoP-Nonce', await issueDpopNonce(nonce, nowSeconds));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
