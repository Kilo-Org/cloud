import { SecretUnavailableError } from '@kilocode/secrets-client';

type LegacySecretValue = string | { get(): Promise<string> };

/**
 * `WORKER_ENV` fixes where the legacy read goes. `production` (the deployed Worker) sends a
 * `web:compute-balance-alert.send` STS token (`productionWebInternalAuth`) and reads no secret.
 * `development` (local `wrangler dev`, which `.dev.vars` sets) reads the Secrets Store binding
 * below. Any other value, an absent one included, reads neither and refuses.
 */
export type ContainerUsageMeterSecretsEnv = {
  WORKER_ENV?: string;
  /** The Secrets Store binding local development reads; production keeps it bound for rollback. */
  INTERNAL_API_SECRET_PROD?: LegacySecretValue;
};

export type SecretsSource = 'secrets-store' | 'sts';

/** The source `WORKER_ENV` fixes, or `undefined` for an environment this Worker does not run in. */
export function secretsSource(
  env: Pick<ContainerUsageMeterSecretsEnv, 'WORKER_ENV'>
): SecretsSource | undefined {
  if (env.WORKER_ENV === 'production') return 'sts';
  if (env.WORKER_ENV === 'development') return 'secrets-store';
  return undefined;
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
  const value = env.INTERNAL_API_SECRET_PROD;
  if (value === undefined) {
    throw new Error('INTERNAL_API_SECRET_PROD is not configured');
  }
  return typeof value === 'string' ? value : value.get();
}
