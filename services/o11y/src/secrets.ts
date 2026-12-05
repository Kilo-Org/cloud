import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Names read from the STS bundle. `O11Y_KILO_GATEWAY_CLIENT_SECRET` is not one of them: the admin
 * routes became STS-only (#13678), so the policy grants no gateway client secret and nothing here
 * asks STS for it. Its Secrets Store binding stays as a retired production binding until Layer-3
 * cleanup.
 */
export type O11ySecretName =
  | 'CF_ANALYTICS_ENGINE_TOKEN'
  | 'O11Y_CF_AE_API_TOKEN'
  | 'O11Y_SLACK_WEBHOOK_PAGE'
  | 'O11Y_SLACK_WEBHOOK_TICKET'
  | 'O11Y_CF_CONTAINERS_API_TOKEN';

/**
 * Every read goes through the STS bundle over the service binding: production binds `sts`, and
 * `wrangler dev --env local` binds `sts-local`, so a local run reads the local broker and never the
 * production one.
 */
export type O11ySecretsEnv = {
  STS: BundleBinding;
  O11Y_ENVIRONMENT?: 'local';
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/** The source holds no value, or an empty one, for a secret o11y reads. */
export class SecretNotConfiguredError extends Error {
  constructor(name: O11ySecretName) {
    super(`${name} secret is not configured`);
    this.name = 'SecretNotConfiguredError';
  }
}

/** Resolves a non-empty value; an empty bundle value throws `SecretNotConfiguredError`. */
export async function readO11ySecret(
  env: O11ySecretsEnv,
  name: O11ySecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  let client = stsClients.get(env.STS);
  if (client === undefined) {
    client = createWorkerSecrets(env.STS);
    stsClients.set(env.STS, client);
  }
  const value = await client.get(name, ctx);
  if (!value) throw new SecretNotConfiguredError(name);
  return value;
}

export function readO11yAnalyticsToken(
  env: O11ySecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<string> {
  return readO11ySecret(
    env,
    env.O11Y_ENVIRONMENT === 'local' ? 'O11Y_CF_AE_API_TOKEN' : 'CF_ANALYTICS_ENGINE_TOKEN',
    ctx
  );
}
