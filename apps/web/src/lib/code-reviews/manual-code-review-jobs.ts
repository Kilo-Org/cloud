import 'server-only';

import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import {
  CodeReviewCouncilConfigSchema,
  MANUAL_CODE_REVIEW_OUTPUT_MODE_KILO,
  MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER,
  MAX_RUNTIME_AGENT_MODEL_LENGTH,
  type CodeReviewType,
  type ManualCodeReviewConfig,
  type ManualCodeReviewOutputMode,
} from '@kilocode/db/schema-types';
import { MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH } from '@kilocode/app-shared/code-review';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { isUniqueViolation } from '@/lib/db-errors';
import { agentVariantSchema } from '@/routers/cloud-agent-next-schemas';
import {
  CodeReviewAgentConfigSchema,
  type CodeReviewAgentConfig,
} from '@/lib/agent-config/core/types';
import {
  COUNCIL_MIN_SPECIALISTS,
  enabledSpecialists,
  isCouncilActive,
} from '@kilocode/worker-utils/code-review-council';
import { assertCouncilCreationAllowed } from './core/council-entitlement';
import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import { isLocalCodeReviewDevelopmentEnabled } from '@kilocode/web-shared/lib/config.server';
import { isProviderPublishingOutputMode } from './manual-config';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { getAllIntegrationsForOwner } from '@/lib/integrations/db/platform-integrations';
import { generateGitHubInstallationToken } from '@/lib/integrations/platforms/github/adapter';
import { GitHubEgressError, type GitHubEgressFetch } from '@kilocode/github-egress-client';
import { gitHubEgressFetchForInstallation } from '@/lib/integrations/platforms/github/egress';
import { getGitHubPullRequestCheckoutRef } from '@/lib/integrations/platforms/github/webhook-handlers/pull-request-checkout-ref';
import { getGitLabMergeRequestCheckoutRef } from '@/lib/integrations/platforms/gitlab/webhook-handlers/merge-request-checkout-ref';
import { fetchGitLabMergeRequest } from '@/lib/integrations/platforms/gitlab/adapter';
import {
  buildGitLabPlatformRepositoryId,
  buildGitLabMergeRequestUrl,
} from '@/lib/integrations/platforms/gitlab/instance-url';
import {
  authorizeProject,
  gitlabReviewErrorToTrpcError,
  gitlabReviewOwnerFor,
} from '@/lib/provider-review/gitlab-authorization';
import type { CodeReviewPlatform, Owner } from './core';
import {
  createCodeReview,
  findActiveProviderPublishingReview,
  findManualReviewByOperationKey,
} from './db/code-reviews';
import { tryDispatchPendingReviews } from './dispatch/dispatch-pending-reviews';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const MANUAL_REVIEW_REQUEST_TIMEOUT_MS = 10_000;

export const ManualCodeReviewJobInputSchema = z.object({
  platform: z.enum(['github', 'gitlab']),
  url: z.string().url(),
  modelSlug: z.string().min(1).max(512),
  thinkingEffort: agentVariantSchema.nullable().optional(),
  // Capped by the same constant both review forms bound their field with, so a
  // draft a form accepts is a draft this schema accepts.
  instructions: z.string().max(MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH).optional(),
  /**
   * Client-generated key for one manual start intent, stable across a retry of
   * the same draft (`useHoistedOperationKey` on mobile). A start whose first
   * attempt this server already accepted — its response lost to the client's
   * own deadline — resolves to the review that attempt created instead of
   * creating a second one for the same change.
   */
  operationKey: z.string().min(1).max(128).optional(),
  // When present, this is a multi-specialist council run. The specialists (with their
  // per-specialist model/effort) and aggregation strategy are carried here and merged
  // into the run's agent config. Absent = a standard single-reviewer run.
  council: CodeReviewCouncilConfigSchema.optional(),
});

export type ManualCodeReviewJobInput = z.infer<typeof ManualCodeReviewJobInputSchema>;

export type CreateManualCodeReviewJobResult = {
  reviewId: string;
  outputMode: ManualCodeReviewOutputMode;
};

type ParsedGitHubPullRequestUrl = {
  owner: string;
  repo: string;
  prNumber: number;
};

type ParsedGitLabMergeRequestUrl = {
  origin: string;
  projectPath: string;
  mrIid: number;
};

