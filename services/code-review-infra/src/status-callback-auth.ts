import type { BundleBinding } from '@kilocode/secrets-client';
import type {
  MintBinding,
  ServiceTokenError,
  ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import { STS_WEB_CODE_REVIEW_STATUS_CALLBACK } from '@kilocode/sts-contracts';
import {
  CALLBACK_TOKEN_HEADER,
  CODE_REVIEW_ATTEMPT_PROOF_HEADER,
  CODE_REVIEW_ATTEMPT_PROOF_SCOPE,
  CODE_REVIEW_STATUS_CALLBACK_SCOPE,
  deriveCallbackToken,
} from '@kilocode/worker-utils';
import { isWebProductionOrigin } from '@kilocode/worker-utils/web-internal-credential';
import { readStsToken, type StsTokenUnavailableReason } from '@kilocode/worker-utils/sts-sender';
import {
  stsBrokerProof,
  readCodeReviewInfraSecret,
  type CodeReviewInfraSecretsEnv,
} from './secrets';

/**
 * The STS audience and scope of this Worker's own status writes to the web app's
 * `POST /api/internal/code-review-status/{reviewId}`, granted to the
 * `kilo-code-review-worker` workload only.
 */
export const STATUS_CALLBACK_SCOPE = STS_WEB_CODE_REVIEW_STATUS_CALLBACK;

export type StatusCallbackEnv = CodeReviewInfraSecretsEnv & {
  /** One binding serves both entry points: the bundle RPC and the token mint. */
  STS?: MintBinding & BundleBinding;
};

/** The derived callback token's scope; the web route checks it per review and attempt. */
const CALLBACK_TOKEN_SCOPE = CODE_REVIEW_STATUS_CALLBACK_SCOPE;

export async function derivedCallbackHeaders(
  secret: string,
  reviewId: string,
  attemptId: string | undefined
): Promise<Record<typeof CALLBACK_TOKEN_HEADER, string>> {
  return {
    [CALLBACK_TOKEN_HEADER]: await deriveCallbackToken({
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
    scope: CODE_REVIEW_ATTEMPT_PROOF_SCOPE,
    resourceParts: [reviewId, attemptId],
  });
}

/** Why a status write had no credential; logged and thrown, never a token or a secret. */
export class StatusCallbackCredentialError extends Error {
  constructor(
    readonly reason: 'origin_mismatch' | 'attempt_missing' | StsTokenUnavailableReason,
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
  if (env.ENVIRONMENT !== 'production') {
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
  const read = await readStsToken(env.STS, STATUS_CALLBACK_SCOPE, ctx, {
    brokerProof: stsBrokerProof(env),
  });
  if (read.kind === 'unavailable') {
    throw new StatusCallbackCredentialError(read.reason, read.deniedReason);
  }
  const secret = await readCodeReviewInfraSecret(env, 'CODE_REVIEW_CALLBACK_TOKEN_SECRET', ctx);
  return {
    headers: {
      Authorization: `Bearer ${read.token}`,
      [CODE_REVIEW_ATTEMPT_PROOF_HEADER]: await deriveReviewAttemptProof(
        secret,
        reviewId,
        attemptId
      ),
    },
  };
}
