import type { User } from '@kilocode/db/schema';
import type * as ZodModule from 'zod';
import { personalReviewAgentRouter } from './code-reviews-router';

const mockCreateManualCodeReviewJob = jest.fn();
const mockGetGitHubConnectionStatusForOwner = jest.fn();
const mockGetIntegrationForOwner = jest.fn();
const mockUpdateIntegrationMetadataForOwner = jest.fn();
const mockGetAgentConfigForOwner = jest.fn();
const mockUpsertAgentConfigForOwner = jest.fn();
const mockFetchGitHubRepositoriesForUser = jest.fn();
const mockFetchGitLabRepositoriesForUser = jest.fn();
const mockSyncWebhooksForRepositories = jest.fn();
const mockReconcileStoredGitLabWebhooks = jest.fn();
const mockSettleFailedCodeReviewWrite = jest.fn();
const mockEnrollSelectedGitLabProjects = jest.fn();
const mockGetValidGitLabToken = jest.fn();
const mockIsGitLabCredentialConnected = jest.fn();
const mockRepairGitLabForgeGrantEnrollment = jest.fn();
const mockSetCodeReviewEnabled = jest.fn();
const mockReviewWorkGrantConsent = jest.fn();
const mockPreflightReviewWorkGrantEnable = jest.fn();
const mockDiscardUnclaimedPreEnrolledWorkGrants = jest.fn();

jest.mock('@/lib/code-reviews/manual-code-review-jobs', () => {
  const z = jest.requireActual<typeof ZodModule>('zod');
  return {
    ManualCodeReviewJobInputSchema: z.object({
      platform: z.enum(['github', 'gitlab']),
      url: z.string().url(),
      modelSlug: z.string().min(1).max(512),
    }),
    createManualCodeReviewJob: (...args: unknown[]) => mockCreateManualCodeReviewJob(...args),
  };
});

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getGitHubConnectionStatusForOwner: (...args: unknown[]) =>
    mockGetGitHubConnectionStatusForOwner(...args),
  getGitLabConnectionStatusRowForOwner: (...args: unknown[]) => mockGetIntegrationForOwner(...args),
  getIntegrationForOwner: (...args: unknown[]) => mockGetIntegrationForOwner(...args),
  updateIntegrationMetadataForOwner: (...args: unknown[]) =>
    mockUpdateIntegrationMetadataForOwner(...args),
}));

jest.mock('@/lib/agent-config/db/agent-configs', () => ({
  getAgentConfigForOwner: (...args: unknown[]) => mockGetAgentConfigForOwner(...args),
  upsertAgentConfigForOwner: (...args: unknown[]) => mockUpsertAgentConfigForOwner(...args),
}));

jest.mock('@/lib/cloud-agent/github-integration-helpers', () => ({
  fetchGitHubRepositoriesForUser: (...args: unknown[]) =>
    mockFetchGitHubRepositoriesForUser(...args),
}));

jest.mock('@/lib/cloud-agent/gitlab-integration-helpers', () => ({
  fetchGitLabRepositoriesForUser: (...args: unknown[]) =>
    mockFetchGitLabRepositoriesForUser(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/webhook-sync', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@/lib/integrations/platforms/gitlab/webhook-sync'
  ),
  syncWebhooksForRepositories: (...args: unknown[]) => mockSyncWebhooksForRepositories(...args),
}));

jest.mock('@/lib/integrations/platforms/gitlab/reconcile-stored-webhooks', () => ({
  reconcileStoredGitLabWebhooks: (...args: unknown[]) => mockReconcileStoredGitLabWebhooks(...args),
}));

jest.mock('@/lib/code-reviews/settle-failed-selection', () => ({
  settleFailedCodeReviewWrite: (...args: unknown[]) => mockSettleFailedCodeReviewWrite(...args),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  enrollSelectedGitLabProjects: (...args: unknown[]) => mockEnrollSelectedGitLabProjects(...args),
  getValidGitLabToken: (...args: unknown[]) => mockGetValidGitLabToken(...args),
  isGitLabCredentialConnected: (...args: unknown[]) => mockIsGitLabCredentialConnected(...args),
  repairGitLabForgeGrantEnrollment: (...args: unknown[]) =>
    mockRepairGitLabForgeGrantEnrollment(...args),
}));

jest.mock('@/lib/code-reviews/action-required', () => ({
  getCodeReviewActionRequiredState: jest.fn(() => null),
}));

jest.mock('@/lib/code-reviews/enable-code-review', () => ({
  setCodeReviewEnabled: (...args: unknown[]) => mockSetCodeReviewEnabled(...args),
}));

jest.mock('@/lib/code-reviews/work-grant-consent', () => ({
  discardUnclaimedPreEnrolledWorkGrants: (...args: unknown[]) =>
    mockDiscardUnclaimedPreEnrolledWorkGrants(...args),
  preflightReviewWorkGrantEnable: (...args: unknown[]) =>
    mockPreflightReviewWorkGrantEnable(...args),
  reviewWorkGrantConsent: (...args: unknown[]) => mockReviewWorkGrantConsent(...args),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: jest.fn(),
}));

const user = { id: 'user-personal-tenant-isolation' } as User;
const signedOrganizationId = crypto.randomUUID();
const utsSignedOrganizationId = crypto.randomUUID();

type Caller = ReturnType<typeof personalReviewAgentRouter.createCaller>;

