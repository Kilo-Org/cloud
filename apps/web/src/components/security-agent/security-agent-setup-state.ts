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

export type SecurityAgentRouteQueryMode = 'operational' | 'repositories' | 'none';

export const SECURITY_AGENT_ROUTES = {
  dashboard: { segment: '', queryMode: 'operational' },
  findings: { segment: 'findings', queryMode: 'operational' },
  auditReport: { segment: 'audit-report', queryMode: 'none' },
  config: { segment: 'config', queryMode: 'repositories' },
} as const satisfies Record<string, { segment: string; queryMode: SecurityAgentRouteQueryMode }>;

export type SecurityAgentRouteKey = keyof typeof SECURITY_AGENT_ROUTES;

const SECURITY_AGENT_ROUTES_BY_SEGMENT = new Map<string, SecurityAgentRouteKey>(
  (Object.entries(SECURITY_AGENT_ROUTES) as [SecurityAgentRouteKey, { segment: string }][])
    .filter(([, route]) => route.segment !== '')
    .map(([key, route]) => [route.segment, key])
);

export function getSecurityAgentRoutePath(basePath: string, route: SecurityAgentRouteKey): string {
  const { segment } = SECURITY_AGENT_ROUTES[route];
  return segment === '' ? basePath : `${basePath}/${segment}`;
}

export function matchSecurityAgentRouteRemainder(
  remainder: string[]
): SecurityAgentRouteKey | null {
  if (remainder.length === 0 || (remainder.length === 1 && remainder[0] === '')) {
    return 'dashboard';
  }
  if (remainder[0] === '') return null;
  return SECURITY_AGENT_ROUTES_BY_SEGMENT.get(remainder[0]) ?? null;
}

export function matchSecurityAgentRoute(
  pathname: string,
  basePath: string
): SecurityAgentRouteKey | null {
  if (pathname === basePath) return 'dashboard';
  if (!pathname.startsWith(`${basePath}/`)) return null;
  return matchSecurityAgentRouteRemainder(pathname.slice(basePath.length + 1).split('/'));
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

  const route = matchSecurityAgentRouteRemainder(remainder);
  if (route === null) return disabled;

  switch (SECURITY_AGENT_ROUTES[route].queryMode) {
    case 'operational': {
      const operational = !input.isLoadingConfig && !input.configError && input.isEnabled === true;
      return {
        shouldQueryRepositories: operational,
        shouldQueryActiveCommands: operational,
      };
    }
    case 'repositories':
      return { shouldQueryRepositories: true, shouldQueryActiveCommands: false };
    case 'none':
      return disabled;
  }
}

export function selectSecurityAgentSetupState(
  input: SecurityAgentSetupStateInput
): SecurityAgentSetupState {
  const basePath = getSecurityAgentBasePath(input.isOrg, input.organizationId);
  const configPath = getSecurityAgentRoutePath(basePath, 'config');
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
