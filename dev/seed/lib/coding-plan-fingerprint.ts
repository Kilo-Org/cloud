import { createHmac } from 'node:crypto';

export function requireCodingPlanFingerprintKey(
  env: Record<string, string | undefined> = process.env
): string {
  const keyBase64 = env.BYOK_ENCRYPTION_KEY;
  if (!keyBase64) {
    throw new Error('BYOK_ENCRYPTION_KEY is not configured');
  }

  if (Buffer.from(keyBase64, 'base64').length !== 32) {
    throw new Error('BYOK_ENCRYPTION_KEY must decode to 32 bytes');
  }

  return keyBase64;
}

/**
 * Matches the application's coding-plan credential fingerprint: HMAC-SHA256 keyed with the
 * raw BYOK_ENCRYPTION_KEY env string, not its base64-decoded bytes.
 */
export function codingPlanCredentialFingerprint(fingerprintKey: string, plaintext: string): string {
  return createHmac('sha256', fingerprintKey).update(plaintext).digest('hex');
}
