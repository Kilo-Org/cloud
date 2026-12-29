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

export type SecurityAgentRouteQueryScopeInput = SecurityAgentSetupStateInput & {
  pathname: string | null;
};

export type SecurityAgentRouteQueryScope = {
  shouldQueryRepositories: boolean;
  shouldQueryActiveCommands: boolean;
};

export function selectSecurityAgentRouteQueryScope(
  input: SecurityAgentRouteQueryScopeInput
): SecurityAgentRouteQueryScope {
  if (
    input.isLoadingPermission ||
    input.permissionError ||
    !input.hasIntegration ||
    (input.isOrg && input.organizationId === undefined)
  ) {
    return { shouldQueryRepositories: false, shouldQueryActiveCommands: false };
  }

  const pathname = input.pathname;
  if (pathname === null) {
    return { shouldQueryRepositories: false, shouldQueryActiveCommands: false };
  }

  const basePath = input.isOrg
    ? `/organizations/${input.organizationId}/security-agent`
    : '/security-agent';
  if (!pathname.startsWith(basePath)) {
    return { shouldQueryRepositories: false, shouldQueryActiveCommands: false };
  }

  const baseLength = basePath.length;
  if (pathname.length !== baseLength && pathname.charCodeAt(baseLength) !== 47) {
    return { shouldQueryRepositories: false, shouldQueryActiveCommands: false };
  }

  if (pathname.length === baseLength || pathname.length === baseLength + 1) {
    const operational = !input.isLoadingConfig && !input.configError && input.isEnabled === true;
    return {
      shouldQueryRepositories: operational,
      shouldQueryActiveCommands: operational,
    };
  }

  if (pathname.startsWith('/findings', baseLength)) {
    const end = baseLength + 9;
    if (pathname.length !== end && pathname.charCodeAt(end) !== 47) {
      return { shouldQueryRepositories: false, shouldQueryActiveCommands: false };
    }
    const operational = !input.isLoadingConfig && !input.configError && input.isEnabled === true;
    return {
      shouldQueryRepositories: operational,
      shouldQueryActiveCommands: operational,
    };
  }

  if (pathname.startsWith('/config', baseLength)) {
    const end = baseLength + 7;
    if (pathname.length !== end && pathname.charCodeAt(end) !== 47) {
      return { shouldQueryRepositories: false, shouldQueryActiveCommands: false };
    }
    return { shouldQueryRepositories: true, shouldQueryActiveCommands: false };
  }

  return { shouldQueryRepositories: false, shouldQueryActiveCommands: false };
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
