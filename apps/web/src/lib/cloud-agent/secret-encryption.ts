import 'server-only';
import type { SecretEncryption } from '@kilocode/cloud-agent-profile';
import { AGENT_ENV_VARS_PUBLIC_KEY } from '@kilocode/web-shared/lib/config.server';
import { createWebKmsEnvelopeSealer } from '@/lib/gcp/kms-envelope';

/**
 * How Web seals profile and environment secrets. Production seals with Cloud KMS under
 * `cloud-agent-env` and never reads the legacy RSA key; elsewhere the RSA key stays.
 */
export function agentSecretEncryption(): SecretEncryption {
  return createWebKmsEnvelopeSealer('cloud-agent-env') ?? AGENT_ENV_VARS_PUBLIC_KEY ?? '';
}
