import {
  classifyEnvelope,
  createGcpKmsDecrypter,
  createGcpKmsEncrypter,
  type GcpKmsDecrypter,
  type GcpKmsEncrypter,
  type GcpKmsEnvelope,
} from '@kilocode/encryption';
import {
  ENV_VAR_TO_FIELD_KEY,
  FIELD_KEY_TO_ENV_VAR,
  SECRET_CATALOG,
} from '@kilocode/kiloclaw-secret-catalog';
import { readProviderSecret } from './secrets';
import type { KiloClawEnv } from './types';
import type { EncryptedChannelTokens, EncryptedEnvelope } from './schemas/instance-config';
import {
  decryptWithPrivateKey,
  EncryptionConfigurationError,
  EncryptionFormatError,
} from './utils/encryption';

export const KILOCLAW_KMS_KEY_NAME =
  'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/kiloclaw-env';

type KmsEnv = Pick<KiloClawEnv, 'KMS_GCP'>;

/** Returns null where the production-only `KMS_GCP` binding is absent (dev, local). */
export function createKiloClawKmsEncrypter(env: KmsEnv): GcpKmsEncrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsEncrypter({ keyName: KILOCLAW_KMS_KEY_NAME, federatedBinding: env.KMS_GCP });
}

/** Returns null where the production-only `KMS_GCP` binding is absent (dev, local). */
export function createKiloClawKmsDecrypter(env: KmsEnv): GcpKmsDecrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsDecrypter({ keyName: KILOCLAW_KMS_KEY_NAME, federatedBinding: env.KMS_GCP });
}

function aadPart(label: string, value: string): string {
  if (!value || value.includes(':')) {
    throw new EncryptionFormatError(`Invalid AAD ${label}: must be non-empty without ':'`);
  }
  return value;
}

/**
 * Canonical AAD for KiloClaw `gcp-kms` envelopes. Writers (`apps/web`,
 * `google-setup`) and readers MUST build AAD only through these functions.
 *
 * Every AAD binds the sandboxId, so an envelope copied from one DO into another
 * instance never decrypts there. sandboxId is canonical on both sides via
 * `@kilocode/worker-utils/sandbox-id` (`sandboxIdFromInstanceId` /
 * `sandboxIdFromUserId`) and is stored as `PersistedState.sandboxId`.
 *
 * - Env secrets: `kiloclaw-secret:v1:${sandboxId}:env:${ENV_VAR_NAME}`, the
 *   container env var name (writers resolve catalog field keys with
 *   `FIELD_KEY_TO_ENV_VAR.get(key) ?? key`).
 * - Channel tokens: `kiloclaw-secret:v1:${sandboxId}:channel:${fieldKey}`
 *   (e.g. `telegramBotToken`). The DO mirrors each channel envelope into
 *   `encryptedSecrets[TELEGRAM_BOT_TOKEN]`; `aadForEncryptedSecret` maps channel
 *   env vars back to the channel AAD so both copies decrypt. Writers MUST use the
 *   channel AAD for channel-category catalog fields, on provision and
 *   `patchSecrets` too.
 * - gog tarball: `kiloclaw-secret:v1:${sandboxId}:google:tarball`.
 */
export function buildKiloClawEnvSecretAad(sandboxId: string, envVarName: string): string {
  return `kiloclaw-secret:v1:${aadPart('sandboxId', sandboxId)}:env:${aadPart('env var name', envVarName)}`;
}

export function buildKiloClawChannelSecretAad(sandboxId: string, channelField: string): string {
  return `kiloclaw-secret:v1:${aadPart('sandboxId', sandboxId)}:channel:${aadPart('channel field', channelField)}`;
}

export function buildKiloClawGoogleTarballAad(sandboxId: string): string {
  return `kiloclaw-secret:v1:${aadPart('sandboxId', sandboxId)}:google:tarball`;
}

const CHANNEL_FIELD_KEYS: ReadonlySet<string> = new Set(
  SECRET_CATALOG.filter(entry => entry.category === 'channel').flatMap(entry =>
    entry.fields.map(field => field.key)
  )
);

/** AAD for an `encryptedSecrets` entry: channel env vars keep their channel AAD. */
export function aadForEncryptedSecret(sandboxId: string, envVarName: string): string {
  const fieldKey = ENV_VAR_TO_FIELD_KEY.get(envVarName);
  return fieldKey && CHANNEL_FIELD_KEYS.has(fieldKey)
    ? buildKiloClawChannelSecretAad(sandboxId, fieldKey)
    : buildKiloClawEnvSecretAad(sandboxId, envVarName);
}

/** The worker lacks the key material (KMS binding or RSA key) an envelope needs. */
export class KiloClawDecryptionKeyMissingError extends EncryptionConfigurationError {
  constructor(message: string) {
    super(message);
    this.name = 'KiloClawDecryptionKeyMissingError';
  }
}

export type KiloClawEnvelopeDecryptDeps = {
  kms: Pick<GcpKmsDecrypter, 'decrypt'> | null;
  /** Read only for legacy RSA envelopes; KMS reads never need it. */
  legacyPrivateKey: () => Promise<string | undefined>;
};

