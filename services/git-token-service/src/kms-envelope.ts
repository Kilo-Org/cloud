import {
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  type GcpKmsDecrypter,
  type GcpKmsEncrypter,
} from '@kilocode/encryption';

export const GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME =
  'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/scm-oauth';

type KmsEnv = Pick<CloudflareEnv, 'KMS_GCP'>;

/** Returns null where the production-only `KMS_GCP` binding is absent (dev, local). */
export function createGitTokenKmsEncrypter(env: KmsEnv): GcpKmsEncrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsEncrypter({
    keyName: GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME,
    federatedBinding: env.KMS_GCP,
  });
}

/** Returns null where the production-only `KMS_GCP` binding is absent (dev, local). */
export function createGitTokenKmsDecrypter(env: KmsEnv): GcpKmsDecrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsDecrypter({
    keyName: GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME,
    federatedBinding: env.KMS_GCP,
  });
}
