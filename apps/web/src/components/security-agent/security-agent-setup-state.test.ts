import { describe, expect, it } from '@jest/globals';
import {
  getSecurityAgentSetupState,
  type SecurityAgentSetupStateInput,
} from './security-agent-setup-state';

const readyEnabled: SecurityAgentSetupStateInput = {
  organizationId: undefined,
  isOrg: false,
  hasIntegration: true,
  hasConfig: true,
  isEnabled: true,
  isLoadingPermission: false,
  isLoadingConfig: false,
  permissionError: null,
  configError: null,
};

function state(overrides: Partial<SecurityAgentSetupStateInput> = {}) {
  return getSecurityAgentSetupState({ ...readyEnabled, ...overrides });
}

describe('getSecurityAgentSetupState', () => {
  it('derives personal and organization paths and config path', () => {
    expect(state()).toMatchObject({
      basePath: '/security-agent',
      configPath: '/security-agent/config',
    });
    expect(state({ organizationId: 'org-1', isOrg: true })).toMatchObject({
      basePath: '/organizations/org-1/security-agent',
      configPath: '/organizations/org-1/security-agent/config',
    });
  });

  it('shows the dashboard without redirecting when integration is enabled', () => {
    expect(state()).toMatchObject({
      isLoadingDashboardEntry: false,
      shouldRedirectDashboardToConfig: false,
      showSetupOnly: false,
      showSetupAnnotation: false,
    });
  });

  it('waits on permission and config loads for the dashboard entry', () => {
    expect(
      state({
        hasIntegration: false,
        hasConfig: false,
        isLoadingPermission: true,
        isLoadingConfig: true,
      })
    ).toMatchObject({
      isLoadingDashboardEntry: true,
      shouldRedirectDashboardToConfig: false,
    });

    expect(state({ isLoadingConfig: true, isEnabled: undefined })).toMatchObject({
      isLoadingDashboardEntry: true,
      shouldRedirectDashboardToConfig: false,
    });
  });

  it('redirects to config when integration is missing after permission loads', () => {
    expect(
      state({
        hasIntegration: false,
        hasConfig: false,
        isEnabled: false,
      })
    ).toMatchObject({
      shouldRedirectDashboardToConfig: true,
      showSetupOnly: true,
      showSetupAnnotation: true,
    });
  });

  it('redirects to config when integration is disabled', () => {
    expect(state({ isEnabled: false })).toMatchObject({
      shouldRedirectDashboardToConfig: true,
      showSetupOnly: false,
      showSetupAnnotation: false,
    });
  });

  it('never redirects on an organization route without an organizationId', () => {
    expect(
      state({
        organizationId: undefined,
        isOrg: true,
        hasIntegration: false,
        hasConfig: false,
        isEnabled: false,
      })
    ).toMatchObject({
      isLoadingDashboardEntry: false,
      shouldRedirectDashboardToConfig: false,
    });
  });

  it('never redirects and suppresses setup annotation on permission errors', () => {
    expect(
      state({
        hasIntegration: false,
        hasConfig: false,
        isEnabled: false,
        permissionError: new Error('permission unavailable'),
      })
    ).toMatchObject({
      shouldRedirectDashboardToConfig: false,
      showSetupOnly: true,
      showSetupAnnotation: false,
    });
  });

  it('never redirects and suppresses setup annotation on config errors', () => {
    expect(
      state({
        hasIntegration: false,
        hasConfig: false,
        isEnabled: false,
        configError: new Error('config unavailable'),
      })
    ).toMatchObject({
      shouldRedirectDashboardToConfig: false,
      showSetupOnly: true,
      showSetupAnnotation: false,
    });
  });

  it('still redirects an organization route with an owner when setup is incomplete', () => {
    expect(
      state({
        organizationId: 'org-1',
        isOrg: true,
        hasIntegration: false,
        hasConfig: false,
        isEnabled: false,
      })
    ).toMatchObject({
      configPath: '/organizations/org-1/security-agent/config',
      shouldRedirectDashboardToConfig: true,
    });
  });
});
