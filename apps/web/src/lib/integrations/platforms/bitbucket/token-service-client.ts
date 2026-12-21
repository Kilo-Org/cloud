import 'server-only';

import { z } from 'zod';
import { BITBUCKET_CODE_REVIEW_SCOPES } from '@kilocode/uts-contracts';
import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS } from '@kilocode/app-shared/integrations-errors';
import { toUnenrolledGitTokenPath } from '@kilocode/worker-utils/git-token-assertion';
import type { GitTokenRoute } from '@kilocode/worker-utils/git-token-assertion';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { gitTokenServiceAuth } from '../git-token-service-auth';
import {
  isUnenrolledGitForgeFallbackEnabled,
  logUnenrolledGitForgeFallback,
  mintGitForgeToken,
} from '../git-forge-grants';
import {
  resolveBitbucketCodeReviewGrant,
  type BitbucketCodeReviewGrantRepository,
  type BitbucketCodeReviewGrantResolution,
  type BitbucketCodeReviewWorkspaceIdentity,
} from './code-review-grant';
import {
  forgeTokenServiceOrigin,
  mintForgeAccountToken,
  type ForgeBrowserSession,
} from './forge-token-mint';

export type { BitbucketCodeReviewWorkspaceIdentity };

export const BitbucketRepositorySchema = z
  .object({
    id: z.uuid(),
    workspaceUuid: z.uuid(),
    name: z.string().min(1),
    fullName: z.string().min(3),
    private: z.boolean(),
    defaultBranch: z.string().min(1).optional(),
  })
  .strict();

export const BitbucketRepositoryListResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      repositories: z.array(BitbucketRepositorySchema).max(BITBUCKET_MAX_REPOSITORY_ITEMS),
    })
    .strict(),
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.invalid_request,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.not_connected,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.reconnect_required,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.insufficient_permissions,
  BITBUCKET_REPOSITORY_STATUS_RESULT_SCHEMAS.temporarily_unavailable,
]);

export type BitbucketRepository = z.infer<typeof BitbucketRepositorySchema>;
export type BitbucketRepositoryListResult = z.infer<typeof BitbucketRepositoryListResultSchema>;

/**
 * A listing answer with its provenance: `refusal` is true only when the UTS arm refused the call
 * itself (the browser session, the mint, the sender, or an HTTP 400/401/403). A 200 body that
 * merely reports `not_connected`/`invalid_request` is the provider's state, not a refusal.
 */
export type BitbucketRepositoryListOutcome = {
  result: BitbucketRepositoryListResult;
  refusal: boolean;
};

const REPOSITORIES_PATH = '/internal/bitbucket/repositories';

