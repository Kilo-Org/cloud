import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). All three resolve from `/shared`;
 * services/sts/policy/kilo-code-review-worker.yaml grants them.
 */
export type CodeReviewInfraSecretName =
  | 'INTERNAL_API_SECRET'
  | 'CODE_REVIEW_CALLBACK_TOKEN_SECRET'
  | 'CODE_REVIEW_WORKER_AUTH_TOKEN';

export type CodeReviewInfraSecretsEnv = {
  STS?: BundleBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Reads one secret from the bundle and returns it as stored, empty included, so every caller keeps
 * its own empty-value handling. `ctx` belongs to the invocation doing the read (the Worker request,
 * queue batch or Durable Object): a bundle revalidation it starts runs under that invocation's
 * `waitUntil`.
 */
export async function readCodeReviewInfraSecret(
  env: CodeReviewInfraSecretsEnv,
  name: CodeReviewInfraSecretName,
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
