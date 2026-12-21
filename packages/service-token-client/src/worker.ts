import {
  MintResultSchema,
  StsTransportError,
  TOKEN_SIGNER_DEADLINE_MS,
  mintBrokerProof,
  parseRpcResult,
  validateBrokerProofOptions,
  type BrokerProofOptions,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { createServiceTokens } from './client';
import type { HeldServiceTokens, ServiceTokens } from './types';

export { brokerProofFromEnv } from '@kilocode/sts-contracts';
export type { BrokerProofEnv, BrokerProofOptions } from '@kilocode/sts-contracts';

/**
 * The per-workload broker caller proof every call carries toward STS. Malformed settings throw at
 * construction.
 */
export type WorkerServiceTokensOptions = { brokerProof: BrokerProofOptions };

/**
 * STS answers a mint over the binding within its signer deadline; the rest is transit and a loaded
 * isolate.
 */
export const WORKER_ATTEMPT_TIMEOUT_MS = TOKEN_SIGNER_DEADLINE_MS + 5_000;

/**
 * The STS entrypoint as a consumer's service binding exposes it. A Worker binds the class as
 * `{ binding: "STS", service: "sts", entrypoint: "SecretsBroker", props: { caller } }`.
 */
export type MintBinding = {
  mintTokens(request: MintRequest, proof: string): Promise<MintResult>;
};

/** Mints service tokens over the account-internal service binding (identity `worker-binding`). */
export function createWorkerServiceTokens(
  binding: MintBinding,
  options: WorkerServiceTokensOptions
): HeldServiceTokens {
  const brokerProof = validateBrokerProofOptions(options.brokerProof);
  return createServiceTokens(
    async request => {
      // A fresh proof per RPC call: it binds a 30-second bucket, so it is minted here, never
      // cached.
      const raw = await binding.mintTokens(
        request,
        await mintBrokerProof(brokerProof, 'mintTokens')
      );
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
    { attemptTimeoutMs: WORKER_ATTEMPT_TIMEOUT_MS }
  );
}

const tokensByBinding = new WeakMap<MintBinding, ServiceTokens>();
/** The proof settings each pooled client was built with, to refuse a mismatched second call. */
const proofByBinding = new WeakMap<MintBinding, BrokerProofOptions>();

function sameBrokerProof(held: BrokerProofOptions | undefined, next: BrokerProofOptions): boolean {
  if (held === undefined) return false;
  return (
    held.key === next.key && held.caller === next.caller && held.environment === next.environment
  );
}

/**
 * The isolate's one client for `binding`, created on first use. A caller with the binding at
 * module scope can hold `createWorkerServiceTokens(binding, options)` directly instead.
 */
export function workerServiceTokensFor(
  binding: MintBinding,
  options: WorkerServiceTokensOptions
): ServiceTokens {
  let tokens = tokensByBinding.get(binding);
  if (tokens === undefined) {
    tokens = createWorkerServiceTokens(binding, options);
    tokensByBinding.set(binding, tokens);
    proofByBinding.set(binding, options.brokerProof);
  } else if (!sameBrokerProof(proofByBinding.get(binding), options.brokerProof)) {
    throw new Error(
      'workerServiceTokensFor called with mismatched broker proof options for one binding'
    );
  }
  return tokens;
}
