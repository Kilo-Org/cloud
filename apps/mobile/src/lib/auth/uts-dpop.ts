import { p256 } from '@noble/curves/nist.js';
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js';
import {
  CryptoDigestAlgorithm,
  CryptoEncoding,
  digestStringAsync,
  getRandomBytesAsync,
  randomUUID,
} from 'expo-crypto';

function unpadBase64(value: string): string {
  return value.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function base64url(bytes: Uint8Array): string {
  return unpadBase64(btoa(String.fromCodePoint(...bytes)));
}

export async function randomOAuthValue(): Promise<string> {
  return base64url(await getRandomBytesAsync(32));
}

export async function sha256Base64url(input: string): Promise<string> {
  const hash = await digestStringAsync(CryptoDigestAlgorithm.SHA256, input, {
    encoding: CryptoEncoding.BASE64,
  });
  return unpadBase64(hash);
}

export async function createDpopKey(): Promise<string> {
  // Noble's NIST P-256 key derivation takes a 48-byte seed. Expo supplies
  // native randomness even in development builds.
  const seed = await getRandomBytesAsync(48);
  return bytesToHex(p256.utils.randomSecretKey(seed));
}

function publicJwk(key: Uint8Array) {
  const point = p256.getPublicKey(key, false);
  return {
    crv: 'P-256',
    kty: 'EC',
    x: base64url(point.subarray(1, 33)),
    y: base64url(point.subarray(33)),
  };
}

export async function dpopThumbprint(key: string): Promise<string> {
  // Property order is RFC 7638's lexicographic order.
  const thumbprint = await sha256Base64url(JSON.stringify(publicJwk(hexToBytes(key))));
  return thumbprint;
}

export function dpopProof(key: string, endpoint: string, serverNonce?: string): string {
  const sk = hexToBytes(key);
  const header = unpadBase64(
    btoa(JSON.stringify({ typ: 'dpop+jwt', alg: 'ES256', jwk: publicJwk(sk) }))
  );
  const payload = unpadBase64(
    btoa(
      JSON.stringify({
        htm: 'POST',
        htu: endpoint,
        iat: Math.floor(Date.now() / 1000),
        jti: randomUUID(),
        ...(serverNonce === undefined ? {} : { nonce: serverNonce }),
      })
    )
  );
  const message = `${header}.${payload}`;
  const signature = p256.sign(new TextEncoder().encode(message), sk, { format: 'compact' });
  return `${message}.${base64url(signature)}`;
}
