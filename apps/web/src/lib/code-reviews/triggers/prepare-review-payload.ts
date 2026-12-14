import { ensureGitLabReviewInstance } from '@/lib/code-reviews/platform/gitlab-access';
/**
 * Prepare Code Review Payload
 *
 * Extracts all preparation logic (DB lookups, token generation, prompt generation)
 * Returns complete payload ready for cloud agent
 *
 * Supports GitHub, GitLab, and Bitbucket platforms.
 */

import { captureException } from '@sentry/nextjs';
import { GitHubRuntimeAuthorizationError } from '@/lib/integrations/github/runtime-authorization';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import {
  generateGitHubInstallationToken,
  generateGitHubReviewInstallationToken,
  findKiloReviewComment,
  fetchPRInlineComments,
  getPRHeadCommit,
  fetchGitHubRootTextFileAtRef,
  fetchGitHubRepositorySize,
} from '@/lib/integrations/platforms/github/adapter';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { gitHubEgressFetchForInstallation } from '@/lib/integrations/platforms/github/egress';
import type {
  ReviewAgentSelection,
  ReviewAgentsConfig,
} from '@kilocode/worker-utils/review-agents';
import type { RuntimeAgentInput } from '@kilocode/worker-utils/cloud-agent-next-client';
import {
  sandboxAllocationSchema,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import type { GateThreshold } from '@kilocode/app-shared/code-review';
import { enabledSpecialists, isCouncilActive } from '@kilocode/worker-utils/code-review-council';
import { DEFAULT_COUNCIL_AGGREGATION_STRATEGY } from '@kilocode/db/schema-types';
import {
  buildCouncilOrchestratorPrompt,
  buildCouncilRuntimeAgents,
} from '@/lib/code-reviews/prompts/council-prompt';
import {
  findKiloReviewNote,
  fetchMRInlineComments,
  getMRHeadCommit,
  getMRDiffRefs,
  GitLabProjectAccessTokenPermissionError,
  fetchGitLabRootTextFileAtRef,
  fetchGitLabRepositorySize,
} from '@/lib/integrations/platforms/gitlab/adapter';
import { buildGitLabMergeRequestUrl } from '@/lib/integrations/platforms/gitlab/instance-url';
import { getOrCreateProjectAccessToken } from '@/lib/integrations/gitlab-service';
import { isGitLabReconnectRequiredError } from '@/lib/integrations/platforms/gitlab/credential-errors';
import { GitLabReviewCredentialRejectedError } from '../errors';
import type {
  ExistingReviewState,
  InlineComment,
  PreviousReviewStatus,
  GitLabDiffContext,
} from '../prompts/generate-prompt';
import { getIntegrationById } from '@/lib/integrations/db/platform-integrations';
import { findGitHubRepositoryIdForReview } from '@/lib/integrations/github/review-repository-assignments';
import { resolveReviewProviderIntegration } from '../provider-integration';
import {
  getCodeReviewById,
  findPreviousCompletedReview,
  updatePreviousReviewSummary,
  updateRepositoryReviewInstructionsMetadata,
  type PreviousReviewLookupOptions,
} from '../db/code-reviews';
import type { GitLabLegacyReviewIdentity } from '../db/gitlab-review-identity';
import { DEFAULT_CODE_REVIEW_MODEL, DEFAULT_CODE_REVIEW_MODE } from '../core/constants';
import type { Owner } from '../core';
import { generateReviewPrompt } from '../prompts/generate-prompt';
import type { CodeReviewAgentConfig } from '@/lib/agent-config/core/types';
import {
  logExceptInTest,
  errorExceptInTest,
  warnExceptInTest,
} from '@kilocode/web-shared/lib/utils.server';
import type { CodeReviewPlatform } from '../core/schemas';
import { REVIEW_INSTRUCTIONS_FILE } from '../prompts/repository-review-instructions';
import {
  MAX_REVIEW_GUIDELINE_IMPORTS,
  resolveReviewGuidelines,
  unusedRepositoryReviewInstructionsLookup,
  type RepositoryReviewInstructionsLookup,
} from '../resolve-review-guidelines';
import { ReviewGuidelineSourceRepositoriesSchema } from '@kilocode/db/schema-types';
import { getCurrentReviewSummaryForContext } from '../summary/history';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { getGitHubPullRequestCheckoutRef } from '@/lib/integrations/platforms/github/webhook-handlers/pull-request-checkout-ref';
import { getGitLabMergeRequestCheckoutRef } from '@/lib/integrations/platforms/gitlab/webhook-handlers/merge-request-checkout-ref';
import { getManualCodeReviewConfig } from '../manual-config';
import { manualThreadResolutionRefusal } from '../thread-resolution/manual-eligibility';
import { THREAD_RESOLUTION_EVENTS } from '../thread-resolution/events';
import { mintCodeReviewWorkflowToken } from '../workflow-token';
import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type { CodeReviewThreadResolutionBinding } from '@kilocode/db/schema-types';
import { buildThreadResolutionBinding } from '../thread-resolution/binding';

const BitbucketWorkspaceSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/);
const BitbucketRepositorySlugSchema = z.string().regex(/^[A-Za-z0-9_.-]+$/);
const BitbucketHeadShaSchema = z.string().regex(/^[0-9a-f]{40}$/);
const GitHubHeadShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const BitbucketCachedRepositoriesSchema = z.array(
  z
    .object({
      id: z.string().uuid(),
      name: z.string().min(1),
      full_name: z.string().min(3),
      private: z.boolean(),
      default_branch: z.string().min(1).optional(),
    })
    .passthrough()
);

export type PreparePayloadParams = {
  reviewId: string;
  owner: Owner;
  agentConfig: {
    config: CodeReviewAgentConfig | Record<string, unknown>;
    [key: string]: unknown;
  };
  /** Platform type (defaults to 'github' for backward compatibility) */
  platform?: CodeReviewPlatform;
};

