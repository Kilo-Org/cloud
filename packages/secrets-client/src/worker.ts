import {
  brokerProofFromEnv,
  BundleResultSchema,
  StsTransportError,
  mintBrokerProof,
  parseRpcResult,
  validateBrokerProofOptions,
  type BrokerProofEnv,
  type BrokerProofOptions,
  type BundleRequest,
  type BundleResult,
} from '@kilocode/sts-contracts';
import { createSecrets } from './client';
import type { Secrets } from './types';

export { brokerProofFromEnv } from '@kilocode/sts-contracts';
export type { BrokerProofEnv, BrokerProofOptions } from '@kilocode/sts-contracts';

/**
 * The broker proof settings for a Worker deployment. Only an exact `development` environment
 * flag selects the development STS environment; every other value, including an absent one,
 * selects production.
 */
export function brokerProofForWorker(
  env: BrokerProofEnv,
  caller: string,
  environmentFlag: string | undefined
): BrokerProofOptions {
  return brokerProofFromEnv(
    env,
    caller,
    environmentFlag === 'development' ? 'development' : 'production'
  );
}

/**
 * The per-workload broker caller proof every call carries toward STS. Malformed settings throw at
 * construction.
 */
export type WorkerSecretsOptions = { brokerProof: BrokerProofOptions };

/**
 * The STS entrypoint as a consumer's service binding exposes it. A Worker binds the class as
 * `{ binding: "STS", service: "sts", entrypoint: "SecretsBroker", props: { caller } }`.
 */
export type BundleBinding = {
  getBundle(request: BundleRequest, proof: string): Promise<BundleResult>;
};

/** One bundle client per binding, so one bundle per isolate across every request that reads it. */
const clients = new WeakMap<BundleBinding, Secrets>();
/** The proof settings each pooled client was built with, to refuse a mismatched second call. */
const proofByBinding = new WeakMap<BundleBinding, BrokerProofOptions>();

function sameBrokerProof(held: BrokerProofOptions | undefined, next: BrokerProofOptions): boolean {
  if (held === undefined) return false;
  return (
    held.key === next.key && held.caller === next.caller && held.environment === next.environment
  );
}

/** Reads the workload's whole bundle over the account-internal service binding. */
export function createWorkerSecrets(
  binding: BundleBinding,
  options: WorkerSecretsOptions
): Secrets {
  const brokerProof = validateBrokerProofOptions(options.brokerProof);
  return createSecrets(async request => {
    // A fresh proof per RPC call: it binds a 30-second bucket, so it is minted here, never cached.
    const raw = await binding.getBundle(request, await mintBrokerProof(brokerProof, 'getBundle'));
    // The binding answers raw data, so this boundary validates it once and disposes the RPC
    // result in the same step; the client then consumes the validated result without parsing
    // it a second time. A malformed answer (null included) is a contract breach here, never a
    // raw TypeError from reading its disposer.
    // https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/
    const parsed = parseRpcResult(
      raw,
      BundleResultSchema,
      'STS answered a result that does not match the bundle contract'
    );
    if (!parsed.ok) {
      throw new StsTransportError('malformed_response', parsed.message, { cause: parsed.error });
    }
    return { result: parsed.data };
  });
}

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
export type LegacySecretValue = string | { get(): Promise<string> };

/** Where a Worker's secrets come from: its Secrets Store bindings, or the STS bundle. */
export type SecretsSource = 'secrets-store' | 'sts';

/** The selector variables a deployment carries; a Worker reads only the ones it binds. */
export type SecretsSourceEnv = {
  ENVIRONMENT?: string;
  WORKER_ENV?: string;
  SECRETS_SOURCE?: string;
};

function validSecretsSource(value: string | undefined): SecretsSource | undefined {
  return value === 'secrets-store' || value === 'sts' ? value : undefined;
}

/**
 * The source a deployment's selector variables fix, or `undefined` when they name no source.
 * Production always reads the bundle. `WORKER_ENV=development` reads the store when
 * `SECRETS_SOURCE` is absent and validates an explicit value, refusing anything but `sts` or
 * `secrets-store`; any other `WORKER_ENV` value refuses. `ENVIRONMENT=development` decides the
 * same way, and any other `ENVIRONMENT` value decides only through a valid selector. Callers
 * fail closed on `undefined`.
 */
export function secretsSource(env: SecretsSourceEnv): SecretsSource | undefined {
  if (env.WORKER_ENV !== undefined) {
    if (env.WORKER_ENV === 'production') return 'sts';
    if (env.WORKER_ENV !== 'development') return undefined;
    return env.SECRETS_SOURCE === undefined
      ? 'secrets-store'
      : validSecretsSource(env.SECRETS_SOURCE);
  }
  if (env.ENVIRONMENT === 'production') return 'sts';
  if (env.ENVIRONMENT === 'development') {
    return env.SECRETS_SOURCE === undefined
      ? 'secrets-store'
      : validSecretsSource(env.SECRETS_SOURCE);
  }
  return validSecretsSource(env.SECRETS_SOURCE);
}

/**
 * Reads one legacy binding by name and returns it as stored, empty included, so every caller
 * keeps its own empty-value handling. A missing binding refuses the read.
 */
export async function readLegacyBinding<N extends string>(
  env: Readonly<Partial<Record<N, LegacySecretValue | undefined>>>,
  name: N
): Promise<string> {
  const value = env[name];
  if (value === undefined) {
    throw new Error(`${name} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}

/**
 * The one client for `binding`, created on first use. A Worker without the binding cannot read
 * the bundle; that is a deploy error, not a retryable failure.
 */
export function workerSecretsFor(
  binding: BundleBinding | undefined,
  options: WorkerSecretsOptions
): Secrets {
  if (binding === undefined) {
    throw new Error('Cannot read secrets: the STS service binding is missing');
  }
  let client = clients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding, options);
    clients.set(binding, client);
    proofByBinding.set(binding, options.brokerProof);
  } else if (!sameBrokerProof(proofByBinding.get(binding), options.brokerProof)) {
    throw new Error('workerSecretsFor called with mismatched broker proof options for one binding');
  }
  return client;
}
