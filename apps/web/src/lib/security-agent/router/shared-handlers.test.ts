import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { createSecurityAgentHandlers as createSecurityAgentHandlersType } from './shared-handlers';
import type * as manualSyncClientModule from '../services/manual-sync-client';
import type * as manualDismissClientModule from '../services/manual-dismiss-client';
import type * as manualAnalysisClientModule from '../services/manual-analysis-client';
import type * as manualRemediationClientModule from '../services/manual-remediation-client';
import { randomUUID } from 'crypto';
import { eq, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  operation_ledgers,
  organizations,
  security_audit_log,
  type OperationLedgerRow,
} from '@kilocode/db/schema';
import { SecurityAuditLogAction } from '@kilocode/db/schema-types';
import {
  SECURITY_GITHUB_REPOSITORY_NOT_FOUND_CODE,
  SECURITY_SYNC_PRECONDITION_CODES,
} from '@kilocode/app-shared/security-agent';
import type { isSecurityLedgerIntent as isSecurityLedgerIntentType } from '@kilocode/app-shared/analytics';
import { UpstreamApiError } from '@kilocode/web-shared/lib/trpc/transport';
import type { SecurityFindingWithRemediation } from '../db/security-remediation';
import { parseSecurityAgentConfig } from '../core/constants';

const commandId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const mockSubmitManualSecuritySync = jest.fn() as jest.MockedFunction<
  typeof manualSyncClientModule.submitManualSecuritySync
>;
const mockSubmitManualFindingDismissal = jest.fn() as jest.MockedFunction<
  typeof manualDismissClientModule.submitManualFindingDismissal
>;
const mockSubmitManualAnalysisStart = jest.fn() as jest.MockedFunction<
  typeof manualAnalysisClientModule.submitManualAnalysisStart
>;
const mockSubmitApplyAutoRemediation = jest.fn() as jest.MockedFunction<
  typeof manualRemediationClientModule.submitApplyAutoRemediation
>;
const mockSubmitManualRemediationStart = jest.fn() as jest.MockedFunction<
  typeof manualRemediationClientModule.submitManualRemediationStart
>;
const mockSubmitRemediationCancellation = jest.fn() as jest.MockedFunction<
  typeof manualRemediationClientModule.submitRemediationCancellation
>;
const mockGetSecurityFindingById = jest.fn<() => Promise<unknown>>();
const mockGetSecurityFindingStatuses = jest.fn<(params: unknown) => Promise<unknown>>();
const mockListSecurityFindings = jest.fn<() => Promise<unknown>>();
const mockCanStartAnalysis = jest.fn<(owner: unknown) => Promise<unknown>>();
const mockTryReserveAnalysisStartSlot = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockTryReserveAnalysisRestartSlot = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockReleaseAnalysisStartReservation = jest.fn<(...args: unknown[]) => Promise<void>>();
const mockEnqueueBacklogFindings = jest.fn<() => Promise<number>>();
const mockGetSecurityAgentConfigWithStatus = jest.fn<() => Promise<unknown>>();
const mockDecorateFindingWithRemediation = jest.fn<(params: unknown) => Promise<unknown>>();
const mockDecorateFindingsWithRemediation = jest.fn<(params: unknown) => Promise<unknown>>();
const mockGetRemediationAttemptHistory = jest.fn<() => Promise<unknown>>();
const mockDeleteFindingsByRepository =
  jest.fn<(params: unknown) => Promise<{ deletedCount: number }>>();
const mockGetOrphanedRepositoriesWithFindingCounts =
  jest.fn<(params: unknown) => Promise<unknown>>();
const mockTrackSecurityAgentSync = jest.fn();
const mockTrackSecurityAgentEnabled = jest.fn();
const mockTrackSecurityAgentUiInteraction = jest.fn();
const mockTrackSecurityAgentRemediationAction = jest.fn();
const mockLogSecurityAudit = jest.fn();
const mockCreateSecurityAuditLog = jest.fn();
const mockSaveSecurityAgentConfigWithRevision = jest.fn<
  (params: unknown) => Promise<{
    newRevision: number;
    existingFindingsQueuedCount?: number;
    existingRemediationCommandId?: string;
  }>
>();
const mockSetSecurityAgentEnabled = jest.fn();
const mockCheckDependabotAlertsAvailability =
  jest.fn<
    (
      installationId: string,
      appType: string,
      repositories: unknown[],
      expectedIntegrationId: string
    ) => Promise<unknown[]>
  >();
const mockAutoDismissEligibleFindings =
  jest.fn<
    (
      owner: unknown,
      actor: unknown
    ) => Promise<{ dismissed: number; skipped: number; errors: number }>
  >();
const mockAdmitOperation = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetOperation = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockMarkReconcilePending = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRecordOperationAcceptance = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockSettleOperation = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetSecurityAgentCommandStatus = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetSecurityAgentCommandStatuses = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockMarkApplyAutoRemediationCommandAdmissionFailed =
  jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockGetReauthorizeUrl = jest.fn<(installationId: string, appType?: string) => string>();
const mockHasSecurityReviewPermissions = jest.fn<(...args: unknown[]) => boolean>(() => true);
const mockFetchGitHubRepositories =
  jest.fn<(installationId: string, appType: string, integrationId: string) => Promise<unknown[]>>();
const mockUpdateRepositoriesForIntegration =
  jest.fn<(integrationId: string, repositories: unknown[]) => Promise<void>>();

jest.mock('../services/manual-sync-client', () => ({
  submitManualSecuritySync: mockSubmitManualSecuritySync,
}));
jest.mock('../services/manual-dismiss-client', () => ({
  submitManualFindingDismissal: mockSubmitManualFindingDismissal,
}));
jest.mock('../services/manual-analysis-client', () => ({
  submitManualAnalysisStart: mockSubmitManualAnalysisStart,
}));
jest.mock('../services/manual-remediation-client', () => ({
  submitApplyAutoRemediation: mockSubmitApplyAutoRemediation,
  submitManualRemediationStart: mockSubmitManualRemediationStart,
  submitRemediationCancellation: mockSubmitRemediationCancellation,
}));
jest.mock('@kilocode/db/operation-ledger', () => {
  const { isSecurityLedgerIntent } = jest.requireActual<{
    isSecurityLedgerIntent: typeof isSecurityLedgerIntentType;
  }>('@kilocode/app-shared/analytics');
  return {
    admitOperation: mockAdmitOperation,
    getOperation: mockGetOperation,
    isSecurityLedgerIntent,
    isTerminalOperationStatus: (status: string) =>
      ['completed', 'failed', 'no_op', 'interrupted', 'superseded'].includes(status),
    markReconcilePending: mockMarkReconcilePending,
    recordOperationAcceptance: mockRecordOperationAcceptance,
    settleOperation: mockSettleOperation,
  };
});
jest.mock('../github/permissions', () => ({
  hasSecurityReviewPermissions: (integration: unknown) =>
    mockHasSecurityReviewPermissions(integration),
  getReauthorizeUrl: mockGetReauthorizeUrl,
}));
jest.mock('../github/dependabot-api', () => ({
  checkDependabotAlertsAvailability: mockCheckDependabotAlertsAvailability,
}));
jest.mock('../posthog-tracking', () => ({
  trackSecurityAgentEnabled: mockTrackSecurityAgentEnabled,
  trackSecurityAgentConfigSaved: jest.fn(),
  trackSecurityAgentSync: mockTrackSecurityAgentSync,
  trackSecurityAgentFindingDismissed: jest.fn(),
  trackSecurityAgentUiInteraction: mockTrackSecurityAgentUiInteraction,
  trackSecurityAgentRemediationAction: mockTrackSecurityAgentRemediationAction,
}));
jest.mock('../services/audit-log-service', () => ({
  createSecurityAuditLog: mockCreateSecurityAuditLog,
  logSecurityAudit: mockLogSecurityAudit,
  SecurityAuditLogAction: {
    ConfigEnabled: 'config_enabled',
    ConfigDisabled: 'config_disabled',
    ConfigUpdated: 'config_updated',
    SyncTriggered: 'sync_triggered',
    FindingDismissed: 'finding_dismissed',
  },
}));
jest.mock('../db/security-config', () => ({
  getSecurityAgentConfigWithStatus: mockGetSecurityAgentConfigWithStatus,
  saveSecurityAgentConfigWithRevision: mockSaveSecurityAgentConfigWithRevision,
  setSecurityAgentEnabled: mockSetSecurityAgentEnabled,
}));
jest.mock('../db/security-findings', () => ({
  listSecurityFindings: mockListSecurityFindings,
  getSecurityFindingById: mockGetSecurityFindingById,
  getSecurityFindingStatuses: mockGetSecurityFindingStatuses,
  getSecurityFindingsSummary: jest.fn(),
  getLastSyncTime: jest.fn(),
  getOrphanedRepositoriesWithFindingCounts: mockGetOrphanedRepositoriesWithFindingCounts,
  deleteFindingsByRepository: mockDeleteFindingsByRepository,
}));
jest.mock('../db/security-remediation', () => ({
  decorateFindingWithRemediation: mockDecorateFindingWithRemediation,
  decorateFindingsWithRemediation: mockDecorateFindingsWithRemediation,
  getRemediationAttemptHistory: mockGetRemediationAttemptHistory,
}));
jest.mock('../db/security-commands', () => ({
  getSecurityAgentCommandStatus: mockGetSecurityAgentCommandStatus,
  getSecurityAgentCommandStatuses: mockGetSecurityAgentCommandStatuses,
  listActiveSecurityAgentCommands: jest.fn(),
  markApplyAutoRemediationCommandAdmissionFailed:
    mockMarkApplyAutoRemediationCommandAdmissionFailed,
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('../db/dashboard-stats', () => ({ getDashboardStats: jest.fn() }));
jest.mock('../db/security-analysis', () => ({
  canStartAnalysis: mockCanStartAnalysis,
  tryReserveAnalysisStartSlot: mockTryReserveAnalysisStartSlot,
  tryReserveAnalysisRestartSlot: mockTryReserveAnalysisRestartSlot,
  releaseAnalysisStartReservation: mockReleaseAnalysisStartReservation,
  enqueueBacklogFindings: mockEnqueueBacklogFindings,
}));
jest.mock('../services/auto-dismiss-service', () => ({
  autoDismissEligibleFindings: mockAutoDismissEligibleFindings,
  countEligibleForAutoDismiss: jest.fn(),
}));
jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  updateRepositoriesForIntegration: mockUpdateRepositoriesForIntegration,
}));
jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  fetchGitHubRepositories: mockFetchGitHubRepositories,
}));

let createSecurityAgentHandlers: typeof createSecurityAgentHandlersType;

beforeAll(async () => {
  ({ createSecurityAgentHandlers } = await import('./shared-handlers'));
});

/**
 * Default admission for tests that reach a keyless submission without stubbing
 * the ledger: it echoes the request identity, so the handler's own
 * intent/resource checks pass and the submission runs.
 */
