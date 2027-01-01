import { Buffer } from 'node:buffer';

const V2 = Uint8Array.of(2);
const IV_BYTES = 12;
const TAG_BYTES = 16;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function sealKey(hashKey: Uint8Array, label: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', hashKey, 'HKDF', false, ['deriveKey']);
  return await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-384', salt: new Uint8Array(0), info: label },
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
  return Buffer.concat([V2, iv, new Uint8Array(sealed)]).toString('base64url');
}

export async function openContinuation(hashKey: Uint8Array, purpose: string, sealed: string) {
  const bytes = Buffer.from(sealed, 'base64url');
  if (bytes[0] !== V2[0] || bytes.length < V2.length + IV_BYTES + TAG_BYTES) return null;
  if (bytes.toString('base64url') !== sealed) return null;
  const label = encoder.encode(purpose);
  const body = bytes.subarray(V2.length);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: body.subarray(0, IV_BYTES), additionalData: label },
      await sealKey(hashKey, label),
      body.subarray(IV_BYTES)
    );
    return decoder.decode(plain);
  } catch {
    return null;
  }
}