async function fetchBitbucketRepositoriesOutcome(
  kiloUserId: string,
  organizationId?: string,
  mint?: ForgeBrowserSession
): Promise<BitbucketRepositoryListOutcome> {
  const unavailable: BitbucketRepositoryListOutcome = {
    result: { status: 'temporarily_unavailable' },
    refusal: false,
  };
  const refusedWith = (
    status: 'not_connected' | 'invalid_request'
  ): BitbucketRepositoryListOutcome => ({ result: { status }, refusal: true });
  // Only a request that arrived through a UTS browser session mints from its grant. The
  // background cache prime has no browser context, so it keeps the service sender.
  const utsArm = mint !== undefined;
  if (!GIT_TOKEN_SERVICE_API_URL) return utsArm ? refusedWith('not_connected') : unavailable;

  let utsBearer: string | undefined;
  if (utsArm) {
    // The org-scoped UTS proof goes only to the origin the mint environment registers for this
    // service: a missing, malformed or different target refuses before minting or sending.
    let targetOrigin: string | null = null;
    try {
      targetOrigin = new URL(GIT_TOKEN_SERVICE_API_URL).origin;
    } catch {
      targetOrigin = null;
    }
    const registeredOrigin = forgeTokenServiceOrigin();
    if (registeredOrigin === null || targetOrigin !== registeredOrigin) {
      return refusedWith('not_connected');
    }
    // The scope requires the organization; refuse before minting rather than mint an unbounded
    // token the service would refuse anyway.
    if (!organizationId) return refusedWith('invalid_request');
    const issued = await mintForgeAccountToken(mint, organizationId);
    if (issued.kind === 'retryable') return unavailable;
    if (issued.kind === 'refused') return refusedWith('not_connected');
    utsBearer = issued.token;
  }

  // The UTS proof rides only beside the Web STS caller token: a sender that is not STS refuses
  // here, so a selected UTS call never downgrades to the legacy or signed-user credential.
  const auth = await gitTokenServiceAuth(
    REPOSITORIES_PATH,
    kiloUserId,
    organizationId,
    undefined,
    utsBearer
  ).catch(() => null);
  if (auth === null) return utsArm ? refusedWith('not_connected') : unavailable;

  let response: Response;
  try {
    response = await fetch(`${GIT_TOKEN_SERVICE_API_URL}${REPOSITORIES_PATH}`, {
      method: 'POST',
      headers: { Accept: 'application/json', ...auth.headers },
      redirect: auth.redirect ?? 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return unavailable;
  }
  if (!response.ok || response.redirected) {
    if (utsArm && !response.redirected && response.status === 400) {
      // The receiver rejected the request itself; retrying the same call cannot succeed.
      return refusedWith('invalid_request');
    }
    // In the UTS arm only transport and service unavailability stay retryable; the service's
    // authentication refusal ends the session-backed call instead of looking like an outage.
    const refused =
      utsArm && !response.redirected && (response.status === 401 || response.status === 403);
    return refused ? refusedWith('not_connected') : unavailable;
  }

  try {
    const parsed = BitbucketRepositoryListResultSchema.safeParse(
      await readBoundedTokenServiceJson(response, BITBUCKET_REPOSITORY_LIST_RESPONSE_MAX_BYTES)
    );
    return parsed.success ? { result: parsed.data, refusal: false } : unavailable;
  } catch {
    return unavailable;
  }
}

export async function fetchBitbucketRepositoriesFromTokenService(
  kiloUserId: string,
  organizationId?: string,
  mint?: ForgeBrowserSession
): Promise<BitbucketRepositoryListResult> {
  return (await fetchBitbucketRepositoriesOutcome(kiloUserId, organizationId, mint)).result;
}

/** The listing answer with its refusal provenance; see {@link BitbucketRepositoryListOutcome}. */
export function fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome(
  kiloUserId: string,
  organizationId: string,
  mint?: ForgeBrowserSession
): Promise<BitbucketRepositoryListOutcome> {
  return fetchBitbucketRepositoriesOutcome(kiloUserId, organizationId, mint);
}

export async function fetchBitbucketWorkspaceAccessTokenRepositoriesFromTokenService(
  kiloUserId: string,
  organizationId: string,
  mint?: ForgeBrowserSession
): Promise<BitbucketRepositoryListResult> {
  return (
    await fetchBitbucketWorkspaceAccessTokenRepositoriesOutcome(kiloUserId, organizationId, mint)
  ).result;
}

const BITBUCKET_CODE_REVIEW_RESPONSE_MAX_BYTES = 256_000;
const BITBUCKET_REPOSITORY_LIST_RESPONSE_MAX_BYTES = 4_194_304;
const BITBUCKET_CODE_REVIEW_REQUEST_MAX_BYTES = 16_000;

const BitbucketCodeReviewFailureReasonSchema = z.enum([
  'invalid_request',
  'not_connected',
  'reconnect_required',
  'temporarily_unavailable',
  'insufficient_permissions',
  'integration_mismatch',
  'workspace_mismatch',
  'repository_mismatch',
  'pull_request_not_found',
  // The UTS issuer found no live Code Reviewer grant, or UTS or the service refused it. Final:
  // a manager enables Code Reviewer again to give a new grant.
  'authorization_required',
]);

const BitbucketCodeReviewFailureSchema = z
  .object({
    success: z.literal(false),
    reason: BitbucketCodeReviewFailureReasonSchema,
  })
  .strict();

const BitbucketPullRequestSideSchema = z
  .object({
    repositoryUuid: z.string().uuid(),
    repositoryFullName: z.string().min(3).max(511),
    branch: z.string().min(1).max(1024),
    sha: z.string().regex(/^[0-9a-f]{7,64}$/),
  })
  .strict();

export const BitbucketPullRequestProjectionSchema = z
  .object({
    id: z.number().int().positive(),
    state: z.enum(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']),
    draft: z.boolean(),
    updatedOn: z.string().datetime(),
    title: z.string().min(1).max(1024),
    author: z
      .object({
        uuid: z.string().uuid(),
        displayName: z.string().min(1).max(255),
      })
      .strict(),
    source: BitbucketPullRequestSideSchema,
    destination: BitbucketPullRequestSideSchema,
    url: z.string().url().max(2048),
  })
  .strict();

export const BitbucketPullRequestResultSchema = z.discriminatedUnion('success', [
  z
    .object({
      success: z.literal(true),
      pullRequest: BitbucketPullRequestProjectionSchema,
    })
    .strict(),
  BitbucketCodeReviewFailureSchema,
]);

const BitbucketReviewSummarySchema = z
  .object({
    commentId: z.number().int().positive(),
    updatedAt: z.string().datetime(),
  })
  .strict();

export const BitbucketCodeReviewSummaryResultSchema = z.discriminatedUnion('success', [
  z
    .object({
      success: z.literal(true),
      summary: BitbucketReviewSummarySchema.nullable(),
    })
    .strict(),
  BitbucketCodeReviewFailureSchema,
]);

export const BitbucketWorkspaceWebhookSchema = z
  .object({
    uuid: z.string().uuid(),
    callbackUrl: z.string().url().max(2048),
    active: z.boolean(),
    events: z
      .array(
        z
          .string()
          .min(1)
          .max(100)
          .regex(/^[a-z]+:[a-z_]+$/)
      )
      .max(64)
      .refine(events => new Set(events).size === events.length),
    secretSet: z.boolean(),
  })
  .strict();

export const BitbucketEnsureWebhookResultSchema = z.discriminatedUnion('success', [
  z
    .object({
      success: z.literal(true),
      webhook: BitbucketWorkspaceWebhookSchema,
    })
    .strict(),
  BitbucketCodeReviewFailureSchema,
]);

export const BitbucketDeleteWebhookResultSchema = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true) }).strict(),
  BitbucketCodeReviewFailureSchema,
]);