function defaultAdmission(admission: unknown) {
  const request = admission as {
    intent: string;
    operationKey: string;
    resourceKey: string;
    userId: string;
    orgId: string | null;
  };
  return {
    admission: 'admitted',
    row: {
      id: 'ledger-row-id',
      operation_key: request.operationKey,
      domain: 'security',
      intent: request.intent,
      kilo_user_id: request.userId,
      organization_id: request.orgId,
      resource_key: request.resourceKey,
      provider_ref: null,
      taxonomy: 'reconcile-first',
      status: 'admitted',
      outcome_code: null,
      canonical_result: null,
      admitted_at: '2026-06-17T10:00:00.000Z',
      settled_at: null,
      lease_expires_at: '2026-06-17T10:02:00.000Z',
      expires_at: '2026-07-17T10:00:00.000Z',
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  // `jest.clearAllMocks` keeps a mock's implementation, but an earlier test may
  // have narrowed this one to the missing-permission branch.
  mockHasSecurityReviewPermissions.mockImplementation(() => true);
  mockGetSecurityAgentConfigWithStatus.mockResolvedValue(null);
  mockGetRemediationAttemptHistory.mockResolvedValue({ attempts: [], hasMore: false });
  mockEnqueueBacklogFindings.mockResolvedValue(0);
  mockSaveSecurityAgentConfigWithRevision.mockResolvedValue({ newRevision: 1 });
  mockCheckDependabotAlertsAvailability.mockResolvedValue([]);
  mockGetOperation.mockResolvedValue(null);
  mockAdmitOperation.mockImplementation(async (_database: unknown, admission: unknown) =>
    defaultAdmission(admission)
  );
  mockRecordOperationAcceptance.mockResolvedValue({ status: 'admitted' });
  mockMarkReconcilePending.mockResolvedValue({ status: 'reconcile_pending' });
  mockSettleOperation.mockResolvedValue({ settled: true });
  mockGetReauthorizeUrl.mockImplementation(
    installationId => `https://github.com/apps/kilocode/installations/${installationId}`
  );
});

function createHandlers() {
  return createSecurityAgentHandlers({
    resolveOwner: () => ({
      type: 'org',
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      userId: 'user-123',
    }),
    resolveSecurityOwner: () => ({ organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
    resolveResourceId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    verifyFindingOwnership: () => true,
    getIntegration: async () =>
      ({
        id: 'integration-123',
        integration_status: 'active',
        platform_installation_id: 'installation-123',
        repositories: [{ id: 1, full_name: 'kilo/repo', name: 'repo', private: true }],
      }) as never,
    trackingExtras: () => ({}),
  });
}

function createHandlersWithIntegrationFields(integration: Record<string, unknown>) {
  return createSecurityAgentHandlers({
    resolveOwner: () => ({
      type: 'org',
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      userId: 'user-123',
    }),
    resolveSecurityOwner: () => ({ organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
    resolveResourceId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    verifyFindingOwnership: () => true,
    getIntegration: async () => integration as never,
    trackingExtras: () => ({}),
  });
}

function createHandlersWithUnhealthyStatusIntegration(
  githubAppType: 'standard' | 'lite' | null = null
) {
  return createSecurityAgentHandlers({
    resolveOwner: () => ({
      type: 'org',
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      userId: 'user-123',
    }),
    resolveSecurityOwner: () => ({ organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
    resolveResourceId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    verifyFindingOwnership: () => true,
    getIntegration: async () => null,
    getStatusIntegration: async () =>
      ({
        id: 'integration-123',
        integration_status: 'active',
        platform_installation_id: 'installation-123',
        permissions: { dependabot_alerts: 'read' },
        github_app_type: githubAppType,
        auth_invalid_at: '2026-06-25 18:00:00+00',
        auth_invalid_reason: 'installation_token_auth_failed',
      }) as never,
    trackingExtras: () => ({}),
  });
}

function createPersonalHandlers() {
  return createSecurityAgentHandlers({
    resolveOwner: () => ({ type: 'user', id: 'user-123', userId: 'user-123' }),
    resolveSecurityOwner: () => ({ userId: 'user-123' }),
    resolveResourceId: () => 'user-123',
    verifyFindingOwnership: () => true,
    getIntegration: async () =>
      ({
        id: 'integration-123',
        integration_status: 'active',
        platform_installation_id: 'installation-123',
        repositories: [],
      }) as never,
    trackingExtras: () => ({}),
  });
}

function createOrganizationTrackingHandlers() {
  return createSecurityAgentHandlers<{ organizationId: string }>({
    resolveOwner: (ctx, input) => ({
      type: 'org',
      id: input.organizationId,
      userId: ctx.user.id,
    }),
    resolveSecurityOwner: (_ctx, input) => ({ organizationId: input.organizationId }),
    resolveResourceId: (_ctx, input) => input.organizationId,
    verifyFindingOwnership: (finding, _ctx, input) =>
      finding.owned_by_organization_id === input.organizationId,
    getIntegration: async () =>
      ({
        id: 'integration-123',
        integration_status: 'active',
        platform_installation_id: 'installation-123',
        repositories: [],
      }) as never,
    trackingExtras: (_ctx, input) => ({ organizationId: input.organizationId }),
  });
}

const context = {
  user: {
    id: 'user-123',
    google_user_email: 'owner@example.com',
    google_user_name: 'Owner Example',
    is_admin: false,
  },
} as never;

describe('getPermissionStatus', () => {
  it('uses the status integration to preserve reauthorization details', async () => {
    await expect(
      createHandlersWithUnhealthyStatusIntegration().getPermissionStatus({
        ctx: context,
        input: {},
      })
    ).resolves.toEqual({
      hasIntegration: true,
      integrationId: 'integration-123',
      hasPermissions: false,
      reauthorizeUrl: 'https://github.com/apps/kilocode/installations/installation-123',
      authInvalidAt: '2026-06-25 18:00:00+00',
      authInvalidReason: 'installation_token_auth_failed',
    });
    expect(mockGetReauthorizeUrl).toHaveBeenCalledWith('installation-123', 'standard');
  });

  it('passes the integration lite app type into reauthorization URL generation', async () => {
    await createHandlersWithUnhealthyStatusIntegration('lite').getPermissionStatus({
      ctx: context,
      input: {},
    });

    expect(mockGetReauthorizeUrl).toHaveBeenCalledWith('installation-123', 'lite');
  });
});

describe('trackUiInteraction', () => {
  it('tracks an allowlisted interaction with authenticated personal identity', async () => {
    await expect(
      createPersonalHandlers().trackUiInteraction.handler({
        ctx: context,
        input: { interaction: 'finding_detail_opened' },
      })
    ).resolves.toEqual({ success: true });

    expect(mockTrackSecurityAgentUiInteraction).toHaveBeenCalledWith({
      distinctId: 'user-123',
      userId: 'user-123',
      organizationId: undefined,
      interaction: 'finding_detail_opened',
    });
  });

  it('uses trusted organization context from the router input', async () => {
    await createOrganizationTrackingHandlers().trackUiInteraction.handler({
      ctx: context,
      input: {
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        interaction: 'settings_automation_viewed',
      },
    });

    expect(mockTrackSecurityAgentUiInteraction).toHaveBeenCalledWith({
      distinctId: 'user-123',
      userId: 'user-123',
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      interaction: 'settings_automation_viewed',
    });
  });

  it('rejects unsupported interaction values at the schema boundary', () => {
    expect(
      createPersonalHandlers().trackUiInteraction.inputSchema.safeParse({
        interaction: 'finding_exported',
      }).success
    ).toBe(false);
  });

  it('does not write UI interactions to database or audit storage', async () => {
    await createPersonalHandlers().trackUiInteraction.handler({
      ctx: context,
      input: { interaction: 'findings_filtered' },
    });

    expect(mockSaveSecurityAgentConfigWithRevision).not.toHaveBeenCalled();
    expect(mockSetSecurityAgentEnabled).not.toHaveBeenCalled();
    expect(mockCreateSecurityAuditLog).not.toHaveBeenCalled();
    expect(mockLogSecurityAudit).not.toHaveBeenCalled();
  });
});

describe('getRepositories', () => {
  it('includes Dependabot alerts availability for each repository', async () => {
    mockCheckDependabotAlertsAvailability.mockResolvedValueOnce([{ id: 1, status: 'disabled' }]);

    await expect(
      createHandlers().getRepositories.handler({ ctx: context, input: {} })
    ).resolves.toEqual([
      {
        id: 1,
        fullName: 'kilo/repo',
        name: 'repo',
        private: true,
        dependabotAlerts: 'disabled',
      },
    ]);

    expect(mockCheckDependabotAlertsAvailability).toHaveBeenCalledWith(
      'installation-123',
      'standard',
      [
        {
          id: 1,
          fullName: 'kilo/repo',
          name: 'repo',
          private: true,
        },
      ],
      'integration-123'
    );
  });

  it('keeps repository selection available when the availability check fails', async () => {
    mockCheckDependabotAlertsAvailability.mockRejectedValueOnce(new Error('GitHub unavailable'));

    await expect(
      createHandlers().getRepositories.handler({ ctx: context, input: {} })
    ).resolves.toEqual([expect.objectContaining({ id: 1, dependabotAlerts: 'unknown' })]);
  });

  it('skips the Dependabot availability probe when includeDependabotAlerts is false', async () => {
    await expect(
      createHandlers().getRepositories.handler({
        ctx: context,
        input: { includeDependabotAlerts: false },
      })
    ).resolves.toEqual([
      {
        id: 1,
        fullName: 'kilo/repo',
        name: 'repo',
        private: true,
        dependabotAlerts: 'unknown',
      },
    ]);

    expect(mockCheckDependabotAlertsAvailability).not.toHaveBeenCalled();
  });

  it('still probes when includeDependabotAlerts is true', async () => {
    mockCheckDependabotAlertsAvailability.mockResolvedValueOnce([{ id: 1, status: 'enabled' }]);

    await expect(
      createHandlers().getRepositories.handler({
        ctx: context,
        input: { includeDependabotAlerts: true },
      })
    ).resolves.toEqual([expect.objectContaining({ id: 1, dependabotAlerts: 'enabled' })]);
    expect(mockCheckDependabotAlertsAvailability).toHaveBeenCalledTimes(1);
  });
});

describe('getRepositoryCount', () => {
  it('reports no repositories without an active integration', async () => {
    const handlers = createSecurityAgentHandlers({
      resolveOwner: () => ({
        type: 'org',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        userId: 'user-123',
      }),
      resolveSecurityOwner: () => ({ organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
      resolveResourceId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      verifyFindingOwnership: () => true,
      getIntegration: async () => null,
      trackingExtras: () => ({}),
    });

    await expect(handlers.getRepositoryCount({ ctx: context, input: {} })).resolves.toEqual({
      count: 0,
      hasRepositories: false,
    });
    expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    expect(mockCheckDependabotAlertsAvailability).not.toHaveBeenCalled();
  });

  it('counts the stored snapshot without provider reads or writes', async () => {
    await expect(createHandlers().getRepositoryCount({ ctx: context, input: {} })).resolves.toEqual(
      {
        count: 1,
        hasRepositories: true,
      }
    );

    expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    expect(mockCheckDependabotAlertsAvailability).not.toHaveBeenCalled();
  });

  it('refreshes an unsynchronized snapshot before counting', async () => {
    const fetched = [{ id: 9, full_name: 'kilo/late', name: 'late', private: false }];
    mockFetchGitHubRepositories.mockResolvedValue(fetched);
    mockUpdateRepositoriesForIntegration.mockResolvedValue();

    await expect(
      createHandlersWithRepositorySnapshot([], {
        repositories_synced_at: null,
      }).getRepositoryCount({
        ctx: context,
        input: {},
      })
    ).resolves.toEqual({ count: 1, hasRepositories: true });

    expect(mockFetchGitHubRepositories).toHaveBeenCalledWith(
      'installation-123',
      'standard',
      'integration-123'
    );
    expect(mockUpdateRepositoriesForIntegration).toHaveBeenCalledWith('integration-123', fetched);
    expect(mockCheckDependabotAlertsAvailability).not.toHaveBeenCalled();
  });

  it('does not settle an unreadable snapshot as empty when the refresh fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockFetchGitHubRepositories.mockRejectedValue(new Error('GitHub unavailable'));

    await expect(
      createHandlersWithRepositorySnapshot([
        { id: 'not-a-number', full_name: 'kilo/repo' },
      ]).getRepositoryCount({
        ctx: context,
        input: {},
      })
    ).rejects.toThrow('GitHub unavailable');

    expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe('getConfig', () => {
  it('marks new owners without config as setup state', async () => {
    await expect(createHandlers().getConfig({ ctx: context, input: {} })).resolves.toMatchObject({
      hasConfig: false,
      isEnabled: false,
    });
  });

  it('marks existing disabled config as configured', async () => {
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue({
      isEnabled: false,
      storedConfig: {},
      config: {
        sla_critical_days: 15,
        sla_high_days: 30,
        sla_medium_days: 45,
        sla_low_days: 90,
        sla_enabled: true,
        auto_sync_enabled: true,
        repository_selection_mode: 'selected',
        selected_repository_ids: [],
        model_slug: 'analysis-model',
        triage_model_slug: 'triage-model',
        analysis_model_slug: 'analysis-model',
        analysis_mode: 'auto',
        auto_dismiss_enabled: false,
        auto_dismiss_confidence_threshold: 'high',
        auto_analysis_enabled: false,
        auto_analysis_min_severity: 'high',
        auto_analysis_include_existing: false,
        auto_remediation_enabled: false,
        auto_remediation_min_severity: 'high',
        auto_remediation_include_existing: false,
        auto_remediation_enabled_at: null,
        remediation_model_slug: 'remediation-model',
        sla_notifications_enabled: false,
        sla_notification_min_severity: 'high',
        sla_notification_warning_days: 3,
        new_finding_notifications_enabled: false,
        new_finding_notification_min_severity: 'high',
      },
    });

    await expect(createHandlers().getConfig({ ctx: context, input: {} })).resolves.toMatchObject({
      hasConfig: true,
      isEnabled: false,
    });
  });

  it('pins the high-confidence automation defaults for legacy configs', async () => {
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue({
      isEnabled: true,
      storedConfig: {},
      config: {
        sla_critical_days: 15,
        sla_high_days: 30,
        sla_medium_days: 45,
        sla_low_days: 90,
        sla_enabled: true,
        auto_sync_enabled: true,
        repository_selection_mode: 'selected',
        selected_repository_ids: [],
        model_slug: 'analysis-model',
        analysis_mode: 'auto',
        auto_dismiss_enabled: false,
        auto_analysis_enabled: false,
        auto_analysis_include_existing: false,
        auto_remediation_enabled: false,
        auto_remediation_include_existing: false,
        auto_remediation_enabled_at: null,
        remediation_model_slug: 'remediation-model',
        sla_notifications_enabled: false,
        sla_notification_min_severity: 'high',
        sla_notification_warning_days: 3,
        new_finding_notifications_enabled: false,
        new_finding_notification_min_severity: 'high',
      },
    });

    await expect(createHandlers().getConfig({ ctx: context, input: {} })).resolves.toMatchObject({
      autoDismissConfidenceThreshold: 'high',
      autoAnalysisMinSeverity: 'high',
      autoRemediationMinSeverity: 'high',
      autoRemediationRequireApproval: false,
    });
  });

  it('reports the remediation default when the stored config only sets the analysis model', async () => {
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue({
      isEnabled: true,
      configRevision: 1,
      storedConfig: { analysis_model_slug: 'analysis-model' },
      config: parseSecurityAgentConfig({ analysis_model_slug: 'analysis-model' }),
    });

    await expect(createHandlers().getConfig({ ctx: context, input: {} })).resolves.toMatchObject({
      analysisModelSlug: 'analysis-model',
      remediationModelSlug: 'kilo-auto/efficient',
    });
  });
});

describe('setEnabled', () => {
  const acceptedSync = {
    accepted: true as const,
    commandId,
    runId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    messageId: 'enable-sync-message-123',
  };
  const orgScopeResourceKey = 'security:manual_sync:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:*';

  function storedConfig(
    overrides: {
      repositorySelectionMode?: 'all' | 'selected';
      selectedRepositoryIds?: number[];
    } = {}
  ) {
    return {
      isEnabled: true,
      configRevision: 2,
      storedConfig: {},
      config: {
        repository_selection_mode: overrides.repositorySelectionMode ?? 'all',
        selected_repository_ids: overrides.selectedRepositoryIds ?? [],
      },
    };
  }

  function createHandlersWithRepositories(repositories: { id: number; full_name: string }[]) {
    return createSecurityAgentHandlers({
      resolveOwner: () => ({
        type: 'org',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        userId: 'user-123',
      }),
      resolveSecurityOwner: () => ({ organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
      resolveResourceId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      verifyFindingOwnership: () => true,
      getIntegration: async () =>
        ({
          id: 'integration-123',
          integration_status: 'active',
          platform_installation_id: 'installation-123',
          repositories: repositories.map(repository => ({
            ...repository,
            name: repository.full_name.split('/')[1],
            private: true,
          })),
        }) as never,
      trackingExtras: () => ({}),
    });
  }

  function admitSyncLedgerRow() {
    mockAdmitOperation.mockResolvedValue({
      admission: 'admitted',
      row: {
        id: 'ledger-row-id',
        intent: 'manual_sync',
        resource_key: orgScopeResourceKey,
        taxonomy: 'reconcile-first',
        status: 'admitted',
        outcome_code: null,
        canonical_result: null,
        admitted_at: '2026-06-17T10:00:00.000Z',
        settled_at: null,
        lease_expires_at: '2026-06-17T10:02:00.000Z',
        expires_at: '2026-07-17T10:00:00.000Z',
      },
    });
  }

  it.each([
    { repositorySelectionMode: 'all' as const, selectedRepositoryIds: [] },
    { repositorySelectionMode: 'selected' as const, selectedRepositoryIds: [1] },
  ])('returns initial sync in $repositorySelectionMode mode', async selection => {
    admitSyncLedgerRow();
    mockSubmitManualSecuritySync.mockResolvedValue(acceptedSync);

    await expect(
      createHandlers().setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, ...selection },
      })
    ).resolves.toEqual({
      success: true,
      initialSync: acceptedSync,
      initialSyncAdmissionFailed: false,
    });
    expect(mockSaveSecurityAgentConfigWithRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: null,
        isEnabled: true,
        config: {
          repository_selection_mode: selection.repositorySelectionMode,
          selected_repository_ids: selection.selectedRepositoryIds,
        },
      })
    );
    expect(mockSubmitManualSecuritySync).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: 'enable_initial_sync',
        operationKey: expect.stringMatching(/^enable_sync:[0-9a-f]{64}$/),
      })
    );
  });

  it('keeps the stored selection when an enable repeats it', async () => {
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue(storedConfig());

    await expect(
      createHandlers().setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'all', selectedRepositoryIds: [] },
      })
    ).resolves.toEqual({ success: true });

    expect(mockSaveSecurityAgentConfigWithRevision).not.toHaveBeenCalled();
    expect(mockAdmitOperation).not.toHaveBeenCalled();
    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
    expect(mockTrackSecurityAgentEnabled).not.toHaveBeenCalled();
    expect(mockLogSecurityAudit).not.toHaveBeenCalled();
  });

  it('submits one sync when the effective repositories change', async () => {
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue(
      storedConfig({ repositorySelectionMode: 'selected', selectedRepositoryIds: [1] })
    );
    admitSyncLedgerRow();
    mockSubmitManualSecuritySync.mockResolvedValue(acceptedSync);

    await expect(
      createHandlersWithRepositories([
        { id: 1, full_name: 'kilo/repo' },
        { id: 2, full_name: 'kilo/other' },
      ]).setEnabled.handler({
        ctx: context,
        input: {
          isEnabled: true,
          repositorySelectionMode: 'selected',
          selectedRepositoryIds: [1, 2],
        },
      })
    ).resolves.toEqual({
      success: true,
      initialSync: acceptedSync,
      initialSyncAdmissionFailed: false,
    });

    expect(mockSubmitManualSecuritySync).toHaveBeenCalledTimes(1);
    expect(mockSaveSecurityAgentConfigWithRevision).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRevision: 2, isEnabled: true })
    );
  });

  it('saves a new selection mode without a sync when the repositories match', async () => {
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue(
      storedConfig({ repositorySelectionMode: 'selected', selectedRepositoryIds: [1] })
    );

    await expect(
      createHandlers().setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'all', selectedRepositoryIds: [1] },
      })
    ).resolves.toEqual({
      success: true,
      initialSync: undefined,
      initialSyncAdmissionFailed: false,
    });

    expect(mockSaveSecurityAgentConfigWithRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        config: { repository_selection_mode: 'all', selected_repository_ids: [1] },
      })
    );
    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
  });

  it('submits one sync for a re-enable after disable', async () => {
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue({
      ...storedConfig(),
      isEnabled: false,
    });
    admitSyncLedgerRow();
    mockSubmitManualSecuritySync.mockResolvedValue(acceptedSync);

    await expect(
      createHandlers().setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'all', selectedRepositoryIds: [] },
      })
    ).resolves.toMatchObject({ success: true, initialSyncAdmissionFailed: false });

    expect(mockSubmitManualSecuritySync).toHaveBeenCalledTimes(1);
    expect(mockSaveSecurityAgentConfigWithRevision).toHaveBeenCalledWith(
      expect.objectContaining({ expectedRevision: 2, isEnabled: true })
    );
  });

  it('returns partial success when the sync ledger reports an in-flight command', async () => {
    admitSyncLedgerRow();
    mockAdmitOperation.mockResolvedValue({
      admission: 'duplicate_in_flight',
      row: {
        id: 'ledger-row-id',
        intent: 'manual_sync',
        resource_key: orgScopeResourceKey,
        taxonomy: 'reconcile-first',
        status: 'admitted',
        outcome_code: null,
        canonical_result: null,
        admitted_at: '2026-06-17T10:00:00.000Z',
        settled_at: null,
        lease_expires_at: '2026-06-17T10:02:00.000Z',
        expires_at: '2026-07-17T10:00:00.000Z',
      },
    });

    await expect(
      createHandlers().setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'all', selectedRepositoryIds: [] },
      })
    ).resolves.toEqual({
      success: true,
      initialSync: undefined,
      initialSyncAdmissionFailed: true,
    });

    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
  });

  it('reports partial success when initial sync admission fails after enable', async () => {
    admitSyncLedgerRow();
    mockSubmitManualSecuritySync.mockRejectedValue(new Error('queue unavailable'));

    await expect(
      createHandlers().setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'all', selectedRepositoryIds: [] },
      })
    ).resolves.toEqual({
      success: true,
      initialSync: undefined,
      initialSyncAdmissionFailed: true,
    });
  });

  it('propagates a stale config revision instead of submitting a sync', async () => {
    mockSaveSecurityAgentConfigWithRevision.mockRejectedValue(
      new TRPCError({
        code: 'CONFLICT',
        message:
          'This configuration changed in another tab. Review the latest settings and save again.',
      })
    );

    await expect(
      createHandlers().setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'all', selectedRepositoryIds: [] },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
    expect(mockSetSecurityAgentEnabled).not.toHaveBeenCalled();
  });

  it('disables without writing the selection or submitting a sync', async () => {
    await expect(
      createHandlers().setEnabled.handler({
        ctx: context,
        input: { isEnabled: false },
      })
    ).resolves.toEqual({ success: true });

    expect(mockSetSecurityAgentEnabled).toHaveBeenCalledWith(
      {
        type: 'org',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        userId: 'user-123',
      },
      false
    );
    expect(mockSaveSecurityAgentConfigWithRevision).not.toHaveBeenCalled();
    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
  });

  it('refuses enabling with an empty selected repo set', async () => {
    await expect(
      createHandlers().setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'selected', selectedRepositoryIds: [] },
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Select at least one repository before enabling Security Agent.',
    });
    expect(mockSaveSecurityAgentConfigWithRevision).not.toHaveBeenCalled();
    expect(mockSetSecurityAgentEnabled).not.toHaveBeenCalled();
  });

  it('refuses enabling with all mode and zero integration repos', async () => {
    await expect(
      createPersonalHandlers().setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'all', selectedRepositoryIds: [] },
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Select at least one repository before enabling Security Agent.',
    });
    expect(mockSaveSecurityAgentConfigWithRevision).not.toHaveBeenCalled();
    expect(mockSetSecurityAgentEnabled).not.toHaveBeenCalled();
  });
});

