import { describe, expect, it } from 'vitest';
import {
  CALLBACK_CAPABILITY_TTL_MS,
  hashCallbackCapability,
  issueCallbackCapability,
  presentedCapabilityHash,
} from './callback-capability';

describe('callback capability', () => {
  it('issues 256 random bits as unpadded base64url with its SHA-256 hash and expiry', async () => {
    const now = 1_800_000_000_000;
    const first = await issueCallbackCapability(now);
    const second = await issueCallbackCapability(now);
    expect(first.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.value).not.toBe(second.value);
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.hash).toBe(await hashCallbackCapability(first.value));
    expect(first.expiresAt).toBe(now + CALLBACK_CAPABILITY_TTL_MS);
  });

  it('hashes only a well-formed presented value', async () => {
    const issued = await issueCallbackCapability();
    expect(await presentedCapabilityHash(issued.value)).toBe(issued.hash);
    for (const value of [
      undefined,
      '',
      'short',
      `${issued.value}=`,
      `${issued.value}A`,
      '+'.repeat(43),
    ]) {
      expect(await presentedCapabilityHash(value)).toBeNull();
    }
  });
});
