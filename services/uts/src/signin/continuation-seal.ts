import { Buffer } from 'node:buffer';

const IV_BYTES = 12;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function sealKey(hashKey: Uint8Array, label: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', hashKey, 'HKDF', false, ['deriveKey']);
  return await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: label },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function sealContinuation(hashKey: Uint8Array, purpose: string, value: string) {
  const label = encoder.encode(purpose);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: label },
    await sealKey(hashKey, label),
    encoder.encode(value)
  );
  return Buffer.concat([iv, new Uint8Array(sealed)]).toString('base64url');
}

export async function openContinuation(hashKey: Uint8Array, purpose: string, sealed: string) {
  const bytes = Buffer.from(sealed, 'base64url');
  if (bytes.length <= IV_BYTES) return null;
  const label = encoder.encode(purpose);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, IV_BYTES), additionalData: label },
      await sealKey(hashKey, label),
      bytes.subarray(IV_BYTES)
    );
    return decoder.decode(plain);
  } catch {
    return null;
  }
}
