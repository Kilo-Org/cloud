import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  selectSecurityAgentSetupState,
  type SecurityAgentSetupStateInput,
} from './security-agent-setup-state';

Object.assign(globalThis, { React });

function setupState(
  overrides: Partial<SecurityAgentSetupStateInput> = {}
): SecurityAgentSetupStateInput {
  return {
    isOrg: false,
    organizationId: undefined,
    hasIntegration: true,
    isLoadingPermission: false,
    isLoadingConfig: false,
    permissionError: null,
    configError: null,
    isEnabled: true,
    hasConfig: true,
    ...overrides,
  };
}

let mockState = setupState();
const mockRedirect = jest.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

let SecurityDashboardPage: () => React.ReactNode;

beforeAll(async () => {
  ({ SecurityDashboardPage } = await import('./SecurityDashboardPage'));
});

jest.mock('next/navigation', () => ({
  redirect: (url: string) => mockRedirect(url),
}));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/security-agent/SecurityAgentContext', () => {
  const { selectSecurityAgentSetupState: select } = jest.requireActual<{
    selectSecurityAgentSetupState: typeof selectSecurityAgentSetupState;
  }>('./security-agent-setup-state');
  return {
    useSecurityAgentSetupState: () => select(mockState),
  };
});
jest.mock('@/components/security-agent/SecurityDashboard', () => {
  const ReactLib = jest.requireActual<typeof React>('react');
  return {
    SecurityDashboard: () =>
      ReactLib.createElement('div', { 'data-testid': 'dashboard' }, 'dashboard'),
  };
});

function renderPage(overrides: Partial<SecurityAgentSetupStateInput> = {}) {
  mockState = setupState(overrides);
  mockRedirect.mockClear();
  try {
    return { html: renderToStaticMarkup(React.createElement(SecurityDashboardPage)) };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('NEXT_REDIRECT:')) {
      return { redirect: error.message.slice('NEXT_REDIRECT:'.length) };
    }
    throw error;
  }
}

beforeEach(() => {
  mockState = setupState();
  mockRedirect.mockClear();
});

describe('selectSecurityAgentSetupState', () => {
  it('derives personal and organization base and config paths', () => {
    expect(selectSecurityAgentSetupState(setupState())).toMatchObject({
      basePath: '/security-agent',
      configPath: '/security-agent/config',
    });
    expect(
      selectSecurityAgentSetupState(setupState({ isOrg: true, organizationId: 'org-1' }))
    ).toMatchObject({
      basePath: '/organizations/org-1/security-agent',
      configPath: '/organizations/org-1/security-agent/config',
    });
  });

  it('redirects unconnected, unconfigured, and disabled accounts once queries resolve', () => {
    expect(
      selectSecurityAgentSetupState(setupState({ hasIntegration: false, hasConfig: false }))
        .shouldRedirectToConfig
    ).toBe(true);
    expect(
      selectSecurityAgentSetupState(setupState({ hasIntegration: true, hasConfig: false }))
        .shouldRedirectToConfig
    ).toBe(true);
    expect(
      selectSecurityAgentSetupState(setupState({ isEnabled: false })).shouldRedirectToConfig
    ).toBe(true);
    expect(selectSecurityAgentSetupState(setupState()).shouldRedirectToConfig).toBe(false);
  });

  it('waits for permission and config queries around integration state', () => {
    expect(
      selectSecurityAgentSetupState(
        setupState({ hasIntegration: false, isLoadingPermission: true })
      ).shouldRedirectToConfig
    ).toBe(false);
    expect(
      selectSecurityAgentSetupState(
        setupState({ hasIntegration: true, isLoadingConfig: true, isEnabled: undefined })
      ).shouldRedirectToConfig
    ).toBe(false);
    expect(
      selectSecurityAgentSetupState(setupState({ hasIntegration: true, isLoadingConfig: true }))
        .isLoading
    ).toBe(true);
    expect(
      selectSecurityAgentSetupState(setupState({ hasIntegration: false, isLoadingConfig: true }))
        .isLoading
    ).toBe(false);
  });

  it('never redirects on permission or config query errors', () => {
    expect(
      selectSecurityAgentSetupState(
        setupState({
          hasIntegration: false,
          hasConfig: false,
          permissionError: new Error('network unavailable'),
        })
      ).shouldRedirectToConfig
    ).toBe(false);
    expect(
      selectSecurityAgentSetupState(
        setupState({
          hasIntegration: true,
          hasConfig: false,
          configError: new Error('network unavailable'),
        })
      ).shouldRedirectToConfig
    ).toBe(false);
  });

  it('keeps setup-only navigation without the setup annotation during query errors', () => {
    const permissionErrorState = selectSecurityAgentSetupState(
      setupState({
        hasIntegration: false,
        hasConfig: false,
        permissionError: new Error('network unavailable'),
      })
    );
    expect(permissionErrorState.showSetupOnly).toBe(true);
    expect(permissionErrorState.showSetupAnnotation).toBe(false);

    const configErrorState = selectSecurityAgentSetupState(
      setupState({ hasConfig: false, configError: new Error('network unavailable') })
    );
    expect(configErrorState.showSetupOnly).toBe(true);
    expect(configErrorState.showSetupAnnotation).toBe(false);
  });

  it('does not redirect organization routes without a resolved organizationId', () => {
    const state = selectSecurityAgentSetupState(
      setupState({
        isOrg: true,
        organizationId: undefined,
        hasIntegration: false,
        hasConfig: false,
      })
    );
    expect(state.shouldRedirectToConfig).toBe(false);
    expect(state.configPath).not.toBe('/security-agent/config');
  });
});

