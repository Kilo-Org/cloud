import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';

/** The same `STS` handle as the web service-token client declares it. */
type ServiceTokenBinding = NonNullable<WebInternalAuthEnv['STS']>;
import {
  createWorkerSecrets,
  SecretUnavailableError,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the Secrets Store binding the production manifest still holds.
 * `OPENROUTER_API_KEY` resolves from `/shared`; `BENCHMARK_CASE_CAPABILITY_SECRET` is this
 * workload's own credential from `/workloads/auto-routing-benchmark` and has no Secrets Store
 * binding, so STS holds its only copy. services/sts/policy/auto-routing-benchmark.yaml grants
 * both.
 *
 * `INTERNAL_API_SECRET` has no production read: the non-production legacy gateway arm
 * (`BENCHMARK_CASE_GATEWAY_AUTH=legacy`, local `pnpm dev`) reads it from its local STS bundle and
 * signs the gateway assignment with it. It never verifies a case capability; only
 * `BENCHMARK_CASE_CAPABILITY_SECRET` does. Production pins the gateway arm to STS, so the policy
 * no longer grants the name.
 *
 * `BOT_TOKEN_MINT_SECRET` has no production read either: production mints every bot token at UTS
 * over `uts:bot-token.mint` and pins `BENCHMARK_BOT_MINT_SENDER_AUTH=sts`, so only the
 * non-production legacy Web-mint arm reads it from its local STS bundle. The policy no longer
 * grants it. Nothing reads the bindings below in production: they are the rollback copies the
 * policy/reader name check and the copier table's retained entries still track.
 */
export const BINDINGS = {
  BENCHMARK_CASE_CAPABILITY_SECRET: 'BENCHMARK_CASE_CAPABILITY_SECRET',
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
  BOT_TOKEN_MINT_SECRET: 'BOT_TOKEN_MINT_SECRET',
  OPENROUTER_API_KEY: 'OPENROUTER_API_KEY',
} as const;

export type AutoRoutingBenchmarkSecretName = keyof typeof BINDINGS;

export type AutoRoutingBenchmarkSecretsEnv = {
  /**
   * The one `STS` binding: `service: "sts"`, entrypoint `SecretsBroker`. A Worker that also mints
   * web service tokens types the same handle with that client's RPC surface, so the reader accepts
   * either shape and narrows to the bundle it reads; both name the same runtime binding.
   */
  STS?: BundleBinding | ServiceTokenBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Hono's `executionCtx` getter throws outside a request context, which is how unit tests call the
 * routes. A missing context only costs the `waitUntil` keep-alive for a bundle revalidation; it
 * never changes which secret a read returns.
 */
export function requestContext(c: {
  executionCtx: SecretsExecutionContext;
}): SecretsExecutionContext | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

/**
 * Reads one secret from the bundle and returns it as stored, empty included, so every caller keeps
 * its own empty-value handling. `ctx` belongs to the invocation doing the read (the Worker request,
 * queue batch or container Durable Object): a bundle revalidation it starts runs under that
 * invocation's `waitUntil`.
 */
export async function readAutoRoutingBenchmarkSecret(
  env: AutoRoutingBenchmarkSecretsEnv,
  name: AutoRoutingBenchmarkSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const binding = env.STS;
  if (binding === undefined) {
    throw new Error('the STS service binding is missing');
  }
  // Both shapes name the one `SecretsBroker` binding; the bundle surface is the one read here.
  const bundleBinding = binding as BundleBinding;
  let client = stsClients.get(bundleBinding);
  if (client === undefined) {
    client = createWorkerSecrets(bundleBinding);
    stsClients.set(bundleBinding, client);
  }
  return client.get(name, ctx);
}

/**
 * Reads a secret a deployment may not serve yet, as during a split's rolling cutover. A name
 * that is missing, ungranted or served by an unavailable bundle answers `undefined`; only a
 * missing STS binding still throws, because that is a wiring fault rather than a rollout state.
 */
export async function readOptionalAutoRoutingBenchmarkSecret(
  env: AutoRoutingBenchmarkSecretsEnv,
  name: AutoRoutingBenchmarkSecretName,
  ctx?: SecretsExecutionContext
): Promise<string | undefined> {
  try {
    return await readAutoRoutingBenchmarkSecret(env, name, ctx);
  } catch (error) {
    if (error instanceof SecretUnavailableError) return undefined;
    throw error;
  }
}
