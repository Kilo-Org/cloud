import {
  brokerProofFromEnv,
  SecretUnavailableError,
  workerSecretsFor,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';
import type { KiloClawEnv } from './types';

export async function readNextAuthSecret(
  env: KiloClawEnv,
  ctx?: SecretsExecutionContext
): Promise<string | undefined> {
  if (!env.STS) return env.NEXTAUTH_SECRET;
  const brokerProof = brokerProofFromEnv(
    env,
    'kiloclaw',
    env.WORKER_ENV === 'development' ? 'development' : 'production'
  );
  // An older broker can serve an empty bundle. Never downgrade on a failed read.
  const { values } = await workerSecretsFor(env.STS, { brokerProof }).getMany(
    WORKER_SECRET_CONTRACTS.kiloclaw.baseSecrets,
    ctx
  );
  return values.NEXTAUTH_SECRET ?? env.NEXTAUTH_SECRET;
}

export async function readRequestSigner(
  env: KiloClawEnv,
  ctx?: SecretsExecutionContext
): Promise<string | undefined | Response> {
  try {
    return await readNextAuthSecret(env, ctx);
  } catch (error) {
    const retryable = error instanceof SecretUnavailableError ? error.retryable : false;
    console.warn(
      retryable ? '[auth] Signer temporarily unavailable' : '[auth] Signer unavailable',
      {
        name: error instanceof Error ? error.name : 'UnknownError',
        code:
          error instanceof SecretUnavailableError
            ? error.code
            : error instanceof Error && 'code' in error && typeof error.code === 'string'
              ? error.code
              : undefined,
        retryable,
      }
    );
    const headers: Record<string, string> = { 'cache-control': 'no-store' };
    if (retryable) {
      const retryAfter =
        error instanceof SecretUnavailableError && error.retryAfterSeconds !== undefined
          ? String(error.retryAfterSeconds)
          : '5';
      headers['retry-after'] = retryAfter;
    }
    return Response.json(
      { error: retryable ? 'Signer is temporarily unavailable' : 'Signer is unavailable' },
      { status: 503, headers }
    );
  }
}

/**
 * Every provider credential this Worker reads. KiloClaw stays frozen on the wire: it reads each
 * one from its own deployed Worker secret, and no STS policy grants them.
 */
type ProviderSecretName =
  | 'AGENT_ENV_VARS_PRIVATE_KEY'
  | 'FLY_API_TOKEN'
  | 'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET'
  | 'GOOGLE_WORKSPACE_REFRESH_TOKEN_ENCRYPTION_KEY'
  | 'NF_API_TOKEN'
  | 'NF_EDGE_HEADER_VALUE';

type ProviderSecretsEnv = Pick<KiloClawEnv, ProviderSecretName>;

export async function readProviderSecret(
  env: ProviderSecretsEnv,
  name: ProviderSecretName
): Promise<string | undefined> {
  return env[name];
}