type ResolvedManualReviewSource = {
  platform: CodeReviewPlatform;
  integrationId?: string;
  repoFullName: string;
  prNumber: number;
  prUrl: string;
  prTitle: string;
  prAuthor: string;
  prAuthorGithubId?: string;
  baseRef: string;
  headRef: string;
  headSha: string;
  platformProjectId?: number;
  gitLabInstanceUrl?: string;
  providerRepositoryId?: string;
};

type GitHubPullRequestFetchResult =
  | {
      status: 'ok';
      pullRequest: GitHubPullRequestApi;
    }
  | {
      status: 'inaccessible';
    }
  | {
      status: 'error';
      message: string;
    }
  | {
      status: 'egress_refused';
      message: string;
      error: GitHubEgressError;
    };

const GitHubPullRequestApiSchema = z.object({
  number: z.number().int().positive(),
  html_url: z.string().url(),
  title: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  user: z.object({
    login: z.string(),
    id: z.union([z.string(), z.number()]).optional(),
  }),
  base: z.object({
    ref: z.string(),
    repo: z.object({
      id: z.number(),
      full_name: z.string(),
    }),
  }),
  head: z.object({
    ref: z.string(),
    sha: z.string(),
  }),
});

type GitHubPullRequestApi = z.infer<typeof GitHubPullRequestApiSchema>;

const GitLabMergeRequestApiSchema = z.object({
  iid: z.number().int().positive(),
  title: z.string(),
  state: z.string(),
  draft: z.boolean().optional(),
  work_in_progress: z.boolean().optional(),
  source_branch: z.string(),
  target_branch: z.string(),
  sha: z.string(),
  web_url: z.string().url(),
  author: z.object({
    username: z.string(),
  }),
  target_project_id: z.number().int().positive().optional(),
  project_id: z.number().int().positive().optional(),
});

type GitLabMergeRequestApi = z.infer<typeof GitLabMergeRequestApiSchema>;

const defaultCodeReviewAgentConfig: CodeReviewAgentConfig = {
  review_style: 'balanced',
  focus_areas: [],
  custom_instructions: null,
  model_slug: PRIMARY_DEFAULT_MODEL,
  thinking_effort: null,
  gate_threshold: 'off',
  repository_selection_mode: 'all',
  selected_repository_ids: [],
  manually_added_repositories: [],
  disable_review_md: true,
  review_memory_enabled: false,
  review_analytics_enabled: false,
};

