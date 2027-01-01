import { beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { useSecurityAgent } from './SecurityAgentContext';
import { SecurityAgentGitHubInstallCta } from './SecurityAgentGitHubInstallCta';
import { SecurityConfigPage } from './SecurityConfigPage';
import { SecurityFindingsCard } from './SecurityFindingsCard';
import {
  getSecurityAgentQueryErrorCode,
  getSecurityAgentQueryErrorPresentation,
  isNonRetryableSecurityAgentQueryError,
  shouldRetrySecurityAgentQuery,
} from './security-agent-query-error';

globalThis.React = React;

const mockQueryOptions = jest.fn((input?: unknown) => ({
  queryKey: input === undefined ? ['query'] : ['query', input],
}));
const mockOrgQueryOptions = jest.fn((input?: unknown) => ({
  queryKey: ['organizations', input],
}));
const mockUseQuery = jest.fn((_options: Record<string, unknown>): { data?: unknown } => ({
  data: undefined,
}));
const mockTrpc = {
  securityAgent: {
    getOrphanedRepositories: { queryOptions: mockQueryOptions },
  },
  organizations: {
    securityAgent: {
      getOrphanedRepositories: { queryOptions: mockOrgQueryOptions },
    },
  },
};

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: Record<string, unknown>) => mockUseQuery(options),
}));

jest.mock('next/link', () => {
  const ReactModule = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({
      href,
      ...props
    }: {
      href: string;
      className?: string;
      target?: string;
      rel?: string;
      children?: ReactNode;
    }) => ReactModule.createElement('a', { href, ...props }),
  };
});
const mockSecurityConfigFormProps = jest.fn();

jest.mock('./SecurityConfigForm', () => ({
  SecurityConfigForm: (props: Record<string, unknown>) => {
    mockSecurityConfigFormProps(props);
    const ReactModule = jest.requireActual('react') as typeof React;
    return ReactModule.createElement('div', null, 'Security settings form');
  },
}));
jest.mock('./ClearFindingsCard', () => ({
  ClearFindingsCard: () => null,
}));
jest.mock('./SecurityAgentContext', () => ({
  useSecurityAgent: jest.fn(),
}));

const mockUseSecurityAgent = useSecurityAgent as unknown as {
  mockReturnValue: (value: unknown) => void;
};

function contextValue(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: undefined,
    isOrg: false,
    hasIntegration: false,
    isLoadingPermission: false,
    isEnabled: false,
    configData: undefined,
    isLoadingRepositories: false,
    allRepositories: [],
    handleSaveConfig: jest.fn(),
    handleToggleEnabled: jest.fn(),
    handleDeleteFindings: jest.fn(),
    isLoadingConfig: false,
    isSavingConfig: false,
    isTogglingEnabled: false,
    isDeletingFindings: false,
    orphanedRepositories: [],
    permissionError: null,
    configError: null,
    refetchPermission: jest.fn(async () => undefined),
    refetchConfig: jest.fn(async () => undefined),
    isFetchingPermission: false,
    isFetchingConfig: false,
    ...overrides,
  };
}

beforeEach(() => {
  mockUseSecurityAgent.mockReturnValue(contextValue());
  mockUseQuery.mockClear();
  mockQueryOptions.mockClear();
  mockOrgQueryOptions.mockClear();
  mockSecurityConfigFormProps.mockClear();
});

