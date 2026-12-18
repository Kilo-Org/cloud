import type { CodeReviewMemoryProposal, PlatformIntegration } from '@kilocode/db/schema';
import {
  ReviewGuidelineSourceRepositoriesSchema,
  type ReviewMemoryPlatform,
  type ReviewMemoryProposalStatus,
} from '@kilocode/db/schema-types';
import {
  REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY,
  type ReviewMemoryChangeRequestErrorReason,
} from '@kilocode/app-shared/code-review';

import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import { getAllIntegrationsForOwner } from '@/lib/integrations/db/platform-integrations';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { isPlatformIntegrationActive } from '@/lib/integrations/core/health';
import {
  compareGitHubCommits,
  createGitHubBranch,
  createGitHubBranchLegacy,
  createGitHubPullRequest,
  createOrUpdateGitHubRootTextFile,
  createOrUpdateGitHubRootTextFileLegacy,
  fetchGitHubBranchHeadSha,
  fetchGitHubPullRequestForHeadBranch,
  type GitHubChangedFile,
  fetchGitHubRepositoryDefaultBranch,
  fetchGitHubRootTextFileWithShaAtRef,
  generateGitHubInstallationToken,
} from '@/lib/integrations/platforms/github/adapter';
import { GitHubContentWriteConflictError } from '@/lib/integrations/platforms/github/content-write-conflict';
import { gitHubEgressFetchForInstallation } from '@/lib/integrations/platforms/github/egress';
import {
  EDITABLE_PROPOSAL_STATUSES,
  getProposal,
  markProposalChangeRequestFailed,
  markProposalChangeRequestOpened,
  markProposalOpeningChangeRequest,
  markProposalSuperseded,
  type ReviewMemoryOwner,
} from './db';
import {
  buildReviewGuidanceDiff,
  matchReviewGuidanceLineEndings,
  type ReviewGuidanceDiff,
} from './preview-diff';
import {
  createReviewMemoryPreviewToken,
  reviewMemoryProposalRevision,
  reviewMdContentSha256,
  validateReviewMemoryPreviewInput,
  type ReviewMemoryPreviewTokenPayload,
} from './preview-token';
import { resolveReviewGuidelines, type ReviewGuidanceWarning } from '../resolve-review-guidelines';
import { generateIntegratedReviewGuidanceWithGateway } from './review-md-integration';
import { logReviewMemoryFunnelEvent, REVIEW_MEMORY_FUNNEL_EVENTS } from './funnel-telemetry';

const REVIEW_MEMORY_TARGET_FILE_PATH = 'REVIEW.md';
const REVIEW_MEMORY_CHANGE_REQUEST_TITLE = 'docs(review): update REVIEW.md guidance';
const REVIEW_MEMORY_CHANGE_REQUEST_COMMIT_MESSAGE = 'Update REVIEW.md guidance';
const REVIEW_MEMORY_CHANGE_REQUEST_MARKER = '<!-- kilo-review-memory-change-request -->';
const OPENING_CHANGE_REQUEST_STALE_MS = 30 * 60 * 1000;
const GITHUB_REQUEST_TIMEOUT_MS = 10_000;
const REVIEW_MEMORY_GATEWAY_TIMEOUT_MS = 120_000;
const APPROVABLE_STATUSES = new Set<ReviewMemoryProposalStatus>(EDITABLE_PROPOSAL_STATUSES);

export class ReviewMemoryChangeRequestError extends Error {
  constructor(
    public readonly code: 'NOT_FOUND' | 'BAD_REQUEST' | 'CONFLICT',
    public readonly reason: ReviewMemoryChangeRequestErrorReason
  ) {
    super(REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY[reason]);
    this.name = 'ReviewMemoryChangeRequestError';
  }
}

export function buildChangeRequestBody(proposal: CodeReviewMemoryProposal): string {
  return `${REVIEW_MEMORY_CHANGE_REQUEST_MARKER}

## Proposal

${proposal.title}

## Rationale

${proposal.rationale}

Kilo analyzed maintainer replies to recent review comments and found repeated feedback that this repository guidance should address. Review and edit the proposed REVIEW.md changes before merging.`;
}

export type ReviewMemoryGuidancePreview = {
  status: 'updated' | 'already_present';
  proposalId: string;
  proposalUpdatedAt: string;
  proposalRevision: string;
  reviewMdEnabled: boolean;
  integrationSummary: string;
  existingReviewMd: string | null;
  updatedReviewMd: string | null;
  baseCommitSha: string;
  reviewMdBlobSha: string | null;
  diff: ReviewGuidanceDiff;
  truncated: boolean;
  effectiveChars: number;
  droppedImports: string[];
  warnings: ReviewGuidanceWarning[];
  previewToken: string | null;
};

