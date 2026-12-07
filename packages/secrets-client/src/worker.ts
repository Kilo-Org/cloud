import type { BundleRequest, BundleResult } from '@kilocode/sts-contracts';
import { createSecrets } from './client';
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
    const result = await binding.getBundle(request);
    // workerd gives every object an RPC call returns a disposer. Until it runs, the call stays
    // open: the request that made it does not finish, and STS's side ends as canceled when that
    // request finally does. The bundle is plain data, so it stays readable after disposal.
    // https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/
    const dispose: unknown = Reflect.get(result, Symbol.dispose);
    if (typeof dispose === 'function') Reflect.apply(dispose, result, []);
    return result;
  });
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
