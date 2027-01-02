/**
 * @jest-environment node
 */
import { describe, expect, it, beforeEach } from '@jest/globals';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import type { User } from '@kilocode/db/schema';
import { cloudAgentNextRouter } from './cloud-agent-next-router';
import type * as CloudAgentAttachmentsModule from '@/lib/r2/cloud-agent-attachments';
import type * as PendingUploadsModule from '@/lib/r2/cloud-agent-pending-uploads';
import type * as CloudAgentClientModule from '@/lib/cloud-agent-next/cloud-agent-client';
import type * as PreviewWorktreeAccessModule from '@/lib/cloud-agent-next/preview-worktree-access';
import type * as RequestControlTokenModule from '@/lib/cloud-agent-next/request-control-token';
import type * as ScopedBrowserReadModule from '@/lib/cloud-agent-next/scoped-browser-read';
import type * as WorktreeReviewAccessModule from '@/lib/cloud-agent-next/worktree-review-access';
import type * as GitHubIntegrationHelpersModule from '@/lib/cloud-agent/github-integration-helpers';
import type * as GitLabIntegrationHelpersModule from '@/lib/cloud-agent/gitlab-integration-helpers';
import type * as OrderRepositoriesModule from '@/lib/cloud-agent/order-repositories';
import type * as SessionOwnershipModule from '@/lib/cloud-agent/session-ownership';
import type * as BalanceModule from '@kilocode/web-shared/lib/user/balance';

const USER_ID = 'user-1';
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = 'workspace_33333333-3333-4333-8333-333333333333';
const WORKTREE_ID = 'worktree_44444444-4444-4444-8444-444444444444';
const MESSAGE_UUID = '12345678-1234-4234-9234-123456789abc';
const ATTACHMENT_ID = '87654321-4321-4321-8321-cba987654321';
const HOST_TEMPLATE = 'p{port}-11111111111141118111111111111111.preview.test';

const mockCreateCloudAgentControlToken = jest.fn<
  ReturnType<typeof RequestControlTokenModule.createCloudAgentControlToken>,
  Parameters<typeof RequestControlTokenModule.createCloudAgentControlToken>
>(async () => 'legacy-control-token');
const mockGetPreviewOptions = jest.fn<
  ReturnType<CloudAgentClientModule.CloudAgentNextClient['getPreviewOptions']>,
  Parameters<CloudAgentClientModule.CloudAgentNextClient['getPreviewOptions']>
>(async () => ({
  enabled: true,
  hostTemplate: HOST_TEMPLATE,
}));
const mockGenerateUploadUrl = jest.fn<
  ReturnType<typeof CloudAgentAttachmentsModule.generateCloudAgentAttachmentUploadUrl>,
  Parameters<typeof CloudAgentAttachmentsModule.generateCloudAgentAttachmentUploadUrl>
>(async () => ({
  signedUrl: 'signed',
  key: 'key',
  expiresAt: 'expires',
}));
const mockGenerateDownloadUrl = jest.fn<
  ReturnType<typeof CloudAgentAttachmentsModule.generateCloudAgentAttachmentDownloadUrl>,
  Parameters<typeof CloudAgentAttachmentsModule.generateCloudAgentAttachmentDownloadUrl>
>(async () => ({
  signedUrl: 'signed',
  key: 'key',
  expiresAt: 'expires',
}));
const mockReleasePendingUploads = jest.fn<
  ReturnType<typeof PendingUploadsModule.releasePendingUploads>,
  Parameters<typeof PendingUploadsModule.releasePendingUploads>
>(async () => {});
const mockGetBalanceForUser = jest.fn<
  ReturnType<typeof BalanceModule.getBalanceForUser>,
  Parameters<typeof BalanceModule.getBalanceForUser>
>(async () => ({
  balance: 10,
  microdollars_used: 0,
  total_microdollars_acquired: 0,
  next_credit_expiration_at: null,
}));
const mockFetchGitHubRepositoriesForUser = jest.fn<
  ReturnType<typeof GitHubIntegrationHelpersModule.fetchGitHubRepositoriesForUser>,
  Parameters<typeof GitHubIntegrationHelpersModule.fetchGitHubRepositoriesForUser>