export type SessionInput = {
  /** GitHub repo in format "owner/repo" (for GitHub platform) */
  githubRepo?: string;
  /** Full git URL for cloning (for GitLab and other platforms) */
  gitUrl?: string;
  kilocodeOrganizationId?: string;
  prompt: string;
  mode: 'code';
  model: string;
  /** Thinking effort variant name (e.g. "high", "max") — undefined means model default */
  variant?: string;
  upstreamBranch: string;
  /** GitHub installation token (for GitHub platform) */
  githubToken?: string;
  /**
   * The GitHub association that must authorize the session. A review whose provider
   * integration is a shared (`agent_only`) association pins it, because the managed
   * lookup admits a shared installation only for one named association.
   */
  githubIntegrationId?: string;
  /**
   * How the session asks for GitHub authorization. Cloud Agent work is `agent`, which
   * admits a shared (`agent_only`) association; the default `workflow` does not.
   */
  githubAccessPurpose?: 'agent' | 'workflow';
  /**
   * The immutable GitHub repository ID a delegated review is bound to. Session
   * preparation and credential issuance require the matching review repository
   * assignment for this organization and installation.
   */
  githubRepositoryId?: number;
  /** GitHub pull request number the review must publish its summary to. */
  githubPullRequestNumber?: number;
  /** Exact GitHub pull request head commit recorded for the review. */
  githubExpectedHeadSha?: string;
  /** GitHub integration the session must authorize through (delegated reviews). */
  githubIntegrationId?: string;
  githubAccessPurpose?: 'workflow' | 'agent';
  /** GitLab merge request IID the review must publish its summary to. */
  gitlabMergeRequestIid?: number;
  /** Generic git token for authentication (for GitLab and other platforms) */
  gitToken?: string;
  /** Git platform type for correct token/env var handling */
  platform?: 'github' | 'gitlab' | 'bitbucket';
  bitbucketWorkspaceUuid?: string;
  bitbucketWorkspaceSlug?: string;
  bitbucketRepositoryUuid?: string;
  bitbucketRepositorySlug?: string;
  bitbucketIntegrationId?: string;
  bitbucketPullRequestId?: number;
  bitbucketExpectedHeadSha?: string;
  /** Gate threshold — when not 'off', the agent should report gateResult in its callback */
  gateThreshold?: GateThreshold;
  /** Council runs only: one inline sub-agent per specialist, each pinned to its own model. */
  runtimeAgents?: RuntimeAgentInput[];
  /** Session environment variables, e.g. the publication self-check opt-in. */
  envVars?: Record<string, string>;
  /**
   * Organization only: the compute allocation this review runs on. Absent means
   * the dedicated Kilo review container.
   */
  sandboxAllocation?: SandboxAllocation;
};

/**
 * The organization setting this review dispatches with. Personal owners never
 * carry one, even if a stored row somehow names a value.
 */
function savedReviewSandboxAllocation(
  owner: Owner,
  config: Record<string, unknown> | CodeReviewAgentConfig
): SandboxAllocation | undefined {
  if (owner.type !== 'org') return undefined;
  const parsed = sandboxAllocationSchema.safeParse(
    (config as { sandbox_allocation?: unknown }).sandbox_allocation
  );
  return parsed.success ? parsed.data : undefined;
}

/**
 * Review agent selection wire contract shared with the code-review Worker. Defined once
 * in `@kilocode/worker-utils/review-agents` so producer and consumer cannot drift as
 * council mode adds fields. See that module for the forward-plumbing notes.
 */
export type { ReviewAgentSelection, ReviewAgentsConfig };

export type CodeReviewPayload = {
  reviewId: string;
  attemptId?: string;
  authToken: string;
  sessionInput: SessionInput;
  owner: Owner;
  skipBalanceCheck?: boolean;
  /** Cloud-agent session ID from a previous completed review, for session continuation */
  previousCloudAgentSessionId?: string;
  /** Provider-reported repository storage size, formatted for log correlation. */
  repositorySize?: string | null;
  /**
   * Forward-shaped review agent selections. Built for every review (standard = a single
   * `'standard'` agent). Only `agents[0]` is consumed today; the rest is plumbing for
   * council mode. Required on the producer output so no return path can silently omit
   * it; it stays optional on the Worker request and persisted state for rolling-deploy
   * and in-flight compatibility.
   */
  reviewAgents: ReviewAgentsConfig;
  /**
   * The dispatch-time binding the completion callback may resolve fixed threads
   * against: an automatic follow-up, or a manual run that publishes to a GitHub
   * pull request. Absent when the setting is off, the run is Kilo-only or a
   * manual GitLab review, or the provider cannot prove ownership.
   */
  threadResolution?: CodeReviewThreadResolutionBinding;
};

/**
 * Prepare complete payload for code review
 * Does all the heavy lifting: DB queries, token generation, prompt generation
 * Supports GitHub, GitLab, and Bitbucket platforms.
 */
