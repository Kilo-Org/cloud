import { createGcpKmsDecrypter, type GcpKmsDecrypter } from '@kilocode/encryption';
import type { Env } from './types.js';

export const CLOUD_AGENT_KMS_BYOC_KEY_NAME =
  'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/byoc-credentials';
export const CLOUD_AGENT_KMS_ENV_KEY_NAME =
  'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/cloud-agent-env';

export type CloudAgentKmsKey = 'byoc-credentials' | 'cloud-agent-env';

const KEY_NAMES: Record<CloudAgentKmsKey, string> = {
  'byoc-credentials': CLOUD_AGENT_KMS_BYOC_KEY_NAME,
  'cloud-agent-env': CLOUD_AGENT_KMS_ENV_KEY_NAME,
};

/**
 * Decrypt-only, matching the decrypter-only IAM of `kilo-kms-cloud-agent-next`.
 * Returns null where the production-only `KMS_GCP` binding is absent (dev, local).
 */
export function createCloudAgentKmsDecrypter(
  env: Pick<Env, 'KMS_GCP'>,
  key: CloudAgentKmsKey
): GcpKmsDecrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsDecrypter({ keyName: KEY_NAMES[key], federatedBinding: env.KMS_GCP });
}
