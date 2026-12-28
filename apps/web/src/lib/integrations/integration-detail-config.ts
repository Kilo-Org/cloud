import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  canManageOrganization,
  canManageOrganizationBilling,
} from '@kilocode/app-shared/organizations';
import { PLATFORM } from '@/lib/integrations/core/constants';

/**
 * The role set that governs an integration connection. The canonical role
 * helpers decide membership so the UI never reimplements role checks.
 */
export type IntegrationManagementScope = 'organization' | 'billing';

export type IntegrationDetailConfig = {
  title: string;
  userSubtitle: string;
  organizationSubtitle: (organizationName: string) => string;
  management: IntegrationManagementScope;
};

export const integrationDetailConfig = {
  [PLATFORM.GITHUB]: {
    title: 'GitHub Integration',
    userSubtitle: 'Set up personal repository access and optional Cloud Agent attribution',
    organizationSubtitle: organizationName =>
      `Connect the GitHub organizations whose repositories ${organizationName} can use.`,
    management: 'organization',
  },
  [PLATFORM.GITLAB]: {
    title: 'GitLab Integration',
    userSubtitle: 'Manage your personal GitLab integration',
    organizationSubtitle: organizationName =>
      `Manage GitLab OAuth integration for ${organizationName}`,
    management: 'billing',
  },
  [PLATFORM.BITBUCKET]: {
    title: 'Bitbucket Integration',
    userSubtitle: 'Bitbucket Cloud integrations are available to organizations only',
    organizationSubtitle: organizationName =>
      `Manage the Bitbucket Cloud integration for ${organizationName}`,
    management: 'billing',
  },
  [PLATFORM.SLACK]: {
    title: 'Slack Integration',
    userSubtitle: 'Connect your Slack workspace to receive notifications',
    organizationSubtitle: organizationName => `Manage Slack integration for ${organizationName}`,
    management: 'organization',
  },
  [PLATFORM.DISCORD]: {
    title: 'Discord Integration',
    userSubtitle: 'Connect your Discord server to interact with Kilo',
    organizationSubtitle: organizationName => `Manage Discord integration for ${organizationName}`,
    management: 'billing',
  },
  [PLATFORM.LINEAR]: {
    title: 'Linear Integration',
    userSubtitle: 'Connect your Linear workspace so Kilo can respond to @-mentions on issues',
    organizationSubtitle: organizationName => `Manage Linear integration for ${organizationName}`,
    management: 'organization',
  },
  [PLATFORM.DOLTHUB]: {
    title: 'DoltHub Integration',
    userSubtitle: 'Connect your DoltHub account to query versioned data',
    organizationSubtitle: organizationName => `Manage DoltHub integration for ${organizationName}`,
    management: 'organization',
  },
} as const satisfies Record<string, IntegrationDetailConfig>;

export type IntegrationDetailPlatform = keyof typeof integrationDetailConfig;

export const integrationDetailPlatforms = Object.keys(
  integrationDetailConfig
) as IntegrationDetailPlatform[];

const integrationDetailPlatformSet: ReadonlySet<string> = new Set(integrationDetailPlatforms);

export function isIntegrationDetailPlatform(
  platform: string
): platform is IntegrationDetailPlatform {
  return integrationDetailPlatformSet.has(platform);
}

export function getIntegrationDetailConfig(
  platform: IntegrationDetailPlatform
): IntegrationDetailConfig {
  return integrationDetailConfig[platform];
}

/**
 * Whether the viewer may manage an integration connection.
 *
 * A missing role means a personal connection, which its owner always manages.
 * An organization connection delegates to the canonical role helper named by
 * the platform's management scope.
 */
export function canManageIntegration(
  platform: IntegrationDetailPlatform,
  role?: OrganizationRole
): boolean {
  if (role === undefined) return true;
  return integrationDetailConfig[platform].management === 'billing'
    ? canManageOrganizationBilling(role)
    : canManageOrganization(role);
}