describe('saveConfig', () => {
  it('delegates to the CAS save and returns the queued count', async () => {
    mockSaveSecurityAgentConfigWithRevision.mockResolvedValue({
      newRevision: 2,
      existingFindingsQueuedCount: 4,
    });

    await expect(
      createHandlers().saveConfig.handler({
        ctx: context,
        input: {
          expectedRevision: 1,
          autoAnalysisEnabled: true,
          autoAnalysisIncludeExisting: true,
        },
      })
    ).resolves.toMatchObject({ success: true, existingFindingsQueuedCount: 4 });

    expect(mockSaveSecurityAgentConfigWithRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 1,
        enqueueAnalysis: {
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          minSeverity: 'high',
        },
      })
    );
  });

  it('leaves the enabled state to the enable transition on a settings save', async () => {
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue({
      isEnabled: false,
      configRevision: 3,
      storedConfig: {},
      config: { sla_notification_min_severity: 'high' },
    });
    mockSaveSecurityAgentConfigWithRevision.mockResolvedValue({ newRevision: 4 });

    await createHandlers().saveConfig.handler({
      ctx: context,
      input: { expectedRevision: 3, slaNotificationMinSeverity: 'critical' },
    });

    const [saveParams] = mockSaveSecurityAgentConfigWithRevision.mock.calls[0] ?? [];
    expect(saveParams).not.toHaveProperty('isEnabled');
    expect(mockSetSecurityAgentEnabled).not.toHaveBeenCalled();
  });

  it('propagates a stale-revision CONFLICT without a success receipt', async () => {
    mockSaveSecurityAgentConfigWithRevision.mockRejectedValue(
      new TRPCError({ code: 'CONFLICT', message: 'stale revision' })
    );

    await expect(
      createHandlers().saveConfig.handler({
        ctx: context,
        input: { expectedRevision: 1 },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('maps autoRemediationRequireApproval to the snake_case config field', async () => {
    mockSaveSecurityAgentConfigWithRevision.mockResolvedValue({ newRevision: 2 });

    await createHandlers().saveConfig.handler({
      ctx: context,
      input: { expectedRevision: 1, autoRemediationRequireApproval: false },
    });

    expect(mockSaveSecurityAgentConfigWithRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ auto_remediation_require_approval: false }),
      })
    );
  });

  it('stores the remediation default when a save changes only the analysis model', async () => {
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue({
      isEnabled: true,
      configRevision: 3,
      storedConfig: {},
      config: parseSecurityAgentConfig({}),
    });
    mockSaveSecurityAgentConfigWithRevision.mockResolvedValue({ newRevision: 4 });

    await createHandlers().saveConfig.handler({
      ctx: context,
      input: { expectedRevision: 3, analysisModelSlug: 'analysis-model' },
    });

    expect(mockSaveSecurityAgentConfigWithRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          analysis_model_slug: 'analysis-model',
          remediation_model_slug: 'kilo-auto/efficient',
        }),
      })
    );
  });

  it('keeps a stored remediation model when a save omits it', async () => {
    const stored = parseSecurityAgentConfig({
      analysis_model_slug: 'analysis-model',
      remediation_model_slug: 'stored-remediation-model',
    });
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue({
      isEnabled: true,
      configRevision: 3,
      storedConfig: {
        analysis_model_slug: 'analysis-model',
        remediation_model_slug: 'stored-remediation-model',
      },
      config: stored,
    });
    mockSaveSecurityAgentConfigWithRevision.mockResolvedValue({ newRevision: 4 });

    await createHandlers().saveConfig.handler({
      ctx: context,
      input: { expectedRevision: 3, analysisModelSlug: 'next-analysis-model' },
    });

    expect(mockSaveSecurityAgentConfigWithRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          analysis_model_slug: 'next-analysis-model',
          remediation_model_slug: 'stored-remediation-model',
        }),
      })
    );
  });

  it('enqueues the include-existing remediation backlog when approval is turned off', async () => {
    mockSaveSecurityAgentConfigWithRevision.mockResolvedValue({ newRevision: 2 });
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue({
      isEnabled: true,
      storedConfig: {},
      config: {
        auto_remediation_enabled: true,
        auto_remediation_include_existing: true,
        auto_remediation_require_approval: true,
      },
    });

    // First save: auto-remediation and include-existing are already on, with
    // approval required. No bulk command is enqueued while approval is on.
    await createHandlers().saveConfig.handler({
      ctx: context,
      input: {
        expectedRevision: 1,
        autoRemediationEnabled: true,
        autoRemediationIncludeExisting: true,
        autoRemediationRequireApproval: true,
      },
    });
    expect(mockSaveSecurityAgentConfigWithRevision).toHaveBeenLastCalledWith(
      expect.objectContaining({ enqueueRemediation: undefined })
    );

    // Second save: approval turns off. The include-existing backlog is enqueued.
    await createHandlers().saveConfig.handler({
      ctx: context,
      input: { expectedRevision: 2, autoRemediationRequireApproval: false },
    });

    expect(mockSaveSecurityAgentConfigWithRevision).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enqueueRemediation: {
          owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
        },
      })
    );
  });

  it('marks the failed admission when the existing-findings submission fails', async () => {
    mockSaveSecurityAgentConfigWithRevision.mockResolvedValue({
      newRevision: 2,
      existingRemediationCommandId: commandId,
    });
    mockSubmitApplyAutoRemediation.mockRejectedValueOnce(new Error('worker unreachable'));
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        createHandlers().saveConfig.handler({
          ctx: context,
          input: { expectedRevision: 1 },
        })
      ).resolves.toEqual({ success: true, existingRemediationCommandId: commandId });

      expect(mockMarkApplyAutoRemediationCommandAdmissionFailed).toHaveBeenCalledWith(
        commandId,
        'Settings saved, but existing exploitable findings could not be queued.'
      );
      expect(mockLogSecurityAudit).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('keeps the save success when the admission-failure marking write throws', async () => {
    mockSaveSecurityAgentConfigWithRevision.mockResolvedValue({
      newRevision: 2,
      existingRemediationCommandId: commandId,
    });
    mockSubmitApplyAutoRemediation.mockRejectedValueOnce(new Error('worker unreachable'));
    mockMarkApplyAutoRemediationCommandAdmissionFailed.mockRejectedValueOnce(
      new Error('marking write failed')
    );
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        createHandlers().saveConfig.handler({
          ctx: context,
          input: { expectedRevision: 1 },
        })
      ).resolves.toEqual({ success: true, existingRemediationCommandId: commandId });

      expect(mockMarkApplyAutoRemediationCommandAdmissionFailed).toHaveBeenCalledWith(
        commandId,
        'Settings saved, but existing exploitable findings could not be queued.'
      );
      expect(mockLogSecurityAudit).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('autoDismissEligible', () => {
  it('attributes per-finding bulk dismissal events without writing aggregate finding activity', async () => {
    mockAutoDismissEligibleFindings.mockResolvedValue({ dismissed: 2, skipped: 1, errors: 0 });

    await expect(
      createHandlers().autoDismissEligible({ ctx: context, input: {} })
    ).resolves.toEqual({ dismissed: 2, skipped: 1, errors: 0 });

    expect(mockAutoDismissEligibleFindings).toHaveBeenCalledWith(
      { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      {
        type: 'customer_user',
        id: 'user-123',
        email: 'owner@example.com',
        name: 'Owner Example',
      }
    );
    expect(mockLogSecurityAudit).not.toHaveBeenCalled();
  });
});

describe('deleteFindingsByRepository', () => {
  it('propagates authoritative admin classification to deletion events', async () => {
    mockDeleteFindingsByRepository.mockResolvedValue({ deletedCount: 2 });
    const adminContext = {
      user: {
        id: 'user-123',
        google_user_email: 'operator@example.com',
        google_user_name: 'Owner Example',
        is_admin: true,
      },
    } as never;

    await expect(
      createHandlers().deleteFindingsByRepository.handler({
        ctx: adminContext,
        input: { repoFullName: 'kilo/repo' },
      })
    ).resolves.toEqual({ success: true, deletedCount: 2 });

    expect(mockDeleteFindingsByRepository).toHaveBeenCalledWith({
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      repoFullName: 'kilo/repo',
      actor: {
        type: 'kilo_admin',
        id: 'user-123',
        email: 'operator@example.com',
        name: 'Owner Example',
      },
    });
  });
});

describe('foreign findings', () => {
  it('answers a foreign finding exactly like an absent one', async () => {
    const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const handlers = createOrganizationTrackingHandlers();
    const answers = async () => [
      await handlers.getFinding
        .handler({ ctx: context, input: { id: findingId, organizationId: 'org-1' } })
        .catch((error: unknown) => error),
      await handlers.getAnalysis
        .handler({ ctx: context, input: { findingId, organizationId: 'org-1' } })
        .catch((error: unknown) => error),
    ];

    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      owned_by_organization_id: 'org-2',
    });
    const foreign = await answers();
    mockGetSecurityFindingById.mockResolvedValue(null);
    const absent = await answers();

    expect(foreign).toEqual(absent);
    expect(foreign).toEqual([
      expect.objectContaining({ code: 'NOT_FOUND', message: 'Security finding not found' }),
      expect.objectContaining({ code: 'NOT_FOUND', message: 'Security finding not found' }),
    ]);
  });
});

describe('getFindingStatuses', () => {
  it('delegates the requested ids to the owner-scoped status projection', async () => {
    const findingIds = [
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    ];
    const statuses = [
      {
        id: findingIds[0],
        status: 'open',
        analysisStatus: 'running',
        remediationStatus: null,
      },
      {
        id: findingIds[1],
        status: 'fixed',
        analysisStatus: 'completed',
        remediationStatus: 'running',
      },
    ];
    mockGetSecurityFindingStatuses.mockResolvedValue(statuses);

    await expect(
      createHandlers().getFindingStatuses.handler({ ctx: context, input: { findingIds } })
    ).resolves.toEqual(statuses);
    expect(mockGetSecurityFindingStatuses).toHaveBeenCalledWith({
      owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      findingIds,
    });
  });
});

describe('getAnalysis', () => {
  it('returns current finding state with analysis and remediation data', async () => {
    const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const finding = {
      id: findingId,
      status: 'ignored',
      ignored_reason: 'not_used',
      ignored_by: 'auto-sandbox',
      updated_at: '2026-06-17T11:45:00.000Z',
      analysis_status: 'completed',
      analysis_started_at: '2026-06-17T11:40:00.000Z',
      analysis_completed_at: '2026-06-17T11:44:59.000Z',
      analysis_error: null,
      analysis: { analyzedAt: '2026-06-17T11:44:59.000Z' },
      session_id: 'session-123',
      cli_session_id: 'cli-session-123',
    };
    const decoratedFinding = {
      ...finding,
      remediationSummary: null,
      remediationCapability: {
        canStart: false,
        startReason: 'finding_not_open',
        canRetry: false,
        retryReason: 'finding_not_open',
        canCancel: false,
        cancelAttemptId: null,
      },
    };
    mockGetSecurityFindingById.mockResolvedValue(finding);
    mockDecorateFindingWithRemediation.mockResolvedValue(decoratedFinding);

    await expect(
      createHandlers().getAnalysis.handler({ ctx: context, input: { findingId } })
    ).resolves.toMatchObject({
      findingState: {
        status: 'ignored',
        ignoredReason: 'not_used',
        ignoredBy: 'auto-sandbox',
        updatedAt: '2026-06-17T11:45:00.000Z',
      },
      status: 'completed',
      remediationCapability: { startReason: 'finding_not_open' },
    });
  });
});

describe('getAnalysis remediation timeline', () => {
  const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  const finding = {
    id: findingId,
    status: 'open',
    ignored_reason: null,
    ignored_by: null,
    fixed_at: null,
    updated_at: '2026-06-17T11:45:00.000Z',
    analysis_status: 'completed',
    analysis_started_at: '2026-06-17T11:40:00.000Z',
    analysis_completed_at: '2026-06-17T11:44:59.000Z',
    analysis_error: null,
    analysis: { analyzedAt: '2026-06-17T11:44:59.000Z' },
    session_id: 'session-123',
    cli_session_id: 'cli-session-123',
  };
  const decoratedFinding = {
    ...finding,
    remediationSummary: null,
    remediationCapability: {
      canStart: false,
      startReason: 'finding_not_open',
      canRetry: false,
      retryReason: 'finding_not_open',
      canCancel: false,
      cancelAttemptId: null,
    },
  };

  async function insertAuditRow(
    action: SecurityAuditLogAction,
    occurredAt: string | null,
    createdAt: string
  ) {
    await db.insert(security_audit_log).values({
      owned_by_organization_id: orgId,
      owned_by_user_id: null,
      action,
      resource_type: 'security_finding',
      resource_id: findingId,
      finding_id: findingId,
      occurred_at: occurredAt,
      created_at: createdAt,
    });
  }

  beforeEach(async () => {
    await db
      .insert(organizations)
      .values({ id: orgId, name: 'Timeline Test Org' })
      .onConflictDoNothing();
    await db.delete(security_audit_log).where(eq(security_audit_log.finding_id, findingId));
    mockGetSecurityFindingById.mockResolvedValue(finding);
    mockDecorateFindingWithRemediation.mockResolvedValue(decoratedFinding);
  });

  afterAll(async () => {
    await db.delete(security_audit_log).where(eq(security_audit_log.finding_id, findingId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  });

  it('orders remediation events ascending by occurred_at with created_at fallback and normalizes to UTC ISO', async () => {
    await insertAuditRow(
      SecurityAuditLogAction.RemediationQueued,
      '2026-04-29 01:16:12.945+00',
      '2026-04-29 01:16:12.945+00'
    );
    await insertAuditRow(
      SecurityAuditLogAction.RemediationPrOpened,
      null,
      '2026-04-29 02:00:00.000+00'
    );
    await insertAuditRow(
      SecurityAuditLogAction.RemediationFailed,
      '2026-04-29 01:30:00.000+00',
      '2026-04-29 01:30:00.000+00'
    );

    const result = await createHandlers().getAnalysis.handler({
      ctx: context,
      input: { findingId },
    });

    expect(result.remediationTimeline).toEqual([
      { action: 'security.remediation.queued', occurredAt: '2026-04-29T01:16:12.945Z' },
      { action: 'security.remediation.failed', occurredAt: '2026-04-29T01:30:00.000Z' },
      { action: 'security.remediation.pr_opened', occurredAt: '2026-04-29T02:00:00.000Z' },
    ]);
  });

  it('returns only remediation actions, not finding lifecycle actions', async () => {
    await insertAuditRow(
      SecurityAuditLogAction.FindingCreated,
      '2026-04-29 01:00:00.000+00',
      '2026-04-29 01:00:00.000+00'
    );
    await insertAuditRow(
      SecurityAuditLogAction.RemediationQueued,
      '2026-04-29 01:10:00.000+00',
      '2026-04-29 01:10:00.000+00'
    );

    const result = await createHandlers().getAnalysis.handler({
      ctx: context,
      input: { findingId },
    });

    expect(result.remediationTimeline.map(event => event.action)).toEqual([
      'security.remediation.queued',
    ]);
  });

  it('bounds the timeline to the most recent 100 events while keeping ascending order', async () => {
    const occurredAt = (index: number) => {
      const at = new Date(Date.UTC(2026, 3, 29, 1, 0, index));
      return at.toISOString().replace('T', ' ').replace('Z', '+00');
    };
    await db.insert(security_audit_log).values(
      Array.from({ length: 105 }, (_, index) => ({
        owned_by_organization_id: orgId,
        owned_by_user_id: null,
        action: SecurityAuditLogAction.RemediationQueued,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: occurredAt(index),
        created_at: occurredAt(index),
      }))
    );

    const result = await createHandlers().getAnalysis.handler({
      ctx: context,
      input: { findingId },
    });

    expect(result.remediationTimeline).toHaveLength(100);
    expect(result.remediationTimeline[0]).toEqual({
      action: 'security.remediation.queued',
      occurredAt: '2026-04-29T01:00:05.000Z',
    });
    expect(result.remediationTimeline[99]).toEqual({
      action: 'security.remediation.queued',
      occurredAt: '2026-04-29T01:01:44.000Z',
    });
    const timestamps = result.remediationTimeline.map(event => event.occurredAt);
    expect(timestamps).toEqual([...timestamps].sort());
  });

  it('returns an empty timeline when no remediation audit rows exist, keeping the original shape valid', async () => {
    const result = await createHandlers().getAnalysis.handler({
      ctx: context,
      input: { findingId },
    });

    expect(result.remediationTimeline).toEqual([]);
    expect(result).toMatchObject({
      findingState: { status: 'open' },
      status: 'completed',
      remediationAttempts: [],
      remediationAttemptsHasMore: false,
    });
  });

  it('returns remediation history truncation metadata', async () => {
    mockGetRemediationAttemptHistory.mockResolvedValue({
      attempts: [{ id: 'attempt-1' }],
      hasMore: true,
    });

    const result = await createHandlers().getAnalysis.handler({
      ctx: context,
      input: { findingId },
    });

    expect(result).toMatchObject({
      remediationAttempts: [{ id: 'attempt-1' }],
      remediationAttemptsHasMore: true,
    });
  });

  it('selects the deterministic boundary when occurred_at and created_at tie', async () => {
    const effectiveAt = '2026-04-29 03:00:00.000+00';
    await db.insert(security_audit_log).values(
      Array.from({ length: 105 }, (_, index) => ({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        owned_by_organization_id: orgId,
        owned_by_user_id: null,
        action:
          index % 2 === 0
            ? SecurityAuditLogAction.RemediationQueued
            : SecurityAuditLogAction.RemediationFailed,
        resource_type: 'security_finding',
        resource_id: findingId,
        finding_id: findingId,
        occurred_at: effectiveAt,
        created_at: effectiveAt,
      }))
    );

    const result = await createHandlers().getAnalysis.handler({
      ctx: context,
      input: { findingId },
    });

    expect(result.remediationTimeline).toHaveLength(100);
    const expectedActions = Array.from({ length: 100 }, (_, offset) => {
      const index = offset + 5;
      return index % 2 === 0 ? 'security.remediation.queued' : 'security.remediation.failed';
    });
    expect(result.remediationTimeline.map(event => event.action)).toEqual(expectedActions);
  });
});

describe('setEnabled precondition markers', () => {
  it('marks the refusal that gates enabling without the Dependabot permission', async () => {
    mockHasSecurityReviewPermissions.mockReturnValue(false);

    const error = await createHandlers()
      .setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'all', selectedRepositoryIds: [] },
      })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(TRPCError);
    // The English sentence stays the web surface's copy; the code is what a
    // device maps onto its own catalog copy.
    expect(error).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'GitHub App does not have vulnerability_alerts permission',
    });
    expect(causeUpstreamCode(error)).toBe(SECURITY_SYNC_PRECONDITION_CODES.missingPermission);
    expect(mockSaveSecurityAgentConfigWithRevision).not.toHaveBeenCalled();
  });

  it('lets a disable through without the Dependabot permission', async () => {
    mockHasSecurityReviewPermissions.mockReturnValue(false);

    await expect(
      createHandlers().setEnabled.handler({ ctx: context, input: { isEnabled: false } })
    ).resolves.toEqual({ success: true });
  });

  it('marks the refusal that gates enabling with no repository in scope', async () => {
    const orgError = await createHandlers()
      .setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'selected', selectedRepositoryIds: [] },
      })
      .catch((thrown: unknown) => thrown);

    expect(orgError).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Select at least one repository before enabling Security Agent.',
    });
    expect(causeUpstreamCode(orgError)).toBe(SECURITY_SYNC_PRECONDITION_CODES.noRepositories);

    // The personal router runs the same handler, so it marks the refusal too.
    const personalError = await createPersonalHandlers()
      .setEnabled.handler({
        ctx: context,
        input: { isEnabled: true, repositorySelectionMode: 'all', selectedRepositoryIds: [] },
      })
      .catch((thrown: unknown) => thrown);
    expect(causeUpstreamCode(personalError)).toBe(SECURITY_SYNC_PRECONDITION_CODES.noRepositories);

    expect(mockSaveSecurityAgentConfigWithRevision).not.toHaveBeenCalled();
    expect(mockSetSecurityAgentEnabled).not.toHaveBeenCalled();
  });
});

