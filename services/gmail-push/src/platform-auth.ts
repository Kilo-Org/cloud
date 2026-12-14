import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  readStsToken,
  senderAuth,
  type StsTokenUnavailableReason,
} from '@kilocode/worker-utils/sts-sender';
import { readGmailPushSecret } from './secrets';
import type { AppEnv } from './types';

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

export function isNonRetryablePlatformCredentialError(error: unknown): boolean {
  return error instanceof PlatformCredentialError && !error.retryable;
}

/**
 * The credential for one KiloClaw platform route, minted for that route's own scope. Production
 * (`WORKER_ENV=production`) pins STS; local development reads `KILOCLAW_PLATFORM_AUTH` (legacy
 * by default) so the shared-secret header stays available without a local STS mint.
 */
export async function kiloclawPlatformCredential(
  env: AppEnv,
  target: { audience: string; scope: string },
  ctx?: SecretsExecutionContext
): Promise<PlatformCredential> {
  const mode = env.WORKER_ENV === 'production' ? 'sts' : senderAuth(env.KILOCLAW_PLATFORM_AUTH);
  if (mode === null) throw new PlatformCredentialError('auth_misconfigured', false);
  if (mode === 'legacy') {
    const secret = await readGmailPushSecret(env, 'INTERNAL_API_SECRET', ctx);
    if (!secret) throw new PlatformCredentialError('secret_missing', false);
    return { header: 'x-internal-api-key', value: secret };
  }
  const read = await readStsToken(env.STS, target, ctx);
  if (read.kind === 'unavailable') {
    throw new PlatformCredentialError(read.reason, read.reason === 'token_unavailable');
  }
  return { header: 'authorization', value: `Bearer ${read.token}` };
}
