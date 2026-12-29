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

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function getSecurityAgentRouteRemainder(
  pathname: string,
  input: SecurityAgentRouteQueryScopeInput
): string[] | null {
  const segments = pathname.split('/');
  if (segments[0] !== '') return null;

  if (input.isOrg) {
    if (
      segments.length < 4 ||
      segments[1].toLowerCase() !== 'organizations' ||
      decodePathSegment(segments[2]).toLowerCase() !== input.organizationId?.toLowerCase() ||
      segments[3].toLowerCase() !== 'security-agent'
    ) {
      return null;
    }
    return segments.slice(4);
  }

  if (segments.length < 2 || segments[1].toLowerCase() !== 'security-agent') {
    return null;
  }
  return segments.slice(2);
}

export function selectSecurityAgentRouteQueryScope(
  input: SecurityAgentRouteQueryScopeInput
): SecurityAgentRouteQueryScope {
  const disabled = { shouldQueryRepositories: false, shouldQueryActiveCommands: false };
  if (
    input.isLoadingPermission ||
    input.permissionError ||
    !input.hasIntegration ||
    (input.isOrg && input.organizationId === undefined)
  ) {
    return disabled;
  }

  if (input.pathname === null) return disabled;

  const remainder = getSecurityAgentRouteRemainder(input.pathname, input);
  if (remainder === null) return disabled;

  if (remainder.length === 0 || (remainder.length === 1 && remainder[0] === '')) {
    const operational = !input.isLoadingConfig && !input.configError && input.isEnabled === true;
    return {
      shouldQueryRepositories: operational,
      shouldQueryActiveCommands: operational,
    };
  }

  if (remainder[0] === 'findings') {
    const operational = !input.isLoadingConfig && !input.configError && input.isEnabled === true;
    return {
      shouldQueryRepositories: operational,
      shouldQueryActiveCommands: operational,
    };
  }

  if (remainder[0] === 'config') {
    return { shouldQueryRepositories: true, shouldQueryActiveCommands: false };
  }

  return disabled;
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