export async function createManualCodeReviewJob(params: {
  owner: Owner;
  input: ManualCodeReviewJobInput;
}): Promise<CreateManualCodeReviewJobResult> {
  const input = ManualCodeReviewJobInputSchema.parse(params.input);
  const platform = input.platform;
  const localMode = isLocalCodeReviewDevelopmentEnabled();
  const instructions = normalizeManualInstructions(input.instructions);

  // Reject an enabled council that is under the specialist minimum, so a request can't be
  // stamped/charged as a council yet be unable to behave as one. (`council: {}` parses to
  // an enabled council with zero specialists.)
  if (
    input.council?.enabled &&
    enabledSpecialists(input.council).length < COUNCIL_MIN_SPECIALISTS
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `A council review requires at least ${COUNCIL_MIN_SPECIALISTS} specialists.`,
    });
  }

  // Derive the run type from the canonical predicate, not mere presence — a disabled or
  // empty council is a standard run. This keeps review_type, the entitlement charge, and
  // actual council behavior (isCouncilActive) in agreement.
  const councilActive = isCouncilActive(input.council);
  const reviewType: CodeReviewType = councilActive ? 'council' : 'standard';

  // A council specialist without its own model inherits the review's base model into
  // `runtimeAgents[].model`, which cloud-agent-next caps at MAX_RUNTIME_AGENT_MODEL_LENGTH.
  // Per-specialist models are already bounded by the schema; bound the inherited base too so
  // a council request accepted here cannot fail later at session preparation. (Only matters
  // when some enabled specialist actually inherits the base — an unrealistic length, but a
  // cheap parity guard against the wider `modelSlug` bound.)
  if (councilActive && input.council) {
    const baseModel = input.modelSlug ?? '';
    const someInheritsBase = enabledSpecialists(input.council).some(s => !s.model_slug);
    if (someInheritsBase && baseModel.length > MAX_RUNTIME_AGENT_MODEL_LENGTH) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `The review model slug is too long for a council run (max ${MAX_RUNTIME_AGENT_MODEL_LENGTH} characters).`,
      });
    }
  }

  // Council uses the exact same flow as a standard manual review — the only difference is
  // running specialists. Output mode is therefore identical for both: `kilo` in local dev
  // (public repos, no PR posting) and `provider` in prod (authenticated clone incl. private
  // repos, posts to the PR). No council-specific publish handling.
  const outputMode: ManualCodeReviewOutputMode = localMode
    ? MANUAL_CODE_REVIEW_OUTPUT_MODE_KILO
    : MANUAL_CODE_REVIEW_OUTPUT_MODE_PROVIDER;

  // A manual start is uncertain the moment the client's control-plane deadline
  // fires: the server may have committed the review after the client gave up
  // (`withDeadline`, packages/event-service). The client sends one operation key
  // per draft, so a retry carrying a key this owner already produced resolves to
  // that review instead of creating a second one for the same change. The lookup
  // precedes every provider read and entitlement check: the work it would repeat
  // is exactly what the first, already accepted, create did.
  const operationKey = input.operationKey ?? null;
  if (operationKey) {
    const replay = await findManualReviewByOperationKey({
      owner: params.owner,
      manualOperationKey: operationKey,
    });
    if (replay) {
      if (!replayedReviewMatchesDraft(replay, platform, input.url)) {
        // The key already produced another change's review. Reusing it is a
        // client bug, so refuse it instead of handing back the wrong review.
        throw new TRPCError({ code: 'CONFLICT', message: 'operation_key_reuse_mismatch' });
      }
      logExceptInTest('[manual-code-review-job] Replayed an accepted manual start', {
        reviewId: replay.id,
        owner: params.owner,
        platform,
        outputMode,
      });
      return { reviewId: replay.id, outputMode };
    }
  }

  // Fail fast on entitlement before doing any provider/network work. The creation
  // boundary (`createCodeReview`) re-checks this as the authoritative gate, so this repeats
  // the entitlement lookup on the (rare, interactive, enterprise-only) council path. That
  // redundancy is intentional: we prefer it over threading a "already authorized" bypass
  // flag into `createCodeReview`, which would weaken the single security boundary.
  await assertCouncilCreationAllowed({ owner: params.owner, reviewType });

  const agentConfig = await buildManualAgentConfig({
    owner: params.owner,
    platform,
    modelSlug: input.modelSlug,
    thinkingEffort: input.thinkingEffort ?? null,
    // Only persist the council config for an actual council run; a standard run clears it.
    council: councilActive ? (input.council ?? null) : null,
  });

  const source = localMode
    ? await resolveLocalPublicSource(platform, input.url)
    : await resolveConnectedProviderSource(params.owner, platform, input.url);

  const publisherScope =
    isProviderPublishingOutputMode(outputMode) && source.integrationId
      ? {
          platformIntegrationId: source.integrationId,
          repoFullName: source.repoFullName,
          prNumber: source.prNumber,
          gitLabInstanceUrl: source.gitLabInstanceUrl,
          gitLabLegacyReview:
            source.gitLabInstanceUrl !== undefined && source.platformProjectId !== undefined
              ? {
                  platformIntegrationId: source.integrationId,
                  platformProjectId: source.platformProjectId,
                  // Rows without an instance use the connection URL for identity.
                  prUrl: buildGitLabMergeRequestUrl(
                    source.gitLabInstanceUrl,
                    source.repoFullName,
                    source.prNumber
                  ),
                }
              : undefined,
        }
      : undefined;

  if (isProviderPublishingOutputMode(outputMode)) {
    if (!publisherScope) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Connect the selected provider before starting a manual Code Reviewer job.',
      });
    }

    const activePublisher = await findActiveProviderPublishingReview(publisherScope);
    if (activePublisher) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'A provider-publishing Code Reviewer job is already active for this change.',
      });
    }
  }

  const manualConfig: ManualCodeReviewConfig = {
    agentConfig,
    instructions,
    outputMode,
  };

  try {
    const reviewId = await createCodeReview({
      owner: params.owner,
      platformIntegrationId: source.integrationId,
      repoFullName: source.repoFullName,
      prNumber: source.prNumber,
      prUrl: source.prUrl,
      prTitle: source.prTitle,
      prAuthor: source.prAuthor,
      prAuthorGithubId: source.prAuthorGithubId,
      baseRef: source.baseRef,
      headRef: source.headRef,
      headSha: source.headSha,
      platform: source.platform,
      platformProjectId: source.platformProjectId,
      gitLabInstanceUrl: source.gitLabInstanceUrl,
      providerRepositoryId: source.providerRepositoryId,
      manualConfig,
      manualOperationKey: operationKey ?? undefined,
      reviewType,
      triggerSource: 'manual',
    });

    logExceptInTest('[manual-code-review-job] Created manual Code Reviewer job', {
      reviewId,
      owner: params.owner,
      platform,
      outputMode,
    });
    await tryDispatchPendingReviews(params.owner);
    return { reviewId, outputMode };
  } catch (error) {
    if (isUniqueViolation(error)) {
      if (operationKey) {
        // Two creates carrying one key raced; the insert that lost resolves to
        // the row the winner committed.
        const replay = await findManualReviewByOperationKey({
          owner: params.owner,
          manualOperationKey: operationKey,
        });
        if (replay && replayedReviewMatchesDraft(replay, platform, input.url)) {
          return { reviewId: replay.id, outputMode };
        }
      }
      if (publisherScope) {
        const activePublisher = await findActiveProviderPublishingReview(publisherScope);
        if (activePublisher) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A provider-publishing Code Reviewer job is already active for this change.',
          });
        }
      }
    }
    throw error;
  }
}

