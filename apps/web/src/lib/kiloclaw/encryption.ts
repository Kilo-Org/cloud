import 'server-only';

import { TRPCError } from '@trpc/server';
import { encryptWithPublicKey, type AnyEncryptedEnvelope } from '@kilocode/encryption';
import {
  aadForEncryptedSecret,
  buildKiloClawChannelSecretAad,
  buildKiloClawGoogleTarballAad,
} from '@kilocode/kiloclaw-secret-catalog';
import { isInstanceKeyedSandboxId } from '@kilocode/worker-utils/instance-id';
import { AGENT_ENV_VARS_PUBLIC_KEY } from '@kilocode/web-shared/lib/config.server';
import { createWebKmsEnvelopeSealer, type WebKmsEnvelopeSealer } from '@/lib/gcp/kms-envelope';
import type { PlatformStatusResponse } from '@/lib/kiloclaw/types';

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
 * The instance a write reaches, as its Postgres row names it. `instance` is null before the
 * worker has created the instance: a fresh provision, whose sandbox the worker assigns.
 */
export type KiloClawSecretTarget = {
  userId: string;
  instance: { id: string; sandboxId: string } | null;
};

/** The worker status read `KiloClawInternalClient` answers; only its sandboxId is used. */
export type KiloClawStatusReader = {
  getStatus(
    userId: string,
    instanceId?: string
  ): Promise<Pick<PlatformStatusResponse, 'sandboxId'>>;
};

/**
 * The sandbox the instance's Durable Object opens its secrets with. The DO keeps its sandboxId
 * across re-provisions, so an instance-keyed (`ki_`) row is authoritative as stored. A legacy row
 * is read back from the DO, because a legacy DO's own sandboxId may differ from the row.
 */
async function authoritativeSandboxId(
  target: KiloClawSecretTarget,
  status: KiloClawStatusReader
): Promise<string> {
  const instance = target.instance;
  if (instance === null) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Create the instance first, then save its secrets and channels.',
    });
  }
  if (isInstanceKeyedSandboxId(instance.sandboxId)) return instance.sandboxId;
  const { sandboxId } = await status.getStatus(target.userId, instance.id);
  if (!sandboxId) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'The instance is not provisioned yet. Try again once it is ready.',
    });
  }
  return sandboxId;
}

/**
 * The sealer for one write to `target`. The sandbox is resolved on the first Cloud KMS seal and
 * at most once, so a write with no secret, a `ki_` instance, or a legacy RSA write makes no status
 * call. `kms` is a test seam.
 */
export function kiloClawSecretSealer(
  target: KiloClawSecretTarget,
  status: KiloClawStatusReader,
  kms: WebKmsEnvelopeSealer | undefined = createWebKmsEnvelopeSealer('kiloclaw-env')
): KiloClawSecretSealer {
  if (!kms) {
    const legacy = async (_name: string, value: string) => sealLegacySecret(value);
    return { channel: legacy, envVar: legacy };
  }
  let sandbox: Promise<string> | undefined;
  const sandboxId = () => (sandbox ??= authoritativeSandboxId(target, status));
  return {
    channel: async (field, value) =>
      kms.seal(value, buildKiloClawChannelSecretAad(await sandboxId(), field)),
    envVar: async (envVarName, value) =>
      kms.seal(value, aadForEncryptedSecret(await sandboxId(), envVarName)),
  };
}

function sealLegacySecret(value: string) {
  if (!AGENT_ENV_VARS_PUBLIC_KEY) throw new Error('AGENT_ENV_VARS_PUBLIC_KEY not configured');
  return encryptWithPublicKey(value, Buffer.from(AGENT_ENV_VARS_PUBLIC_KEY, 'base64'));
}

export async function sealGoogleTarball(
  value: string,
  target: KiloClawSecretTarget,
  status: KiloClawStatusReader
) {
  const sandboxId = await authoritativeSandboxId(target, status);
  const kms = createWebKmsEnvelopeSealer('kiloclaw-env');
  const envelope = kms
    ? await kms.seal(value, buildKiloClawGoogleTarballAad(sandboxId))
    : sealLegacySecret(value);
  return { envelope, sandboxId };
}
