import { createPublicKey } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import type { SecretEncryption } from '@kilocode/cloud-agent-profile';
import { GcpKmsError } from '@kilocode/encryption';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { createCloudAgentKmsSealer } from '../kms-envelope.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import type { Env } from '../types.js';
import { V1Failure } from './errors.js';

/**
 * The public-key form the environment and profile writers accept: base64 of the SPKI PEM,
 * the same value the Web app's `AGENT_ENV_VARS_PUBLIC_KEY` carries. The Worker holds only the
 * private key, so it derives the public half of the same pair.
 */
export async function agentPublicKeyBase64(
  env: Env,
  ctx?: SecretsExecutionContext
): Promise<string> {
  let privateKey: string;
  try {
    privateKey = await readCloudAgentNextSecret(env, 'AGENT_ENV_VARS_PRIVATE_KEY', ctx);
  } catch {
    throw encryptionUnavailable();
  }
  try {
    const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
    return Buffer.from(publicKey).toString('base64');
  } catch {
    throw encryptionUnavailable();
  }
}

function encryptionUnavailable(): V1Failure {
  return new V1Failure(503, 'encryption_unavailable', 'Agent secret encryption is unavailable', {
    retryable: true,
    retryAfterSeconds: 2,
  });
}

/**
 * How a profile or environment write seals its secrets. Where `KMS_GCP` is bound (production)
 * they are sealed with Cloud KMS and the legacy RSA key is never read. Elsewhere the RSA public
 * key is only needed to seal a value: a configuration write with no secret keeps working while
 * the key is unavailable, and a write that must seal a value answers the key's retryable 503.
 */
export async function agentSecretEncryptionForWrite(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  needed: boolean
): Promise<SecretEncryption> {
  const sealer = createCloudAgentKmsSealer(env);
  if (sealer) return sealer;
  if (!needed) return '';
  return agentPublicKeyBase64(env, ctx);
}

/**
 * A refusal from the shared configuration services keeps its meaning in the `/v1` envelope:
 * a missing row is 404, a role refusal is 403, a conflict or cap refusal is 409, and an invalid
 * input is 400. Anything else stays an internal error the route logger records.
 */
export function mapConfigServiceFailure(error: unknown): never {
  // A Cloud KMS outage fails the write with the same retryable 503 as a missing key.
  if (error instanceof GcpKmsError && error.retryable) throw encryptionUnavailable();
  if (!(error instanceof TRPCError)) throw error;
  switch (error.code) {
    case 'NOT_FOUND':
      throw new V1Failure(404, 'not_found', error.message);
    case 'FORBIDDEN':
      throw new V1Failure(403, 'insufficient_role', error.message);
    case 'CONFLICT':
      throw new V1Failure(409, 'configuration_conflict', error.message);
    case 'PRECONDITION_FAILED':
      throw new V1Failure(409, 'precondition_failed', error.message);
    case 'BAD_REQUEST':
      throw new V1Failure(400, 'invalid_request', error.message);
    case 'SERVICE_UNAVAILABLE':
      throw new V1Failure(503, 'configuration_unavailable', error.message, {
        retryable: true,
        retryAfterSeconds: 2,
      });
    default:
      throw error;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A path id must be a UUID before any PostgreSQL UUID column compares it. */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** The shared services report a missing row as a TRPC NOT_FOUND. */
export function isTrpcNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'TRPCError' &&
    (error as { code?: unknown }).code === 'NOT_FOUND'
  );
}

/** PostgreSQL unique-constraint violation, also when Drizzle wrapped the driver error. */
export function uniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5; depth++) {
    if (current === null || typeof current !== 'object') return false;
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === '23505') return true;
    current = candidate.cause;
  }
  return false;
}
