import {
  brokerProofFromEnv,
  workerSecretsFor,
  type BrokerProofEnv,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { LATENCY_INGEST_DEPLOYMENTS } from '@kilocode/worker-uts-auth';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). `NEXTAUTH_SECRET` resolves from `/shared` and services/sts/policy/
 * latency-ingest.yaml grants it. The `local` profile deploys no STS binding: it reads a plain
 * string from `.dev.vars`.
 */
export const BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
} as const;

export type LatencyIngestSecretName = keyof typeof BINDINGS;

export type LatencyIngestSecretsEnv = BrokerProofEnv & {
  /** `production` on the deployment; `development` on `env.local`. */
  WORKER_ENV?: string;
  /** A plain string under the local profile (`env.local`), read from `.dev.vars`. */
  NEXTAUTH_SECRET?: string;
  STS?: BundleBinding;
};

/**
 * Runtime reads use the STS bundle. The local profile keeps its plain `.dev.vars` value; every
 * other environment fails closed without the binding, never falling back to a plain value. The
 * invoking request keeps any revalidation it starts alive via `ctx`.
 */
export async function readLatencyIngestSecret(
  env: LatencyIngestSecretsEnv,
  name: LatencyIngestSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (env.WORKER_ENV === 'development') {
    const value = env.NEXTAUTH_SECRET;
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`${name} is not configured`);
    }
    return value;
  }
  const binding = env.STS;
  if (binding === undefined) throw new Error('the STS service binding is missing');
  const value = await workerSecretsFor(binding, {
    brokerProof: brokerProofFromEnv(env, LATENCY_INGEST_DEPLOYMENTS.production, 'production'),
  }).get(name, ctx);
  if (value.length === 0) throw new Error(`${name} is empty in the STS bundle`);
  return value;
}