export type ReviewMemoryPreviewInput = {
  token: string;
  content: string;
};

function isOnlyApprovedReviewMdChange(files: GitHubChangedFile[]): boolean {
  if (files.length !== 1) return false;
  const file = files[0];
  return (
    file !== undefined &&
    file.filename === REVIEW_MEMORY_TARGET_FILE_PATH &&
    file.previousFilename === null &&
    (file.status === 'added' || file.status === 'modified')
  );
}

function parseRepositoryFullName(repoFullName: string): [string, string] {
  const [repoOwner, repo] = repoFullName.split('/');
  if (!repoOwner || !repo) {
    throw new Error(`Invalid repository name: ${repoFullName}`);
  }
  return [repoOwner, repo];
}

function allowedGuidelineRepositories(config: unknown): string[] {
  const candidate =
    typeof config === 'object' && config !== null
      ? ((config as Record<string, unknown>).review_guideline_source_repositories ?? [])
      : [];
  const parsed = ReviewGuidelineSourceRepositoriesSchema.safeParse(candidate);
  return parsed.success ? parsed.data : [];
}

function isReviewMdEnabledInConfig(config: unknown): boolean {
  return (
    typeof config === 'object' &&
    config !== null &&
    (config as Record<string, unknown>).disable_review_md === false
  );
}

type ReviewMemoryApprovalFailureReason =
  | ReviewMemoryChangeRequestErrorReason
  | 'change_request_failed';

function logApprovalFailure(input: {
  owner: ReviewMemoryOwner;
  proposalId: string;
  platform?: string;
  reason: ReviewMemoryApprovalFailureReason;
}): void {
  console.error('[review-memory] approveAndOpenChangeRequest failed', {
    proposalId: input.proposalId,
    ownerType: input.owner.type,
    ...(input.platform === undefined ? {} : { platform: input.platform }),
    reason: input.reason,
  });
}

function logChangeRequestOpened(input: {
  owner: ReviewMemoryOwner;
  proposal: CodeReviewMemoryProposal;
}): void {
  logReviewMemoryFunnelEvent({
    event: REVIEW_MEMORY_FUNNEL_EVENTS.changeRequestOpened,
    ownerType: input.owner.type,
    platform: input.proposal.platform,
    proposalId: input.proposal.id,
    outcome: input.proposal.status === 'superseded' ? 'superseded' : 'opened',
  });
}

/**
 * Preview the exact guidance a Review Memory proposal would produce: the
 * integrated REVIEW.md diff plus the effective-guidance warnings that live code
 * review prompts will apply. This runs the billed integration model call, so
 * callers rate-limit it and sign the result into a reusable preview token.
 */