>(async () => ({
  repositories: [],
  integrationInstalled: false,
  syncedAt: null,
}));
const mockFetchGitLabRepositoriesForUser = jest.fn<
  ReturnType<typeof GitLabIntegrationHelpersModule.fetchGitLabRepositoriesForUser>,
  Parameters<typeof GitLabIntegrationHelpersModule.fetchGitLabRepositoriesForUser>
>(async () => ({
  repositories: [],
  integrationInstalled: false,
  syncedAt: null,
}));
const mockFetchRepositoryUsageByKey = jest.fn<
  ReturnType<typeof OrderRepositoriesModule.fetchRepositoryUsageByKey>,
  Parameters<typeof OrderRepositoriesModule.fetchRepositoryUsageByKey>
>(async () => null);
const mockSortRepositoriesByUsage = jest.fn(
  <T extends { fullName: string }>(params: {
    platform: 'github' | 'gitlab' | 'bitbucket';
    repositories: T[];
    usageByKey: Map<string, { count: number; latestUsedAt: string }> | null | undefined;
    gitlabInstanceUrl?: string;
  }): T[] => params.repositories
);
const mockVerifyUserOwnsSession = jest.fn<
  ReturnType<typeof SessionOwnershipModule.verifyUserOwnsSessionV2ByCloudAgentId>,
  Parameters<typeof SessionOwnershipModule.verifyUserOwnsSessionV2ByCloudAgentId>
>(async () => ({
  kiloSessionId: 'ses_12345678901234567890123456',
}));
const mockAssertSessionWorktree = jest.fn<
  ReturnType<typeof WorktreeReviewAccessModule.assertSessionWorktree>,
  Parameters<typeof WorktreeReviewAccessModule.assertSessionWorktree>
>(async () => {});
const mockVerifyUserOwnsPreviewWorktree = jest.fn<
  ReturnType<typeof PreviewWorktreeAccessModule.verifyUserOwnsPreviewWorktree>,
  Parameters<typeof PreviewWorktreeAccessModule.verifyUserOwnsPreviewWorktree>
>(async () => true);
const mockQueryScopedPreviewOptions = jest.fn<
  ReturnType<typeof ScopedBrowserReadModule.queryScopedPreviewOptions>,
  Parameters<typeof ScopedBrowserReadModule.queryScopedPreviewOptions>
>(async () => ({
  enabled: true as const,
  hostTemplate: HOST_TEMPLATE,
}));

