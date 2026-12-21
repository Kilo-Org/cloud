import { agent_configs, organizations, platform_integrations } from '@kilocode/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { INTEGRATION_STATUS } from '@/lib/integrations/core/constants';

export const FEATURE_ADOPTION_KEYS = [
  'source-control-integration',
  'code-reviewer',
  'security-agent',
  'team-integration',
  'cloud-agent-used',
] as const;

export type FeatureAdoptionKey = (typeof FEATURE_ADOPTION_KEYS)[number];

export type FeatureAdoptionCheck = {
  key: FeatureAdoptionKey;
  title: string;
  description: string;
  adopted: boolean;
  adoptedLabel: string;
  notAdoptedLabel: string;
  actionLabel: string;
  actionUrl: string;
};

export type FeatureAdoptionState = {
  sourceControlConnected: boolean;
  codeReviewerEnabled: boolean;
  securityAgentEnabled: boolean;
  teamIntegrationConnected: boolean;
  cloudAgentUsed: boolean;
};

export type OrganizationIntegrationRow = {
  platform: string;
  integration_status: string | null;
  auth_invalid_at: string | null;
  suspended_at: string | null;
  github_app_type: 'standard' | 'lite' | null;
  metadata: unknown;
};

export type OrganizationAgentConfigRow = {
  agent_type: string;
  platform: string;
  is_enabled: boolean;
  config: unknown;
};

export type OrganizationFeatureState = FeatureAdoptionState & {
  githubConnected: boolean;
  githubLiteApp: boolean;
  linearConnected: boolean;
  linearBotEnabled: boolean;
  brokenIntegrationPlatforms: string[];
};

export type OrganizationFeatureContext = {
  state: OrganizationFeatureState;
  enabledCodeReviewConfigs: OrganizationAgentConfigRow[];
  enabledSecurityConfigs: OrganizationAgentConfigRow[];
};

export function buildFeatureAdoptionChecks(
  organizationId: string,
  state: FeatureAdoptionState
): FeatureAdoptionCheck[] {
  return [
    {
      key: 'source-control-integration',
      title: 'Source control connected',
      description:
        'Connect GitHub or GitLab to bring repositories and development workflows into Kilo.',
      adopted: state.sourceControlConnected,
      adoptedLabel: 'Connected',
      notAdoptedLabel: 'Not connected',
      actionLabel: state.sourceControlConnected ? 'Manage integrations' : 'Connect source control',
      actionUrl: `/organizations/${organizationId}/integrations`,
    },
    {
      key: 'code-reviewer',
      title: 'Code Reviewer enabled',
      description: 'Run AI assisted reviews on pull requests or merge requests.',
      adopted: state.codeReviewerEnabled,
      adoptedLabel: 'Enabled',
      notAdoptedLabel: 'Not enabled',
      actionLabel: state.codeReviewerEnabled ? 'Review settings' : 'Enable Code Reviewer',
      actionUrl: `/organizations/${organizationId}/code-reviews`,
    },
    {
      key: 'security-agent',
      title: 'Security Agent enabled',
      description: 'Monitor repositories for Security Findings and remediation opportunities.',
      adopted: state.securityAgentEnabled,
      adoptedLabel: 'Enabled',
      notAdoptedLabel: 'Not enabled',
      actionLabel: state.securityAgentEnabled ? 'Review settings' : 'Enable Security Agent',
      actionUrl: `/organizations/${organizationId}/security-agent/config`,
    },
    {
      key: 'team-integration',
      title: 'Team workflow connected',
      description: 'Connect Slack, Discord, or Linear to bring Kilo into your team workflow.',
      adopted: state.teamIntegrationConnected,
      adoptedLabel: 'Connected',
      notAdoptedLabel: 'Not connected',
      actionLabel: state.teamIntegrationConnected
        ? 'Manage integrations'
        : 'Connect an integration',
      actionUrl: `/organizations/${organizationId}/integrations`,
    },
    {
      key: 'cloud-agent-used',
      title: 'Cloud Agent',
      description: 'Start a Cloud Agent session for organization development work.',
      adopted: state.cloudAgentUsed,
      adoptedLabel: 'Used',
      notAdoptedLabel: 'Not used',
      actionLabel: state.cloudAgentUsed ? 'View Cloud Agent' : 'Start with Cloud Agent',
      actionUrl: `/organizations/${organizationId}/cloud`,
    },
  ];
}

export function isBrokenIntegration(row: OrganizationIntegrationRow): boolean {
  return (
    row.integration_status === INTEGRATION_STATUS.SUSPENDED ||
    row.auth_invalid_at !== null ||
    row.suspended_at !== null
  );
}

export function isActiveIntegration(row: OrganizationIntegrationRow): boolean {
  return row.integration_status === INTEGRATION_STATUS.ACTIVE && !isBrokenIntegration(row);
}

function isEnabledCodeReviewConfig(row: OrganizationAgentConfigRow): boolean {
  return (
    row.agent_type === 'code_review' &&
    row.is_enabled &&
    (row.platform === 'github' || row.platform === 'gitlab')
  );
}

