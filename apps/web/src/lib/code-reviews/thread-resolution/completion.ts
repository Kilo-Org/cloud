/**
 * Completion-time writer for fixed-thread resolution.
 *
 * Called only from the authenticated, winning completion callback. It reloads
 * the live opt-in and integration, then rechecks the open pull/merge request,
 * the exact pinned head, and each thread's unresolved, un-replied, unchanged
 * root before one provider write. No retry and no replay: the first failed or
 * ambiguous write stops the batch.
 */
import { z } from 'zod';
import type { CloudAgentCodeReview, PlatformIntegration } from '@kilocode/db/schema';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import { getOrCreateProjectAccessToken } from '@/lib/integrations/gitlab-service';
import { fetchGitLabUser } from '@/lib/integrations/platforms/gitlab/adapter';
import { fetchGitHubInstallationDetails } from '@/lib/integrations/platforms/github/adapter';
import {
  getGitHubAppBotUserId,
  GitHubAppIdentityError,
} from '@/lib/integrations/platforms/github/app-identity';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import {
  resolveReviewProviderIntegration,
  reviewOwnerScope,
} from '@/lib/code-reviews/provider-integration';
import { ensureGitLabReviewInstance } from '@/lib/code-reviews/platform/gitlab-access';
import type { Owner } from '@/lib/code-reviews/core';
import { manualThreadResolutionRefusal } from './manual-eligibility';
import {
  deriveThreadResolutionManifestNonce,
  parseThreadResolutionManifest,
  type ThreadResolutionEvidence,
} from '@/lib/provider-review/thread-resolution-contract';
import {
  createGitHubThreadResolutionClient,
  readGitHubChangedPaths,
  recheckGitHubCandidate,
  resolveGitHubThread,
  type GitHubThreadResolutionClient,
} from '@/lib/provider-review/github-thread-resolution';
import {
  readGitLabChangedPaths,
  recheckGitLabCandidate,
  resolveGitLabThread,
} from '@/lib/provider-review/gitlab-thread-resolution';
import { GitLabReviewError } from '@/lib/provider-review/gitlab-authorization';
import { THREAD_RESOLUTION_EVENTS } from './events';

const THREAD_RESOLUTION_WRITE_BUDGET_MS = 10_000;

const candidateSchema = z
  .object({
    threadId: z.string().min(1).max(512),
    rootCommentId: z.string().min(1).max(64),
    path: z.string().min(1).max(1024),
    line: z.number().int().positive().nullable(),
    issueExcerpt: z.string().max(240),
    rootUpdatedAt: z.string().min(1).max(64),
    reviewedHeadSha: z.string().min(7).max(64),
  })
  .strict();

const bindingSchema = z
  .object({
    version: z.literal(1),
    platform: z.enum(['github', 'gitlab']),
    ownerType: z.enum(['user', 'org']),
    ownerId: z.string().min(1).max(255),
    integrationId: z.string().uuid(),
    providerRepositoryId: z.string().min(1).max(255),
    repoFullName: z.string().min(1).max(511),
    prNumber: z.number().int().positive(),
    previousHeadSha: z.string().min(7).max(64),
    pinnedHeadSha: z.string().min(7).max(64),
    candidates: z.array(candidateSchema).min(1).max(10),
  })
  .strict();

type ParsedBinding = z.infer<typeof bindingSchema>;

export type ResolveConfirmedThreadsParams = {
  review: CloudAgentCodeReview;
  attemptId: string;
  threadResolution: unknown;
  lastAssistantMessageText: string | undefined;
  /** Full owner with the acting user id, from the callback's terminal-owner resolution. */
  owner: Owner;
  /** Total provider-work budget. Defaults to 10 seconds; tests may shorten it. */
  budgetMs?: number;
  /**
   * Server-side key used to derive the run-scoped manifest nonce embedded in
   * the review prompt. Required when a marker is present so an injected or
   * echoed marker cannot trigger provider writes.
   */
  callbackTokenSecret?: string | null;
};

function logBase(review: CloudAgentCodeReview, attemptId: string) {
  return {
    reviewId: review.id,
    attemptId,
    platform: review.platform,
  };
}