export type BitbucketPullRequestProjection = z.infer<typeof BitbucketPullRequestProjectionSchema>;
export type BitbucketPullRequestResult = z.infer<typeof BitbucketPullRequestResultSchema>;
export type BitbucketCodeReviewSummaryResult = z.infer<
  typeof BitbucketCodeReviewSummaryResultSchema
>;
export type BitbucketWorkspaceWebhook = z.infer<typeof BitbucketWorkspaceWebhookSchema>;
export type BitbucketEnsureWebhookResult = z.infer<typeof BitbucketEnsureWebhookResultSchema>;
export type BitbucketDeleteWebhookResult = z.infer<typeof BitbucketDeleteWebhookResultSchema>;

export type BitbucketCodeReviewRepositoryIdentity = {
  repositoryUuid: string;
  repositoryFullName: string;
};

type BitbucketCodeReviewFailure = z.infer<typeof BitbucketCodeReviewFailureSchema>;

const TEMPORARILY_UNAVAILABLE: BitbucketCodeReviewFailure = {
  success: false,
  reason: 'temporarily_unavailable',
};
const AUTHORIZATION_REQUIRED: BitbucketCodeReviewFailure = {
  success: false,
  reason: 'authorization_required',
};

type TokenServiceCallOptions<Result> = {
  actorUserId: string;
  organizationId: string;
  workspace: BitbucketCodeReviewWorkspaceIdentity;
  /** The repository the operation is scoped to; omitted for webhook ensure/delete. */
  repository?: BitbucketCodeReviewGrantRepository;
  path: GitTokenRoute;
  /** The one scope this operation mints under the UTS issuer. */
  scope: (typeof BITBUCKET_CODE_REVIEW_SCOPES)[keyof typeof BITBUCKET_CODE_REVIEW_SCOPES];
  requestBody: object;
  resultSchema: z.ZodType<Result>;
};

