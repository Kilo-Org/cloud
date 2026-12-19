import {
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  GcpKmsError,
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

/**
 * - `configuration_error`: the binding is absent, or Cloud KMS refused the Worker's identity.
 * - `temporarily_unavailable`: Cloud KMS stayed unavailable after the bounded retries.
 * - `unreadable`: the stored envelope or its AAD does not authenticate (tampered or moved row).
 */
export type GitTokenKmsDecryptResult =
  | { status: 'available'; plaintext: string }
  | { status: 'configuration_error' }
  | { status: 'temporarily_unavailable' }
  | { status: 'unreadable' };

/**
 * Opens a `gcp-kms` envelope on `scm-oauth`. Callers reach this only after
 * `classifyEnvelope` returned `gcp-kms`, so no failure here falls back to RSA.
 */
export async function decryptGitTokenKmsEnvelope(
  env: KmsEnv,
  envelope: string,
  aad: string
): Promise<GitTokenKmsDecryptResult> {
  const decrypter = createGitTokenKmsDecrypter(env);
  if (!decrypter) return kmsDecryptFailure('configuration_error', 'binding_missing');
  try {
    return { status: 'available', plaintext: await decrypter.decrypt(envelope, aad) };
  } catch (error) {
    if (!(error instanceof GcpKmsError)) {
      return kmsDecryptFailure('temporarily_unavailable', 'unexpected');
    }
    switch (error.kind) {
      case 'auth':
      case 'configuration':
        return kmsDecryptFailure('configuration_error', error.kind);
      case 'transient':
        return kmsDecryptFailure('temporarily_unavailable', error.kind);
      case 'format':
      case 'rejected':
      case 'integrity':
        return kmsDecryptFailure('unreadable', error.kind);
    }
  }
}

function kmsDecryptFailure<Status extends Exclude<GitTokenKmsDecryptResult['status'], 'available'>>(
  status: Status,
  kind: string
): { status: Status } {
  // The kind only: an envelope, AAD, or provider message never reaches a log.
  console.warn(JSON.stringify({ logTag: 'git_token_kms_decrypt_failed', status, kind }));
  return { status };
}