function normalizeManualInstructions(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * The change a manual-review URL names, for comparing a replayed review with
 * the draft that produced its operation key. Null when the URL does not parse:
 * the create path then reports its own validation error, so this helper never
 * competes with it.
 */
function manualReviewTarget(
  platform: CodeReviewPlatform,
  url: string
): { repoFullName: string; prNumber: number } | null {
  try {
    if (platform === PLATFORM.GITHUB) {
      const parsed = parseGitHubPullRequestUrl(url);
      return { repoFullName: `${parsed.owner}/${parsed.repo}`, prNumber: parsed.prNumber };
    }
    const parsed = parseGitLabMergeRequestUrl(url);
    return { repoFullName: parsed.projectPath, prNumber: parsed.mrIid };
  } catch {
    return null;
  }
}

/** Whether a review found by operation key is the review this draft starts. */
function replayedReviewMatchesDraft(
  replay: { platform: CodeReviewPlatform; repoFullName: string; prNumber: number },
  platform: CodeReviewPlatform,
  url: string
): boolean {
  const target = manualReviewTarget(platform, url);
  return (
    target !== null &&
    replay.platform === platform &&
    replay.prNumber === target.prNumber &&
    // The provider's canonical casing is authoritative, so compare
    // case-insensitively against what the person typed.
    replay.repoFullName.toLowerCase() === target.repoFullName.toLowerCase()
  );
}

async function buildManualAgentConfig(params: {
  owner: Owner;
  platform: CodeReviewPlatform;
  modelSlug: string;
  thinkingEffort: string | null;
  council: CodeReviewAgentConfig['council'] | null;
}): Promise<CodeReviewAgentConfig> {
  const savedConfig = await getAgentConfigForOwner(params.owner, 'code_review', params.platform);
  const parsedSavedConfig = savedConfig
    ? CodeReviewAgentConfigSchema.safeParse(savedConfig.config)
    : null;
  const baseConfig = parsedSavedConfig?.success
    ? parsedSavedConfig.data
    : defaultCodeReviewAgentConfig;

  return {
    ...baseConfig,
    model_slug: params.modelSlug,
    thinking_effort: params.thinkingEffort,
    // Manual runs carry their council selection in the run's agent config; a standard
    // run clears any inherited council so it can't accidentally run as a council.
    council: params.council ?? undefined,
  };
}

async function resolveConnectedProviderSource(
  owner: Owner,
  platform: CodeReviewPlatform,
  url: string
): Promise<ResolvedManualReviewSource> {
  if (platform === PLATFORM.GITHUB) {
    return await resolveConnectedGitHubSource(owner, url);
  }

  return await resolveConnectedGitLabSource(owner, url);
}

async function resolveLocalPublicSource(
  platform: CodeReviewPlatform,
  url: string
): Promise<ResolvedManualReviewSource> {
  try {
    if (platform === PLATFORM.GITHUB) {
      const parsed = parseGitHubPullRequestUrl(url);
      const pullRequest = await fetchPublicGitHubPullRequest(parsed);
      validateOpenGitHubPullRequest(pullRequest);
      return buildGitHubSource(pullRequest, undefined);
    }

    const parsed = parseGitLabMergeRequestUrl(url);
    if (new URL(parsed.origin).hostname !== 'gitlab.com') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Local Code Reviewer jobs only support public gitlab.com merge requests.',
      });
    }

    const mergeRequest = await fetchPublicGitLabMergeRequest(parsed);
    validateOpenGitLabMergeRequest(mergeRequest);
    return buildGitLabSource({
      mergeRequest,
      projectPath: parsed.projectPath,
      integrationId: undefined,
      platformProjectId: mergeRequest.target_project_id ?? mergeRequest.project_id,
      providerRepositoryId: undefined,
    });
  } catch (error) {
    // The local (DEBUG_SHOW_DEV_UI) path reads the pull request from the provider's
    // public API instead of a connected integration. A provider failure there used
    // to escape as a raw Error, so tRPC answered 500 and the client showed a generic
    // failure. Translate it into an actionable client error; the connected path
    // already returns typed TRPCErrors. Existing TRPCErrors (invalid URL, closed or
    // draft pull request) pass through unchanged.
    throw toLocalSourceError(platform, error);
  }
}