async function readBoundedTokenServiceJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) throw new Error('invalid_response');
  const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new Error('invalid_response');
  const contentLength = response.headers.get('Content-Length');
  if (contentLength && (!/^[0-9]+$/.test(contentLength) || Number(contentLength) > maxBytes)) {
    throw new Error('invalid_response');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!(chunk.value instanceof Uint8Array)) throw new Error('invalid_response');
      totalBytes += chunk.value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The response remains rejected when cancellation itself fails.
        }
        throw new Error('invalid_response');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body));
}

/**
 * One Code Reviewer operation. Under the UTS issuer each call mints a fresh token for its own
 * scope from the organization's live grant and acts as the grant's subject; a refused mint, a
 * revoked grant or a service refusal is final (`authorization_required`), never retried on the
 * legacy token. A connection that never enrolled keeps the STS + Ed25519 web user assertion.
 */
async function callBitbucketCodeReviewTokenService<Result>(
  options: TokenServiceCallOptions<Result>
): Promise<Result | BitbucketCodeReviewFailure> {
  if (!GIT_TOKEN_SERVICE_API_URL) return TEMPORARILY_UNAVAILABLE;
  const requestBody = JSON.stringify(options.requestBody);
  if (new TextEncoder().encode(requestBody).byteLength > BITBUCKET_CODE_REVIEW_REQUEST_MAX_BYTES) {
    return TEMPORARILY_UNAVAILABLE;
  }

  let resolution: BitbucketCodeReviewGrantResolution;
  try {
    resolution = await resolveBitbucketCodeReviewGrant(options);
  } catch {
    return TEMPORARILY_UNAVAILABLE;
  }
  // A revoked or refused grant state is final. A connection that never enrolled keeps the Web STS
  // caller token plus the Ed25519 web user assertion, with no UTS bearer.
  if (resolution.kind === 'revoked' || resolution.kind === 'refused') return AUTHORIZATION_REQUIRED;
  let utsBearer: string | undefined;
  let unenrolledFallback = false;
  if (resolution.kind === 'bound') {
    const minted = await mintGitForgeToken({
      grantId: resolution.grantId,
      scope: options.scope,
      userId: options.actorUserId,
      org: options.organizationId,
      destination: GIT_TOKEN_SERVICE_API_URL,
    });
    if (minted.kind === 'refused') return AUTHORIZATION_REQUIRED;
    if (minted.kind === 'unavailable') return TEMPORARILY_UNAVAILABLE;
    utsBearer = minted.token;
  } else {
    if (!isUnenrolledGitForgeFallbackEnabled()) return AUTHORIZATION_REQUIRED;
    logUnenrolledGitForgeFallback({
      platform: 'bitbucket_code_review',
      resourceId: options.workspace.integrationId,
    });
    unenrolledFallback = true;
  }

  let response: Response;
  try {
    const { headers, redirect } = await gitTokenServiceAuth(
      options.path,
      options.actorUserId,
      options.organizationId,
      requestBody,
      utsBearer,
      { unenrolledFallback }
    );
    response = await fetch(
      `${GIT_TOKEN_SERVICE_API_URL}${
        unenrolledFallback ? toUnenrolledGitTokenPath(options.path) : options.path
      }`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          ...headers,
          'Content-Type': 'application/json',
        },
        body: requestBody,
        redirect: redirect ?? 'manual',
        signal: AbortSignal.timeout(30_000),
      }
    );
  } catch {
    return TEMPORARILY_UNAVAILABLE;
  }
  if (response.status === 401 || response.status === 403) return AUTHORIZATION_REQUIRED;
  if (!response.ok || response.redirected) return TEMPORARILY_UNAVAILABLE;

  try {
    const parsed = options.resultSchema.safeParse(
      await readBoundedTokenServiceJson(response, BITBUCKET_CODE_REVIEW_RESPONSE_MAX_BYTES)
    );
    return parsed.success ? parsed.data : TEMPORARILY_UNAVAILABLE;
  } catch {
    return TEMPORARILY_UNAVAILABLE;
  }
}

