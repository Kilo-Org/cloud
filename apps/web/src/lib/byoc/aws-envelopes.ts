import 'server-only';
import { TRPCError } from '@trpc/server';
import { AGENT_ENV_VARS_PUBLIC_KEY } from '@kilocode/web-shared/lib/config.server';
import {
  encryptKeyedEnvelope,
  encryptWithPublicKey,
  parseKeyedEnvelope,
  type AnyEncryptedEnvelope,
} from '@kilocode/encryption';
import type { ByocCredentialEnvelope } from '@kilocode/db/schema-types';
import { awsEc2PutSecretAad, type AwsSetupOwner } from '@kilocode/worker-utils/aws-onboarding';
import { AWS_BYOC_ENVELOPE_KEY_ID } from '@kilocode/worker-utils/aws-byoc';
import { createWebKmsEnvelopeSealer, type WebKmsEnvelopeSealer } from '@/lib/gcp/kms-envelope';

/**
 * Seals AWS compute credentials for cloud-agent-next. In production they are sealed with Cloud
 * KMS under `byoc-credentials`, and a Cloud KMS failure fails the write: the legacy RSA key is
 * neither read nor used. Elsewhere (local, preview) the legacy RSA writer stays.
 */

function legacyPublicKey(): Buffer {
  if (!AGENT_ENV_VARS_PUBLIC_KEY) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'AWS setup is unavailable. Try again later.',
    });
  }
  return Buffer.from(AGENT_ENV_VARS_PUBLIC_KEY, 'base64');
}

/** A setup or configuration envelope, under the purpose AAD the Worker opens it with. */
export async function sealAwsByocEnvelope(
  value: unknown,
  purpose: { scheme: string; aad: string },
  sealer: WebKmsEnvelopeSealer | undefined = createWebKmsEnvelopeSealer('byoc-credentials')
): Promise<ByocCredentialEnvelope> {
  const plaintext = JSON.stringify(value);
  if (sealer) return sealer.seal(plaintext, purpose.aad);
  return parseKeyedEnvelope(
    encryptKeyedEnvelope(
      plaintext,
      purpose.scheme,
      { keyId: AWS_BYOC_ENVELOPE_KEY_ID, publicKeyPem: legacyPublicKey() },
      purpose.aad
    ),
    purpose.scheme
  );
}

/** One `put_secret` value, bound to the request's owner and previous SSM parameter. */
export async function sealAwsPutSecretValue(
  value: string,
  owner: AwsSetupOwner,
  previous: { parameter: string } | undefined,
  sealer: WebKmsEnvelopeSealer | undefined = createWebKmsEnvelopeSealer('byoc-credentials')
): Promise<AnyEncryptedEnvelope> {
  if (sealer) return sealer.seal(value, awsEc2PutSecretAad(owner, previous));
  return encryptWithPublicKey(value, legacyPublicKey());
}
