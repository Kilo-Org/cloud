import 'server-only';

import { z } from 'zod';
import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import {
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import {
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  generateBoundedInternalServiceToken,
  TOKEN_EXPIRY,
} from '@/lib/auth/kilo-token-signing';
import {
  forgeTokenServiceOrigin,
  mintForgeAccountToken,
  type ForgeBrowserSession,
} from './forge-token-mint';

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

/**
 * A listing answer with its provenance: `refusal` is true only when the UTS arm refused the call
 * itself (the browser session, the mint, or an HTTP 400/401/403). A 200 body that merely reports
 * `not_connected`/`invalid_request` is the provider's state, not a refusal.
 */
export type BitbucketRepositoryListOutcome = {
  result: BitbucketRepositoryListResult;
  refusal: boolean;
};

async function fetchBitbucketRepositoriesOutcome(
  kiloUserId: string,
  organizationId?: string,
  mint?: ForgeBrowserSession
): Promise<BitbucketRepositoryListOutcome> {
  const unavailable: BitbucketRepositoryListOutcome = {
    result: { status: 'temporarily_unavailable' },
    refusal: false,
  };
  // Only a request that arrived through a UTS browser session switches. The background cache
  // prime has no browser context, so it stays on the legacy arm until its own grant is decided.
  const utsArm = mint !== undefined && process.env.GIT_FORGE_TOKEN_ISSUER === 'uts';
  if (!GIT_TOKEN_SERVICE_API_URL) {
    return utsArm ? { result: { status: 'not_connected' }, refusal: true } : unavailable;
  }
  if (utsArm) {
    // The org-scoped UTS bearer goes only to the origin the mint environment registers for this
    // service: a missing, malformed or different target refuses before minting or sending.
    let targetOrigin: string | null = null;
    try {
      targetOrigin = new URL(GIT_TOKEN_SERVICE_API_URL).origin;
    } catch {
      targetOrigin = null;
    }
    const registeredOrigin = forgeTokenServiceOrigin();
    if (registeredOrigin === null || targetOrigin !== registeredOrigin) {
      return { result: { status: 'not_connected' }, refusal: true };
    }
  }
  let serviceToken: string;
  if (utsArm) {
    // The scope requires the organization; refuse before minting rather than mint an unbounded
    // token the service would refuse anyway.
    if (!organizationId) return { result: { status: 'invalid_request' }, refusal: true };
    const issued = await mintForgeAccountToken(mint, organizationId);
    if (issued.kind === 'retryable') return unavailable;
    // An authentication refusal is final in this arm: no HS256 token is minted afterwards.
    if (issued.kind === 'refused') return { result: { status: 'not_connected' }, refusal: true };
    serviceToken = issued.token;
  } else {
    serviceToken = await generateBoundedInternalServiceToken(kiloUserId, {
      expiresIn: TOKEN_EXPIRY.fiveMinutes,
      audience: BITBUCKET_REPOSITORY_LIST_AUDIENCE,
      organizationId,
    });
  }

  let response: Response;
  try {
    response = await fetch(`${GIT_TOKEN_SERVICE_API_URL}/internal/bitbucket/repositories`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${serviceToken}`,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return unavailable;
  }
  if (!response.ok || response.redirected) {
    if (utsArm && !response.redirected && response.status === 400) {
      // The receiver rejected the request itself; retrying the same call cannot succeed.
      return { result: { status: 'invalid_request' }, refusal: true };
    }
    // In the UTS arm only transport and service unavailability stay retryable; the service's
    // authentication refusal ends the session-backed call instead of looking like an outage.
    const refused =
      utsArm && !response.redirected && (response.status === 401 || response.status === 403);
    return refused ? { result: { status: 'not_connected' }, refusal: true } : unavailable;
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

type BitbucketCodeReviewAudience =
  | typeof BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE
  | typeof BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE
  | typeof BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE;

type TokenServiceCallOptions<Result> = {
  actorUserId: string;
  organizationId: string;
  audience: BitbucketCodeReviewAudience;
  path: string;
  requestBody: object;
  resultSchema: z.ZodType<Result>;
  fallback: Result;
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

async function callBitbucketCodeReviewTokenService<Result>(
  options: TokenServiceCallOptions<Result>
): Promise<Result> {
  if (!GIT_TOKEN_SERVICE_API_URL) return options.fallback;
  const requestBody = JSON.stringify(options.requestBody);
  if (new TextEncoder().encode(requestBody).byteLength > BITBUCKET_CODE_REVIEW_REQUEST_MAX_BYTES) {
    return options.fallback;
  }
  let serviceToken: string;
  try {
    serviceToken = await generateBoundedInternalServiceToken(options.actorUserId, {
      expiresIn: TOKEN_EXPIRY.fiveMinutes,
      audience: options.audience,
      organizationId: options.organizationId,
    });
  } catch {
    return options.fallback;
  }

  let response: Response;
  try {
    response = await fetch(`${GIT_TOKEN_SERVICE_API_URL}${options.path}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${serviceToken}`,
        'Content-Type': 'application/json',
      },
      body: requestBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return options.fallback;
  }
  if (!response.ok || response.redirected) return options.fallback;

  try {
    const parsed = options.resultSchema.safeParse(
      await readBoundedTokenServiceJson(response, BITBUCKET_CODE_REVIEW_RESPONSE_MAX_BYTES)
    );
    return parsed.success ? parsed.data : options.fallback;
  } catch {
    return options.fallback;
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
    audience: BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
    path: '/internal/bitbucket/code-review/pull-request',
    requestBody: { ...params.workspace, ...params.repository, pullRequestId: params.pullRequestId },
    resultSchema: BitbucketPullRequestResultSchema,
    fallback: { success: false, reason: 'temporarily_unavailable' },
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
    audience: BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
    path: '/internal/bitbucket/code-review/webhooks/ensure',
    requestBody: {
      ...params.workspace,
      callbackUrl: params.callbackUrl,
      secret: params.secret,
    },
    resultSchema: BitbucketEnsureWebhookResultSchema,
    fallback: { success: false, reason: 'temporarily_unavailable' },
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
    audience: BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
    path: '/internal/bitbucket/code-review/webhooks/delete',
    requestBody: { ...params.workspace, callbackUrl: params.callbackUrl },
    resultSchema: BitbucketDeleteWebhookResultSchema,
    fallback: { success: false, reason: 'temporarily_unavailable' },
  });
}