// classifyEnvelope is the source of truth; the guard only lets TS narrow the union.
function isKmsEnvelope(envelope: EncryptedEnvelope): envelope is GcpKmsEnvelope {
  return classifyEnvelope(envelope) === 'gcp-kms';
}

/**
 * Dual read. `gcp-kms` envelopes decrypt through `KMS_GCP` with the canonical
 * AAD and never fall back to RSA on failure; `legacy-rsa` envelopes keep the
 * no-AAD `AGENT_ENV_VARS_PRIVATE_KEY` path. A thunk `aad` is built only for KMS
 * envelopes, so legacy reads keep working in DOs whose sandboxId is still unset.
 */
export async function decryptKiloClawEnvelope(
  envelope: EncryptedEnvelope,
  aad: string | (() => string),
  deps: KiloClawEnvelopeDecryptDeps
): Promise<string> {
  if (isKmsEnvelope(envelope)) {
    if (!deps.kms) {
      throw new KiloClawDecryptionKeyMissingError(
        'KMS_GCP binding is required to decrypt gcp-kms envelopes'
      );
    }
    return deps.kms.decrypt(envelope, typeof aad === 'string' ? aad : aad());
  }
  if (classifyEnvelope(envelope) !== 'legacy-rsa') {
    throw new EncryptionFormatError('Unsupported envelope format');
  }
  const privateKey = await deps.legacyPrivateKey();
  if (!privateKey) {
    throw new KiloClawDecryptionKeyMissingError(
      'AGENT_ENV_VARS_PRIVATE_KEY is required to decrypt legacy RSA envelopes'
    );
  }
  return decryptWithPrivateKey(envelope, privateKey);
}

export type KiloClawEnvelopeReader = {
  decrypt(envelope: EncryptedEnvelope, aad: string | (() => string)): Promise<string>;
};

/** Builds the KMS decrypter and reads the RSA key lazily, at most once. */
export function createKiloClawEnvelopeReader(
  env: Pick<KiloClawEnv, 'KMS_GCP' | 'AGENT_ENV_VARS_PRIVATE_KEY'>
): KiloClawEnvelopeReader {
  let kms: GcpKmsDecrypter | null | undefined;
  let privateKey: Promise<string | undefined> | undefined;
  const deps: KiloClawEnvelopeDecryptDeps = {
    get kms() {
      if (kms === undefined) kms = createKiloClawKmsDecrypter(env);
      return kms;
    },
    legacyPrivateKey: () => (privateKey ??= readProviderSecret(env, 'AGENT_ENV_VARS_PRIVATE_KEY')),
  };
  return { decrypt: (envelope, aad) => decryptKiloClawEnvelope(envelope, aad, deps) };
}

/** Decrypt `encryptedSecrets` (keyed by container env var name). */
export async function decryptSecrets(
  sandboxId: string,
  encryptedSecrets: Record<string, EncryptedEnvelope>,
  reader: KiloClawEnvelopeReader
): Promise<Record<string, string>> {
  const entries = await Promise.all(
    Object.entries(encryptedSecrets).map(
      async ([name, envelope]) =>
        [
          name,
          await reader.decrypt(envelope, () => aadForEncryptedSecret(sandboxId, name)),
        ] as const
    )
  );
  return Object.fromEntries(entries);
}

/**
 * Merge plaintext env vars with decrypted secrets.
 * Decrypted secrets override plaintext env vars on key conflicts.
 */
export async function mergeEnvVarsWithSecrets(
  sandboxId: string,
  envVars: Record<string, string> | undefined,
  encryptedSecrets: Record<string, EncryptedEnvelope> | undefined,
  reader: KiloClawEnvelopeReader
): Promise<Record<string, string>> {
  const result: Record<string, string> = { ...(envVars ?? {}) };
  if (encryptedSecrets && Object.keys(encryptedSecrets).length > 0) {
    Object.assign(result, await decryptSecrets(sandboxId, encryptedSecrets, reader));
  }
  return result;
}

/**
 * Decrypt channel tokens and map them to container env var names
 * (channels.telegramBotToken -> TELEGRAM_BOT_TOKEN).
 *
 * Unknown keys (e.g. stale DO state from a rolled-back schema change) are
 * skipped with a console.warn so one unrecognised key does not block startup.
 */
export async function decryptChannelTokens(
  sandboxId: string,
  channels: EncryptedChannelTokens,
  reader: KiloClawEnvelopeReader
): Promise<Record<string, string>> {
  const entries: Promise<readonly [string, string]>[] = [];
  for (const [channelKey, envelope] of Object.entries(channels)) {
    if (!envelope) continue;
    const envVarName = FIELD_KEY_TO_ENV_VAR.get(channelKey);
    if (!envVarName) {
      console.warn(
        `[decryptChannelTokens] Unknown channel key '${channelKey}' — not in secret catalog. Skipping.`
      );
      continue;
    }
    entries.push(
      reader
        .decrypt(envelope, () => buildKiloClawChannelSecretAad(sandboxId, channelKey))
        .then(value => [envVarName, value] as const)
    );
  }
  return Object.fromEntries(await Promise.all(entries));
}
