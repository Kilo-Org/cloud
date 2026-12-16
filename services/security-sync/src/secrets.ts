import {
  brokerProofFromEnv,
  secretsSource as sharedSecretsSource,
  type SecretsSource,
} from '@kilocode/secrets-client';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; ENVIRONMENT?: string };

export type Env = CloudflareEnv & StsBrokerEnv;

export function stsBrokerProof(env: StsBrokerEnv) {
  const environment = env.ENVIRONMENT === 'development' ? 'development' : 'production';
  return brokerProofFromEnv(env, 'cloudflare-security-sync', environment);
}

/**
 * What Security Sync reads. Its dispatch credential is a `web:security-notifications.dispatch`
 * token over the `STS` binding in production; the legacy `INTERNAL_API_SECRET` Secrets Store
 * binding is read only by the non-production profile.
 */
export type SecuritySyncSecretsSource = SecretsSource;

/**
 * Production uses only STS. Outside production, `SECRETS_SOURCE` still selects the existing
 * Secrets Store or isolated STS binding.
 */
export type SecuritySyncSecretsEnv = StsBrokerEnv & {
  ENVIRONMENT?: string;
  SECRETS_SOURCE?: string;
};

/**
 * The source for this deployment. An unknown non-production selector fails closed.
 */
export function secretsSource(
  env: Pick<SecuritySyncSecretsEnv, 'ENVIRONMENT' | 'SECRETS_SOURCE'>
): SecuritySyncSecretsSource | undefined {
  return sharedSecretsSource({
    ENVIRONMENT: env.ENVIRONMENT,
    SECRETS_SOURCE: env.SECRETS_SOURCE ?? 'secrets-store',
  });
}