export async function prepareReviewPayload(
  params: PreparePayloadParams
): Promise<CodeReviewPayload> {
  const { reviewId, owner, agentConfig, platform = 'github' } = params;

  logExceptInTest('[prepareReviewPayload] Starting payload preparation', {
    reviewId,
    platform,
    ownerType: owner.type,
    ownerId: owner.id,
  });

  try {
    const review = await getCodeReviewById(reviewId);
    if (!review) {
      throw new Error(`Review ${reviewId} not found`);
    }

    const manualConfig = getManualCodeReviewConfig(review);
    const outputMode = manualConfig?.outputMode ?? 'provider';
    const config = manualConfig?.agentConfig ?? (agentConfig.config as CodeReviewAgentConfig);
    // Compute comes from the persisted owner setting, never from a per-run
    // manual override, and never for a personal owner.
    const sandboxAllocation = savedReviewSandboxAllocation(owner, agentConfig.config);
    const shouldUseReviewMd = outputMode === 'provider' && config.disable_review_md === false;
    const guidelineConfig =
      manualConfig && shouldUseReviewMd && platform === 'github'
        ? (
            await getAgentConfigForOwner(owner, 'code_review', platform).catch(error => {
              warnExceptInTest(
                '[prepareReviewPayload] Guideline allowlist lookup failed; imports disabled',
                {
                  error: getReviewInstructionsFetchErrorMetadata(error),
                }
              );
              return null;
            })
          )?.config
        : agentConfig.config;
    const allowedRepositories = ReviewGuidelineSourceRepositoriesSchema.safeParse(
      guidelineConfig?.review_guideline_source_repositories ?? []
    );
    const guidelineSources = allowedRepositories.success ? allowedRepositories.data : [];

    logExceptInTest('[prepareReviewPayload] Found review in DB', {
      reviewId,
      repoFullName: review.repo_full_name,
      prNumber: review.pr_number,
      platformIntegrationId: review.platform_integration_id,
      outputMode,
      baseRef: review.base_ref,
      headRef: review.head_ref,
    });

    const [user] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, owner.userId))
      .limit(1);

    if (!user) {
      throw new Error(`User ${owner.userId} not found`);
    }

    switch (platform) {
      case PLATFORM.BITBUCKET: {
        if (
          owner.type !== 'org' ||
          review.owned_by_organization_id !== owner.id ||
          review.owned_by_user_id !== null
        ) {
          throw new Error('Bitbucket Code Reviewer requires exact organization ownership');
        }
        if (!review.platform_integration_id) {
          throw new Error('Bitbucket review is missing its platform integration ID');
        }

        const integration = await getIntegrationById(review.platform_integration_id, owner.id);
        if (
          !integration ||
          integration.platform !== BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM ||
          integration.integration_type !== BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE ||
          integration.integration_status !== INTEGRATION_STATUS.ACTIVE ||
          integration.auth_invalid_at !== null ||
          integration.owned_by_organization_id !== owner.id ||
          integration.owned_by_user_id !== null ||
          integration.platform_installation_id !== null
        ) {
          throw new Error(
            'Bitbucket review requires its exact active organization Workspace Access Token integration'
          );
        }

        const workspaceUuid = z.string().uuid().safeParse(integration.platform_account_id);
        const workspaceSlug = BitbucketWorkspaceSlugSchema.safeParse(
          integration.platform_account_login
        );
        if (!workspaceUuid.success || !workspaceSlug.success) {
          throw new Error('Bitbucket integration has invalid typed workspace identity');
        }
        if (
          review.platform !== PLATFORM.BITBUCKET ||
          review.platform_integration_id !== integration.id
        ) {
          throw new Error('Bitbucket review integration identity does not match its integration');
        }

        const cachedRepositories = BitbucketCachedRepositoriesSchema.safeParse(
          integration.repositories
        );
        const selectedRepositoryIds = config.selected_repository_ids ?? [];
        if (config.repository_selection_mode !== 'selected' || !cachedRepositories.success) {
          throw new Error('Bitbucket review repository is not selected from the integration cache');
        }

        const cachedRepository = cachedRepositories.data.find(
          repository => repository.full_name === review.repo_full_name
        );
        const repositoryUuid = z.string().uuid().safeParse(cachedRepository?.id);
        const repositorySegments = cachedRepository?.full_name.split('/') ?? [];
        const repositorySlug = BitbucketRepositorySlugSchema.safeParse(repositorySegments[1]);
        if (
          !cachedRepository ||
          !repositoryUuid.success ||
          !selectedRepositoryIds.includes(repositoryUuid.data) ||
          repositorySegments.length !== 2 ||
          repositorySegments[0] !== workspaceSlug.data ||
          !repositorySlug.success ||
          review.repo_full_name !== cachedRepository.full_name
        ) {
          throw new Error(
            'Bitbucket review repository identity does not match its integration cache'
          );
        }

        const expectedHeadSha = BitbucketHeadShaSchema.safeParse(review.head_sha);
        if (!expectedHeadSha.success || !review.head_ref.trim()) {
          throw new Error('Bitbucket review has invalid source branch or expected head identity');
        }

        const { prompt, version } = await generateReviewPrompt(
          config,
          cachedRepository.full_name,
          review.pr_number,
          {
            platform: PLATFORM.BITBUCKET,
            expectedHeadSha: expectedHeadSha.data,
          }
        );
        const authToken = await mintCodeReviewWorkflowToken(user, owner);
        // Single source for the standard reviewer's model so the session input and the
        // forward-shaped `reviewAgents[0]` can never drift apart.
        const standardModel = config.model_slug || DEFAULT_CODE_REVIEW_MODEL;
        const sessionInput: SessionInput = {
          gitUrl: `https://bitbucket.org/${workspaceSlug.data}/${repositorySlug.data}.git`,
          kilocodeOrganizationId: owner.id,
          prompt,
          mode: DEFAULT_CODE_REVIEW_MODE as 'code',
          model: standardModel,
          variant: config.thinking_effort ?? undefined,
          upstreamBranch: review.head_ref,
          platform: PLATFORM.BITBUCKET,
          bitbucketWorkspaceUuid: workspaceUuid.data,
          bitbucketWorkspaceSlug: workspaceSlug.data,
          bitbucketRepositoryUuid: repositoryUuid.data,
          bitbucketRepositorySlug: repositorySlug.data,
          bitbucketIntegrationId: integration.id,
          bitbucketPullRequestId: review.pr_number,
          bitbucketExpectedHeadSha: expectedHeadSha.data,
          ...(sandboxAllocation ? { sandboxAllocation } : {}),
        };

        // Forward-shaped agent selections, built for every review (see GitHub/GitLab
        // path below). Today this is always a single 'standard' agent mirroring the
        // session's model/effort; council mode will populate one entry per specialist.
        const reviewAgents: ReviewAgentsConfig = {
          reviewType: 'standard',
          agents: [
            {
              role: 'standard',
              model: standardModel,
              thinkingEffort: config.thinking_effort ?? null,
            },
          ],
        };

        logExceptInTest('[prepareReviewPayload] Prepared Bitbucket payload', {
          reviewId,
          version,
          organizationId: owner.id,
          integrationId: integration.id,
          workspaceUuid: workspaceUuid.data,
          repositoryUuid: repositoryUuid.data,
          pullRequestId: review.pr_number,
        });

        return {
          reviewId,
          authToken,
          sessionInput,
          owner,
          repositorySize: null,
          reviewAgents,
        };
      }
      case PLATFORM.GITHUB:
      case PLATFORM.GITLAB:
        break;
      default: {
        const exhaustivePlatform: never = platform;
        throw new Error(`Unknown Code Reviewer platform: ${exhaustivePlatform}`);
      }
    }

    let githubToken: string | undefined;
    let reviewRepositoryId: number | undefined;
    let gitlabToken: string | undefined;
    let gitlabInstanceUrl: string | undefined;
    let gitLabLegacyReview: GitLabLegacyReviewIdentity | undefined;
    let existingReviewState: ExistingReviewState | null = null;
    let summaryObservation: { observed: boolean; body: string | null } | null = null;
    let gitlabContext: GitLabDiffContext | undefined;
    let repositoryReviewInstructionsLookup = unusedRepositoryReviewInstructionsLookup();
    let repositorySize: string | null = null;
    let providerIntegration: PlatformIntegration | null = null;

    if (outputMode === 'provider') {
      requireProviderIntegrationId(review.platform_integration_id, reviewId);
      const integration = await resolveReviewProviderIntegration(review, owner);

      if (!integration) {
        throw new Error(`Provider Code Reviewer job ${reviewId} integration is unavailable`);
      }
      providerIntegration = integration;

      if (platform === 'github' && integration?.platform_installation_id) {
        const installationId = integration.platform_installation_id;
        const appType: GitHubAppType = integration.github_app_type || 'standard';
        // A shared (agent_only) association is delegated for one repository only: the
        // assignment names it by immutable ID. The review row records the ID from the
        // webhook; the integration cache is the fallback. Without the ID the review
        // cannot be delegated, so it fails here instead of asking for a broader grant.
        if (integration.github_connection_role === 'agent_only') {
          reviewRepositoryId = await resolveReviewRepositoryId(
            review,
            integration,
            review.repo_full_name
          );
        }
        // GitHub: Use installation token. Auth failures here (e.g. IP allow list
        // blocking, suspended/uninstalled app) are hard failures: without a token
        // we cannot clone private repos or post review comments. Let the error
        // propagate so the user sees a meaningful failure on the review.
        const tokenData =
          integration.github_connection_role === 'agent_only' && reviewRepositoryId !== undefined
            ? await generateGitHubReviewInstallationToken(
                installationId,
                reviewRepositoryId,
                integration.id,
                appType
              )
            : await generateGitHubInstallationToken(installationId, appType, integration.id);
        const installationToken = tokenData.token;
        githubToken = installationToken;
        // A delegated review stores a token restricted to the reviewed repository, so the
        // server-side guideline import read mints its own installation token. The import
        // may read an approved guideline repository of the same installation, which the
        // session token cannot reach. This token is never stored in the session.
        const guidelineImportToken =
          integration.github_connection_role === 'agent_only' &&
          reviewRepositoryId !== undefined &&
          shouldUseReviewMd &&
          guidelineSources.length > 0
            ? (
                await generateGitHubInstallationToken(
                  installationId,
                  appType,
                  integration.id,
                  'code_review',
                  undefined,
                  reviewRepositoryId
                )
              ).token
            : undefined;
        const egress = await gitHubEgressFetchForInstallation(installationId);
        const [repoOwner, repoName] = review.repo_full_name.split('/');

        try {
          repositorySize = await fetchGitHubRepositorySize({
            token: installationToken,
            owner: repoOwner,
            repo: repoName,
            egress,
          });
          logExceptInTest('[prepareReviewPayload] Repository size lookup complete', {
            platform,
            repoFullName: review.repo_full_name,
            repositorySize,
            repositorySizeKnown: repositorySize !== null,
          });
        } catch (error) {
          warnExceptInTest('[prepareReviewPayload] Repository size lookup failed; continuing', {
            platform,
            repoFullName: review.repo_full_name,
            error: getReviewInstructionsFetchErrorMetadata(error),
          });
        }

        const repositoryReviewInstructionsPromise =
          shouldUseReviewMd && repoOwner && repoName
            ? fetchRepositoryReviewInstructions({
                platform,
                repoFullName: review.repo_full_name,
                baseRef: review.base_ref,
                allowedRepositories: guidelineSources,
                githubToken: installationToken,
                guidelineImportToken,
                githubEgress: egress,
                fetchInstructions: () =>
                  fetchGitHubRootTextFileAtRef({
                    token: installationToken,
                    owner: repoOwner,
                    repo: repoName,
                    path: REVIEW_INSTRUCTIONS_FILE,
                    ref: review.base_ref,
                    egress,
                  }),
              })
            : undefined;

        if (shouldUseReviewMd && (!repoOwner || !repoName)) {
          warnExceptInTest(
            '[prepareReviewPayload] Cannot fetch REVIEW.md for invalid GitHub repo',
            {
              platform,
              repoFullName: review.repo_full_name,
              baseRef: review.base_ref,
            }
          );
        }

        const summaryLookup = findKiloReviewComment(
          installationId,
          repoOwner,
          repoName,
          review.pr_number,
          appType
        );
        try {
          const [summaryComment, inlineComments, headCommitSha, reviewInstructions] =
            await Promise.all([
              summaryLookup,
              fetchPRInlineComments(installationId, repoOwner, repoName, review.pr_number, appType),
              getPRHeadCommit(installationId, repoOwner, repoName, review.pr_number, appType),
              repositoryReviewInstructionsPromise ??
                Promise.resolve(repositoryReviewInstructionsLookup),
            ]);
          repositoryReviewInstructionsLookup = reviewInstructions;

          existingReviewState = buildReviewState(summaryComment, inlineComments, headCommitSha);
          summaryObservation = { observed: true, body: summaryComment?.body ?? null };

          logExceptInTest('[prepareReviewPayload] Built GitHub review state', {
            reviewId,
            hasSummary: !!summaryComment,
            inlineCount: inlineComments.length,
            previousStatus: existingReviewState.previousStatus,
            headCommitSha: headCommitSha.substring(0, 8),
          });
        } catch (stateLookupError) {
          if (repositoryReviewInstructionsPromise) {
            repositoryReviewInstructionsLookup = await repositoryReviewInstructionsPromise;
          }
          // Non-critical - continue without state info
          logExceptInTest('[prepareReviewPayload] Failed to build GitHub review state:', {
            reviewId,
            error: stateLookupError,
          });
        } finally {
          if (summaryObservation === null) {
            summaryObservation = await summaryLookup.then(
              summaryComment => ({ observed: true, body: summaryComment?.body ?? null }),
              () => ({ observed: false, body: null })
            );
          }
        }
      } else if (platform === 'gitlab') {
        // GitLab: Use Project Access Token (PrAT) for all operations
        // PrAT is required for cloning private repos and for the glab CLI.
        // Unlike GitHub, we cannot fall back to no-token for GitLab private repos,
        // so auth errors here are hard failures that must propagate.
        const instanceUrl = await ensureGitLabReviewInstance(integration, review);
        if (!instanceUrl)
          throw new Error('GitLab review instance is unknown or no longer connected');
        gitlabInstanceUrl = instanceUrl;

        logExceptInTest('[prepareReviewPayload] GitLab integration found', {
          integrationId: integration.id,
          instanceUrl,
        });

        const projectId = review.platform_project_id;

        if (!projectId) {
          throw new Error(
            `GitLab code review requires platform_project_id. ` +
              `Review ${reviewId} for ${review.repo_full_name} is missing this field.`
          );
        }
        if (manualConfig === null && review.provider_repository_id === null) {
          gitLabLegacyReview = {
            platformIntegrationId: integration.id,
            platformProjectId: projectId,
            prUrl: buildGitLabMergeRequestUrl(instanceUrl, review.repo_full_name, review.pr_number),
          };
        }

        try {
          gitlabToken = await getOrCreateProjectAccessToken(integration, projectId, {
            userId: owner.userId,
            ...(owner.type === 'org' ? { organizationId: owner.id } : {}),
          });
          logExceptInTest('[prepareReviewPayload] Using PrAT for code review', {
            reviewId,
            repoFullName: review.repo_full_name,
            projectId,
          });
        } catch (pratError) {
          if (isGitLabReconnectRequiredError(pratError)) {
            throw new GitLabReviewCredentialRejectedError(integration.id, review.repo_full_name);
          }
          if (pratError instanceof GitLabProjectAccessTokenPermissionError) {
            throw new Error(
              `Cannot create Project Access Token for GitLab code review. ` +
                `You need Maintainer role or higher on project ${review.repo_full_name}. ` +
                `Error: ${pratError.message}`
            );
          }
          throw new Error(
            `Failed to create Project Access Token for GitLab code review on ${review.repo_full_name}. ` +
              `Error: ${pratError instanceof Error ? pratError.message : String(pratError)}`
          );
        }
        const projectAccessToken = gitlabToken;

        try {
          repositorySize = await fetchGitLabRepositorySize(
            projectAccessToken,
            review.repo_full_name,
            instanceUrl
          );
          logExceptInTest('[prepareReviewPayload] Repository size lookup complete', {
            platform,
            repoFullName: review.repo_full_name,
            repositorySize,
            repositorySizeKnown: repositorySize !== null,
          });
        } catch (error) {
          warnExceptInTest('[prepareReviewPayload] Repository size lookup failed; continuing', {
            platform,
            repoFullName: review.repo_full_name,
            error: getReviewInstructionsFetchErrorMetadata(error),
          });
        }

        const repositoryReviewInstructionsPromise = shouldUseReviewMd
          ? fetchRepositoryReviewInstructions({
              platform,
              repoFullName: review.repo_full_name,
              baseRef: review.base_ref,
              fetchInstructions: () =>
                fetchGitLabRootTextFileAtRef(
                  projectAccessToken,
                  review.repo_full_name,
                  REVIEW_INSTRUCTIONS_FILE,
                  review.base_ref,
                  instanceUrl
                ),
            })
          : undefined;

        const mrIid = review.pr_number;
        const repoPath = review.repo_full_name;
        const summaryLookup = findKiloReviewNote(gitlabToken, repoPath, mrIid, instanceUrl);
        try {
          const [summaryNote, inlineComments, headCommitSha, diffRefs, reviewInstructions] =
            await Promise.all([
              summaryLookup,
              fetchMRInlineComments(gitlabToken, repoPath, mrIid, instanceUrl),
              getMRHeadCommit(gitlabToken, repoPath, mrIid, instanceUrl),
              getMRDiffRefs(gitlabToken, repoPath, mrIid, instanceUrl),
              repositoryReviewInstructionsPromise ??
                Promise.resolve(repositoryReviewInstructionsLookup),
            ]);
          repositoryReviewInstructionsLookup = reviewInstructions;

          const summaryComment = summaryNote
            ? { commentId: summaryNote.noteId, body: summaryNote.body }
            : null;

          const convertedInlineComments = inlineComments.map(c => ({
            id: c.id,
            path: c.path,
            line: c.line,
            body: c.body,
            isOutdated: c.isOutdated,
            authoredByKilo: c.authoredByKilo,
          }));

          existingReviewState = buildReviewState(
            summaryComment,
            convertedInlineComments,
            headCommitSha
          );
          summaryObservation = { observed: true, body: summaryNote?.body ?? null };

          gitlabContext = {
            baseSha: diffRefs.baseSha,
            startSha: diffRefs.startSha,
            headSha: diffRefs.headSha,
          };

          logExceptInTest('[prepareReviewPayload] Built GitLab review state', {
            reviewId,
            hasSummary: !!summaryNote,
            inlineCount: inlineComments.length,
            previousStatus: existingReviewState.previousStatus,
            headCommitSha: headCommitSha.substring(0, 8),
          });
        } catch (stateLookupError) {
          if (repositoryReviewInstructionsPromise) {
            repositoryReviewInstructionsLookup = await repositoryReviewInstructionsPromise;
          }
          // Non-critical - continue without state info
          logExceptInTest('[prepareReviewPayload] Failed to build GitLab review state:', {
            reviewId,
            error: stateLookupError,
          });
        } finally {
          if (summaryObservation === null) {
            summaryObservation = await summaryLookup.then(
              summaryNote => ({ observed: true, body: summaryNote?.body ?? null }),
              () => ({ observed: false, body: null })
            );
          }
        }
      } else {
        throw new Error(
          `Provider Code Reviewer job ${reviewId} has invalid ${platform} integration`
        );
      }
    }

    // 4. Check for previous completed review (incremental review optimization).
    // Keep previousHeadSha for prompt diff context, but disable session continuation
    // for synthetic review refs: sendMessageV2 does not refetch refs/pull/<n>/head
    // or refs/merge-requests/<iid>/head.
    const findPriorReview = (options: PreviousReviewLookupOptions = {}) =>
      findPreviousCompletedReview(
        {
          owner,
          platform,
          repoFullName: review.repo_full_name,
          prNumber: review.pr_number,
          ...(platform === PLATFORM.GITLAB
            ? {
                providerRepositoryId: review.provider_repository_id,
                gitLabInstanceUrl: gitlabInstanceUrl,
                gitLabLegacyReview,
              }
            : {}),
          platformIntegrationId: requireProviderIntegrationId(
            review.platform_integration_id,
            reviewId
          ),
        },
        existingReviewState?.headCommitSha ?? review.head_sha,
        options
      );

    let previousHeadSha: string | null = null;
    let previousCloudAgentSessionId: string | undefined;
    try {
      // A manual run always reviews the full change; only an automatic follow-up
      // continues from the previous review.
      const previousReview = manualConfig === null ? await findPriorReview() : null;
      previousHeadSha = previousReview?.head_sha ?? null;

      if (previousReview?.session_id) {
        switch (platform) {
          case PLATFORM.GITHUB:
            logExceptInTest(
              '[prepareReviewPayload] Disabling GitHub session continuation for pull-ref checkout safety',
              {
                reviewId,
                previousCloudAgentSessionId: previousReview.session_id,
                upstreamBranch: getGitHubPullRequestCheckoutRef(review.pr_number),
              }
            );
            break;
          case PLATFORM.GITLAB:
            // A merge-request ref is a synthetic ref with no tracking branch, so a
            // reused session cannot refresh it. The prompt diffs the previous head
            // against a fresh checkout instead.
            logExceptInTest(
              '[prepareReviewPayload] Disabling GitLab session continuation for merge-request-ref checkout safety',
              {
                reviewId,
                previousCloudAgentSessionId: previousReview.session_id,
                upstreamBranch: getGitLabMergeRequestCheckoutRef(review.pr_number),
              }
            );
            break;
        }
      }

      if (previousHeadSha) {
        logExceptInTest(
          '[prepareReviewPayload] Found previous completed review for incremental mode',
          {
            reviewId,
            previousHeadSha: previousHeadSha.substring(0, 8),
            currentHeadSha: review.head_sha.substring(0, 8),
            previousSessionIdAvailable: !!previousReview?.session_id,
            previousCloudAgentSessionId,
          }
        );
      } else {
        logExceptInTest(
          '[prepareReviewPayload] No previous completed review found, using full review',
          { reviewId }
        );
      }
    } catch (error) {
      // Non-critical - fall back to full review
      logExceptInTest(
        '[prepareReviewPayload] Failed to fetch previous review, falling back to full review:',
        {
          reviewId,
          error,
        }
      );
    }

    // 4b. Bind fixed-thread resolution for an opt-in automatic follow-up, or for
    // a manual review that publishes to GitHub. A Kilo-only or GitLab manual run
    // binds nothing. The binding pins this attempt's head and the prior reviewed
    // head; the completion callback can resolve only a thread from this shortlist.
    let threadResolutionPreviousHeadSha = previousHeadSha;
    let threadResolutionConfig: CodeReviewAgentConfig | null = config;
    if (manualConfig !== null && manualThreadResolutionRefusal(review) === null) {
      // A manual review carries the settings from creation in its prompt. Thread
      // resolution follows the owner's current settings instead, so a repository
      // or branch removed after the review was queued cannot bind.
      const currentConfig = await getAgentConfigForOwner(owner, 'code_review', platform)
        .then(current => current?.config as CodeReviewAgentConfig | undefined)
        .catch(() => undefined);
      if (currentConfig?.auto_resolve_fixed_threads !== true) {
        threadResolutionConfig = null;
        logExceptInTest(THREAD_RESOLUTION_EVENTS.bindingSkipped, {
          reviewId,
          platform,
          reason: currentConfig ? 'setting_off' : 'owner_config_unavailable',
        });
      } else {
        threadResolutionConfig = currentConfig;
        try {
          // This attempt is the review at the current head, so its prior head is
          // the latest completed review at a different head. A prior manual review
          // counts: it can be the one that published the threads.
          threadResolutionPreviousHeadSha =
            (await findPriorReview({ includeManualReviews: true }))?.head_sha ?? null;
        } catch (error) {
          // Non-critical: without a prior head the review resolves nothing.
          threadResolutionPreviousHeadSha = null;
          logExceptInTest(THREAD_RESOLUTION_EVENTS.bindingSkipped, {
            reviewId,
            platform,
            reason: 'prior_head_lookup_failed',
            error,
          });
        }
      }
    }

    const threadResolution =
      providerIntegration && threadResolutionPreviousHeadSha && threadResolutionConfig
        ? await buildThreadResolutionBinding({
            review,
            config: threadResolutionConfig,
            isManualReview: manualConfig !== null,
            previousHeadSha: threadResolutionPreviousHeadSha,
            integration: providerIntegration,
            gitlab:
              platform === PLATFORM.GITLAB && gitlabToken && gitlabInstanceUrl
                ? { accessToken: gitlabToken, instanceUrl: gitlabInstanceUrl }
                : undefined,
          })
        : null;

    await Promise.all([
      updatePreviousReviewSummary(reviewId, {
        body: summaryObservation
          ? summaryObservation.body
          : (existingReviewState?.summaryComment?.body ?? null),
        headSha: existingReviewState?.summaryComment ? previousHeadSha : null,
        observed: summaryObservation?.observed ?? null,
      }),
      updateRepositoryReviewInstructionsMetadata(reviewId, {
        used: repositoryReviewInstructionsLookup.used,
        ref: repositoryReviewInstructionsLookup.ref,
        truncated: repositoryReviewInstructionsLookup.truncated,
        imports: repositoryReviewInstructionsLookup.imports,
      }),
    ]);

    const authToken = await mintCodeReviewWorkflowToken(user, owner);

    // A council run replaces the standard sub-agent sharding policy with a coordinator
    // contract (one sub-agent per specialist, no self-review), so the base prompt must OMIT
    // that policy — otherwise the two sets of sub-agent instructions contradict and a small
    // PR could skip specialists and fail closed. Determined here so the prompt is generated
    // without the policy; reused by the council fork below.
    const councilConfig = config.council;
    const councilActive = review.review_type === 'council' && isCouncilActive(councilConfig);

    const { prompt, version } = await generateReviewPrompt(
      config,
      review.repo_full_name,
      review.pr_number,
      {
        reviewId,
        existingReviewState,
        platform,
        gitlabContext,
        previousHeadSha,
        repositoryReviewInstructions: repositoryReviewInstructionsLookup.content,
        manualInstructions: manualConfig?.instructions ?? null,
        outputMode,
        expectedHeadSha: review.head_sha,
        omitSubAgentGuidance: councilActive,
        threadResolutionCandidates: threadResolution?.candidates ?? null,
      }
    );

    logExceptInTest('[prepareReviewPayload] Generated prompt:', {
      reviewId,
      platform,
      version,
      promptLength: prompt.length,
      hasRepositoryReviewInstructions: repositoryReviewInstructionsLookup.used,
    });

    // Note: cloud-agent automatically sets GH_TOKEN/GITLAB_TOKEN from token parameters
    const variant = config.thinking_effort ?? undefined;
    // Single source for the standard reviewer's model so the session input and the
    // forward-shaped `reviewAgents[0]` can never drift apart.
    const standardModel = config.model_slug || DEFAULT_CODE_REVIEW_MODEL;
    const gateThreshold = config.gate_threshold ?? 'off';
    const githubCheckoutRef = getGitHubPullRequestCheckoutRef(review.pr_number);
    const githubExpectedHeadSha = GitHubHeadShaSchema.safeParse(review.head_sha);
    // GitLab keeps the merge-request ref after the source branch is deleted, so a
    // review still checks out when the branch disappeared before dispatch.
    const gitlabCheckoutRef = getGitLabMergeRequestCheckoutRef(review.pr_number);
    // A shared (`agent_only`) association authorizes this review through the repository
    // assignment the token mint already checked. Session preparation authorizes with
    // `workflow` and no association by default, which refuses a shared association as
    // `no_installation_found`, so the session names the association and asks as `agent`.
    const sharedGitHubDelegation =
      providerIntegration?.github_connection_role === 'agent_only' &&
      reviewRepositoryId !== undefined
        ? {
            githubIntegrationId: providerIntegration.id,
            githubAccessPurpose: 'agent' as const,
            githubRepositoryId: reviewRepositoryId,
          }
        : {};
    const sessionInput: SessionInput =
      outputMode === 'kilo'
        ? {
            gitUrl:
              platform === PLATFORM.GITLAB
                ? `https://gitlab.com/${review.repo_full_name}.git`
                : `https://github.com/${review.repo_full_name}.git`,
            kilocodeOrganizationId: owner.type === 'org' ? owner.id : undefined,
            prompt,
            mode: DEFAULT_CODE_REVIEW_MODE as 'code',
            model: standardModel,
            variant,
            upstreamBranch: review.head_ref,
            ...(sandboxAllocation ? { sandboxAllocation } : {}),
          }
        : platform === 'gitlab'
          ? {
              gitUrl: `${gitlabInstanceUrl || 'https://gitlab.com'}/${review.repo_full_name}.git`,
              gitToken: gitlabToken,
              platform: 'gitlab',
              // Trusted launch metadata: the merge request this review publishes
              // its summary to. Never inferred from the prompt.
              gitlabMergeRequestIid: review.pr_number,
              kilocodeOrganizationId: owner.type === 'org' ? owner.id : undefined,
              prompt,
              mode: DEFAULT_CODE_REVIEW_MODE as 'code',
              model: standardModel,
              variant,
              upstreamBranch: gitlabCheckoutRef,
              ...(gateThreshold !== 'off' ? { gateThreshold } : {}),
              ...(sandboxAllocation ? { sandboxAllocation } : {}),
            }
          : {
              githubRepo: review.repo_full_name,
              githubToken,
              githubPullRequestNumber: review.pr_number,
              ...(githubExpectedHeadSha.success
                ? { githubExpectedHeadSha: githubExpectedHeadSha.data }
                : {}),
              ...(providerIntegration?.github_connection_role === 'agent_only'
                ? {
                    githubIntegrationId: providerIntegration.id,
                    githubAccessPurpose: 'agent' as const,
                  }
                : {}),
              platform: 'github',
              ...sharedGitHubDelegation,
              kilocodeOrganizationId: owner.type === 'org' ? owner.id : undefined,
              prompt,
              mode: DEFAULT_CODE_REVIEW_MODE as 'code',
              model: standardModel,
              variant,
              upstreamBranch: githubCheckoutRef,
              ...(gateThreshold !== 'off' ? { gateThreshold } : {}),
              ...(sandboxAllocation ? { sandboxAllocation } : {}),
            };

    // Council fork: a council run delegates to one sub-agent per specialist (each on its
    // own model) in a single session. We build `reviewAgents` (domain contract) and the
    // cloud-agent-next `runtimeAgents` (execution), and swap the prompt to the coordinator
    // prompt. `councilActive` (computed above, gating `omitSubAgentGuidance`) guarantees the
    // config is enabled with >= the minimum specialists.
    const councilMembers = councilActive && councilConfig ? enabledSpecialists(councilConfig) : [];
    const aggregationStrategy =
      councilConfig?.aggregation_strategy ?? DEFAULT_COUNCIL_AGGREGATION_STRATEGY;

    // Forward-shaped agent selections. Standard = a single 'standard' agent mirroring the
    // session's model/effort; council = one entry per enabled specialist.
    const reviewAgents: ReviewAgentsConfig = councilActive
      ? {
          reviewType: 'council',
          aggregationStrategy,
          agents: councilMembers.map(specialist => ({
            role: specialist.role,
            model: specialist.model_slug ?? standardModel,
            thinkingEffort: specialist.thinking_effort ?? null,
          })),
        }
      : {
          reviewType: 'standard',
          agents: [
            {
              role: 'standard',
              model: standardModel,
              thinkingEffort: config.thinking_effort ?? null,
            },
          ],
        };

    if (councilActive) {
      // The primary agent coordinates; specialists run as inline sub-agents on their own
      // models. Override the prompt and attach runtimeAgents on whichever sessionInput
      // variant was built above.
      sessionInput.prompt = buildCouncilOrchestratorPrompt({
        basePrompt: prompt,
        specialists: councilMembers,
        aggregationStrategy,
      });
      sessionInput.runtimeAgents = buildCouncilRuntimeAgents({
        specialists: councilMembers,
        defaultModel: standardModel,
        defaultVariant: variant,
      });
    }

    if (platform === 'gitlab') {
      logExceptInTest('[prepareReviewPayload] GitLab session input prepared', {
        gitUrl: sessionInput.gitUrl,
        hasGitToken: !!sessionInput.gitToken,
        outputMode,
        upstreamBranch: sessionInput.upstreamBranch,
        model: sessionInput.model,
      });
    } else {
      logExceptInTest('[prepareReviewPayload] GitHub session input prepared', {
        githubRepo: sessionInput.githubRepo,
        gitUrl: sessionInput.gitUrl,
        hasGithubToken: !!sessionInput.githubToken,
        outputMode,
        upstreamBranch: sessionInput.upstreamBranch,
        model: sessionInput.model,
      });
    }

    const payload: CodeReviewPayload = {
      reviewId,
      authToken,
      sessionInput,
      owner,
      previousCloudAgentSessionId,
      repositorySize,
      reviewAgents,
      ...(threadResolution ? { threadResolution } : {}),
    };

    logExceptInTest('[prepareReviewPayload] Prepared payload', {
      reviewId,
      platform,
      owner,
      repositorySize,
      sessionInput: {
        githubRepo: sessionInput.githubRepo,
        gitUrl: sessionInput.gitUrl,
        platform: sessionInput.platform,
        model: sessionInput.model,
        upstreamBranch: sessionInput.upstreamBranch,
        githubToken: sessionInput.githubToken ? '***' : undefined, // Redact token
        gitToken: sessionInput.gitToken ? '***' : undefined, // Redact token
        promptLength: sessionInput.prompt.length,
      },
    });

    return payload;
  } catch (error) {
    if (error instanceof GitLabReviewCredentialRejectedError) {
      // The connection's GitLab credential no longer works. The owner fixes this by
      // reconnecting, so it is an expected customer-side outcome: log it once with
      // its reason and keep it out of Sentry. Every other prepare failure stays
      // reported below.
      logExceptInTest('[prepareReviewPayload] GitLab credential rejected', {
        reviewId,
        platform,
        ownerType: owner.type,
        ownerId: owner.id,
        integrationId: error.integrationId,
        repoFullName: error.repoFullName,
        reason: error.reason,
      });
      throw error;
    }
    errorExceptInTest('[prepareReviewPayload] Error preparing payload:', error);
    captureException(error, {
      tags: {
        operation: 'prepareReviewPayload',
        ...(error instanceof GitHubRuntimeAuthorizationError && {
          githubRuntimeAuthorizationReason: error.reason,
        }),
      },
      extra: {
        reviewId,
        owner,
        platform,
        ...(error instanceof GitHubRuntimeAuthorizationError && {
          githubRuntimeAuthorization: { reason: error.reason, ...error.diagnostics },
        }),
      },
    });
    throw error;
  }
}

