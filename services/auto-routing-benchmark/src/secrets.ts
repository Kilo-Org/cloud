import {
  SecretUnavailableError,
  workerSecretsFor,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { honoExecutionCtx, type StsBinding } from '@kilocode/worker-utils/sts-sender';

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
  /** The one `STS` binding: `service: "sts"`, entrypoint `SecretsBroker`. */
  STS?: StsBinding;
};

/**
 * The request's Hono execution context, or undefined outside one (the way unit tests call the
 * routes). A missing context only costs the `waitUntil` keep-alive for a bundle revalidation; it
 * never changes which secret a read returns.
 */
export { honoExecutionCtx as requestContext };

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
  return workerSecretsFor(binding).get(name, ctx);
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