export async function previewReviewMemoryGuidance(input: {
  owner: ReviewMemoryOwner;
  platform: ReviewMemoryPlatform;
  proposal: CodeReviewMemoryProposal;
}): Promise<ReviewMemoryGuidancePreview> {
  const integration = await findGitHubIntegrationForProposal(input.owner, input.proposal);
  if (!integration.platform_installation_id) {
    throw new Error('GitHub installation id is missing.');
  }
  const [repoOwner, repo] = parseRepositoryFullName(input.proposal.repo_full_name);
  const tokenData = await generateGitHubInstallationToken(
    integration.platform_installation_id,
    integration.github_app_type ?? 'standard',
    integration.id,
    'workflow',
    AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS)
  );
  const token = tokenData.token;
  const egress = await gitHubEgressFetchForInstallation(integration.platform_installation_id);
  const defaultBranch = await fetchGitHubRepositoryDefaultBranch({
    token,
    owner: repoOwner,
    repo,
    egress,
  });
  const baseCommitSha = await fetchGitHubBranchHeadSha({
    token,
    owner: repoOwner,
    repo,
    branch: defaultBranch,
    egress,
  });
  const currentFile = await fetchGitHubRootTextFileWithShaAtRef({
    token,
    owner: repoOwner,
    repo,
    path: REVIEW_MEMORY_TARGET_FILE_PATH,
    ref: baseCommitSha,
    egress,
  });
  const existingReviewMd = currentFile?.content ?? null;
  const reviewMdBlobSha = currentFile?.sha ?? null;
  const agentConfig = await getAgentConfigForOwner(input.owner, 'code_review', input.platform);
  const reviewMdEnabled = isReviewMdEnabledInConfig(agentConfig?.config);

  const integrationResult = await generateIntegratedReviewGuidanceWithGateway({
    owner: input.owner,
    platform: input.platform,
    repoFullName: input.proposal.repo_full_name,
    existingReviewMd,
    proposal: input.proposal,
    signal: AbortSignal.timeout(REVIEW_MEMORY_GATEWAY_TIMEOUT_MS),
  });
  const normalizedUpdatedReviewMd = integrationResult.updatedReviewMd
    ? matchReviewGuidanceLineEndings(integrationResult.updatedReviewMd, existingReviewMd)
    : null;
  const base = {
    proposalId: input.proposal.id,
    proposalUpdatedAt: input.proposal.updated_at,
    proposalRevision: reviewMemoryProposalRevision(input.proposal),
    reviewMdEnabled,
    integrationSummary: integrationResult.integrationSummary,
    existingReviewMd,
    baseCommitSha,
    reviewMdBlobSha,
  };

  if (
    integrationResult.status === 'already_present' ||
    !normalizedUpdatedReviewMd ||
    (existingReviewMd !== null && normalizedUpdatedReviewMd === existingReviewMd)
  ) {
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: input.proposal.id,
      proposalRevision: reviewMemoryProposalRevision(input.proposal),
      baseCommitSha,
      reviewMdBlobSha,
      contentSha256: reviewMdContentSha256(existingReviewMd ?? ''),
      previewStatus: 'already_present',
    });
    return {
      ...base,
      status: 'already_present',
      updatedReviewMd: null,
      diff: { lines: [], added: 0, removed: 0 },
      truncated: false,
      effectiveChars: 0,
      droppedImports: [],
      warnings: [],
      previewToken,
    };
  }

  const updatedReviewMd = normalizedUpdatedReviewMd;
  const resolved = await resolveReviewGuidelines({
    rawContent: updatedReviewMd,
    platform: input.platform,
    repository: input.proposal.repo_full_name,
    baseRef: baseCommitSha,
    allowedRepositories: allowedGuidelineRepositories(agentConfig?.config),
    githubToken: token,
    githubFetch: egress,
  });
  const previewToken = await createReviewMemoryPreviewToken({
    proposalId: input.proposal.id,
    proposalRevision: reviewMemoryProposalRevision(input.proposal),
    baseCommitSha,
    reviewMdBlobSha,
    contentSha256: reviewMdContentSha256(updatedReviewMd),
    previewStatus: 'updated',
  });

  return {
    ...base,
    status: 'updated',
    updatedReviewMd,
    diff: buildReviewGuidanceDiff(existingReviewMd, updatedReviewMd),
    truncated: resolved.truncated,
    effectiveChars: resolved.effectiveChars,
    droppedImports: resolved.droppedImports,
    warnings: resolved.warnings,
    previewToken,
  };
}

