import type { KiloClawEnv } from './types';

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
