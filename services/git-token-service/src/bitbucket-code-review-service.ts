import { hasRequiredBitbucketWorkspaceAccessTokenScopes } from '@kilocode/worker-utils';
import { z } from 'zod';
import {
  BitbucketWorkspaceAccessTokenAuthorizationService,
  type BitbucketWorkspaceAccessTokenAuthorization,
  type BitbucketWorkspaceAccessTokenAuthorizationResult,
} from './bitbucket-workspace-access-token-authorization-service.js';
import { normalizeBitbucketUuid } from './bitbucket-url.js';
import { ResponseTooLargeError, readBoundedJsonBody } from './lib/bounded-read.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

const BITBUCKET_API_ORIGIN = 'https://api.bitbucket.org';
const BITBUCKET_API_PREFIX = `${BITBUCKET_API_ORIGIN}/2.0`;
const BITBUCKET_MAX_JSON_RESPONSE_BYTES = 256_000;
const BITBUCKET_MAX_WRITE_BODY_BYTES = 16_000;
const BITBUCKET_REQUEST_TIMEOUT_MS = 30_000;
const BITBUCKET_WEBHOOK_PAGE_LENGTH = 50;
const BITBUCKET_MAX_WEBHOOK_PAGES = 10;
const BITBUCKET_MAX_WEBHOOK_ITEMS = 200;
const BITBUCKET_COMMENT_PAGE_LENGTH = 50;
const BITBUCKET_MAX_COMMENT_PAGES = 50;
const BITBUCKET_MAX_COMMENTS = 1_000;
const BITBUCKET_COMMENT_PAGE_MAX_BYTES = 1_024 * 1_024;
/**
 * The Code Reviewer summary is the durable top-level comment the sandbox CLI
 * writes as the workspace access token account. These are the same body and
 * author checks the CLI applies to its own summary (bitbucket-review-cli.ts),
 * so the read layer accepts exactly the comment the write layer owns.
 */
const BITBUCKET_SUMMARY_HEADING = '## Code Review Summary';
const BITBUCKET_LEGACY_SUMMARY_MARKER = '<!-- kilo-review:bitbucket:pr:';
const BITBUCKET_SUMMARY_AUTHOR_KIND = 'workspace_access_token';

export const BITBUCKET_CODE_REVIEW_WEBHOOK_EVENTS = [
  'pullrequest:created',
  'pullrequest:updated',
  'pullrequest:fulfilled',
  'pullrequest:rejected',
] as const;

const CanonicalBitbucketUuidSchema = z
  .string()
  .uuid()
  .refine(value => normalizeBitbucketUuid(value) === value);
const BitbucketPathSegmentSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-z0-9][a-z0-9_.-]*$/)
  .refine(value => value !== '.' && value !== '..');
const BitbucketRepositoryFullNameSchema = z
  .string()
  .min(3)
  .max(511)
  .superRefine((value, context) => {
    const segments = value.split('/');
    if (
      segments.length !== 2 ||
      segments.some(segment => !BitbucketPathSegmentSchema.safeParse(segment).success)
    ) {
      context.addIssue({ code: 'custom', message: 'Invalid Bitbucket repository path' });
    }
  });

const BitbucketCodeReviewOwnerSchema = z
  .object({
    userId: z.string().min(1).max(255),
    orgId: z.string().uuid(),
  })
  .strict();

export const BitbucketWorkspaceTargetSchema = z
  .object({
    owner: BitbucketCodeReviewOwnerSchema,
    integrationId: z.string().uuid(),
    workspaceUuid: CanonicalBitbucketUuidSchema,
    workspaceSlug: BitbucketPathSegmentSchema,
  })
  .strict();

export const BitbucketPullRequestRequestSchema = BitbucketWorkspaceTargetSchema.extend({
  repositoryUuid: CanonicalBitbucketUuidSchema,
  repositoryFullName: BitbucketRepositoryFullNameSchema,
  pullRequestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();

const BitbucketWebhookCallbackUrlSchema = z
  .string()
  .url()
  .max(2048)
  .superRefine((value, context) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      context.addIssue({ code: 'custom', message: 'Invalid Bitbucket callback URL' });
      return;
    }
    const pathSegments = url.pathname.split('/').filter(Boolean);
    if (
      url.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.search !== '' ||
      url.hash !== '' ||
      url.href !== value ||
      pathSegments.length !== 4 ||
      pathSegments[0] !== 'api' ||
      pathSegments[1] !== 'webhooks' ||
      pathSegments[2] !== 'bitbucket' ||
      !z.string().uuid().safeParse(pathSegments[3]).success ||
      url.pathname !== `/api/webhooks/bitbucket/${pathSegments[3]}`
    ) {
      context.addIssue({ code: 'custom', message: 'Invalid Bitbucket callback URL' });
    }
  });

export const BitbucketEnsureWebhookRequestSchema = BitbucketWorkspaceTargetSchema.extend({
  callbackUrl: BitbucketWebhookCallbackUrlSchema,
  secret: z
    .string()
    .min(32)
    .max(128)
    .regex(/^[\x21-\x7e]+$/),
}).strict();

export const BitbucketDeleteWebhookRequestSchema = BitbucketWorkspaceTargetSchema.extend({
  callbackUrl: BitbucketWebhookCallbackUrlSchema,
}).strict();

const BitbucketProviderCommitHashSchema = z.string().regex(/^[0-9a-fA-F]{7,40}$/);
const BitbucketFullCommitHashSchema = z.string().regex(/^[0-9a-fA-F]{40}$/);

const BitbucketPullRequestRepositoryPayloadSchema = z.object({
  uuid: z.string().min(1).max(128),
  full_name: z.string().min(3).max(511),
  workspace: z
    .object({
      uuid: z.string().min(1).max(128),
      slug: z.string().min(1).max(255),
    })
    .optional(),
});

const BitbucketPullRequestSidePayloadSchema = z.object({
  repository: BitbucketPullRequestRepositoryPayloadSchema,
  branch: z.object({ name: z.string().min(1).max(1024) }),
  commit: z.object({ hash: BitbucketProviderCommitHashSchema }),
});

