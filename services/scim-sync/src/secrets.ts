import {
  brokerProofFromEnv,
  SecretUnavailableError,
  workerSecretsFor,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; ENVIRONMENT?: string };

export function stsBrokerProof(env: StsBrokerEnv) {
  const environment = env.ENVIRONMENT === 'development' ? 'development' : 'production';
  return brokerProofFromEnv(env, 'cloudflare-scim-sync', environment);
}

/**
 * Every secret this Worker reads over STS, by its STS bundle name (design 4.7, canonical names, no
 * environment suffix). `WORKOS_API_KEY` resolves from `/workloads/cloudflare-scim-sync`;
 * services/sts/policy/cloudflare-scim-sync.yaml grants it.
 *
 * `WORKOS_CLIENT_ID` is a public identifier, not a credential: production pins it in `vars`,
 * so it reads off `env`.
 */
const BINDINGS = {
  WORKOS_API_KEY: 'WORKOS_API_KEY',
} as const;

/**
 * The legacy shared secret a non-production deployment sends, read from its binding.
 * It is not an STS name: production pins `web:scim.sync` tokens (`productionWebInternalAuth`), so
 * no policy grants it.
 */
const LEGACY_INTERNAL_API_SECRET = 'INTERNAL_API_SECRET';

export type ScimSyncSecretName = keyof typeof BINDINGS | typeof LEGACY_INTERNAL_API_SECRET;

type SecretBinding = string | { get(): Promise<string> };

export type ScimSyncSecretsEnv = StsBrokerEnv &
  Partial<Record<ScimSyncSecretName, SecretBinding>> & {
    ENVIRONMENT?: string;
    STS?: BundleBinding;
  };

/**
 * Production reads only STS. Local `development` reads a direct `env` binding (`.dev.vars`)
 * when present so standalone `wrangler dev` works without an STS broker, and falls back to STS
 * for `WORKOS_API_KEY` when only the STS binding is provided (e.g. integration harness).
 */
export async function readScimSyncSecret(
  env: ScimSyncSecretsEnv,
  name: ScimSyncSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (env.ENVIRONMENT === 'development') {
    const value = env[name];
    if (value !== undefined) {
      return typeof value === 'string' ? value : value.get();
    }
    if (name === LEGACY_INTERNAL_API_SECRET) {
      throw new Error(`${LEGACY_INTERNAL_API_SECRET} is not configured`);
    }
    return workerSecretsFor(env.STS, { brokerProof: stsBrokerProof(env) }).get(name, ctx);
  }
  if (name === LEGACY_INTERNAL_API_SECRET) {
    // Production pins the scoped token and no policy grants the shared secret; any other
    // non-production deployment reads its binding.
    if (env.ENVIRONMENT === 'production') {
      throw new SecretUnavailableError('not_granted', { secretName: name });
    }
    const value = env[LEGACY_INTERNAL_API_SECRET];
    if (value === undefined) throw new Error(`${LEGACY_INTERNAL_API_SECRET} is not configured`);
    return typeof value === 'string' ? value : value.get();
  }

  const binding = env.STS;
  return workerSecretsFor(binding, { brokerProof: stsBrokerProof(env) }).get(name, ctx);
}
