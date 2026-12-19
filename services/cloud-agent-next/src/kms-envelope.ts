import {
  aadBoundGcpKmsEnvelopeSchema,
  assertEncryptedEnvelope,
  classifyEnvelope,
  createGcpKmsDecrypter,
  decryptWithPrivateKey,
  EncryptionConfigurationError,
  EncryptionFormatError,
  GcpKmsConfigurationError,
  GcpKmsFormatError,
  type EncryptedEnvelope,
  type GcpKmsDecrypter,
} from '@kilocode/encryption';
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

/**
 * The decrypter for one CryptoKey, created on first use. A KMS envelope read where the binding is
 * absent fails closed with a configuration error; it is never handed to the RSA path.
 */
export function cloudAgentKmsDecrypt(
  env: Pick<Env, 'KMS_GCP'>,
  key: CloudAgentKmsKey
): Pick<GcpKmsDecrypter, 'decrypt'> {
  let decrypter: GcpKmsDecrypter | null | undefined;
  return {
    decrypt(envelope, aad) {
      if (decrypter === undefined) decrypter = createCloudAgentKmsDecrypter(env, key);
      if (decrypter === null) {
        throw new GcpKmsConfigurationError('The KMS_GCP binding is not configured');
      }
      return decrypter.decrypt(envelope, aad);
    },
  };
}

/** What one read needs to open the secrets it carries, in either envelope format. */
export type EnvelopeKeys = {
  kms: Pick<GcpKmsDecrypter, 'decrypt'>;
  /** The legacy RSA key. Read only for a legacy envelope, so a KMS row never needs it. */
  legacyPrivateKey(): Promise<string | undefined>;
};

/**
 * The keys of one read. `legacyPrivateKey` is read at most once, and only when a legacy envelope
 * is opened.
 */
export function cloudAgentEnvelopeKeys(
  env: Pick<Env, 'KMS_GCP'>,
  key: CloudAgentKmsKey,
  legacyPrivateKey: () => Promise<string | undefined> | string | undefined
): EnvelopeKeys {
  let legacy: Promise<string | undefined> | undefined;
  return {
    kms: cloudAgentKmsDecrypt(env, key),
    // The async wrapper starts the read in the caller's turn and turns a throw into a rejection.
    legacyPrivateKey: () => (legacy ??= (async () => legacyPrivateKey())()),
  };
}

export type LegacyEnvelopeDecrypt = (envelope: EncryptedEnvelope, privateKey: string) => string;

/**
 * Opens one secret a session, build or grant carries. A legacy RSA envelope opens with the RSA
 * key and no AAD, as legacy writers sealed it. A KMS envelope opens through Cloud KMS with the
 * row AAD it carries. A value that names the KMS scheme never falls back to RSA, and an
 * unrecognized value is refused.
 */
export async function openStoredEnvelope(
  value: unknown,
  keys: EnvelopeKeys,
  legacy: LegacyEnvelopeDecrypt = decryptWithPrivateKey
): Promise<string> {
  switch (classifyEnvelope(value)) {
    case 'gcp-kms': {
      const parsed = aadBoundGcpKmsEnvelopeSchema.safeParse(value);
      if (!parsed.success) {
        throw new GcpKmsFormatError(
          'Invalid GCP KMS secret: expected an envelope with its row AAD'
        );
      }
      const { aad, ...envelope } = parsed.data;
      return keys.kms.decrypt(envelope, aad);
    }
    case 'legacy-rsa': {
      assertEncryptedEnvelope(value);
      const privateKey = await keys.legacyPrivateKey();
      if (!privateKey) {
        throw new EncryptionConfigurationError(
          'Private key is required to decrypt encrypted secrets'
        );
      }
      return legacy(value, privateKey);
    }
    case 'unknown':
      throw new EncryptionFormatError('Invalid envelope: expected a legacy RSA or GCP KMS secret');
  }
}

/** Opens every secret of a record. The KMS requests of one record run concurrently. */
export async function openStoredSecrets(
  secrets: Record<string, unknown>,
  keys: EnvelopeKeys
): Promise<Record<string, string>> {
  return Object.fromEntries(
    await Promise.all(
      Object.entries(secrets).map(
        async ([key, value]) => [key, await openStoredEnvelope(value, keys)] as const
      )
    )
  );
}

/** Plaintext env vars with the opened secrets on top; a secret wins a shared key. */
export async function mergeEnvVarsWithStoredSecrets(
  envVars: Record<string, string> | undefined,
  secrets: Record<string, unknown> | undefined,
  keys: EnvelopeKeys
): Promise<Record<string, string>> {
  return {
    ...envVars,
    ...(secrets === undefined ? {} : await openStoredSecrets(secrets, keys)),
  };
}
