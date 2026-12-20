import { Buffer } from 'node:buffer';
import { hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  openContinuation,
  sealContinuation,
  sealContinuationV2,
} from '../../src/signin/continuation-seal';

const key = new Uint8Array(32).fill(1);
const purpose = 'uts.par.request.v1';
const label = Buffer.from(purpose);
const value = 'in-flight request';

function referenceKey(hash: 'sha256' | 'sha384') {
  const raw = hkdfSync(hash, key, '', label, 32);
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function legacySeal(firstByte: number) {
  const iv = new Uint8Array(12);
  iv[0] = firstByte;
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: label },
    await referenceKey('sha256'),
    Buffer.from(value)
  );
  return Buffer.concat([iv, new Uint8Array(ciphertext)]).toString('base64url');
}

describe('continuation seals', () => {
  it('keeps production seals readable by the unversioned SHA-256 reader during rollout', async () => {
    const sealed = await sealContinuation(key, purpose, value);
    const bytes = Buffer.from(sealed, 'base64url');
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: label },
      await referenceKey('sha256'),
      bytes.subarray(12)
    );
    expect(Buffer.from(plain).toString()).toBe(value);
    expect(await openContinuation(key, purpose, sealed)).toBe(value);
  });

  it('writes v2 with HKDF-SHA-384 and AES-256-GCM, not the legacy key', async () => {
    const sealed = await sealContinuationV2(key, purpose, value);
    expect(await openContinuation(key, purpose, sealed)).toBe(value);
    const bytes = Buffer.from(sealed, 'base64url');
    expect(bytes[0]).toBe(2);
    const params = { name: 'AES-GCM', iv: bytes.subarray(1, 13), additionalData: label };
    const ciphertext = bytes.subarray(13);
    const current = await referenceKey('sha384');
    const plain = await crypto.subtle.decrypt(params, current, ciphertext);
    expect(Buffer.from(plain).toString()).toBe(value);
    await expect(
      crypto.subtle.decrypt(params, await referenceKey('sha256'), ciphertext)
    ).rejects.toMatchObject({ name: 'OperationError' });
    await expect(
      crypto.subtle.decrypt(
        { ...params, additionalData: Buffer.from('other') },
        current,
        ciphertext
      )
    ).rejects.toMatchObject({ name: 'OperationError' });
  });

  it.each([0, 2])('opens an unversioned SHA-256 seal with IV first byte %i', async firstByte => {
    const sealed = await legacySeal(firstByte);
    expect(await openContinuation(key, purpose, sealed)).toBe(value);
    const tagged = Buffer.concat([Uint8Array.of(2), Buffer.from(sealed, 'base64url')]);
    expect(await openContinuation(key, purpose, tagged.toString('base64url'))).toBeNull();
  });

  it('rejects altered envelopes, wrong keys and wrong purposes in both formats', async () => {
    const v2 = await sealContinuationV2(key, purpose, value);
    for (const sealed of [v2, await legacySeal(2)]) {
      expect(await openContinuation(new Uint8Array(32), purpose, sealed)).toBeNull();
      expect(await openContinuation(key, 'uts.oidc.reauth.v1', sealed)).toBeNull();
      expect(await openContinuation(key, purpose, `${sealed}*`)).toBeNull();
      const bytes = Buffer.from(sealed, 'base64url');
      for (const offset of [0, 1, 13, bytes.length - 1]) {
        const altered = Buffer.from(bytes);
        altered[offset] ^= 1;
        expect(await openContinuation(key, purpose, altered.toString('base64url'))).toBeNull();
      }
    }
  });
});
