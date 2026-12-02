import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). `NEXTAUTH_SECRET` and `INTERNAL_API_SECRET` resolve from `/shared`;
 * `SESSION_SYNC_SECRET` resolves from `/workloads/session-sync`.
 * services/sts/policy/session-sync.yaml grants them.
 */
export type SessionSyncSecretName =
  | 'NEXTAUTH_SECRET'
  | 'SESSION_SYNC_SECRET'
  | 'INTERNAL_API_SECRET';

export type SessionSyncSecretsEnv = {
  STS?: BundleBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Reads one secret from the bundle and returns it as stored, empty included, so every caller
 * keeps its own minimum and empty-value handling. `ctx` belongs to the invocation doing the read
 * (the Worker request, queue batch or Durable Object): a bundle revalidation it starts runs under
 * that invocation's `waitUntil`.
 */
export async function readSessionSyncSecret(
  env: SessionSyncSecretsEnv,
  name: SessionSyncSecretName,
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