const BitbucketPullRequestPayloadSchema = z.object({
  id: z.number().int().positive(),
  title: z.string().min(1).max(1024),
  state: z.enum(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']),
  draft: z.boolean(),
  updated_on: z.string().min(1).max(100),
  author: z.object({
    uuid: z.string().min(1).max(128),
    display_name: z.string().min(1).max(255),
  }),
  source: BitbucketPullRequestSidePayloadSchema,
  destination: BitbucketPullRequestSidePayloadSchema,
  links: z.object({ html: z.object({ href: z.string().url().max(2048) }) }),
});

const BitbucketCommitPayloadSchema = z.object({
  hash: BitbucketFullCommitHashSchema,
});

const BitbucketWebhookPayloadSchema = z.object({
  uuid: z.string().min(1).max(128),
  url: z.string().url().max(2048),
  active: z.boolean(),
  events: z
    .array(
      z
        .string()
        .min(1)
        .max(100)
        .regex(/^[a-z]+:[a-z_]+$/)
    )
    .max(64),
  secret_set: z.boolean(),
});

const BitbucketWebhookPageSchema = z
  .object({
    pagelen: z.number().int().positive().max(BITBUCKET_WEBHOOK_PAGE_LENGTH),
    values: z.array(BitbucketWebhookPayloadSchema).max(BITBUCKET_WEBHOOK_PAGE_LENGTH),
    next: z.string().min(1).max(4096).optional(),
  })
  .refine(page => page.values.length <= page.pagelen);

/**
 * One page of the pull-request comment collection. `values` is parsed
 * leniently per entry because only a durable summary candidate needs its
 * fields; every other comment, reply and inline finding is counted but
 * otherwise ignored.
 */
const BitbucketCommentPageSchema = z
  .object({
    values: z.array(z.unknown()).max(BITBUCKET_COMMENT_PAGE_LENGTH),
    next: z.string().min(1).max(4096).nullable().optional(),
  })
  .passthrough();

const BitbucketCommentPayloadSchema = z
  .object({
    id: z.number().int().positive().optional(),
    created_on: z.string().min(1).max(100).optional(),
    updated_on: z.string().min(1).max(100).optional(),
    deleted: z.boolean().optional(),
    parent: z.unknown().nullable().optional(),
    inline: z.unknown().nullable().optional(),
    content: z
      .object({ raw: z.string().max(BITBUCKET_COMMENT_PAGE_MAX_BYTES) })
      .passthrough()
      .optional(),
    user: z
      .object({
        // Bitbucket's human-user object has no `kind`; only the app-user object
        // carries the `workspace_access_token` kind. An absent kind is handled
        // as an ambiguous author below, never as a parse failure.
        kind: z.string().min(1).max(100).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type BitbucketWorkspaceTarget = z.infer<typeof BitbucketWorkspaceTargetSchema>;
export type BitbucketPullRequestRequest = z.infer<typeof BitbucketPullRequestRequestSchema>;
export type BitbucketEnsureWebhookRequest = z.infer<typeof BitbucketEnsureWebhookRequestSchema>;
export type BitbucketDeleteWebhookRequest = z.infer<typeof BitbucketDeleteWebhookRequestSchema>;

export type BitbucketPullRequestProjection = {
  id: number;
  state: 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED';
  draft: boolean;
  updatedOn: string;
  title: string;
  author: {
    uuid: string;
    displayName: string;
  };
  source: BitbucketPullRequestSideProjection;
  destination: BitbucketPullRequestSideProjection;
  url: string;
};

type BitbucketPullRequestSideProjection = {
  repositoryUuid: string;
  repositoryFullName: string;
  branch: string;
  sha: string;
};

export type BitbucketCodeReviewFailureReason =
  | 'invalid_request'
  | 'not_connected'
  | 'reconnect_required'
  | 'temporarily_unavailable'
  | 'insufficient_permissions'
  | 'integration_mismatch'
  | 'workspace_mismatch'
  | 'repository_mismatch'
  | 'pull_request_not_found';

export type BitbucketPullRequestResult =
  | { success: true; pullRequest: BitbucketPullRequestProjection }
  | { success: false; reason: BitbucketCodeReviewFailureReason };

/**
 * The minimal evidence the web completion callback needs: which durable summary
 * comment exists and when it was last updated. The body stays in this service,
 * so no comment text leaves the broker.
 */
export type BitbucketCodeReviewSummary = {
  commentId: number;
  updatedAt: string;
};

export type BitbucketCodeReviewSummaryResult =
  | { success: true; summary: BitbucketCodeReviewSummary | null }
  | { success: false; reason: BitbucketCodeReviewFailureReason };

export type BitbucketWorkspaceWebhook = {
  uuid: string;
  callbackUrl: string;
  active: boolean;
  events: string[];
  secretSet: boolean;
};

export type BitbucketWorkspaceWebhookListResult =
  | { success: true; webhooks: BitbucketWorkspaceWebhook[] }
  | { success: false; reason: BitbucketCodeReviewFailureReason };

export type BitbucketEnsureWebhookResult =
  | { success: true; webhook: BitbucketWorkspaceWebhook }
  | { success: false; reason: BitbucketCodeReviewFailureReason };

export type BitbucketDeleteWebhookResult =
  | { success: true }
  | { success: false; reason: BitbucketCodeReviewFailureReason };

type AuthorizationService = Pick<
  BitbucketWorkspaceAccessTokenAuthorizationService,
  'getAuthorization' | 'invalidateAuthorization'
>;

type BitbucketCodeReviewServiceOptions = {
  fetch?: typeof fetch;
  authorizationService?: AuthorizationService;
};

type AuthorizedWorkspace = {
  authorization: BitbucketWorkspaceAccessTokenAuthorization;
  hooksEndpoint: string;
};

type ProviderErrorCode =
  | 'authentication_rejected'
  | 'insufficient_permissions'
  | 'invalid_response'
  | 'not_found'
  | 'redirect_rejected'
  | 'request_failed'
  | 'response_too_large';

function defaultFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
  return globalThis.fetch(input, init);
}

type ProviderTransportFailure = {
  method: 'GET' | 'POST' | 'PUT' | 'other';
  errorClass: 'AbortError' | 'TimeoutError' | 'TypeError' | 'other';
  signalAborted: boolean;
};

class BitbucketCodeReviewProviderError extends Error {
  constructor(
    readonly code: ProviderErrorCode,
    readonly status?: number,
    readonly transportFailure?: ProviderTransportFailure
  ) {
    super(code);
    this.name = 'BitbucketCodeReviewProviderError';
  }
}

function providerRequestMethod(method: string | undefined): ProviderTransportFailure['method'] {
  const normalized = (method ?? 'GET').toUpperCase();
  return normalized === 'GET' || normalized === 'POST' || normalized === 'PUT'
    ? normalized
    : 'other';
}

function providerTransportErrorClass(error: unknown): ProviderTransportFailure['errorClass'] {
  if (!(error instanceof Error)) return 'other';
  const name = error.name;
  return name === 'AbortError' || name === 'TimeoutError' || name === 'TypeError' ? name : 'other';
}

function hasNonVisibleAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) return true;
  }
  return false;
}

function hasExactWebhookEvents(events: readonly string[]): boolean {
  return (
    events.length === BITBUCKET_CODE_REVIEW_WEBHOOK_EVENTS.length &&
    BITBUCKET_CODE_REVIEW_WEBHOOK_EVENTS.every(event => events.includes(event))
  );
}

function callbackMatchesIntegration(callbackUrl: string, integrationId: string): boolean {
  return new URL(callbackUrl).pathname === `/api/webhooks/bitbucket/${integrationId}`;
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) throw new BitbucketCodeReviewProviderError('invalid_response');

  try {
    return await readBoundedJsonBody(response.body, maxBytes);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      throw new BitbucketCodeReviewProviderError('response_too_large');
    }
    throw new BitbucketCodeReviewProviderError('invalid_response');
  }
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    return;
  }
}

