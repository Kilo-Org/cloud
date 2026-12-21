import {
  buildFeatureAdoptionChecks,
  deriveOrganizationFeatureContext,
  type OrganizationAgentConfigRow,
  type OrganizationIntegrationRow,
} from './feature-adoption';

const organizationId = '00000000-0000-4000-8000-000000000001';

function buildState(
  overrides: Partial<Parameters<typeof buildFeatureAdoptionChecks>[1]> = {}
): Parameters<typeof buildFeatureAdoptionChecks>[1] {
  return {
    sourceControlConnected: false,
    codeReviewerEnabled: false,
    securityAgentEnabled: false,
    teamIntegrationConnected: false,
    cloudAgentUsed: false,
    ...overrides,
  };
}

describe('buildFeatureAdoptionChecks', () => {
  it('returns every reliable fixed check as incomplete when no features are configured or used', () => {
    const checks = buildFeatureAdoptionChecks(organizationId, buildState());

    expect(checks.map(check => check.key)).toEqual([
      'source-control-integration',
      'code-reviewer',
      'security-agent',
      'team-integration',
      'cloud-agent-used',
    ]);
    expect(checks.every(check => !check.adopted)).toBe(true);
  });

  it('maps shared adoption state to every fixed check', () => {
    const checks = buildFeatureAdoptionChecks(
      organizationId,
      buildState({
        sourceControlConnected: true,
        codeReviewerEnabled: true,
        securityAgentEnabled: true,
        teamIntegrationConnected: true,
        cloudAgentUsed: true,
      })
    );

    expect(checks.every(check => check.adopted)).toBe(true);
  });

  it('uses status labels that match what each check measures', () => {
    const checks = buildFeatureAdoptionChecks(organizationId, buildState());

    expect(checks.find(check => check.key === 'source-control-integration')).toMatchObject({
      adoptedLabel: 'Connected',
      notAdoptedLabel: 'Not connected',
    });
    expect(checks.find(check => check.key === 'code-reviewer')).toMatchObject({
      adoptedLabel: 'Enabled',
      notAdoptedLabel: 'Not enabled',
    });
    expect(checks.find(check => check.key === 'cloud-agent-used')).toMatchObject({
      adoptedLabel: 'Used',
      notAdoptedLabel: 'Not used',
    });
  });

  it('keeps individual checks independent', () => {
    const checks = buildFeatureAdoptionChecks(
      organizationId,
      buildState({
        sourceControlConnected: true,
        securityAgentEnabled: true,
        cloudAgentUsed: true,
      })
    );

    expect(checks.find(check => check.key === 'source-control-integration')?.adopted).toBe(true);
    expect(checks.find(check => check.key === 'security-agent')?.adopted).toBe(true);
    expect(checks.find(check => check.key === 'cloud-agent-used')?.adopted).toBe(true);
    expect(checks.find(check => check.key === 'code-reviewer')?.adopted).toBe(false);
    expect(checks.find(check => check.key === 'team-integration')?.adopted).toBe(false);
  });

  it('returns organization-scoped actions', () => {
    const checks = buildFeatureAdoptionChecks(organizationId, buildState());

    expect(checks.every(check => check.actionUrl.includes(organizationId))).toBe(true);
  });
});

function integration(
  overrides: Partial<OrganizationIntegrationRow> = {}
): OrganizationIntegrationRow {
  return {
    platform: 'github',
    integration_status: 'active',
    auth_invalid_at: null,
    suspended_at: null,
    github_app_type: 'standard',
    metadata: {},
    ...overrides,
  };
}

function agentConfig(
  overrides: Partial<OrganizationAgentConfigRow> = {}
): OrganizationAgentConfigRow {
  return {
    agent_type: 'code_review',
    platform: 'github',
    is_enabled: true,
    config: {},
    ...overrides,
  };
}

describe('deriveOrganizationFeatureContext', () => {
  it('treats active integrations with invalid auth or a suspension timestamp as broken', () => {
    const context = deriveOrganizationFeatureContext(
      [
        integration({ platform: 'github', auth_invalid_at: '2026-01-01T00:00:00Z' }),
        integration({ platform: 'gitlab', suspended_at: '2026-01-01T00:00:00Z' }),
        integration({ platform: 'slack', integration_status: 'suspended' }),
      ],
      [],
      false
    );

    expect(context.state.sourceControlConnected).toBe(false);
    expect(context.state.githubConnected).toBe(false);
    expect(context.state.linearConnected).toBe(false);
    expect(context.state.teamIntegrationConnected).toBe(false);
    expect(context.state.brokenIntegrationPlatforms.sort()).toEqual(['github', 'gitlab', 'slack']);
  });

  it('derives source control, GitHub app type, Linear bot, and team integration state', () => {
    const liteContext = deriveOrganizationFeatureContext(
      [
        integration({ platform: 'github', github_app_type: 'lite' }),
        integration({ platform: 'linear', metadata: { bot_enabled: true } }),
      ],
      [],
      true
    );

    expect(liteContext.state).toMatchObject({
      sourceControlConnected: true,
      githubConnected: true,
      githubLiteApp: true,
      linearConnected: true,
      linearBotEnabled: true,
      teamIntegrationConnected: true,
      cloudAgentUsed: true,
    });

    const standardWithSlack = deriveOrganizationFeatureContext(
      [
        integration({ platform: 'github', github_app_type: 'standard' }),
        integration({ platform: 'slack' }),
      ],
      [],
      false
    );

    expect(standardWithSlack.state.githubLiteApp).toBe(false);
    expect(standardWithSlack.state.teamIntegrationConnected).toBe(true);

    const linearBotOff = deriveOrganizationFeatureContext(
      [integration({ platform: 'linear', metadata: { bot_enabled: false } })],
      [],
      false
    );

    expect(linearBotOff.state.linearConnected).toBe(true);
    expect(linearBotOff.state.linearBotEnabled).toBe(false);
    expect(linearBotOff.state.teamIntegrationConnected).toBe(false);
  });

  it('derives agent enablement once and exposes only canonical enabled configs', () => {
    const enabledCodeReview = agentConfig({ platform: 'gitlab' });
    const disabledCodeReview = agentConfig({
      platform: 'github',
      is_enabled: false,
    });
    const unsupportedPlatform = agentConfig({ platform: 'bitbucket' });
    const enabledSecurity = agentConfig({ agent_type: 'security_scan', platform: 'github' });
    const gitlabSecurity = agentConfig({ agent_type: 'security_scan', platform: 'gitlab' });

    const context = deriveOrganizationFeatureContext(
      [],
      [enabledCodeReview, disabledCodeReview, unsupportedPlatform, enabledSecurity, gitlabSecurity],
      false
    );

    expect(context.state.codeReviewerEnabled).toBe(true);
    expect(context.state.securityAgentEnabled).toBe(true);
    expect(context.enabledCodeReviewConfigs).toEqual([enabledCodeReview]);
    expect(context.enabledSecurityConfigs).toEqual([enabledSecurity]);

    const noneEnabled = deriveOrganizationFeatureContext(
      [],
      [disabledCodeReview, unsupportedPlatform, gitlabSecurity],
      false
    );

    expect(noneEnabled.state.codeReviewerEnabled).toBe(false);
    expect(noneEnabled.state.securityAgentEnabled).toBe(false);
    expect(noneEnabled.enabledCodeReviewConfigs).toEqual([]);
    expect(noneEnabled.enabledSecurityConfigs).toEqual([]);
  });
});