describe('triggerSync precondition markers', () => {
  it('marks a rejection with no repository in the sync scope', async () => {
    const error = await createHandlersWithIntegrationFields({
      id: 'integration-123',
      integration_status: 'active',
      platform_installation_id: 'installation-123',
      repositories: [],
    })
      .triggerSync.handler({ ctx: context, input: {} })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(TRPCError);
    expect(error).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'No repositories configured for security reviews',
    });
    // `upstreamCode` is the value the mobile ledger maps onto translated copy;
    // the English message stays for the web surface.
    expect(causeUpstreamCode(error)).toBe(SECURITY_SYNC_PRECONDITION_CODES.noRepositories);
  });

  it('marks a rejection caused by a missing or inactive integration', async () => {
    const error = await createHandlersWithUnhealthyStatusIntegration()
      .triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
      .catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'GitHub integration not found or inactive',
    });
    expect(causeUpstreamCode(error)).toBe(SECURITY_SYNC_PRECONDITION_CODES.integrationInactive);
  });

  it('marks a missing permission rejection without changing its message', async () => {
    mockHasSecurityReviewPermissions.mockReturnValue(false);

    const error = await createHandlers()
      .triggerSync.handler({ ctx: context, input: {} })
      .catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'GitHub App does not have vulnerability_alerts permission',
    });
    expect(causeUpstreamCode(error)).toBe(SECURITY_SYNC_PRECONDITION_CODES.missingPermission);
  });

  it('marks a repository outside the integration as a canonical upstream rejection', async () => {
    const error = await createHandlers()
      .triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/missing' } })
      .catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({
      code: 'FORBIDDEN',
      message: 'Repository not found in your GitHub integration',
    });
    expect(causeUpstreamCode(error)).toBe(SECURITY_GITHUB_REPOSITORY_NOT_FOUND_CODE);
  });
});

describe('dismissFinding precondition markers', () => {
  const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('marks a rejection caused by a missing or inactive integration', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: findingId, source: 'dependabot' });

    const error = await createHandlersWithUnhealthyStatusIntegration()
      .dismissFinding.handler({ ctx: context, input: { findingId, reason: 'not_used' } })
      .catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'GitHub integration not found or inactive',
    });
    expect(causeUpstreamCode(error)).toBe(SECURITY_SYNC_PRECONDITION_CODES.integrationInactive);
  });

  it('marks a rejection caused by a missing installation id', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: findingId, source: 'dependabot' });

    const error = await createHandlersWithIntegrationFields({
      id: 'integration-123',
      integration_status: 'active',
      platform_installation_id: null,
    })
      .dismissFinding.handler({ ctx: context, input: { findingId, reason: 'not_used' } })
      .catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'GitHub installation ID not found',
    });
    expect(causeUpstreamCode(error)).toBe(SECURITY_SYNC_PRECONDITION_CODES.integrationInactive);
  });
});

/** The stable code the tRPC error formatter exposes as `data.upstreamCode`. */
function causeUpstreamCode(error: unknown): string | undefined {
  const cause = error instanceof TRPCError ? error.cause : undefined;
  return cause instanceof UpstreamApiError ? cause.upstreamCode : undefined;
}