/**
 * Every provider call for a review uses that review's platform integration, so
 * resolve it once and treat a missing value as a job error.
 */
function requireProviderIntegrationId(integrationId: string | null, reviewId: string): string {
  if (!integrationId) {
    throw new Error(`Provider Code Reviewer job ${reviewId} is missing its integration`);
  }
  return integrationId;
}

/**
 * The immutable GitHub repository ID a delegated review is bound to. The review
 * row records it from the pull-request webhook; the integration's cached
 * repository list is the fallback for an older row. A delegated review without
 * it cannot be authorized for a shared association, so it fails here instead of
 * asking for a broader token.
 */
async function resolveReviewRepositoryId(
  review: { provider_repository_id: string | null },
  integration: PlatformIntegration,
  repoFullName: string
): Promise<number> {
  const recorded =
    review.provider_repository_id === null ? Number.NaN : Number(review.provider_repository_id);
  if (Number.isSafeInteger(recorded) && recorded > 0) return recorded;
  const resolved = await findGitHubRepositoryIdForReview(integration, repoFullName);
  if (resolved === null) {
    throw new Error(
      `Code Review for ${repoFullName} has no GitHub repository ID; a shared GitHub installation cannot be authorized without one`
    );
  }
  return resolved;
}

async function fetchRepositoryReviewInstructions(params: {
  platform: CodeReviewPlatform;
  repoFullName: string;
  baseRef: string;
  fetchInstructions: () => Promise<string | null>;
  allowedRepositories?: readonly string[];
  githubToken?: string;
  /**
   * Reads imported guideline repositories, which the review token cannot reach when it is
   * restricted to the reviewed repository. Server-side only; never stored in the session.
   */
  guidelineImportToken?: string;
  /** Sends imported guideline reads through the shared egress; absent keeps the direct path. */
  githubEgress?: GitHubEgressFetch | null;
}): Promise<RepositoryReviewInstructionsLookup> {
  try {
    const rawInstructions = await params.fetchInstructions();
    const resolved = await resolveReviewGuidelines({
      rawContent: rawInstructions,
      platform: params.platform,
      repository: params.repoFullName,
      baseRef: params.baseRef,
      allowedRepositories: params.allowedRepositories ?? [],
      githubToken: params.guidelineImportToken ?? params.githubToken,
      ...(params.githubEgress === undefined ? {} : { githubFetch: params.githubEgress }),
    });

    logExceptInTest('[prepareReviewPayload] REVIEW.md lookup complete', {
      platform: params.platform,
      repoFullName: params.repoFullName,
      baseRef: params.baseRef,
      found: resolved.used,
      truncated: resolved.truncated,
      importCount: resolved.imports.length,
    });

    const failedImports = resolved.imports.filter(
      entry => entry.status !== 'imported' && entry.status !== 'dropped_budget'
    );
    if (failedImports.length > 0) {
      warnExceptInTest('[prepareReviewPayload] Review guideline imports not applied', {
        platform: params.platform,
        repoFullName: params.repoFullName,
        baseRef: params.baseRef,
        failedImportCount: failedImports.length,
        failedImports: failedImports
          .slice(0, MAX_REVIEW_GUIDELINE_IMPORTS)
          .map(({ source, sha, status }) => ({ source: source.slice(0, 200), sha, status })),
      });
    }

    return resolved;
  } catch (error) {
    warnExceptInTest('[prepareReviewPayload] REVIEW.md lookup failed; using default guidance', {
      platform: params.platform,
      repoFullName: params.repoFullName,
      baseRef: params.baseRef,
      error: getReviewInstructionsFetchErrorMetadata(error),
    });
    return unusedRepositoryReviewInstructionsLookup();
  }
}

