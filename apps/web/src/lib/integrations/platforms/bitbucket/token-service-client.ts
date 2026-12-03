import 'server-only';

import { z } from 'zod';
import { BITBUCKET_CODE_REVIEW_SCOPES } from '@kilocode/uts-contracts';
import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import type { GitTokenRoute } from '@kilocode/worker-utils/git-token-assertion';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { gitTokenServiceAuth } from '../git-token-service-auth';
import { mintGitForgeToken } from '../git-forge-grants';
import { bitbucketCodeReviewIssuer, liveBitbucketCodeReviewGrant } from './code-review-grant';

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
  z.object({ status: z.literal('invalid_request') }).strict(),
  z.object({ status: z.literal('not_connected') }).strict(),
  z.object({ status: z.literal('reconnect_required') }).strict(),
  z.object({ status: z.literal('insufficient_permissions') }).strict(),
  z.object({ status: z.literal('temporarily_unavailable') }).strict(),
]);

export type BitbucketRepository = z.infer<typeof BitbucketRepositorySchema>;
export type BitbucketRepositoryListResult = z.infer<typeof BitbucketRepositoryListResultSchema>;

export async function fetchBitbucketRepositoriesFromTokenService(
  kiloUserId: string,
  organizationId?: string
): Promise<BitbucketRepositoryListResult> {
  if (!GIT_TOKEN_SERVICE_API_URL) return { status: 'temporarily_unavailable' };
  const path = '/internal/bitbucket/repositories';

  let response: Response;
  try {
    const { headers, redirect } = await gitTokenServiceAuth(path, kiloUserId, organizationId);
    response = await fetch(`${GIT_TOKEN_SERVICE_API_URL}${path}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        ...headers,
      },
      redirect: redirect ?? 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return { status: 'temporarily_unavailable' };
  }
  if (!response.ok || response.redirected) return { status: 'temporarily_unavailable' };

  try {
    const parsed = BitbucketRepositoryListResultSchema.safeParse(
      await readBoundedTokenServiceJson(response, BITBUCKET_REPOSITORY_LIST_RESPONSE_MAX_BYTES)
    );
    return parsed.success ? parsed.data : { status: 'temporarily_unavailable' };
  } catch {
    return { status: 'temporarily_unavailable' };
  }
}

export function fetchBitbucketWorkspaceAccessTokenRepositoriesFromTokenService(
  kiloUserId: string,
  organizationId: string
): Promise<BitbucketRepositoryListResult> {
  return fetchBitbucketRepositoriesFromTokenService(kiloUserId, organizationId);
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
export type BitbucketWorkspaceWebhook = z.infer<typeof BitbucketWorkspaceWebhookSchema>;
export type BitbucketEnsureWebhookResult = z.infer<typeof BitbucketEnsureWebhookResultSchema>;
export type BitbucketDeleteWebhookResult = z.infer<typeof BitbucketDeleteWebhookResultSchema>;

export type BitbucketCodeReviewWorkspaceIdentity = {
  integrationId: string;
  workspaceUuid: string;
  workspaceSlug: string;
};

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
  /** The legacy actor; the UTS issuer acts as the subject of the organization's grant instead. */
  actorUserId: string;
  organizationId: string;
  workspace: BitbucketCodeReviewWorkspaceIdentity;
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
 * scope from the organization's live grant and acts as the grant's subject; a missing grant or a
 * refusal by UTS or the service is final (`authorization_required`), never retried on the legacy
 * token.
 */
async function callBitbucketCodeReviewTokenService<Result>(
  options: TokenServiceCallOptions<Result>
): Promise<Result | BitbucketCodeReviewFailure> {
  if (!GIT_TOKEN_SERVICE_API_URL) return TEMPORARILY_UNAVAILABLE;
  const requestBody = JSON.stringify(options.requestBody);
  if (new TextEncoder().encode(requestBody).byteLength > BITBUCKET_CODE_REVIEW_REQUEST_MAX_BYTES) {
    return TEMPORARILY_UNAVAILABLE;
  }

  const uts = bitbucketCodeReviewIssuer() === 'uts';
  let actorUserId = options.actorUserId;
  let utsBearer: string | undefined;
  if (uts) {
    let grant;
    try {
      grant = await liveBitbucketCodeReviewGrant(options);
    } catch {
      return TEMPORARILY_UNAVAILABLE;
    }
    if (!grant) return AUTHORIZATION_REQUIRED;
    const minted = await mintGitForgeToken({
      grantId: grant.grantId,
      scope: options.scope,
      userId: grant.kiloUserId,
      org: options.organizationId,
      destination: GIT_TOKEN_SERVICE_API_URL,
    });
    if (minted.kind === 'refused') return AUTHORIZATION_REQUIRED;
    if (minted.kind === 'unavailable') return TEMPORARILY_UNAVAILABLE;
    actorUserId = grant.kiloUserId;
    utsBearer = minted.token;
  }

  let response: Response;
  try {
    const { headers, redirect } = await gitTokenServiceAuth(
      options.path,
      actorUserId,
      options.organizationId,
      requestBody,
      utsBearer
    );
    response = await fetch(`${GIT_TOKEN_SERVICE_API_URL}${options.path}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        ...headers,
        'Content-Type': 'application/json',
      },
      body: requestBody,
      redirect: redirect ?? 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return TEMPORARILY_UNAVAILABLE;
  }
  if (uts && (response.status === 401 || response.status === 403)) return AUTHORIZATION_REQUIRED;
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
    path: '/internal/bitbucket/code-review/pull-request',
    scope: BITBUCKET_CODE_REVIEW_SCOPES.pullRequest,
    requestBody: { ...params.workspace, ...params.repository, pullRequestId: params.pullRequestId },
    resultSchema: BitbucketPullRequestResultSchema,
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
