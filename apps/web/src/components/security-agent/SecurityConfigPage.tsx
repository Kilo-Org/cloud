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
import { buildSecurityConfigFormState } from './security-config-types';

export function SecurityConfigPage() {
  const {
    organizationId,
    isOrg,
    hasIntegration,
    isLoadingPermission,
    isEnabled,
    configData,
    isLoadingRepositories,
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

  const initialConfig = buildSecurityConfigFormState(configData);

  return (
    <div className="space-y-6">
      <SecurityConfigForm
        organizationId={organizationId}
        initialConfig={initialConfig}
        repositories={allRepositories}
        viewState={{
          enabled: isEnabled ?? false,
          isLoadingRepositories,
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
