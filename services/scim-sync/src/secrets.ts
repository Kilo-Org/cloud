import {
  SecretUnavailableError,
  workerSecretsFor,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads over STS, by its STS bundle name (design 4.7, canonical names, no
 * environment suffix). `WORKOS_API_KEY` resolves from `/workloads/cloudflare-scim-sync`;
 * services/sts/policy/cloudflare-scim-sync.yaml grants it.
 *
 * `WORKOS_CLIENT_ID` is a public identifier, not a credential: production pins it in `vars` and the
 * staging deployment binds its own value from the Secrets Store, so both read it off `env`.
 */
const BINDINGS = {
  WORKOS_API_KEY: 'WORKOS_API_KEY',
} as const;

/**
 * The legacy shared secret the staging profile still sends, read from its Secrets Store binding.
 * It is not an STS name: production pins `web:scim.sync` tokens (`productionWebInternalAuth`), so
 * no policy grants it.
 */
const LEGACY_INTERNAL_API_SECRET = 'INTERNAL_API_SECRET';

export type ScimSyncSecretName = keyof typeof BINDINGS | typeof LEGACY_INTERNAL_API_SECRET;

type StagingSecretBinding = string | { get(): Promise<string> };

export type ScimSyncSecretsEnv = Partial<Record<ScimSyncSecretName, StagingSecretBinding>> & {
  ENVIRONMENT?: string;
  STS?: BundleBinding;
};

/**
 * The named staging deployment still reads its existing bindings. Production reads only STS.
 * The alarm's `ctx` keeps any bundle revalidation it starts alive.
 */
export async function readScimSyncSecret(
  env: ScimSyncSecretsEnv,
  name: ScimSyncSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (name === LEGACY_INTERNAL_API_SECRET) {
    // Production pins the scoped token and no policy grants the shared secret; every other
    // deployment reads its Secrets Store binding.
    if (env.ENVIRONMENT === 'production') {
      throw new SecretUnavailableError('not_granted', { secretName: name });
    }
    const value = env[LEGACY_INTERNAL_API_SECRET];
    if (value === undefined) throw new Error(`${LEGACY_INTERNAL_API_SECRET} is not configured`);
    return typeof value === 'string' ? value : value.get();
  }

  if (env.ENVIRONMENT === 'staging') {
    const binding = BINDINGS[name];
    const value = env[binding];
    if (value === undefined) throw new Error(`${binding} is not configured`);
    return typeof value === 'string' ? value : value.get();
  }

  const binding = env.STS;
  return workerSecretsFor(binding).get(name, ctx);
}
