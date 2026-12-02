import { createWorkerSecrets, type BundleBinding, type Secrets } from '@kilocode/secrets-client';
import type { KiloClawEnv } from './types';

type ProviderSecretName =
  | 'AGENT_ENV_VARS_PRIVATE_KEY'
  | 'FLY_API_TOKEN'
  | 'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET'
  | 'GOOGLE_WORKSPACE_REFRESH_TOKEN_ENCRYPTION_KEY'
  | 'NF_API_TOKEN'
  | 'NF_EDGE_HEADER_VALUE';

type ProviderSecretsEnv = Pick<KiloClawEnv, ProviderSecretName | 'PROVIDER_SECRETS_SOURCE' | 'STS'>;
const clients = new WeakMap<BundleBinding, Secrets>();

export async function readProviderSecret(
  env: ProviderSecretsEnv,
  name: ProviderSecretName
): Promise<string | undefined> {
  switch (env.PROVIDER_SECRETS_SOURCE ?? 'legacy') {
    case 'legacy':
      return env[name];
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
