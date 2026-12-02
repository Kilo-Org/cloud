import { createWorkerSecrets, type BundleBinding, type Secrets } from '@kilocode/secrets-client';
import type { KiloClawEnv } from './types';

const BINDINGS = {
  AGENT_ENV_VARS_PRIVATE_KEY: 'AGENT_ENV_VARS_PRIVATE_KEY',
  FLY_API_TOKEN: 'FLY_API_TOKEN',
  GATEWAY_TOKEN_SECRET: 'GATEWAY_TOKEN_SECRET',
  GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET: 'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET',
  GOOGLE_WORKSPACE_REFRESH_TOKEN_ENCRYPTION_KEY: 'GOOGLE_WORKSPACE_REFRESH_TOKEN_ENCRYPTION_KEY',
  NF_API_TOKEN: 'NF_API_TOKEN',
  NF_EDGE_HEADER_VALUE: 'NF_EDGE_HEADER_VALUE',
} as const;

type ProviderSecretName = keyof typeof BINDINGS;

type ProviderSecretsEnv = Pick<KiloClawEnv, ProviderSecretName | 'PROVIDER_SECRETS_SOURCE' | 'STS'>;
const clients = new WeakMap<BundleBinding, Secrets>();

export async function readProviderSecret(
  env: ProviderSecretsEnv,
  name: ProviderSecretName
): Promise<string | undefined> {
  switch (env.PROVIDER_SECRETS_SOURCE ?? 'legacy') {
    case 'legacy':
      return env[BINDINGS[name]];
    case 'sts': {
      const binding = env.STS;
      if (!binding) throw new Error('Provider secrets require the STS binding');
      let client = clients.get(binding);
      if (!client) {
        client = createWorkerSecrets(binding);
        clients.set(binding, client);
      }
      const value = await client.get(name);
      if (!value) throw new Error(`${name} is missing from the STS bundle`);
      return value;
    }
    default:
      throw new Error('Invalid PROVIDER_SECRETS_SOURCE');
  }
}

export const GATEWAY_KEY_UNAVAILABLE = 'GATEWAY_TOKEN_SECRET is not configured';

export async function readGatewayTokenSecret(env: ProviderSecretsEnv): Promise<string | undefined> {
  try {
    return await readProviderSecret(env, 'GATEWAY_TOKEN_SECRET');
  } catch {
    console.error('[CONFIG] Gateway token secret unavailable from STS');
    return undefined;
  }
}

export async function requireGatewayTokenSecret(env: ProviderSecretsEnv): Promise<string> {
  const key = await readGatewayTokenSecret(env);
  if (!key) throw new Error(GATEWAY_KEY_UNAVAILABLE);
  return key;
}