// `Response.json()` rejects with a SyntaxError built outside this realm, so
// `instanceof SyntaxError` misses it; match the error name instead. A ZodError
// from the response schema is built in this realm and matches directly.
function isProviderResponseParseError(error: unknown): boolean {
  if (error instanceof z.ZodError) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    Reflect.get(error, 'name') === 'SyntaxError'
  );
}

function toLocalSourceError(platform: CodeReviewPlatform, error: unknown): TRPCError {
  if (error instanceof TRPCError) return error;

  const provider = platform === PLATFORM.GITHUB ? 'GitHub' : 'GitLab';
  // GitHub calls these pull requests; GitLab calls them merge requests.
  const requestNoun = platform === PLATFORM.GITHUB ? 'pull request' : 'merge request';
  if (error instanceof ProviderFetchError) {
    if (error.status === 404) {
      return new TRPCError({
        code: 'NOT_FOUND',
        message: `${provider} could not find that ${requestNoun}. Check the URL, or make sure the repository is public.`,
        cause: error,
      });
    }
    // GitHub signals primary and secondary rate limits with 403; GitLab uses 429.
    // A GitLab 403 is a permission error, not a rate limit, so it falls through.
    if (error.status === 429 || (error.status === 403 && platform === PLATFORM.GITHUB)) {
      return new TRPCError({
        code: 'TOO_MANY_REQUESTS',
        message: `${provider} rate-limited the request. Try again in a few minutes.`,
        cause: error,
      });
    }
    return new TRPCError({
      code: 'BAD_GATEWAY',
      message: `${provider} returned an unexpected response for that ${requestNoun}.`,
      cause: error,
    });
  }

  // The provider answered, but with a body that is not valid JSON or does not
  // match its documented shape. We reached it, so "could not reach" would
  // misdescribe what happened.
  if (isProviderResponseParseError(error)) {
    return new TRPCError({
      code: 'BAD_GATEWAY',
      message: `${provider} returned an unexpected response for that ${requestNoun}.`,
      cause: error,
    });
  }

  // Network failure, timeout, or redirect.
  return new TRPCError({
    code: 'BAD_GATEWAY',
    message: `Could not reach ${provider} to read that ${requestNoun}. Try again.`,
    cause: error,
  });
}

