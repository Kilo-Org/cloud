import type { PlatformIntegration } from '@kilocode/db/schema';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';
import {
  GITHUB_INTEGRATION_UNAVAILABLE_REASON_MESSAGES,
  getGitHubIntegrationUnavailableReason,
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

function isGitHubWorkflowConnection(
  integration: PlatformIntegrationSetupStatusSource,
  ownerType: SetupStatusOwnerType | undefined
): boolean {
  if (integration.github_connection_role === 'workflow') return true;
  if (integration.github_connection_role === 'agent_only' || ownerType === 'user') {
    return false;
  }
  // Roleless rows predate the stored role. An organization's roleless GitHub
  // App association can still be its workflow connection when it has the
  // installation shape GitHub issues; personal associations always carry a role.
  if (integration.integration_type !== undefined && integration.integration_type !== 'app') {
    return false;
  }
  const installationId = integration.platform_installation_id;
  return (
    installationId === undefined ||
    (installationId !== null && /^[1-9][0-9]*$/.test(installationId))
  );
}

function toGitHubSetupStatus(
  integration: PlatformIntegrationSetupStatusSource
): PlatformIntegrationSetupStatus {
  const healthState = {
    integration_status: integration.integration_status,
    suspended_at: integration.suspended_at ?? null,
    auth_invalid_at: integration.auth_invalid_at ?? null,
    github_disconnected_at: integration.github_disconnected_at ?? null,
  };
  const installed =
    isPlatformIntegrationHealthy(healthState) &&
    (integration.platform_installation_id === undefined ||
      Boolean(integration.platform_installation_id));

  return {
    platform: PLATFORM.GITHUB,
    installed,
    installation: buildInstallationSummary(integration),
    ...(installed
      ? {}
      : {
          errorMessage:
            GITHUB_INTEGRATION_UNAVAILABLE_REASON_MESSAGES[
              getGitHubIntegrationUnavailableReason(healthState)
            ],
        }),
  };
}

function toSetupStatus(
  integration: PlatformIntegrationSetupStatusSource,
  ownerType: SetupStatusOwnerType | undefined
): PlatformIntegrationSetupStatus | null {
  if (!isSetupStatusPlatform(integration.platform)) return null;

  if (integration.platform === PLATFORM.GITHUB) {
    if (!isGitHubWorkflowConnection(integration, ownerType)) return null;
    return toGitHubSetupStatus(integration);
  }

  return {
    platform: integration.platform,
    installed: integration.integration_status === INTEGRATION_STATUS.ACTIVE,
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
