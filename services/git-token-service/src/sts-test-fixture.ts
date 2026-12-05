import type { BundleBinding } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import { testBundle } from '../../sts/test/worker-bundle-fixture';
import type { GitTokenServiceSecretName } from './secrets';

/**
 * The STS SecretsBroker fixture: the bundle the service reads and a mint that answers
 * `unavailable` unless a test supplies its own.
 */
export function testSts(
  values: Partial<Record<GitTokenServiceSecretName, string>>
): BundleBinding & MintBinding {
  return {
    getBundle: async () => testBundle('git-token-service', values),
    mintTokens: async () => ({ status: 'unavailable', retryAfterSeconds: 30 }),
  };
}