function bindingMatchesReview(binding: ParsedBinding, review: CloudAgentCodeReview): boolean {
  return (
    binding.platform === review.platform &&
    binding.ownerType === (review.owned_by_user_id ? 'user' : 'org') &&
    binding.ownerId === (review.owned_by_user_id ?? review.owned_by_organization_id ?? '') &&
    binding.integrationId === review.platform_integration_id &&
    binding.repoFullName === review.repo_full_name &&
    binding.prNumber === review.pr_number &&
    binding.providerRepositoryId === review.provider_repository_id
  );
}

function isAmbiguousWriteError(error: unknown): boolean {
  if (error instanceof GitLabReviewError) return error.kind === 'retryable';
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status !== 'number' || status === 429 || status >= 500;
}

async function resolveGitHubBatch(params: {
  review: CloudAgentCodeReview;
  attemptId: string;
  binding: ParsedBinding;
  integration: PlatformIntegration;
  manifest: ThreadResolutionEvidence[];
  signal: AbortSignal;
}): Promise<void> {
  const { review, attemptId, binding, integration, manifest, signal } = params;
  const installationId = integration.platform_installation_id;
  const [owner, repo] = review.repo_full_name.split('/');
  if (!installationId || !owner || !repo) {
    logExceptInTest(THREAD_RESOLUTION_EVENTS.integrationUnavailable, {
      ...logBase(review, attemptId),
      reason: 'installation_missing',
    });
    return;
  }

  const appType = (integration.github_app_type || 'standard') as GitHubAppType;
  const purpose = integration.github_connection_role === 'agent_only' ? 'code_review' : 'workflow';
  const repositoryId = Number(binding.providerRepositoryId);
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
    logExceptInTest(THREAD_RESOLUTION_EVENTS.integrationUnavailable, {
      ...logBase(review, attemptId),
      reason: 'repository_id_invalid',
    });
    return;
  }

  let botUserId: string;
  try {
    botUserId = getGitHubAppBotUserId(appType);
  } catch (error) {
    logExceptInTest(THREAD_RESOLUTION_EVENTS.integrationUnavailable, {
      ...logBase(review, attemptId),
      reason: 'app_identity_unverified',
      identityReason: error instanceof GitHubAppIdentityError ? error.reason : 'unknown',
    });
    return;
  }

  const installation = await fetchGitHubInstallationDetails(installationId, appType);
  if (installation.permissions['pull_requests'] !== 'write') {
    logExceptInTest(THREAD_RESOLUTION_EVENTS.integrationUnavailable, {
      ...logBase(review, attemptId),
      reason: 'installation_permission_missing',
    });
    return;
  }

  // One installation token and egress-aware client serve the whole batch; mint
  // it lazily on the first candidate that needs a provider read.
  let clientPromise: Promise<GitHubThreadResolutionClient> | undefined;
  const clientFor = (): Promise<GitHubThreadResolutionClient> => {
    if (!clientPromise) {
      clientPromise = createGitHubThreadResolutionClient({
        installationId,
        appType,
        repositoryId,
        integrationId: integration.id,
        purpose,
      }).catch(error => {
        clientPromise = undefined;
        throw error;
      });
    }
    return clientPromise;
  };

  // Each candidate's evidence is compared from the review head that created it,
  // so a finding that survived an intermediate push can still be checked.
  const changedPathsByHead = new Map<string, Set<string> | null>();
  const changedPathsFor = async (baseSha: string): Promise<Set<string> | null> => {
    if (!changedPathsByHead.has(baseSha)) {
      if (signal.aborted) return null;
      let client: GitHubThreadResolutionClient | null = null;
      try {
        client = await clientFor();
      } catch {
        client = null;
      }
      if (!client) {
        changedPathsByHead.set(baseSha, null);
        return null;
      }
      changedPathsByHead.set(
        baseSha,
        await readGitHubChangedPaths({
          installationId,
          appType,
          repositoryId,
          integrationId: integration.id,
          purpose,
          owner,
          repo,
          baseSha,
          headSha: binding.pinnedHeadSha,
          client,
        })
      );
    }
    return changedPathsByHead.get(baseSha) ?? null;
  };

  const byRootCommentId = new Map(
    binding.candidates.map(candidate => [candidate.rootCommentId, candidate])
  );
  const seen = new Set<string>();
  let resolved = 0;
  let rejected = 0;

  for (const evidence of manifest) {
    if (signal.aborted) return;
    const rootCommentId = String(evidence.commentId);
    if (seen.has(rootCommentId)) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: 'duplicate_candidate',
      });
      continue;
    }
    seen.add(rootCommentId);

    const candidate = byRootCommentId.get(rootCommentId);
    if (!candidate) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: 'not_in_binding',
      });
      continue;
    }

    const candidatePaths = await changedPathsFor(candidate.reviewedHeadSha);
    if (!candidatePaths) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: 'evidence_unverifiable',
      });
      continue;
    }
    if (!candidatePaths.has(candidate.path)) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: 'evidence_path_unchanged',
      });
      continue;
    }

    let recheck;
    try {
      recheck = await recheckGitHubCandidate({
        installationId,
        appType,
        repositoryId,
        integrationId: integration.id,
        purpose,
        owner,
        repo,
        prNumber: review.pr_number,
        pinnedHeadSha: binding.pinnedHeadSha,
        candidate,
        expectedBotUserId: botUserId,
        client: await clientFor(),
      });
    } catch (error) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: 'recheck_failed',
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (!recheck.ok) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: recheck.reason,
      });
      continue;
    }

    if (signal.aborted) return;
    try {
      await resolveGitHubThread({
        installationId,
        appType,
        repositoryId,
        integrationId: integration.id,
        purpose,
        threadId: recheck.threadId,
        client: await clientFor(),
      });
      resolved += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.resolved, {
        ...logBase(review, attemptId),
      });
    } catch (error) {
      const ambiguous = isAmbiguousWriteError(error);
      if (!ambiguous) {
        logExceptInTest(THREAD_RESOLUTION_EVENTS.writeFailed, {
          ...logBase(review, attemptId),
          reason: 'refused',
        });
        return;
      }
      // One bounded reread answers whether the ambiguous write landed. Never
      // retry it: the callback is not replayed and the batch stops here.
      let applied = false;
      try {
        const after = await recheckGitHubCandidate({
          installationId,
          appType,
          repositoryId,
          integrationId: integration.id,
          purpose,
          owner,
          repo,
          prNumber: review.pr_number,
          pinnedHeadSha: binding.pinnedHeadSha,
          candidate,
          expectedBotUserId: botUserId,
          client: await clientFor(),
        });
        applied = !after.ok && after.reason === 'thread_resolved';
      } catch {
        applied = false;
      }
      logExceptInTest(THREAD_RESOLUTION_EVENTS.writeAmbiguous, {
        ...logBase(review, attemptId),
        reason: 'ambiguous',
        applied,
      });
      return;
    }
  }

  logExceptInTest(THREAD_RESOLUTION_EVENTS.result, {
    ...logBase(review, attemptId),
    stage: 'completion',
    resolved,
    rejected,
  });
}

