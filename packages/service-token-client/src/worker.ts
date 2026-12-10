import { MintResultSchema, type MintRequest, type MintResult } from '@kilocode/sts-contracts';
import { createServiceTokens } from './client';
import { ServiceTokenTransportError } from './errors';
import type { ServiceTokens } from './types';

/**
 * STS answers a mint over the binding within its 5 s signer deadline; the rest is transit and a
 * loaded isolate.
 */
export const WORKER_ATTEMPT_TIMEOUT_MS = 10_000;

/**
 * The STS entrypoint as a consumer's service binding exposes it. A Worker binds the class as
 * `{ binding: "STS", service: "sts", entrypoint: "SecretsBroker", props: { caller } }`.
 */
export type MintBinding = {
  mintTokens(request: MintRequest): Promise<MintResult>;
};

/** Mints service tokens over the account-internal service binding (identity `worker-binding`). */
export function createWorkerServiceTokens(binding: MintBinding): ServiceTokens {
  return createServiceTokens(
    async request => {
      const raw = await binding.mintTokens(request);
      // workerd gives every object an RPC call returns a disposer. Until it runs, the call stays
      // open: the request that made it does not finish, and STS's side ends as canceled when that
      // request finally does. The result is plain data, so it stays readable after disposal.
      // https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/
      const dispose: unknown = Reflect.get(raw, Symbol.dispose);
      if (typeof dispose === 'function') Reflect.apply(dispose, raw, []);
      // The binding answers raw data, so this boundary validates it once; the client then
      // consumes the validated result without parsing it a second time.
      const parsed = MintResultSchema.safeParse(raw);
      if (!parsed.success) {
        throw new ServiceTokenTransportError(
          'malformed_response',
          'STS answered a mint result that does not match the contract',
          { cause: parsed.error }
        );
      }
      return { result: parsed.data };
    },
    { attemptTimeoutMs: WORKER_ATTEMPT_TIMEOUT_MS }
  );
}

const tokensByBinding = new WeakMap<MintBinding, ServiceTokens>();

/**
 * The isolate's one client for `binding`, created on first use. A caller with the binding at
 * module scope can hold `createWorkerServiceTokens(binding)` directly instead.
 */
export function workerServiceTokensFor(binding: MintBinding): ServiceTokens {
  let tokens = tokensByBinding.get(binding);
  if (tokens === undefined) {
    tokens = createWorkerServiceTokens(binding);
    tokensByBinding.set(binding, tokens);
  }
  return tokens;
}