describe('queue-backed handlers', () => {
  it('returns sync command correlation', async () => {
    mockSubmitManualSecuritySync.mockResolvedValue({
      accepted: true,
      commandId,
      runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      messageId: 'message-123',
    });

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toMatchObject({ success: true, accepted: true, commandId });
  });

  it('returns dismissal command correlation', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: 'finding-id', source: 'dependabot' });
    mockSubmitManualFindingDismissal.mockResolvedValue({
      accepted: true,
      commandId,
      runId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      messageId: 'dismiss-message-123',
    });

    await expect(
      createHandlers().dismissFinding.handler({
        ctx: context,
        input: {
          findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          reason: 'not_used',
        },
      })
    ).resolves.toMatchObject({ success: true, accepted: true, commandId });
    expect(mockSubmitManualFindingDismissal).toHaveBeenCalledWith(
      expect.objectContaining({ actor: { id: 'user-123', email: 'owner@example.com' } })
    );
  });

  it('returns manual analysis command correlation', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: 'finding-id' });
    mockTryReserveAnalysisStartSlot.mockResolvedValue({ reserved: true });
    mockSubmitManualAnalysisStart.mockResolvedValue({ queued: true, commandId });
    mockAdmitOperation.mockResolvedValue({
      admission: 'admitted',
      row: {
        id: 'ledger-row-id',
        intent: 'start_analysis',
        resource_key:
          'security:start_analysis:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    });

    await expect(
      createHandlers().startAnalysis.handler({
        ctx: context,
        input: { findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      })
    ).resolves.toEqual({ success: true, queued: true, commandId });

    expect(mockTryReserveAnalysisStartSlot).toHaveBeenCalledWith(
      { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    );
    expect(mockReleaseAnalysisStartReservation).not.toHaveBeenCalled();
  });

  it('rejects a start when the owner is at the concurrent analysis cap', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: 'finding-id' });
    mockTryReserveAnalysisStartSlot.mockResolvedValue({
      reserved: false,
      reason: 'cap',
      currentCount: 3,
      limit: 3,
    });

    await expect(
      createHandlers().startAnalysis.handler({
        ctx: context,
        input: { findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });

    expect(mockSubmitManualAnalysisStart).not.toHaveBeenCalled();
  });

  it('rejects a start with a conflict when the finding is already in progress', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: 'finding-id' });
    mockTryReserveAnalysisStartSlot.mockResolvedValue({ reserved: false, reason: 'in_progress' });

    await expect(
      createHandlers().startAnalysis.handler({
        ctx: context,
        input: { findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(mockSubmitManualAnalysisStart).not.toHaveBeenCalled();
  });

  it('releases the reservation when the worker submission fails before acceptance', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: 'finding-id' });
    mockTryReserveAnalysisStartSlot.mockResolvedValue({ reserved: true });
    mockSubmitManualAnalysisStart.mockRejectedValue(new Error('worker unreachable'));
    mockAdmitOperation.mockResolvedValue({
      admission: 'admitted',
      row: {
        id: 'ledger-row-id',
        intent: 'start_analysis',
        resource_key:
          'security:start_analysis:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    });

    await expect(
      createHandlers().startAnalysis.handler({
        ctx: context,
        input: { findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      })
    ).rejects.toThrow('worker unreachable');

    expect(mockReleaseAnalysisStartReservation).toHaveBeenCalledWith(
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    );
  });

  it('keeps the reservation on an ambiguous submission outcome', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: 'finding-id' });
    mockTryReserveAnalysisStartSlot.mockResolvedValue({ reserved: true });
    mockSubmitManualAnalysisStart.mockRejectedValue(
      new TRPCError({ code: 'BAD_GATEWAY', message: 'ambiguous' })
    );
    mockAdmitOperation.mockResolvedValue({
      admission: 'admitted',
      row: {
        id: 'ledger-row-id',
        intent: 'start_analysis',
        resource_key:
          'security:start_analysis:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    });

    await expect(
      createHandlers().startAnalysis.handler({
        ctx: context,
        input: { findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
      })
    ).rejects.toThrow("Couldn't confirm — check the security review before retrying.");

    expect(mockMarkReconcilePending).toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
    expect(mockReleaseAnalysisStartReservation).not.toHaveBeenCalled();
  });

  it('validates the owner cap for a restart without reserving a new slot', async () => {
    mockGetSecurityFindingById.mockResolvedValue({
      id: 'finding-id',
      analysis_status: 'running',
    });
    mockTryReserveAnalysisRestartSlot.mockResolvedValue({ reserved: true });
    mockSubmitManualAnalysisStart.mockResolvedValue({ queued: true, commandId });
    mockAdmitOperation.mockResolvedValue({
      admission: 'admitted',
      row: {
        id: 'ledger-row-id',
        intent: 'start_analysis',
        resource_key:
          'security:start_analysis:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
    });

    await expect(
      createHandlers().startAnalysis.handler({
        ctx: context,
        input: {
          findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          restartActive: true,
        },
      })
    ).resolves.toEqual({ success: true, queued: true, commandId });

    expect(mockTryReserveAnalysisRestartSlot).toHaveBeenCalledWith(
      { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    );
    expect(mockTryReserveAnalysisStartSlot).not.toHaveBeenCalled();
    expect(mockReleaseAnalysisStartReservation).not.toHaveBeenCalled();
    expect(mockSubmitManualAnalysisStart).toHaveBeenCalledWith(
      expect.objectContaining({ restartActive: true })
    );
  });

  it('rejects a restart when the owner is at the concurrent analysis cap', async () => {
    mockGetSecurityFindingById.mockResolvedValue({
      id: 'finding-id',
      analysis_status: 'running',
    });
    mockTryReserveAnalysisRestartSlot.mockResolvedValue({
      reserved: false,
      reason: 'cap',
      currentCount: 3,
      limit: 3,
    });

    await expect(
      createHandlers().startAnalysis.handler({
        ctx: context,
        input: {
          findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          restartActive: true,
        },
      })
    ).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });

    expect(mockSubmitManualAnalysisStart).not.toHaveBeenCalled();
  });

  it('rejects active restart requests after finding is no longer running', async () => {
    mockGetSecurityFindingById.mockResolvedValue({
      id: 'finding-id',
      analysis_status: 'completed',
    });

    await expect(
      createHandlers().startAnalysis.handler({
        ctx: context,
        input: {
          findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          restartActive: true,
        },
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Only a running Sandbox Analysis can be restarted',
    });

    expect(mockTryReserveAnalysisRestartSlot).not.toHaveBeenCalled();
    expect(mockSubmitManualAnalysisStart).not.toHaveBeenCalled();
  });
});

describe('security operation ledger (P1-A-08e)', () => {
  const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const commandId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const runId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const messageId = 'manual-sync-message-123';
  const operationKey = 'retry-safe-key-123';
  const accepted = { accepted: true as const, commandId, runId, messageId };

  function ledgerRow(overrides: Partial<OperationLedgerRow> = {}): OperationLedgerRow {
    return {
      id: 'ledger-row-id',
      operation_key: operationKey,
      domain: 'security',
      intent: 'manual_sync',
      kilo_user_id: 'user-123',
      organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      resource_key: `security:manual_sync:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:kilo/repo`,
      provider_ref: null,
      taxonomy: 'reconcile-first',
      status: 'admitted',
      outcome_code: null,
      canonical_result: null,
      admitted_at: '2026-06-17T10:00:00.000Z',
      settled_at: null,
      lease_expires_at: '2026-06-17T10:02:00.000Z',
      expires_at: '2026-07-17T10:00:00.000Z',
      ...overrides,
    };
  }

  it('admits a manual sync before submission and durably records the provider reference', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'admitted', row: ledgerRow() });
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).resolves.toEqual({ success: true, ...accepted });

    expect(mockAdmitOperation.mock.calls[0]?.[1]).toMatchObject({
      userId: 'user-123',
      orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      domain: 'security',
      intent: 'manual_sync',
      operationKey,
      resourceKey: `security:manual_sync:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:kilo/repo`,
      expectedIdentity: {
        intent: 'manual_sync',
        resourceKey: `security:manual_sync:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:kilo/repo`,
      },
      taxonomy: 'reconcile-first',
    });
    expect(mockRecordOperationAcceptance.mock.calls[0]?.[1]).toEqual({
      rowId: 'ledger-row-id',
      providerRef: commandId,
      canonicalResult: { commandId, runId, messageId },
    });
    expect(mockSubmitManualSecuritySync).toHaveBeenCalledTimes(1);
    expect(mockSubmitManualSecuritySync).toHaveBeenCalledWith(
      expect.objectContaining({ operationKey })
    );
  });

  it('admits a keyless manual sync under a minted key and submits with it', async () => {
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toEqual({ success: true, ...accepted });

    const request = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    expect(request.operationKey).toMatch(/^mt:manual_sync:[0-9a-f]{48}$/);
    expect(mockSubmitManualSecuritySync).toHaveBeenCalledWith(
      expect.objectContaining({ operationKey: request.operationKey })
    );
  });

  it('admits a keyless dismissal under a minted key and submits with it', async () => {
    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      source: 'dependabot',
      severity: 'high',
    });
    mockSubmitManualFindingDismissal.mockResolvedValue({
      ...accepted,
      messageId: 'dismiss-message-123',
    });

    await expect(
      createHandlers().dismissFinding.handler({
        ctx: context,
        input: { findingId, reason: 'not_used' },
      })
    ).resolves.toMatchObject({ success: true, accepted: true, commandId });

    const request = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    expect(request.operationKey).toMatch(/^mt:dismiss_finding:[0-9a-f]{48}$/);
    expect(mockSubmitManualFindingDismissal).toHaveBeenCalledWith(
      expect.objectContaining({ operationKey: request.operationKey })
    );
  });

  it('mints one key for two keyless syncs in a window and conflicts while the first is in flight', async () => {
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toEqual({ success: true, ...accepted });

    mockAdmitOperation.mockResolvedValue({ admission: 'duplicate_in_flight', row: ledgerRow() });

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'operation_in_progress' });

    const first = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    const second = mockAdmitOperation.mock.calls[1]?.[1] as { operationKey: string };
    expect(second.operationKey).toBe(first.operationKey);
    expect(mockSubmitManualSecuritySync).toHaveBeenCalledTimes(1);
  });

  it('replays a settled keyless sync without re-submitting', async () => {
    mockAdmitOperation.mockResolvedValue({
      admission: 'duplicate_settled',
      row: ledgerRow({
        status: 'completed',
        canonical_result: { commandId, runId, messageId },
      }),
    });

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toEqual({
      success: true,
      accepted: true,
      commandId,
      runId,
      messageId,
      replayed: true,
    });

    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
  });

  it('answers a repeat from the previous bucket while its row is live', async () => {
    mockGetOperation
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(ledgerRow({ id: 'ledger-row-previous', status: 'admitted' }));
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toEqual({ success: true, ...accepted });

    const previousBucketKey = mockGetOperation.mock.calls[1]?.[1] as { operationKey: string };
    const admitted = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    expect(admitted.operationKey).toMatch(/^mt:manual_sync:[0-9a-f]{48}$/);
    expect(admitted.operationKey).toBe(previousBucketKey.operationKey);
  });

  it("answers a retry in the current bucket from its own re-derived key, not the previous bucket's settled key", async () => {
    mockGetOperation
      .mockResolvedValueOnce(ledgerRow({ status: 'failed' }))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(
        ledgerRow({
          id: 'ledger-row-previous',
          status: 'completed',
          canonical_result: { commandId, runId, messageId },
        })
      );
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toEqual({ success: true, ...accepted });

    const admitted = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    expect(admitted.operationKey).toMatch(/^mt:manual_sync:[0-9a-f]{48}:r[0-9a-f]{16}$/);
    expect(mockSubmitManualSecuritySync).toHaveBeenCalledTimes(1);
  });

  it('mints the current bucket key when neither bucket holds a row', async () => {
    mockGetOperation.mockResolvedValue(null);
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toEqual({ success: true, ...accepted });

    const admitted = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    expect(admitted.operationKey).toMatch(/^mt:manual_sync:[0-9a-f]{48}$/);
    expect(mockSubmitManualSecuritySync).toHaveBeenCalledWith(
      expect.objectContaining({ operationKey: admitted.operationKey })
    );
  });

  it('answers a previous-bucket released submission with its re-derived key', async () => {
    mockGetOperation
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(ledgerRow({ id: 'ledger-row-previous', status: 'failed' }))
      .mockResolvedValueOnce(null);
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toEqual({ success: true, ...accepted });

    const admitted = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    expect(admitted.operationKey).toMatch(/^mt:manual_sync:[0-9a-f]{48}:r[0-9a-f]{16}$/);
  });

  it('re-derives the minted key past a released window and keeps the plain key when the window settled', async () => {
    mockGetOperation.mockResolvedValueOnce(ledgerRow({ status: 'failed' })).mockResolvedValue(null);
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toEqual({ success: true, ...accepted });

    const released = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    expect(released.operationKey).toMatch(/^mt:manual_sync:[0-9a-f]{48}:r[0-9a-f]{16}$/);

    mockGetOperation.mockResolvedValue(ledgerRow({ status: 'completed' }));
    mockAdmitOperation.mockClear();

    await createHandlers().triggerSync.handler({
      ctx: context,
      input: { repoFullName: 'kilo/repo' },
    });

    const settled = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    expect(settled.operationKey).toMatch(/^mt:manual_sync:[0-9a-f]{48}$/);
  });

  it('walks a chain of released windows so a repeated failure still yields a runnable key', async () => {
    mockGetOperation
      .mockResolvedValueOnce(ledgerRow({ id: 'ledger-row-first', status: 'failed' }))
      .mockResolvedValueOnce(ledgerRow({ id: 'ledger-row-second', status: 'failed' }))
      .mockResolvedValueOnce(null);
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toEqual({ success: true, ...accepted });

    const firstReleaseKey = mockGetOperation.mock.calls[1]?.[1] as { operationKey: string };
    const admitted = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    expect(admitted.operationKey).toMatch(/^mt:manual_sync:[0-9a-f]{48}:r[0-9a-f]{16}$/);
    expect(admitted.operationKey).not.toBe(firstReleaseKey.operationKey);
  });

  it('mints a distinct identity when a window has spent its release chain', async () => {
    mockGetOperation.mockResolvedValue(ledgerRow({ status: 'failed' }));
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({ ctx: context, input: { repoFullName: 'kilo/repo' } })
    ).resolves.toEqual({ success: true, ...accepted });

    const admitted = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    expect(admitted.operationKey).toMatch(
      /^mt:manual_sync:[0-9a-f]{48}(:r[0-9a-f]{16})*:x[0-9a-f]{8}$/
    );
    expect(mockSubmitManualSecuritySync).toHaveBeenCalledTimes(1);
  });

  // The Worker validates `operationKey` with `max(128)` (`services/security-sync/src/index.ts`),
  // and a key it rejects is a 400 the ledger treats as a definitive pre-acceptance rejection.
  // Each release step re-derives from the base identity, so the length is bounded by the intent
  // name and the chain depth does not add to it.
  it('keeps every admitted key inside the Worker input bound, whatever the chain has walked', async () => {
    mockGetOperation.mockResolvedValue(ledgerRow({ status: 'failed' }));
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);
    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      source: 'dependabot',
      severity: 'high',
    });
    mockSubmitManualFindingDismissal.mockResolvedValue({
      ...accepted,
      messageId: 'dismiss-message-123',
    });

    await createHandlers().triggerSync.handler({
      ctx: context,
      input: { repoFullName: 'kilo/repo' },
    });
    await createHandlers().dismissFinding.handler({
      ctx: context,
      input: { findingId, reason: 'not_used' },
    });

    const syncKey = mockAdmitOperation.mock.calls[0]?.[1] as { operationKey: string };
    const dismissKey = mockAdmitOperation.mock.calls[1]?.[1] as { operationKey: string };
    expect(syncKey.operationKey).toHaveLength(91);
    expect(dismissKey.operationKey).toHaveLength(95);
    for (const admitted of [syncKey, dismissKey]) {
      expect(admitted.operationKey.length).toBeLessThanOrEqual(128);
    }
    expect(mockSubmitManualSecuritySync).toHaveBeenCalledWith(
      expect.objectContaining({ operationKey: syncKey.operationKey })
    );
    expect(mockSubmitManualFindingDismissal).toHaveBeenCalledWith(
      expect.objectContaining({ operationKey: dismissKey.operationKey })
    );
  });

  it('replays a settled manual sync without re-submitting or re-tracking', async () => {
    mockAdmitOperation.mockResolvedValue({
      admission: 'duplicate_settled',
      row: ledgerRow({
        status: 'completed',
        canonical_result: { commandId, runId, messageId },
      }),
    });

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).resolves.toEqual({
      success: true,
      accepted: true,
      commandId,
      runId,
      messageId,
      replayed: true,
    });

    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
    expect(mockRecordOperationAcceptance).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('conflicts on an in-flight manual sync instead of re-submitting', async () => {
    mockAdmitOperation.mockResolvedValue({
      admission: 'duplicate_in_flight',
      row: ledgerRow(),
    });

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'operation_in_progress' });
    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
  });

  it('conflicts when a reconcile retry is already in progress', async () => {
    mockAdmitOperation.mockResolvedValue({
      admission: 'duplicate_reconcile_in_progress',
      row: ledgerRow({ status: 'reconcile_pending' }),
    });

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'operation_in_progress' });
    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
  });

  it('re-submits a manual sync takeover under the same key', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'takeover', row: ledgerRow() });
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).resolves.toEqual({ success: true, ...accepted });
    expect(mockSubmitManualSecuritySync).toHaveBeenCalledTimes(1);
    expect(mockRecordOperationAcceptance.mock.calls[0]?.[1]).toEqual({
      rowId: 'ledger-row-id',
      providerRef: commandId,
      canonicalResult: { commandId, runId, messageId },
    });
  });

  it('settles the row failed on a definitive pre-acceptance rejection', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'admitted', row: ledgerRow() });
    mockSubmitManualSecuritySync.mockRejectedValue(
      new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Security sync service request failed (status 400).',
      })
    );

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toThrow('status 400');

    const settleInput = mockSettleOperation.mock.calls[0]?.[1] as {
      rowId: string;
      status: string;
      outcomeCode: string;
      outboxEvent?: { eventName: string; properties: { outcome: string; intent: string } };
    };
    expect(settleInput).toMatchObject({
      rowId: 'ledger-row-id',
      status: 'failed',
      outcomeCode: 'pre_acceptance_rejected',
    });
    expect(settleInput?.outboxEvent?.eventName).toBe('security_command_settled');
    expect(settleInput?.outboxEvent?.properties).toMatchObject({
      intent: 'manual_sync',
      outcome: 'failed',
    });
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
  });

  it('marks the row reconcile_pending on ambiguous transport and surfaces a retryable conflict', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'admitted', row: ledgerRow() });
    mockSubmitManualSecuritySync.mockRejectedValue(
      new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'Could not reach the security sync service. Try again.',
      })
    );

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: "Couldn't confirm — check the security review before retrying.",
    });

    expect(mockMarkReconcilePending.mock.calls[0]?.[1]).toMatchObject({
      rowId: 'ledger-row-id',
    });
    const reconcileCall = mockMarkReconcilePending.mock.calls[0]?.[1] as {
      outboxEvent?: { eventName: string; properties: { outcome: string; intent: string } };
    };
    expect(reconcileCall?.outboxEvent?.eventName).toBe('security_command_settled');
    expect(reconcileCall?.outboxEvent?.properties).toMatchObject({
      intent: 'manual_sync',
      outcome: 'ambiguous',
    });
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('rejects cross-intent key reuse before honoring any outcome', async () => {
    mockAdmitOperation.mockResolvedValue({
      admission: 'admitted',
      row: ledgerRow({ intent: 'dismiss_finding' }),
    });

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'operation_key_reuse_mismatch',
    });
    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('refuses an admission stored in another organization scope', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'organization_mismatch' });

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'operation_key_reuse_mismatch',
    });
    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('refuses an admission that reports a mismatched identity before honoring any outcome', async () => {
    mockAdmitOperation.mockResolvedValue({
      admission: 'identity_mismatch',
      row: ledgerRow({ intent: 'dismiss_finding' }),
    });

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'operation_key_reuse_mismatch',
    });
    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('never returns a success receipt when the acceptance cannot be recorded', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'admitted', row: ledgerRow() });
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);
    mockRecordOperationAcceptance.mockRejectedValue(new Error('database unavailable'));

    let captured: unknown;
    try {
      await createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      });
      throw new Error('expected rejection');
    } catch (error) {
      captured = error;
    }
    expect(captured).toBeInstanceOf(TRPCError);
    expect((captured as TRPCError).code).toBe('INTERNAL_SERVER_ERROR');
    expect((captured as TRPCError).message).toBe(
      'The action completed, but we could not record the result. Please try again.'
    );
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('writes the acceptance through ONE atomic helper so a failed record leaves no partial state that could blind-duplicate', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'admitted', row: ledgerRow() });
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).resolves.toEqual({ success: true, ...accepted });

    // The acceptance record is a single atomic call carrying BOTH columns: a
    // separate provider_ref write (which could succeed while the canonical
    // result write fails, leaving a joinable half-record) must never happen.
    expect(mockRecordOperationAcceptance).toHaveBeenCalledTimes(1);
    expect(mockRecordOperationAcceptance.mock.calls[0]?.[1]).toEqual({
      rowId: 'ledger-row-id',
      providerRef: commandId,
      canonicalResult: { commandId, runId, messageId },
    });
  });

  it('surfaces a distinct persistence error when the reconcile-pending write fails', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'admitted', row: ledgerRow() });
    mockSubmitManualSecuritySync.mockRejectedValue(
      new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'Could not reach the security sync service. Try again.',
      })
    );
    mockMarkReconcilePending.mockRejectedValue(new Error('database unavailable'));

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'We could not record this action. Please try again later.',
    });
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('never returns a success receipt when the acceptance returns no durable row (null)', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'admitted', row: ledgerRow() });
    mockSubmitManualSecuritySync.mockResolvedValue(accepted);
    // `recordOperationAcceptance` returns null when the row is missing or
    // terminal: no `provider_ref`/`canonical_result` was durably recorded, so
    // a success receipt would be a false retry-safe claim.
    mockRecordOperationAcceptance.mockResolvedValue(null);

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'The action completed, but we could not record the result. Please try again.',
    });
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('surfaces the persistence error when the reconcile-pending mark returns no durable row (null)', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'admitted', row: ledgerRow() });
    mockSubmitManualSecuritySync.mockRejectedValue(
      new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'Could not reach the security sync service. Try again.',
      })
    );
    // The row vanished: no reconcile_pending state exists, so the ambiguous
    // CONFLICT (which promises same-key dedupe/reconcile) must not surface.
    mockMarkReconcilePending.mockResolvedValue(null);

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'We could not record this action. Please try again later.',
    });
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('surfaces the persistence error when the reconcile-pending mark is a no-op (row not admitted)', async () => {
    mockAdmitOperation.mockResolvedValue({ admission: 'admitted', row: ledgerRow() });
    mockSubmitManualSecuritySync.mockRejectedValue(
      new TRPCError({
        code: 'BAD_GATEWAY',
        message: 'Could not reach the security sync service. Try again.',
      })
    );
    // The helper returns the stored row without transitioning it (the CAS did
    // not match because the row is not `admitted`): durable reconcile_pending
    // state does not exist, so the ambiguous CONFLICT must not be surfaced.
    mockMarkReconcilePending.mockResolvedValue({ status: 'admitted' });

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'We could not record this action. Please try again later.',
    });
    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('admits a finding dismissal with the dismissal resource key and records the provider reference', async () => {
    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      source: 'dependabot',
      severity: 'high',
    });
    mockAdmitOperation.mockResolvedValue({
      admission: 'admitted',
      row: ledgerRow({
        intent: 'dismiss_finding',
        resource_key: `security:dismiss_finding:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:${findingId}:not_used:`,
      }),
    });
    mockSubmitManualFindingDismissal.mockResolvedValue({
      ...accepted,
      messageId: 'dismiss-message-123',
    });

    await expect(
      createHandlers().dismissFinding.handler({
        ctx: context,
        input: { findingId, reason: 'not_used', operationKey },
      })
    ).resolves.toEqual({
      success: true,
      accepted: true,
      commandId,
      runId,
      messageId: 'dismiss-message-123',
    });

    expect(mockAdmitOperation.mock.calls[0]?.[1]).toMatchObject({
      intent: 'dismiss_finding',
      operationKey,
      resourceKey: `security:dismiss_finding:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:${findingId}:not_used:`,
    });
    expect(mockRecordOperationAcceptance.mock.calls[0]?.[1]).toEqual({
      rowId: 'ledger-row-id',
      providerRef: commandId,
      canonicalResult: { commandId, runId, messageId: 'dismiss-message-123' },
    });
    expect(mockSubmitManualFindingDismissal).toHaveBeenCalledTimes(1);
    expect(mockSubmitManualFindingDismissal).toHaveBeenCalledWith(
      expect.objectContaining({ operationKey })
    );
  });

  it('settles a dismissal failed when the Worker was never reached and surfaces the marker', async () => {
    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      source: 'dependabot',
      severity: 'high',
    });
    mockAdmitOperation.mockResolvedValue({
      admission: 'admitted',
      row: ledgerRow({
        intent: 'dismiss_finding',
        resource_key: `security:dismiss_finding:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:${findingId}:not_used:`,
      }),
    });
    mockSubmitManualFindingDismissal.mockRejectedValue(
      new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Security service is unavailable' })
    );

    await expect(
      createHandlers().dismissFinding.handler({
        ctx: context,
        input: { findingId, reason: 'not_used', operationKey },
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Security service is unavailable',
    });

    // Nothing was enqueued, so the row settles instead of promising a
    // reconciliation a same-key retry would only replay into a dead end.
    expect(mockMarkReconcilePending).not.toHaveBeenCalled();
    expect(mockSettleOperation.mock.calls[0]?.[1]).toMatchObject({
      rowId: 'ledger-row-id',
      status: 'failed',
      outcomeCode: 'pre_acceptance_rejected',
    });
  });

  it('replays a settled dismissal without re-triggering the GitHub call', async () => {
    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      source: 'dependabot',
      severity: 'high',
    });
    mockAdmitOperation.mockResolvedValue({
      admission: 'duplicate_settled',
      row: ledgerRow({
        intent: 'dismiss_finding',
        resource_key: `security:dismiss_finding:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:${findingId}:not_used:`,
        status: 'completed',
        canonical_result: { commandId, runId, messageId: 'dismiss-message-123' },
      }),
    });

    await expect(
      createHandlers().dismissFinding.handler({
        ctx: context,
        input: { findingId, reason: 'not_used', operationKey },
      })
    ).resolves.toEqual({
      success: true,
      accepted: true,
      commandId,
      runId,
      messageId: 'dismiss-message-123',
      replayed: true,
    });
    expect(mockSubmitManualFindingDismissal).not.toHaveBeenCalled();
  });

  it('rejects a same-key dismissal when the reason differs', async () => {
    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      source: 'dependabot',
      severity: 'high',
    });
    // The row was admitted for the same key with a DIFFERENT reason, so the
    // dismissal intent identity does not match the stored resource key.
    mockAdmitOperation.mockResolvedValue({
      admission: 'duplicate_settled',
      row: ledgerRow({
        intent: 'dismiss_finding',
        status: 'completed',
        canonical_result: { commandId, runId, messageId: 'dismiss-message-123' },
        resource_key: `security:dismiss_finding:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:${findingId}:not_used:`,
      }),
    });

    await expect(
      createHandlers().dismissFinding.handler({
        ctx: context,
        input: { findingId, reason: 'fix_started', operationKey },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'operation_key_reuse_mismatch' });
    expect(mockSubmitManualFindingDismissal).not.toHaveBeenCalled();
  });

  it('rejects a same-key dismissal when the comment differs', async () => {
    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      source: 'dependabot',
      severity: 'high',
    });
    mockAdmitOperation.mockResolvedValue({
      admission: 'duplicate_settled',
      row: ledgerRow({
        intent: 'dismiss_finding',
        status: 'completed',
        canonical_result: { commandId, runId, messageId: 'dismiss-message-123' },
        resource_key: `security:dismiss_finding:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:${findingId}:not_used:No production usage`,
      }),
    });

    await expect(
      createHandlers().dismissFinding.handler({
        ctx: context,
        input: {
          findingId,
          reason: 'not_used',
          comment: 'Actually used in production',
          operationKey,
        },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT', message: 'operation_key_reuse_mismatch' });
    expect(mockSubmitManualFindingDismissal).not.toHaveBeenCalled();
  });

  it('treats same-key dismissal comments as equal after whitespace normalization', async () => {
    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      source: 'dependabot',
      severity: 'high',
    });
    mockAdmitOperation.mockResolvedValue({
      admission: 'duplicate_settled',
      row: ledgerRow({
        intent: 'dismiss_finding',
        status: 'completed',
        canonical_result: { commandId, runId, messageId: 'dismiss-message-123' },
        resource_key: `security:dismiss_finding:org:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:${findingId}:not_used:No production usage`,
      }),
    });

    await expect(
      createHandlers().dismissFinding.handler({
        ctx: context,
        input: {
          findingId,
          reason: 'not_used',
          comment: '  No  production   usage  ',
          operationKey,
        },
      })
    ).resolves.toMatchObject({
      success: true,
      accepted: true,
      commandId,
      runId,
      messageId: 'dismiss-message-123',
      replayed: true,
    });
    expect(mockSubmitManualFindingDismissal).not.toHaveBeenCalled();
  });

  it('rejects a replay of a settled failed row as non-retryable', async () => {
    mockAdmitOperation.mockResolvedValue({
      admission: 'duplicate_settled',
      row: ledgerRow({ status: 'failed', outcome_code: 'pre_acceptance_rejected' }),
    });

    await expect(
      createHandlers().triggerSync.handler({
        ctx: context,
        input: { repoFullName: 'kilo/repo', operationKey },
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'This action did not complete. Please try again.',
    });
    expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
  });
});