describe('SecurityAgentGitHubInstallCta', () => {
  it('renders an elevated onboarding card with permission clarity and one primary CTA', () => {
    const html = renderToStaticMarkup(
      React.createElement(SecurityAgentGitHubInstallCta, { installUrl: '/integrations/github' })
    );

    expect(html).toContain('<h2');
    expect(html).toContain('Connect GitHub to get started');
    expect(html).toContain('GitHub onboarding');
    expect(html).toContain('bg-surface-raised');
    expect(html).not.toContain('sm:flex-row sm:items-end sm:justify-between');
    expect(html).not.toContain('border-dashed');
    expect(html).not.toContain('bg-brand-primary');
    expect(html).toContain('Install GitHub App');
    expect(html).toContain('href="/integrations/github"');
    expect(html).toContain('Read the setup guide');
    expect(html).toContain('vulnerability_alerts');
    expect(html).toContain(
      'write access to repository contents, pull requests, issues, and workflows'
    );
    expect(html).toContain('GitHub grants these permissions at install');
    expect(html).not.toContain('Write access and automatic remediation stay off');
    expect(html).toContain('font-mono');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('min-h-control-touch');
    expect(html).toContain('focus-visible:ring-[3px]');
    expect(html.match(/bg-primary text-primary-foreground/g) ?? []).toHaveLength(1);
    expect(html).not.toContain('bg-surface-inset');
    expect(html).not.toMatch(/rounded-lg border/);
    expect(html.indexOf('href="/integrations/github"')).toBeLessThan(
      html.indexOf('Choose repositories')
    );
  });

  it('keeps the unconnected findings state on the shared onboarding card', () => {
    const html = renderToStaticMarkup(
      React.createElement(SecurityFindingsCard, {
        findings: [],
        repositories: [],
        stats: {
          total: 0,
          critical: 0,
          high: 0,
          medium: 0,
          low: 0,
          open: 0,
          fixed: 0,
          ignored: 0,
        },
        totalCount: 0,
        page: 1,
        pageSize: 20,
        onPageChange: jest.fn(),
        onFindingClick: jest.fn(),
        onSync: jest.fn(),
        state: { isSyncing: false, isLoading: false, isEnabled: false, hasIntegration: false },
        filters: {},
        onFiltersChange: jest.fn(),
        installUrl: '/integrations/github',
        onEnableClick: jest.fn(),
        sortBy: 'severity_desc',
        onSortByChange: jest.fn(),
        showSla: false,
      })
    );

    expect(html).toContain('GitHub onboarding');
    expect(html).toContain('Connect GitHub to get started');
    expect(html).toContain('vulnerability_alerts');
    expect(html).not.toContain('border-dashed');
  });
});