export async function fetchBitbucketPullRequestFromTokenService(params: {
  botUserId: string;
  organizationId: string;
  workspace: BitbucketCodeReviewWorkspaceIdentity;
  repository: BitbucketCodeReviewRepositoryIdentity;
  pullRequestId: number;
}): Promise<BitbucketPullRequestResult> {
  return callBitbucketCodeReviewTokenService({
    actorUserId: params.botUserId,
    organizationId: params.organizationId,
    workspace: params.workspace,
    repository: params.repository,
    path: '/internal/bitbucket/code-review/pull-request',
    scope: BITBUCKET_CODE_REVIEW_SCOPES.pullRequest,
    requestBody: { ...params.workspace, ...params.repository, pullRequestId: params.pullRequestId },
    resultSchema: BitbucketPullRequestResultSchema,
  });
}

/**
 * Read the durable Code Reviewer summary through the Code Reviewer grant
 * broker. The read is the same purpose-bound pull-request read as the
 * completion trigger, so it mints the existing `pullRequest` scope and every
 * already-enrolled grant stays valid. Only the summary's identity and update
 * time cross the broker; the access token and comment bodies stay inside the
 * token service.
 */
export async function fetchBitbucketCodeReviewSummaryFromTokenService(params: {
  botUserId: string;
  organizationId: string;
  workspace: BitbucketCodeReviewWorkspaceIdentity;
  repository: BitbucketCodeReviewRepositoryIdentity;
  pullRequestId: number;
}): Promise<BitbucketCodeReviewSummaryResult> {
  return callBitbucketCodeReviewTokenService({
    actorUserId: params.botUserId,
    organizationId: params.organizationId,
    workspace: params.workspace,
    repository: params.repository,
    path: '/internal/bitbucket/code-review/pull-request-summary',
    scope: BITBUCKET_CODE_REVIEW_SCOPES.pullRequest,
    requestBody: { ...params.workspace, ...params.repository, pullRequestId: params.pullRequestId },
    resultSchema: BitbucketCodeReviewSummaryResultSchema,
  });
}

export async function ensureBitbucketWorkspaceWebhookFromTokenService(params: {
  managerUserId: string;
  organizationId: string;
  workspace: BitbucketCodeReviewWorkspaceIdentity;
  callbackUrl: string;
  secret: string;
}): Promise<BitbucketEnsureWebhookResult> {
  return callBitbucketCodeReviewTokenService({
    actorUserId: params.managerUserId,
    organizationId: params.organizationId,
    workspace: params.workspace,
    path: '/internal/bitbucket/code-review/webhooks/ensure',
    scope: BITBUCKET_CODE_REVIEW_SCOPES.webhookEnsure,
    requestBody: {
      ...params.workspace,
      callbackUrl: params.callbackUrl,
      secret: params.secret,
    },
    resultSchema: BitbucketEnsureWebhookResultSchema,
  });
}

export async function deleteBitbucketWorkspaceWebhooksFromTokenService(params: {
  managerUserId: string;
  organizationId: string;
  workspace: BitbucketCodeReviewWorkspaceIdentity;
  callbackUrl: string;
}): Promise<BitbucketDeleteWebhookResult> {
  return callBitbucketCodeReviewTokenService({
    actorUserId: params.managerUserId,
    organizationId: params.organizationId,
    workspace: params.workspace,
    path: '/internal/bitbucket/code-review/webhooks/delete',
    scope: BITBUCKET_CODE_REVIEW_SCOPES.webhookDelete,
    requestBody: { ...params.workspace, callbackUrl: params.callbackUrl },
    resultSchema: BitbucketDeleteWebhookResultSchema,
  });
}
