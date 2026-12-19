import 'server-only';

import { TRPCError } from '@trpc/server';
import { encryptWithPublicKey, type AnyEncryptedEnvelope } from '@kilocode/encryption';
import {
  aadForEncryptedSecret,
  buildKiloClawChannelSecretAad,
} from '@kilocode/kiloclaw-secret-catalog';
import { sandboxIdFromInstanceId } from '@kilocode/worker-utils/instance-id';
import { AGENT_ENV_VARS_PUBLIC_KEY } from '@kilocode/web-shared/lib/config.server';
import { createWebKmsEnvelopeSealer, type WebKmsEnvelopeSealer } from '@/lib/gcp/kms-envelope';

/**
 * Seals KiloClaw secrets for the worker. In production each secret is a Cloud KMS envelope under
 * `kiloclaw-env`, bound to the sandbox that opens it; a Cloud KMS failure fails the write and the
 * legacy RSA key is never read. Elsewhere (local, preview) the legacy RSA writer stays, sealing
 * to `AGENT_ENV_VARS_PUBLIC_KEY` with no AAD.
 */
export type KiloClawSecretSealer = {
  /** A channel token, under its channel AAD (`telegramBotToken`, ...). */
  channel(field: string, value: string): Promise<AnyEncryptedEnvelope>;
  /** An `encryptedSecrets` entry, keyed by container env var name. */
  envVar(envVarName: string, value: string): Promise<AnyEncryptedEnvelope>;
};

/**
 * The sandbox a provision binds. The worker derives it from the instance id it provisions; a
 * fresh provision has no instance id until the worker assigns one, so its sandbox is unknown here.
 */
export function provisionSandboxId(instanceId: string | null | undefined): string | null {
  return instanceId ? sandboxIdFromInstanceId(instanceId) : null;
}

/**
 * `sandboxId` must be the sandbox the worker opens these secrets in: the active instance's
 * sandbox for a patch, `provisionSandboxId` for a provision. `kms` is a test seam.
 */
export function kiloClawSecretSealer(
  sandboxId: string | null,
  kms: WebKmsEnvelopeSealer | undefined = createWebKmsEnvelopeSealer('kiloclaw-env')
): KiloClawSecretSealer {
  if (!kms) {
    const legacy = async (_name: string, value: string): Promise<AnyEncryptedEnvelope> => {
      if (!AGENT_ENV_VARS_PUBLIC_KEY) {
        throw new Error('AGENT_ENV_VARS_PUBLIC_KEY not configured');
      }
      return encryptWithPublicKey(value, Buffer.from(AGENT_ENV_VARS_PUBLIC_KEY, 'base64'));
    };
    return { channel: legacy, envVar: legacy };
  }
  const sandbox = (): string => {
    if (sandboxId === null) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Create the instance first, then save its secrets and channels.',
      });
    }
    return sandboxId;
  };
  return {
    channel: async (field, value) =>
      kms.seal(value, buildKiloClawChannelSecretAad(sandbox(), field)),
    envVar: async (envVarName, value) =>
      kms.seal(value, aadForEncryptedSecret(sandbox(), envVarName)),
  };
}