describe('remediation action tracking', () => {
  const findingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const attemptId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  it('tracks accepted start, retry, and cancel actions', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: findingId });
    mockSubmitManualRemediationStart.mockResolvedValue({
      queued: true,
      remediationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      attemptId,
      attemptNumber: 1,
    });
    mockSubmitRemediationCancellation.mockResolvedValue({
      success: true,
      status: 'cancellation_requested',
    });
    const handlers = createHandlers();

    await handlers.startRemediation.handler({ ctx: context, input: { findingId } });
    await handlers.retryRemediation.handler({ ctx: context, input: { findingId } });
    await handlers.cancelRemediation.handler({ ctx: context, input: { attemptId } });

    expect(mockTrackSecurityAgentRemediationAction).toHaveBeenNthCalledWith(1, {
      distinctId: 'user-123',
      userId: 'user-123',
      organizationId: undefined,
      action: 'start',
    });
    expect(mockTrackSecurityAgentRemediationAction).toHaveBeenNthCalledWith(2, {
      distinctId: 'user-123',
      userId: 'user-123',
      organizationId: undefined,
      action: 'retry',
    });
    expect(mockTrackSecurityAgentRemediationAction).toHaveBeenNthCalledWith(3, {
      distinctId: 'user-123',
      userId: 'user-123',
      organizationId: undefined,
      action: 'cancel',
    });
  });

  it('returns typed policy rejections without tracking accepted remediation', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: findingId });
    mockSubmitManualRemediationStart.mockResolvedValue({
      queued: false,
      reason: 'analysis_required',
    });
    const handlers = createHandlers();

    await expect(
      handlers.startRemediation.handler({ ctx: context, input: { findingId } })
    ).resolves.toEqual({ success: false, queued: false, reason: 'analysis_required' });

    expect(mockTrackSecurityAgentRemediationAction).not.toHaveBeenCalled();
  });

  it('does not track remediation actions rejected by admission handlers', async () => {
    mockGetSecurityFindingById.mockResolvedValue({ id: findingId });
    mockSubmitManualRemediationStart.mockRejectedValue(new Error('not admitted'));
    mockSubmitRemediationCancellation.mockRejectedValue(new Error('not cancellable'));
    const handlers = createHandlers();

    await expect(
      handlers.startRemediation.handler({ ctx: context, input: { findingId } })
    ).rejects.toThrow('not admitted');
    await expect(
      handlers.retryRemediation.handler({ ctx: context, input: { findingId } })
    ).rejects.toThrow('not admitted');
    await expect(
      handlers.cancelRemediation.handler({ ctx: context, input: { attemptId } })
    ).rejects.toThrow('not cancellable');

    expect(mockTrackSecurityAgentRemediationAction).not.toHaveBeenCalled();
  });
});