async function resolveGitLabBatch(params: {
  review: CloudAgentCodeReview;
  attemptId: string;
  binding: ParsedBinding;
  integration: PlatformIntegration;
  owner: Owner;
  manifest: ThreadResolutionEvidence[];
  signal: AbortSignal;
}): Promise<void> {
  const { review, attemptId, binding, integration, owner, manifest, signal } = params;
  const projectId = review.platform_project_id;
  if (projectId === null) {
    logExceptInTest(THREAD_RESOLUTION_EVENTS.integrationUnavailable, {
      ...logBase(review, attemptId),
      reason: 'project_id_missing',
    });
    return;
  }

  let instanceUrl: string | null;
  try {
    instanceUrl = await ensureGitLabReviewInstance(integration, review);
  } catch {
    instanceUrl = null;
  }
  if (!instanceUrl) {
    logExceptInTest(THREAD_RESOLUTION_EVENTS.integrationUnavailable, {
      ...logBase(review, attemptId),
      reason: 'instance_unavailable',
    });
    return;
  }

  let accessToken: string;
  try {
    accessToken = await getOrCreateProjectAccessToken(integration, projectId, {
      userId: owner.userId,
      ...(owner.type === 'org' ? { organizationId: owner.id } : {}),
    });
  } catch (error) {
    logExceptInTest(THREAD_RESOLUTION_EVENTS.credentialUnavailable, {
      ...logBase(review, attemptId),
      reason: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  let tokenUserId: number;
  try {
    tokenUserId = (await fetchGitLabUser(accessToken, instanceUrl)).id;
  } catch {
    logExceptInTest(THREAD_RESOLUTION_EVENTS.credentialUnavailable, {
      ...logBase(review, attemptId),
      reason: 'token_user_unreadable',
    });
    return;
  }

  const changedPathsByHead = new Map<string, Set<string> | null>();
  const changedPathsFor = async (baseSha: string): Promise<Set<string> | null> => {
    if (!changedPathsByHead.has(baseSha)) {
      if (signal.aborted) return null;
      changedPathsByHead.set(
        baseSha,
        await readGitLabChangedPaths({
          accessToken,
          instanceUrl,
          projectPath: review.repo_full_name,
          baseSha,
          headSha: binding.pinnedHeadSha,
        })
      );
    }
    return changedPathsByHead.get(baseSha) ?? null;
  };

  const byRootCommentId = new Map(
    binding.candidates.map(candidate => [candidate.rootCommentId, candidate])
  );
  const seen = new Set<string>();
  let resolved = 0;
  let rejected = 0;

  for (const evidence of manifest) {
    if (signal.aborted) return;
    const rootCommentId = String(evidence.commentId);
    if (seen.has(rootCommentId)) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: 'duplicate_candidate',
      });
      continue;
    }
    seen.add(rootCommentId);

    const candidate = byRootCommentId.get(rootCommentId);
    if (!candidate) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: 'not_in_binding',
      });
      continue;
    }

    const candidatePaths = await changedPathsFor(candidate.reviewedHeadSha);
    if (!candidatePaths) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: 'evidence_unverifiable',
      });
      continue;
    }
    if (!candidatePaths.has(candidate.path)) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: 'evidence_path_unchanged',
      });
      continue;
    }

    let recheck;
    try {
      recheck = await recheckGitLabCandidate({
        accessToken,
        instanceUrl,
        projectPath: review.repo_full_name,
        mrIid: review.pr_number,
        pinnedHeadSha: binding.pinnedHeadSha,
        tokenUserId,
        candidate,
      });
    } catch (error) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: 'recheck_failed',
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (!recheck.ok) {
      rejected += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.candidateRejected, {
        ...logBase(review, attemptId),
        reason: recheck.reason,
      });
      continue;
    }

    if (signal.aborted) return;
    try {
      await resolveGitLabThread({
        accessToken,
        instanceUrl,
        projectPath: review.repo_full_name,
        mrIid: review.pr_number,
        threadId: recheck.threadId,
      });
      resolved += 1;
      logExceptInTest(THREAD_RESOLUTION_EVENTS.resolved, {
        ...logBase(review, attemptId),
      });
    } catch (error) {
      const ambiguous = isAmbiguousWriteError(error);
      if (!ambiguous) {
        logExceptInTest(THREAD_RESOLUTION_EVENTS.writeFailed, {
          ...logBase(review, attemptId),
          reason: 'refused',
        });
        return;
      }
      // One bounded reread answers whether the ambiguous write landed. Never
      // retry it: the callback is not replayed and the batch stops here.
      let applied = false;
      try {
        const after = await recheckGitLabCandidate({
          accessToken,
          instanceUrl,
          projectPath: review.repo_full_name,
          mrIid: review.pr_number,
          pinnedHeadSha: binding.pinnedHeadSha,
          tokenUserId,
          candidate,
        });
        applied = !after.ok && after.reason === 'thread_resolved';
      } catch {
        applied = false;
      }
      logExceptInTest(THREAD_RESOLUTION_EVENTS.writeAmbiguous, {
        ...logBase(review, attemptId),
        reason: 'ambiguous',
        applied,
      });
      return;
    }
  }

  logExceptInTest(THREAD_RESOLUTION_EVENTS.result, {
    ...logBase(review, attemptId),
    stage: 'completion',
    resolved,
    rejected,
  });
}

