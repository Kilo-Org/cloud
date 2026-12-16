import {
  SecretUnavailableError,
  brokerProofFromEnv,
  readLegacyBinding,
  secretsSource as sharedSecretsSource,
  type BrokerProofEnv,
  type LegacySecretValue,
} from '@kilocode/secrets-client';

/**
 * `WORKER_ENV` fixes how the balance alert authorizes. Production sends a
 * `web:compute-balance-alert.send` STS token (`productionWebInternalAuth`), not this legacy secret.
 * `development` (local `wrangler dev`, which `.dev.vars` sets) reads the Secrets Store binding
 * below. Any other value, an absent one included, reads neither and refuses.
 */
export type ContainerUsageMeterSecretsEnv = BrokerProofEnv & {
  WORKER_ENV?: string;
  /** The Secrets Store binding local development reads; production keeps it bound for rollback. */
  INTERNAL_API_SECRET_PROD?: LegacySecretValue;
};

export type SecretsSource = 'secrets-store' | 'sts';

export function containerUsageMeterBrokerProof(
  env: Pick<ContainerUsageMeterSecretsEnv, 'STS_BROKER_CALLER_HMAC_KEY' | 'WORKER_ENV'>
) {
  return brokerProofFromEnv(
    env,
    'container-usage-meter',
    env.WORKER_ENV === 'development' ? 'development' : 'production'
  );
}

/** The source `WORKER_ENV` fixes, or `undefined` for an environment this Worker does not run in. */
export function secretsSource(
  env: Pick<ContainerUsageMeterSecretsEnv, 'WORKER_ENV'>
): SecretsSource | undefined {
  return sharedSecretsSource({ WORKER_ENV: env.WORKER_ENV });
}

/**
 * Reads the legacy internal secret from the source `WORKER_ENV` fixes and returns it as stored,
 * empty included, so the caller keeps its own empty-value handling. It is not an STS name:
 * production mints a scoped token instead, so no policy grants the shared secret.
 */
export async function readContainerUsageMeterSecret(
  env: ContainerUsageMeterSecretsEnv
): Promise<string> {
  const source = secretsSource(env);
  if (source === undefined) {
    throw new Error('WORKER_ENV must be either "production" or "development"');
  }
  if (source === 'sts') {
    throw new SecretUnavailableError('not_granted', { secretName: 'INTERNAL_API_SECRET' });
  }
  return readLegacyBinding(env, 'INTERNAL_API_SECRET_PROD');
}
