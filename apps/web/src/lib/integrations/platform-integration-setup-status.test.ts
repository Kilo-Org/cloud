import { describe, expect, it } from '@jest/globals';
import type { PlatformIntegrationSetupStatusSource } from './platform-integration-setup-status';
import { summarizePlatformIntegrationsForSetupStatus } from './platform-integration-setup-status';

function githubRow(
  overrides: Partial<PlatformIntegrationSetupStatusSource> = {}
): PlatformIntegrationSetupStatusSource {
  return {
    platform: 'github',
    integration_status: 'active',
    platform_account_login: 'kilocode',
    integration_type: 'app',
    platform_installation_id: '12345',
    suspended_at: null,
    auth_invalid_at: null,
    github_disconnected_at: null,
    github_connection_role: 'workflow',
    ...overrides,
  };
}

describe('summarizePlatformIntegrationsForSetupStatus', () => {
  it('treats healthy, configured workflow GitHub rows as installed', () => {
    expect(summarizePlatformIntegrationsForSetupStatus([githubRow()], 'user')).toEqual([
      {
        platform: 'github',
        installed: true,
        workflowAvailable: true,
        installation: { accountLogin: 'kilocode' },
      },
    ]);
    expect(summarizePlatformIntegrationsForSetupStatus([githubRow()], 'org')).toEqual([
      {
        platform: 'github',
        installed: true,
        workflowAvailable: true,
        installation: { accountLogin: 'kilocode' },
      },
    ]);
  });

  it('keeps an existing connection installed while reporting why workflows cannot use it', () => {
    expect(
      summarizePlatformIntegrationsForSetupStatus(
        [githubRow({ auth_invalid_at: '2026-06-25 18:00:00+00' })],
        'user'
      )
    ).toEqual([
      {
        platform: 'github',
        installed: true,
        workflowAvailable: false,
        installation: { accountLogin: 'kilocode' },
        errorMessage: 'GitHub integration requires reauthorization',
      },
    ]);

    expect(
      summarizePlatformIntegrationsForSetupStatus(
        [
          githubRow({
            suspended_at: '2026-09-04T00:00:00.000Z',
            github_disconnected_at: '2026-09-04T00:00:00.000Z',
          }),
        ],
        'org'
      )
    ).toEqual([
      {
        platform: 'github',
        installed: true,
        workflowAvailable: false,
        installation: { accountLogin: 'kilocode' },
        errorMessage: 'GitHub integration is disconnected',
      },
    ]);

    expect(
      summarizePlatformIntegrationsForSetupStatus(
        [
          githubRow({
            integration_status: 'active',
            platform_installation_id: null,
          }),
        ],
        'user'
      )
    ).toEqual([
      {
        platform: 'github',
        installed: false,
        workflowAvailable: false,
        installation: { accountLogin: 'kilocode' },
        errorMessage: 'GitHub integration is not properly configured',
      },
    ]);
  });

  it('keeps an agent-only connection installed but reports workflows as missing', () => {
    expect(
      summarizePlatformIntegrationsForSetupStatus(
        [githubRow({ github_connection_role: 'agent_only' })],
        'org'
      )
    ).toEqual([
      {
        platform: 'github',
        installed: true,
        workflowAvailable: false,
        installation: { accountLogin: 'kilocode' },
        errorMessage: 'No GitHub integration found for this organization',
      },
    ]);
  });

  it('accepts legacy roleless organization GitHub rows but not personal ones', () => {
    expect(
      summarizePlatformIntegrationsForSetupStatus(
        [githubRow({ github_connection_role: null })],
        'org'
      )
    ).toEqual([
      {
        platform: 'github',
        installed: true,
        workflowAvailable: true,
        installation: { accountLogin: 'kilocode' },
      },
    ]);
    expect(
      summarizePlatformIntegrationsForSetupStatus(
        [githubRow({ github_connection_role: null })],
        'user'
      )
    ).toEqual([]);
    expect(
      summarizePlatformIntegrationsForSetupStatus(
        [githubRow({ github_connection_role: null, platform_installation_id: 'legacy-id' })],
        'org'
      )
    ).toEqual([]);
  });

  it('marks a non-GitHub row installed only when its status is active and it is not suspended', () => {
    const linearRow = (
      overrides: Partial<PlatformIntegrationSetupStatusSource> = {}
    ): PlatformIntegrationSetupStatusSource => ({
      platform: 'linear',
      integration_status: 'active',
      platform_account_login: 'synthetic-workspace',
      suspended_at: null,
      ...overrides,
    });

    expect(summarizePlatformIntegrationsForSetupStatus([linearRow()])).toEqual([
      {
        platform: 'linear',
        installed: true,
        installation: { workspaceName: 'synthetic-workspace' },
      },
    ]);
    expect(
      summarizePlatformIntegrationsForSetupStatus([
        linearRow({ suspended_at: '2026-09-04T00:00:00.000Z' }),
      ])
    ).toEqual([
      {
        platform: 'linear',
        installed: false,
        installation: { workspaceName: 'synthetic-workspace' },
      },
    ]);
    expect(
      summarizePlatformIntegrationsForSetupStatus([linearRow({ integration_status: 'suspended' })])
    ).toEqual([
      {
        platform: 'linear',
        installed: false,
        installation: { workspaceName: 'synthetic-workspace' },
      },
    ]);
  });

  it('prefers a healthy workflow row over an unavailable sibling', () => {
    expect(
      summarizePlatformIntegrationsForSetupStatus(
        [
          githubRow({
            platform_account_login: 'broken',
            auth_invalid_at: '2026-06-25 18:00:00+00',
          }),
          githubRow({
            platform_account_login: 'working',
          }),
        ],
        'org'
      )
    ).toEqual([
      {
        platform: 'github',
        installed: true,
        workflowAvailable: true,
        installation: { accountLogin: 'working' },
      },
    ]);
  });
});