describe('terminal command ledger settle', () => {
  const settleCommandId = 'aaaabbbb-cccc-4ddd-8eee-ffff00001111';

  function terminalCommand(overrides: Record<string, unknown> = {}) {
    return {
      id: settleCommandId,
      commandType: 'sync',
      origin: 'dashboard_refresh',
      findingId: null,
      repoFullName: 'kilo/repo',
      status: 'succeeded',
      resultCode: 'SYNC_COMPLETED',
      resultMetadata: null,
      lastErrorRedacted: null,
      acceptedAt: '2026-06-17T10:00:00.000Z',
      startedAt: '2026-06-17T10:00:01.000Z',
      completedAt: '2026-06-17T10:00:09.000Z',
      updatedAt: '2026-06-17T10:00:09.000Z',
      ...overrides,
    };
  }

  async function insertLedgerRow(overrides: Partial<OperationLedgerRow> = {}) {
    const [row] = await db
      .insert(operation_ledgers)
      .values({
        operation_key: `settle-key-${randomUUID()}`,
        domain: 'security',
        intent: 'manual_sync',
        kilo_user_id: 'user-123',
        taxonomy: 'reconcile-first',
        status: 'admitted',
        provider_ref: settleCommandId,
        admitted_at: '2026-06-17T10:00:00.000Z',
        lease_expires_at: '2026-06-17T10:02:00.000Z',
        expires_at: '2026-07-17T10:00:00.000Z',
        ...overrides,
      })
      .returning();
    return row!;
  }

  beforeEach(async () => {
    await db.delete(operation_ledgers).where(sql`true`);
  });

  afterAll(async () => {
    await db.delete(operation_ledgers).where(sql`true`);
  });

  it('settles the admitting user row and emits the terminal event once the command succeeds', async () => {
    const row = await insertLedgerRow();
    mockGetSecurityAgentCommandStatus.mockResolvedValue(terminalCommand());

    await expect(
      createHandlers().getCommandStatus.handler({
        ctx: context,
        input: { commandId: settleCommandId },
      })
    ).resolves.toMatchObject({ id: settleCommandId, status: 'succeeded' });

    expect(mockSettleOperation).toHaveBeenCalledTimes(1);
    expect(mockSettleOperation.mock.calls[0]?.[1]).toEqual({
      rowId: row.id,
      status: 'completed',
      outcomeCode: 'SYNC_COMPLETED',
      outboxEvent: {
        eventName: 'security_command_settled',
        distinctId: 'owner@example.com',
        properties: {
          source: 'web',
          surface: 'security',
          phase: 'terminal',
          intent: 'manual_sync',
          outcome: 'completed',
          duration_ms: expect.any(Number),
        },
      },
    });
  });

  it('maps a no-op command to a no_op settle', async () => {
    await insertLedgerRow();
    mockGetSecurityAgentCommandStatus.mockResolvedValue(
      terminalCommand({ status: 'no_op', resultCode: 'CONFIG_DISABLED' })
    );

    await createHandlers().getCommandStatus.handler({
      ctx: context,
      input: { commandId: settleCommandId },
    });

    expect(mockSettleOperation.mock.calls[0]?.[1]).toMatchObject({
      status: 'no_op',
      outcomeCode: 'CONFIG_DISABLED',
      outboxEvent: expect.objectContaining({
        properties: expect.objectContaining({ outcome: 'no_op' }),
      }),
    });
  });

  it('does not settle again once the row is terminal, so the event is emitted once', async () => {
    await insertLedgerRow({ status: 'completed', settled_at: '2026-06-17T10:00:09.000Z' });
    mockGetSecurityAgentCommandStatus.mockResolvedValue(terminalCommand());

    await createHandlers().getCommandStatus.handler({
      ctx: context,
      input: { commandId: settleCommandId },
    });

    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('never settles another user row from a poll', async () => {
    await insertLedgerRow({ kilo_user_id: 'other-user' });
    mockGetSecurityAgentCommandStatus.mockResolvedValue(terminalCommand());

    await createHandlers().getCommandStatus.handler({
      ctx: context,
      input: { commandId: settleCommandId },
    });

    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('does not read the ledger while the command is still running', async () => {
    await insertLedgerRow();
    mockGetSecurityAgentCommandStatus.mockResolvedValue(
      terminalCommand({ status: 'running', resultCode: null })
    );

    await createHandlers().getCommandStatus.handler({
      ctx: context,
      input: { commandId: settleCommandId },
    });

    expect(mockSettleOperation).not.toHaveBeenCalled();
  });

  it('returns the command state even when the settle throws', async () => {
    await insertLedgerRow();
    mockGetSecurityAgentCommandStatus.mockResolvedValue(terminalCommand());
    mockSettleOperation.mockRejectedValueOnce(new Error('settle failed'));
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      createHandlers().getCommandStatus.handler({
        ctx: context,
        input: { commandId: settleCommandId },
      })
    ).resolves.toMatchObject({ id: settleCommandId });

    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('getCommandStatuses', () => {
  const batchCommandId = 'aaaabbbb-cccc-4ddd-8eee-ffff00002222';

  function terminalCommand(overrides: Record<string, unknown> = {}) {
    return {
      id: batchCommandId,
      commandType: 'sync',
      origin: 'dashboard_refresh',
      findingId: null,
      repoFullName: 'kilo/repo',
      status: 'succeeded',
      resultCode: 'SYNC_COMPLETED',
      resultMetadata: null,
      lastErrorRedacted: null,
      acceptedAt: '2026-06-17T10:00:00.000Z',
      startedAt: '2026-06-17T10:00:01.000Z',
      completedAt: '2026-06-17T10:00:09.000Z',
      updatedAt: '2026-06-17T10:00:09.000Z',
      ...overrides,
    };
  }

  async function insertLedgerRow(overrides: Partial<OperationLedgerRow> = {}) {
    const [row] = await db
      .insert(operation_ledgers)
      .values({
        operation_key: `settle-key-${randomUUID()}`,
        domain: 'security',
        intent: 'manual_sync',
        kilo_user_id: 'user-123',
        taxonomy: 'reconcile-first',
        status: 'admitted',
        provider_ref: batchCommandId,
        admitted_at: '2026-06-17T10:00:00.000Z',
        lease_expires_at: '2026-06-17T10:02:00.000Z',
        expires_at: '2026-07-17T10:00:00.000Z',
        ...overrides,
      })
      .returning();
    return row!;
  }

  beforeEach(async () => {
    await db.delete(operation_ledgers).where(sql`true`);
  });

  afterAll(async () => {
    await db.delete(operation_ledgers).where(sql`true`);
  });

  it('rejects an empty array, a non-uuid id, and more than 100 ids at the schema boundary', () => {
    const schema = createHandlers().getCommandStatuses.inputSchema;
    const ids = Array.from({ length: 101 }, () => '00000000-0000-4000-8000-000000000000');

    expect(schema.safeParse({ commandIds: [] }).success).toBe(false);
    expect(schema.safeParse({ commandIds: ['not-a-uuid'] }).success).toBe(false);
    expect(schema.safeParse({ commandIds: ids }).success).toBe(false);
    expect(schema.safeParse({ commandIds: ids.slice(0, 100) }).success).toBe(true);
  });

  it('returns only the commands the db layer resolved and never throws for unknown ids', async () => {
    mockGetSecurityAgentCommandStatuses.mockResolvedValue([terminalCommand()]);

    await expect(
      createHandlers().getCommandStatuses.handler({
        ctx: context,
        input: { commandIds: [batchCommandId, '00000000-0000-4000-8000-000000000000'] },
      })
    ).resolves.toEqual([terminalCommand()]);

    expect(mockGetSecurityAgentCommandStatuses).toHaveBeenCalledWith(
      { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      [batchCommandId, '00000000-0000-4000-8000-000000000000']
    );
  });

  it('settles a terminal command exactly once across repeated batch calls', async () => {
    const row = await insertLedgerRow();
    mockGetSecurityAgentCommandStatuses.mockResolvedValue([terminalCommand()]);
    mockSettleOperation.mockImplementationOnce(async () => {
      await db
        .update(operation_ledgers)
        .set({ status: 'completed' })
        .where(eq(operation_ledgers.id, row.id));
      return { settled: true };
    });

    const handlers = createHandlers();
    await handlers.getCommandStatuses.handler({
      ctx: context,
      input: { commandIds: [batchCommandId] },
    });
    await handlers.getCommandStatuses.handler({
      ctx: context,
      input: { commandIds: [batchCommandId] },
    });

    expect(mockSettleOperation).toHaveBeenCalledTimes(1);
  });
});

describe('getAnalysisCapacity', () => {
  it('returns only the capacity counters from canStartAnalysis', async () => {
    const getIntegration = jest.fn(async () => null);
    const handlers = createSecurityAgentHandlers({
      resolveOwner: () => ({
        type: 'org',
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        userId: 'user-123',
      }),
      resolveSecurityOwner: () => ({ organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
      resolveResourceId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      verifyFindingOwnership: () => true,
      getIntegration,
      trackingExtras: () => ({}),
    });
    mockCanStartAnalysis.mockResolvedValue({
      allowed: false,
      currentCount: 2,
      limit: 2,
      activeAnalysisFindingIds: ['finding-1'],
    });

    const result = await handlers.getAnalysisCapacity({ ctx: context, input: {} });

    expect(result).toEqual({
      runningCount: 2,
      concurrencyLimit: 2,
      canStartAnalysis: false,
      activeAnalysisFindingIds: ['finding-1'],
    });
    expect(mockCanStartAnalysis).toHaveBeenCalledWith({
      organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    expect(mockListSecurityFindings).not.toHaveBeenCalled();
    expect(mockGetSecurityAgentConfigWithStatus).not.toHaveBeenCalled();
    expect(mockDecorateFindingsWithRemediation).not.toHaveBeenCalled();
    expect(getIntegration).not.toHaveBeenCalled();
  });

  it('defaults active analysis finding ids when the owner has none', async () => {
    mockCanStartAnalysis.mockResolvedValue({ allowed: true, currentCount: 0, limit: 3 });

    const result = await createHandlers().getAnalysisCapacity({
      ctx: context,
      input: {},
    });

    expect(result).toEqual({
      runningCount: 0,
      concurrencyLimit: 3,
      canStartAnalysis: true,
      activeAnalysisFindingIds: [],
    });
  });
});

describe('findings list DTO narrowing', () => {
  function makeFullDecoratedFinding(): SecurityFindingWithRemediation {
    return {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      owned_by_organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      owned_by_user_id: null,
      platform_integration_id: null,
      repo_full_name: 'kilo/repo',
      source: 'dependabot',
      source_id: '42',
      severity: 'high',
      ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
      cve_id: 'CVE-2026-0001',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      vulnerable_version_range: '<4.17.21',
      patched_version: '4.17.21',
      manifest_path: 'package.json',
      title: 'Prototype Pollution in lodash',
      description: 'A prototype pollution vulnerability',
      status: 'open',
      ignored_reason: null,
      ignored_by: null,
      fixed_at: null,
      sla_due_at: '2026-08-21T00:00:00.000Z',
      dependabot_html_url: 'https://github.com/kilo/repo/security/dependabot/42',
      cwe_ids: ['CWE-1321'],
      cvss_score: '7.5',
      dependency_scope: 'runtime',
      session_id: null,
      cli_session_id: null,
      analysis_status: 'completed',
      analysis_started_at: '2026-08-20T00:00:00.000Z',
      analysis_completed_at: '2026-08-20T00:05:00.000Z',
      analysis_error: null,
      analysis: {
        analyzedAt: '2026-08-20T00:05:00.000Z',
        rawMarkdown: 'heavy analysis markdown',
        modelUsed: 'analysis-model',
        triage: {
          needsSandboxAnalysis: true,
          needsSandboxReasoning: 'needs sandbox',
          suggestedAction: 'analyze_codebase',
          confidence: 'high',
          triageAt: '2026-08-20T00:04:00.000Z',
        },
        sandboxAnalysis: {
          isExploitable: 'unknown',
          extractionStatus: 'failed',
          exploitabilityReasoning: 'sandbox reasoning',
          usageLocations: ['index.js'],
          suggestedFix: 'upgrade lodash',
          suggestedAction: 'monitor',
          summary: 'sandbox summary',
          rawMarkdown: 'sandbox markdown',
          analysisAt: '2026-08-20T00:05:00.000Z',
          modelUsed: 'sandbox-model',
        },
      },
      raw_data: { number: 42, state: 'open' },
      first_detected_at: '2026-08-01T00:00:00.000Z',
      last_synced_at: '2026-08-20T00:00:00.000Z',
      created_at: '2026-08-01T00:00:00.000Z',
      updated_at: '2026-08-20T00:05:00.000Z',
      remediationSummary: {
        id: 'remediation-id',
        status: 'pr_opened',
        latestAttemptId: 'attempt-id',
        prUrl: 'https://github.com/kilo/repo/pull/99',
        prNumber: 99,
        prDraft: false,
        prHeadBranch: 'fix/lodash',
        prBaseBranch: 'main',
        failureCode: null,
        blockedReason: null,
        outcomeSummary: 'PR opened',
        completedAt: null,
        updatedAt: '2026-08-20T00:10:00.000Z',
        latestAttempt: {
          id: 'attempt-id',
          status: 'pr_opened',
          origin: 'manual',
          attemptNumber: 1,
          requestedByUserId: 'user-123',
          remediationModelSlug: 'remediation-model',
          branchName: 'fix/lodash',
          prUrl: 'https://github.com/kilo/repo/pull/99',
          prNumber: 99,
          prDraft: false,
          prHeadBranch: 'fix/lodash',
          prBaseBranch: 'main',
          failureCode: null,
          blockedReason: null,
          lastErrorRedacted: null,
          validationEvidence: null,
          riskNotes: null,
          draftReason: null,
          cancellationRequestedAt: null,
          queuedAt: '2026-08-20T00:06:00.000Z',
          launchedAt: '2026-08-20T00:07:00.000Z',
          completedAt: '2026-08-20T00:09:00.000Z',
          createdAt: '2026-08-20T00:06:00.000Z',
          updatedAt: '2026-08-20T00:09:00.000Z',
        },
      },
      remediationCapability: {
        canStart: false,
        startReason: 'finding_not_open',
        canRetry: false,
        retryReason: 'finding_not_open',
        canCancel: false,
        cancelAttemptId: null,
      },
    } as SecurityFindingWithRemediation;
  }

  it('returns list rows with raw_data nulled', async () => {
    const decoratedFinding = makeFullDecoratedFinding();
    mockListSecurityFindings.mockResolvedValue({ findings: [decoratedFinding], totalCount: 1 });
    mockDecorateFindingsWithRemediation.mockResolvedValue([decoratedFinding]);
    mockCanStartAnalysis.mockResolvedValue({ allowed: true, currentCount: 0, limit: 3 });

    const result = await createHandlers().listFindings.handler({
      ctx: context,
      input: { sortBy: 'severity_desc', limit: 10, offset: 0 },
    });

    const row = result.findings[0]!;
    expect(row.raw_data).toBeNull();

    // Exact key set: the full decorated row; nothing else added or dropped.
    const expectedKeys = Object.keys(decoratedFinding).sort();
    expect(Object.keys(row).sort()).toEqual(expectedKeys);

    // analysis stays fully intact, including the heavy payloads the web
    // detail dialog reads.
    expect(row.analysis).toEqual(decoratedFinding.analysis);

    // remediationSummary stays fully intact, including latestAttempt.
    expect(row.remediationSummary).toEqual(decoratedFinding.remediationSummary);
    expect(row.remediationSummary?.latestAttempt).toBeDefined();
  });

  it('returns the active analysis finding ids with the capacity counters', async () => {
    const decoratedFinding = makeFullDecoratedFinding();
    mockListSecurityFindings.mockResolvedValue({ findings: [decoratedFinding], totalCount: 1 });
    mockDecorateFindingsWithRemediation.mockResolvedValue([decoratedFinding]);
    mockCanStartAnalysis.mockResolvedValue({
      allowed: true,
      currentCount: 1,
      limit: 3,
      activeAnalysisFindingIds: [decoratedFinding.id],
    });

    const result = await createHandlers().listFindings.handler({
      ctx: context,
      input: { sortBy: 'severity_desc', limit: 10, offset: 0 },
    });

    expect(result.runningCount).toBe(1);
    expect(result.concurrencyLimit).toBe(3);
    expect(result.canStartAnalysis).toBe(true);
    expect(result.activeAnalysisFindingIds).toEqual([decoratedFinding.id]);
  });

  it('returns the server admission decision when counters disagree with it', async () => {
    mockListSecurityFindings.mockResolvedValue({ findings: [], totalCount: 0 });
    mockDecorateFindingsWithRemediation.mockResolvedValue([]);
    mockCanStartAnalysis.mockResolvedValue({
      allowed: false,
      currentCount: 0,
      limit: 3,
      activeAnalysisFindingIds: [],
    });

    const result = await createHandlers().listFindings.handler({
      ctx: context,
      input: { sortBy: 'severity_desc', limit: 10, offset: 0 },
    });

    expect(result.runningCount).toBe(0);
    expect(result.concurrencyLimit).toBe(3);
    expect(result.canStartAnalysis).toBe(false);
  });

  it('fails closed when the list query returns a finding owned by another organization', async () => {
    const ownFinding = makeFullDecoratedFinding();
    const foreignFinding = {
      ...makeFullDecoratedFinding(),
      id: 'foreign-finding-id',
      owned_by_organization_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    };
    mockListSecurityFindings.mockResolvedValue({
      findings: [ownFinding, foreignFinding],
      totalCount: 2,
    });
    mockDecorateFindingsWithRemediation.mockResolvedValue([ownFinding, foreignFinding]);
    mockCanStartAnalysis.mockResolvedValue({ allowed: true, currentCount: 0, limit: 3 });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      createOrganizationTrackingHandlers().listFindings.handler({
        ctx: context,
        input: {
          organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          sortBy: 'severity_desc',
          limit: 10,
          offset: 0,
        },
      })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(mockDecorateFindingsWithRemediation).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('outside the requested owner scope'),
      expect.objectContaining({ foreignFindingIds: ['foreign-finding-id'] })
    );
    consoleError.mockRestore();
  });

  it('starts all independent list reads before any of them resolves', async () => {
    const decoratedFinding = makeFullDecoratedFinding();
    const started: string[] = [];
    const pendingResolvers: Array<() => void> = [];
    let released = false;

    function deferred<T>(name: string, value: T): Promise<T> {
      started.push(name);
      return new Promise<T>(resolve => {
        const go = () => resolve(value);
        if (released) {
          go();
        } else {
          pendingResolvers.push(go);
        }
      });
    }

    mockListSecurityFindings.mockImplementation(() =>
      deferred('listSecurityFindings', { findings: [decoratedFinding], totalCount: 1 })
    );
    mockCanStartAnalysis.mockImplementation(() =>
      deferred('canStartAnalysis', { allowed: true, currentCount: 0, limit: 3 })
    );
    mockGetSecurityAgentConfigWithStatus.mockImplementation(() =>
      deferred('getSecurityAgentConfigWithStatus', null)
    );
    mockDecorateFindingsWithRemediation.mockResolvedValue([decoratedFinding]);

    const handlers = createSecurityAgentHandlers({
      resolveOwner: () => ({
        type: 'org',
        id: '00000000-0000-0000-0000-000000000000',
        userId: 'user-123',
      }),
      resolveSecurityOwner: () => ({ organizationId: '00000000-0000-0000-0000-000000000000' }),
      resolveResourceId: () => '00000000-0000-0000-0000-000000000000',
      verifyFindingOwnership: () => true,
      getIntegration: () =>
        deferred('getIntegration', {
          id: 'integration-123',
          integration_status: 'active',
          platform_installation_id: 'installation-123',
          repositories: [],
        } as never),
      trackingExtras: () => ({}),
    });

    const pending = handlers.listFindings.handler({
      ctx: context,
      input: { sortBy: 'severity_desc', limit: 10, offset: 0 },
    });

    try {
      expect([...started].sort()).toEqual([
        'canStartAnalysis',
        'getIntegration',
        'getSecurityAgentConfigWithStatus',
        'listSecurityFindings',
      ]);
    } finally {
      released = true;
      pendingResolvers.forEach(resolve => resolve());
    }

    const result = await pending;
    expect(result.findings).toHaveLength(1);
    expect(mockDecorateFindingsWithRemediation).toHaveBeenCalledTimes(1);
  });

  it('keeps the heavy fields on the detail getFinding response', async () => {
    const decoratedFinding = makeFullDecoratedFinding();
    mockGetSecurityFindingById.mockResolvedValue(decoratedFinding);
    mockDecorateFindingWithRemediation.mockResolvedValue(decoratedFinding);

    const result = await createHandlers().getFinding.handler({
      ctx: context,
      input: { id: decoratedFinding.id },
    });

    expect(result).toEqual(decoratedFinding);
    expect(result.raw_data).toBeDefined();
    expect(result.analysis).toEqual(decoratedFinding.analysis);
    expect(result.remediationSummary?.latestAttempt).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Cached repository snapshot
//
// `platform_integrations.repositories` is typed `number | string` ids, and the
// strict reader other modules use throws on an id it cannot match. Every
// findings-decorating procedure reads the snapshot through one tolerant reader,
// so a damaged snapshot costs those repositories their scope instead of
// answering 500 for the whole findings surface.
// ---------------------------------------------------------------------------

const ORGANIZATION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function createHandlersWithRepositorySnapshot(
  repositories: unknown[] | null,
  integrationFields: Record<string, unknown> = {}
) {
  return createSecurityAgentHandlers({
    resolveOwner: () => ({ type: 'org', id: ORGANIZATION_ID, userId: 'user-123' }),
    resolveSecurityOwner: () => ({ organizationId: ORGANIZATION_ID }),
    resolveResourceId: () => ORGANIZATION_ID,
    verifyFindingOwnership: () => true,
    getIntegration: async () =>
      ({
        id: 'integration-123',
        integration_status: 'active',
        platform_installation_id: 'installation-123',
        github_app_type: 'standard',
        repositories,
        ...integrationFields,
      }) as never,
    trackingExtras: () => ({}),
  });
}

// Only the fields the decorator and the DTO narrowing touch; the handlers are
// asserted on the decorated payload the mocks return.
const snapshotFinding = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  owned_by_organization_id: ORGANIZATION_ID,
  owned_by_user_id: null,
  repo_full_name: 'kilo/repo',
  status: 'open',
  raw_data: { number: 42 },
} as unknown as SecurityFindingWithRemediation;

const unreadableSnapshot = [{ id: '1', full_name: 'kilo/repo', name: 'repo', private: true }];
const mixedSnapshot = [
  { id: 1, full_name: 'kilo/repo', name: 'repo', private: true },
  { id: '2', full_name: 'kilo/other', name: 'other', private: true },
];

describe('cached repository snapshot', () => {
  beforeEach(() => {
    mockListSecurityFindings.mockResolvedValue({ findings: [snapshotFinding], totalCount: 1 });
    mockDecorateFindingsWithRemediation.mockResolvedValue([snapshotFinding]);
    mockCanStartAnalysis.mockResolvedValue({ allowed: true, currentCount: 0, limit: 3 });
    mockGetSecurityFindingById.mockResolvedValue(snapshotFinding);
    mockDecorateFindingWithRemediation.mockResolvedValue(snapshotFinding);
  });

  it('still lists findings when every cached repository id is unreadable', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      createHandlersWithRepositorySnapshot(unreadableSnapshot).listFindings.handler({
        ctx: context,
        input: { sortBy: 'severity_desc', limit: 10, offset: 0 },
      })
    ).resolves.toMatchObject({ totalCount: 1 });

    expect(mockDecorateFindingsWithRemediation).toHaveBeenCalledWith(
      expect.objectContaining({ repoFullNamesInScope: [] })
    );
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('could not match cached repository ids'),
      expect.objectContaining({ ownerId: ORGANIZATION_ID, unreadableCount: 1 })
    );
    consoleError.mockRestore();
  });

  it('still returns a finding detail when every cached repository id is unreadable', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      createHandlersWithRepositorySnapshot(unreadableSnapshot).getFinding.handler({
        ctx: context,
        input: { id: snapshotFinding.id },
      })
    ).resolves.toEqual(snapshotFinding);
    expect(mockDecorateFindingWithRemediation).toHaveBeenCalledWith(
      expect.objectContaining({ repoFullNamesInScope: [] })
    );
    consoleError.mockRestore();
  });

  it('keeps the repositories that carry a numeric id in a mixed snapshot', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue({
      config: { repository_selection_mode: 'all' },
      storedConfig: { repository_selection_mode: 'all' },
      isEnabled: true,
      configRevision: 1,
    });

    await createHandlersWithRepositorySnapshot(mixedSnapshot).listFindings.handler({
      ctx: context,
      input: { sortBy: 'severity_desc', limit: 10, offset: 0 },
    });

    expect(mockDecorateFindingsWithRemediation).toHaveBeenCalledWith(
      expect.objectContaining({ repoFullNamesInScope: ['kilo/repo'] })
    );
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('could not match cached repository ids'),
      expect.objectContaining({ unreadableCount: 1 })
    );
    consoleError.mockRestore();
  });

  it.each([
    { snapshot: unreadableSnapshot, mode: 'all' as const, selectedIds: [] },
    { snapshot: mixedSnapshot, mode: 'selected' as const, selectedIds: [2] },
  ])('refuses enabling without a readable repository in $mode scope', async testCase => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        createHandlersWithRepositorySnapshot(testCase.snapshot).setEnabled.handler({
          ctx: context,
          input: {
            isEnabled: true,
            repositorySelectionMode: testCase.mode,
            selectedRepositoryIds: testCase.selectedIds,
          },
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(mockSaveSecurityAgentConfigWithRevision).not.toHaveBeenCalled();
      expect(mockSubmitManualSecuritySync).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('replaces an unreadable snapshot by refetching it for the repository list', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const fetched = [{ id: 7, full_name: 'kilo/refetched', name: 'refetched', private: false }];
    mockFetchGitHubRepositories.mockResolvedValue(fetched);
    mockUpdateRepositoriesForIntegration.mockResolvedValue();

    const repositories = await createHandlersWithRepositorySnapshot(
      unreadableSnapshot
    ).getRepositories.handler({ ctx: context, input: {} });

    expect(repositories).toEqual([
      {
        id: 7,
        fullName: 'kilo/refetched',
        name: 'refetched',
        private: false,
        dependabotAlerts: 'unknown',
      },
    ]);
    expect(mockUpdateRepositoriesForIntegration).toHaveBeenCalledWith('integration-123', fetched);
    consoleError.mockRestore();
  });

  it('answers a synchronized empty snapshot without a provider read or rewrite', async () => {
    mockFetchGitHubRepositories.mockResolvedValue([]);
    mockUpdateRepositoriesForIntegration.mockResolvedValue();

    const repositories = await createHandlersWithRepositorySnapshot([], {
      repositories_synced_at: '2026-01-01T00:00:00.000Z',
    }).getRepositories.handler({ ctx: context, input: {} });

    expect(repositories).toEqual([]);
    expect(mockFetchGitHubRepositories).not.toHaveBeenCalled();
    expect(mockUpdateRepositoriesForIntegration).not.toHaveBeenCalled();
  });

  it.each([
    { snapshot: [] as unknown[], syncedAt: null },
    { snapshot: null, syncedAt: null },
    { snapshot: null, syncedAt: '2026-01-01T00:00:00.000Z' },
  ])(
    'synchronizes $snapshot with syncedAt $syncedAt because it was never synchronized',
    async testCase => {
      const fetched = [{ id: 9, full_name: 'kilo/late', name: 'late', private: false }];
      mockFetchGitHubRepositories.mockResolvedValue(fetched);
      mockUpdateRepositoriesForIntegration.mockResolvedValue();

      const repositories = await createHandlersWithRepositorySnapshot(testCase.snapshot, {
        repositories_synced_at: testCase.syncedAt,
      }).getRepositories.handler({ ctx: context, input: {} });

      expect(repositories.map(repository => repository.fullName)).toEqual(['kilo/late']);
      expect(mockUpdateRepositoriesForIntegration).toHaveBeenCalledWith('integration-123', fetched);
    }
  );
});

describe('cached repository snapshot with an unreadable id', () => {
  beforeEach(() => {
    mockGetSecurityAgentConfigWithStatus.mockResolvedValue({
      config: { repository_selection_mode: 'all' },
      storedConfig: { repository_selection_mode: 'all' },
      isEnabled: true,
      configRevision: 1,
    });
  });

  it('keeps an unmatched repository connected for orphan detection', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const orphaned = [
      { repoFullName: 'kilo/repo', findingCount: 4 },
      { repoFullName: 'kilo/gone', findingCount: 2 },
    ];
    mockGetOrphanedRepositoriesWithFindingCounts.mockResolvedValue(orphaned);

    const result = await createHandlersWithRepositorySnapshot(
      unreadableSnapshot
    ).getOrphanedRepositories({ ctx: context, input: {} });

    // The entry keeps its name even though its id cannot be matched, so only a
    // repository missing from the snapshot is reported as orphaned.
    expect(mockGetOrphanedRepositoriesWithFindingCounts).toHaveBeenCalledWith({
      owner: { organizationId: ORGANIZATION_ID },
      accessibleRepoFullNames: ['kilo/repo'],
    });
    expect(result).toEqual(orphaned);
    consoleError.mockRestore();
  });

  it('refetches a snapshot that kept some entries but dropped others', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const fetched = [
      { id: 1, full_name: 'kilo/repo', name: 'repo', private: true },
      { id: 2, full_name: 'kilo/other', name: 'other', private: true },
    ];
    mockFetchGitHubRepositories.mockResolvedValue(fetched);
    mockUpdateRepositoriesForIntegration.mockResolvedValue();

    const repositories = await createHandlersWithRepositorySnapshot(
      mixedSnapshot
    ).getRepositories.handler({
      ctx: context,
      input: {},
    });

    // Reading one numeric entry is not enough: the dropped one stays invisible
    // until the snapshot is rebuilt from the provider.
    expect(mockUpdateRepositoriesForIntegration).toHaveBeenCalledWith('integration-123', fetched);
    expect(repositories.map(repository => repository.fullName)).toEqual([
      'kilo/repo',
      'kilo/other',
    ]);
    consoleError.mockRestore();
  });

  it('still lists the entries it could read when the refresh fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockFetchGitHubRepositories.mockRejectedValue(new Error('GitHub unavailable'));

    const repositories = await createHandlersWithRepositorySnapshot(
      mixedSnapshot
    ).getRepositories.handler({
      ctx: context,
      input: {},
    });

    expect(repositories.map(repository => repository.fullName)).toEqual(['kilo/repo']);
    expect(consoleError).toHaveBeenCalledWith(
      'Could not refresh the cached GitHub repositories',
      expect.objectContaining({ ownerId: ORGANIZATION_ID, error: 'GitHub unavailable' })
    );
    consoleError.mockRestore();
  });
});
