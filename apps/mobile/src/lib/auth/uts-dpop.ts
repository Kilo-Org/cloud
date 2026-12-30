import { p256, p384 } from '@noble/curves/nist.js';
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

export type LoadedDpopModule = {
  clearDpopKeyCache(): void;
  dpopProof(key: string, endpoint: string, serverNonce?: string): string;
};

const P384_KEY_BYTES = 48;
const DPOP_KEY_CACHE_MAX_ENTRIES = 4;
const DPOP_KEY_CACHE_TTL_MS = 10 * 60 * 1000;
const textEncoder = new TextEncoder();

type DpopPublicJwk =
  | { crv: 'P-384'; kty: 'EC'; x: string; y: string }
  | { crv: 'P-256'; kty: 'EC'; x: string; y: string };

type DpopKeyMaterial = {
  readonly isP384: boolean;
  readonly jwk: DpopPublicJwk;
  readonly jwkJson: string;
  readonly header: string;
  thumbprint?: Promise<string>;
};

type CachedDpopKeyMaterial = {
  readonly material: DpopKeyMaterial;
  readonly expiresAt: number;
};

const dpopKeyCache = new Map<string, CachedDpopKeyMaterial>();
let dpopKeyCacheGeneration = 0;

export function clearDpopKeyCache(): void {
  dpopKeyCacheGeneration += 1;
  dpopKeyCache.clear();
}

export async function createDpopKey(): Promise<string> {
  // Noble's NIST P-384 key derivation takes a 72-byte seed. Expo supplies
  // native randomness even in development builds.
  const seed = await getRandomBytesAsync(72);
  return bytesToHex(p384.utils.randomSecretKey(seed));
}

function publicJwk(sk: Uint8Array, isP384: boolean): DpopPublicJwk {
  if (isP384) {
    const point = p384.getPublicKey(sk, false);
    return {
      crv: 'P-384',
      kty: 'EC',
      x: base64url(point.subarray(1, 49)),
      y: base64url(point.subarray(49)),
    };
  }
  const point = p256.getPublicKey(sk, false);
  return {
    crv: 'P-256',
    kty: 'EC',
    x: base64url(point.subarray(1, 33)),
    y: base64url(point.subarray(33)),
  };
}

function deriveDpopKeyMaterial(key: string): DpopKeyMaterial {
  const sk = hexToBytes(key);
  const isP384 = sk.length === P384_KEY_BYTES;
  // Property order is RFC 7638's lexicographic order.
  const jwk = publicJwk(sk, isP384);
  const jwkJson = JSON.stringify(jwk);
  const alg = isP384 ? 'ES384' : 'ES256';
  const header = unpadBase64(btoa(JSON.stringify({ typ: 'dpop+jwt', alg, jwk })));
  return { isP384, jwk, jwkJson, header };
}

function getDpopKeyMaterial(key: string): DpopKeyMaterial {
  const now = Date.now();
  const cached = dpopKeyCache.get(key);
  if (cached !== undefined) {
    if (now < cached.expiresAt) {
      // Refresh the LRU position on a hit.
      dpopKeyCache.delete(key);
      dpopKeyCache.set(key, cached);
      return cached.material;
    }
    dpopKeyCache.delete(key);
  }
  const material = deriveDpopKeyMaterial(key);
  dpopKeyCache.set(key, { material, expiresAt: now + DPOP_KEY_CACHE_TTL_MS });
  while (dpopKeyCache.size > DPOP_KEY_CACHE_MAX_ENTRIES) {
    const oldest = dpopKeyCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    dpopKeyCache.delete(oldest);
  }
  return material;
}

export async function dpopThumbprint(key: string): Promise<string> {
  const material = getDpopKeyMaterial(key);
  if (material.thumbprint !== undefined) {
    return material.thumbprint;
  }
  const generation = dpopKeyCacheGeneration;
  const promise = sha256Base64url(material.jwkJson);
  material.thumbprint = promise;
  try {
    return await promise;
  } catch (error) {
    if (generation === dpopKeyCacheGeneration) {
      const cached = dpopKeyCache.get(key);
      if (cached?.material === material && cached.material.thumbprint === promise) {
        cached.material.thumbprint = undefined;
      }
    }
    throw error;
  }
}

export function dpopProof(key: string, endpoint: string, serverNonce?: string): string {
  const material = getDpopKeyMaterial(key);
  const sk = hexToBytes(key);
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
  const message = `${material.header}.${payload}`;
  const curve = material.isP384 ? p384 : p256;
  const signature = curve.sign(textEncoder.encode(message), sk, { format: 'compact' });
  return `${message}.${base64url(signature)}`;
}
