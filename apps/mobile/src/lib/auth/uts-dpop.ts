import { p256, p384 } from '@noble/curves/nist.js';
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js';
import {
  CryptoDigestAlgorithm,
  CryptoEncoding,
  digestStringAsync,
  getRandomBytesAsync,
  randomUUID,
} from 'expo-crypto';

import { subscribeToProtectedDataChange } from '@/lib/protected-data';
import { currentAuthEpoch, subscribeAuthEpochChange } from './auth-epoch';
import { isSignOutActive, subscribeSignOutActive } from './sign-out-state';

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

const P384_KEY_BYTES = 48;
const DPOP_MATERIAL_CACHE_MAX_ENTRIES = 4;
const DPOP_MATERIAL_CACHE_TTL_MS = 30 * 60 * 1000;
const textEncoder = new TextEncoder();

type DpopMaterial = {
  readonly sk: Uint8Array;
  readonly isP384: boolean;
  readonly header: string;
  readonly thumbprintPromise: Promise<string>;
  readonly expiresAt: number;
};

const dpopMaterialCache = new Map<string, DpopMaterial>();
let observedAuthEpoch = currentAuthEpoch();

export function clearDpopMaterialCache(): void {
  dpopMaterialCache.clear();
  observedAuthEpoch = currentAuthEpoch();
}

subscribeToProtectedDataChange(() => {
  clearDpopMaterialCache();
});

subscribeAuthEpochChange(() => {
  dpopMaterialCache.clear();
  observedAuthEpoch = currentAuthEpoch();
});

subscribeSignOutActive(() => {
  // Clear on both edges so a teardown that minted a token while sign-out was
  // active cannot leave account material behind once the transition settles.
  clearDpopMaterialCache();
});

export async function createDpopKey(): Promise<string> {
  // Noble's NIST P-384 key derivation takes a 72-byte seed. Expo supplies
  // native randomness even in development builds.
  const seed = await getRandomBytesAsync(72);
  clearDpopMaterialCache();
  return bytesToHex(p384.utils.randomSecretKey(seed));
}

function publicJwk(key: Uint8Array) {
  if (key.length === P384_KEY_BYTES) {
    const point = p384.getPublicKey(key, false);
    return {
      crv: 'P-384',
      kty: 'EC',
      x: base64url(point.subarray(1, 49)),
      y: base64url(point.subarray(49)),
    };
  }
  const point = p256.getPublicKey(key, false);
  return {
    crv: 'P-256',
    kty: 'EC',
    x: base64url(point.subarray(1, 33)),
    y: base64url(point.subarray(33)),
  };
}

async function swallowRejection(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // Callers observe the rejection; this keeps an unawaited promise from
    // surfacing as an unhandled rejection.
  }
}

type ThumbprintFlight = { promise: Promise<string> | undefined };

function createThumbprintPromise(key: string, jwkJson: string): Promise<string> {
  const flight: ThumbprintFlight = { promise: undefined };
  const promise: Promise<string> = (async () => {
    try {
      return await sha256Base64url(jwkJson);
    } catch (error) {
      if (dpopMaterialCache.get(key)?.thumbprintPromise === flight.promise) {
        dpopMaterialCache.delete(key);
      }
      throw error;
    }
  })();
  flight.promise = promise;
  void swallowRejection(promise);
  return promise;
}

function buildDpopMaterial(key: string, now: number): DpopMaterial {
  const sk = hexToBytes(key);
  const isP384 = sk.length === P384_KEY_BYTES;
  const alg = isP384 ? 'ES384' : 'ES256';
  const jwk = publicJwk(sk);
  // Property order is RFC 7638's lexicographic order.
  const jwkJson = JSON.stringify(jwk);
  const header = unpadBase64(btoa(JSON.stringify({ typ: 'dpop+jwt', alg, jwk })));
  const thumbprintPromise = createThumbprintPromise(key, jwkJson);
  return {
    sk,
    isP384,
    header,
    thumbprintPromise,
    expiresAt: now + DPOP_MATERIAL_CACHE_TTL_MS,
  };
}

function getDpopMaterial(key: string): DpopMaterial {
  const epoch = currentAuthEpoch();
  if (epoch !== observedAuthEpoch) {
    observedAuthEpoch = epoch;
    dpopMaterialCache.clear();
  }
  if (isSignOutActive()) {
    dpopMaterialCache.clear();
  }
  const now = Date.now();
  const cached = dpopMaterialCache.get(key);
  if (cached !== undefined) {
    if (cached.expiresAt > now) {
      // Refresh recency so the least recently used key is evicted first.
      dpopMaterialCache.delete(key);
      dpopMaterialCache.set(key, cached);
      return cached;
    }
    dpopMaterialCache.delete(key);
  }
  for (const [cachedKey, entry] of dpopMaterialCache) {
    if (entry.expiresAt <= now) {
      dpopMaterialCache.delete(cachedKey);
    }
  }
  while (dpopMaterialCache.size >= DPOP_MATERIAL_CACHE_MAX_ENTRIES) {
    const oldest = dpopMaterialCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    dpopMaterialCache.delete(oldest);
  }
  const material = buildDpopMaterial(key, now);
  // Sign-out teardown may mint an activity-token proof while the fence is
  // active; serve it without retaining the leaving account's private key.
  if (!isSignOutActive()) {
    dpopMaterialCache.set(key, material);
  }
  return material;
}

export function dpopThumbprint(key: string): Promise<string> {
  return getDpopMaterial(key).thumbprintPromise;
}

export function dpopProof(key: string, endpoint: string, serverNonce?: string): string {
  const { sk, isP384, header } = getDpopMaterial(key);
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
  const curve = isP384 ? p384 : p256;
  const signature = curve.sign(textEncoder.encode(message), sk, { format: 'compact' });
  return `${message}.${base64url(signature)}`;
}
