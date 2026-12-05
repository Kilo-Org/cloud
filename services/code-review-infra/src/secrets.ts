import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). services/sts/policy/ grants them to this workload; the Worker never reads a
 * plain binding or the Secrets Store. `INTERNAL_API_SECRET` keeps no read at all: the Cloud Agent
 * Next caller sends STS, so no request asks for it.
 */
const SECRET_NAMES = [
  'INTERNAL_API_SECRET',
  'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
  'CODE_REVIEW_WORKER_AUTH_TOKEN',
] as const;

export type CodeReviewInfraSecretName = (typeof SECRET_NAMES)[number];

/** The bindings a secret read needs: the STS bundle broker. */
export type CodeReviewInfraSecretsEnv = { STS?: BundleBinding };

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Reads one secret from the STS bundle and returns it as stored, empty included, so every caller
 * keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the Worker
 * request, queue batch or Durable Object): a bundle revalidation it starts runs under that
 * invocation's `waitUntil`.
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
  return readBundleSecret(binding, name, ctx);
}

/**
 * Reads one secret from the STS bundle over `binding`, through the isolate's one client for that
 * binding.
 */
export async function readBundleSecret(
  binding: BundleBinding,
  name: CodeReviewInfraSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client.get(name, ctx);
}
