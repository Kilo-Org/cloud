import { ENV_VAR_TO_FIELD_KEY, SECRET_CATALOG } from './catalog';

/**
 * Canonical AAD for KiloClaw `gcp-kms` envelopes. Writers (`apps/web`, `google-setup`) and the
 * KiloClaw worker build AAD only through these functions, so both sides bind the same string.
 *
 * Every AAD binds the sandboxId, so an envelope copied from one DO into another instance never
 * decrypts there. sandboxId is canonical on both sides via `@kilocode/worker-utils/sandbox-id`
 * (`sandboxIdFromInstanceId` / `sandboxIdFromUserId`) and is stored as
 * `PersistedState.sandboxId`.
 *
 * - Env secrets: `kiloclaw-secret:v1:${sandboxId}:env:${ENV_VAR_NAME}`, the container env var
 *   name (writers resolve catalog field keys with `FIELD_KEY_TO_ENV_VAR.get(key) ?? key`).
 * - Channel tokens: `kiloclaw-secret:v1:${sandboxId}:channel:${fieldKey}` (e.g.
 *   `telegramBotToken`). The DO mirrors each channel envelope into
 *   `encryptedSecrets[TELEGRAM_BOT_TOKEN]`; `aadForEncryptedSecret` maps channel env vars back
 *   to the channel AAD so both copies decrypt. Writers use the channel AAD for channel-category
 *   catalog fields, on provision and `patchSecrets` too.
 * - gog tarball: `kiloclaw-secret:v1:${sandboxId}:google:tarball`.
 */

function aadPart(label: string, value: string): string {
  if (!value || value.includes(':')) {
    throw new Error(`Invalid AAD ${label}: must be non-empty without ':'`);
  }
  return value;
}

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