/**
 * Best effort. Never throws into the callback: the review completion is already
 * recorded, and a resolution failure must not change the callback result.
 *
 * One shared deadline covers credential setup, comparisons, rechecks, writes
 * and the ambiguous-write reread. When it expires the callback stops waiting;
 * the in-flight batch sees the abort before its next write and stops.
 */
export async function resolveConfirmedReviewThreads(
  params: ResolveConfirmedThreadsParams
): Promise<void> {
  const budgetMs = params.budgetMs ?? THREAD_RESOLUTION_WRITE_BUDGET_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);

  try {
    await Promise.race([
      runConfirmedReviewThreads(params, controller.signal),
      new Promise<void>(resolve => {
        controller.signal.addEventListener(
          'abort',
          () => {
            logExceptInTest(THREAD_RESOLUTION_EVENTS.result, {
              ...logBase(params.review, params.attemptId),
              stage: 'completion',
              stopped: 'time_budget',
            });
            resolve();
          },
          { once: true }
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function runConfirmedReviewThreads(
  params: ResolveConfirmedThreadsParams,
  signal: AbortSignal
): Promise<void> {
  const {
    review,
    attemptId,
    threadResolution,
    lastAssistantMessageText,
    owner,
    callbackTokenSecret,
  } = params;

  try {
    if (signal.aborted) return;
    // A manual run may resolve threads only when it publishes to GitHub; an
    // automatic review keeps the platform behaviour, including GitLab.
    if (manualThreadResolutionRefusal(review) !== null) return;

    const parsedBinding = bindingSchema.safeParse(threadResolution);
    if (!parsedBinding.success) {
      if (threadResolution !== null && threadResolution !== undefined) {
        logExceptInTest(THREAD_RESOLUTION_EVENTS.bindingInvalid, {
          ...logBase(review, attemptId),
        });
      }
      return;
    }
    const binding = parsedBinding.data;
    if (!bindingMatchesReview(binding, review)) {
      logExceptInTest(THREAD_RESOLUTION_EVENTS.bindingInvalid, {
        ...logBase(review, attemptId),
        reason: 'identity_mismatch',
      });
      return;
    }

    if (signal.aborted) return;
    const agentConfig = await getAgentConfigForOwner(
      reviewOwnerScope(review) ?? { type: owner.type, id: owner.id },
      'code_review',
      review.platform
    );
    const config = agentConfig?.config as { auto_resolve_fixed_threads?: unknown } | undefined;
    if (config?.auto_resolve_fixed_threads !== true) {
      logExceptInTest(THREAD_RESOLUTION_EVENTS.optInOff, {
        ...logBase(review, attemptId),
      });
      return;
    }

    if (signal.aborted) return;
    const scope = reviewOwnerScope(review);
    const integration = scope ? await resolveReviewProviderIntegration(review, scope) : null;
    if (
      !integration ||
      integration.integration_status !== 'active' ||
      integration.auth_invalid_at !== null ||
      integration.suspended_at !== null ||
      integration.github_disconnected_at !== null
    ) {
      logExceptInTest(THREAD_RESOLUTION_EVENTS.integrationUnavailable, {
        ...logBase(review, attemptId),
        reason: 'integration_inactive',
      });
      return;
    }

    if (signal.aborted) return;
    const expectedNonce = callbackTokenSecret
      ? deriveThreadResolutionManifestNonce(review.id, callbackTokenSecret)
      : null;
    const manifestResult = parseThreadResolutionManifest(lastAssistantMessageText, {
      expectedNonce,
    });
    if (manifestResult.status === 'invalid') {
      logExceptInTest(THREAD_RESOLUTION_EVENTS.manifestInvalid, {
        ...logBase(review, attemptId),
        ...(callbackTokenSecret ? {} : { reason: 'nonce_unavailable' }),
      });
      return;
    }
    const manifest = manifestResult.status === 'parsed' ? manifestResult.manifest : null;
    if (!manifest || manifest.resolved.length === 0) {
      return;
    }

    if (binding.platform === 'github') {
      await resolveGitHubBatch({
        review,
        attemptId,
        binding,
        integration,
        manifest: manifest.resolved,
        signal,
      });
      return;
    }

    await resolveGitLabBatch({
      review,
      attemptId,
      binding,
      integration,
      owner,
      manifest: manifest.resolved,
      signal,
    });
  } catch (error) {
    logExceptInTest(THREAD_RESOLUTION_EVENTS.result, {
      ...logBase(review, attemptId),
      stage: 'completion',
      failed: true,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}