async function resolveConnectedGitHubSource(
  owner: Owner,
  url: string
): Promise<ResolvedManualReviewSource> {
  const parsed = parseGitHubPullRequestUrl(url);
  const integrations = (await getAllIntegrationsForOwner(owner)).filter(
    integration =>
      integration.platform === PLATFORM.GITHUB &&
      integration.integration_status === 'active' &&
      integration.github_connection_role === 'workflow'
  );

  if (integrations.length === 0) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Connect GitHub before starting a manual Code Reviewer job.',
    });
  }

  let sawReadOnlyIntegration = false;
  let sawEgressRefusal = false;
  let egressError: GitHubEgressError | undefined;
  const errors: string[] = [];
  for (const integration of integrations) {
    if (integration.github_app_type === 'lite') {
      sawReadOnlyIntegration = true;
      continue;
    }
    if (!integration.platform_installation_id || integration.suspended_at) continue;

    const appType = integration.github_app_type ?? 'standard';
    let tokenData: Awaited<ReturnType<typeof generateGitHubInstallationToken>>;
    let egress: GitHubEgressFetch | null;
    try {
      tokenData = await generateGitHubInstallationToken(
        integration.platform_installation_id,
        appType,
        integration.id
      );
      egress = await gitHubEgressFetchForInstallation(integration.platform_installation_id);
    } catch (error) {
      if (error instanceof GitHubEgressError) {
        sawEgressRefusal = true;
        egressError ??= error;
        errors.push(error.message);
        continue;
      }
      throw error;
    }
    const result = await fetchGitHubPullRequest(parsed, tokenData.token, egress);
    if (result.status === 'ok') {
      validateOpenGitHubPullRequest(result.pullRequest);
      return buildGitHubSource(result.pullRequest, integration.id);
    }
    if (result.status === 'egress_refused') {
      sawEgressRefusal = true;
      egressError ??= result.error;
      errors.push(result.message);
    } else if (result.status === 'error') {
      errors.push(result.message);
    }
  }

  if (
    sawReadOnlyIntegration &&
    integrations.every(integration => integration.github_app_type === 'lite')
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'GitHub Lite is read-only. Connect the standard GitHub App to publish manual Code Reviewer findings.',
    });
  }

  if (sawEgressRefusal) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'GitHub is temporarily unavailable through the shared egress. Try again shortly.',
      cause: egressError,
    });
  }

  throw new TRPCError({
    code: 'NOT_FOUND',
    message: errors[0] ?? 'No connected GitHub installation can read this pull request.',
  });
}

async function resolveConnectedGitLabSource(
  owner: Owner,
  url: string
): Promise<ResolvedManualReviewSource> {
  const parsed = parseGitLabMergeRequestUrl(url);
  const integrations = (await getAllIntegrationsForOwner(owner)).filter(
    integration =>
      integration.platform === PLATFORM.GITLAB && integration.integration_status === 'active'
  );

  if (integrations.length === 0) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Connect GitLab before starting a manual Code Reviewer job.',
    });
  }

  const reviewOwner = gitlabReviewOwnerFor(owner, owner.userId);

  try {
    // The same boundary GitLab branch listing and the provider-review reads
    // enforce: the pasted project has to be one of the connection's cached
    // repositories, and the pasted instance has to be the connected one. A
    // refusal here happens before the connection's credential is minted, so a
    // path outside that scope never reaches the token broker, the provider, a
    // review row, or session preparation.
    const access = await authorizeProject(reviewOwner, parsed.projectPath, parsed.origin);
    const rawMergeRequest = await fetchGitLabMergeRequest({
      accessToken: access.accessToken,
      projectId: access.repositoryId,
      mrIid: parsed.mrIid,
      instanceUrl: access.instanceUrl,
    });
    const mergeRequest = GitLabMergeRequestApiSchema.parse(rawMergeRequest);
    validateOpenGitLabMergeRequest(mergeRequest);
    const expectedUrl = buildGitLabMergeRequestUrl(
      access.instanceUrl,
      access.projectPath,
      parsed.mrIid
    );
    if (
      mergeRequest.iid !== parsed.mrIid ||
      (mergeRequest.web_url !== expectedUrl &&
        (mergeRequest.target_project_id !== access.repositoryId ||
          !hasMatchingGitLabMergeRequestPath(mergeRequest.web_url, expectedUrl)))
    ) {
      throw new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'GitLab returned a different merge request. Check the link and try again.',
      });
    }

    return buildGitLabSource({
      mergeRequest,
      projectPath: access.projectPath,
      integrationId: access.integrationId,
      platformProjectId: access.repositoryId,
      gitLabInstanceUrl: access.instanceUrl,
      providerRepositoryId: resolveGitLabProviderRepositoryId({
        providerTargetProjectId: mergeRequest.target_project_id,
        authorizedProjectId: access.repositoryId,
        instanceUrl: access.instanceUrl,
      }),
    });
  } catch (error) {
    throw gitlabReviewErrorToTrpcError(error, reviewOwner);
  }
}