function isEnabledSecurityConfig(row: OrganizationAgentConfigRow): boolean {
  return row.agent_type === 'security_scan' && row.is_enabled && row.platform === 'github';
}

function metadataFlagEnabled(metadata: unknown, key: string): boolean {
  if (!metadata || typeof metadata !== 'object' || !(key in metadata)) {
    return false;
  }
  return (metadata as Record<string, unknown>)[key] === true;
}

export function deriveOrganizationFeatureContext(
  integrationRows: OrganizationIntegrationRow[],
  agentConfigRows: OrganizationAgentConfigRow[],
  cloudAgentUsed: boolean
): OrganizationFeatureContext {
  const activeIntegrations = integrationRows.filter(isActiveIntegration);
  const activeGithub = activeIntegrations.filter(row => row.platform === 'github');
  const activeLinear = activeIntegrations.filter(row => row.platform === 'linear');
  const enabledCodeReviewConfigs = agentConfigRows.filter(isEnabledCodeReviewConfig);
  const enabledSecurityConfigs = agentConfigRows.filter(isEnabledSecurityConfig);
  const githubConnected = activeGithub.length > 0;

  return {
    state: {
      sourceControlConnected: activeIntegrations.some(
        row => row.platform === 'github' || row.platform === 'gitlab'
      ),
      codeReviewerEnabled: enabledCodeReviewConfigs.length > 0,
      securityAgentEnabled: enabledSecurityConfigs.length > 0,
      teamIntegrationConnected: activeIntegrations.some(
        row =>
          row.platform === 'slack' ||
          row.platform === 'discord' ||
          (row.platform === 'linear' && metadataFlagEnabled(row.metadata, 'bot_enabled'))
      ),
      cloudAgentUsed,
      githubConnected,
      githubLiteApp: githubConnected && activeGithub.every(row => row.github_app_type === 'lite'),
      linearConnected: activeLinear.length > 0,
      linearBotEnabled: activeLinear.some(row => metadataFlagEnabled(row.metadata, 'bot_enabled')),
      brokenIntegrationPlatforms: Array.from(
        new Set(integrationRows.filter(isBrokenIntegration).map(row => row.platform))
      ),
    },
    enabledCodeReviewConfigs,
    enabledSecurityConfigs,
  };
}

export async function getOrganizationFeatureContext(
  organizationId: string
): Promise<OrganizationFeatureContext> {
  const [agentConfigRows, integrationRows, cloudAgentRows] = await Promise.all([
    readDb
      .select({
        agent_type: agent_configs.agent_type,
        platform: agent_configs.platform,
        is_enabled: agent_configs.is_enabled,
        config: agent_configs.config,
      })
      .from(agent_configs)
      .where(
        and(
          eq(agent_configs.owned_by_organization_id, organizationId),
          inArray(agent_configs.agent_type, ['code_review', 'security_scan'])
        )
      ),
    readDb
      .select({
        platform: platform_integrations.platform,
        integration_status: platform_integrations.integration_status,
        auth_invalid_at: platform_integrations.auth_invalid_at,
        suspended_at: platform_integrations.suspended_at,
        github_app_type: platform_integrations.github_app_type,
        metadata: platform_integrations.metadata,
      })
      .from(platform_integrations)
      .where(eq(platform_integrations.owned_by_organization_id, organizationId)),
    readDb.execute(sql`
      SELECT (
        EXISTS (
          SELECT 1 FROM cli_sessions_v2
          WHERE organization_id = ${organizationId}
            AND cloud_agent_session_id IS NOT NULL
        ) OR EXISTS (
          SELECT 1 FROM cli_sessions
          WHERE organization_id = ${organizationId}
            AND cloud_agent_session_id IS NOT NULL
        )
      ) AS cloud_agent_used
    `),
  ]);

  const cloudAgentUsed = Boolean(
    (cloudAgentRows.rows[0] as { cloud_agent_used?: boolean } | undefined)?.cloud_agent_used
  );
  return deriveOrganizationFeatureContext(integrationRows, agentConfigRows, cloudAgentUsed);
}

export async function getFeatureAdoptionState(
  organizationId: string
): Promise<FeatureAdoptionState> {
  const context = await getOrganizationFeatureContext(organizationId);
  return context.state;
}

export async function getOrganizationFeatureAdoption(organizationId: string): Promise<{
  plan: 'teams' | 'enterprise';
  checks: FeatureAdoptionCheck[];
}> {
  const organizationRows = await readDb
    .select({ plan: organizations.plan })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  const organization = organizationRows[0];
  if (!organization) {
    throw new Error('Organization not found');
  }
  if (organization.plan !== 'enterprise') {
    return { plan: organization.plan, checks: [] };
  }

  const state = await getFeatureAdoptionState(organizationId);

  return {
    plan: organization.plan,
    checks: buildFeatureAdoptionChecks(organizationId, state),
  };
}
