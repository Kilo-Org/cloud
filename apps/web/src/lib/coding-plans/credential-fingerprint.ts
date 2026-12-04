import 'server-only';

import { createHmac } from 'node:crypto';

export function codingPlanCredentialFingerprint(fingerprintKey: string, apiKey: string): string {
  if (!fingerprintKey) {
    throw new Error('BYOK encryption is not configured');
  }

  // Keyed API-key fingerprint for duplicate detection, not password storage.
  return createHmac('sha256', fingerprintKey).update(apiKey).digest('hex');
}