export async function approveAndOpenReviewMemoryChangeRequest(input: {
  owner: ReviewMemoryOwner;
  proposalId: string;
  preview?: ReviewMemoryPreviewInput;
  guidancePreviewEnabled: boolean;
}): Promise<CodeReviewMemoryProposal> {
  let proposal = await getProposal({ owner: input.owner, proposalId: input.proposalId });
  if (!proposal) {
    logApprovalFailure({
      owner: input.owner,
      proposalId: input.proposalId,
      reason: 'proposal_not_found',
    });
    throw new ReviewMemoryChangeRequestError('NOT_FOUND', 'proposal_not_found');
  }
  if (proposal.status === 'change_request_opened' && proposal.change_request_url) {
    return proposal;
  }
  if (proposal.status === 'opening_change_request') {
    const recovered = await recoverStaleOpeningChangeRequest(proposal);
    if (!recovered) {
      logApprovalFailure({
        owner: input.owner,
        proposalId: proposal.id,
        platform: proposal.platform,
        reason: 'change_request_in_progress',
      });
      throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_in_progress');
    }
    proposal = recovered;
  }
  if (!APPROVABLE_STATUSES.has(proposal.status)) {
    logApprovalFailure({
      owner: input.owner,
      proposalId: proposal.id,
      platform: proposal.platform,
      reason: 'proposal_not_actionable',
    });
    throw new ReviewMemoryChangeRequestError('CONFLICT', 'proposal_not_actionable');
  }

  let verifiedPreview: (ReviewMemoryPreviewTokenPayload & { content: string }) | null = null;
  if (input.preview) {
    const verified = await validateReviewMemoryPreviewInput({
      token: input.preview.token,
      proposal,
      previewedContent: input.preview.content,
    });
    if (!verified) {
      logApprovalFailure({
        owner: input.owner,
        proposalId: proposal.id,
        platform: proposal.platform,
        reason: 'preview_invalid',
      });
      throw new ReviewMemoryChangeRequestError('CONFLICT', 'preview_invalid');
    }
    verifiedPreview = { ...verified, content: input.preview.content };
  }

  let integration: PlatformIntegration;
  try {
    integration = await findGitHubIntegrationForProposal(input.owner, proposal);
    assertGitHubPermissions(integration);
  } catch (error) {
    const reason =
      error instanceof ReviewMemoryChangeRequestError ? error.reason : 'change_request_failed';
    logApprovalFailure({
      owner: input.owner,
      proposalId: proposal.id,
      platform: proposal.platform,
      reason,
    });
    if (error instanceof ReviewMemoryChangeRequestError) throw error;
    throw new ReviewMemoryChangeRequestError('BAD_REQUEST', 'change_request_failed');
  }
  const opening = await markProposalOpeningChangeRequest({
    proposalId: proposal.id,
    expectedUpdatedAt: proposal.updated_at,
  });
  if (!opening) {
    logApprovalFailure({
      owner: input.owner,
      proposalId: proposal.id,
      platform: proposal.platform,
      reason: 'change_request_in_progress',
    });
    throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_in_progress');
  }

  try {
    const [repoOwner, repo] = parseRepositoryFullName(proposal.repo_full_name);
    if (!integration.platform_installation_id) {
      throw new Error('GitHub installation id is missing.');
    }

    const branchName = `kilo/review-memory/${proposal.id.slice(0, 8)}`;

    const tokenData = await generateGitHubInstallationToken(
      integration.platform_installation_id,
      integration.github_app_type ?? 'standard',
      integration.id,
      'workflow',
      AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS)
    );
    const token = tokenData.token;
    const egress = await gitHubEgressFetchForInstallation(integration.platform_installation_id);
    if (!input.guidancePreviewEnabled) {
      const existingPullRequest = await fetchGitHubPullRequestForHeadBranch({
        token,
        owner: repoOwner,
        repo,
        headBranch: branchName,
        egress,
      });
      if (existingPullRequest?.state === 'open') {
        const resumed = await markProposalChangeRequestOpened({
          proposalId: proposal.id,
          changeRequestUrl: existingPullRequest.url,
        });
        if (!resumed) throw new Error('Failed to mark proposal change request opened.');
        logChangeRequestOpened({ owner: input.owner, proposal: resumed });
        return resumed;
      }
    }
    const defaultBranch = await fetchGitHubRepositoryDefaultBranch({
      token,
      owner: repoOwner,
      repo,
      egress,
    });
    const currentBaseCommitSha = await fetchGitHubBranchHeadSha({
      token,
      owner: repoOwner,
      repo,
      branch: defaultBranch,
      egress,
    });
    const currentFile = await fetchGitHubRootTextFileWithShaAtRef({
      token,
      owner: repoOwner,
      repo,
      path: REVIEW_MEMORY_TARGET_FILE_PATH,
      ref: currentBaseCommitSha,
      egress,
    });
    const existingReviewMd = currentFile?.content ?? null;
    const currentReviewMdBlobSha = currentFile?.sha ?? null;

    let approvedContent: string;
    let validatedBaseCommitSha: string;
    let expectedBlobSha: string | null;
    if (verifiedPreview) {
      if (currentBaseCommitSha !== verifiedPreview.baseCommitSha) {
        throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_conflict');
      }
      if (currentReviewMdBlobSha !== verifiedPreview.reviewMdBlobSha) {
        throw new ReviewMemoryChangeRequestError('CONFLICT', 'review_md_changed');
      }
      if (verifiedPreview.previewStatus === 'already_present') {
        const superseded = await markProposalSuperseded({ proposalId: proposal.id });
        if (!superseded) throw new Error('Failed to mark proposal superseded.');
        logChangeRequestOpened({ owner: input.owner, proposal: superseded });
        return superseded;
      }
      approvedContent = verifiedPreview.content;
      validatedBaseCommitSha = verifiedPreview.baseCommitSha;
      expectedBlobSha = verifiedPreview.reviewMdBlobSha;
    } else {
      const integrationResult = await generateIntegratedReviewGuidanceWithGateway({
        owner: input.owner,
        platform: 'github',
        repoFullName: proposal.repo_full_name,
        existingReviewMd,
        proposal,
        signal: AbortSignal.timeout(REVIEW_MEMORY_GATEWAY_TIMEOUT_MS),
      });

      const normalizedIntegratedContent = integrationResult.updatedReviewMd
        ? matchReviewGuidanceLineEndings(integrationResult.updatedReviewMd, existingReviewMd)
        : null;
      if (
        integrationResult.status === 'already_present' ||
        (existingReviewMd !== null && normalizedIntegratedContent === existingReviewMd)
      ) {
        const superseded = await markProposalSuperseded({ proposalId: proposal.id });
        if (!superseded) throw new Error('Failed to mark proposal superseded.');
        logChangeRequestOpened({ owner: input.owner, proposal: superseded });
        return superseded;
      }
      if (!normalizedIntegratedContent) {
        throw new Error('Integration returned no REVIEW.md content.');
      }
      approvedContent = normalizedIntegratedContent;
      validatedBaseCommitSha = currentBaseCommitSha;
      expectedBlobSha = currentReviewMdBlobSha;
    }

    if (input.guidancePreviewEnabled) {
      const existingPullRequest = await fetchGitHubPullRequestForHeadBranch({
        token,
        owner: repoOwner,
        repo,
        headBranch: branchName,
        egress,
      });
      if (existingPullRequest?.state === 'open') {
        if (existingPullRequest.baseBranch !== defaultBranch) {
          throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_conflict');
        }
        const prComparison = await compareGitHubCommits({
          token,
          owner: repoOwner,
          repo,
          baseSha: validatedBaseCommitSha,
          headSha: existingPullRequest.headSha,
          egress,
        });
        if (prComparison.status !== 'ahead' || !isOnlyApprovedReviewMdChange(prComparison.files)) {
          throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_conflict');
        }
        const prHeadFile = await fetchGitHubRootTextFileWithShaAtRef({
          token,
          owner: repoOwner,
          repo,
          path: REVIEW_MEMORY_TARGET_FILE_PATH,
          ref: existingPullRequest.headSha,
          egress,
        });
        if (prHeadFile?.content !== approvedContent) {
          throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_conflict');
        }
        const resumed = await markProposalChangeRequestOpened({
          proposalId: proposal.id,
          changeRequestUrl: existingPullRequest.url,
        });
        if (!resumed) throw new Error('Failed to mark proposal change request opened.');
        logChangeRequestOpened({ owner: input.owner, proposal: resumed });
        return resumed;
      }
    }

    if (input.guidancePreviewEnabled) {
      const branch = await createGitHubBranch({
        token,
        owner: repoOwner,
        repo,
        branchName,
        baseSha: validatedBaseCommitSha,
        egress,
      });
      if (!branch.created && branch.branchHeadSha !== validatedBaseCommitSha) {
        const comparison = await compareGitHubCommits({
          token,
          owner: repoOwner,
          repo,
          baseSha: validatedBaseCommitSha,
          headSha: branch.branchHeadSha,
          egress,
        });
        if (comparison.status !== 'ahead' || !isOnlyApprovedReviewMdChange(comparison.files)) {
          throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_conflict');
        }
        const branchFile = await fetchGitHubRootTextFileWithShaAtRef({
          token,
          owner: repoOwner,
          repo,
          path: REVIEW_MEMORY_TARGET_FILE_PATH,
          ref: branch.branchHeadSha,
          egress,
        });
        if (branchFile?.content !== approvedContent) {
          throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_conflict');
        }
      }

      await createOrUpdateGitHubRootTextFile({
        token,
        owner: repoOwner,
        repo,
        path: REVIEW_MEMORY_TARGET_FILE_PATH,
        branch: branchName,
        message: REVIEW_MEMORY_CHANGE_REQUEST_COMMIT_MESSAGE,
        content: approvedContent,
        expectedBlobSha,
        egress,
      });
      const writtenBranchHeadSha = await fetchGitHubBranchHeadSha({
        token,
        owner: repoOwner,
        repo,
        branch: branchName,
        egress,
      });
      const writtenComparison = await compareGitHubCommits({
        token,
        owner: repoOwner,
        repo,
        baseSha: validatedBaseCommitSha,
        headSha: writtenBranchHeadSha,
        egress,
      });
      if (
        writtenComparison.status !== 'ahead' ||
        !isOnlyApprovedReviewMdChange(writtenComparison.files)
      ) {
        throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_conflict');
      }
      const writtenFile = await fetchGitHubRootTextFileWithShaAtRef({
        token,
        owner: repoOwner,
        repo,
        path: REVIEW_MEMORY_TARGET_FILE_PATH,
        ref: writtenBranchHeadSha,
        egress,
      });
      if (writtenFile?.content !== approvedContent) {
        throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_conflict');
      }
    } else {
      await createGitHubBranchLegacy({
        token,
        owner: repoOwner,
        repo,
        branchName,
        baseBranch: defaultBranch,
        egress,
      });
      await createOrUpdateGitHubRootTextFileLegacy({
        token,
        owner: repoOwner,
        repo,
        path: REVIEW_MEMORY_TARGET_FILE_PATH,
        branch: branchName,
        message: REVIEW_MEMORY_CHANGE_REQUEST_COMMIT_MESSAGE,
        content: approvedContent,
        egress,
      });
    }
    const pullRequest = await createGitHubPullRequest({
      token,
      owner: repoOwner,
      repo,
      title: REVIEW_MEMORY_CHANGE_REQUEST_TITLE,
      body: buildChangeRequestBody(proposal),
      headBranch: branchName,
      baseBranch: defaultBranch,
      egress,
    });
    const opened = await markProposalChangeRequestOpened({
      proposalId: proposal.id,
      changeRequestUrl: pullRequest.url,
    });
    if (!opened) throw new Error('Failed to mark proposal change request opened.');
    logChangeRequestOpened({ owner: input.owner, proposal: opened });
    return opened;
  } catch (error) {
    const conflict =
      error instanceof ReviewMemoryChangeRequestError && error.code === 'CONFLICT'
        ? error
        : error instanceof GitHubContentWriteConflictError
          ? new ReviewMemoryChangeRequestError('CONFLICT', 'review_md_changed')
          : null;
    // Log the fixed failure reason before collapsing into BAD_REQUEST so failures are
    // countable from the log drain without exposing raw provider or database details.
    logApprovalFailure({
      owner: input.owner,
      proposalId: proposal.id,
      platform: proposal.platform,
      reason: conflict?.reason ?? 'change_request_failed',
    });
    await markProposalChangeRequestFailed({ proposalId: proposal.id });
    if (conflict) throw conflict;
    throw new ReviewMemoryChangeRequestError('BAD_REQUEST', 'change_request_failed');
  }
}

