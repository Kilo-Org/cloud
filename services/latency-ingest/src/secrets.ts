import {
  brokerProofFromEnv,
  parseWorkerEnvironment,
  workerSecretsFor,
  WORKER_ENV_ERROR_MESSAGE,
  WORKER_SECRET_CONTRACTS,
  type BrokerProofEnv,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { LATENCY_INGEST_SERVICE_NAME } from '@kilocode/worker-uts-auth';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). Derived from the shared Worker secret contract so this reader, its
 * policy and the STS parity tests cannot drift apart. The `local` profile deploys no STS
 * binding: it reads a plain string from `.dev.vars`.
 */
export const BINDINGS = WORKER_SECRET_CONTRACTS[LATENCY_INGEST_SERVICE_NAME].bindings;

export type LatencyIngestSecretName = keyof typeof BINDINGS;
export type LatencyIngestBindingName = (typeof BINDINGS)[LatencyIngestSecretName];

/** Bounded reasons a secret read fails local configuration checks. */
export type LatencyIngestSecretConfigReason =
  | 'not_configured'
  | 'binding_missing'
  | 'empty'
  | 'invalid_environment';

/**
 * A local configuration failure, classified with a bounded reason so the caller's
 * structured log can tell a missing binding from an empty value without echoing
 * the raw error message or the secret.
 */
export class LatencyIngestSecretConfigError extends Error {
  readonly reason: LatencyIngestSecretConfigReason;

  constructor(reason: LatencyIngestSecretConfigReason, message: string) {
    super(message);
    this.name = 'LatencyIngestSecretConfigError';
    this.reason = reason;
  }
}

export type LatencyIngestSecretsEnv = BrokerProofEnv & {
  /** `production` on the deployment; `development` on `env.local`. */
  WORKER_ENV?: string;
  STS?: BundleBinding;
} & Partial<Record<LatencyIngestBindingName, string>>;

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
  const workerEnv = parseWorkerEnvironment(env.WORKER_ENV);
  if (workerEnv === undefined) {
    throw new LatencyIngestSecretConfigError('invalid_environment', WORKER_ENV_ERROR_MESSAGE);
  }
  if (workerEnv === 'development') {
    const bindingName = BINDINGS[name];
    const value = env[bindingName];
    if (typeof value !== 'string' || value.length === 0) {
      throw new LatencyIngestSecretConfigError(
        typeof value === 'string' ? 'empty' : 'not_configured',
        `${name} is not configured`
      );
    }
    return value;
  }
  const binding = env.STS;
  if (binding === undefined) {
    throw new LatencyIngestSecretConfigError(
      'binding_missing',
      'the STS service binding is missing'
    );
  }
  const value = await workerSecretsFor(binding, {
    brokerProof: brokerProofFromEnv(env, LATENCY_INGEST_SERVICE_NAME, workerEnv),
  }).get(name, ctx);
  if (value.length === 0) {
    throw new LatencyIngestSecretConfigError('empty', `${name} is empty in the STS bundle`);
  }
  return value;
}
