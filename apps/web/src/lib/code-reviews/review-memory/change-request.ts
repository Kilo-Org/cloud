import type { CodeReviewMemoryProposal, PlatformIntegration } from '@kilocode/db/schema';
import type { ReviewMemoryProposalStatus } from '@kilocode/db/schema-types';
import {
  REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY,
  type ReviewMemoryChangeRequestErrorReason,
} from '@kilocode/app-shared/code-review';

import { getAllIntegrationsForOwner } from '@/lib/integrations/db/platform-integrations';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { isPlatformIntegrationActive } from '@/lib/integrations/core/health';
import {
  createGitHubBranch,
  createGitHubPullRequest,
  createOrUpdateGitHubRootTextFile,
  fetchGitHubRepositoryDefaultBranch,
  fetchGitHubPullRequestForHeadBranch,
  fetchGitHubRootTextFileAtRef,
  generateGitHubInstallationToken,
} from '@/lib/integrations/platforms/github/adapter';
import { resolveBuiltInGitHubAppType } from '@kilocode/db/schema-types';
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
import { generateIntegratedReviewGuidanceWithGateway } from './review-md-integration';

const REVIEW_MEMORY_TARGET_FILE_PATH = 'REVIEW.md';
const REVIEW_MEMORY_CHANGE_REQUEST_TITLE = 'docs(review): update REVIEW.md guidance';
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

export async function approveAndOpenReviewMemoryChangeRequest(input: {
  owner: ReviewMemoryOwner;
  proposalId: string;
}): Promise<CodeReviewMemoryProposal> {
  let proposal = await getProposal({ owner: input.owner, proposalId: input.proposalId });
  if (!proposal) {
    throw new ReviewMemoryChangeRequestError('NOT_FOUND', 'proposal_not_found');
  }
  if (proposal.status === 'change_request_opened' && proposal.change_request_url) {
    return proposal;
  }
  if (proposal.status === 'opening_change_request') {
    const recovered = await recoverStaleOpeningChangeRequest(proposal);
    if (!recovered) {
      throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_in_progress');
    }
    proposal = recovered;
  }
  if (!APPROVABLE_STATUSES.has(proposal.status)) {
    console.error('[review-memory] approveAndOpenChangeRequest from an inapplicable status', {
      proposalId: proposal.id,
      status: proposal.status,
    });
    throw new ReviewMemoryChangeRequestError('CONFLICT', 'proposal_not_actionable');
  }

  const integration = await findGitHubIntegrationForProposal(input.owner, proposal);
  assertGitHubPermissions(integration);
  const opening = await markProposalOpeningChangeRequest({ proposalId: proposal.id });
  if (!opening) {
    throw new ReviewMemoryChangeRequestError('CONFLICT', 'change_request_in_progress');
  }

  try {
    const [repoOwner, repo] = proposal.repo_full_name.split('/');
    if (!repoOwner || !repo) {
      throw new Error(`Invalid repository name: ${proposal.repo_full_name}`);
    }
    const appType = resolveBuiltInGitHubAppType(integration.github_app_type);
    if (!integration.platform_installation_id || !appType) {
      throw new Error('GitHub installation id is missing.');
    }

    const branchName = `kilo/review-memory/${proposal.id.slice(0, 8)}`;

    const tokenData = await generateGitHubInstallationToken(
      integration.platform_installation_id,
      appType,
      integration.id,
      'workflow',
      AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS)
    );
    const token = tokenData.token;
    const egress = await gitHubEgressFetchForInstallation(integration.platform_installation_id);
    const existingPullRequest = await fetchGitHubPullRequestForHeadBranch({
      token,
      owner: repoOwner,
      repo,
      headBranch: branchName,
      egress,
    });
    if (existingPullRequest) {
      const resumed = await markProposalChangeRequestOpened({
        proposalId: proposal.id,
        changeRequestUrl: existingPullRequest.url,
      });
      if (!resumed) throw new Error('Failed to mark proposal change request opened.');
      return resumed;
    }
    const defaultBranch = await fetchGitHubRepositoryDefaultBranch({
      token,
      owner: repoOwner,
      repo,
      egress,
    });
    const existingReviewMd = await fetchGitHubRootTextFileAtRef({
      token,
      owner: repoOwner,
      repo,
      path: REVIEW_MEMORY_TARGET_FILE_PATH,
      ref: defaultBranch,
      egress,
    });
    const integrationResult = await generateIntegratedReviewGuidanceWithGateway({
      owner: input.owner,
      platform: 'github',
      repoFullName: proposal.repo_full_name,
      existingReviewMd,
      proposal,
      signal: AbortSignal.timeout(REVIEW_MEMORY_GATEWAY_TIMEOUT_MS),
    });

    if (integrationResult.status === 'already_present') {
      const superseded = await markProposalSuperseded({ proposalId: proposal.id });
      if (!superseded) throw new Error('Failed to mark proposal superseded.');
      return superseded;
    }
    if (!integrationResult.updatedReviewMd) {
      throw new Error('Integration returned no REVIEW.md content.');
    }

    await createGitHubBranch({
      token,
      owner: repoOwner,
      repo,
      branchName,
      baseBranch: defaultBranch,
      egress,
    });
    await createOrUpdateGitHubRootTextFile({
      token,
      owner: repoOwner,
      repo,
      path: REVIEW_MEMORY_TARGET_FILE_PATH,
      branch: branchName,
      message: 'Update REVIEW.md guidance',
      content: integrationResult.updatedReviewMd,
      egress,
    });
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
    return opened;
  } catch (error) {
    const message = redactSensitiveErrorMessage(
      error instanceof Error ? error.message : String(error)
    );
    // Log before collapsing into BAD_REQUEST so failures are diagnosable from the log
    // drain instead of requiring a DB dive (the error is otherwise never surfaced).
    console.error('[review-memory] approveAndOpenChangeRequest failed', {
      proposalId: proposal.id,
      ownerType: input.owner.type,
      repoFullName: proposal.repo_full_name,
      message,
    });
    await markProposalChangeRequestFailed({ proposalId: proposal.id });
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

function redactSensitiveErrorMessage(message: string): string {
  return message.replace(/(?:ghs|ghu|ghp|github_pat)_[A-Za-z0-9_]+/g, '[redacted-token]');
}
