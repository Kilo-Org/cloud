import { Buffer } from 'node:buffer';

const V2 = Uint8Array.of(2);
const IV_BYTES = 12;
const TAG_BYTES = 16;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type SealHash = 'SHA-384' | 'SHA-256';

async function sealKey(hashKey: Uint8Array, label: Uint8Array, hash: SealHash): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', hashKey, 'HKDF', false, ['deriveKey']);
  return await crypto.subtle.deriveKey(
    { name: 'HKDF', hash, salt: new Uint8Array(0), info: label },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encrypt(hashKey: Uint8Array, purpose: string, value: string, hash: SealHash) {
  const label = encoder.encode(purpose);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: label },
    await sealKey(hashKey, label, hash),
    encoder.encode(value)
  );
  const ciphertext = new Uint8Array(sealed);
  return Buffer.concat(hash === 'SHA-384' ? [V2, iv, ciphertext] : [iv, ciphertext]).toString(
    'base64url'
  );
}

// Keep writing v1 until every rollback target can open v2.
export function sealContinuation(hashKey: Uint8Array, purpose: string, value: string) {
  return encrypt(hashKey, purpose, value, 'SHA-256');
}

export function sealContinuationV2(hashKey: Uint8Array, purpose: string, value: string) {
  return encrypt(hashKey, purpose, value, 'SHA-384');
}

async function decrypt(hashKey: Uint8Array, label: Uint8Array, hash: SealHash, bytes: Uint8Array) {
  if (bytes.length < IV_BYTES + TAG_BYTES) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES), additionalData: label },
      await sealKey(hashKey, label, hash),
      bytes.subarray(IV_BYTES)
    );
    return decoder.decode(plain);
  } catch {
    return null;
  }
}

export async function openContinuation(hashKey: Uint8Array, purpose: string, sealed: string) {
  const bytes = Buffer.from(sealed, 'base64url');
  if (bytes.toString('base64url') !== sealed) return null;
  const label = encoder.encode(purpose);
  if (bytes[0] === V2[0]) {
    const plain = await decrypt(hashKey, label, 'SHA-384', bytes.subarray(V2.length));
    if (plain !== null) return plain;
  }
  // An unversioned IV can start with the v2 byte. Authenticate the entire legacy
  // envelope, never the stripped v2 body, under the old key.
  return await decrypt(hashKey, label, 'SHA-256', bytes);
}
