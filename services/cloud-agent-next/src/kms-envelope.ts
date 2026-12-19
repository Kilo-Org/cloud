import {
  aadBoundGcpKmsEnvelopeSchema,
  assertEncryptedEnvelope,
  classifyEnvelope,
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  decryptWithPrivateKey,
  EncryptionConfigurationError,
  EncryptionFormatError,
  GcpKmsConfigurationError,
  GcpKmsFormatError,
  parseGcpKmsEnvelope,
  type EncryptedEnvelope,
  type GcpKmsDecrypter,
  type GcpKmsEncrypter,
} from '@kilocode/encryption';
import type { CloudAgentSecretSealer } from '@kilocode/cloud-agent-profile';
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
 * Decrypt-only. `kilo-kms-cloud-agent-next` decrypts under both keys.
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
 * Encrypt-only. `kilo-kms-cloud-agent-next` encrypts under `cloud-agent-env` for the `/v1`
 * profile and environment writers. Only the IMP-19 Phase 4 operator backfill
 * (`kms-backfill.ts`) encrypts under `byoc-credentials`, and Cloud KMS grants that only while
 * `BYOC_BACKFILL_WRITES=1`. Returns null where the production-only `KMS_GCP` binding is absent
 * (dev, local).
 */
export function createCloudAgentKmsEncrypter(
  env: Pick<Env, 'KMS_GCP'>,
  key: CloudAgentKmsKey
): GcpKmsEncrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsEncrypter({ keyName: KEY_NAMES[key], federatedBinding: env.KMS_GCP });
}

/**
 * The `/v1` writers' sealer for profile and environment secrets, or null where `KMS_GCP` is
 * absent so the caller keeps the legacy RSA writer. A sealer never falls back to RSA.
 */
export function createCloudAgentKmsSealer(
  env: Pick<Env, 'KMS_GCP'>
): CloudAgentSecretSealer | null {
  const encrypter = createCloudAgentKmsEncrypter(env, 'cloud-agent-env');
  if (encrypter === null) return null;
  return {
    async seal(plaintext, aad) {
      return parseGcpKmsEnvelope(await encrypter.encrypt(plaintext, aad));
    },
  };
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

/** At most this many secrets of one read open at a time, bounding Cloud KMS bursts. */
export const ENVELOPE_OPEN_CONCURRENCY = 8;

/**
 * Runs `work` for every item with at most `ENVELOPE_OPEN_CONCURRENCY` in flight. The first
 * failure stops new work and rejects once the running items settle.
 */
export async function forEachWithConcurrency<T>(
  items: readonly T[],
  work: (item: T) => Promise<void>
): Promise<void> {
  const pending = items[Symbol.iterator]();
  let failed = false;
  const run = async () => {
    for (let item = pending.next(); !item.done && !failed; item = pending.next()) {
      try {
        await work(item.value);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const runners = Array.from({ length: Math.min(ENVELOPE_OPEN_CONCURRENCY, items.length) }, run);
  const results = await Promise.allSettled(runners);
  const rejected = results.find(result => result.status === 'rejected');
  if (rejected) throw rejected.reason;
}

/** Opens every secret of a record through the bounded pool. */
export async function openStoredSecrets(
  secrets: Record<string, unknown>,
  keys: EnvelopeKeys
): Promise<Record<string, string>> {
  const opened: Record<string, string> = {};
  await forEachWithConcurrency(Object.entries(secrets), async ([key, value]) => {
    opened[key] = await openStoredEnvelope(value, keys);
  });
  return opened;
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