jest.mock('@/lib/cloud-agent-next/request-control-token', () => ({
  createCloudAgentControlToken: (
    ...args: Parameters<typeof RequestControlTokenModule.createCloudAgentControlToken>
  ) => mockCreateCloudAgentControlToken(...args),
}));
jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(() => ({
    getPreviewOptions: (input: CloudAgentClientModule.GetPreviewOptionsInput) =>
      mockGetPreviewOptions(input),
    listWorkspaceArtifacts: jest.fn(),
    getWorkspaceArtifactDownloadUrl: jest.fn(),
    deleteWorkspaceArtifact: jest.fn(),
  })),
  createCloudAgentNextClientForModel: jest.fn(),
  rethrowCloudAgentError: jest.fn(),
  rethrowCloudAgentInterruptError: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/worktree-chat', () => ({ createWorktreeChat: jest.fn() }));
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/scoped-browser-read', () => ({
  queryScopedPreviewOptions: (
    ...args: Parameters<typeof ScopedBrowserReadModule.queryScopedPreviewOptions>
  ) => mockQueryScopedPreviewOptions(...args),
}));
jest.mock('@/lib/cloud-agent-next/worktree-review-access', () => ({
  assertSessionWorktree: (
    ...args: Parameters<typeof WorktreeReviewAccessModule.assertSessionWorktree>
  ) => mockAssertSessionWorktree(...args),
}));
jest.mock('@/lib/cloud-agent-next/preview-worktree-access', () => ({
  verifyUserOwnsPreviewWorktree: (
    ...args: Parameters<typeof PreviewWorktreeAccessModule.verifyUserOwnsPreviewWorktree>
  ) => mockVerifyUserOwnsPreviewWorktree(...args),
}));
jest.mock('@/lib/cloud-agent/preview-open-url', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/cloud-agent/preview-open-url'),
  buildPreviewUrlTemplate: (hostTemplate: string) => `https://${hostTemplate}`,
}));
jest.mock('@kilocode/web-shared/lib/trpc/min-version', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/trpc/min-version'),
  getMinimumVersions: jest.fn(async () => ({ ios: '0.0.0', android: '0.0.0' })),
  enforceMinimumVersion: jest.fn(() => ({ pass: true })),
}));
jest.mock('@kilocode/web-shared/lib/posthog-feature-flags', () => ({
  isFeatureFlagEnabledOrDevelopment: jest.fn(async () => false),
}));
jest.mock('@kilocode/web-shared/lib/user/balance', () => ({
  getBalanceForUser: (...args: Parameters<typeof BalanceModule.getBalanceForUser>) =>
    mockGetBalanceForUser(...args),
}));
jest.mock('@/lib/cloud-agent/github-integration-helpers', () => ({
  fetchGitHubRepositoriesForUser: (
    ...args: Parameters<typeof GitHubIntegrationHelpersModule.fetchGitHubRepositoriesForUser>
  ) => mockFetchGitHubRepositoriesForUser(...args),
}));
jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  buildGitLabCloneUrl: jest.fn(),
  fetchGitLabRepositoriesForUser: (
    ...args: Parameters<typeof GitLabIntegrationHelpersModule.fetchGitLabRepositoriesForUser>
  ) => mockFetchGitLabRepositoriesForUser(...args),
  getGitLabInstanceUrlForUser: jest.fn(),
}));
jest.mock('@/lib/cloud-agent/order-repositories', () => ({
  fetchRepositoryUsageByKey: (
    ...args: Parameters<typeof OrderRepositoriesModule.fetchRepositoryUsageByKey>
  ) => mockFetchRepositoryUsageByKey(...args),
  sortRepositoriesByUsage: <T extends { fullName: string }>(
    ...args: Parameters<typeof OrderRepositoriesModule.sortRepositoriesByUsage<T>>
  ) => mockSortRepositoriesByUsage(...args),
  REPOSITORY_SEARCH_MAX_LENGTH: 200,
  REPOSITORY_PAGE_MAX_LIMIT: 100,
}));
jest.mock('@/lib/r2/cloud-agent-attachments', () => ({
  generateCloudAgentAttachmentUploadUrl: (
    ...args: Parameters<typeof CloudAgentAttachmentsModule.generateCloudAgentAttachmentUploadUrl>
  ) => mockGenerateUploadUrl(...args),
  generateCloudAgentAttachmentDownloadUrl: (
    ...args: Parameters<typeof CloudAgentAttachmentsModule.generateCloudAgentAttachmentDownloadUrl>
  ) => mockGenerateDownloadUrl(...args),
}));
jest.mock('@/lib/r2/cloud-agent-pending-uploads', () => ({
  linkAttachmentsForDispatch: jest.fn(),
  releasePendingUploads: (...args: Parameters<typeof PendingUploadsModule.releasePendingUploads>) =>
    mockReleasePendingUploads(...args),
}));
jest.mock('@/lib/cloud-agent/session-ownership', () => ({
  verifyUserOwnsSessionV2ByCloudAgentId: (
    ...args: Parameters<typeof SessionOwnershipModule.verifyUserOwnsSessionV2ByCloudAgentId>
  ) => mockVerifyUserOwnsSession(...args),
}));
jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOwner: jest.fn(),
}));
jest.mock('@/lib/integrations/github-apps-service', () => ({ listBranches: jest.fn() }));
jest.mock('@/lib/integrations/gitlab-service', () => ({ getValidGitLabToken: jest.fn() }));
jest.mock('@/lib/integrations/platforms/gitlab/adapter', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/integrations/platforms/gitlab/adapter'),
  fetchGitLabBranches: jest.fn(),
}));
jest.mock('@/lib/provider-review/bitbucket-authorization', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/provider-review/bitbucket-authorization'),
  authorizeRepository: jest.fn(),
}));
jest.mock('@/lib/provider-review/bitbucket-read', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/provider-review/bitbucket-read'),
  fetchPage: jest.fn(),
  requestBitbucketJson: jest.fn(),
}));

const user = { id: USER_ID, is_admin: false } as User;
const callerFactory = createCallerFactory(cloudAgentNextRouter);
const personalCaller = callerFactory({ user });
const legacyOrgCaller = callerFactory({ user, signedOrganizationId: ORG_A });
const utsOrgCaller = callerFactory({ user, utsSignedOrganizationId: ORG_A });
const utsPersonalOnlyCaller = callerFactory({ user, utsPersonalScopeOnly: true as const });

