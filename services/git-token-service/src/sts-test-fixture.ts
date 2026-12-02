import type { BundleBinding } from '@kilocode/secrets-client';
import { testBundle } from '../../sts/test/worker-bundle-fixture';
import type { GitTokenServiceSecretName } from './secrets';

export function testSts(values: Partial<Record<GitTokenServiceSecretName, string>>): BundleBinding {
  return { getBundle: async () => testBundle('git-token-service', values) };
}
