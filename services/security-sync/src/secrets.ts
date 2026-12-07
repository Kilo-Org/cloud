import { z } from 'zod';

/**
 * What Security Sync reads. Its dispatch credential is a `web:security-notifications.dispatch`
 * token over the `STS` binding in production; the legacy `INTERNAL_API_SECRET` Secrets Store
 * binding is read only by the non-production profile.
 */
const SecretsSourceSchema = z.enum(['secrets-store', 'sts']);

export type SecuritySyncSecretsSource = z.infer<typeof SecretsSourceSchema>;

/**
 * Production uses only STS. Outside production, `SECRETS_SOURCE` still selects the existing
 * Secrets Store or isolated STS binding.
 */
export type SecuritySyncSecretsEnv = {
  ENVIRONMENT?: string;
  SECRETS_SOURCE?: string;
};

/**
 * The source for this deployment. An unknown non-production selector fails closed.
 */
export function secretsSource(
  env: Pick<SecuritySyncSecretsEnv, 'ENVIRONMENT' | 'SECRETS_SOURCE'>
): SecuritySyncSecretsSource | undefined {
  if (env.ENVIRONMENT === 'production') return 'sts';
  const parsed = SecretsSourceSchema.safeParse(env.SECRETS_SOURCE ?? 'secrets-store');
  return parsed.success ? parsed.data : undefined;
}
