/* eslint-disable drizzle/enforce-delete-with-where */
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray } from 'drizzle-orm';
import { REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY } from '@kilocode/app-shared/code-review';
import {
  agent_configs,
  code_review_memory_proposals,
  kilocode_users,
  platform_integrations,
  type CodeReviewMemoryProposal,
} from '@kilocode/db/schema';

import {
  markProposalChangeRequestFailed,
  markProposalChangeRequestOpened,
  markProposalOpeningChangeRequest,
  markProposalSuperseded,
  updateProposal,
  upsertScopeProposal,
  type ReviewMemoryOwner,
} from './db';
import {
  approveAndOpenReviewMemoryChangeRequest,
  buildChangeRequestBody,
  isStaleOpeningChangeRequest,
  previewReviewMemoryGuidance,
} from './change-request';
import {
  createReviewMemoryPreviewToken,
  reviewMemoryProposalRevision,
  reviewMdContentSha256,
  verifyReviewMemoryPreviewToken,
} from './preview-token';
import { GitHubContentWriteConflictError } from '@/lib/integrations/platforms/github/content-write-conflict';
import { REVIEW_MEMORY_FUNNEL_EVENTS } from './funnel-telemetry';

const mockCreateGitHubBranch = jest.fn();
const mockCreateGitHubBranchLegacy = jest.fn();
const mockCreateGitHubPullRequest = jest.fn();
const mockCreateOrUpdateGitHubRootTextFile = jest.fn();
const mockCreateOrUpdateGitHubRootTextFileLegacy = jest.fn();
const mockCompareGitHubCommits = jest.fn();
const mockFetchGitHubBranchHeadSha = jest.fn();
const mockFetchGitHubPullRequestChangedFiles = jest.fn();
const mockFetchGitHubRepositoryDefaultBranch = jest.fn();
const mockFetchGitHubRootTextFileWithShaAtRef = jest.fn();
const mockFetchGitHubPullRequestForHeadBranch = jest.fn();
const mockGenerateGitHubInstallationToken = jest.fn();
const mockGenerateIntegratedReviewGuidanceWithGateway = jest.fn();
const mockLogReviewMemoryFunnelEvent = jest.fn();
const mockGetAllIntegrationsForOwner = jest.fn();

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  compareGitHubCommits: (...args: unknown[]) => mockCompareGitHubCommits(...args),
  createGitHubBranch: (...args: unknown[]) => mockCreateGitHubBranch(...args),
  createGitHubBranchLegacy: (...args: unknown[]) => mockCreateGitHubBranchLegacy(...args),
  createGitHubPullRequest: (...args: unknown[]) => mockCreateGitHubPullRequest(...args),
  createOrUpdateGitHubRootTextFile: (...args: unknown[]) =>
    mockCreateOrUpdateGitHubRootTextFile(...args),
  createOrUpdateGitHubRootTextFileLegacy: (...args: unknown[]) =>
    mockCreateOrUpdateGitHubRootTextFileLegacy(...args),
  fetchGitHubBranchHeadSha: (...args: unknown[]) => mockFetchGitHubBranchHeadSha(...args),
  fetchGitHubPullRequestChangedFiles: (...args: unknown[]) =>
    mockFetchGitHubPullRequestChangedFiles(...args),
  fetchGitHubRepositoryDefaultBranch: (...args: unknown[]) =>
    mockFetchGitHubRepositoryDefaultBranch(...args),
  fetchGitHubRepositoryDefaultBranchSha: jest.fn(),
  fetchGitHubRootTextFileWithShaAtRef: (...args: unknown[]) =>
    mockFetchGitHubRootTextFileWithShaAtRef(...args),
  fetchGitHubPullRequestForHeadBranch: (...args: unknown[]) =>
    mockFetchGitHubPullRequestForHeadBranch(...args),
  generateGitHubInstallationToken: (...args: unknown[]) =>
    mockGenerateGitHubInstallationToken(...args),
}));

jest.mock('./review-md-integration', () => ({
  generateIntegratedReviewGuidanceWithGateway: (...args: unknown[]) =>
    mockGenerateIntegratedReviewGuidanceWithGateway(...args),
}));

type PlatformIntegrationsModule = {
  getAllIntegrationsForOwner: (...args: unknown[]) => Promise<unknown>;
};

jest.mock('@/lib/integrations/db/platform-integrations', () => {
  const actual = jest.requireActual<PlatformIntegrationsModule>(
    '@/lib/integrations/db/platform-integrations'
  );
  return {
    ...actual,
    getAllIntegrationsForOwner: (...args: unknown[]) => mockGetAllIntegrationsForOwner(...args),
  };
});

jest.mock('./funnel-telemetry', () => {
  const actual = jest.requireActual<Record<string, unknown>>('./funnel-telemetry');
  return {
    ...actual,
    logReviewMemoryFunnelEvent: (...args: unknown[]) => mockLogReviewMemoryFunnelEvent(...args),
  };
});

const integrationIds: string[] = [];

function approveWithGuidancePreview(
  input: Omit<
    Parameters<typeof approveAndOpenReviewMemoryChangeRequest>[0],
    'guidancePreviewEnabled'
  >
) {
  return approveAndOpenReviewMemoryChangeRequest({ guidancePreviewEnabled: true, ...input });
}

