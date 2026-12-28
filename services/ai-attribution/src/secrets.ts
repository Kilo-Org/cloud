import {
  brokerProofFromEnv,
  workerSecretsFor,
  type BrokerProofEnv,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). `NEXTAUTH_SECRET` resolves from `/shared` and services/sts/policy/
 * kilo-ai-attribution.yaml grants it. `AI_ATTRIBUTION_ADMIN_SECRET` has no production reader, so
 * the policy does not grant it; only the development Secrets Store binding serves it.
 */
const BINDINGS = WORKER_SECRET_CONTRACTS['kilo-ai-attribution'].bindings;

export type AiAttributionSecretName = keyof typeof BINDINGS;

type DevSecretBinding = string | { get(): Promise<string> };

export type AiAttributionSecretsEnv = BrokerProofEnv & {
  ENVIRONMENT?: string;
  NEXTAUTH_SECRET?: DevSecretBinding;
  ADMIN_SECRET?: DevSecretBinding;
  STS?: BundleBinding;
};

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

  return workerSecretsFor(env.STS, {
    brokerProof: brokerProofFromEnv(env, 'kilo-ai-attribution', 'production'),
  }).get(name, ctx);
}