function normalizePullRequestSide(
  side: z.infer<typeof BitbucketPullRequestSidePayloadSchema>,
  target: z.infer<typeof BitbucketPullRequestRequestSchema>
): BitbucketPullRequestSideProjection | null {
  const repositoryUuid = normalizeBitbucketUuid(side.repository.uuid);
  const repositoryWorkspaceUuid = side.repository.workspace
    ? normalizeBitbucketUuid(side.repository.workspace.uuid)
    : target.workspaceUuid;
  if (
    repositoryUuid !== target.repositoryUuid ||
    repositoryWorkspaceUuid !== target.workspaceUuid ||
    (side.repository.workspace && side.repository.workspace.slug !== target.workspaceSlug) ||
    side.repository.full_name !== target.repositoryFullName
  ) {
    return null;
  }
  return {
    repositoryUuid,
    repositoryFullName: side.repository.full_name,
    branch: side.branch.name,
    sha: side.commit.hash.toLowerCase(),
  };
}

function normalizeWebhookPayload(
  webhook: z.infer<typeof BitbucketWebhookPayloadSchema>
): BitbucketWorkspaceWebhook | null {
  const uuid = normalizeBitbucketUuid(webhook.uuid);
  if (!uuid || new Set(webhook.events).size !== webhook.events.length) return null;
  return {
    uuid,
    callbackUrl: webhook.url,
    active: webhook.active,
    events: [...webhook.events].sort(),
    secretSet: webhook.secret_set,
  };
}

function validateWebhookNextLink(value: string, hooksEndpoint: string): string {
  if (!value.startsWith(`${hooksEndpoint}?`) || hasNonVisibleAscii(value)) {
    throw new BitbucketCodeReviewProviderError('invalid_response');
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
    decodeURIComponent(`${parsed.pathname}${parsed.search}`);
  } catch {
    throw new BitbucketCodeReviewProviderError('invalid_response');
  }
  const pageLengths = parsed.searchParams.getAll('pagelen');
  const hasCaseVariantPageLength = [...parsed.searchParams.keys()].some(
    name => name !== 'pagelen' && name.toLowerCase() === 'pagelen'
  );
  if (
    parsed.origin !== BITBUCKET_API_ORIGIN ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    parsed.hash !== '' ||
    parsed.pathname !== new URL(hooksEndpoint).pathname ||
    parsed.href !== value ||
    hasCaseVariantPageLength ||
    pageLengths.length > 1 ||
    (pageLengths.length === 1 &&
      (!/^[1-9][0-9]*$/.test(pageLengths[0]) ||
        Number(pageLengths[0]) > BITBUCKET_WEBHOOK_PAGE_LENGTH))
  ) {
    throw new BitbucketCodeReviewProviderError('invalid_response');
  }
  return value;
}

/**
 * A page link must stay on the exact comment collection it came from. The
 * provider's opaque `next` value is accepted only when it names this origin,
 * this path and the known page parameters, so a cursor cannot redirect the
 * scan to another repository or workspace.
 */
function validateCommentNextLink(value: string, commentsEndpoint: string): string {
  if (hasNonVisibleAscii(value)) {
    throw new BitbucketCodeReviewProviderError('invalid_response');
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
    decodeURIComponent(`${parsed.pathname}${parsed.search}`);
  } catch {
    throw new BitbucketCodeReviewProviderError('invalid_response');
  }
  if (
    parsed.origin !== BITBUCKET_API_ORIGIN ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    parsed.hash !== '' ||
    parsed.pathname !== new URL(commentsEndpoint).pathname ||
    parsed.href !== value
  ) {
    throw new BitbucketCodeReviewProviderError('invalid_response');
  }
  const page = parsed.searchParams.getAll('page');
  const pageLengths = parsed.searchParams.getAll('pagelen');
  if (
    [...parsed.searchParams.keys()].some(name => name !== 'page' && name !== 'pagelen') ||
    page.length > 1 ||
    pageLengths.length > 1 ||
    (page.length === 1 && !/^[1-9][0-9]*$/.test(page[0])) ||
    (pageLengths.length === 1 &&
      (!/^[1-9][0-9]*$/.test(pageLengths[0]) ||
        Number(pageLengths[0]) > BITBUCKET_COMMENT_PAGE_LENGTH))
  ) {
    throw new BitbucketCodeReviewProviderError('invalid_response');
  }
  return value;
}