const procedures: Array<{ name: string; call: (caller: Caller) => Promise<unknown> }> = [
  {
    name: 'createManualReviewJob',
    call: caller =>
      caller.createManualReviewJob({
        platform: 'github',
        url: 'https://github.com/acme/repo/pull/1',
        modelSlug: 'test-model',
      }),
  },
  { name: 'getGitHubStatus', call: caller => caller.getGitHubStatus() },
  {
    name: 'listGitHubRepositories',
    call: caller => caller.listGitHubRepositories({ forceRefresh: false }),
  },
  { name: 'getGitLabStatus', call: caller => caller.getGitLabStatus() },
  {
    name: 'listGitLabRepositories',
    call: caller => caller.listGitLabRepositories({ forceRefresh: false }),
  },
  { name: 'getReviewConfig', call: caller => caller.getReviewConfig({ platform: 'github' }) },
  {
    name: 'saveReviewConfig',
    call: caller =>
      caller.saveReviewConfig({
        platform: 'github',
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'test-model',
      }),
  },
  {
    name: 'patchReviewConfig',
    call: caller => caller.patchReviewConfig({ platform: 'github' }),
  },
  { name: 'reconcileGitLabWebhooks', call: caller => caller.reconcileGitLabWebhooks() },
  {
    name: 'toggleReviewAgent',
    call: caller => caller.toggleReviewAgent({ platform: 'github', isEnabled: false }),
  },
];

const sideEffectMocks = [
  mockCreateManualCodeReviewJob,
  mockGetGitHubConnectionStatusForOwner,
  mockGetIntegrationForOwner,
  mockUpdateIntegrationMetadataForOwner,
  mockGetAgentConfigForOwner,
  mockUpsertAgentConfigForOwner,
  mockFetchGitHubRepositoriesForUser,
  mockFetchGitLabRepositoriesForUser,
  mockSyncWebhooksForRepositories,
  mockReconcileStoredGitLabWebhooks,
  mockSettleFailedCodeReviewWrite,
  mockEnrollSelectedGitLabProjects,
  mockGetValidGitLabToken,
  mockIsGitLabCredentialConnected,
  mockRepairGitLabForgeGrantEnrollment,
  mockSetCodeReviewEnabled,
  mockReviewWorkGrantConsent,
  mockPreflightReviewWorkGrantEnable,
  mockDiscardUnclaimedPreEnrolledWorkGrants,
];

beforeEach(() => {
  jest.clearAllMocks();
  mockCreateManualCodeReviewJob.mockResolvedValue({ reviewId: 'review-1', outputMode: 'comment' });
  mockGetGitHubConnectionStatusForOwner.mockResolvedValue({ connected: false });
  mockGetIntegrationForOwner.mockResolvedValue(null);
  mockUpdateIntegrationMetadataForOwner.mockResolvedValue(undefined);
  mockGetAgentConfigForOwner.mockResolvedValue(null);
  mockUpsertAgentConfigForOwner.mockResolvedValue({
    predecessor: null,
    config_revision: 1,
    updated_at: new Date(),
    inserted: false,
  });
  mockFetchGitHubRepositoriesForUser.mockResolvedValue([]);
  mockFetchGitLabRepositoriesForUser.mockResolvedValue([]);
  mockSyncWebhooksForRepositories.mockResolvedValue({
    result: { created: [], updated: [], deleted: [], errors: [] },
    updatedWebhooks: {},
  });
  mockReconcileStoredGitLabWebhooks.mockResolvedValue(null);
  mockSettleFailedCodeReviewWrite.mockResolvedValue(undefined);
  mockEnrollSelectedGitLabProjects.mockResolvedValue(undefined);
  mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
  mockIsGitLabCredentialConnected.mockResolvedValue(true);
  mockRepairGitLabForgeGrantEnrollment.mockResolvedValue(undefined);
  mockSetCodeReviewEnabled.mockResolvedValue({ skippedRepositories: [] });
  mockReviewWorkGrantConsent.mockReturnValue(undefined);
  mockPreflightReviewWorkGrantEnable.mockResolvedValue(undefined);
  mockDiscardUnclaimedPreEnrolledWorkGrants.mockResolvedValue(undefined);
});

describe('personalReviewAgent tenant isolation', () => {
  it('exercises every procedure on the router', () => {
    expect(procedures.map(procedure => procedure.name).sort()).toEqual(
      Object.keys(personalReviewAgentRouter._def.procedures).sort()
    );
  });

  it.each([
    ['signedOrganizationId', { signedOrganizationId, organizationId: signedOrganizationId }],
    [
      'utsSignedOrganizationId',
      { utsSignedOrganizationId, organizationId: utsSignedOrganizationId },
    ],
  ] as const)('rejects %s credentials across every procedure', async (_field, scope) => {
    const caller = personalReviewAgentRouter.createCaller({ user, ...scope });

    for (const procedure of procedures) {
      await expect(procedure.call(caller)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    }

    for (const mock of sideEffectMocks) {
      expect(mock).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['personal bearer', { organizationId: crypto.randomUUID() }],
    [
      'utsPersonalScopeOnly',
      { utsPersonalScopeOnly: true as const, organizationId: crypto.randomUUID() },
    ],
  ] as const)('allows %s credentials across every procedure', async (_label, scope) => {
    const caller = personalReviewAgentRouter.createCaller({ user, ...scope });

    for (const procedure of procedures) {
      await expect(procedure.call(caller)).resolves.toBeDefined();
    }
  });
});
