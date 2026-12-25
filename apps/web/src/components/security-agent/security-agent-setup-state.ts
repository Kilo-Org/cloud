export type SecurityAgentSetupStateInput = {
  organizationId: string | undefined;
  isOrg: boolean;
  hasIntegration: boolean;
  hasConfig: boolean;
  isEnabled: boolean | undefined;
  isLoadingPermission: boolean;
  isLoadingConfig: boolean;
  permissionError: unknown;
  configError: unknown;
};

export type SecurityAgentSetupState = {
  basePath: string;
  configPath: string;
  isLoadingDashboardEntry: boolean;
  shouldRedirectDashboardToConfig: boolean;
  showSetupOnly: boolean;
  showSetupAnnotation: boolean;
};

/**
 * Single source of truth for Security Agent path construction, setup-only navigation,
 * dashboard loading state, and dashboard-to-config redirect eligibility.
 */
export function getSecurityAgentSetupState({
  organizationId,
  isOrg,
  hasIntegration,
  hasConfig,
  isEnabled,
  isLoadingPermission,
  isLoadingConfig,
  permissionError,
  configError,
}: SecurityAgentSetupStateInput): SecurityAgentSetupState {
  const basePath = isOrg ? `/organizations/${organizationId}/security-agent` : '/security-agent';
  const configPath = `${basePath}/config`;
  const hasOwner = !isOrg || organizationId !== undefined;

  const showSetupOnly =
    (!isLoadingPermission && !hasIntegration) || (!isLoadingConfig && !hasConfig);
  const showSetupAnnotation = showSetupOnly && !permissionError && !configError;

  const isLoadingDashboardEntry = isLoadingPermission || (hasIntegration && isLoadingConfig);
  const shouldRedirectDashboardToConfig =
    hasOwner &&
    !permissionError &&
    !configError &&
    ((!isLoadingPermission && !hasIntegration) || (hasIntegration && isEnabled === false));

  return {
    basePath,
    configPath,
    isLoadingDashboardEntry,
    shouldRedirectDashboardToConfig,
    showSetupOnly,
    showSetupAnnotation,
  };
}