type BitbucketSummaryCommentClassification = 'candidate' | 'not_candidate' | 'incomplete_candidate';

/**
 * Classify one comment against the CLI's durable-summary shape. A deleted,
 * reply, inline or known other-author comment is a definite non-candidate and
 * is skipped. A comment whose body could be the summary but whose author or
 * body is missing is incomplete: it could be the summary, so the caller must
 * answer `unknown` instead of recording a false `missing`. The workspace
 * access token is the only author the CLI accepts; an absent kind is ambiguous
 * because Bitbucket's human-user object carries no `kind`.
 */
function classifyBitbucketReviewSummaryComment(
  comment: z.infer<typeof BitbucketCommentPayloadSchema>
): BitbucketSummaryCommentClassification {
  if (comment.deleted === true) return 'not_candidate';
  if (comment.parent !== undefined && comment.parent !== null) return 'not_candidate';
  if (comment.inline !== undefined && comment.inline !== null) return 'not_candidate';

  const kind = comment.user?.kind;
  if (kind !== undefined && kind !== BITBUCKET_SUMMARY_AUTHOR_KIND) return 'not_candidate';

  const body = comment.content?.raw;
  const bodyMatches =
    typeof body === 'string' &&
    (body.trimStart().startsWith(BITBUCKET_SUMMARY_HEADING) ||
      body.includes(BITBUCKET_LEGACY_SUMMARY_MARKER));

  if (kind === BITBUCKET_SUMMARY_AUTHOR_KIND) {
    if (typeof body !== 'string') return 'incomplete_candidate';
    return bodyMatches ? 'candidate' : 'not_candidate';
  }

  // The author kind is absent: Bitbucket's human-user object has no kind, and
  // a missing user could be the workspace account. Only a body that cannot be
  // a summary is a safe skip.
  if (typeof body !== 'string') return 'incomplete_candidate';
  return bodyMatches ? 'incomplete_candidate' : 'not_candidate';
}

function providerFailureReason(
  error: BitbucketCodeReviewProviderError,
  notFoundReason?: 'pull_request_not_found'
): BitbucketCodeReviewFailureReason {
  if (error.code === 'authentication_rejected') return 'reconnect_required';
  if (error.code === 'insufficient_permissions') return 'insufficient_permissions';
  if (error.code === 'not_found' && notFoundReason) return notFoundReason;
  return 'temporarily_unavailable';
}

function mapAuthorizationFailure(
  authorization: Exclude<BitbucketWorkspaceAccessTokenAuthorizationResult, { status: 'available' }>
): { success: false; reason: BitbucketCodeReviewFailureReason } {
  console.warn('[bitbucket-code-review] Authorization failure', {
    authorizationStatus: authorization.status,
  });
  return { success: false, reason: authorization.status };
}

export class BitbucketCodeReviewService {
  private readonly fetchImplementation: typeof fetch;
  private readonly authorizationService: AuthorizationService;

  constructor(
    env: CloudflareEnv,
    options: BitbucketCodeReviewServiceOptions = {},
    ctx?: SecretsExecutionContext
  ) {
    this.fetchImplementation = options.fetch ?? defaultFetch;
    this.authorizationService =
      options.authorizationService ??
      new BitbucketWorkspaceAccessTokenAuthorizationService(env, {}, ctx);
  }

  async getPullRequest(input: BitbucketPullRequestRequest): Promise<BitbucketPullRequestResult> {
    const parsed = BitbucketPullRequestRequestSchema.safeParse(input);
    if (!parsed.success) return { success: false, reason: 'invalid_request' };
    if (!this.repositoryMatchesWorkspace(parsed.data)) {
      return { success: false, reason: 'repository_mismatch' };
    }

    const authorized = await this.authorizeWorkspace(parsed.data);
    if (!authorized.success) return authorized;

    const repositorySlug = parsed.data.repositoryFullName.slice(
      parsed.data.workspaceSlug.length + 1
    );
    const endpoint = `${BITBUCKET_API_PREFIX}/repositories/${encodeURIComponent(parsed.data.workspaceSlug)}/${encodeURIComponent(repositorySlug)}/pullrequests/${parsed.data.pullRequestId}`;
    let payload: unknown;
    try {
      payload = await this.requestJson(endpoint, authorized.workspace.authorization.token);
    } catch (error) {
      return this.mapProviderFailure(
        error,
        authorized.workspace.authorization,
        'pull_request_not_found'
      );
    }

    const pullRequest = BitbucketPullRequestPayloadSchema.safeParse(payload);
    if (!pullRequest.success || pullRequest.data.id !== parsed.data.pullRequestId) {
      return { success: false, reason: 'temporarily_unavailable' };
    }
    const source = normalizePullRequestSide(pullRequest.data.source, parsed.data);
    const destination = normalizePullRequestSide(pullRequest.data.destination, parsed.data);
    if (!source || !destination) return { success: false, reason: 'repository_mismatch' };

    let resolvedSourceSha: string;
    let resolvedDestinationSha: string;
    try {
      [resolvedSourceSha, resolvedDestinationSha] = await Promise.all([
        this.resolveCommitHash(parsed.data, source.sha, authorized.workspace.authorization.token),
        this.resolveCommitHash(
          parsed.data,
          destination.sha,
          authorized.workspace.authorization.token
        ),
      ]);
    } catch (error) {
      return this.mapProviderFailure(error, authorized.workspace.authorization);
    }

    const expectedUrl = `https://bitbucket.org/${parsed.data.repositoryFullName}/pull-requests/${parsed.data.pullRequestId}`;
    if (pullRequest.data.links.html.href !== expectedUrl) {
      return { success: false, reason: 'repository_mismatch' };
    }
    const authorUuid = normalizeBitbucketUuid(pullRequest.data.author.uuid);
    const updatedAt = new Date(pullRequest.data.updated_on);
    if (!authorUuid || !Number.isFinite(updatedAt.getTime())) {
      return { success: false, reason: 'temporarily_unavailable' };
    }

    return {
      success: true,
      pullRequest: {
        id: pullRequest.data.id,
        state: pullRequest.data.state,
        draft: pullRequest.data.draft,
        updatedOn: updatedAt.toISOString(),
        title: pullRequest.data.title,
        author: {
          uuid: authorUuid,
          displayName: pullRequest.data.author.display_name,
        },
        source: { ...source, sha: resolvedSourceSha },
        destination: { ...destination, sha: resolvedDestinationSha },
        url: expectedUrl,
      },
    };
  }