describe('review memory change requests', () => {
  beforeEach(() => {
    const actual = jest.requireActual<PlatformIntegrationsModule>(
      '@/lib/integrations/db/platform-integrations'
    );
    mockGetAllIntegrationsForOwner.mockImplementation(actual.getAllIntegrationsForOwner);
  });

  afterEach(async () => {
    jest.resetAllMocks();
    jest.restoreAllMocks();
    await db.delete(code_review_memory_proposals);
    await db.delete(agent_configs);
    await db.delete(kilocode_users);
    if (integrationIds.length > 0) {
      await db
        .delete(platform_integrations)
        .where(inArray(platform_integrations.id, integrationIds.splice(0)));
    }
  });

  it('builds a change-request body with the marker and proposal sections', async () => {
    const proposal = buildProposal({
      id: 'proposal-id',
      title: 'Generated fixtures',
      rationale: 'Maintainers corrected repeated generated fixture comments.',
    });

    expect(buildChangeRequestBody(proposal)).toContain(
      '<!-- kilo-review-memory-change-request -->'
    );
    expect(buildChangeRequestBody(proposal)).toContain('## Proposal');
    expect(buildChangeRequestBody(proposal)).toContain('Generated fixtures');
    expect(buildChangeRequestBody(proposal)).toContain('## Rationale');
  });

  it('applies guarded proposal status transitions', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };

    const openedProposal = await seedProposal(owner, 'acme/opened');
    const opening = await markProposalOpeningChangeRequest({
      proposalId: openedProposal.id,
      expectedUpdatedAt: openedProposal.updated_at,
    });
    expect(opening?.status).toBe('opening_change_request');
    const opened = await markProposalChangeRequestOpened({
      proposalId: openedProposal.id,
      changeRequestUrl: 'https://github.com/acme/opened/pull/1',
    });
    expect(opened).toEqual(
      expect.objectContaining({
        status: 'change_request_opened',
        change_request_url: 'https://github.com/acme/opened/pull/1',
      })
    );

    const failedProposal = await seedProposal(owner, 'acme/failed');
    await markProposalOpeningChangeRequest({
      proposalId: failedProposal.id,
      expectedUpdatedAt: failedProposal.updated_at,
    });
    const failed = await markProposalChangeRequestFailed({ proposalId: failedProposal.id });
    expect(failed?.status).toBe('change_request_failed');

    const supersededProposal = await seedProposal(owner, 'acme/superseded');
    const superseded = await markProposalSuperseded({ proposalId: supersededProposal.id });
    expect(superseded?.status).toBe('superseded');
  });

  it('detects stale opening change-request states', () => {
    const now = new Date('2026-06-01T12:00:00.000Z');

    expect(isStaleOpeningChangeRequest('2026-06-01T11:31:00.000Z', now)).toBe(false);
    expect(isStaleOpeningChangeRequest('2026-06-01T11:30:00.000Z', now)).toBe(true);
    expect(isStaleOpeningChangeRequest('not-a-date', now)).toBe(false);
  });

  it('refuses approval with the shared sentence when the GitHub App lacks write access', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'github',
        github_connection_role: 'workflow',
        integration_type: 'app',
        platform_installation_id: '424242',
        github_app_type: 'standard',
        integration_status: 'active',
        repository_access: 'all',
        permissions: { contents: 'read', metadata: 'read', pull_requests: 'read' },
      })
      .returning();
    integrationIds.push(integration.id);
    const proposal = await seedProposal(owner, 'acme/widgets');

    await expect(approveWithGuidancePreview({ owner, proposalId: proposal.id })).rejects.toEqual(
      expect.objectContaining({
        name: 'ReviewMemoryChangeRequestError',
        code: 'BAD_REQUEST',
        reason: 'missing_github_app_permissions',
        message: REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.missing_github_app_permissions,
      })
    );
    const stored = await db
      .select()
      .from(code_review_memory_proposals)
      .where(eq(code_review_memory_proposals.id, proposal.id));
    expect(stored[0]?.status).toBe('open');
  });

  it('refuses approval of a proposal that is no longer actionable', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    const proposal = await seedProposal(owner, 'acme/widgets');
    await db
      .update(code_review_memory_proposals)
      .set({ status: 'rejected' })
      .where(eq(code_review_memory_proposals.id, proposal.id));

    await expect(approveWithGuidancePreview({ owner, proposalId: proposal.id })).rejects.toEqual(
      expect.objectContaining({
        code: 'CONFLICT',
        reason: 'proposal_not_actionable',
        message: REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.proposal_not_actionable,
      })
    );
  });

  it('reports a missing proposal by reason rather than by a status sentence', async () => {
    const user = await insertTestUser();

    await expect(
      approveWithGuidancePreview({
        owner: { type: 'user', id: user.id },
        proposalId: '00000000-0000-4000-8000-00000000dead',
      })
    ).rejects.toEqual(
      expect.objectContaining({
        code: 'NOT_FOUND',
        reason: 'proposal_not_found',
        message: REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.proposal_not_found,
      })
    );
  });

  it('resumes a retry on an existing change-request pull request', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha })
      .mockResolvedValueOnce({ content: previewedContent, sha: 'head-blob-sha' });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue({
      number: 12,
      url: 'https://github.com/acme/widgets/pull/12',
      state: 'open',
      baseBranch: 'main',
      baseSha: baseCommitSha,
      headSha: 'head-commit-sha',
    });
    mockCompareGitHubCommits.mockResolvedValue({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
      preview: { token: previewToken, content: previewedContent },
    });

    expect(result).toEqual(
      expect.objectContaining({
        status: 'change_request_opened',
        change_request_url: 'https://github.com/acme/widgets/pull/12',
      })
    );
    const stored = await db
      .select()
      .from(code_review_memory_proposals)
      .where(eq(code_review_memory_proposals.id, proposal.id));
    expect(stored[0]?.status).toBe('change_request_opened');
    expect(stored[0]?.change_request_url).toBe('https://github.com/acme/widgets/pull/12');

    expect(mockFetchGitHubPullRequestForHeadBranch).toHaveBeenCalledWith({
      token: 'test-token',
      owner: 'acme',
      repo: 'widgets',
      headBranch: `kilo/review-memory/${proposal.id.slice(0, 8)}`,
      egress: null,
    });
    expect(mockCompareGitHubCommits).toHaveBeenCalledWith({
      token: 'test-token',
      owner: 'acme',
      repo: 'widgets',
      baseSha: baseCommitSha,
      headSha: 'head-commit-sha',
      egress: null,
    });
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledTimes(1);
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledWith({
      event: REVIEW_MEMORY_FUNNEL_EVENTS.changeRequestOpened,
      ownerType: 'user',
      platform: 'github',
      proposalId: proposal.id,
      outcome: 'opened',
    });

    const repeated = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
      preview: { token: previewToken, content: previewedContent },
    });
    expect(repeated.status).toBe('change_request_opened');
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledTimes(1);
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
    expect(mockCreateGitHubPullRequest).not.toHaveBeenCalled();
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).not.toHaveBeenCalled();
  });

  it('releases the proposal when a GitHub call times out', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    mockGenerateGitHubInstallationToken.mockRejectedValue(
      Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      })
    );

    await expect(approveWithGuidancePreview({ owner, proposalId: proposal.id })).rejects.toEqual(
      expect.objectContaining({
        name: 'ReviewMemoryChangeRequestError',
        code: 'BAD_REQUEST',
        reason: 'change_request_failed',
      })
    );

    const stored = await db
      .select()
      .from(code_review_memory_proposals)
      .where(eq(code_review_memory_proposals.id, proposal.id));
    expect(stored[0]?.status).toBe('change_request_failed');
    expect(mockGenerateGitHubInstallationToken).toHaveBeenCalledWith(
      '424242',
      'standard',
      expect.any(String),
      'workflow',
      expect.any(AbortSignal)
    );
  });

  it('opens a change request when no pull request exists yet', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    const writtenHeadSha = 'e'.repeat(40);
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce(writtenHeadSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ content: '# Guide', sha: 'new-blob-sha' });
    mockCompareGitHubCommits.mockResolvedValueOnce({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'added', previousFilename: null }],
    });
    mockGenerateIntegratedReviewGuidanceWithGateway.mockResolvedValue({
      status: 'updated',
      updatedReviewMd: '# Guide',
      integrationSummary: 'ok',
    });
    mockCreateGitHubBranch.mockResolvedValue({ created: true, branchHeadSha: baseCommitSha });
    mockCreateGitHubPullRequest.mockResolvedValue({
      number: 7,
      url: 'https://github.com/acme/widgets/pull/7',
    });

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
    });

    const branchName = `kilo/review-memory/${proposal.id.slice(0, 8)}`;
    expect(result.status).toBe('change_request_opened');
    expect(result.change_request_url).toBe('https://github.com/acme/widgets/pull/7');
    expect(mockCreateGitHubBranch).toHaveBeenCalledWith(
      expect.objectContaining({ branchName, baseSha: baseCommitSha })
    );
    expect(mockCreateGitHubBranchLegacy).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFileLegacy).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: branchName,
        content: '# Guide',
        expectedBlobSha: null,
      })
    );
    expect(mockCreateGitHubPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ headBranch: branchName, baseBranch: 'main' })
    );
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).toHaveBeenCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );

    const stored = await db
      .select()
      .from(code_review_memory_proposals)
      .where(eq(code_review_memory_proposals.id, proposal.id));
    expect(stored[0]?.status).toBe('change_request_opened');
    expect(stored[0]?.change_request_url).toBe('https://github.com/acme/widgets/pull/7');
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledWith({
      event: REVIEW_MEMORY_FUNNEL_EVENTS.changeRequestOpened,
      ownerType: 'user',
      platform: 'github',
      proposalId: proposal.id,
      outcome: 'opened',
    });
  });

  it('previews the integrated diff, warnings, blob SHA and a verifiable token', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const blobSha = 'a'.repeat(40);
    const baseCommitSha = 'c'.repeat(40);
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Old guide',
      sha: blobSha,
    });
    mockGenerateIntegratedReviewGuidanceWithGateway.mockResolvedValue({
      status: 'updated',
      updatedReviewMd: '# Old guide\n- New rule',
      integrationSummary: 'ok',
    });

    const preview = await previewReviewMemoryGuidance({
      owner,
      platform: 'github',
      proposal,
    });

    expect(preview).toMatchObject({
      status: 'updated',
      proposalId: proposal.id,
      proposalUpdatedAt: proposal.updated_at,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      reviewMdEnabled: false,
      existingReviewMd: '# Old guide',
      updatedReviewMd: '# Old guide\n- New rule',
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      truncated: false,
      droppedImports: [],
      warnings: [],
    });
    expect(preview.diff.lines).toEqual([
      { type: 'context', text: '# Old guide' },
      { type: 'add', text: '- New rule' },
    ]);
    expect(preview.previewToken).not.toBeNull();
    const verified = await verifyReviewMemoryPreviewToken(preview.previewToken!);
    expect(verified).toEqual({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256('# Old guide\n- New rule'),
      previewStatus: 'updated',
    });
  });

  it('reuses the previewed content without a second integration model call', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const blobSha = 'a'.repeat(40);
    const baseCommitSha = 'c'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    const writtenHeadSha = 'e'.repeat(40);
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce(writtenHeadSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha })
      .mockResolvedValueOnce({ content: previewedContent, sha: 'new-blob-sha' });
    mockCompareGitHubCommits.mockResolvedValueOnce({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });
    mockCreateGitHubBranch.mockResolvedValue({ created: true, branchHeadSha: baseCommitSha });
    mockCreateGitHubPullRequest.mockResolvedValue({
      number: 8,
      url: 'https://github.com/acme/widgets/pull/8',
    });

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
      preview: { token: previewToken, content: previewedContent },
    });

    expect(result.status).toBe('change_request_opened');
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).not.toHaveBeenCalled();
    expect(mockCreateGitHubBranch).toHaveBeenCalledWith(
      expect.objectContaining({ baseSha: baseCommitSha })
    );
    expect(mockCreateGitHubBranchLegacy).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFileLegacy).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).toHaveBeenCalledWith(
      expect.objectContaining({
        content: previewedContent,
        expectedBlobSha: blobSha,
      })
    );
  });

  it.each([
    ['a tampered token', 'tampered'],
    ['a mismatched previewed content', 'content'],
    ['a stale proposal revision', 'stale'],
  ] as const)('refuses %s before opening a change request', async (_label, scenario) => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const previewedContent = '# Old guide\n- Previewed rule';
    const token = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision:
        scenario === 'stale'
          ? reviewMemoryProposalRevision({ ...proposal, title: 'Other proposal' })
          : reviewMemoryProposalRevision(proposal),
      baseCommitSha: 'c'.repeat(40),
      reviewMdBlobSha: 'a'.repeat(40),
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    const preview = {
      token:
        scenario === 'tampered' ? `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}` : token,
      content: scenario === 'content' ? '# Different guide' : previewedContent,
    };

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview,
      })
    ).rejects.toEqual(
      expect.objectContaining({
        code: 'CONFLICT',
        reason: 'preview_invalid',
      })
    );
    expect(mockGenerateGitHubInstallationToken).not.toHaveBeenCalled();
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).not.toHaveBeenCalled();
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    const stored = await db
      .select()
      .from(code_review_memory_proposals)
      .where(eq(code_review_memory_proposals.id, proposal.id));
    expect(stored[0]?.status).toBe('open');
  });

  it('refuses a previewed change request when REVIEW.md changed on the base branch', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const previewedContent = '# Old guide\n- Previewed rule';
    const baseCommitSha = 'c'.repeat(40);
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: 'a'.repeat(40),
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Concurrent edit',
      sha: 'b'.repeat(40),
    });

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({
        code: 'CONFLICT',
        reason: 'review_md_changed',
      })
    );
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).not.toHaveBeenCalled();
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
    expect(mockCreateGitHubPullRequest).not.toHaveBeenCalled();
    const stored = await db
      .select()
      .from(code_review_memory_proposals)
      .where(eq(code_review_memory_proposals.id, proposal.id));
    expect(stored[0]?.status).toBe('change_request_failed');
  });

  it('refuses a preview when the base commit advanced after the preview', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha: 'c'.repeat(40),
      reviewMdBlobSha: 'a'.repeat(40),
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue('d'.repeat(40));
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Old guide',
      sha: 'a'.repeat(40),
    });

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'CONFLICT', reason: 'change_request_conflict' })
    );
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
  });

  it('branches from the validated base commit and writes with the expected blob SHA', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    const writtenHeadSha = 'e'.repeat(40);
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce(writtenHeadSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha })
      .mockResolvedValueOnce({ content: previewedContent, sha: 'new-blob-sha' });
    mockCompareGitHubCommits.mockResolvedValueOnce({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockCreateGitHubBranch.mockResolvedValue({ created: true, branchHeadSha: baseCommitSha });
    mockCreateGitHubPullRequest.mockResolvedValue({
      number: 8,
      url: 'https://github.com/acme/widgets/pull/8',
    });

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
      preview: { token: previewToken, content: previewedContent },
    });

    expect(result.status).toBe('change_request_opened');
    expect(mockCreateGitHubBranch).toHaveBeenCalledWith(
      expect.objectContaining({
        branchName: `kilo/review-memory/${proposal.id.slice(0, 8)}`,
        baseSha: baseCommitSha,
      })
    );
    expect(mockCreateOrUpdateGitHubRootTextFile).toHaveBeenCalledWith(
      expect.objectContaining({
        content: previewedContent,
        expectedBlobSha: blobSha,
      })
    );
  });

  it('maps a content write conflict to a conflict rejection', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Old guide',
      sha: blobSha,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockCreateGitHubBranch.mockResolvedValue({ created: true, branchHeadSha: baseCommitSha });
    mockCreateOrUpdateGitHubRootTextFile.mockRejectedValue(new GitHubContentWriteConflictError());

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(expect.objectContaining({ code: 'CONFLICT', reason: 'review_md_changed' }));
    expect(mockCreateGitHubPullRequest).not.toHaveBeenCalled();
    const stored = await db
      .select()
      .from(code_review_memory_proposals)
      .where(eq(code_review_memory_proposals.id, proposal.id));
    expect(stored[0]?.status).toBe('change_request_failed');
  });

  it('rejects a reused branch whose REVIEW.md diverged from the approved preview', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha })
      .mockResolvedValueOnce({ content: '# Diverged content', sha: 'b'.repeat(40) });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockCompareGitHubCommits.mockResolvedValue({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });
    mockCreateGitHubBranch.mockResolvedValue({ created: false, branchHeadSha: 'd'.repeat(40) });

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'CONFLICT', reason: 'change_request_conflict' })
    );
    expect(mockCompareGitHubCommits).toHaveBeenCalledWith(
      expect.objectContaining({
        baseSha: baseCommitSha,
        headSha: 'd'.repeat(40),
      })
    );
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
    expect(mockCreateGitHubPullRequest).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an unrelated changed file',
      'ahead',
      [
        { filename: 'REVIEW.md', status: 'modified', previousFilename: null },
        { filename: 'src/app.ts', status: 'modified', previousFilename: null },
      ],
    ],
    [
      'a renamed file into REVIEW.md',
      'ahead',
      [{ filename: 'REVIEW.md', status: 'renamed', previousFilename: 'docs/OLD.md' }],
    ],
    [
      'a diverged branch commit',
      'diverged',
      [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    ],
    ['an empty diff', 'ahead', []],
  ] as const)('rejects a reused branch with %s', async (_label, status, files) => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Old guide',
      sha: blobSha,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockCompareGitHubCommits.mockResolvedValue({ status, files });
    mockCreateGitHubBranch.mockResolvedValue({ created: false, branchHeadSha: 'd'.repeat(40) });

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'CONFLICT', reason: 'change_request_conflict' })
    );
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
    expect(mockCreateGitHubPullRequest).not.toHaveBeenCalled();
  });

  it('rejects an existing pull request with a stale REVIEW.md', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha })
      .mockResolvedValueOnce({ content: '# Stale content', sha: 'stale-blob' });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue({
      number: 12,
      url: 'https://github.com/acme/widgets/pull/12',
      state: 'open',
      baseBranch: 'main',
      baseSha: baseCommitSha,
      headSha: 'head-commit-sha',
    });
    mockCompareGitHubCommits.mockResolvedValue({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'CONFLICT', reason: 'change_request_conflict' })
    );
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
  });

  it('rejects an existing pull request with an unrelated changed file', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Old guide',
      sha: blobSha,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue({
      number: 12,
      url: 'https://github.com/acme/widgets/pull/12',
      state: 'open',
      baseBranch: 'main',
      baseSha: baseCommitSha,
      headSha: 'head-commit-sha',
    });
    mockCompareGitHubCommits.mockResolvedValue({
      status: 'ahead',
      files: [
        { filename: 'REVIEW.md', status: 'modified', previousFilename: null },
        { filename: 'src/app.ts', status: 'modified', previousFilename: null },
      ],
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'CONFLICT', reason: 'change_request_conflict' })
    );
    expect(mockFetchGitHubRootTextFileWithShaAtRef).toHaveBeenCalledTimes(1);
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      '[review-memory] approveAndOpenChangeRequest failed',
      expect.objectContaining({ reason: 'change_request_conflict', proposalId: proposal.id })
    );
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain(previewToken);
    expect(logged).not.toContain(previewedContent);
  });

  it('rejects an existing pull request that renamed another file into REVIEW.md', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Old guide',
      sha: blobSha,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue({
      number: 12,
      url: 'https://github.com/acme/widgets/pull/12',
      state: 'open',
      baseBranch: 'main',
      baseSha: baseCommitSha,
      headSha: 'head-commit-sha',
    });
    mockCompareGitHubCommits.mockResolvedValue({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'renamed', previousFilename: 'docs/OLD.md' }],
    });

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'CONFLICT', reason: 'change_request_conflict' })
    );
    expect(mockFetchGitHubRootTextFileWithShaAtRef).toHaveBeenCalledTimes(1);
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
  });

  it('keeps a signed preview valid across a failed approve attempt', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockRejectedValueOnce(new Error('timeout'));

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'BAD_REQUEST', reason: 'change_request_failed' })
    );
    await db
      .update(code_review_memory_proposals)
      .set({ updated_at: '2026-06-02T00:00:00.000Z' })
      .where(eq(code_review_memory_proposals.id, proposal.id));

    const writtenHeadSha = 'e'.repeat(40);
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce(writtenHeadSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha })
      .mockResolvedValueOnce({ content: previewedContent, sha: 'new-blob-sha' });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockCompareGitHubCommits.mockResolvedValueOnce({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });
    mockCreateGitHubBranch.mockResolvedValue({ created: true, branchHeadSha: baseCommitSha });
    mockCreateGitHubPullRequest.mockResolvedValue({
      number: 21,
      url: 'https://github.com/acme/widgets/pull/21',
    });

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
      preview: { token: previewToken, content: previewedContent },
    });

    expect(result.status).toBe('change_request_opened');
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).not.toHaveBeenCalled();
  });

  it('refuses the opening claim when updated_at changed after the proposal was read', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    const proposal = await seedProposal(owner, 'acme/widgets');
    const staleUpdatedAt = proposal.updated_at;
    await db
      .update(code_review_memory_proposals)
      .set({ status: 'edited', updated_at: '2026-06-02T00:00:00.000Z' })
      .where(eq(code_review_memory_proposals.id, proposal.id));

    await expect(
      markProposalOpeningChangeRequest({
        proposalId: proposal.id,
        expectedUpdatedAt: staleUpdatedAt,
      })
    ).resolves.toBeNull();
    const stored = await db
      .select()
      .from(code_review_memory_proposals)
      .where(eq(code_review_memory_proposals.id, proposal.id));
    expect(stored[0]?.status).toBe('edited');
  });

  it('does not resume a closed pull request for the change-request branch', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    const writtenHeadSha = 'e'.repeat(40);
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce(writtenHeadSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha })
      .mockResolvedValueOnce({ content: previewedContent, sha: 'new-blob-sha' });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue({
      number: 12,
      url: 'https://github.com/acme/widgets/pull/12',
      state: 'closed',
      baseBranch: 'main',
      baseSha: baseCommitSha,
      headSha: 'old-head-sha',
    });
    mockCreateGitHubBranch.mockResolvedValue({ created: true, branchHeadSha: baseCommitSha });
    mockCompareGitHubCommits.mockResolvedValueOnce({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });
    mockCreateGitHubPullRequest.mockResolvedValue({
      number: 13,
      url: 'https://github.com/acme/widgets/pull/13',
    });

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
      preview: { token: previewToken, content: previewedContent },
    });

    expect(result.status).toBe('change_request_opened');
    expect(result.change_request_url).toBe('https://github.com/acme/widgets/pull/13');
    expect(mockFetchGitHubPullRequestChangedFiles).not.toHaveBeenCalled();
    expect(mockCreateGitHubPullRequest).toHaveBeenCalled();
  });

  it('reuses a signed already_present preview without a second model call', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const existingReviewMd = '# Old guide';
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: existingReviewMd,
      sha: blobSha,
    });
    mockGenerateIntegratedReviewGuidanceWithGateway.mockResolvedValue({
      status: 'already_present',
      integrationSummary: 'already present',
    });

    const preview = await previewReviewMemoryGuidance({
      owner,
      platform: 'github',
      proposal,
    });
    expect(preview).toMatchObject({
      status: 'already_present',
      previewToken: expect.any(String),
    });

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
      preview: { token: preview.previewToken!, content: existingReviewMd },
    });

    expect(result.status).toBe('superseded');
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledWith({
      event: REVIEW_MEMORY_FUNNEL_EVENTS.changeRequestOpened,
      ownerType: 'user',
      platform: 'github',
      proposalId: proposal.id,
      outcome: 'superseded',
    });
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).toHaveBeenCalledTimes(1);
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
    expect(mockCreateGitHubPullRequest).not.toHaveBeenCalled();
  });

  it('treats an update identical to the existing REVIEW.md as already_present', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const existingReviewMd = '# Old guide';
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: existingReviewMd,
      sha: blobSha,
    });
    mockGenerateIntegratedReviewGuidanceWithGateway.mockResolvedValue({
      status: 'updated',
      updatedReviewMd: existingReviewMd,
      integrationSummary: 'unchanged',
    });

    const preview = await previewReviewMemoryGuidance({
      owner,
      platform: 'github',
      proposal,
    });

    expect(preview).toMatchObject({
      status: 'already_present',
      previewToken: expect.any(String),
    });
  });

  it('supersedes without a preview when the integration returns identical content', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const existingReviewMd = '# Old guide';
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: existingReviewMd,
      sha: blobSha,
    });
    mockGenerateIntegratedReviewGuidanceWithGateway.mockResolvedValue({
      status: 'updated',
      updatedReviewMd: existingReviewMd,
      integrationSummary: 'unchanged',
    });

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
    });

    expect(result.status).toBe('superseded');
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledWith({
      event: REVIEW_MEMORY_FUNNEL_EVENTS.changeRequestOpened,
      ownerType: 'user',
      platform: 'github',
      proposalId: proposal.id,
      outcome: 'superseded',
    });
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
  });

  it('normalizes line endings on the no-preview approve path', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const writtenHeadSha = 'e'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const existingReviewMd = '# Guide\r\n- Old rule\r\n';
    const updatedReviewMd = '# Guide\r\n- New rule\r\n';
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce(writtenHeadSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: existingReviewMd, sha: blobSha })
      .mockResolvedValueOnce({ content: updatedReviewMd, sha: 'new-blob-sha' });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockGenerateIntegratedReviewGuidanceWithGateway.mockResolvedValue({
      status: 'updated',
      updatedReviewMd: '# Guide\n- New rule\n',
      integrationSummary: 'ok',
    });
    mockCreateGitHubBranch.mockResolvedValue({ created: true, branchHeadSha: baseCommitSha });
    mockCompareGitHubCommits.mockResolvedValue({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });
    mockCreateOrUpdateGitHubRootTextFile.mockResolvedValue(undefined);
    mockCreateGitHubPullRequest.mockResolvedValue({
      number: 24,
      url: 'https://github.com/acme/widgets/pull/24',
    });

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
    });

    expect(result.status).toBe('change_request_opened');
    expect(mockCreateOrUpdateGitHubRootTextFile).toHaveBeenCalledWith(
      expect.objectContaining({ content: updatedReviewMd })
    );
  });

  it('rejects an already_present preview when REVIEW.md changed before approval', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const existingReviewMd = '# Old guide';
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: existingReviewMd,
      sha: blobSha,
    });
    mockGenerateIntegratedReviewGuidanceWithGateway.mockResolvedValue({
      status: 'already_present',
      integrationSummary: 'already present',
    });
    const preview = await previewReviewMemoryGuidance({
      owner,
      platform: 'github',
      proposal,
    });

    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Changed guide',
      sha: 'b'.repeat(40),
    });
    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: preview.previewToken!, content: existingReviewMd },
      })
    ).rejects.toEqual(expect.objectContaining({ code: 'CONFLICT', reason: 'review_md_changed' }));
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).toHaveBeenCalledTimes(1);
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
  });

  it('writes with the blob SHA of an existing empty REVIEW.md', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Guide';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    const writtenHeadSha = 'e'.repeat(40);
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce(writtenHeadSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: '', sha: blobSha })
      .mockResolvedValueOnce({ content: previewedContent, sha: 'new-blob-sha' });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockCreateGitHubBranch.mockResolvedValue({ created: true, branchHeadSha: baseCommitSha });
    mockCompareGitHubCommits.mockResolvedValueOnce({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });
    mockCreateGitHubPullRequest.mockResolvedValue({
      number: 22,
      url: 'https://github.com/acme/widgets/pull/22',
    });

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
      preview: { token: previewToken, content: previewedContent },
    });

    expect(result.status).toBe('change_request_opened');
    expect(mockCreateOrUpdateGitHubRootTextFile).toHaveBeenCalledWith(
      expect.objectContaining({
        content: previewedContent,
        expectedBlobSha: blobSha,
      })
    );
  });

  it('rejects a branch head that gained another file after the REVIEW.md write', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce('e'.repeat(40));
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Old guide',
      sha: blobSha,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockCreateGitHubBranch.mockResolvedValue({ created: true, branchHeadSha: baseCommitSha });
    mockCompareGitHubCommits.mockResolvedValueOnce({
      status: 'ahead',
      files: [
        { filename: 'REVIEW.md', status: 'modified', previousFilename: null },
        { filename: 'src/app.ts', status: 'modified', previousFilename: null },
      ],
    });

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'CONFLICT', reason: 'change_request_conflict' })
    );
    expect(mockCreateGitHubPullRequest).not.toHaveBeenCalled();
    const stored = await db
      .select()
      .from(code_review_memory_proposals)
      .where(eq(code_review_memory_proposals.id, proposal.id));
    expect(stored[0]?.status).toBe('change_request_failed');
  });

  it('rejects an existing pull request whose pinned snapshot from the validated base has another file', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Old guide',
      sha: blobSha,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue({
      number: 12,
      url: 'https://github.com/acme/widgets/pull/12',
      state: 'open',
      baseBranch: 'main',
      baseSha: baseCommitSha,
      headSha: 'head-commit-sha',
    });
    mockCompareGitHubCommits.mockResolvedValue({
      status: 'ahead',
      files: [
        { filename: 'REVIEW.md', status: 'modified', previousFilename: null },
        { filename: 'src/app.ts', status: 'modified', previousFilename: null },
      ],
    });

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'CONFLICT', reason: 'change_request_conflict' })
    );
    expect(mockCompareGitHubCommits).toHaveBeenCalledWith({
      token: 'test-token',
      owner: 'acme',
      repo: 'widgets',
      baseSha: baseCommitSha,
      headSha: 'head-commit-sha',
      egress: null,
    });
    expect(mockFetchGitHubRootTextFileWithShaAtRef).toHaveBeenCalledTimes(1);
    expect(mockLogReviewMemoryFunnelEvent).not.toHaveBeenCalled();
  });

  it('retries after a successful file write and failed PR creation without a second model call', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const writtenHeadSha = 'e'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha,
      reviewMdBlobSha: blobSha,
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce(writtenHeadSha)
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce(writtenHeadSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha })
      .mockResolvedValueOnce({ content: previewedContent, sha: 'branch-blob-sha' })
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha })
      .mockResolvedValueOnce({ content: previewedContent, sha: 'branch-blob-sha' })
      .mockResolvedValueOnce({ content: previewedContent, sha: 'branch-blob-sha' });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockCreateGitHubBranch
      .mockResolvedValueOnce({ created: true, branchHeadSha: baseCommitSha })
      .mockResolvedValueOnce({ created: false, branchHeadSha: writtenHeadSha });
    mockCompareGitHubCommits.mockResolvedValue({
      status: 'ahead',
      files: [{ filename: 'REVIEW.md', status: 'modified', previousFilename: null }],
    });
    mockCreateOrUpdateGitHubRootTextFile.mockResolvedValue(undefined);
    mockCreateGitHubPullRequest
      .mockRejectedValueOnce(new Error('temporary PR failure'))
      .mockResolvedValueOnce({
        number: 23,
        url: 'https://github.com/acme/widgets/pull/23',
      });

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: previewedContent },
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'BAD_REQUEST', reason: 'change_request_failed' })
    );

    const result = await approveWithGuidancePreview({
      owner,
      proposalId: proposal.id,
      preview: { token: previewToken, content: previewedContent },
    });

    expect(result.status).toBe('change_request_opened');
    expect(result.change_request_url).toBe('https://github.com/acme/widgets/pull/23');
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).not.toHaveBeenCalled();
    expect(mockCreateGitHubBranch).toHaveBeenCalledTimes(2);
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledTimes(1);
  });

  it('normalizes updated line endings to the existing REVIEW.md before preview and signing', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const blobSha = 'a'.repeat(40);
    const baseCommitSha = 'c'.repeat(40);
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Guide\r\n- Old rule\r\n',
      sha: blobSha,
    });
    mockGenerateIntegratedReviewGuidanceWithGateway.mockResolvedValue({
      status: 'updated',
      updatedReviewMd: '# Guide\n- New rule\n',
      integrationSummary: 'ok',
    });

    const preview = await previewReviewMemoryGuidance({
      owner,
      platform: 'github',
      proposal,
    });

    expect(preview.updatedReviewMd).toBe('# Guide\r\n- New rule\r\n');
    expect(preview.diff.lines).toEqual([
      { type: 'context', text: '# Guide' },
      { type: 'remove', text: '- Old rule' },
      { type: 'add', text: '- New rule' },
      { type: 'context', text: '' },
    ]);
    const verified = await verifyReviewMemoryPreviewToken(preview.previewToken!);
    expect(verified?.contentSha256).toBe(reviewMdContentSha256('# Guide\r\n- New rule\r\n'));
  });

  it.each([
    ['disabled', true, false],
    ['enabled', false, true],
  ] as const)(
    'reports reviewMdEnabled when Use REVIEW.md is %s',
    async (_label, disableReviewMd, expected) => {
      const user = await insertTestUser();
      const owner = { type: 'user' as const, id: user.id };
      await insertWorkflowIntegration(user.id);
      await db.insert(agent_configs).values({
        owned_by_user_id: user.id,
        agent_type: 'code_review',
        platform: 'github',
        config: { review_memory_enabled: true, disable_review_md: disableReviewMd },
        created_by: user.id,
      });
      const proposal = await seedProposal(owner, 'acme/widgets');
      const blobSha = 'a'.repeat(40);
      const baseCommitSha = 'c'.repeat(40);
      mockGenerateGitHubInstallationToken.mockResolvedValue({
        token: 'test-token',
        expires_at: null,
      });
      mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
      mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
      mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
        content: '# Old guide',
        sha: blobSha,
      });
      mockGenerateIntegratedReviewGuidanceWithGateway.mockResolvedValue({
        status: 'updated',
        updatedReviewMd: '# Old guide\n- New rule',
        integrationSummary: 'ok',
      });

      const preview = await previewReviewMemoryGuidance({
        owner,
        platform: 'github',
        proposal,
      });

      expect(preview.reviewMdEnabled).toBe(expected);
      expect(preview.updatedReviewMd).toBe('# Old guide\n- New rule');
      expect(preview.diff.lines.length).toBeGreaterThan(0);
    }
  );

  it('logs a fixed preview_invalid reason without content or token', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const previewedContent = '# Old guide\n- Previewed rule';
    const previewToken = await createReviewMemoryPreviewToken({
      proposalId: proposal.id,
      proposalRevision: reviewMemoryProposalRevision(proposal),
      baseCommitSha: 'c'.repeat(40),
      reviewMdBlobSha: 'a'.repeat(40),
      contentSha256: reviewMdContentSha256(previewedContent),
      previewStatus: 'updated',
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      approveWithGuidancePreview({
        owner,
        proposalId: proposal.id,
        preview: { token: previewToken, content: '# Different content' },
      })
    ).rejects.toEqual(expect.objectContaining({ code: 'CONFLICT', reason: 'preview_invalid' }));

    expect(errorSpy).toHaveBeenCalledWith(
      '[review-memory] approveAndOpenChangeRequest failed',
      expect.objectContaining({ reason: 'preview_invalid', proposalId: proposal.id })
    );
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain(previewToken);
    expect(logged).not.toContain(previewedContent);
  });

  it('recovers an open pull request before calling the model when preview is disabled', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue({
      number: 12,
      url: 'https://github.com/acme/widgets/pull/12',
      state: 'open',
      baseBranch: 'main',
      baseSha: 'base-sha',
      headSha: 'head-sha',
    });

    const result = await approveAndOpenReviewMemoryChangeRequest({
      owner,
      proposalId: proposal.id,
      guidancePreviewEnabled: false,
    });

    expect(result.status).toBe('change_request_opened');
    expect(result.change_request_url).toBe('https://github.com/acme/widgets/pull/12');
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).not.toHaveBeenCalled();
    expect(mockFetchGitHubRepositoryDefaultBranch).not.toHaveBeenCalled();
    expect(mockFetchGitHubRootTextFileWithShaAtRef).not.toHaveBeenCalled();
    expect(mockCompareGitHubCommits).not.toHaveBeenCalled();
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(mockCreateGitHubBranchLegacy).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFileLegacy).not.toHaveBeenCalled();
  });

  it('opens a change request with the legacy flow when preview is disabled', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const updatedReviewMd = '# Old guide\n- New rule';
    const branchName = `kilo/review-memory/${proposal.id.slice(0, 8)}`;
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Old guide',
      sha: blobSha,
    });
    mockGenerateIntegratedReviewGuidanceWithGateway.mockResolvedValue({
      status: 'updated',
      updatedReviewMd,
      integrationSummary: 'ok',
    });
    mockCreateGitHubBranchLegacy.mockResolvedValue(undefined);
    mockCreateOrUpdateGitHubRootTextFileLegacy.mockResolvedValue(undefined);
    mockCreateGitHubPullRequest.mockResolvedValue({
      number: 31,
      url: 'https://github.com/acme/widgets/pull/31',
    });

    const result = await approveAndOpenReviewMemoryChangeRequest({
      owner,
      proposalId: proposal.id,
      guidancePreviewEnabled: false,
    });

    expect(result.status).toBe('change_request_opened');
    expect(result.change_request_url).toBe('https://github.com/acme/widgets/pull/31');
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).toHaveBeenCalledTimes(1);
    expect(mockCreateGitHubBranchLegacy).toHaveBeenCalledWith(
      expect.objectContaining({ branchName, baseBranch: 'main' })
    );
    expect(mockCreateOrUpdateGitHubRootTextFileLegacy).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: branchName,
        message: 'Update REVIEW.md guidance',
        content: updatedReviewMd,
      })
    );
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
    expect(mockCompareGitHubCommits).not.toHaveBeenCalled();
  });

  it('logs the fixed reason and returns a fixed error without raw integration lookup errors or repository names', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    const proposal = await seedProposal(owner, 'acme/widgets');
    const lookupError = new Error(`failed query parameters: ${owner.id} acme/widgets`);
    mockGetAllIntegrationsForOwner.mockRejectedValueOnce(lookupError);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(approveWithGuidancePreview({ owner, proposalId: proposal.id })).rejects.toEqual(
      expect.objectContaining({
        name: 'ReviewMemoryChangeRequestError',
        code: 'BAD_REQUEST',
        reason: 'change_request_failed',
        message: REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.change_request_failed,
      })
    );

    expect(mockGetAllIntegrationsForOwner).toHaveBeenCalledWith(owner);
    expect(errorSpy).toHaveBeenCalledWith('[review-memory] approveAndOpenChangeRequest failed', {
      proposalId: proposal.id,
      ownerType: 'user',
      platform: 'github',
      reason: 'change_request_failed',
    });
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain(owner.id);
    expect(logged).not.toContain('acme/widgets');
  });

  it('retries a flag-off approval on the legacy path after an unrelated default-branch advance and failed PR creation', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const advancedBaseCommitSha = 'd'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const firstContent = '# Old guide\n- Prior rule';
    const secondContent = '# Old guide\n- Fresh retry rule';
    const branchName = `kilo/review-memory/${proposal.id.slice(0, 8)}`;
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha
      .mockResolvedValueOnce(baseCommitSha)
      .mockResolvedValueOnce(advancedBaseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha })
      .mockResolvedValueOnce({ content: '# Old guide', sha: blobSha });
    mockGenerateIntegratedReviewGuidanceWithGateway
      .mockResolvedValueOnce({
        status: 'updated',
        updatedReviewMd: firstContent,
        integrationSummary: 'ok',
      })
      .mockResolvedValueOnce({
        status: 'updated',
        updatedReviewMd: secondContent,
        integrationSummary: 'ok',
      });
    mockCreateGitHubBranchLegacy.mockResolvedValue(undefined);
    mockCreateOrUpdateGitHubRootTextFileLegacy.mockResolvedValue(undefined);
    mockCreateGitHubPullRequest
      .mockRejectedValueOnce(new Error('temporary PR failure'))
      .mockResolvedValueOnce({
        number: 41,
        url: 'https://github.com/acme/widgets/pull/41',
      });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      approveAndOpenReviewMemoryChangeRequest({
        owner,
        proposalId: proposal.id,
        guidancePreviewEnabled: false,
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'BAD_REQUEST', reason: 'change_request_failed' })
    );

    const result = await approveAndOpenReviewMemoryChangeRequest({
      owner,
      proposalId: proposal.id,
      guidancePreviewEnabled: false,
    });

    expect(result).toEqual(
      expect.objectContaining({
        status: 'change_request_opened',
        change_request_url: 'https://github.com/acme/widgets/pull/41',
      })
    );
    expect(mockFetchGitHubBranchHeadSha).toHaveBeenCalledTimes(2);
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).toHaveBeenCalledTimes(2);
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        existingReviewMd: '# Old guide',
        proposal: expect.objectContaining({ id: proposal.id }),
      })
    );
    expect(mockCreateGitHubBranchLegacy).toHaveBeenCalledTimes(2);
    expect(mockCreateGitHubBranchLegacy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ branchName, baseBranch: 'main' })
    );
    expect(mockCreateOrUpdateGitHubRootTextFileLegacy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ content: firstContent })
    );
    expect(mockCreateOrUpdateGitHubRootTextFileLegacy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ content: secondContent })
    );
    expect(mockCreateOrUpdateGitHubRootTextFileLegacy.mock.invocationCallOrder[1]).toBeLessThan(
      mockCreateGitHubPullRequest.mock.invocationCallOrder[1] ?? 0
    );
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
    expect(mockCreateGitHubPullRequest).toHaveBeenCalledTimes(2);
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '[review-memory] approveAndOpenChangeRequest failed',
      expect.objectContaining({ proposalId: proposal.id, reason: 'change_request_failed' })
    );
  });

  it('retries a flag-off approval with fresh output for a saved proposal edit', async () => {
    const user = await insertTestUser();
    const owner = { type: 'user' as const, id: user.id };
    await insertWorkflowIntegration(user.id);
    const proposal = await seedProposal(owner, 'acme/widgets');
    const baseCommitSha = 'c'.repeat(40);
    const blobSha = 'a'.repeat(40);
    const firstContent = '# Old guide\n- Prior rule';
    const secondContent = '# Old guide\n- Rule for edited proposal';
    const editedTitle = 'Edited fixture guidance';
    const editedRationale = 'Maintainers asked for tighter fixture guidance.';
    const editedMarkdown = '## Edited fixtures\n\nSkip generated fixtures.';
    const branchName = `kilo/review-memory/${proposal.id.slice(0, 8)}`;
    mockGenerateGitHubInstallationToken.mockResolvedValue({
      token: 'test-token',
      expires_at: null,
    });
    mockFetchGitHubPullRequestForHeadBranch.mockResolvedValue(null);
    mockFetchGitHubRepositoryDefaultBranch.mockResolvedValue('main');
    mockFetchGitHubBranchHeadSha.mockResolvedValue(baseCommitSha);
    mockFetchGitHubRootTextFileWithShaAtRef.mockResolvedValue({
      content: '# Old guide',
      sha: blobSha,
    });
    mockGenerateIntegratedReviewGuidanceWithGateway
      .mockResolvedValueOnce({
        status: 'updated',
        updatedReviewMd: firstContent,
        integrationSummary: 'ok',
      })
      .mockResolvedValueOnce({
        status: 'updated',
        updatedReviewMd: secondContent,
        integrationSummary: 'ok',
      });
    mockCreateGitHubBranchLegacy.mockResolvedValue(undefined);
    mockCreateOrUpdateGitHubRootTextFileLegacy.mockResolvedValue(undefined);
    mockCreateGitHubPullRequest
      .mockRejectedValueOnce(new Error('temporary PR failure'))
      .mockResolvedValueOnce({
        number: 42,
        url: 'https://github.com/acme/widgets/pull/42',
      });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      approveAndOpenReviewMemoryChangeRequest({
        owner,
        proposalId: proposal.id,
        guidancePreviewEnabled: false,
      })
    ).rejects.toEqual(
      expect.objectContaining({ code: 'BAD_REQUEST', reason: 'change_request_failed' })
    );

    const edited = await updateProposal({
      owner,
      proposalId: proposal.id,
      title: editedTitle,
      rationale: editedRationale,
      proposedMarkdown: editedMarkdown,
    });
    expect(edited?.status).toBe('edited');

    const result = await approveAndOpenReviewMemoryChangeRequest({
      owner,
      proposalId: proposal.id,
      guidancePreviewEnabled: false,
    });

    expect(result).toEqual(
      expect.objectContaining({
        status: 'change_request_opened',
        change_request_url: 'https://github.com/acme/widgets/pull/42',
      })
    );
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).toHaveBeenCalledTimes(2);
    expect(mockGenerateIntegratedReviewGuidanceWithGateway).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        existingReviewMd: '# Old guide',
        proposal: expect.objectContaining({
          id: proposal.id,
          title: editedTitle,
          rationale: editedRationale,
          proposed_markdown: editedMarkdown,
        }),
      })
    );
    expect(mockCreateOrUpdateGitHubRootTextFileLegacy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ content: firstContent })
    );
    expect(mockCreateOrUpdateGitHubRootTextFileLegacy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ content: secondContent })
    );
    expect(mockCreateGitHubPullRequest).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        headBranch: branchName,
        baseBranch: 'main',
        body: expect.stringContaining(editedTitle),
      })
    );
    expect(mockCreateOrUpdateGitHubRootTextFileLegacy.mock.invocationCallOrder[1]).toBeLessThan(
      mockCreateGitHubPullRequest.mock.invocationCallOrder[1] ?? 0
    );
    expect(mockCreateGitHubBranch).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateGitHubRootTextFile).not.toHaveBeenCalled();
    expect(mockLogReviewMemoryFunnelEvent).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      '[review-memory] approveAndOpenChangeRequest failed',
      expect.objectContaining({ proposalId: proposal.id, reason: 'change_request_failed' })
    );
  });
});

