import {
  MintResultSchema,
  StsTransportError,
  parseRpcResult,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { createServiceTokens } from './client';
import type { HeldServiceTokens, ServiceTokens } from './types';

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

/** Options for `createWorkerServiceTokens`; see `ServiceTokensOptions` in `client.ts`. */
export type WorkerServiceTokensOptions = {
  /** Batch window forwarded to the client; `0` coalesces only synchronous bursts. */
  batchWindowMs?: number;
};

/** Mints service tokens over the account-internal service binding (identity `worker-binding`). */
export function createWorkerServiceTokens(
  binding: MintBinding,
  options: WorkerServiceTokensOptions = {}
): HeldServiceTokens {
  return createServiceTokens(
    async request => {
      const raw = await binding.mintTokens(request);
      // The binding answers raw data, so this boundary validates it once and disposes the RPC
      // result in the same step; the client then consumes the validated result without parsing
      // it a second time. A malformed answer (null included) is a contract breach here, never a
      // raw TypeError from reading its disposer.
      // https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/
      const parsed = parseRpcResult(
        raw,
        MintResultSchema,
        'STS answered a mint result that does not match the contract'
      );
      if (!parsed.ok) {
        throw new StsTransportError('malformed_response', parsed.message, {
          cause: parsed.error,
        });
      }
      return { result: parsed.data };
    },
    {
      attemptTimeoutMs: WORKER_ATTEMPT_TIMEOUT_MS,
      ...(options.batchWindowMs !== undefined ? { batchWindowMs: options.batchWindowMs } : {}),
    }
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
