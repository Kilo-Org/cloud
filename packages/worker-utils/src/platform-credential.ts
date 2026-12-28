import type {
  BrokerProofOptions,
  MintBinding,
  ServiceTokenRequest,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import { requireWorkerEnvironment } from '@kilocode/sts-contracts';
import { readStsToken, type StsTokenUnavailableReason } from './sts-sender.js';

/** The resolved credential as the header a request carries. */
export type PlatformCredential = { header: string; value: string };

export type PlatformCredentialFailure = StsTokenUnavailableReason;

/**
 * No credential for a KiloClaw platform call. `retryable` is true only for `token_unavailable`:
 * STS gave no token in time and a later attempt can succeed. A denied token or a missing binding
 * needs a policy or deployment change. Neither case ever falls back to `INTERNAL_API_SECRET`.
 */
export class PlatformCredentialError extends Error {
  constructor(
    readonly reason: PlatformCredentialFailure,
    readonly retryable: boolean
  ) {
    super(`KiloClaw platform credential unavailable: ${reason}`);
    this.name = 'PlatformCredentialError';
  }
}

/** The bindings the KiloClaw platform credential resolution reads. */
export type KiloclawPlatformCredentialEnv = {
  WORKER_ENV?: string;
  STS?: MintBinding;
};

export type KiloclawPlatformCredentialOptions = {
  /** Broker proof settings for the STS mint. */
  brokerProof: () => BrokerProofOptions;
};

/**
 * The credential for one KiloClaw platform route, minted over STS for that route's own scope.
 */
export async function kiloclawPlatformCredential(
  env: KiloclawPlatformCredentialEnv,
  target: ServiceTokenRequest,
  ctx: ServiceTokensExecutionContext | undefined,
  options: KiloclawPlatformCredentialOptions
): Promise<PlatformCredential> {
  requireWorkerEnvironment(env.WORKER_ENV);
  const read = await readStsToken(env.STS, target, ctx, { brokerProof: options.brokerProof() });
  if (read.kind === 'unavailable') {
    throw new PlatformCredentialError(read.reason, read.reason === 'token_unavailable');
  }
  return { header: 'authorization', value: `Bearer ${read.token}` };
}