// The authenticated API may return a browser URL on a different host. The
// caller verifies the numeric target before accepting that URL.
function hasMatchingGitLabMergeRequestPath(webUrl: string, expectedUrl: string): boolean {
  const url = new URL(webUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    return false;
  }

  try {
    return (
      decodeURI(url.pathname).toLowerCase() ===
      decodeURI(new URL(expectedUrl).pathname).toLowerCase()
    );
  } catch {
    return false;
  }
}

function buildGitHubSource(
  pullRequest: GitHubPullRequestApi,
  integrationId: string | undefined
): ResolvedManualReviewSource {
  return {
    platform: PLATFORM.GITHUB,
    integrationId,
    repoFullName: pullRequest.base.repo.full_name,
    prNumber: pullRequest.number,
    prUrl: pullRequest.html_url,
    prTitle: pullRequest.title,
    prAuthor: pullRequest.user.login,
    prAuthorGithubId: pullRequest.user.id === undefined ? undefined : String(pullRequest.user.id),
    baseRef: pullRequest.base.ref,
    headRef: getGitHubPullRequestCheckoutRef(pullRequest.number),
    headSha: pullRequest.head.sha,
    providerRepositoryId: String(pullRequest.base.repo.id),
  };
}

function buildGitLabSource(params: {
  mergeRequest: GitLabMergeRequestApi;
  projectPath: string;
  integrationId: string | undefined;
  platformProjectId: number | undefined;
  gitLabInstanceUrl?: string;
  providerRepositoryId: string | undefined;
}): ResolvedManualReviewSource {
  return {
    platform: PLATFORM.GITLAB,
    integrationId: params.integrationId,
    repoFullName: params.projectPath,
    prNumber: params.mergeRequest.iid,
    prUrl: params.mergeRequest.web_url,
    prTitle: params.mergeRequest.title,
    prAuthor: params.mergeRequest.author.username,
    baseRef: params.mergeRequest.target_branch,
    headRef: getGitLabMergeRequestCheckoutRef(params.mergeRequest.iid),
    headSha: params.mergeRequest.sha,
    platformProjectId: params.platformProjectId,
    gitLabInstanceUrl: params.gitLabInstanceUrl,
    providerRepositoryId: params.providerRepositoryId,
  };
}

/**
 * The immutable GitLab target repository ID for a manual review. Eligibility is
 * granted only from a provider-reported target that agrees with the authorized
 * cached project: `project_id` may name a fork's source, and a missing
 * `target_project_id` leaves the row ineligible (NULL) rather than falling back
 * to the cached ID.
 */
function resolveGitLabProviderRepositoryId(params: {
  providerTargetProjectId: number | undefined;
  authorizedProjectId: number;
  instanceUrl: string;
}): string | undefined {
  if (params.providerTargetProjectId === undefined) {
    return undefined;
  }
  if (params.providerTargetProjectId !== params.authorizedProjectId) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message:
        'GitLab returned a merge request for a project that does not match the authorized connection. Check the link and try again.',
    });
  }
  return buildGitLabPlatformRepositoryId({
    instanceUrl: params.instanceUrl,
    projectId: params.providerTargetProjectId,
  });
}

function parseGitHubPullRequestUrl(url: string): ParsedGitHubPullRequestUrl {
  const parsed = parseHttpsUrl(url);
  if (parsed.hostname !== 'github.com') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Enter a canonical github.com pull request URL.',
    });
  }

  const segments = pathSegments(parsed);
  // The review number is followed by an optional sub-page (`/files`,
  // `/commits`) when the link was copied from a sub-tab; the provider read
  // below stays the authority on the review.
  if (segments.length < 4 || segments[2] !== 'pull') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Enter a GitHub URL like https://github.com/owner/repo/pull/123.',
    });
  }

  return {
    owner: segments[0],
    repo: segments[1],
    prNumber: parsePositiveInteger(segments[3], 'pull request number'),
  };
}

