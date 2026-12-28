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
    console.warn('[auth] Signer temporarily unavailable', {
      name: error instanceof Error ? error.name : 'UnknownError',
      code: error instanceof SecretUnavailableError ? error.code : undefined,
    });
    return Response.json(
      { error: 'Signer is temporarily unavailable' },
      { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '5' } }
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
