import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). Both values resolve from `/shared`; services/sts/policy/
 * kilo-ai-attribution.yaml grants both names.
 */
const BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  AI_ATTRIBUTION_ADMIN_SECRET: 'ADMIN_SECRET',
} as const;

export type AiAttributionSecretName = keyof typeof BINDINGS;

type DevSecretBinding = string | { get(): Promise<string> };

export type AiAttributionSecretsEnv = {
  ENVIRONMENT?: string;
  NEXTAUTH_SECRET?: DevSecretBinding;
  ADMIN_SECRET?: DevSecretBinding;
  STS?: BundleBinding;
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
 * The named dev profile keeps its existing bindings. Production reads only STS. The Worker
 * request's `ctx` keeps bundle revalidation alive.
 */
export async function readAiAttributionSecret(
  env: AiAttributionSecretsEnv,
  name: AiAttributionSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (env.ENVIRONMENT === 'development') {
    const bindingName = BINDINGS[name];
    const value = env[bindingName];
    if (value === undefined) throw new Error(`${bindingName} is not configured`);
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