describe('SecurityDashboardPage', () => {
  it('renders loading while permission or integration config queries are pending', () => {
    expect(renderPage({ isLoadingPermission: true, hasIntegration: false })).toEqual({
      html: expect.stringContaining('Loading Security Agent...'),
    });
    expect(renderPage({ isLoadingConfig: true, isEnabled: undefined })).toEqual({
      html: expect.stringContaining('Loading Security Agent...'),
    });
  });

  it('renders the dashboard for an enabled integration', () => {
    expect(renderPage()).toEqual({
      html: '<div data-testid="dashboard">dashboard</div>',
    });
  });

  it('redirects personal accounts to the personal config route', () => {
    expect(renderPage({ hasIntegration: false, hasConfig: false })).toEqual({
      redirect: '/security-agent/config',
    });
    expect(renderPage({ hasIntegration: true, hasConfig: false })).toEqual({
      redirect: '/security-agent/config',
    });
    expect(renderPage({ isEnabled: false })).toEqual({
      redirect: '/security-agent/config',
    });
  });

  it('redirects organization accounts to the organization config route', () => {
    expect(
      renderPage({
        isOrg: true,
        organizationId: 'org-1',
        hasIntegration: false,
        hasConfig: false,
      })
    ).toEqual({ redirect: '/organizations/org-1/security-agent/config' });
    expect(
      renderPage({
        isOrg: true,
        organizationId: 'org-1',
        isEnabled: false,
      })
    ).toEqual({ redirect: '/organizations/org-1/security-agent/config' });
  });

  it('keeps permission errors in place so the dashboard renders its retry state', () => {
    expect(
      renderPage({
        hasIntegration: false,
        hasConfig: false,
        isEnabled: undefined,
        permissionError: new Error('network unavailable'),
      })
    ).toEqual({ html: '<div data-testid="dashboard">dashboard</div>' });
  });

  it('keeps config errors in place so the dashboard renders its retry state', () => {
    expect(
      renderPage({
        hasIntegration: true,
        hasConfig: false,
        isEnabled: undefined,
        configError: new Error('network unavailable'),
      })
    ).toEqual({ html: '<div data-testid="dashboard">dashboard</div>' });
  });

  it('does not redirect organization routes that lack an organizationId', () => {
    expect(
      renderPage({
        isOrg: true,
        organizationId: undefined,
        hasIntegration: false,
        hasConfig: false,
      })
    ).toEqual({ html: '<div data-testid="dashboard">dashboard</div>' });
  });
});
