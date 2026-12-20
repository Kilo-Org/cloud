import {
  aadBoundGcpKmsEnvelopeSchema,
  assertEncryptedEnvelope,
  classifyEnvelope,
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  decryptDualEnvelope,
  decryptWithPrivateKey,
  EncryptionConfigurationError,
  EncryptionFormatError,
  GcpKmsConfigurationError,
  GcpKmsFormatError,
  parseGcpKmsEnvelope,
  type EncryptedEnvelope,
  type GcpKmsDecrypter,
} from '@kilocode/encryption';
import type { CloudAgentSecretSealer } from '@kilocode/cloud-agent-profile';
import { readLegacyBinding, SecretUnavailableError } from '@kilocode/secrets-client';
import { readCloudAgentNextSecret, type CloudAgentNextSecretsEnv } from './secrets.js';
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
 * The `/v1` writers' sealer for profile and environment secrets. `byoc-credentials` is
 * decrypt-only. Without `KMS_GCP`, the caller keeps the local RSA writer.
 */
export function createCloudAgentKmsSealer(
  env: Pick<Env, 'KMS_GCP'>
): CloudAgentSecretSealer | null {
  if (!env.KMS_GCP) return null;
  const encrypter = createGcpKmsEncrypter({
    keyName: CLOUD_AGENT_KMS_ENV_KEY_NAME,
    federatedBinding: env.KMS_GCP,
  });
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
function cloudAgentKmsDecrypt(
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

export type EnvelopeKeys = {
  kms: Pick<GcpKmsDecrypter, 'decrypt'>;
  /**
   * Lazy RSA private key reader. Absent for `byoc-credentials` when `KMS_GCP` is bound (Postgres
   * is 100% Cloud KMS with zero Durable Object snapshots). Retained for `cloud-agent-env` so
   * resumed pre-cutover SessionDO / SandboxDO snapshots remain readable until drained.
   */
  legacyPrivateKey?(): Promise<string | undefined>;
};

export function cloudAgentEnvelopeKeys(
  env: Pick<Env, 'KMS_GCP' | 'AGENT_ENV_VARS_PRIVATE_KEY'> & Partial<CloudAgentNextSecretsEnv>,
  key: CloudAgentKmsKey,
  options?: { allowLegacyDoSnapshot?: boolean }
): EnvelopeKeys {
  const kms = cloudAgentKmsDecrypt(env, key);
  const allowKmsLegacyFallback =
    key === 'cloud-agent-env' && options?.allowLegacyDoSnapshot === true;
  if (env.KMS_GCP && !allowKmsLegacyFallback) return { kms };
  let legacy: Promise<string | undefined> | undefined;
  return {
    kms,
    legacyPrivateKey: () =>
      (legacy ??= (
        env.KMS_GCP
          ? readCloudAgentNextSecret(env, 'AGENT_ENV_VARS_PRIVATE_KEY')
          : readLegacyBinding(env, 'AGENT_ENV_VARS_PRIVATE_KEY')
      )
        .then(value => {
          if (env.KMS_GCP && value) {
            console.warn('[cloud-agent-kms] legacy_rsa_decrypt_used', { key });
          }
          return value;
        })
        .catch(error => {
          if (error instanceof SecretUnavailableError && error.retryable) throw error;
          return undefined;
        })),
  };
}

async function requireLegacyPrivateKey(keys: EnvelopeKeys): Promise<string> {
  if (!keys.legacyPrivateKey) {
    throw new EncryptionFormatError('Legacy RSA envelopes are not supported with KMS_GCP');
  }
  const key = await keys.legacyPrivateKey();
  if (!key) {
    throw new EncryptionConfigurationError('Private key is required to decrypt encrypted secrets');
  }
  return key;
}

export function openByocEnvelope(
  value: unknown,
  keys: EnvelopeKeys,
  aad: string,
  legacy: (value: unknown, privateKey: string) => string
): Promise<string> {
  return decryptDualEnvelope(value, {
    aad,
    gcp: keys.kms,
    legacy: async envelope => legacy(envelope, await requireLegacyPrivateKey(keys)),
  });
}

export function hasLegacyRsaNetworkSecrets(secrets: Record<string, unknown> | undefined): boolean {
  if (!secrets) return false;
  return Object.values(secrets).some(
    entry =>
      typeof entry === 'object' &&
      entry !== null &&
      'envelope' in entry &&
      classifyEnvelope(entry.envelope) !== 'gcp-kms'
  );
}

export function hasLegacyRsaProfileEnvelope(
  profile:
    | {
        encryptedSecrets?: Record<string, unknown>;
        networkSecrets?: Record<string, unknown>;
        mcpServers?: Record<
          string,
          | { type: 'local'; environment?: Record<string, unknown> }
          | { type: 'remote'; headers?: Record<string, unknown> }
        >;
      }
    | undefined
): boolean {
  if (!profile) return false;
  for (const value of Object.values(profile.encryptedSecrets ?? {})) {
    if (classifyEnvelope(value) !== 'gcp-kms') return true;
  }
  if (hasLegacyRsaNetworkSecrets(profile.networkSecrets)) return true;
  for (const server of Object.values(profile.mcpServers ?? {})) {
    const record = server.type === 'local' ? server.environment : server.headers;
    for (const value of Object.values(record ?? {})) {
      if (typeof value !== 'string' && classifyEnvelope(value) !== 'gcp-kms') return true;
    }
  }
  return false;
}

export type LegacyEnvelopeDecrypt = (envelope: EncryptedEnvelope, privateKey: string) => string;

/**
 * Opens one secret a session, build or grant carries. A KMS envelope opens with its carried row
 * AAD. Only local readers can open a legacy RSA envelope, without AAD.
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
      return legacy(value, await requireLegacyPrivateKey(keys));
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
