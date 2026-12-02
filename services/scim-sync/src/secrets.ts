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
export type ScimSyncSecretName = 'WORKOS_API_KEY' | 'WORKOS_CLIENT_ID' | 'INTERNAL_API_SECRET';

export type ScimSyncSecretsEnv = {
  STS?: BundleBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Reads one secret from the bundle and returns it as stored, empty included, so every caller
 * keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the
 * Durable Object alarm): a bundle revalidation it starts runs under that invocation's `waitUntil`.
 */
export async function readScimSyncSecret(
  env: ScimSyncSecretsEnv,
  name: ScimSyncSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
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
