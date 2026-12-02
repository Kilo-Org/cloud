import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). `O11Y_CF_AE_API_TOKEN` resolves from `/shared` (the analytics token other
 * Workers read too); `GF_SECRET_KEY` lives in `/workloads/kilo-ops`.
 * services/sts/policy/kilo-ops.yaml grants both.
 */
export type KiloOpsSecretName = 'O11Y_CF_AE_API_TOKEN' | 'GF_SECRET_KEY';

export type KiloOpsSecretsEnv = {
  STS?: BundleBinding;
  /** `production` or `development`: only a production deployment is logged for a missing source. */
  ENVIRONMENT?: string;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Whether this deployment has a source for `name` at all: the STS binding is what every read
 * needs, and a missing one means the deployment runs the feature off rather than failing it. A
 * caller that offers a feature gated on a secret uses this to tell "this deployment runs that
 * feature off" from "a read failed", which are different answers to its caller.
 */
export function secretConfigured(env: KiloOpsSecretsEnv, _name: KiloOpsSecretName): boolean {
  return env.STS !== undefined;
}

/**
 * Reads one secret from the bundle and returns it as stored, empty included, so every caller keeps
 * its own empty-value handling. `ctx` belongs to the invocation doing the read (the Durable Object
 * request): a bundle revalidation it starts runs under that invocation's `waitUntil`.
 */
export async function readKiloOpsSecret(
  env: KiloOpsSecretsEnv,
  name: KiloOpsSecretName,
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

/** What one read produced, for a caller that has to answer its own HTTP. */
type SecretRead = { state: 'value'; value: string } | { state: 'off' } | { state: 'failed' };

/**
 * One read, classified: `off` when this deployment binds no STS, so the feature it feeds is not
 * deployed here; `failed` when a configured source refused the read. Neither returns a value, and a
 * caller tells them apart so an absent feature does not read as a broken one. An `off` in
 * production is logged, because there the absence is a broken deploy rather than a choice.
 */
export async function readSecretState(
  env: KiloOpsSecretsEnv,
  name: KiloOpsSecretName,
  ctx?: SecretsExecutionContext
): Promise<SecretRead> {
  try {
    if (!secretConfigured(env, name)) {
      // A deployment that never binds STS runs the feature off (dev), so it stays quiet. The same
      // absence in production is a broken deploy, not a choice, and has no read to fail: say so,
      // or it answers 503 with nothing in the logs.
      if (env.ENVIRONMENT === 'production') {
        console.error(`[readSecretState] ${name} has no source bound in this deployment`);
      }
      return { state: 'off' };
    }
    return { state: 'value', value: await readKiloOpsSecret(env, name, ctx) };
  } catch (err) {
    console.error(
      '[readSecretState] secret read failed:',
      err instanceof Error ? err.message : err
    );
    return { state: 'failed' };
  }
}