function parseGitLabMergeRequestUrl(url: string): ParsedGitLabMergeRequestUrl {
  const parsed = parseHttpsUrl(url);
  const segments = pathSegments(parsed);
  const markerIndex = segments.findIndex(segment => segment === '-');
  // A merge request URL copied from a sub-tab (`/diffs`, `/commits`) carries
  // trailing segments; the provider read below stays the authority on the
  // merge request.
  if (
    markerIndex < 1 ||
    segments[markerIndex + 1] !== 'merge_requests' ||
    markerIndex + 3 > segments.length
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Enter a GitLab URL like https://gitlab.com/group/project/-/merge_requests/123.',
    });
  }

  return {
    origin: parsed.origin,
    projectPath: segments.slice(0, markerIndex).join('/'),
    mrIid: parsePositiveInteger(segments[markerIndex + 2], 'merge request IID'),
  };
}

function parseHttpsUrl(value: string): URL {
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Enter an HTTPS pull request or merge request URL.',
    });
  }
  return parsed;
}

function pathSegments(url: URL): string[] {
  return url.pathname.split('/').filter(segment => segment.length > 0);
}

function parsePositiveInteger(value: string, label: string): number {
  if (!/^\d+$/.test(value)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: `Invalid ${label}.` });
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: `Invalid ${label}.` });
  }
  return parsed;
}

async function fetchPublicGitHubPullRequest(
  parsed: ParsedGitHubPullRequestUrl
): Promise<GitHubPullRequestApi> {
  const url = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pulls/${parsed.prNumber}`;
  const data = await fetchJson(url, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  return GitHubPullRequestApiSchema.parse(data);
}

async function fetchGitHubPullRequest(
  parsed: ParsedGitHubPullRequestUrl,
  token: string,
  egress: GitHubEgressFetch | null
): Promise<GitHubPullRequestFetchResult> {
  const url = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/pulls/${parsed.prNumber}`;
  try {
    const data = await fetchJson(
      url,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
        },
      },
      egress ?? undefined
    );
    return { status: 'ok', pullRequest: GitHubPullRequestApiSchema.parse(data) };
  } catch (error) {
    if (error instanceof ProviderFetchError && (error.status === 403 || error.status === 404)) {
      return { status: 'inaccessible' };
    }
    if (error instanceof GitHubEgressError) {
      return { status: 'egress_refused', message: error.message, error };
    }
    return { status: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

async function fetchPublicGitLabMergeRequest(
  parsed: ParsedGitLabMergeRequestUrl
): Promise<GitLabMergeRequestApi> {
  const url = `https://gitlab.com/api/v4/projects/${encodeURIComponent(parsed.projectPath)}/merge_requests/${parsed.mrIid}`;
  const data = await fetchJson(url, { headers: { Accept: 'application/json' } });
  return GitLabMergeRequestApiSchema.parse(data);
}

async function fetchJson(
  url: string,
  init: RequestInit,
  transport: typeof fetch = fetch
): Promise<unknown> {
  const response = await transport(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.timeout(MANUAL_REVIEW_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new ProviderFetchError(response.status, await response.text());
  }

  return await response.json();
}

function validateOpenGitHubPullRequest(pullRequest: GitHubPullRequestApi): void {
  if (pullRequest.state !== 'open') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Code Reviewer can only start manual jobs for open pull requests.',
    });
  }
  if (pullRequest.draft === true) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Code Reviewer does not run on draft pull requests.',
    });
  }
}

function validateOpenGitLabMergeRequest(mergeRequest: GitLabMergeRequestApi): void {
  if (mergeRequest.state !== 'opened') {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Code Reviewer can only start manual jobs for open merge requests.',
    });
  }
  if (mergeRequest.draft === true || mergeRequest.work_in_progress === true) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Code Reviewer does not run on draft merge requests.',
    });
  }
}

class ProviderFetchError extends Error {
  readonly status: number;

  constructor(status: number, body: string) {
    super(`Provider request failed with ${status}${body ? `: ${body.slice(0, 200)}` : ''}`);
    this.name = 'ProviderFetchError';
    this.status = status;
  }
}