  /**
   * Prove that the slug-based pull-request endpoint resolves to the exact
   * repository UUID the review stored. The comments URL can only use slugs, so
   * this check runs before any comment is read.
   */
  private async verifyPullRequestRepository(
    target: BitbucketPullRequestRequest,
    authorization: BitbucketWorkspaceAccessTokenAuthorization
  ): Promise<{ success: true } | { success: false; reason: BitbucketCodeReviewFailureReason }> {
    const repositorySlug = target.repositoryFullName.slice(target.workspaceSlug.length + 1);
    const endpoint = `${BITBUCKET_API_PREFIX}/repositories/${encodeURIComponent(target.workspaceSlug)}/${encodeURIComponent(repositorySlug)}/pullrequests/${target.pullRequestId}`;

    let payload: unknown;
    try {
      payload = await this.requestJson(endpoint, authorization.token);
    } catch (error) {
      return this.mapSummaryProviderFailure(error);
    }

    const pullRequest = BitbucketPullRequestPayloadSchema.safeParse(payload);
    if (!pullRequest.success || pullRequest.data.id !== target.pullRequestId) {
      return { success: false, reason: 'temporarily_unavailable' };
    }
    const source = normalizePullRequestSide(pullRequest.data.source, target);
    const destination = normalizePullRequestSide(pullRequest.data.destination, target);
    if (!source || !destination) {
      return { success: false, reason: 'repository_mismatch' };
    }
    return { success: true };
  }

  /**
   * Read the durable Code Reviewer summary for one pull request. The scan is
   * complete or it fails: any unreadable page, malformed candidate timestamp or
   * bound overflow answers `temporarily_unavailable`, so the caller records
   * `unknown` instead of mistaking an incomplete read for a missing comment.
   * Only the newest genuine summary candidate is returned, and its body never
   * leaves this service.
   */
  async getCodeReviewSummary(
    input: BitbucketPullRequestRequest
  ): Promise<BitbucketCodeReviewSummaryResult> {
    const parsed = BitbucketPullRequestRequestSchema.safeParse(input);
    if (!parsed.success) return { success: false, reason: 'invalid_request' };
    if (!this.repositoryMatchesWorkspace(parsed.data)) {
      return { success: false, reason: 'repository_mismatch' };
    }

    const authorized = await this.authorizeWorkspace(parsed.data);
    if (!authorized.success) return authorized;

    // The comments URL is slug-based. Prove the slug currently resolves to the
    // exact repository UUID the review stored before reading any comment, so a
    // repository replaced at the same slug can never serve this review.
    const repositoryCheck = await this.verifyPullRequestRepository(
      parsed.data,
      authorized.workspace.authorization
    );
    if (!repositoryCheck.success) return repositoryCheck;

    const repositorySlug = parsed.data.repositoryFullName.slice(
      parsed.data.workspaceSlug.length + 1
    );
    const commentsEndpoint = `${BITBUCKET_API_PREFIX}/repositories/${encodeURIComponent(parsed.data.workspaceSlug)}/${encodeURIComponent(repositorySlug)}/pullrequests/${parsed.data.pullRequestId}/comments`;
    const visited = new Set<string>();
    let endpoint: string | null = `${commentsEndpoint}?pagelen=${BITBUCKET_COMMENT_PAGE_LENGTH}`;
    let commentCount = 0;
    let newestSummary: { commentId: number; updatedAt: string; updatedAtMs: number } | null = null;

    for (let page = 0; endpoint !== null; page += 1) {
      if (page >= BITBUCKET_MAX_COMMENT_PAGES || visited.has(endpoint)) {
        return { success: false, reason: 'temporarily_unavailable' };
      }
      visited.add(endpoint);

      let payload: unknown;
      try {
        payload = await this.requestJson(
          endpoint,
          authorized.workspace.authorization.token,
          {},
          BITBUCKET_COMMENT_PAGE_MAX_BYTES
        );
      } catch (error) {
        return this.mapSummaryProviderFailure(error);
      }

      const commentsPage = BitbucketCommentPageSchema.safeParse(payload);
      if (!commentsPage.success) return { success: false, reason: 'temporarily_unavailable' };
      if (commentCount + commentsPage.data.values.length > BITBUCKET_MAX_COMMENTS) {
        return { success: false, reason: 'temporarily_unavailable' };
      }
      commentCount += commentsPage.data.values.length;

      for (const value of commentsPage.data.values) {
        const comment = BitbucketCommentPayloadSchema.safeParse(value);
        if (!comment.success) return { success: false, reason: 'temporarily_unavailable' };
        const classification = classifyBitbucketReviewSummaryComment(comment.data);
        if (classification === 'not_candidate') continue;
        if (classification === 'incomplete_candidate') {
          return { success: false, reason: 'temporarily_unavailable' };
        }
        if (comment.data.id === undefined || comment.data.updated_on === undefined) {
          return { success: false, reason: 'temporarily_unavailable' };
        }
        const updatedAt = new Date(comment.data.updated_on);
        const updatedAtMs = updatedAt.getTime();
        if (!Number.isFinite(updatedAtMs)) {
          return { success: false, reason: 'temporarily_unavailable' };
        }
        const candidate = {
          commentId: comment.data.id,
          updatedAt: updatedAt.toISOString(),
          updatedAtMs,
        };
        if (
          newestSummary === null ||
          candidate.updatedAtMs > newestSummary.updatedAtMs ||
          (candidate.updatedAtMs === newestSummary.updatedAtMs &&
            candidate.commentId > newestSummary.commentId)
        ) {
          newestSummary = candidate;
        }
      }

      if (commentsPage.data.next === null || commentsPage.data.next === undefined) {
        endpoint = null;
      } else {
        try {
          endpoint = validateCommentNextLink(commentsPage.data.next, commentsEndpoint);
        } catch {
          return { success: false, reason: 'temporarily_unavailable' };
        }
      }
    }

    return {
      success: true,
      summary:
        newestSummary === null
          ? null
          : { commentId: newestSummary.commentId, updatedAt: newestSummary.updatedAt },
    };
  }

