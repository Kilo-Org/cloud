import {
  createWorkerServiceTokens,
  ServiceTokenError,
  type MintBinding,
  type ServiceTokens,
  type ServiceTokensExecutionContext,
} from '@kilocode/service-token-client';
import type { BundleBinding } from '@kilocode/secrets-client';
import { deriveCallbackToken } from '@kilocode/worker-utils';
import { z } from 'zod';
import { readCodeReviewInfraSecret, type CodeReviewInfraSecretsEnv } from './secrets';

/**
 * The STS audience and scope of this Worker's own status writes to the web app's
 * `POST /api/internal/code-review-status/{reviewId}` (E4, p4's scope handoff), granted to the
 * `kilo-code-review-worker` workload only. It joins `STS_SCOPE_REGISTRY` in
 * `@kilocode/sts-contracts` with the registry-and-grants change; until then STS refuses it as
 * `unknown_scope`.
 */
export const STATUS_CALLBACK_SCOPE = {
  audience: 'web',
  scope: 'web:code-review.status-callback',
} as const;

/**
 * `CODE_REVIEW_STATUS_CALLBACK_AUTH`, the switch of this Worker's own status writes and their
 * rollback (D59). Each write uses one credential mode:
 * - absent, empty or `legacy`: the derived `X-Callback-Token`, exactly as before;
 * - `sts`: a scoped service bearer plus the private review-attempt proof.
 * Without a token the write is not sent and fails.
 * Any other value sends nothing. Cloud Agent Next delivers its callback independently.
 */
const StatusCallbackAuthSchema = z.preprocess(
  value => (value === '' ? undefined : value),
  z.enum(['legacy', 'sts']).default('legacy')
);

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
      | 'attempt_missing'
      | 'sts_binding_missing'
      | ServiceTokenError['reason']
      | 'unexpected_error',
    readonly deniedReason?: ServiceTokenError['deniedReason']
  ) {
    super(`No credential for the code review status write: ${reason}`);
    this.name = 'StatusCallbackCredentialError';
  }
}

/** The token client, one per isolate, keyed by the binding. */
let tokens: { binding: MintBinding; client: ServiceTokens } | null = null;

function tokensFor(binding: MintBinding): ServiceTokens {
  if (tokens?.binding !== binding) tokens = { binding, client: createWorkerServiceTokens(binding) };
  return tokens.client;
}

/**
 * The credential of one of this Worker's own status writes: its headers, and under `sts` a redirect
 * policy that never carries the token to another origin. Throws `StatusCallbackCredentialError`, or
 * the secret reader's error in `legacy` mode, rather than send a write without its credential.
 */
export async function statusCallbackCredential(
  env: StatusCallbackEnv,
  ctx: ServiceTokensExecutionContext,
  reviewId: string,
  attemptId: string | undefined
): Promise<{ headers: Record<string, string>; redirect?: 'manual' }> {
  const mode = StatusCallbackAuthSchema.safeParse(env.CODE_REVIEW_STATUS_CALLBACK_AUTH);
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
  if (env.STS === undefined) throw new StatusCallbackCredentialError('sts_binding_missing');
  if (!attemptId) throw new StatusCallbackCredentialError('attempt_missing');
  let token: string;
  try {
    token = await tokensFor(env.STS).get(STATUS_CALLBACK_SCOPE, ctx);
  } catch (error) {
    if (error instanceof ServiceTokenError) {
      throw new StatusCallbackCredentialError(error.reason, error.deniedReason);
    }
    throw new StatusCallbackCredentialError('unexpected_error');
  }
  const secret = await readCodeReviewInfraSecret(env, 'CODE_REVIEW_CALLBACK_TOKEN_SECRET', ctx);
  return {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Code-Review-Attempt-Proof': await deriveReviewAttemptProof(secret, reviewId, attemptId),
    },
    redirect: 'manual',
  };
}
