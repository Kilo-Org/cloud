import type {
  BrokerProofOptions,
  MintBinding,
  ServiceTokenRequest,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import { requireWorkerEnvironment } from '@kilocode/sts-contracts';
import { readStsToken, senderAuth, type StsTokenUnavailableReason } from './sts-sender.js';

/** The resolved credential as the header a request carries. */
export type PlatformCredential = { header: string; value: string };

export type PlatformCredentialFailure =
  | StsTokenUnavailableReason
  | 'auth_misconfigured'
  | 'secret_missing';

/**
 * No credential for a KiloClaw platform call. `retryable` is true only for `token_unavailable`:
 * STS gave no token in time and a later attempt can succeed. A denied token, a missing binding
 * and a misconfigured switch need a policy or deployment change. Neither case ever falls back
 * to `INTERNAL_API_SECRET`.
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
  KILOCLAW_PLATFORM_AUTH?: string;
  STS?: MintBinding;
};

export type KiloclawPlatformCredentialOptions = {
  /** Broker proof settings for the STS mint, resolved only on the STS path. */
  brokerProof: () => BrokerProofOptions;
  /** Reads the legacy shared secret, called only on the non-production legacy path. */
  readLegacySecret: () => Promise<string>;
};

/**
 * The credential for one KiloClaw platform route, minted for that route's own scope. Production
 * (`WORKER_ENV=production`) pins STS regardless of the legacy switch; local development reads
 * `KILOCLAW_PLATFORM_AUTH` (legacy by default) so the shared-secret header stays available
 * without a local STS mint.
 */
export async function kiloclawPlatformCredential(
  env: KiloclawPlatformCredentialEnv,
  target: ServiceTokenRequest,
  ctx: ServiceTokensExecutionContext | undefined,
  options: KiloclawPlatformCredentialOptions
): Promise<PlatformCredential> {
  const workerEnv = requireWorkerEnvironment(env.WORKER_ENV);
  const mode = workerEnv === 'production' ? 'sts' : senderAuth(env.KILOCLAW_PLATFORM_AUTH);
  if (mode === null) throw new PlatformCredentialError('auth_misconfigured', false);
  if (mode === 'legacy') {
    const secret = await options.readLegacySecret();
    if (!secret) throw new PlatformCredentialError('secret_missing', false);
    return { header: 'x-internal-api-key', value: secret };
  }
  const read = await readStsToken(env.STS, target, ctx, { brokerProof: options.brokerProof() });
  if (read.kind === 'unavailable') {
    throw new PlatformCredentialError(read.reason, read.reason === 'token_unavailable');
  }
  return { header: 'authorization', value: `Bearer ${read.token}` };
}