const forbidden = {
  code: 'FORBIDDEN',
  message: 'Organization does not match the credential',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockCreateCloudAgentControlToken.mockResolvedValue('legacy-control-token');
  mockGetPreviewOptions.mockResolvedValue({ enabled: true, hostTemplate: HOST_TEMPLATE });
  mockGenerateUploadUrl.mockResolvedValue({
    signedUrl: 'signed',
    key: 'key',
    expiresAt: 'expires',
  });
  mockGenerateDownloadUrl.mockResolvedValue({
    signedUrl: 'signed',
    key: 'key',
    expiresAt: 'expires',
  });
  mockReleasePendingUploads.mockResolvedValue(undefined);
  mockGetBalanceForUser.mockResolvedValue({
    balance: 10,
    microdollars_used: 0,
    total_microdollars_acquired: 0,
    next_credit_expiration_at: null,
  });
  mockFetchGitHubRepositoriesForUser.mockResolvedValue({
    repositories: [],
    integrationInstalled: false,
    syncedAt: null,
  });
  mockFetchGitLabRepositoriesForUser.mockResolvedValue({
    repositories: [],
    integrationInstalled: false,
    syncedAt: null,
  });
  mockSortRepositoriesByUsage.mockImplementation(
    <T extends { fullName: string }>({ repositories }: { repositories: T[] }) => repositories
  );
  mockVerifyUserOwnsSession.mockResolvedValue({
    kiloSessionId: 'ses_12345678901234567890123456',
  });
  mockAssertSessionWorktree.mockResolvedValue(undefined);
  mockQueryScopedPreviewOptions.mockResolvedValue({
    enabled: true as const,
    hostTemplate: HOST_TEMPLATE,
  });
});

const uploadInput = {
  messageUuid: MESSAGE_UUID,
  attachmentId: ATTACHMENT_ID,
  contentType: 'application/pdf',
  contentLength: 42,
};
const downloadInput = {
  messageUuid: MESSAGE_UUID,
  filename: `${ATTACHMENT_ID}.kilo`,
};
const artifactDownloadInput = { cloudAgentSessionId: SESSION_ID, relativePath: 'src/index.ts' };
const artifactDeleteInput = {
  ...artifactDownloadInput,
  expectedHash: 'a'.repeat(64),
};

