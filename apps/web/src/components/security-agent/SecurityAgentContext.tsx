'use client';

import { createContext, use, useCallback, useEffect, useMemo, useReducer, useRef } from 'react';
import { useTRPC } from '@/lib/trpc/utils';
import {
  useQuery,
  useMutation,
  useQueries,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { toast } from 'sonner';
import type { SecurityFinding } from '@kilocode/db/schema';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { SecurityRemediationAdmissionRejectionReason } from '@kilocode/worker-utils/security-remediation-policy';
import {
  getSecurityCommandFailureMessage,
  type SecurityCommandType,
} from '@kilocode/app-shared/security-agent';
import type { SecurityAgentUiInteraction } from '@/lib/security-agent/core/schemas';
import type { DependabotAlertsAvailability } from '@/lib/security-agent/core/types';
import { isGitHubIntegrationError } from '@/lib/security-agent/core/error-display';
import type { DismissReason } from './DismissFindingDialog';
import { getRemediationUnavailableCopy } from './remediation-unavailable-copy';
import type {
  AnalysisMode,
  AutoAnalysisMinSeverity,
  AutoDismissConfidenceThreshold,
  AutoRemediationMinSeverity,
  NotificationMinSeverity,
  SlaConfig,
} from './security-config-types';
import {
  getSecurityAgentCommandFailureTitle,
  getSecurityAgentDismissalTerminalTitle,
  isSecurityCommandInProgressError,
  securityAgentCommandAdmissionCopy,
  securityCommandInProgressCopy,
  securityCommandReplayedCopy,
} from './security-agent-command-copy';
import {
  deletedSecurityAgentFindingsScopes,
  getSecurityAgentInvalidationScopesForCommand,
  type SecurityAgentInvalidationScope,
} from './security-agent-command-invalidation';
import { shouldRetrySecurityAgentQuery } from './security-agent-query-error';
import {
  stabilizeSecurityAgentActiveCommandState,
  type StabilizedSecurityAgentActiveCommandState,
} from './security-agent-active-command-state';
import {
  getSecurityAgentSetupState,
  type SecurityAgentSetupState,
} from './security-agent-setup-state';

type SecurityAgentContextValue = {
  organizationId: string | undefined;
  isOrg: boolean;
  canViewAuditReport: boolean;

  // Permission & config state
  hasIntegration: boolean;
  hasPermission: boolean;
  integrationId: string | null;
  isLoadingPermission: boolean;
  isLoadingConfig: boolean;
  permissionError: unknown;
  configError: unknown;
  refetchPermission: () => Promise<unknown>;
  isFetchingPermission: boolean;
  isFetchingConfig: boolean;
  reauthorizeUrl: string | undefined;
  isEnabled: boolean | undefined;
  hasConfig: boolean;
  configData:
    | {
        hasConfig: boolean;
        isEnabled: boolean;
        slaCriticalDays: number;
        slaHighDays: number;
        slaMediumDays: number;
        slaLowDays: number;
        slaEnabled: boolean;
        repositorySelectionMode: 'all' | 'selected';
        selectedRepositoryIds: number[];
        modelSlug?: string;
        triageModelSlug?: string;
        analysisModelSlug?: string;
        analysisMode: AnalysisMode;
        autoDismissEnabled: boolean;
        autoDismissConfidenceThreshold: AutoDismissConfidenceThreshold;
        autoAnalysisEnabled: boolean;
        autoAnalysisMinSeverity: AutoAnalysisMinSeverity;
        autoAnalysisIncludeExisting: boolean;
        autoRemediationEnabled: boolean;
        autoRemediationMinSeverity: AutoRemediationMinSeverity;
        autoRemediationIncludeExisting: boolean;
        autoRemediationRequireApproval: boolean;
        autoRemediationEnabledAt: string | null;
        remediationModelSlug?: string;
        slaNotificationsEnabled: boolean;
        slaNotificationMinSeverity: NotificationMinSeverity;
        slaNotificationWarningDays: number;
        newFindingNotificationsEnabled: boolean;
        newFindingNotificationMinSeverity: NotificationMinSeverity;
      }
    | undefined;
  refetchConfig: () => Promise<unknown>;

  // Repositories
  allRepositories: Array<{
    id: number;
    fullName: string;
    name: string;
    private: boolean;
    dependabotAlerts: DependabotAlertsAvailability;
  }>;
  filteredRepositories: Array<{
    id: number;
    fullName: string;
    name: string;
    private: boolean;
    dependabotAlerts: DependabotAlertsAvailability;
  }>;

  // Mutation handlers
  trackUiInteraction: (interaction: SecurityAgentUiInteraction) => void;
  handleSync: (repoFullName?: string) => void;
  handleDismiss: (
    finding: SecurityFinding,
    reason: DismissReason,
    comment?: string,
    onSuccess?: () => void
  ) => void;
  handleSaveConfig: (
    config: SlaConfig & {
      slaEnabled: boolean;
      repositorySelectionMode: 'all' | 'selected';
      selectedRepositoryIds: number[];
      triageModelSlug: string;
      analysisModelSlug: string;
      modelSlug?: string;
      analysisMode: AnalysisMode;
      autoDismissEnabled: boolean;
      autoDismissConfidenceThreshold: AutoDismissConfidenceThreshold;
      autoAnalysisEnabled: boolean;
      autoAnalysisMinSeverity: AutoAnalysisMinSeverity;
      autoAnalysisIncludeExisting: boolean;
      autoRemediationEnabled: boolean;
      autoRemediationMinSeverity: AutoRemediationMinSeverity;
      autoRemediationIncludeExisting: boolean;
      autoRemediationRequireApproval: boolean;
      remediationModelSlug: string;
      slaNotificationsEnabled: boolean;
      slaNotificationMinSeverity: NotificationMinSeverity;
      slaNotificationWarningDays: number;
      newFindingNotificationsEnabled: boolean;
      newFindingNotificationMinSeverity: NotificationMinSeverity;
    },
    options?: { onSuccess?: () => void; onError?: () => void }
  ) => void;
  handleToggleEnabled: (
    enabled: boolean,
    repositorySelection: {
      repositorySelectionMode: 'all' | 'selected';
      selectedRepositoryIds: number[];
    }
  ) => void;
  handleStartAnalysis: (
    findingId: string,
    options?: { forceSandbox?: boolean; retrySandboxOnly?: boolean; restartActive?: boolean }
  ) => void;
  handleStartRemediation: (findingId: string) => void;
  handleRetryRemediation: (findingId: string) => void;
  handleCancelRemediation: (attemptId: string, findingId?: string) => void;
  handleDeleteFindings: (repoFullName: string, onSuccess?: () => void) => void;

  // Mutation states
  isSyncing: boolean;
  isDismissing: boolean;
  isSavingConfig: boolean;
  isTogglingEnabled: boolean;
  isDeletingFindings: boolean;

  // Analysis tracking
  startingAnalysisIds: Set<string>;
  startingRemediationIds: Set<string>;
  cancellingRemediationAttemptIds: Set<string>;

  // GitHub error
  gitHubError: string | null;
};

const SecurityAgentContext = createContext<SecurityAgentContextValue | null>(null);

export function canViewSecurityAgentAuditReport(
  isOrg: boolean,
  organizationRole: OrganizationRole | undefined
): boolean {
  return !isOrg || canManageOrganizationBilling(organizationRole);
}

export function useSecurityAgentSetupState(): SecurityAgentSetupState {
  const {
    organizationId,
    isOrg,
    hasIntegration,
    hasConfig,
    isEnabled,
    isLoadingPermission,
    isLoadingConfig,
    permissionError,
    configError,
  } = useSecurityAgent();

  return useMemo(
    () =>
      getSecurityAgentSetupState({
        organizationId,
        isOrg,
        hasIntegration,
        hasConfig,
        isEnabled,
        isLoadingPermission,
        isLoadingConfig,
        permissionError,
        configError,
      }),
    [
      organizationId,
      isOrg,
      hasIntegration,
      hasConfig,
      isEnabled,
      isLoadingPermission,
      isLoadingConfig,
      permissionError,
      configError,
    ]
  );
}

export function useSecurityAgent() {
  const ctx = use(SecurityAgentContext);
  if (!ctx) {
    throw new Error('useSecurityAgent must be used within a SecurityAgentProvider');
  }
  return ctx;
}

function getOptionalStringField(source: unknown, key: string): string | undefined {
  if (typeof source !== 'object' || source === null) {
    return undefined;
  }
  const value = Reflect.get(source, key);
  return typeof value === 'string' ? value : undefined;
}

/**
 * Refetches the config when a save fails with a stale-revision CONFLICT so the
 * next Save uses the fresh revision. Returns true when it refetched.
 */
export function refetchConfigOnConflictError(
  error: unknown,
  refetchConfig: () => Promise<unknown>
): boolean {
  if (!error || typeof error !== 'object') return false;
  const data = (error as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return false;
  if ((data as { code?: unknown }).code !== 'CONFLICT') return false;
  void refetchConfig();
  return true;
}

const COMMAND_POLL_INTERVAL_MS = 3000;
const COMMAND_STATUS_BATCH_SIZE = 100;
const EMPTY_REPOSITORIES: SecurityAgentContextValue['allRepositories'] = [];
const EMPTY_REPOSITORY_IDS: number[] = [];

export type SecurityAgentCommand = {
  id: string;
  commandType: SecurityCommandType;
  findingId: string | null;
  status: 'accepted' | 'running' | 'succeeded' | 'failed' | 'no_op';
  resultCode: string | null;
  lastErrorRedacted: string | null;
};

export function isActiveSecurityAgentCommand(command: SecurityAgentCommand): boolean {
  return command.status === 'accepted' || command.status === 'running';
}

function areSecurityAgentCommandsEqual(
  left: readonly SecurityAgentCommand[],
  right: readonly SecurityAgentCommand[]
): boolean {
  if (left.length !== right.length) return false;
  return left.every((command, index) => {
    const other = right[index];
    return (
      command.id === other.id &&
      command.commandType === other.commandType &&
      command.findingId === other.findingId &&
      command.status === other.status &&
      command.resultCode === other.resultCode &&
      command.lastErrorRedacted === other.lastErrorRedacted
    );
  });
}

export function getSecurityAgentCommandStatusBatches(commandIds: Iterable<string>): string[][] {
  const sortedIds = [...new Set(commandIds)].sort();
  const batches: string[][] = [];
  for (let index = 0; index < sortedIds.length; index += COMMAND_STATUS_BATCH_SIZE) {
    batches.push(sortedIds.slice(index, index + COMMAND_STATUS_BATCH_SIZE));
  }
  return batches;
}

export function shouldPollSecurityAgentCommandStatuses(
  commands: readonly SecurityAgentCommand[] | undefined
): boolean {
  return commands?.some(isActiveSecurityAgentCommand) ?? false;
}

type SecurityAgentCommandQuery = {
  state: { data?: readonly SecurityAgentCommand[] };
};

const getActiveCommandsRefetchInterval = (query: SecurityAgentCommandQuery) =>
  query.state.data && query.state.data.length > 0 ? COMMAND_POLL_INTERVAL_MS : false;

const getCommandStatusRefetchInterval = (query: SecurityAgentCommandQuery) =>
  shouldPollSecurityAgentCommandStatuses(query.state.data) ? COMMAND_POLL_INTERVAL_MS : false;

function combineSecurityAgentPolledCommands(
  results: readonly { data?: SecurityAgentCommand[] }[]
): SecurityAgentCommand[] {
  return results.flatMap(result => result.data ?? []);
}

export function mergeSecurityAgentActiveCommands(
  recoveredCommands: readonly SecurityAgentCommand[],
  polledCommands: readonly (SecurityAgentCommand | undefined)[]
): SecurityAgentCommand[] {
  const activeCommands = new Map<string, SecurityAgentCommand>();
  for (const command of recoveredCommands) {
    if (isActiveSecurityAgentCommand(command)) activeCommands.set(command.id, command);
  }
  for (const command of polledCommands) {
    if (!command) continue;
    if (isActiveSecurityAgentCommand(command)) {
      activeCommands.set(command.id, command);
    } else {
      activeCommands.delete(command.id);
    }
  }
  return [...activeCommands.values()];
}

export function getSecurityAgentActiveCommandState(
  activeCommands: readonly SecurityAgentCommand[],
  optimisticStartingAnalysisIds: ReadonlySet<string>
): {
  hasActiveSyncCommand: boolean;
  hasActiveDismissCommand: boolean;
  startingAnalysisIds: Set<string>;
} {
  const startingAnalysisIds = new Set(optimisticStartingAnalysisIds);
  let hasActiveSyncCommand = false;
  let hasActiveDismissCommand = false;

  for (const command of activeCommands) {
    if (command.commandType === 'sync') hasActiveSyncCommand = true;
    if (command.commandType === 'dismiss_finding') hasActiveDismissCommand = true;
    if (command.commandType === 'start_analysis' && command.findingId) {
      startingAnalysisIds.add(command.findingId);
    }
  }

  return { hasActiveSyncCommand, hasActiveDismissCommand, startingAnalysisIds };
}

export function getUnprocessedTerminalSecurityAgentCommands(
  commands: readonly (SecurityAgentCommand | undefined)[],
  processedTerminalCommandIds: ReadonlySet<string>
): SecurityAgentCommand[] {
  return commands.filter((command): command is SecurityAgentCommand => {
    if (!command) return false;
    return !isActiveSecurityAgentCommand(command) && !processedTerminalCommandIds.has(command.id);
  });
}

export function shouldRunSecurityAgentCommandSuccessCallback(
  command: SecurityAgentCommand
): boolean {
  return command.status === 'succeeded' || command.status === 'no_op';
}

type SecurityAgentProviderState = {
  optimisticStartingAnalysisIds: Set<string>;
  optimisticStartingRemediationIds: Set<string>;
  optimisticCancellingRemediationAttemptIds: Set<string>;
  trackedCommandIds: Set<string>;
  processedTerminalCommandIds: Set<string>;
  gitHubError: string | null;
};

type SecurityAgentProviderAction =
  | { type: 'track-command'; commandId: string }
  | { type: 'add-optimistic-analysis'; findingId: string }
  | { type: 'remove-optimistic-analysis'; findingId: string }
  | { type: 'add-optimistic-remediation'; findingId: string }
  | { type: 'remove-optimistic-remediation'; findingId: string }
  | { type: 'add-cancelling-remediation'; attemptId: string }
  | { type: 'remove-cancelling-remediation'; attemptId: string }
  | { type: 'settle-commands'; commands: SecurityAgentCommand[]; gitHubError?: string }
  | { type: 'prune-processed-commands'; polledCommandIds: Set<string> }
  | { type: 'set-github-error'; error: string | null };

function createSecurityAgentProviderState(): SecurityAgentProviderState {
  return {
    optimisticStartingAnalysisIds: new Set(),
    optimisticStartingRemediationIds: new Set(),
    optimisticCancellingRemediationAttemptIds: new Set(),
    trackedCommandIds: new Set(),
    processedTerminalCommandIds: new Set(),
    gitHubError: null,
  };
}

function securityAgentProviderReducer(
  state: SecurityAgentProviderState,
  action: SecurityAgentProviderAction
): SecurityAgentProviderState {
  switch (action.type) {
    case 'track-command':
      if (state.trackedCommandIds.has(action.commandId)) return state;
      return {
        ...state,
        trackedCommandIds: new Set(state.trackedCommandIds).add(action.commandId),
      };
    case 'add-optimistic-analysis':
      if (state.optimisticStartingAnalysisIds.has(action.findingId)) return state;
      return {
        ...state,
        optimisticStartingAnalysisIds: new Set(state.optimisticStartingAnalysisIds).add(
          action.findingId
        ),
      };
    case 'remove-optimistic-analysis': {
      if (!state.optimisticStartingAnalysisIds.has(action.findingId)) return state;
      const optimisticStartingAnalysisIds = new Set(state.optimisticStartingAnalysisIds);
      optimisticStartingAnalysisIds.delete(action.findingId);
      return { ...state, optimisticStartingAnalysisIds };
    }
    case 'add-optimistic-remediation':
      if (state.optimisticStartingRemediationIds.has(action.findingId)) return state;
      return {
        ...state,
        optimisticStartingRemediationIds: new Set(state.optimisticStartingRemediationIds).add(
          action.findingId
        ),
      };
    case 'remove-optimistic-remediation': {
      if (!state.optimisticStartingRemediationIds.has(action.findingId)) return state;
      const optimisticStartingRemediationIds = new Set(state.optimisticStartingRemediationIds);
      optimisticStartingRemediationIds.delete(action.findingId);
      return { ...state, optimisticStartingRemediationIds };
    }
    case 'add-cancelling-remediation':
      if (state.optimisticCancellingRemediationAttemptIds.has(action.attemptId)) return state;
      return {
        ...state,
        optimisticCancellingRemediationAttemptIds: new Set(
          state.optimisticCancellingRemediationAttemptIds
        ).add(action.attemptId),
      };
    case 'remove-cancelling-remediation': {
      if (!state.optimisticCancellingRemediationAttemptIds.has(action.attemptId)) return state;
      const optimisticCancellingRemediationAttemptIds = new Set(
        state.optimisticCancellingRemediationAttemptIds
      );
      optimisticCancellingRemediationAttemptIds.delete(action.attemptId);
      return { ...state, optimisticCancellingRemediationAttemptIds };
    }
    case 'settle-commands': {
      let optimisticStartingAnalysisIds = state.optimisticStartingAnalysisIds;
      let optimisticStartingRemediationIds = state.optimisticStartingRemediationIds;
      let trackedCommandIds = state.trackedCommandIds;
      let processedTerminalCommandIds = state.processedTerminalCommandIds;
      for (const command of action.commands) {
        if (command.findingId) {
          if (optimisticStartingAnalysisIds.has(command.findingId)) {
            if (optimisticStartingAnalysisIds === state.optimisticStartingAnalysisIds) {
              optimisticStartingAnalysisIds = new Set(optimisticStartingAnalysisIds);
            }
            optimisticStartingAnalysisIds.delete(command.findingId);
          }
          if (optimisticStartingRemediationIds.has(command.findingId)) {
            if (optimisticStartingRemediationIds === state.optimisticStartingRemediationIds) {
              optimisticStartingRemediationIds = new Set(optimisticStartingRemediationIds);
            }
            optimisticStartingRemediationIds.delete(command.findingId);
          }
        }
        if (trackedCommandIds.has(command.id)) {
          if (trackedCommandIds === state.trackedCommandIds) {
            trackedCommandIds = new Set(trackedCommandIds);
          }
          trackedCommandIds.delete(command.id);
        }
        if (!processedTerminalCommandIds.has(command.id)) {
          if (processedTerminalCommandIds === state.processedTerminalCommandIds) {
            processedTerminalCommandIds = new Set(processedTerminalCommandIds);
          }
          processedTerminalCommandIds.add(command.id);
        }
      }
      const gitHubError = action.gitHubError ?? state.gitHubError;
      if (
        optimisticStartingAnalysisIds === state.optimisticStartingAnalysisIds &&
        optimisticStartingRemediationIds === state.optimisticStartingRemediationIds &&
        trackedCommandIds === state.trackedCommandIds &&
        processedTerminalCommandIds === state.processedTerminalCommandIds &&
        gitHubError === state.gitHubError
      ) {
        return state;
      }
      return {
        optimisticStartingAnalysisIds,
        optimisticStartingRemediationIds,
        optimisticCancellingRemediationAttemptIds: state.optimisticCancellingRemediationAttemptIds,
        trackedCommandIds,
        processedTerminalCommandIds,
        gitHubError,
      };
    }
    case 'prune-processed-commands': {
      const processedTerminalCommandIds = new Set(
        [...state.processedTerminalCommandIds].filter(commandId =>
          action.polledCommandIds.has(commandId)
        )
      );
      return processedTerminalCommandIds.size === state.processedTerminalCommandIds.size
        ? state
        : { ...state, processedTerminalCommandIds };
    }
    case 'set-github-error':
      if (state.gitHubError === action.error) return state;
      return { ...state, gitHubError: action.error };
  }
}

function commandFailureDescription(command: SecurityAgentCommand): string {
  return getSecurityCommandFailureMessage(command);
}

export function getSecurityAgentCommandGitHubError(
  command: SecurityAgentCommand
): string | undefined {
  if (
    command.resultCode !== 'GITHUB_AUTH_INVALID' &&
    command.resultCode !== 'GITHUB_TOKEN_UNAVAILABLE'
  ) {
    return undefined;
  }
  return commandFailureDescription(command);
}

type SecurityAgentProviderProps = {
  organizationId?: string;
  organizationRole?: OrganizationRole;
  children: React.ReactNode;
};

type SecurityAgentTrpcUtils = ReturnType<typeof useTRPC>;

function invalidateSecurityAgentQueryScopesForOwner(
  input: {
    isOrg: boolean;
    organizationId?: string;
    queryClient: QueryClient;
    trpc: SecurityAgentTrpcUtils;
  },
  scopes: Iterable<SecurityAgentInvalidationScope>
) {
  const { isOrg, organizationId, queryClient, trpc } = input;
  const scopeSet = new Set(scopes);
  const invalidations: Promise<unknown>[] = [];

  if (isOrg && organizationId) {
    const ownerInput = { organizationId };
    if (scopeSet.has('findings')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.listFindings.queryKey(ownerInput),
        })
      );
    }
    if (scopeSet.has('findingDetails')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getFinding.queryKey(ownerInput),
        })
      );
    }
    if (scopeSet.has('analysis')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getAnalysis.queryKey(ownerInput),
        })
      );
    }
    if (scopeSet.has('stats')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getStats.queryKey(ownerInput),
        })
      );
    }
    if (scopeSet.has('dashboardStats')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getDashboardStats.queryKey(ownerInput),
        })
      );
    }
    if (scopeSet.has('lastSyncTime')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getLastSyncTime.queryKey(ownerInput),
        })
      );
    }
    if (scopeSet.has('repositories')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getRepositories.queryKey(ownerInput),
        })
      );
    }
    if (scopeSet.has('orphanedRepositories')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getOrphanedRepositories.queryKey(ownerInput),
        })
      );
    }
    if (scopeSet.has('autoDismissEligible')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getAutoDismissEligible.queryKey(ownerInput),
        })
      );
    }
    if (scopeSet.has('permissionStatus')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getPermissionStatus.queryKey(ownerInput),
        })
      );
    }
    if (scopeSet.has('config')) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: trpc.organizations.securityAgent.getConfig.queryKey(ownerInput),
        })
      );
    }
    void Promise.all(invalidations);
    return;
  }

  if (scopeSet.has('findings')) {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: trpc.securityAgent.listFindings.queryKey() })
    );
  }
  if (scopeSet.has('findingDetails')) {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: trpc.securityAgent.getFinding.queryKey() })
    );
  }
  if (scopeSet.has('analysis')) {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: trpc.securityAgent.getAnalysis.queryKey() })
    );
  }
  if (scopeSet.has('stats')) {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: trpc.securityAgent.getStats.queryKey() })
    );
  }
  if (scopeSet.has('dashboardStats')) {
    invalidations.push(
      queryClient.invalidateQueries({
        queryKey: trpc.securityAgent.getDashboardStats.queryKey(),
      })
    );
  }
  if (scopeSet.has('lastSyncTime')) {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: trpc.securityAgent.getLastSyncTime.queryKey() })
    );
  }
  if (scopeSet.has('repositories')) {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: trpc.securityAgent.getRepositories.queryKey() })
    );
  }
  if (scopeSet.has('orphanedRepositories')) {
    invalidations.push(
      queryClient.invalidateQueries({
        queryKey: trpc.securityAgent.getOrphanedRepositories.queryKey(),
      })
    );
  }
  if (scopeSet.has('autoDismissEligible')) {
    invalidations.push(
      queryClient.invalidateQueries({
        queryKey: trpc.securityAgent.getAutoDismissEligible.queryKey(),
      })
    );
  }
  if (scopeSet.has('permissionStatus')) {
    invalidations.push(
      queryClient.invalidateQueries({
        queryKey: trpc.securityAgent.getPermissionStatus.queryKey(),
      })
    );
  }
  if (scopeSet.has('config')) {
    invalidations.push(
      queryClient.invalidateQueries({ queryKey: trpc.securityAgent.getConfig.queryKey() })
    );
  }
  void Promise.all(invalidations);
}