function getReviewInstructionsFetchErrorMetadata(error: unknown): {
  name?: string;
  message?: string;
  status?: number;
} {
  const metadata: { name?: string; message?: string; status?: number } = {};

  if (error instanceof Error) {
    metadata.name = error.name;
    metadata.message = error.message;
  }

  if (typeof error === 'object' && error !== null && 'status' in error) {
    const { status } = error;
    if (typeof status === 'number') {
      metadata.status = status;
    }
  }

  return metadata;
}

/**
 * Build review state from summary comment and inline comments
 * Common logic for both GitHub and GitLab
 */
function buildReviewState(
  summaryComment: { commentId: number; body: string } | null,
  inlineComments: InlineComment[],
  headCommitSha: string
): ExistingReviewState {
  let previousStatus: PreviousReviewStatus = 'no-review';
  if (summaryComment) {
    const currentSummary = getCurrentReviewSummaryForContext(summaryComment.body);
    if (currentSummary.includes('No Issues Found') || currentSummary.includes('No New Issues')) {
      previousStatus = 'no-issues';
    } else if (
      currentSummary.includes('Issues Found') ||
      currentSummary.includes('WARNING') ||
      currentSummary.includes('CRITICAL')
    ) {
      previousStatus = 'issues-found';
    }
  }

  return {
    summaryComment,
    inlineComments,
    previousStatus,
    headCommitSha,
  };
}
