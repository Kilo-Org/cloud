import { Buffer } from 'node:buffer';

/**
 * Stateless DPoP server nonces (RFC 9449, section 8). A nonce is `<bucket>.<tag>`: the 5-minute
 * time bucket it was issued in and an HMAC-SHA256 tag over a domain-separated message, so any
 * isolate verifies it without a database write. A nonce of the current or the previous bucket is
 * accepted, so a nonce lives 5 to 10 minutes.
 */

export const DPOP_NONCE_BUCKET_SECONDS = 300;
const DOMAIN = 'uts-dpop-nonce-v1';
const NONCE_PATTERN = /^([0-9]{1,12})\.([A-Za-z0-9_-]{43})$/;

/**
 * The nonce key and enforcement. The key is the `UTS_DO_RPC_HMAC_KEY` Worker secret; the domain
 * label separates its nonce tags from every DO RPC tag. `strict` refuses a proof without a nonce;
 * otherwise only a proof that carries a nonce has it checked.
 */
export type DpopNonceConfig = { key: string; strict: boolean };

const importedKeys = new WeakMap<DpopNonceConfig, Promise<CryptoKey>>();

function hmacKey(config: DpopNonceConfig): Promise<CryptoKey> {
  let held = importedKeys.get(config);
  if (held === undefined) {
    held = crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(config.key),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify']
    );
    importedKeys.set(config, held);
  }
  return held;
}

function message(bucket: number): Uint8Array {
  return new TextEncoder().encode(`${DOMAIN}\n${bucket}`);
}

/** A fresh nonce of the current bucket. */
export async function issueDpopNonce(config: DpopNonceConfig, nowSeconds: number): Promise<string> {
  const bucket = Math.floor(nowSeconds / DPOP_NONCE_BUCKET_SECONDS);
  const tag = await crypto.subtle.sign('HMAC', await hmacKey(config), message(bucket));
  return `${bucket}.${Buffer.from(tag).toString('base64url')}`;
}

/** True for an untampered nonce of the current or the previous bucket. */
export async function dpopNonceIsValid(
  config: DpopNonceConfig,
  nonce: string,
  nowSeconds: number
): Promise<boolean> {
  const match = NONCE_PATTERN.exec(nonce);
  if (match === null) return false;
  const bucket = Number(match[1]);
  const current = Math.floor(nowSeconds / DPOP_NONCE_BUCKET_SECONDS);
  if (bucket !== current && bucket !== current - 1) return false;
  return await crypto.subtle.verify(
    'HMAC',
    await hmacKey(config),
    Buffer.from(match[2], 'base64url'),
    message(bucket)
  );
}

/** Adds a fresh `DPoP-Nonce` to a DPoP endpoint's answer unless it carries one already. */
export async function withDpopNonce(
  response: Response,
  config: DpopNonceConfig | undefined,
  nowSeconds: number
): Promise<Response> {
  if (config === undefined || response.headers.has('DPoP-Nonce')) return response;
  const headers = new Headers(response.headers);
  headers.set('DPoP-Nonce', await issueDpopNonce(config, nowSeconds));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
