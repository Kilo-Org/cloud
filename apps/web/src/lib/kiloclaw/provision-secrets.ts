import { TRPCError } from '@trpc/server';
import {
  FIELD_KEY_TO_ENTRY,
  FIELD_KEY_TO_ENV_VAR,
  validateFieldValue,
} from '@kilocode/kiloclaw-secret-catalog';
import type { AnyEncryptedEnvelope } from '@kilocode/encryption';
import type { KiloClawSecretSealer } from '@/lib/kiloclaw/encryption';

const COMPOSIO_SECRET_FIELD_KEYS = ['composioConsumerKey'] as const;

function validateComposioProvisionSecrets(secrets: Record<string, string>): void {
  for (const key of COMPOSIO_SECRET_FIELD_KEYS) {
    const value = secrets[key];
    if (value === undefined) continue;
    const entry = FIELD_KEY_TO_ENTRY.get(key);
    const field = entry?.fields.find(candidate => candidate.key === key);
    if (field?.maxLength != null && value.length > field.maxLength) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `${field.label} exceeds maximum length of ${field.maxLength} characters`,
      });
    }
    if (!validateFieldValue(value, field?.validationPattern)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: field?.validationMessage ?? `Invalid value for ${key}`,
      });
    }
  }
}

/** Keys are container env var names, so a channel field keeps the channel AAD the worker opens. */
export async function encryptProvisionSecretsForWorker(
  secrets: Record<string, string> | undefined,
  sealer: KiloClawSecretSealer
): Promise<Record<string, AnyEncryptedEnvelope> | undefined> {
  if (!secrets) return undefined;
  validateComposioProvisionSecrets(secrets);
  return Object.fromEntries(
    await Promise.all(
      Object.entries(secrets).map(async ([key, value]) => {
        const envVarName = FIELD_KEY_TO_ENV_VAR.get(key) ?? key;
        return [envVarName, await sealer.envVar(envVarName, value)] as const;
      })
    )
  );
}

/** Seals the channel tokens a provision sets; an absent or empty token is left out. */
export async function encryptProvisionChannelsForWorker(
  channels: Partial<Record<string, string | null | undefined>> | undefined,
  sealer: KiloClawSecretSealer
): Promise<Record<string, AnyEncryptedEnvelope> | undefined> {
  if (!channels) return undefined;
  return Object.fromEntries(
    await Promise.all(
      Object.entries(channels).flatMap(([field, value]) =>
        value ? [sealer.channel(field, value).then(envelope => [field, envelope] as const)] : []
      )
    )
  );
}

/** Seals a channel PATCH: `null` removes a token, an absent field leaves it. */
export async function encryptChannelsPatchForWorker(
  channels: Partial<Record<string, string | null | undefined>>,
  sealer: KiloClawSecretSealer
): Promise<Record<string, AnyEncryptedEnvelope | null>> {
  return Object.fromEntries(
    await Promise.all(
      Object.entries(channels).flatMap(([field, value]) =>
        value === undefined
          ? []
          : [
              (value === null ? Promise.resolve(null) : sealer.channel(field, value)).then(
                envelope => [field, envelope] as const
              ),
            ]
      )
    )
  );
}

/** Seals a secrets PATCH keyed by catalog field key or custom env var; `null` removes one. */
export async function encryptSecretsPatchForWorker(
  secrets: Record<string, string | null>,
  sealer: KiloClawSecretSealer
): Promise<Record<string, AnyEncryptedEnvelope | null>> {
  return Object.fromEntries(
    await Promise.all(
      Object.entries(secrets).map(async ([key, value]) => {
        if (value === null) return [key, null] as const;
        return [key, await sealer.envVar(FIELD_KEY_TO_ENV_VAR.get(key) ?? key, value)] as const;
      })
    )
  );
}