describe('cloudAgentNextRouter tenant scope', () => {
  it.each([
    ['legacy organization bearer', () => legacyOrgCaller],
    ['UTS organization bearer', () => utsOrgCaller],
  ] as const)(
    'refuses %s on personal attachment procedures without side effects',
    async (_name, makeCaller) => {
      const caller = makeCaller();

      await expect(caller.getAttachmentUploadUrl(uploadInput)).rejects.toMatchObject(forbidden);
      await expect(caller.getAttachmentDownloadUrl(downloadInput)).rejects.toMatchObject(forbidden);
      await expect(
        caller.releasePendingUploads({ objectKeys: ['user-1/cloud-agent/key'] })
      ).rejects.toMatchObject(forbidden);

      expect(mockGenerateUploadUrl).not.toHaveBeenCalled();
      expect(mockGenerateDownloadUrl).not.toHaveBeenCalled();
      expect(mockReleasePendingUploads).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['legacy organization bearer', () => legacyOrgCaller],
    ['UTS organization bearer', () => utsOrgCaller],
  ] as const)(
    'refuses %s on personal repository and eligibility procedures without side effects',
    async (_name, makeCaller) => {
      const caller = makeCaller();

      await expect(caller.checkEligibility()).rejects.toMatchObject(forbidden);
      await expect(caller.listGitHubRepositories({ forceRefresh: false })).rejects.toMatchObject(
        forbidden
      );
      await expect(caller.listGitLabRepositories({ forceRefresh: false })).rejects.toMatchObject(
        forbidden
      );

      expect(mockGetBalanceForUser).not.toHaveBeenCalled();
      expect(mockFetchGitHubRepositoriesForUser).not.toHaveBeenCalled();
      expect(mockFetchGitLabRepositoriesForUser).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['legacy organization bearer', () => legacyOrgCaller],
    ['UTS organization bearer', () => utsOrgCaller],
  ] as const)(
    'refuses %s on personal session and artifact procedures before ownership reads',
    async (_name, makeCaller) => {
      const caller = makeCaller();

      await expect(
        caller.listWorkspaceArtifacts({ cloudAgentSessionId: SESSION_ID })
      ).rejects.toMatchObject(forbidden);
      await expect(
        caller.getWorkspaceArtifactDownloadUrl(artifactDownloadInput)
      ).rejects.toMatchObject(forbidden);
      await expect(caller.deleteWorkspaceArtifact(artifactDeleteInput)).rejects.toMatchObject(
        forbidden
      );

      expect(mockVerifyUserOwnsSession).not.toHaveBeenCalled();
      expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    }
  );

  it('keeps personal callers working on personal procedures', async () => {
    await expect(personalCaller.getAttachmentUploadUrl(uploadInput)).resolves.toEqual({
      signedUrl: 'signed',
      key: 'key',
      expiresAt: 'expires',
    });
    await expect(utsPersonalOnlyCaller.getAttachmentDownloadUrl(downloadInput)).resolves.toEqual({
      signedUrl: 'signed',
      key: 'key',
      expiresAt: 'expires',
    });
    await expect(personalCaller.checkEligibility()).resolves.toBeDefined();
    expect(mockGenerateUploadUrl).toHaveBeenCalledTimes(1);
    expect(mockGenerateDownloadUrl).toHaveBeenCalledTimes(1);
    expect(mockGetBalanceForUser).toHaveBeenCalledTimes(1);
  });

  it('rejects organization-scoped getPreviewOptions without a matching organizationId', async () => {
    await expect(
      legacyOrgCaller.getPreviewOptions({ cloudAgentSessionId: SESSION_ID })
    ).rejects.toMatchObject(forbidden);
    await expect(
      legacyOrgCaller.getPreviewOptions({
        cloudAgentSessionId: SESSION_ID,
        organizationId: ORG_B,
      })
    ).rejects.toMatchObject(forbidden);
    await expect(utsOrgCaller.getPreviewOptions({ worktreeId: WORKTREE_ID })).rejects.toMatchObject(
      forbidden
    );
    await expect(
      utsOrgCaller.getPreviewOptions({ worktreeId: WORKTREE_ID, organizationId: ORG_B })
    ).rejects.toMatchObject(forbidden);

    expect(mockVerifyUserOwnsPreviewWorktree).not.toHaveBeenCalled();
    expect(mockQueryScopedPreviewOptions).not.toHaveBeenCalled();
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockGetPreviewOptions).not.toHaveBeenCalled();
  });

  it('allows organization-scoped getPreviewOptions with the matching organizationId', async () => {
    const result = await legacyOrgCaller.getPreviewOptions({
      cloudAgentSessionId: SESSION_ID,
      organizationId: ORG_A,
    });
    expect(result.enabled).toBe(true);
    expect(mockGetPreviewOptions).toHaveBeenCalledWith({
      cloudAgentSessionId: SESSION_ID,
      organizationId: ORG_A,
    });

    await utsOrgCaller.getPreviewOptions({ worktreeId: WORKTREE_ID, organizationId: ORG_A });
    expect(mockGetPreviewOptions).toHaveBeenLastCalledWith({
      worktreeId: WORKTREE_ID,
      organizationId: ORG_A,
    });
  });

  it('refuses an organizationId for personal-only UTS credentials on getPreviewOptions', async () => {
    await expect(
      utsPersonalOnlyCaller.getPreviewOptions({
        cloudAgentSessionId: SESSION_ID,
        organizationId: ORG_A,
      })
    ).rejects.toMatchObject(forbidden);
    expect(mockCreateCloudAgentControlToken).not.toHaveBeenCalled();
    expect(mockGetPreviewOptions).not.toHaveBeenCalled();
  });

  it('keeps personal getPreviewOptions behavior for both personal and organization targets', async () => {
    await personalCaller.getPreviewOptions({ cloudAgentSessionId: SESSION_ID });
    await personalCaller.getPreviewOptions({
      cloudAgentSessionId: SESSION_ID,
      organizationId: ORG_A,
    });

    expect(mockGetPreviewOptions).toHaveBeenNthCalledWith(1, {
      cloudAgentSessionId: SESSION_ID,
      organizationId: undefined,
    });
    expect(mockGetPreviewOptions).toHaveBeenNthCalledWith(2, {
      cloudAgentSessionId: SESSION_ID,
      organizationId: ORG_A,
    });
  });
});
