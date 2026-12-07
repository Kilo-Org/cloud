import type { BundleBinding } from '@kilocode/secrets-client';
import type {
  MintBinding,
  ServiceTokenError,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import { STS_WEB_CODE_REVIEW_STATUS_CALLBACK } from '@kilocode/sts-contracts';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import { isWebProductionOrigin } from '@kilocode/worker-utils/web-internal-credential';
import {
  SenderAuthSchema,
  readStsToken,
  type StsTokenUnavailableReason,
} from '@kilocode/worker-utils/sts-sender';
import { readCodeReviewInfraSecret, type CodeReviewInfraSecretsEnv } from './secrets';

/**
 * The STS audience and scope of this Worker's own status writes to the web app's
 * `POST /api/internal/code-review-status/{reviewId}`, granted to the
 * `kilo-code-review-worker` workload only.
 */
export const STATUS_CALLBACK_SCOPE = STS_WEB_CODE_REVIEW_STATUS_CALLBACK;

/**
 * `CODE_REVIEW_STATUS_CALLBACK_AUTH`, the switch of this Worker's own status writes and their
 * rollback (D59). Production (`ENVIRONMENT=production`) always selects `sts`, whatever the switch
 * says. Every other environment reads it:
 * - absent, empty or `legacy`: the derived `X-Callback-Token`, exactly as before;
 * - `sts`: a scoped service bearer plus the private review-attempt proof.
 * Without a token the write is not sent and fails.
 * Any other value sends nothing. Cloud Agent Next delivers its callback independently.
 */

export type StatusCallbackEnv = CodeReviewInfraSecretsEnv & {
  /** One binding serves both entry points: the bundle RPC and the token mint. */
  STS?: MintBinding & BundleBinding;
  CODE_REVIEW_STATUS_CALLBACK_AUTH?: string;
};

/** The derived callback token's scope; the web route checks it per review and attempt. */
const CALLBACK_TOKEN_SCOPE = 'code-review-status-callback';

export async function derivedCallbackHeaders(
  secret: string,
  reviewId: string,
  attemptId: string | undefined
): Promise<{ 'X-Callback-Token': string }> {
  return {
    'X-Callback-Token': await deriveCallbackToken({
      secret,
      scope: CALLBACK_TOKEN_SCOPE,
      resourceParts: [reviewId, attemptId ?? ''],
    }),
  };
}

export async function deriveReviewAttemptProof(
  secret: string,
  reviewId: string,
  attemptId: string
): Promise<string> {
  return deriveCallbackToken({
    secret,
    scope: 'code-review-attempt-proof',
    resourceParts: [reviewId, attemptId],
  });
}

/** Why a status write had no credential; logged and thrown, never a token or a secret. */
export class StatusCallbackCredentialError extends Error {
  constructor(
    readonly reason:
      | 'invalid_auth'
      | 'origin_mismatch'
      | 'attempt_missing'
      | StsTokenUnavailableReason,
    readonly deniedReason?: ServiceTokenError['deniedReason']
  ) {
    super(`No credential for the code review status write: ${reason}`);
    this.name = 'StatusCallbackCredentialError';
  }
}

/**
 * The credential of one of this Worker's own status writes: its headers. Throws
 * `StatusCallbackCredentialError`, or the secret reader's error in `legacy` mode, rather than send a
 * write without its credential. Production is pinned to STS, and an STS write is minted only for
 * the web app's canonical origin, so a misconfigured `API_URL` never receives a token.
 */
export async function statusCallbackCredential(
  env: StatusCallbackEnv,
  ctx: ServiceTokensExecutionContext,
  reviewId: string,
  attemptId: string | undefined,
  apiUrl: string
): Promise<{ headers: Record<string, string> }> {
  const mode = SenderAuthSchema.safeParse(
    env.ENVIRONMENT === 'production' ? 'sts' : env.CODE_REVIEW_STATUS_CALLBACK_AUTH
  );
  if (!mode.success) throw new StatusCallbackCredentialError('invalid_auth');
  if (mode.data === 'legacy') {
    return {
      headers: await derivedCallbackHeaders(
        await readCodeReviewInfraSecret(env, 'CODE_REVIEW_CALLBACK_TOKEN_SECRET', ctx),
        reviewId,
        attemptId
      ),
    };
  }
  if (!isWebProductionOrigin(apiUrl)) throw new StatusCallbackCredentialError('origin_mismatch');
  if (!attemptId) throw new StatusCallbackCredentialError('attempt_missing');
  const read = await readStsToken(env.STS, STATUS_CALLBACK_SCOPE, ctx);
  if (read.kind === 'unavailable') {
    throw new StatusCallbackCredentialError(read.reason, read.deniedReason);
  }
  const secret = await readCodeReviewInfraSecret(env, 'CODE_REVIEW_CALLBACK_TOKEN_SECRET', ctx);
  return {
    headers: {
      Authorization: `Bearer ${read.token}`,
      'X-Code-Review-Attempt-Proof': await deriveReviewAttemptProof(secret, reviewId, attemptId),
    },
  };
}