function useSecurityAgentProviderValue(
  organizationId: string | undefined,
  organizationRole: OrganizationRole | undefined
): SecurityAgentContextValue {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const isOrg = !!organizationId;
  const canViewAuditReport = canViewSecurityAgentAuditReport(isOrg, organizationRole);

  const [providerState, dispatchProviderState] = useReducer(
    securityAgentProviderReducer,
    undefined,
    createSecurityAgentProviderState
  );
  const toggleEnabledInFlightRef = useRef(false);
  const commandSuccessCallbacksRef = useRef<Map<string, () => void> | null>(null);

  // A replayed command admission has no command id: there is nothing to track.
  const trackCommand = useCallback((commandId: string | undefined, onSuccess?: () => void) => {
    if (!commandId) return;
    if (onSuccess) {
      if (commandSuccessCallbacksRef.current === null) {
        commandSuccessCallbacksRef.current = new Map();
      }
      commandSuccessCallbacksRef.current.set(commandId, onSuccess);
    }
    dispatchProviderState({ type: 'track-command', commandId });
  }, []);

  function invalidateSecurityAgentQueryScopes(scopes: Iterable<SecurityAgentInvalidationScope>) {
    invalidateSecurityAgentQueryScopesForOwner(
      { isOrg, organizationId, queryClient, trpc },
      scopes
    );
  }

  function invalidateRemediationQueries() {
    invalidateSecurityAgentQueryScopes(
      getSecurityAgentInvalidationScopesForCommand('apply_auto_remediation')
    );
  }

  function settleRemediationAdmission(
    result:
      | { queued: true }
      | { queued: false; reason: SecurityRemediationAdmissionRejectionReason },
    findingId: string,
    messages: { queued: string; unavailable: string }
  ) {
    if (result.queued) {
      toast.success(messages.queued);
    } else {
      toast.error(messages.unavailable, {
        description: getRemediationUnavailableCopy(result.reason),
        duration: 8000,
      });
    }
    dispatchProviderState({ type: 'remove-optimistic-remediation', findingId });
    invalidateRemediationQueries();
  }

  function settleRemediationError(error: { message: string }, findingId: string, title: string) {
    toast.error(title, { description: error.message, duration: 8000 });
    dispatchProviderState({ type: 'remove-optimistic-remediation', findingId });
    invalidateRemediationQueries();
  }

  // Permission status query
  const {
    data: permissionData,
    error: rawPermissionError,
    refetch: refetchPermission,
    isLoading: isLoadingPermission,
    isFetching: isFetchingPermission,
  } = useQuery({
    ...(isOrg
      ? trpc.organizations.securityAgent.getPermissionStatus.queryOptions({ organizationId })
      : trpc.securityAgent.getPermissionStatus.queryOptions()),
    retry: shouldRetrySecurityAgentQuery,
    retryDelay: 0,
  });

  // Config query
  const {
    data: configData,
    error: rawConfigError,
    refetch: refetchConfig,
    isLoading: isLoadingConfig,
    isFetching: isFetchingConfig,
  } = useQuery({
    ...(isOrg
      ? trpc.organizations.securityAgent.getConfig.queryOptions({ organizationId })
      : trpc.securityAgent.getConfig.queryOptions()),
    retry: shouldRetrySecurityAgentQuery,
    retryDelay: 0,
  });

  // Repositories query
  const { data: reposData } = useQuery(
    isOrg
      ? trpc.organizations.securityAgent.getRepositories.queryOptions({ organizationId })
      : trpc.securityAgent.getRepositories.queryOptions()
  );

  const { data: activeCommandsData } = useQuery({
    ...(isOrg
      ? trpc.organizations.securityAgent.listActiveCommands.queryOptions({ organizationId })
      : trpc.securityAgent.listActiveCommands.queryOptions()),
    refetchInterval: getActiveCommandsRefetchInterval,
  });

  const commandIdsToPollRef = useRef<Set<string> | null>(null);
  const commandIdsToPoll = useMemo(() => {
    const next = new Set(providerState.trackedCommandIds);
    for (const command of activeCommandsData ?? []) next.add(command.id);
    const previous = commandIdsToPollRef.current;
    if (
      previous &&
      previous.size === next.size &&
      [...next].every(commandId => previous.has(commandId))
    ) {
      return previous;
    }
    commandIdsToPollRef.current = next;
    return next;
  }, [activeCommandsData, providerState.trackedCommandIds]);

  useEffect(() => {
    if (
      [...providerState.processedTerminalCommandIds].some(
        commandId => !commandIdsToPoll.has(commandId)
      )
    ) {
      dispatchProviderState({
        type: 'prune-processed-commands',
        polledCommandIds: commandIdsToPoll,
      });
    }
  }, [commandIdsToPoll, providerState.processedTerminalCommandIds]);

  const commandStatusQueryOptions = useMemo(
    () =>
      getSecurityAgentCommandStatusBatches(commandIdsToPoll).map(commandIds => ({
        ...(isOrg
          ? trpc.organizations.securityAgent.getCommandStatuses.queryOptions({
              organizationId,
              commandIds,
            })
          : trpc.securityAgent.getCommandStatuses.queryOptions({ commandIds })),
        refetchInterval: getCommandStatusRefetchInterval,
      })),
    [commandIdsToPoll, isOrg, organizationId, trpc]
  );
  const polledCommands = useQueries({
    queries: commandStatusQueryOptions,
    combine: combineSecurityAgentPolledCommands,
  });
  const activeCommandsRef = useRef<SecurityAgentCommand[] | null>(null);
  const activeCommands = useMemo(() => {
    const next = mergeSecurityAgentActiveCommands(activeCommandsData ?? [], polledCommands);
    const previous = activeCommandsRef.current;
    if (previous && areSecurityAgentCommandsEqual(previous, next)) {
      return previous;
    }
    activeCommandsRef.current = next;
    return next;
  }, [activeCommandsData, polledCommands]);
  const activeCommandState = useMemo(
    () =>
      getSecurityAgentActiveCommandState(
        activeCommands,
        providerState.optimisticStartingAnalysisIds
      ),
    [activeCommands, providerState.optimisticStartingAnalysisIds]
  );
  const stabilizedActiveCommandStateRef = useRef<StabilizedSecurityAgentActiveCommandState | null>(
    null
  );
  const stableActiveCommandState = useMemo(() => {
    const entry = stabilizeSecurityAgentActiveCommandState(
      activeCommandState,
      stabilizedActiveCommandStateRef.current
    );
    stabilizedActiveCommandStateRef.current = entry;
    return entry.state;
  }, [activeCommandState]);
  const { hasActiveSyncCommand, hasActiveDismissCommand, startingAnalysisIds } =
    stableActiveCommandState;

  useEffect(() => {
    const unprocessedTerminalCommands = getUnprocessedTerminalSecurityAgentCommands(
      polledCommands,
      providerState.processedTerminalCommandIds
    );
    if (unprocessedTerminalCommands.length === 0) return;

    let terminalGitHubError: string | undefined;
    for (const command of unprocessedTerminalCommands) {
      invalidateSecurityAgentQueryScopesForOwner(
        { isOrg, organizationId, queryClient, trpc },
        getSecurityAgentInvalidationScopesForCommand(command.commandType)
      );
      const successCallback = commandSuccessCallbacksRef.current?.get(command.id);
      commandSuccessCallbacksRef.current?.delete(command.id);
      if (command.status === 'failed') {
        const title = getSecurityAgentCommandFailureTitle(command.commandType);
        terminalGitHubError = getSecurityAgentCommandGitHubError(command) ?? terminalGitHubError;
        toast.error(title, { description: commandFailureDescription(command), duration: 8000 });
      } else if (shouldRunSecurityAgentCommandSuccessCallback(command)) {
        successCallback?.();
        if (command.commandType === 'dismiss_finding') {
          toast.success(getSecurityAgentDismissalTerminalTitle(command.status));
        } else if (command.commandType === 'apply_auto_remediation') {
          toast.success(
            command.status === 'no_op'
              ? 'No existing findings queued'
              : 'Existing remediations queued'
          );
        }
      }
    }

    dispatchProviderState({
      type: 'settle-commands',
      commands: unprocessedTerminalCommands,
      gitHubError: terminalGitHubError,
    });
  }, [
    polledCommands,
    providerState.processedTerminalCommandIds,
    isOrg,
    organizationId,
    queryClient,
    trpc,
  ]);

  // ---- Mutations (org) ----
  const { mutate: orgTrackUiInteractionMutate } = useMutation(
    trpc.organizations.securityAgent.trackUiInteraction.mutationOptions()
  );
  const { mutate: orgSyncMutate, isPending: isOrgSyncPending } = useMutation(
    trpc.organizations.securityAgent.triggerSync.mutationOptions({
      onSuccess: data => {
        dispatchProviderState({ type: 'set-github-error', error: null });
        if ('replayed' in data) {
          toast.info(securityCommandReplayedCopy.sync.title, {
            description: securityCommandReplayedCopy.sync.description,
          });
        } else {
          toast.success(securityAgentCommandAdmissionCopy.sync.successTitle);
        }
        trackCommand(data.commandId);
      },
      onError: error => {
        const message = error instanceof Error ? error.message : String(error);
        const inProgress = securityCommandInProgressCopy('sync');
        if (inProgress && isSecurityCommandInProgressError(error)) {
          toast.info(inProgress.title, { description: inProgress.description });
          return;
        }
        if (isGitHubIntegrationError(error)) {
          dispatchProviderState({ type: 'set-github-error', error: message });
          toast.error('GitHub integration error', {
            description: 'GitHub App may have been uninstalled. Check integrations, then retry.',
          });
        } else {
          toast.error(securityAgentCommandAdmissionCopy.sync.failureTitle, {
            description: message,
          });
        }
      },
    })
  );

  const { mutate: orgDismissMutate, isPending: isOrgDismissPending } = useMutation(
    trpc.organizations.securityAgent.dismissFinding.mutationOptions({
      onSuccess: data => {
        if ('replayed' in data) {
          toast.info(securityCommandReplayedCopy.dismiss_finding.title, {
            description: securityCommandReplayedCopy.dismiss_finding.description,
          });
        } else {
          toast.success(securityAgentCommandAdmissionCopy.dismiss_finding.successTitle);
        }
        trackCommand(data.commandId);
      },
      onError: error => {
        const inProgress = securityCommandInProgressCopy('dismiss_finding');
        if (inProgress && isSecurityCommandInProgressError(error)) {
          toast.info(inProgress.title, { description: inProgress.description });
          return;
        }
        toast.error('Failed to dismiss finding', { description: error.message });
      },
    })
  );

  const { mutate: orgSaveConfigMutate, isPending: isOrgSaveConfigPending } = useMutation(
    trpc.organizations.securityAgent.saveConfig.mutationOptions({
      onSuccess: async data => {
        toast.success('Configuration saved');
        if (data.existingRemediationCommandId) {
          trackCommand(data.existingRemediationCommandId);
        }
        await refetchConfig();
        invalidateSecurityAgentQueryScopes([
          'config',
          'findings',
          'analysis',
          'stats',
          'dashboardStats',
        ]);
      },
      onError: error => {
        toast.error('Failed to save configuration', { description: error.message });
        refetchConfigOnConflictError(error, refetchConfig);
      },
    })
  );

  const { mutate: orgSetEnabledMutate, isPending: isOrgSetEnabledPending } = useMutation(
    trpc.organizations.securityAgent.setEnabled.mutationOptions({
      onSuccess: async data => {
        if ('initialSyncAdmissionFailed' in data && data.initialSyncAdmissionFailed) {
          toast.warning(securityAgentCommandAdmissionCopy.enable_initial_sync.successTitle, {
            description: securityAgentCommandAdmissionCopy.enable_initial_sync.failureDescription,
          });
        } else if ('initialSync' in data && data.initialSync) {
          toast.success(securityAgentCommandAdmissionCopy.enable_initial_sync.successTitle, {
            description: securityAgentCommandAdmissionCopy.enable_initial_sync.successDescription,
          });
          trackCommand(data.initialSync.commandId);
        } else {
          toast.success('Security Agent setting updated');
        }
        await refetchConfig();
        invalidateSecurityAgentQueryScopes(['config', 'repositories', 'permissionStatus']);
      },
      onError: error => {
        toast.error('Failed to toggle Security Agent', { description: error.message });
      },
      onSettled: () => {
        toggleEnabledInFlightRef.current = false;
      },
    })
  );

  const { mutate: orgStartAnalysisMutate } = useMutation(
    trpc.organizations.securityAgent.startAnalysis.mutationOptions({
      onSuccess: async (data, variables) => {
        dispatchProviderState({ type: 'set-github-error', error: null });
        toast.success(
          variables.restartActive
            ? 'Analysis restart queued'
            : securityAgentCommandAdmissionCopy.start_analysis.successTitle
        );
        trackCommand(data.commandId);
      },
      onError: (error, variables) => {
        const message = error instanceof Error ? error.message : String(error);
        const isRestart = variables.restartActive === true;
        const failureTitle = isRestart
          ? 'Failed to restart analysis'
          : securityAgentCommandAdmissionCopy.start_analysis.failureTitle;
        if (isGitHubIntegrationError(error)) {
          dispatchProviderState({ type: 'set-github-error', error: message });
          toast.error(isRestart ? failureTitle : 'GitHub integration error', {
            description: 'GitHub App may have been uninstalled. Check integrations, then retry.',
          });
        } else {
          toast.error(failureTitle, {
            description: message,
            duration: 8000,
          });
        }
        invalidateSecurityAgentQueryScopes(
          getSecurityAgentInvalidationScopesForCommand('start_analysis')
        );
        dispatchProviderState({
          type: 'remove-optimistic-analysis',
          findingId: variables.findingId,
        });
      },
    })
  );

  const { mutate: orgStartRemediationMutate } = useMutation(
    trpc.organizations.securityAgent.startRemediation.mutationOptions({
      onSuccess: (data, variables) => {
        settleRemediationAdmission(data, variables.findingId, {
          queued: 'Remediation queued',
          unavailable: 'Remediation unavailable',
        });
      },
      onError: (error, variables) => {
        settleRemediationError(error, variables.findingId, 'Failed to queue remediation');
      },
    })
  );

  const { mutate: orgRetryRemediationMutate } = useMutation(
    trpc.organizations.securityAgent.retryRemediation.mutationOptions({
      onSuccess: (data, variables) => {
        settleRemediationAdmission(data, variables.findingId, {
          queued: 'Remediation retry queued',
          unavailable: 'Remediation retry unavailable',
        });
      },
      onError: (error, variables) => {
        settleRemediationError(error, variables.findingId, 'Failed to retry remediation');
      },
    })
  );

  const { mutate: orgCancelRemediationMutate } = useMutation(
    trpc.organizations.securityAgent.cancelRemediation.mutationOptions({
      onSuccess: async (_data, variables) => {
        toast.success('Remediation cancellation requested');
        dispatchProviderState({
          type: 'remove-cancelling-remediation',
          attemptId: variables.attemptId,
        });
        invalidateRemediationQueries();
      },
      onError: (error, variables) => {
        toast.error('Failed to cancel remediation', { description: error.message, duration: 8000 });
        dispatchProviderState({
          type: 'remove-cancelling-remediation',
          attemptId: variables.attemptId,
        });
      },
    })
  );

  const { mutate: orgDeleteFindingsMutate, isPending: isOrgDeleteFindingsPending } = useMutation(
    trpc.organizations.securityAgent.deleteFindingsByRepository.mutationOptions({
      onSuccess: data => {
        toast.success('Findings deleted', {
          description: `${data.deletedCount} findings were permanently deleted`,
        });
        invalidateSecurityAgentQueryScopes(deletedSecurityAgentFindingsScopes);
      },
      onError: error => {
        toast.error('Failed to delete findings', { description: error.message });
      },
    })
  );

  // ---- Mutations (personal) ----
  const { mutate: personalTrackUiInteractionMutate } = useMutation(
    trpc.securityAgent.trackUiInteraction.mutationOptions()
  );
  const { mutate: personalSyncMutate, isPending: isPersonalSyncPending } = useMutation(
    trpc.securityAgent.triggerSync.mutationOptions({
      onSuccess: data => {
        dispatchProviderState({ type: 'set-github-error', error: null });
        if ('replayed' in data) {
          toast.info(securityCommandReplayedCopy.sync.title, {
            description: securityCommandReplayedCopy.sync.description,
          });
        } else {
          toast.success(securityAgentCommandAdmissionCopy.sync.successTitle);
        }
        trackCommand(data.commandId);
      },
      onError: error => {
        const message = error instanceof Error ? error.message : String(error);
        const inProgress = securityCommandInProgressCopy('sync');
        if (inProgress && isSecurityCommandInProgressError(error)) {
          toast.info(inProgress.title, { description: inProgress.description });
          return;
        }
        if (isGitHubIntegrationError(error)) {
          dispatchProviderState({ type: 'set-github-error', error: message });
          toast.error('GitHub integration error', {
            description: 'GitHub App may have been uninstalled. Check integrations, then retry.',
          });
        } else {
          toast.error(securityAgentCommandAdmissionCopy.sync.failureTitle, {
            description: message,
          });
        }
      },
    })
  );

  const { mutate: personalDismissMutate, isPending: isPersonalDismissPending } = useMutation(
    trpc.securityAgent.dismissFinding.mutationOptions({
      onSuccess: data => {
        if ('replayed' in data) {
          toast.info(securityCommandReplayedCopy.dismiss_finding.title, {
            description: securityCommandReplayedCopy.dismiss_finding.description,
          });
        } else {
          toast.success(securityAgentCommandAdmissionCopy.dismiss_finding.successTitle);
        }
        trackCommand(data.commandId);
      },
      onError: error => {
        const inProgress = securityCommandInProgressCopy('dismiss_finding');
        if (inProgress && isSecurityCommandInProgressError(error)) {
          toast.info(inProgress.title, { description: inProgress.description });
          return;
        }
        toast.error('Failed to dismiss finding', { description: error.message });
      },
    })
  );

  const { mutate: personalSaveConfigMutate, isPending: isPersonalSaveConfigPending } = useMutation(
    trpc.securityAgent.saveConfig.mutationOptions({
      onSuccess: async data => {
        toast.success('Configuration saved');
        if (data.existingRemediationCommandId) {
          trackCommand(data.existingRemediationCommandId);
        }
        await refetchConfig();
        invalidateSecurityAgentQueryScopes([
          'config',
          'findings',
          'analysis',
          'stats',
          'dashboardStats',
        ]);
      },
      onError: error => {
        toast.error('Failed to save configuration', { description: error.message });
        refetchConfigOnConflictError(error, refetchConfig);
      },
    })
  );

  const { mutate: personalSetEnabledMutate, isPending: isPersonalSetEnabledPending } = useMutation(
    trpc.securityAgent.setEnabled.mutationOptions({
      onSuccess: async data => {
        if ('initialSyncAdmissionFailed' in data && data.initialSyncAdmissionFailed) {
          toast.warning(securityAgentCommandAdmissionCopy.enable_initial_sync.successTitle, {
            description: securityAgentCommandAdmissionCopy.enable_initial_sync.failureDescription,
          });
        } else if ('initialSync' in data && data.initialSync) {
          toast.success(securityAgentCommandAdmissionCopy.enable_initial_sync.successTitle, {
            description: securityAgentCommandAdmissionCopy.enable_initial_sync.successDescription,
          });
          trackCommand(data.initialSync.commandId);
        } else {
          toast.success('Security Agent setting updated');
        }
        await refetchConfig();
        invalidateSecurityAgentQueryScopes(['config', 'repositories', 'permissionStatus']);
      },
      onError: error => {
        toast.error('Failed to toggle Security Agent', { description: error.message });
      },
      onSettled: () => {
        toggleEnabledInFlightRef.current = false;
      },
    })
  );

  const { mutate: personalStartAnalysisMutate } = useMutation(
    trpc.securityAgent.startAnalysis.mutationOptions({
      onSuccess: async (data, variables) => {
        dispatchProviderState({ type: 'set-github-error', error: null });
        toast.success(
          variables.restartActive
            ? 'Analysis restart queued'
            : securityAgentCommandAdmissionCopy.start_analysis.successTitle
        );
        trackCommand(data.commandId);
      },
      onError: (error, variables) => {
        const message = error instanceof Error ? error.message : String(error);
        const isRestart = variables.restartActive === true;
        const failureTitle = isRestart
          ? 'Failed to restart analysis'
          : securityAgentCommandAdmissionCopy.start_analysis.failureTitle;
        if (isGitHubIntegrationError(error)) {
          dispatchProviderState({ type: 'set-github-error', error: message });
          toast.error(isRestart ? failureTitle : 'GitHub integration error', {
            description: 'GitHub App may have been uninstalled. Check integrations, then retry.',
          });
        } else {
          toast.error(failureTitle, {
            description: message,
            duration: 8000,
          });
        }
        invalidateSecurityAgentQueryScopes(
          getSecurityAgentInvalidationScopesForCommand('start_analysis')
        );
        dispatchProviderState({
          type: 'remove-optimistic-analysis',
          findingId: variables.findingId,
        });
      },
    })
  );

  const { mutate: personalStartRemediationMutate } = useMutation(
    trpc.securityAgent.startRemediation.mutationOptions({
      onSuccess: (data, variables) => {
        settleRemediationAdmission(data, variables.findingId, {
          queued: 'Remediation queued',
          unavailable: 'Remediation unavailable',
        });
      },
      onError: (error, variables) => {
        settleRemediationError(error, variables.findingId, 'Failed to queue remediation');
      },
    })
  );

  const { mutate: personalRetryRemediationMutate } = useMutation(
    trpc.securityAgent.retryRemediation.mutationOptions({
      onSuccess: (data, variables) => {
        settleRemediationAdmission(data, variables.findingId, {
          queued: 'Remediation retry queued',
          unavailable: 'Remediation retry unavailable',
        });
      },
      onError: (error, variables) => {
        settleRemediationError(error, variables.findingId, 'Failed to retry remediation');
      },
    })
  );

  const { mutate: personalCancelRemediationMutate } = useMutation(
    trpc.securityAgent.cancelRemediation.mutationOptions({
      onSuccess: async (_data, variables) => {
        toast.success('Remediation cancellation requested');
        dispatchProviderState({
          type: 'remove-cancelling-remediation',
          attemptId: variables.attemptId,
        });
        invalidateRemediationQueries();
      },
      onError: (error, variables) => {
        toast.error('Failed to cancel remediation', { description: error.message, duration: 8000 });
        dispatchProviderState({
          type: 'remove-cancelling-remediation',
          attemptId: variables.attemptId,
        });
      },
    })
  );

  const { mutate: personalDeleteFindingsMutate, isPending: isPersonalDeleteFindingsPending } =
    useMutation(
      trpc.securityAgent.deleteFindingsByRepository.mutationOptions({
        onSuccess: data => {
          toast.success('Findings deleted', {
            description: `${data.deletedCount} findings were permanently deleted`,
          });
          invalidateSecurityAgentQueryScopes(deletedSecurityAgentFindingsScopes);
        },
        onError: error => {
          toast.error('Failed to delete findings', { description: error.message });
        },
      })
    );

  // ---- Handlers ----
  const handleSync = useCallback(
    (repoFullName?: string) => {
      if (isOrg && organizationId) {
        orgSyncMutate({ organizationId, repoFullName });
      } else {
        personalSyncMutate({ repoFullName });
      }
    },
    [isOrg, organizationId, orgSyncMutate, personalSyncMutate]
  );

  const handleDismiss = useCallback(
    (finding: SecurityFinding, reason: DismissReason, comment?: string, onSuccess?: () => void) => {
      if (isOrg && organizationId) {
        orgDismissMutate(
          { organizationId, findingId: finding.id, reason, comment },
          { onSuccess: data => trackCommand(data.commandId, onSuccess) }
        );
      } else {
        personalDismissMutate(
          { findingId: finding.id, reason, comment },
          { onSuccess: data => trackCommand(data.commandId, onSuccess) }
        );
      }
    },
    [isOrg, organizationId, orgDismissMutate, personalDismissMutate, trackCommand]
  );

  const configRevision = configData?.configRevision ?? null;

  const handleSaveConfig = useCallback(
    (
      config: SlaConfig & {
        slaEnabled: boolean;
        repositorySelectionMode: 'all' | 'selected';
        selectedRepositoryIds: number[];
        triageModelSlug: string;
        analysisModelSlug: string;
        modelSlug?: string;
        analysisMode: AnalysisMode;
        autoDismissEnabled: boolean;
        autoDismissConfidenceThreshold: AutoDismissConfidenceThreshold;
        autoAnalysisEnabled: boolean;
        autoAnalysisMinSeverity: AutoAnalysisMinSeverity;
        autoAnalysisIncludeExisting: boolean;
        autoRemediationEnabled: boolean;
        autoRemediationMinSeverity: AutoRemediationMinSeverity;
        autoRemediationIncludeExisting: boolean;
        autoRemediationRequireApproval: boolean;
        remediationModelSlug: string;
        slaNotificationsEnabled: boolean;
        slaNotificationMinSeverity: NotificationMinSeverity;
        slaNotificationWarningDays: number;
        newFindingNotificationsEnabled: boolean;
        newFindingNotificationMinSeverity: NotificationMinSeverity;
      },
      options?: { onSuccess?: () => void; onError?: () => void }
    ) => {
      const modelConfigPayload = {
        triageModelSlug: config.triageModelSlug,
        analysisModelSlug: config.analysisModelSlug,
        remediationModelSlug: config.remediationModelSlug,
        modelSlug: config.modelSlug,
      };

      if (isOrg && organizationId) {
        orgSaveConfigMutate(
          {
            organizationId,
            expectedRevision: configRevision,
            slaCriticalDays: config.critical,
            slaHighDays: config.high,
            slaMediumDays: config.medium,
            slaLowDays: config.low,
            slaEnabled: config.slaEnabled,
            repositorySelectionMode: config.repositorySelectionMode,
            selectedRepositoryIds: config.selectedRepositoryIds,
            analysisMode: config.analysisMode,
            autoDismissEnabled: config.autoDismissEnabled,
            autoDismissConfidenceThreshold: config.autoDismissConfidenceThreshold,
            autoAnalysisEnabled: config.autoAnalysisEnabled,
            autoAnalysisMinSeverity: config.autoAnalysisMinSeverity,
            autoAnalysisIncludeExisting: config.autoAnalysisIncludeExisting,
            autoRemediationEnabled: config.autoRemediationEnabled,
            autoRemediationMinSeverity: config.autoRemediationMinSeverity,
            autoRemediationIncludeExisting: config.autoRemediationIncludeExisting,
            autoRemediationRequireApproval: config.autoRemediationRequireApproval,
            slaNotificationsEnabled: config.slaNotificationsEnabled,
            slaNotificationMinSeverity: config.slaNotificationMinSeverity,
            slaNotificationWarningDays: config.slaNotificationWarningDays,
            newFindingNotificationsEnabled: config.newFindingNotificationsEnabled,
            newFindingNotificationMinSeverity: config.newFindingNotificationMinSeverity,
            ...modelConfigPayload,
          },
          options
        );
      } else {
        personalSaveConfigMutate(
          {
            expectedRevision: configRevision,
            slaCriticalDays: config.critical,
            slaHighDays: config.high,
            slaMediumDays: config.medium,
            slaLowDays: config.low,
            slaEnabled: config.slaEnabled,
            repositorySelectionMode: config.repositorySelectionMode,
            selectedRepositoryIds: config.selectedRepositoryIds,
            analysisMode: config.analysisMode,
            autoDismissEnabled: config.autoDismissEnabled,
            autoDismissConfidenceThreshold: config.autoDismissConfidenceThreshold,
            autoAnalysisEnabled: config.autoAnalysisEnabled,
            autoAnalysisMinSeverity: config.autoAnalysisMinSeverity,
            autoAnalysisIncludeExisting: config.autoAnalysisIncludeExisting,
            autoRemediationEnabled: config.autoRemediationEnabled,
            autoRemediationMinSeverity: config.autoRemediationMinSeverity,
            autoRemediationIncludeExisting: config.autoRemediationIncludeExisting,
            autoRemediationRequireApproval: config.autoRemediationRequireApproval,
            slaNotificationsEnabled: config.slaNotificationsEnabled,
            slaNotificationMinSeverity: config.slaNotificationMinSeverity,
            slaNotificationWarningDays: config.slaNotificationWarningDays,
            newFindingNotificationsEnabled: config.newFindingNotificationsEnabled,
            newFindingNotificationMinSeverity: config.newFindingNotificationMinSeverity,
            ...modelConfigPayload,
          },
          options
        );
      }
    },
    [isOrg, organizationId, orgSaveConfigMutate, personalSaveConfigMutate, configRevision]
  );

  const handleToggleEnabled = useCallback(
    (
      enabled: boolean,
      repositorySelection: {
        repositorySelectionMode: 'all' | 'selected';
        selectedRepositoryIds: number[];
      }
    ) => {
      if (toggleEnabledInFlightRef.current) return;
      toggleEnabledInFlightRef.current = true;

      if (isOrg && organizationId) {
        orgSetEnabledMutate({ organizationId, isEnabled: enabled, ...repositorySelection });
      } else if (!isOrg) {
        personalSetEnabledMutate({ isEnabled: enabled, ...repositorySelection });
      } else {
        toggleEnabledInFlightRef.current = false;
      }
    },
    [isOrg, organizationId, orgSetEnabledMutate, personalSetEnabledMutate]
  );

  const handleStartAnalysis = useCallback(
    (
      findingId: string,
      {
        forceSandbox,
        retrySandboxOnly,
        restartActive,
      }: {
        forceSandbox?: boolean;
        retrySandboxOnly?: boolean;
        restartActive?: boolean;
      } = {}
    ) => {
      dispatchProviderState({ type: 'add-optimistic-analysis', findingId });
      if (isOrg && organizationId) {
        orgStartAnalysisMutate({
          organizationId,
          findingId,
          forceSandbox,
          retrySandboxOnly,
          restartActive,
        });
      } else {
        personalStartAnalysisMutate({ findingId, forceSandbox, retrySandboxOnly, restartActive });
      }
    },
    [isOrg, organizationId, orgStartAnalysisMutate, personalStartAnalysisMutate]
  );

  const handleStartRemediation = useCallback(
    (findingId: string) => {
      dispatchProviderState({ type: 'add-optimistic-remediation', findingId });
      if (isOrg && organizationId) {
        orgStartRemediationMutate({ organizationId, findingId });
      } else {
        personalStartRemediationMutate({ findingId });
      }
    },
    [isOrg, organizationId, orgStartRemediationMutate, personalStartRemediationMutate]
  );

  const handleRetryRemediation = useCallback(
    (findingId: string) => {
      dispatchProviderState({ type: 'add-optimistic-remediation', findingId });
      if (isOrg && organizationId) {
        orgRetryRemediationMutate({ organizationId, findingId });
      } else {
        personalRetryRemediationMutate({ findingId });
      }
    },
    [isOrg, organizationId, orgRetryRemediationMutate, personalRetryRemediationMutate]
  );

  const handleCancelRemediation = useCallback(
    (attemptId: string, findingId?: string) => {
      if (findingId) {
        dispatchProviderState({
          type: 'remove-optimistic-remediation',
          findingId,
        });
      }
      dispatchProviderState({ type: 'add-cancelling-remediation', attemptId });
      if (isOrg && organizationId) {
        orgCancelRemediationMutate({ organizationId, attemptId });
      } else {
        personalCancelRemediationMutate({ attemptId });
      }
    },
    [isOrg, organizationId, orgCancelRemediationMutate, personalCancelRemediationMutate]
  );

  const handleDeleteFindings = useCallback(
    (repoFullName: string, onSuccess?: () => void) => {
      if (isOrg && organizationId) {
        orgDeleteFindingsMutate({ organizationId, repoFullName }, { onSuccess });
      } else {
        personalDeleteFindingsMutate({ repoFullName }, { onSuccess });
      }
    },
    [isOrg, organizationId, orgDeleteFindingsMutate, personalDeleteFindingsMutate]
  );

  const trackUiInteraction = useCallback(
    (interaction: SecurityAgentUiInteraction) => {
      if (isOrg && organizationId) {
        orgTrackUiInteractionMutate({ organizationId, interaction });
      } else {
        personalTrackUiInteractionMutate({ interaction });
      }
    },
    [isOrg, organizationId, orgTrackUiInteractionMutate, personalTrackUiInteractionMutate]
  );

  const permissionError = permissionData ? null : rawPermissionError;
  const configError = configData ? null : rawConfigError;
  const hasIntegration = permissionData?.hasIntegration ?? false;
  const hasPermission = permissionData?.hasPermissions ?? false;
  const integrationId = permissionData?.integrationId ?? null;
  const reauthorizeUrl = permissionData?.reauthorizeUrl ?? undefined;
  const isEnabled = configData ? configData.isEnabled : undefined;
  const hasConfig = configData?.hasConfig ?? false;
  const allRepositories = reposData ?? EMPTY_REPOSITORIES;
  const repositorySelectionMode = configData?.repositorySelectionMode ?? 'selected';
  const selectedRepositoryIds = configData?.selectedRepositoryIds ?? EMPTY_REPOSITORY_IDS;

  const filteredRepositories = useMemo(
    () =>
      repositorySelectionMode === 'all'
        ? allRepositories
        : allRepositories.filter(repo => selectedRepositoryIds.includes(repo.id)),
    [repositorySelectionMode, allRepositories, selectedRepositoryIds]
  );

  const triageModelSlug = getOptionalStringField(configData, 'triageModelSlug');
  const analysisModelSlug = getOptionalStringField(configData, 'analysisModelSlug');
  const remediationModelSlug = getOptionalStringField(configData, 'remediationModelSlug');

  const normalizedConfigData = useMemo<SecurityAgentContextValue['configData']>(
    () =>
      configData
        ? {
            ...configData,
            slaEnabled: configData.slaEnabled ?? true,
            repositorySelectionMode: configData.repositorySelectionMode ?? 'selected',
            selectedRepositoryIds: configData.selectedRepositoryIds ?? [],
            triageModelSlug,
            analysisModelSlug,
            analysisMode: configData.analysisMode ?? 'auto',
            autoDismissEnabled: configData.autoDismissEnabled ?? false,
            autoDismissConfidenceThreshold: configData.autoDismissConfidenceThreshold ?? 'high',
            autoAnalysisEnabled: configData.autoAnalysisEnabled ?? false,
            autoAnalysisMinSeverity: configData.autoAnalysisMinSeverity ?? 'high',
            autoAnalysisIncludeExisting: configData.autoAnalysisIncludeExisting ?? false,
            autoRemediationEnabled: configData.autoRemediationEnabled ?? false,
            autoRemediationMinSeverity: configData.autoRemediationMinSeverity ?? 'high',
            autoRemediationIncludeExisting: configData.autoRemediationIncludeExisting ?? false,
            autoRemediationRequireApproval: configData.autoRemediationRequireApproval ?? true,
            autoRemediationEnabledAt: configData.autoRemediationEnabledAt ?? null,
            remediationModelSlug,
          }
        : undefined,
    [configData, triageModelSlug, analysisModelSlug, remediationModelSlug]
  );

  const isSyncing = hasActiveSyncCommand || (isOrg ? isOrgSyncPending : isPersonalSyncPending);
  const isDismissing =
    hasActiveDismissCommand || (isOrg ? isOrgDismissPending : isPersonalDismissPending);
  const isSavingConfig = isOrg ? isOrgSaveConfigPending : isPersonalSaveConfigPending;
  const isTogglingEnabled = isOrg ? isOrgSetEnabledPending : isPersonalSetEnabledPending;
  const isDeletingFindings = isOrg ? isOrgDeleteFindingsPending : isPersonalDeleteFindingsPending;

  const value = useMemo<SecurityAgentContextValue>(
    () => ({
      organizationId,
      isOrg,
      canViewAuditReport,
      hasIntegration,
      hasPermission,
      integrationId,
      isLoadingPermission,
      isLoadingConfig,
      permissionError,
      configError,
      refetchPermission,
      isFetchingPermission,
      isFetchingConfig,
      reauthorizeUrl,
      isEnabled,
      hasConfig,
      configData: normalizedConfigData,
      refetchConfig,
      allRepositories,
      filteredRepositories,
      trackUiInteraction,
      handleSync,
      handleDismiss,
      handleSaveConfig,
      handleToggleEnabled,
      handleStartAnalysis,
      handleStartRemediation,
      handleRetryRemediation,
      handleCancelRemediation,
      handleDeleteFindings,
      isSyncing,
      isDismissing,
      isSavingConfig,
      isTogglingEnabled,
      isDeletingFindings,
      startingAnalysisIds,
      startingRemediationIds: providerState.optimisticStartingRemediationIds,
      cancellingRemediationAttemptIds: providerState.optimisticCancellingRemediationAttemptIds,
      gitHubError: providerState.gitHubError,
    }),
    [
      organizationId,
      isOrg,
      canViewAuditReport,
      hasIntegration,
      hasPermission,
      integrationId,
      isLoadingPermission,
      isLoadingConfig,
      permissionError,
      configError,
      refetchPermission,
      isFetchingPermission,
      isFetchingConfig,
      reauthorizeUrl,
      isEnabled,
      hasConfig,
      normalizedConfigData,
      refetchConfig,
      allRepositories,
      filteredRepositories,
      trackUiInteraction,
      handleSync,
      handleDismiss,
      handleSaveConfig,
      handleToggleEnabled,
      handleStartAnalysis,
      handleStartRemediation,
      handleRetryRemediation,
      handleCancelRemediation,
      handleDeleteFindings,
      isSyncing,
      isDismissing,
      isSavingConfig,
      isTogglingEnabled,
      isDeletingFindings,
      startingAnalysisIds,
      providerState.optimisticStartingRemediationIds,
      providerState.optimisticCancellingRemediationAttemptIds,
      providerState.gitHubError,
    ]
  );

  return value;
}

export function SecurityAgentProvider({
  organizationId,
  organizationRole,
  children,
}: SecurityAgentProviderProps) {
  const value = useSecurityAgentProviderValue(organizationId, organizationRole);
  return <SecurityAgentContext.Provider value={value}>{children}</SecurityAgentContext.Provider>;
}
