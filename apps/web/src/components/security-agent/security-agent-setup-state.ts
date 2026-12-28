export type SecurityAgentSetupStateInput = {
  isOrg: boolean;
  organizationId: string | undefined;
  hasIntegration: boolean;
  isLoadingPermission: boolean;
  isLoadingConfig: boolean;
  permissionError: unknown;
  configError: unknown;
  isEnabled: boolean | undefined;
  hasConfig: boolean;
};

export type SecurityAgentSetupState = {
  basePath: string;
  configPath: string;
  isLoading: boolean;
  showSetupOnly: boolean;
  showSetupAnnotation: boolean;
  shouldRedirectToConfig: boolean;
};

export function getSecurityAgentBasePath(
  isOrg: boolean,
  organizationId: string | undefined
): string {
  return isOrg ? `/organizations/${organizationId}/security-agent` : '/security-agent';
}

export function selectSecurityAgentSetupState(
  input: SecurityAgentSetupStateInput
): SecurityAgentSetupState {
  const basePath = getSecurityAgentBasePath(input.isOrg, input.organizationId);
  const configPath = `${basePath}/config`;
  const permissionResolved = !input.isLoadingPermission && !input.permissionError;
  const configResolved = !input.isLoadingConfig && !input.configError;
  const showSetupOnly =
    (!input.isLoadingPermission && !input.hasIntegration) ||
    (!input.isLoadingConfig && !input.hasConfig);
  const showSetupAnnotation = showSetupOnly && !input.permissionError && !input.configError;
  const hasOwnerContext = !input.isOrg || input.organizationId !== undefined;
  const isUnconnected = permissionResolved && !input.configError && !input.hasIntegration;
  const isUnconfiguredOrDisabled =
    permissionResolved &&
    input.hasIntegration &&
    configResolved &&
    (!input.hasConfig || input.isEnabled === false);

  return {
    basePath,
    configPath,
    isLoading: input.isLoadingPermission || (input.hasIntegration && input.isLoadingConfig),
    showSetupOnly,
    showSetupAnnotation,
    shouldRedirectToConfig: hasOwnerContext && (isUnconnected || isUnconfiguredOrDisabled),
  };
}
