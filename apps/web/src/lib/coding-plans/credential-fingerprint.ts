import 'server-only';

import { createHmac } from 'node:crypto';

/**
 * Keyed API-key fingerprint for duplicate detection, not password storage. `fingerprintKey` is
 * `BYOK_ENCRYPTION_KEY`, read per request by the caller, which reports an unset key in its own words.
 */
export function codingPlanCredentialFingerprint(fingerprintKey: string, apiKey: string): string {
  if (!fingerprintKey) {
    throw new Error('BYOK encryption is not configured');
  }

  return createHmac('sha256', fingerprintKey).update(apiKey).digest('hex');
}