function buildProposal(input: {
  id: string;
  title: string;
  rationale: string;
}): CodeReviewMemoryProposal {
  return {
    id: input.id,
    owned_by_organization_id: null,
    owned_by_user_id: 'user-id',
    platform: 'github',
    repo_full_name: 'acme/widgets',
    status: 'open',
    title: input.title,
    rationale: input.rationale,
    proposed_markdown: '## Generated fixtures\n\nDo not flag generated fixtures.',
    evidence: [],
    positive_count: 0,
    negative_count: 0,
    neutral_count: 0,
    change_request_url: null,
    created_at: '2026-06-01T00:00:00.000Z',
    updated_at: '2026-06-01T00:00:00.000Z',
  };
}

async function insertWorkflowIntegration(userId: string) {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: userId,
      platform: 'github',
      github_connection_role: 'workflow',
      integration_type: 'app',
      platform_installation_id: '424242',
      github_app_type: 'standard',
      integration_status: 'active',
      repository_access: 'all',
      permissions: { contents: 'write', metadata: 'read', pull_requests: 'write' },
    })
    .returning();
  integrationIds.push(integration.id);
  return integration;
}

async function seedProposal(owner: ReviewMemoryOwner, repoFullName: string) {
  return await upsertScopeProposal({
    owner,
    platform: 'github',
    repoFullName,
    title: 'Generated fixtures',
    rationale: 'Maintainers corrected repeated generated fixture comments.',
    proposedMarkdown: '## Generated fixtures\n\nDo not flag generated fixtures.',
    evidence: [{ excerpt: 'Generated fixture feedback.', prNumber: 10 }],
    positiveCount: 0,
    negativeCount: 1,
    neutralCount: 0,
  });
}
