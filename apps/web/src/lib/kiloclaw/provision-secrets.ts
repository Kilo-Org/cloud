import { TRPCError } from '@trpc/server';
import {
  FIELD_KEY_TO_ENTRY,
  FIELD_KEY_TO_ENV_VAR,
  MAX_SECRETS_PER_WRITE,
  validateFieldValue,
} from '@kilocode/kiloclaw-secret-catalog';
import { mapWithKmsConcurrency, type AnyEncryptedEnvelope } from '@kilocode/encryption';
import type { KiloClawSecretSealer } from '@/lib/kiloclaw/encryption';

const COMPOSIO_SECRET_FIELD_KEYS = ['composioConsumerKey'] as const;

export const SECRETS_PER_WRITE_MESSAGE = `At most ${MAX_SECRETS_PER_WRITE} secrets can be saved at once`;

/** A secrets record a single write may carry; schemas refine with it before any value is sealed. */
export function withinSecretsPerWrite(secrets: Record<string, unknown>): boolean {
  return Object.keys(secrets).length <= MAX_SECRETS_PER_WRITE;
}

function assertWithinSecretsPerWrite(secrets: Record<string, unknown>): void {
  if (!withinSecretsPerWrite(secrets)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: SECRETS_PER_WRITE_MESSAGE });
  }
}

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

/**
 * Keys are container env var names, so a channel field keeps the channel AAD the worker opens.
 * The record is bounded and validated before the first seal, and at most `KMS_CALL_CONCURRENCY`
 * seals run at once.
 */
export async function encryptProvisionSecretsForWorker(
  secrets: Record<string, string> | undefined,
  sealer: KiloClawSecretSealer
): Promise<Record<string, AnyEncryptedEnvelope> | undefined> {
  if (!secrets) return undefined;
  assertWithinSecretsPerWrite(secrets);
  validateComposioProvisionSecrets(secrets);
  return Object.fromEntries(
    await mapWithKmsConcurrency(Object.entries(secrets), async ([key, value]) => {
      const envVarName = FIELD_KEY_TO_ENV_VAR.get(key) ?? key;
      return [envVarName, await sealer.envVar(envVarName, value)] as const;
    })
  );
}

/** Seals the channel tokens a provision sets; an absent or empty token is left out. */
export async function encryptProvisionChannelsForWorker(
  channels: Partial<Record<string, string | null | undefined>> | undefined,
  sealer: KiloClawSecretSealer
): Promise<Record<string, AnyEncryptedEnvelope> | undefined> {
  if (!channels) return undefined;
  return Object.fromEntries(
    await mapWithKmsConcurrency(
      Object.entries(channels).flatMap(([field, value]) =>
        value ? [[field, value] as const] : []
      ),
      async ([field, value]) => [field, await sealer.channel(field, value)] as const
    )
  );
}

/** Seals a channel PATCH: `null` removes a token, an absent field leaves it. */
export async function encryptChannelsPatchForWorker(
  channels: Partial<Record<string, string | null | undefined>>,
  sealer: KiloClawSecretSealer
): Promise<Record<string, AnyEncryptedEnvelope | null>> {
  return Object.fromEntries(
    await mapWithKmsConcurrency(
      Object.entries(channels).flatMap(([field, value]) =>
        value === undefined ? [] : [[field, value] as const]
      ),
      async ([field, value]) =>
        [field, value === null ? null : await sealer.channel(field, value)] as const
    )
  );
}

/**
 * Seals a secrets PATCH keyed by catalog field key or custom env var; `null` removes one. The
 * record is bounded before the first seal, and at most `KMS_CALL_CONCURRENCY` seals run at once.
 */
export async function encryptSecretsPatchForWorker(
  secrets: Record<string, string | null>,
  sealer: KiloClawSecretSealer
): Promise<Record<string, AnyEncryptedEnvelope | null>> {
  assertWithinSecretsPerWrite(secrets);
  return Object.fromEntries(
    await mapWithKmsConcurrency(Object.entries(secrets), async ([key, value]) => {
      if (value === null) return [key, null] as const;
      return [key, await sealer.envVar(FIELD_KEY_TO_ENV_VAR.get(key) ?? key, value)] as const;
    })
  );
}
