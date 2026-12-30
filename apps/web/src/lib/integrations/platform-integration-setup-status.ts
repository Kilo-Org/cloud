import type { PlatformIntegration } from '@kilocode/db/schema';
import {
  INTEGRATION_STATUS,
  MISSING_GITHUB_INTEGRATION_MESSAGES,
  PLATFORM,
} from '@/lib/integrations/core/constants';
import {
  GITHUB_INTEGRATION_UNAVAILABLE_REASON_MESSAGES,
  getGitHubIntegrationUnavailableReason,
  isPlatformIntegrationActive,
  isPlatformIntegrationHealthy,
} from '@/lib/integrations/core/health';

export const SETUP_STATUS_PLATFORMS = [
  PLATFORM.SLACK,
  PLATFORM.DISCORD,
  PLATFORM.GITHUB,
  PLATFORM.GITLAB,
  PLATFORM.BITBUCKET,
  PLATFORM.LINEAR,
  PLATFORM.DOLTHUB,
] as const;

export type SetupStatusPlatform = (typeof SETUP_STATUS_PLATFORMS)[number];

export type PlatformIntegrationSetupStatus = {
  platform: SetupStatusPlatform;
  installed: boolean;
  installation: {
    accountLogin?: string | null;
    guildName?: string | null;
    teamName?: string | null;
    workspaceName?: string | null;
  } | null;
  /** Why a stored GitHub connection cannot serve workflows, when it is unavailable. */
  errorMessage?: string;
  /**
   * Whether this GitHub connection can serve workflows. Present on GitHub
   * setup-status entries only; other platforms omit it.
   */
  workflowAvailable?: boolean;
};

export type PlatformIntegrationSetupStatusSource = Pick<
  PlatformIntegration,
  'platform' | 'integration_status' | 'platform_account_login'
> &
  Partial<
    Pick<
      PlatformIntegration,
      | 'integration_type'
      | 'suspended_at'
      | 'auth_invalid_at'
      | 'github_disconnected_at'
      | 'github_connection_role'
      | 'platform_installation_id'
    >
  >;

type SetupStatusOwnerType = 'user' | 'org';

function isSetupStatusPlatform(platform: string): platform is SetupStatusPlatform {
  return SETUP_STATUS_PLATFORMS.some(setupPlatform => setupPlatform === platform);
}

function buildInstallationSummary(
  integration: PlatformIntegrationSetupStatusSource
): PlatformIntegrationSetupStatus['installation'] {
  if (integration.platform === PLATFORM.SLACK) {
    return { teamName: integration.platform_account_login };
  }
  if (integration.platform === PLATFORM.DISCORD) {
    return { guildName: integration.platform_account_login };
  }
  if (integration.platform === PLATFORM.LINEAR) {
    return { workspaceName: integration.platform_account_login };
  }
  if (
    integration.platform === PLATFORM.GITHUB ||
    integration.platform === PLATFORM.GITLAB ||
    integration.platform === PLATFORM.BITBUCKET ||
    integration.platform === PLATFORM.DOLTHUB
  ) {
    return { accountLogin: integration.platform_account_login };
  }

  return null;
}

function missingGitHubIntegrationMessage(ownerType: SetupStatusOwnerType | undefined): string {
  return ownerType === 'org'
    ? MISSING_GITHUB_INTEGRATION_MESSAGES.org
    : MISSING_GITHUB_INTEGRATION_MESSAGES.user;
}

function isGitHubWorkflowConnection(
  integration: PlatformIntegrationSetupStatusSource,
  ownerType: SetupStatusOwnerType | undefined
): boolean {
  if (integration.github_connection_role === 'workflow') return true;
  if (integration.github_connection_role === 'agent_only' || ownerType === 'user') {
    return false;
  }
  // Roleless rows predate the stored role. An organization's roleless GitHub
  // App association is only selected by the database query when it satisfies
  // the shared organization workflow predicate (including canonical, claim and
  // sibling eligibility); this shape check is the final scope guard for direct
  // callers. Personal associations always carry a role.
  if (integration.github_connection_role != null) return false;
  if (integration.integration_type !== undefined && integration.integration_type !== 'app') {
    return false;
  }
  const installationId = integration.platform_installation_id;
  return (
    installationId === undefined ||
    (installationId !== null && /^[1-9][0-9]*$/.test(installationId))
  );
}

