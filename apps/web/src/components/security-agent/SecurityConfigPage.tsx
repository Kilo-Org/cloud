'use client';

import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { ClearFindingsCard } from './ClearFindingsCard';
import { SecurityConfigForm } from './SecurityConfigForm';
import { useSecurityAgent } from './SecurityAgentContext';
import { SecurityAgentGitHubInstallCta } from './SecurityAgentGitHubInstallCta';
import {
  SecurityAgentQueryErrorState,
  SecurityAgentQueryLoadingState,
} from './SecurityAgentQueryState';
import {
  DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
  DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
  DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
} from '@/lib/security-agent/core/constants';
import type { SecurityConfigFormState } from './security-config-types';

export function SecurityConfigPage() {
  const {
    organizationId,
    isOrg,
    hasIntegration,
    isLoadingPermission,
    isEnabled,
    configData,
    allRepositories,
    handleSaveConfig,
    handleToggleEnabled,
    handleDeleteFindings,
    isLoadingConfig,
    isSavingConfig,
    isTogglingEnabled,
    isDeletingFindings,
    permissionError,
    configError,
    refetchPermission,
    refetchConfig,
    isFetchingPermission,
    isFetchingConfig,
  } = useSecurityAgent();
  const trpc = useTRPC();
  const orphanedRepositoriesEnabled =
    !isLoadingPermission &&
    !permissionError &&
    hasIntegration &&
    !isLoadingConfig &&
    !configError &&
    configData !== undefined &&
    (!isOrg || organizationId !== undefined);
  const orphanedRepositoriesQueryOptions =
    isOrg && organizationId
      ? trpc.organizations.securityAgent.getOrphanedRepositories.queryOptions({ organizationId })
      : trpc.securityAgent.getOrphanedRepositories.queryOptions();
  const { data: orphanedRepositoriesData } = useQuery({
    ...orphanedRepositoriesQueryOptions,
    enabled: orphanedRepositoriesEnabled,
  });
  const orphanedRepositories = orphanedRepositoriesData ?? [];

  if (isLoadingPermission) {
    return <SecurityAgentQueryLoadingState operation="permission" />;
  }

  if (permissionError) {
    return (
      <SecurityAgentQueryErrorState
        error={permissionError}
        operation="permission"
        isOrg={isOrg}
        isRetrying={isFetchingPermission}
        onRetry={() => void refetchPermission()}
      />
    );
  }

  if (!hasIntegration) {
    const installUrl =
      isOrg && organizationId
        ? `/organizations/${organizationId}/integrations`
        : '/integrations/github';
    return <SecurityAgentGitHubInstallCta installUrl={installUrl} />;
  }

  if (isLoadingConfig) {
    return <SecurityAgentQueryLoadingState operation="config" />;
  }

  if (configError) {
    return (
      <SecurityAgentQueryErrorState
        error={configError}
        operation="config"
        isOrg={isOrg}
        isRetrying={isFetchingConfig}
        onRetry={() => void refetchConfig()}
      />
    );
  }

  const initialConfig = {
    slaConfig: {
      critical: configData?.slaCriticalDays ?? 15,
      high: configData?.slaHighDays ?? 30,
      medium: configData?.slaMediumDays ?? 45,
      low: configData?.slaLowDays ?? 90,
    },
    slaEnabled: configData?.slaEnabled ?? true,
    repositorySelectionMode: configData?.repositorySelectionMode ?? 'selected',
    selectedRepositoryIds: configData?.selectedRepositoryIds ?? [],
    triageModelSlug:
      configData?.triageModelSlug ?? configData?.modelSlug ?? DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
    analysisModelSlug:
      configData?.analysisModelSlug ??
      configData?.modelSlug ??
      DEFAULT_SECURITY_AGENT_ANALYSIS_MODEL,
    analysisMode: configData?.analysisMode ?? 'auto',
    autoDismissEnabled: configData?.autoDismissEnabled ?? false,
    autoDismissConfidenceThreshold: configData?.autoDismissConfidenceThreshold ?? 'high',
    autoAnalysisEnabled: configData?.autoAnalysisEnabled ?? false,
    autoAnalysisMinSeverity: configData?.autoAnalysisMinSeverity ?? 'high',
    autoAnalysisIncludeExisting: configData?.autoAnalysisIncludeExisting ?? false,
    autoRemediationEnabled: configData?.autoRemediationEnabled ?? false,
    autoRemediationMinSeverity: configData?.autoRemediationMinSeverity ?? 'high',
    autoRemediationIncludeExisting: configData?.autoRemediationIncludeExisting ?? false,
    autoRemediationRequireApproval: configData?.autoRemediationRequireApproval ?? true,
    remediationModelSlug:
      configData?.remediationModelSlug ??
      configData?.analysisModelSlug ??
      configData?.modelSlug ??
      DEFAULT_SECURITY_AGENT_REMEDIATION_MODEL,
    slaNotificationsEnabled: configData?.slaNotificationsEnabled ?? false,
    slaNotificationMinSeverity: configData?.slaNotificationMinSeverity ?? 'high',
    slaNotificationWarningDays: configData?.slaNotificationWarningDays ?? 3,
    newFindingNotificationsEnabled: configData?.newFindingNotificationsEnabled ?? false,
    newFindingNotificationMinSeverity: configData?.newFindingNotificationMinSeverity ?? 'high',
  } satisfies SecurityConfigFormState;

  return (
    <div className="space-y-6">
      <SecurityConfigForm
        organizationId={organizationId}
        initialConfig={initialConfig}
        repositories={allRepositories}
        viewState={{
          enabled: isEnabled ?? false,
          isSaving: isSavingConfig,
          isToggling: isTogglingEnabled,
        }}
        onSave={handleSaveConfig}
        onToggleEnabled={handleToggleEnabled}
      />
      <ClearFindingsCard
        orphanedRepositories={orphanedRepositories}
        onDeleteFindings={handleDeleteFindings}
        isDeleting={isDeletingFindings}
      />
    </div>
  );
}