  async listWorkspaceWebhooks(
    input: BitbucketWorkspaceTarget
  ): Promise<BitbucketWorkspaceWebhookListResult> {
    const parsed = BitbucketWorkspaceTargetSchema.safeParse(input);
    if (!parsed.success) return { success: false, reason: 'invalid_request' };

    const authorized = await this.authorizeWorkspace(parsed.data);
    if (!authorized.success) return authorized;
    try {
      return {
        success: true,
        webhooks: await this.listAuthorizedWorkspaceWebhooks(authorized.workspace),
      };
    } catch (error) {
      return this.mapProviderFailure(error, authorized.workspace.authorization);
    }
  }

  async ensureWorkspaceWebhook(
    input: BitbucketEnsureWebhookRequest
  ): Promise<BitbucketEnsureWebhookResult> {
    const parsed = BitbucketEnsureWebhookRequestSchema.safeParse(input);
    if (
      !parsed.success ||
      !callbackMatchesIntegration(parsed.data.callbackUrl, parsed.data.integrationId)
    ) {
      return { success: false, reason: 'invalid_request' };
    }

    const authorized = await this.authorizeWorkspace(parsed.data);
    if (!authorized.success) return authorized;
    const body = this.webhookWriteBody(parsed.data.callbackUrl, parsed.data.secret);
    if (!body) return { success: false, reason: 'invalid_request' };

    try {
      let webhooks = await this.listAuthorizedWorkspaceWebhooks(authorized.workspace);
      let exactMatches = this.exactCallbackMatches(webhooks, parsed.data.callbackUrl);
      if (exactMatches.length === 0) {
        const created = await this.requestJson(
          authorized.workspace.hooksEndpoint,
          authorized.workspace.authorization.token,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
          }
        );
        const parsedCreated = BitbucketWebhookPayloadSchema.safeParse(created);
        const createdWebhook = parsedCreated.success
          ? normalizeWebhookPayload(parsedCreated.data)
          : null;
        if (!createdWebhook || createdWebhook.callbackUrl !== parsed.data.callbackUrl) {
          throw new BitbucketCodeReviewProviderError('invalid_response');
        }
        webhooks = await this.listAuthorizedWorkspaceWebhooks(authorized.workspace);
        exactMatches = this.exactCallbackMatches(webhooks, parsed.data.callbackUrl);
      }
      const keeper = exactMatches[0];
      if (!keeper) throw new BitbucketCodeReviewProviderError('invalid_response');

      let duplicateDeletionError: unknown;
      for (const duplicate of exactMatches.slice(1)) {
        try {
          await this.deleteAuthorizedWorkspaceWebhook(authorized.workspace, duplicate.uuid);
        } catch (error) {
          duplicateDeletionError ??= error;
        }
      }
      if (duplicateDeletionError) throw duplicateDeletionError;

      const updated = await this.requestJson(
        `${authorized.workspace.hooksEndpoint}/${keeper.uuid}`,
        authorized.workspace.authorization.token,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body,
        }
      );
      const parsedUpdated = BitbucketWebhookPayloadSchema.safeParse(updated);
      const updatedWebhook = parsedUpdated.success
        ? normalizeWebhookPayload(parsedUpdated.data)
        : null;
      if (
        !updatedWebhook ||
        updatedWebhook.uuid !== keeper.uuid ||
        !this.isExpectedWebhook(updatedWebhook, parsed.data.callbackUrl)
      ) {
        throw new BitbucketCodeReviewProviderError('invalid_response');
      }

      const confirmed = this.exactCallbackMatches(
        await this.listAuthorizedWorkspaceWebhooks(authorized.workspace),
        parsed.data.callbackUrl
      );
      if (
        confirmed.length !== 1 ||
        confirmed[0]?.uuid !== keeper.uuid ||
        !this.isExpectedWebhook(confirmed[0], parsed.data.callbackUrl)
      ) {
        throw new BitbucketCodeReviewProviderError('invalid_response');
      }