function isGitHubConnectionCandidate(
  integration: PlatformIntegrationSetupStatusSource,
  ownerType: SetupStatusOwnerType | undefined
): boolean {
  if (
    integration.github_connection_role === 'workflow' ||
    integration.github_connection_role === 'agent_only'
  ) {
    return true;
  }
  if (integration.github_connection_role == null) {
    return isGitHubWorkflowConnection(integration, ownerType);
  }
  return false;
}

function toGitHubSetupStatus(
  integration: PlatformIntegrationSetupStatusSource,
  ownerType: SetupStatusOwnerType | undefined
): PlatformIntegrationSetupStatus {
  const healthState = {
    integration_status: integration.integration_status,
    suspended_at: integration.suspended_at ?? null,
    auth_invalid_at: integration.auth_invalid_at ?? null,
    github_disconnected_at: integration.github_disconnected_at ?? null,
  };
  const configured =
    integration.platform_installation_id === undefined ||
    Boolean(integration.platform_installation_id);
  // Shared setup status reports an existing stored connection. The workflow
  // availability is carried separately in `errorMessage`, so hubs that only
  // read `installed` keep showing the connection while workflow triggers see
  // why it cannot serve them.
  const installed = integration.integration_status === INTEGRATION_STATUS.ACTIVE && configured;
  const isWorkflowConnection = isGitHubWorkflowConnection(integration, ownerType);

  let errorMessage: string | undefined;
  if (!isWorkflowConnection) {
    errorMessage = missingGitHubIntegrationMessage(ownerType);
  } else if (!isPlatformIntegrationHealthy(healthState) || !configured) {
    errorMessage =
      GITHUB_INTEGRATION_UNAVAILABLE_REASON_MESSAGES[
        getGitHubIntegrationUnavailableReason(healthState)
      ];
  }

  return {
    platform: PLATFORM.GITHUB,
    installed,
    installation: buildInstallationSummary(integration),
    workflowAvailable: installed && errorMessage === undefined,
    ...(errorMessage === undefined ? {} : { errorMessage }),
  };
}

function toSetupStatus(
  integration: PlatformIntegrationSetupStatusSource,
  ownerType: SetupStatusOwnerType | undefined
): PlatformIntegrationSetupStatus | null {
  if (!isSetupStatusPlatform(integration.platform)) return null;

  if (integration.platform === PLATFORM.GITHUB) {
    if (!isGitHubConnectionCandidate(integration, ownerType)) return null;
    return toGitHubSetupStatus(integration, ownerType);
  }

  return {
    platform: integration.platform,
    installed: isPlatformIntegrationActive(integration),
    installation: buildInstallationSummary(integration),
  };
}

function hasDisplayLabel(status: PlatformIntegrationSetupStatus): boolean {
  return Boolean(
    status.installation?.accountLogin ||
    status.installation?.guildName ||
    status.installation?.teamName ||
    status.installation?.workspaceName
  );
}

function shouldPreferStatus(
  current: PlatformIntegrationSetupStatus,
  candidate: PlatformIntegrationSetupStatus
): boolean {
  if (candidate.installed !== current.installed) return candidate.installed;
  const currentWorkflowAvailable = current.workflowAvailable ?? current.errorMessage === undefined;
  const candidateWorkflowAvailable =
    candidate.workflowAvailable ?? candidate.errorMessage === undefined;
  if (currentWorkflowAvailable !== candidateWorkflowAvailable) {
    return candidateWorkflowAvailable;
  }
  return !hasDisplayLabel(current) && hasDisplayLabel(candidate);
}

export function summarizePlatformIntegrationsForSetupStatus(
  integrations: PlatformIntegrationSetupStatusSource[],
  ownerType?: SetupStatusOwnerType
): PlatformIntegrationSetupStatus[] {
  const byPlatform = new Map<SetupStatusPlatform, PlatformIntegrationSetupStatus>();

  for (const integration of integrations) {
    const status = toSetupStatus(integration, ownerType);
    if (!status) continue;

    const current = byPlatform.get(status.platform);
    if (!current || shouldPreferStatus(current, status)) {
      byPlatform.set(status.platform, status);
    }
  }

  return SETUP_STATUS_PLATFORMS.flatMap(platform => {
    const status = byPlatform.get(platform);
    return status ? [status] : [];
  });
}
