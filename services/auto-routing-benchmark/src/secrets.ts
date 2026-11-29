import type { WebInternalAuthEnv } from '@kilocode/worker-utils/web-internal-credential';

/** The same `STS` handle as the web service-token client declares it. */
type ServiceTokenBinding = NonNullable<WebInternalAuthEnv['STS']>;
import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. All three resolve from `/shared`;
 * services/sts/policy/auto-routing-benchmark.yaml grants them.
 */
const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
  BOT_TOKEN_MINT_SECRET: 'BOT_TOKEN_MINT_SECRET',
  OPENROUTER_API_KEY: 'OPENROUTER_API_KEY',
} as const;

export type AutoRoutingBenchmarkSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[AutoRoutingBenchmarkSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

/**
 * `SECRETS_SOURCE` selects where every read goes: `secrets-store` reads the binding the
 * deployment holds today, `sts` reads the bundle over the `STS` service binding. An absent value
 * means `secrets-store`, so merging this path changes nothing until secrets-cutover flips the
 * variable. The `sts` source never falls back to the legacy binding: a failed bundle read fails
 * the read.
 */
export type AutoRoutingBenchmarkSecretsEnv = Partial<Record<BindingName, LegacySecretValue>> & {
  SECRETS_SOURCE?: string;
  /**
   * The one `STS` binding: `service: "sts"`, entrypoint `SecretsBroker`. A Worker that also mints
   * web service tokens types the same handle with that client's RPC surface, so the reader accepts
   * either shape and narrows to the bundle it reads; both name the same runtime binding.
   */
  STS?: BundleBinding | ServiceTokenBinding;
};

export type SecretsSource = 'secrets-store' | 'sts';

/** Fails closed: an unrecognised value refuses every read instead of guessing a source. */
export function secretsSource(
  env: Pick<AutoRoutingBenchmarkSecretsEnv, 'SECRETS_SOURCE'>
): SecretsSource {
  const source = env.SECRETS_SOURCE ?? 'secrets-store';
  if (source !== 'secrets-store' && source !== 'sts') {
    throw new Error('SECRETS_SOURCE must be either "secrets-store" or "sts"');
  }
  return source;
}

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
 * Reads one secret from the selected source and returns it as stored, empty included, so every
 * caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the
 * Worker request, queue batch or container Durable Object): a bundle revalidation it starts runs
 * under that invocation's `waitUntil`.
 */
export async function readAutoRoutingBenchmarkSecret(
  env: AutoRoutingBenchmarkSecretsEnv,
  name: AutoRoutingBenchmarkSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (secretsSource(env) === 'sts') {
    const binding = env.STS;
    if (binding === undefined) {
      throw new Error('SECRETS_SOURCE is "sts" but the STS service binding is missing');
    }
    return readBundleSecret(binding, name, ctx);
  }
  return readSecretsStoreSecret(env, name);
}

/**
 * Reads `name` from the bundle over `binding`, whatever `SECRETS_SOURCE` says. The `sts` source and
 * the source comparison (secrets-compare.ts) share the isolate's one client and bundle.
 */
export async function readBundleSecret(
  binding: NonNullable<AutoRoutingBenchmarkSecretsEnv['STS']>,
  name: AutoRoutingBenchmarkSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  // Both shapes name the one `SecretsBroker` binding; the bundle surface is the one read here.
  const bundleBinding = binding as BundleBinding;
  let client = stsClients.get(bundleBinding);
  if (client === undefined) {
    client = createWorkerSecrets(bundleBinding);
    stsClients.set(bundleBinding, client);
  }
  return client.get(name, ctx);
}

/** Reads `name`'s legacy binding as stored, whatever `SECRETS_SOURCE` says. */
export async function readSecretsStoreSecret(
  env: AutoRoutingBenchmarkSecretsEnv,
  name: AutoRoutingBenchmarkSecretName
): Promise<string> {
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}
