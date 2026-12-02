import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). `WORKOS_API_KEY` and `WORKOS_CLIENT_ID` resolve from
 * `/workloads/cloudflare-scim-sync`; `INTERNAL_API_SECRET` from `/shared`.
 * services/sts/policy/cloudflare-scim-sync.yaml grants all three.
 */
const BINDINGS = {
  WORKOS_API_KEY: 'WORKOS_API_KEY',
  WORKOS_CLIENT_ID: 'WORKOS_CLIENT_ID',
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
} as const;

export type ScimSyncSecretName = keyof typeof BINDINGS;

type StagingSecretBinding = string | { get(): Promise<string> };

export type ScimSyncSecretsEnv = Partial<Record<ScimSyncSecretName, StagingSecretBinding>> & {
  ENVIRONMENT?: string;
  STS?: BundleBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * The named staging deployment still reads its existing bindings. Production reads only STS.
 * The alarm's `ctx` keeps any bundle revalidation it starts alive.
 */
export async function readScimSyncSecret(
  env: ScimSyncSecretsEnv,
  name: ScimSyncSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (env.ENVIRONMENT === 'staging') {
    const binding = BINDINGS[name];
    const value = env[binding];
    if (value === undefined) throw new Error(`${binding} is not configured`);
    return typeof value === 'string' ? value : value.get();
  }

  const binding = env.STS;
  if (binding === undefined) {
    throw new Error('the STS service binding is missing');
  }
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client.get(name, ctx);
}
