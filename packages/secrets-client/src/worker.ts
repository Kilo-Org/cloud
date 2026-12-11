import { BundleResultSchema, type BundleRequest, type BundleResult } from '@kilocode/sts-contracts';
import { createSecrets } from './client';
import { SecretTransportError } from './errors';
import type { Secrets } from './types';

/**
 * The STS entrypoint as a consumer's service binding exposes it. A Worker binds the class as
 * `{ binding: "STS", service: "sts", entrypoint: "SecretsBroker", props: { caller } }`.
 */
export type BundleBinding = {
  getBundle(request: BundleRequest): Promise<BundleResult>;
};

/** One bundle client per binding, so one bundle per isolate across every request that reads it. */
const clients = new WeakMap<BundleBinding, Secrets>();

/** Reads the workload's whole bundle over the account-internal service binding. */
export function createWorkerSecrets(binding: BundleBinding): Secrets {
  return createSecrets(async request => {
    const raw = await binding.getBundle(request);
    // workerd gives every object an RPC call returns a disposer. Until it runs, the call stays
    // open: the request that made it does not finish, and STS's side ends as canceled when that
    // request finally does. The bundle is plain data, so it stays readable after disposal.
    // https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/
    const dispose: unknown = Reflect.get(raw, Symbol.dispose);
    if (typeof dispose === 'function') Reflect.apply(dispose, raw, []);
    // The binding answers raw data, so this boundary validates it once; the client then
    // consumes the validated result without parsing it a second time.
    const parsed = BundleResultSchema.safeParse(raw);
    if (!parsed.success) {
      throw new SecretTransportError(
        'malformed_response',
        'STS answered a result that does not match the bundle contract',
        { cause: parsed.error }
      );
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
export function workerSecretsFor(binding: BundleBinding | undefined): Secrets {
  if (binding === undefined) {
    throw new Error('Cannot read secrets: the STS service binding is missing');
  }
  let client = clients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    clients.set(binding, client);
  }
  return client;
}