describe('Security Agent query error handling', () => {
  it.each([
    'UNAUTHORIZED',
    'FORBIDDEN',
    'NOT_FOUND',
    'BAD_REQUEST',
    'METHOD_NOT_SUPPORTED',
    'PAYLOAD_TOO_LARGE',
  ])('fails fast without retrying non-retryable %s errors', code => {
    const error = { data: { code } };

    expect(isNonRetryableSecurityAgentQueryError(error)).toBe(true);
    expect(shouldRetrySecurityAgentQuery(0, error)).toBe(false);
    expect(getSecurityAgentQueryErrorPresentation(error, 'permission').retryable).toBe(false);
  });

  it('prefers envelope codes over a conflicting top-level code and honors shaped authRequired', () => {
    const direct = Object.assign(new Error('direct'), {
      code: 'INTERNAL_SERVER_ERROR',
      data: { code: 'FORBIDDEN' },
    });
    expect(getSecurityAgentQueryErrorCode(direct)).toBe('FORBIDDEN');
    expect(isNonRetryableSecurityAgentQueryError(direct)).toBe(true);

    const shaped = Object.assign(new Error('shaped'), {
      code: 'FORBIDDEN',
      shape: { data: { code: 'UNAUTHORIZED', authRequired: true } },
    });
    expect(getSecurityAgentQueryErrorCode(shaped)).toBe('UNAUTHORIZED');
    expect(getSecurityAgentQueryErrorPresentation(shaped, 'permission', true)).toMatchObject({
      kind: 'unauthorized',
      title: 'Sign in to view Security Agent',
      retryable: false,
    });
  });

  it('retries transient errors once and then stops', () => {
    const error = { data: { code: 'INTERNAL_SERVER_ERROR' } };

    expect(isNonRetryableSecurityAgentQueryError(error)).toBe(false);
    expect(shouldRetrySecurityAgentQuery(0, error)).toBe(true);
    expect(shouldRetrySecurityAgentQuery(1, error)).toBe(false);
    expect(getSecurityAgentQueryErrorPresentation(error, 'config')).toMatchObject({
      retryable: true,
      title: 'Security Agent settings could not load',
    });
  });

  it('uses sign-in guidance for context auth failures and scope-aware guidance for access denials', () => {
    const authFailure = { data: { code: 'UNAUTHORIZED', authRequired: true } };
    expect(getSecurityAgentQueryErrorPresentation(authFailure, 'permission', true)).toMatchObject({
      kind: 'unauthorized',
      title: 'Sign in to view Security Agent',
      retryable: false,
    });

    const orgAccessDenial = { data: { code: 'UNAUTHORIZED' } };
    const orgPresentation = getSecurityAgentQueryErrorPresentation(
      orgAccessDenial,
      'permission',
      true
    );
    expect(orgPresentation).toMatchObject({
      kind: 'unauthorized',
      title: 'You do not have access to Security Agent',
      retryable: false,
    });
    expect(orgPresentation.guidance).toContain('organization owner or admin');

    const personalPresentation = getSecurityAgentQueryErrorPresentation(
      orgAccessDenial,
      'permission',
      false
    );
    expect(personalPresentation.guidance).not.toContain('organization');
  });

  it('keeps forbidden guidance scoped to personal or organization workspaces', () => {
    const error = { data: { code: 'FORBIDDEN' } };
    const orgPresentation = getSecurityAgentQueryErrorPresentation(error, 'permission', true);
    expect(orgPresentation.description).toContain('SSO');
    expect(orgPresentation.guidance).toContain('organization owner or admin');

    const personalPresentation = getSecurityAgentQueryErrorPresentation(error, 'permission', false);
    expect(personalPresentation.description).not.toContain('organization');
    expect(personalPresentation.guidance).not.toContain('organization');
  });

  it.each([
    [400, 'BAD_REQUEST'],
    [401, 'UNAUTHORIZED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [405, 'METHOD_NOT_SUPPORTED'],
    [413, 'PAYLOAD_TOO_LARGE'],
  ] as const)(
    'classifies non-tRPC HTTP %s responses as non-retryable %s',
    (status, expectedCode) => {
      const error = Object.assign(new Error(`HTTP ${status}`), {
        meta: { response: { status } },
      });

      expect(getSecurityAgentQueryErrorCode(error)).toBe(expectedCode);
      expect(isNonRetryableSecurityAgentQueryError(error)).toBe(true);
      expect(shouldRetrySecurityAgentQuery(0, error)).toBe(false);

      const presentation = getSecurityAgentQueryErrorPresentation(error, 'permission', true);
      expect(presentation.retryable).toBe(false);
      if (status === 401) {
        expect(presentation.title).toBe('Sign in to view Security Agent');
      }
      if (status === 403) {
        expect(presentation.guidance).toContain('organization owner or admin');
      }
      if (status === 405 || status === 413) {
        expect(presentation.guidance).not.toContain('Check your connection');
      }
    }
  );
});

describe('SecurityConfigPage states', () => {
  it('enables the orphaned repositories query only after personal config loads with GitHub connected', () => {
    mockUseQuery.mockReturnValue({ data: [{ repoFullName: 'acme/repo', findingCount: 2 }] });
    mockUseSecurityAgent.mockReturnValue(
      contextValue({ hasIntegration: true, configData: { isEnabled: true } })
    );

    const html = renderToStaticMarkup(React.createElement(SecurityConfigPage));

    expect(html).toContain('Security settings form');
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
    expect(mockUseQuery.mock.calls[0]?.[0]).toMatchObject({
      queryKey: ['query'],
      enabled: true,
    });
  });

  it('uses the organization orphaned repositories query key when an organization id is present', () => {
    mockUseSecurityAgent.mockReturnValue(
      contextValue({
        isOrg: true,
        organizationId: 'org-1',
        hasIntegration: true,
        configData: { isEnabled: true },
      })
    );

    renderToStaticMarkup(React.createElement(SecurityConfigPage));

    expect(mockOrgQueryOptions).toHaveBeenCalledWith({ organizationId: 'org-1' });
    expect(mockUseQuery.mock.calls[0]?.[0]).toMatchObject({
      queryKey: ['organizations', { organizationId: 'org-1' }],
      enabled: true,
    });
  });

  const disabledStates: Array<[string, Record<string, unknown>]> = [
    ['loading permission', { isLoadingPermission: true, hasIntegration: true, configData: {} }],
    [
      'permission error',
      {
        permissionError: { data: { code: 'INTERNAL_SERVER_ERROR' } },
        hasIntegration: true,
        configData: {},
      },
    ],
    ['missing GitHub integration', { hasIntegration: false, configData: {} }],
    ['loading config', { hasIntegration: true, isLoadingConfig: true, configData: {} }],
    [
      'config error',
      {
        hasIntegration: true,
        configError: { data: { code: 'INTERNAL_SERVER_ERROR' } },
        configData: {},
      },
    ],
    ['missing config data', { hasIntegration: true, configData: undefined }],
    ['organization without an id', { isOrg: true, hasIntegration: true, configData: {} }],
  ];

  it.each(disabledStates)(
    'keeps the orphaned repositories query disabled for %s',
    (_label, overrides) => {
      mockUseSecurityAgent.mockReturnValue(contextValue(overrides));

      renderToStaticMarkup(React.createElement(SecurityConfigPage));

      expect(mockUseQuery).toHaveBeenCalledTimes(1);
      expect(mockUseQuery.mock.calls[0]?.[0]).toMatchObject({ enabled: false });
    }
  );

  it('renders a structured loading card while permission loads', () => {
    mockUseSecurityAgent.mockReturnValue(contextValue({ isLoadingPermission: true }));

    const html = renderToStaticMarkup(React.createElement(SecurityConfigPage));

    expect(html).toContain('<output');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('Loading GitHub connection status...');
    expect(html).toContain('motion-reduce:animate-none');
  });

  it('renders the onboarding card when GitHub is not connected', () => {
    const html = renderToStaticMarkup(React.createElement(SecurityConfigPage));

    expect(html).toContain('Connect GitHub to get started');
    expect(html).toContain('Install GitHub App');
    expect(html).toContain('href="/integrations/github"');
    expect(html).toContain('vulnerability_alerts');
    expect(html).not.toContain('border-dashed');
  });

  it('renders connected settings without empty or error states', () => {
    mockUseSecurityAgent.mockReturnValue(contextValue({ hasIntegration: true, isEnabled: true }));

    const html = renderToStaticMarkup(React.createElement(SecurityConfigPage));

    expect(html).toContain('Security settings form');
    expect(html).not.toContain('Connect GitHub to get started');
    expect(html).not.toContain('role="alert"');
  });

  it('hydrates the settings form from loaded server config with model fallback precedence', () => {
    mockUseSecurityAgent.mockReturnValue(
      contextValue({
        hasIntegration: true,
        configData: {
          isEnabled: true,
          slaCriticalDays: 7,
          triageModelSlug: 'triage-override',
          modelSlug: 'legacy-model',
          autoRemediationRequireApproval: false,
        },
      })
    );

    renderToStaticMarkup(React.createElement(SecurityConfigPage));

    const props = mockSecurityConfigFormProps.mock.calls.at(-1)?.[0] as {
      initialConfig: Record<string, unknown>;
    };
    expect(props.initialConfig).toMatchObject({
      slaConfig: { critical: 7, high: 30, medium: 45, low: 90 },
      slaEnabled: true,
      repositorySelectionMode: 'all',
      selectedRepositoryIds: [],
      triageModelSlug: 'triage-override',
      analysisModelSlug: 'legacy-model',
      remediationModelSlug: 'legacy-model',
      autoRemediationRequireApproval: false,
      slaNotificationWarningDays: 3,
      newFindingNotificationsEnabled: false,
    });
  });

  it('forwards the repository loading state to the settings form', () => {
    mockUseSecurityAgent.mockReturnValue(
      contextValue({ hasIntegration: true, isLoadingRepositories: true })
    );

    renderToStaticMarkup(React.createElement(SecurityConfigPage));

    const props = mockSecurityConfigFormProps.mock.calls.at(-1)?.[0] as {
      viewState: { isLoadingRepositories?: boolean };
    };
    expect(props.viewState.isLoadingRepositories).toBe(true);
  });

  it('hydrates default settings when config data is missing', () => {
    mockUseSecurityAgent.mockReturnValue(
      contextValue({ hasIntegration: true, configData: undefined })
    );

    renderToStaticMarkup(React.createElement(SecurityConfigPage));

    const props = mockSecurityConfigFormProps.mock.calls.at(-1)?.[0] as {
      initialConfig: Record<string, unknown>;
    };
    expect(props.initialConfig).toMatchObject({
      slaConfig: { critical: 15, high: 30, medium: 45, low: 90 },
      slaEnabled: true,
      repositorySelectionMode: 'all',
      selectedRepositoryIds: [],
      analysisMode: 'auto',
      autoRemediationRequireApproval: false,
      slaNotificationsEnabled: false,
      slaNotificationWarningDays: 3,
    });
  });

  it('renders retryable and pending recovery for transient permission errors', () => {
    const error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    mockUseSecurityAgent.mockReturnValue(contextValue({ permissionError: error }));

    const retryableHtml = renderToStaticMarkup(React.createElement(SecurityConfigPage));
    expect(retryableHtml).toContain('role="alert"');
    expect(retryableHtml).toContain('GitHub connection status could not load');
    expect(retryableHtml).toContain('Try again');
    expect(retryableHtml).not.toContain('Retrying...');

    mockUseSecurityAgent.mockReturnValue(
      contextValue({ permissionError: error, isFetchingPermission: true })
    );

    const pendingHtml = renderToStaticMarkup(React.createElement(SecurityConfigPage));
    expect(pendingHtml).toContain('Retrying...');
    expect(pendingHtml).toMatch(/<button[^>]*disabled=""/);
  });

  it('renders organization-aware access guidance without a retry loop', () => {
    mockUseSecurityAgent.mockReturnValue(
      contextValue({ isOrg: true, permissionError: { data: { code: 'FORBIDDEN' } } })
    );

    const html = renderToStaticMarkup(React.createElement(SecurityConfigPage));

    expect(html).toContain('role="alert"');
    expect(html).toContain('You do not have access to Security Agent');
    expect(html).toContain('SSO account for this organization');
    expect(html).toContain('ask an organization owner or admin to grant access');
    expect(html).not.toContain('Try again');
  });

  it('renders personal access denial guidance without organization-only actions', () => {
    mockUseSecurityAgent.mockReturnValue(
      contextValue({ isOrg: false, permissionError: { data: { code: 'FORBIDDEN' } } })
    );

    const html = renderToStaticMarkup(React.createElement(SecurityConfigPage));

    expect(html).toContain('You do not have access to Security Agent');
    expect(html).toContain('in your personal workspace');
    expect(html).not.toContain('organization owner or admin');
    expect(html).not.toContain('Sign in to view Security Agent');
  });

  it('renders sign-in guidance for organization context auth failures', () => {
    mockUseSecurityAgent.mockReturnValue(
      contextValue({
        isOrg: true,
        permissionError: { data: { code: 'UNAUTHORIZED', authRequired: true } },
      })
    );

    const html = renderToStaticMarkup(React.createElement(SecurityConfigPage));

    expect(html).toContain('Sign in to view Security Agent');
    expect(html).toContain('Sign in again with an authorized account');
    expect(html).not.toContain('organization owner or admin');
  });

  it('renders membership guidance for organization access denials without authRequired', () => {
    mockUseSecurityAgent.mockReturnValue(
      contextValue({
        isOrg: true,
        permissionError: { data: { code: 'UNAUTHORIZED' } },
      })
    );

    const html = renderToStaticMarkup(React.createElement(SecurityConfigPage));

    expect(html).toContain('You do not have access to Security Agent');
    expect(html).toContain('Ask an organization owner or admin');
    expect(html).not.toContain('Sign in to view Security Agent');
  });

  it('invokes permission refetch once from the retry action', async () => {
    const requireFromHere = createRequire(__filename);
    const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
    const { parseHTML } = requireFromNext('linkedom') as {
      parseHTML: (html: string) => { window: Window & typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing config page test root');

    const globals = {
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      requestAnimationFrame: jest.fn(() => 1),
      cancelAnimationFrame: jest.fn(),
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = Object.fromEntries(
      Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    const root = createRoot(container);
    const refetchPermission = jest.fn(async () => undefined);
    const error = { data: { code: 'INTERNAL_SERVER_ERROR' } };

    try {
      mockUseSecurityAgent.mockReturnValue(
        contextValue({ permissionError: error, refetchPermission })
      );
      await act(() => root.render(React.createElement(SecurityConfigPage)));

      const retryButton = [...container.querySelectorAll('button')].find(button =>
        button.textContent?.includes('Try again')
      );
      if (!retryButton) throw new Error('Missing retry button');
      await act(() => {
        retryButton.dispatchEvent(new window.Event('click', { bubbles: true }));
      });

      expect(refetchPermission).toHaveBeenCalledTimes(1);

      mockUseSecurityAgent.mockReturnValue(
        contextValue({ permissionError: error, refetchPermission, isFetchingPermission: true })
      );
      await act(() => root.render(React.createElement(SecurityConfigPage)));

      const retryingButton = [...container.querySelectorAll('button')].find(button =>
        button.textContent?.includes('Retrying...')
      );
      expect(retryingButton?.hasAttribute('disabled')).toBe(true);
    } finally {
      await act(() => root.unmount());
      Object.assign(globalThis, previous);
    }
  });
});
