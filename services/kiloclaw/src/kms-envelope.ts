import {
  classifyEnvelope,
  createGcpKmsDecrypter,
  type GcpKmsDecrypter,
  type GcpKmsEnvelope,
} from '@kilocode/encryption';
import {
  aadForEncryptedSecret,
  buildKiloClawChannelSecretAad,
  FIELD_KEY_TO_ENV_VAR,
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

export const LEGACY_RSA_ENVELOPE_RETIRED_MESSAGE =
  'Legacy RSA envelopes are not supported with KMS_GCP';

type KmsEnv = Pick<KiloClawEnv, 'KMS_GCP' | 'WORKER_ENV'>;

function requiresKms(env: KmsEnv): boolean {
  return Boolean(env.KMS_GCP) || env.WORKER_ENV?.trim().toLowerCase() === 'production';
}

/** Returns null where the production-only `KMS_GCP` binding is absent (dev, local). */
export function createKiloClawKmsDecrypter(env: KmsEnv): GcpKmsDecrypter | null {
  if (!env.KMS_GCP) return null;
  return createGcpKmsDecrypter({ keyName: KILOCLAW_KMS_KEY_NAME, federatedBinding: env.KMS_GCP });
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
  /** Local-dev fallback only; omitted when `KMS_GCP` is bound so production fails closed. */
  legacyPrivateKey?: () => Promise<string | undefined>;
};

// classifyEnvelope is the source of truth; the guard only lets TS narrow the union.
function isKmsEnvelope(envelope: EncryptedEnvelope): envelope is GcpKmsEnvelope {
  return classifyEnvelope(envelope) === 'gcp-kms';
}

/** Production accepts only KMS envelopes, including during a binding outage. */
export function assertWritableKiloClawEnvelope(env: KmsEnv, envelope: EncryptedEnvelope): void {
  if (requiresKms(env) && !isKmsEnvelope(envelope)) {
    const err = new EncryptionFormatError(LEGACY_RSA_ENVELOPE_RETIRED_MESSAGE);
    (err as Error & { status: number }).status = 400;
    throw err;
  }
}

export function assertWritableKiloClawEnvelopes(
  env: KmsEnv,
  envelopes: Record<string, EncryptedEnvelope | null | undefined> | null | undefined
): void {
  if (!envelopes || !requiresKms(env)) return;
  for (const envelope of Object.values(envelopes)) {
    if (envelope) assertWritableKiloClawEnvelope(env, envelope);
  }
}

/**
 * Decrypts a stored secret envelope. `gcp-kms` envelopes decrypt through `KMS_GCP`
 * with the canonical AAD and never fall back to RSA. When `KMS_GCP` is bound,
 * `legacy-rsa` envelopes fail closed without reading `AGENT_ENV_VARS_PRIVATE_KEY`;
 * local dev without `KMS_GCP` keeps the no-AAD RSA path.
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
  if (!deps.legacyPrivateKey) {
    throw new EncryptionFormatError(LEGACY_RSA_ENVELOPE_RETIRED_MESSAGE);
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

/** Production never reads the local key, even if the KMS binding is missing. */
export function createKiloClawEnvelopeReader(
  env: KmsEnv & Pick<KiloClawEnv, 'AGENT_ENV_VARS_PRIVATE_KEY'>
): KiloClawEnvelopeReader {
  let kms: GcpKmsDecrypter | null | undefined;
  let privateKey: Promise<string | undefined> | undefined;
  const deps: KiloClawEnvelopeDecryptDeps = {
    get kms() {
      if (kms === undefined) kms = createKiloClawKmsDecrypter(env);
      return kms;
    },
    ...(requiresKms(env)
      ? {}
      : {
          legacyPrivateKey: () =>
            (privateKey ??= readProviderSecret(env, 'AGENT_ENV_VARS_PRIVATE_KEY')),
        }),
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