      return {
        success: true,
        webhook: {
          ...confirmed[0],
          events: [...BITBUCKET_CODE_REVIEW_WEBHOOK_EVENTS],
        },
      };
    } catch (error) {
      return this.mapProviderFailure(error, authorized.workspace.authorization);
    }
  }

  async deleteWorkspaceWebhooks(
    input: BitbucketDeleteWebhookRequest
  ): Promise<BitbucketDeleteWebhookResult> {
    const parsed = BitbucketDeleteWebhookRequestSchema.safeParse(input);
    if (
      !parsed.success ||
      !callbackMatchesIntegration(parsed.data.callbackUrl, parsed.data.integrationId)
    ) {
      return { success: false, reason: 'invalid_request' };
    }

    const authorized = await this.authorizeWorkspace(parsed.data);
    if (!authorized.success) return authorized;

    try {
      const exactMatches = this.exactCallbackMatches(
        await this.listAuthorizedWorkspaceWebhooks(authorized.workspace),
        parsed.data.callbackUrl
      );
      let deletionError: unknown;
      for (const webhook of exactMatches) {
        try {
          await this.deleteAuthorizedWorkspaceWebhook(authorized.workspace, webhook.uuid);
        } catch (error) {
          deletionError ??= error;
        }
      }
      if (deletionError) throw deletionError;
      return { success: true };
    } catch (error) {
      return this.mapProviderFailure(error, authorized.workspace.authorization);
    }
  }

  private repositoryMatchesWorkspace(target: BitbucketPullRequestRequest): boolean {
    const [workspaceSlug, repositorySlug] = target.repositoryFullName.split('/');
    return Boolean(
      workspaceSlug && repositorySlug && workspaceSlug === target.workspaceSlug && repositorySlug
    );
  }

  private async resolveCommitHash(
    target: BitbucketPullRequestRequest,
    providerHash: string,
    accessToken: string
  ): Promise<string> {
    const normalizedHash = providerHash.toLowerCase();
    if (BitbucketFullCommitHashSchema.safeParse(normalizedHash).success) {
      return normalizedHash;
    }

    const repositorySlug = target.repositoryFullName.slice(target.workspaceSlug.length + 1);
    const endpoint = `${BITBUCKET_API_PREFIX}/repositories/${encodeURIComponent(target.workspaceSlug)}/${encodeURIComponent(repositorySlug)}/commit/${encodeURIComponent(normalizedHash)}`;
    const payload = await this.requestJson(endpoint, accessToken);
    const commit = BitbucketCommitPayloadSchema.safeParse(payload);
    const fullHash = commit.success ? commit.data.hash.toLowerCase() : null;
    if (!fullHash || !fullHash.startsWith(normalizedHash)) {
      throw new BitbucketCodeReviewProviderError('invalid_response');
    }
    return fullHash;
  }

  private async authorizeWorkspace(
    target: BitbucketWorkspaceTarget
  ): Promise<
    | { success: true; workspace: AuthorizedWorkspace }
    | { success: false; reason: BitbucketCodeReviewFailureReason }
  > {
    let authorization: BitbucketWorkspaceAccessTokenAuthorizationResult;
    try {
      authorization = await this.authorizationService.getAuthorization(target.owner);
    } catch {
      return { success: false, reason: 'temporarily_unavailable' };
    }
    if (authorization.status !== 'available') return mapAuthorizationFailure(authorization);
    if (authorization.organizationId !== target.owner.orgId) {
      return { success: false, reason: 'invalid_request' };
    }
    if (authorization.integrationId !== target.integrationId) {
      return { success: false, reason: 'integration_mismatch' };
    }
    if (
      authorization.workspace.uuid !== target.workspaceUuid ||
      authorization.workspace.slug !== target.workspaceSlug
    ) {
      return { success: false, reason: 'workspace_mismatch' };
    }
    if (!hasRequiredBitbucketWorkspaceAccessTokenScopes(authorization.providerScopes)) {
      return { success: false, reason: 'insufficient_permissions' };
    }

    return {
      success: true,
      workspace: {
        authorization,
        hooksEndpoint: `${BITBUCKET_API_PREFIX}/workspaces/${encodeURIComponent(target.workspaceSlug)}/hooks`,
      },
    };
  }

  private webhookWriteBody(callbackUrl: string, secret: string): string | null {
    const body = JSON.stringify({
      description: 'Kilo Code Reviewer',
      url: callbackUrl,
      active: true,
      events: [...BITBUCKET_CODE_REVIEW_WEBHOOK_EVENTS],
      secret,
    });
    return new TextEncoder().encode(body).byteLength <= BITBUCKET_MAX_WRITE_BODY_BYTES
      ? body
      : null;
  }

  private exactCallbackMatches(
    webhooks: BitbucketWorkspaceWebhook[],
    callbackUrl: string
  ): BitbucketWorkspaceWebhook[] {
    return webhooks
      .filter(webhook => webhook.callbackUrl === callbackUrl)
      .sort((left, right) => left.uuid.localeCompare(right.uuid));
  }

  private isExpectedWebhook(webhook: BitbucketWorkspaceWebhook, callbackUrl: string): boolean {
    return (
      webhook.callbackUrl === callbackUrl &&
      webhook.active &&
      webhook.secretSet &&
      hasExactWebhookEvents(webhook.events)
    );
  }

  private async listAuthorizedWorkspaceWebhooks(
    workspace: AuthorizedWorkspace
  ): Promise<BitbucketWorkspaceWebhook[]> {
    const webhooks: BitbucketWorkspaceWebhook[] = [];
    const webhookUuids = new Set<string>();
    const visited = new Set<string>();
    let endpoint: string | undefined =
      `${workspace.hooksEndpoint}?pagelen=${BITBUCKET_WEBHOOK_PAGE_LENGTH}`;

    for (let pageNumber = 0; endpoint; pageNumber += 1) {
      if (pageNumber >= BITBUCKET_MAX_WEBHOOK_PAGES || visited.has(endpoint)) {
        throw new BitbucketCodeReviewProviderError('invalid_response');
      }
      visited.add(endpoint);
      const payload = await this.requestJson(endpoint, workspace.authorization.token);
      const page = BitbucketWebhookPageSchema.safeParse(payload);
      if (!page.success) throw new BitbucketCodeReviewProviderError('invalid_response');

      for (const providerWebhook of page.data.values) {
        const webhook = normalizeWebhookPayload(providerWebhook);
        if (!webhook || webhookUuids.has(webhook.uuid)) {
          throw new BitbucketCodeReviewProviderError('invalid_response');
        }
        if (webhooks.length >= BITBUCKET_MAX_WEBHOOK_ITEMS) {
          throw new BitbucketCodeReviewProviderError('invalid_response');
        }
        webhookUuids.add(webhook.uuid);
        webhooks.push(webhook);
      }

      if (page.data.next && webhooks.length >= BITBUCKET_MAX_WEBHOOK_ITEMS) {
        throw new BitbucketCodeReviewProviderError('invalid_response');
      }
      endpoint = page.data.next
        ? validateWebhookNextLink(page.data.next, workspace.hooksEndpoint)
        : undefined;
    }

    return webhooks;
  }

  private async deleteAuthorizedWorkspaceWebhook(
    workspace: AuthorizedWorkspace,
    webhookUuid: string
  ): Promise<void> {
    const endpoint = `${workspace.hooksEndpoint}/${webhookUuid}`;
    let response: Response;
    try {
      response = await this.fetchImplementation(endpoint, {
        method: 'DELETE',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${workspace.authorization.token}`,
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(BITBUCKET_REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new BitbucketCodeReviewProviderError('request_failed');
    }
    if (
      (response.status >= 300 && response.status < 400) ||
      response.redirected ||
      (response.url !== '' && response.url !== endpoint)
    ) {
      await cancelResponseBody(response);
      throw new BitbucketCodeReviewProviderError('redirect_rejected');
    }
    if (response.status === 401) {
      await cancelResponseBody(response);
      throw new BitbucketCodeReviewProviderError('authentication_rejected', response.status);
    }
    if (response.status === 403) {
      await cancelResponseBody(response);
      throw new BitbucketCodeReviewProviderError('insufficient_permissions', response.status);
    }
    if (response.status !== 204 && response.status !== 404) {
      await cancelResponseBody(response);
      throw new BitbucketCodeReviewProviderError('request_failed', response.status);
    }
    await cancelResponseBody(response);
  }

  private async requestJson(
    endpoint: string,
    accessToken: string,
    init: RequestInit = {},
    maxBytes: number = BITBUCKET_MAX_JSON_RESPONSE_BYTES
  ): Promise<unknown> {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new BitbucketCodeReviewProviderError('request_failed');
    }
    if (
      url.origin !== BITBUCKET_API_ORIGIN ||
      !url.pathname.startsWith('/2.0/') ||
      url.username !== '' ||
      url.password !== '' ||
      url.port !== '' ||
      url.hash !== '' ||
      url.href !== endpoint ||
      hasNonVisibleAscii(accessToken)
    ) {
      throw new BitbucketCodeReviewProviderError('request_failed');
    }
    if (init.body) {
      const bodyBytes =
        typeof init.body === 'string' ? new TextEncoder().encode(init.body).byteLength : Infinity;
      if (bodyBytes > BITBUCKET_MAX_WRITE_BODY_BYTES) {
        throw new BitbucketCodeReviewProviderError('request_failed');
      }
    }

    let response: Response;
    const signal = init.signal ?? AbortSignal.timeout(BITBUCKET_REQUEST_TIMEOUT_MS);
    try {
      response = await this.fetchImplementation(endpoint, {
        ...init,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
          ...init.headers,
        },
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      throw new BitbucketCodeReviewProviderError('request_failed', undefined, {
        method: providerRequestMethod(init.method),
        errorClass: providerTransportErrorClass(error),
        signalAborted: signal.aborted,
      });
    }

    if (
      (response.status >= 300 && response.status < 400) ||
      response.redirected ||
      (response.url !== '' && response.url !== endpoint)
    ) {
      await cancelResponseBody(response);
      throw new BitbucketCodeReviewProviderError('redirect_rejected');
    }
    if (response.status === 401) {
      await cancelResponseBody(response);
      throw new BitbucketCodeReviewProviderError('authentication_rejected', response.status);
    }
    if (response.status === 403) {
      await cancelResponseBody(response);
      throw new BitbucketCodeReviewProviderError('insufficient_permissions', response.status);
    }
    if (response.status === 404) {
      await cancelResponseBody(response);
      throw new BitbucketCodeReviewProviderError('not_found', response.status);
    }
    if (response.status < 200 || response.status >= 300) {
      await cancelResponseBody(response);
      throw new BitbucketCodeReviewProviderError('request_failed', response.status);
    }

    const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      await cancelResponseBody(response);
      throw new BitbucketCodeReviewProviderError('invalid_response');
    }
    const contentLength = response.headers.get('Content-Length');
    if (contentLength) {
      if (!/^[0-9]+$/.test(contentLength)) {
        await cancelResponseBody(response);
        throw new BitbucketCodeReviewProviderError('invalid_response');
      }
      if (Number(contentLength) > maxBytes) {
        await cancelResponseBody(response);
        throw new BitbucketCodeReviewProviderError('response_too_large');
      }
    }
    return readBoundedJson(response, maxBytes);
  }

  private async mapProviderFailure(
    error: unknown,
    authorization: BitbucketWorkspaceAccessTokenAuthorization,
    notFoundReason?: 'pull_request_not_found'
  ): Promise<{ success: false; reason: BitbucketCodeReviewFailureReason }> {
    if (!(error instanceof BitbucketCodeReviewProviderError)) throw error;
    const mappedReason = providerFailureReason(error, notFoundReason);
    console.warn('[bitbucket-code-review] Provider failure', {
      providerErrorCode: error.code,
      providerStatus: error.status ?? null,
      mappedReason,
      providerTransportFailure: error.transportFailure ?? null,
    });
    if (error.code === 'authentication_rejected') {
      await this.authorizationService.invalidateAuthorization(authorization, 'provider_rejected');
      return { success: false, reason: 'reconnect_required' };
    }
    return { success: false, reason: mappedReason };
  }

  /**
   * A summary read is record-only: an authentication rejection must not
   * invalidate the integration or fence its work grants, because that would
   * disable later Bitbucket work from a verification the review does not
   * depend on. The failure still gets its own stable, countable event.
   */
  private mapSummaryProviderFailure(error: unknown): {
    success: false;
    reason: BitbucketCodeReviewFailureReason;
  } {
    if (!(error instanceof BitbucketCodeReviewProviderError)) throw error;
    const mappedReason = providerFailureReason(error);
    console.warn(
      JSON.stringify({
        event: 'bitbucket_code_review_summary_read_failure',
        providerErrorCode: error.code,
        providerStatus: error.status ?? null,
        mappedReason,
        providerTransportFailure: error.transportFailure ?? null,
      })
    );
    return { success: false, reason: mappedReason };
  }
}
