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
 * environment suffix) mapped to the Secrets Store binding the production manifest still holds.
 * Four resolve from `/shared` and services/sts/policy/auto-routing.yaml grants them.
 * `INTERNAL_API_SECRET` serves the non-production shared-key arms only: production pins every
 * sender switch to `sts`, and a rollback that re-admits the shared key must restore the grant
 * first, because every read goes over STS and the retained Secrets Store binding is no runtime
 * fallback. Nothing reads the bindings below: they are the rollback copy the copier table and the
 * policy/reader name check still track.
 */
export const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
  OPENROUTER_API_KEY: 'OPENROUTER_API_KEY',
  O11Y_CF_AE_API_TOKEN: 'O11Y_CF_AE_API_TOKEN',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  AUTO_ROUTING_DECISION_SECRET: 'AUTO_ROUTING_DECISION_SECRET',
} as const;

export type AutoRoutingSecretName = keyof typeof BINDINGS;

export type AutoRoutingSecretsEnv = {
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
 * its own empty-value handling. `ctx` belongs to the invocation doing the read (the Worker request
 * or the usage-writer Durable Object): a bundle revalidation it starts runs under that invocation's
 * `waitUntil`.
 */
export async function readAutoRoutingSecret(
  env: AutoRoutingSecretsEnv,
  name: AutoRoutingSecretName,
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