export function isStaleOpeningChangeRequest(updatedAt: string, now = new Date()): boolean {
  const updatedAtMs = new Date(updatedAt).getTime();
  return (
    Number.isFinite(updatedAtMs) && now.getTime() - updatedAtMs >= OPENING_CHANGE_REQUEST_STALE_MS
  );
}

async function recoverStaleOpeningChangeRequest(
  proposal: CodeReviewMemoryProposal
): Promise<CodeReviewMemoryProposal | null> {
  if (!isStaleOpeningChangeRequest(proposal.updated_at)) return null;
  return await markProposalChangeRequestFailed({ proposalId: proposal.id });
}

async function findGitHubIntegrationForProposal(
  owner: ReviewMemoryOwner,
  proposal: CodeReviewMemoryProposal
): Promise<PlatformIntegration> {
  const integrations = await getAllIntegrationsForOwner(owner);
  const integration = integrations.find(
    integration =>
      integration.platform === PLATFORM.GITHUB &&
      integration.github_connection_role === 'workflow' &&
      isPlatformIntegrationActive(integration) &&
      integration.platform_installation_id &&
      hasRepositoryAccess(integration, proposal.repo_full_name)
  );

  if (!integration) {
    throw new ReviewMemoryChangeRequestError('BAD_REQUEST', 'no_github_integration');
  }
  return integration;
}

function hasRepositoryAccess(integration: PlatformIntegration, repoFullName: string): boolean {
  if (integration.repository_access === 'all') return true;
  return integration.repositories?.some(repo => repo.full_name === repoFullName) ?? false;
}

function assertGitHubPermissions(integration: PlatformIntegration): void {
  const permissions = integration.permissions;
  if (permissions?.contents !== 'write' || permissions.pull_requests !== 'write') {
    throw new ReviewMemoryChangeRequestError('BAD_REQUEST', 'missing_github_app_permissions');
  }
}
