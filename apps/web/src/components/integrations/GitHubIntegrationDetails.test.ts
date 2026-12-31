import React, { act } from 'react';
import { createRequire } from 'node:module';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildAppReturnOutcomeView,
  INSTALLATION_LISTING_TOO_LARGE_MESSAGE,
} from './github-app-outcome';
import { PENDING_APPROVAL_STATUS } from '@/lib/integrations/core/constants';
import {
  buildGitHubManagementInput,
  getGitHubUserConnectionErrorMessage,
  GitHubIntegrationDetails,
  SelectedRepositoryBadges,
} from './GitHubIntegrationDetails';

const mockToastError = jest.fn();
jest.mock('sonner', () => ({
  toast: {
    success: jest.fn(),
    info: jest.fn(),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

describe('GitHub user-connect recovery copy', () => {
  test.each([
    'invalid_state',
    'connection_failed',
    'account_mismatch',
    'authorization_cancelled',
    'missing_code',
  ])('provides an actionable recovery for user-connect error %s only', error => {
    expect(getGitHubUserConnectionErrorMessage(error, 'user-connect')).toMatch(/new connection/);
    expect(getGitHubUserConnectionErrorMessage(error, null)).toBeNull();
    expect(getGitHubUserConnectionErrorMessage(error, 'installation')).toBeNull();
  });

  test('acknowledges cancellation and provides a fresh-start path', () => {
    expect(getGitHubUserConnectionErrorMessage('authorization_cancelled', 'user-connect')).toBe(
      'GitHub account authorization was cancelled. Start a new connection when you are ready.'
    );
  });

  test('explains an incomplete provider response without exposing an internal status code', () => {
    expect(getGitHubUserConnectionErrorMessage('missing_code', 'user-connect')).toBe(
      'GitHub did not return a valid authorization code. Start a new connection.'
    );
  });

  test('does not claim missing verifier state necessarily expired', () => {
    expect(getGitHubUserConnectionErrorMessage('invalid_state', 'user-connect')).not.toMatch(
      /expired/i
    );
  });

  test('explains the account binding without naming an account', () => {
    expect(getGitHubUserConnectionErrorMessage('account_mismatch', 'user-connect')).toBe(
      'Sign in to the Kilo account that started this GitHub connection, then start a new connection.'
    );
  });

  test.each([
    undefined,
    'installation_failed',
    'install_state_user_mismatch',
    'not_installation_admin',
  ])('leaves unrelated error presentation unchanged: %s', error => {
    expect(getGitHubUserConnectionErrorMessage(error, 'user-connect')).toBeNull();
  });
});

describe('GitHub installation management input', () => {
  test('targets the displayed personal installation', () => {
    expect(buildGitHubManagementInput(undefined, 'displayed-integration')).toEqual({
      integrationId: 'displayed-integration',
    });
  });

  test('keeps the personal fallback when no installation is displayed', () => {
    expect(buildGitHubManagementInput(undefined, undefined)).toBeUndefined();
  });

  test('keeps organization targeting unchanged', () => {
    expect(buildGitHubManagementInput('organization-id', 'displayed-integration')).toEqual({
      organizationId: 'organization-id',
      integrationId: 'displayed-integration',
    });
  });
});

const mockMint = jest.fn();
const mockMutate = jest.fn();
const mockRefetch = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockFetchQuery = jest.fn();
let mockMutationOptions: Record<string, Record<string, unknown> | undefined> = {};
const mockButtons: Array<{
  children?: React.ReactNode;
  onClick?: () => void | Promise<void>;
}> = [];
let mockInstallationData: unknown;
let mockPendingCheck: unknown;
let mockInstallationIsLoading = false;
const mockIdentityCardProps: Array<{ isInstalled?: boolean }> = [];
const mockModelSelectorCalls: Array<{ organizationId?: string; enabled?: boolean }> = [];
const mockQueryEnabledCalls: Array<{ name?: string; enabled?: boolean }> = [];
const mockComboboxProps: Array<{
  value?: string;
  onValueChange?: (value: string) => void;
}> = [];

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    githubApps: Object.fromEntries(
      [
        'getAppType',
        'getInstallation',
        'listIntegrations',
        'listRepositories',
        'checkUserPendingInstallation',
        'getUserAuthorization',
        'connectUserAuthorization',
        'disconnectUserAuthorization',
        'uninstallApp',
        'cancelPendingInstallation',
        'refreshInstallation',
        'updateModel',
        'mintInstallState',
      ].map(name => [
        name,
        {
          queryOptions: (input?: unknown) => ({ __queryName: name, __input: input }),
          mutationOptions: (options?: Record<string, unknown>) => ({
            __mutationName: name,
            __mutationOptions: options,
          }),
          queryKey: (input?: unknown) => [name, input],
        },
      ])
    ),
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQuery: (options?: { __queryName?: string; enabled?: boolean }) => {
    mockQueryEnabledCalls.push({ name: options?.__queryName, enabled: options?.enabled });
    const data =
      options?.__queryName === 'getInstallation'
        ? mockInstallationData
        : options?.__queryName === 'checkUserPendingInstallation'
          ? mockPendingCheck
          : undefined;
    return {
      data,
      isLoading: options?.__queryName === 'getInstallation' ? mockInstallationIsLoading : false,
      refetch: mockRefetch,
    };
  },
  useMutation: (options?: {
    __mutationName?: string;
    __mutationOptions?: Record<string, unknown>;
  }) => {
    if (options?.__mutationName) {
      mockMutationOptions[options.__mutationName] = options.__mutationOptions;
    }
    return { mutate: mockMutate, mutateAsync: mockMint, isPending: false };
  },
  useQueryClient: () => ({
    invalidateQueries: mockInvalidateQueries,
    fetchQuery: mockFetchQuery,
  }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({ useOrganizationWithMembers: () => ({}) }));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (organizationId: string | undefined, enabled?: boolean) => {
    mockModelSelectorCalls.push({ organizationId, enabled });
    return {};
  },
}));
jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
jest.mock('./DevAddGitHubInstallationCard', () => ({ DevAddGitHubInstallationCard: () => null }));
jest.mock('./OrganizationGitHubInstallations', () => ({
  OrganizationGitHubInstallations: () => null,
}));
jest.mock('./GitHubIdentityCard', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    GitHubIdentityCard: (props: { isInstalled?: boolean }) => {
      mockIdentityCardProps.push(props);
      const [count, setCount] = react.useState(0);
      return react.createElement(
        'div',
        { 'data-github-identity-card': 'true' },
        react.createElement(
          'button',
          {
            'data-github-identity-increment': 'true',
            onClick: () => setCount(value => value + 1),
          },
          `identity-count:${count}`
        )
      );
    },
  };
});
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: (props: { value?: string; onValueChange?: (value: string) => void }) => {
    mockComboboxProps.push(props);
    return React.createElement(
      'button',
      {
        'data-model-selector': 'true',
        onClick: () => props.onValueChange?.('synthetic/optimistic-selection'),
      },
      props.value
    );
  },
}));
jest.mock('@/components/ui/button', () => ({
  Button: (props: Record<string, unknown> & { children?: React.ReactNode }) => {
    mockButtons.push({
      children: props.children,
      onClick: props.onClick as (() => void | Promise<void>) | undefined,
    });
    const buttonProps: Record<string, unknown> = {};
    for (const key of ['onClick', 'aria-expanded', 'type'] as const) {
      if (key in props) buttonProps[key] = props[key];
    }
    return jest
      .requireActual<typeof React>('react')
      .createElement(
        'button',
        buttonProps as React.ButtonHTMLAttributes<HTMLButtonElement>,
        props.children
      );
  },
}));

describe('GitHubIntegrationDetails installation setup recovery', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const open = jest.fn();
  const location = { href: '' };

  beforeEach(() => {
    mockButtons.length = 0;
    mockMint.mockReset().mockResolvedValue({ token: 'fresh-install-token' });
    open.mockReset();
    location.href = '';
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { open, location } });
  });

  afterEach(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  function action(label: string) {
    const button = mockButtons.find(button =>
      renderToStaticMarkup(React.createElement(React.Fragment, null, button.children)).includes(
        label
      )
    );
    if (!button?.onClick) throw new Error(`Missing action: ${label}`);
    return button.onClick;
  }

  test('uses pre-minted state once and sends repeated clicks to neutral recovery without reminting', async () => {
    renderToStaticMarkup(
      React.createElement(GitHubIntegrationDetails, {
        installState: 'original-install-token',
        fromApp: true,
        appReturnPath: '/cloud/sessions',
        organizationId: 'synthetic-organization',
      })
    );
    const setup = action('Open GitHub setup');
    await Promise.all([setup(), setup(), setup()]);
    expect(open).toHaveBeenCalledTimes(1);
    const opened = new URL(open.mock.calls[0][0]);
    expect(opened.searchParams.get('state')).toBe('original-install-token');
    expect(mockMint).not.toHaveBeenCalled();
    expect(location.href).toBe('/github-app?error=install_state_invalid&fromApp=1');
    expect(location.href).not.toContain('original-install-token');
    expect(location.href).not.toContain('synthetic-organization');
  });

  test('a retry carrying pre-minted state cannot silently mint for a changed browser account', async () => {
    renderToStaticMarkup(
      React.createElement(GitHubIntegrationDetails, {
        installState: 'original-install-token',
        fromApp: true,
        appReturnPath: '/cloud/sessions',
        error: 'installation_failed',
      })
    );
    await action('Try again')();
    expect(mockMint).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(location.href).toBe('/github-app?error=install_state_invalid&fromApp=1');
  });

  test('an explicit retry without pre-minted state mints a fresh token', async () => {
    renderToStaticMarkup(
      React.createElement(GitHubIntegrationDetails, {
        fromApp: true,
        appReturnPath: '/cloud/sessions',
        error: 'installation_failed',
      })
    );
    await action('Try again')();
    expect(mockMint).toHaveBeenCalledWith({
      organizationId: undefined,
      returnTo: '/cloud/sessions',
    });
    expect(new URL(open.mock.calls[0][0]).searchParams.get('state')).toBe('fresh-install-token');
  });

  test.each([true, false])(
    'invalid-state landing explains recovery without inferring an owner (fromApp: %s)',
    fromApp => {
      const html = renderToStaticMarkup(
        React.createElement(GitHubIntegrationDetails, {
          error: 'install_state_invalid',
          fromApp,
          organizationId: 'untrusted-organization',
        })
      );
      expect(html).toContain('Restart GitHub setup');
      expect(html).toContain('has expired, has already been used, or is invalid');
      expect(html).toContain(
        fromApp ? '/cloud/sessions?error=install_state_unusable' : '/integrations'
      );
      expect(html).not.toContain('untrusted-organization');
      expect(mockMint).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    }
  );

  test('an unavailable installation landing names the state and offers no retry', () => {
    const html = renderToStaticMarkup(
      React.createElement(GitHubIntegrationDetails, {
        error: 'installation_unavailable',
        fromApp: true,
        appReturnPath: '/github-app?organizationId=synthetic-organization&fromApp=1',
        organizationId: 'synthetic-organization',
      })
    );
    expect(html).toContain('Cannot complete installation');
    expect(html).toContain(
      'This GitHub App installation is suspended or no longer available. Restore or reinstall it in GitHub, then start again.'
    );
    expect(html).toContain('/cloud/sessions?error=installation_unavailable');
    expect(html).not.toContain('another Kilo account');
    expect(html).not.toContain('Try again');
  });
});

const activeInstallation = {
  installed: true,
  installation: {
    id: 'synthetic-integration',
    status: 'active',
    accountLogin: 'synthetic-account',
    accountType: 'Organization',
    repositorySelection: 'all',
    installedAt: '2026-01-01T00:00:00.000Z',
    installationId: 1,
    modelSlug: 'synthetic/model',
  },
};

const pendingApprovalInstallation = {
  installed: false,
  installation: {
    ...activeInstallation.installation,
    status: PENDING_APPROVAL_STATUS.AWAITING_INSTALLATION,
  },
};

const notInstalled = { installed: false, installation: null };

function renderGated(props: React.ComponentProps<typeof GitHubIntegrationDetails>) {
  mockModelSelectorCalls.length = 0;
  mockQueryEnabledCalls.length = 0;
  mockComboboxProps.length = 0;
  return renderToStaticMarkup(React.createElement(GitHubIntegrationDetails, props));
}

function latestModelSelectorEnabled() {
  return mockModelSelectorCalls.at(-1)?.enabled;
}

function mockQueryEnabled(name: string) {
  return mockQueryEnabledCalls.filter(call => call.name === name).at(-1)?.enabled;
}

describe('GitHubIntegrationDetails model selection state', () => {
  beforeEach(() => {
    mockInstallationData = activeInstallation;
    mockPendingCheck = undefined;
    mockMutate.mockReset();
  });

  test('renders the saved server model synchronously and reflects a cleared modelSlug', () => {
    renderGated({});
    expect(mockComboboxProps.at(-1)?.value).toBe('synthetic/model');

    mockInstallationData = {
      ...activeInstallation,
      installation: { ...activeInstallation.installation, modelSlug: null },
    };
    renderGated({});
    expect(mockComboboxProps.at(-1)?.value).toBe('');
  });

  test('keeps the server model displayed when the update mutation fails', () => {
    mockMutate.mockImplementation(
      (_input: unknown, options?: { onError?: (error: Error) => void }) => {
        options?.onError?.(new Error('synthetic update failure'));
      }
    );
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(React.createElement(GitHubIntegrationDetails, {}));
        });
        const selector = dom.container.querySelector<HTMLButtonElement>('[data-model-selector]');
        expect(selector?.textContent).toBe('synthetic/model');

        act(() => selector?.click());

        expect(mockMutate).toHaveBeenCalledTimes(1);
        expect(selector?.textContent).toBe('synthetic/model');

        mockInstallationData = {
          ...activeInstallation,
          installation: { ...activeInstallation.installation, modelSlug: null },
        };
        act(() => {
          root.render(React.createElement(GitHubIntegrationDetails, {}));
        });
        expect(selector?.textContent).toBe('');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });
});

describe('GitHubIntegrationDetails outcome toasts', () => {
  beforeEach(() => {
    mockInstallationData = activeInstallation;
    mockPendingCheck = undefined;
    mockToastError.mockReset();
  });

  test('surfaces a pending installation error without an existing pending organization', () => {
    const dom = installInteractiveDom();
    try {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { location: { search: '' } },
      });
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(GitHubIntegrationDetails, {
              error: 'pending_installation_exists',
            })
          );
        });
        expect(mockToastError).toHaveBeenCalledWith(
          'GitHub connection failed: pending_installation_exists'
        );
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });
});

describe('GitHubIntegrationDetails query gating', () => {
  beforeEach(() => {
    mockInstallationData = undefined;
    mockPendingCheck = undefined;
  });

  test('enables the model catalog only for the installed card or an unresolved installation', () => {
    mockInstallationData = activeInstallation;
    renderGated({});
    expect(latestModelSelectorEnabled()).toBe(true);

    mockInstallationData = pendingApprovalInstallation;
    renderGated({});
    expect(latestModelSelectorEnabled()).toBe(false);

    mockInstallationData = notInstalled;
    renderGated({});
    expect(latestModelSelectorEnabled()).toBe(false);

    mockInstallationData = undefined;
    renderGated({});
    expect(latestModelSelectorEnabled()).toBe(true);

    mockInstallationData = undefined;
    mockInstallationIsLoading = true;
    renderGated({});
    expect(latestModelSelectorEnabled()).toBe(true);
    mockInstallationIsLoading = false;

    mockInstallationData = activeInstallation;
    renderGated({ organizationId: 'organization-id', appReturnPath: '/cloud/sessions' });
    expect(latestModelSelectorEnabled()).toBe(true);

    mockInstallationData = notInstalled;
    renderGated({ organizationId: 'organization-id', appReturnPath: '/cloud/sessions' });
    expect(latestModelSelectorEnabled()).toBe(false);

    mockInstallationData = pendingApprovalInstallation;
    renderGated({ organizationId: 'organization-id', appReturnPath: '/cloud/sessions' });
    expect(latestModelSelectorEnabled()).toBe(false);
  });

  test('skips the model catalog on mismatch and fromApp outcome landings', () => {
    mockInstallationData = activeInstallation;
    renderGated({ error: 'install_state_user_mismatch' });
    expect(latestModelSelectorEnabled()).toBe(false);

    renderGated({ fromApp: true, error: 'installation_failed' });
    expect(latestModelSelectorEnabled()).toBe(false);

    mockInstallationData = undefined;
    renderGated({ error: 'install_state_user_mismatch' });
    expect(latestModelSelectorEnabled()).toBe(false);

    renderGated({ fromApp: true, error: 'installation_failed' });
    expect(latestModelSelectorEnabled()).toBe(false);
  });

  test('enables the pending-installation check when unresolved or loaded not-installed', () => {
    mockInstallationData = notInstalled;
    renderGated({});
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(true);

    mockInstallationData = activeInstallation;
    renderGated({});
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(false);

    mockInstallationData = pendingApprovalInstallation;
    renderGated({});
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(false);

    mockInstallationData = undefined;
    renderGated({});
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(true);

    mockInstallationData = undefined;
    mockInstallationIsLoading = true;
    renderGated({});
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(true);
    mockInstallationIsLoading = false;
  });

  test('keys model catalog, pending check, and alert off the shared pending approval status', () => {
    const sentinel = 'synthetic_pending_status';
    const status = PENDING_APPROVAL_STATUS as { AWAITING_INSTALLATION: string };
    const original = status.AWAITING_INSTALLATION;
    status.AWAITING_INSTALLATION = sentinel;
    try {
      mockInstallationData = {
        installed: true,
        installation: { ...activeInstallation.installation, status: sentinel },
      };
      renderGated({});
      expect(latestModelSelectorEnabled()).toBe(false);

      mockInstallationData = {
        installed: false,
        installation: { ...activeInstallation.installation, status: sentinel },
      };
      const html = renderGated({});
      expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(false);
      expect(html).toContain('Installation Pending Admin Approval');
    } finally {
      status.AWAITING_INSTALLATION = original;
    }
  });

  test('skips the pending-installation check on mismatch and fromApp outcome landings', () => {
    mockInstallationData = notInstalled;
    renderGated({ error: 'install_state_user_mismatch' });
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(false);

    renderGated({ fromApp: true, error: 'installation_failed' });
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(false);

    mockInstallationData = undefined;
    renderGated({ error: 'install_state_user_mismatch' });
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(false);

    renderGated({ fromApp: true, error: 'installation_failed' });
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(false);
  });
});

describe('GitHubIntegrationDetails app-return refresh', () => {
  test('coalesces a focus and visibilitychange burst into one refetch and still refetches later', async () => {
    mockInstallationData = activeInstallation;
    mockRefetch.mockReset().mockResolvedValue(undefined);
    mockInstallationIsLoading = false;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const dom = installInteractiveDom();
    try {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      });
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(GitHubIntegrationDetails, {
              appReturnPath: '/cloud/sessions',
            })
          );
        });

        act(() => {
          window.dispatchEvent(new Event('focus'));
          document.dispatchEvent(new Event('visibilitychange'));
        });
        expect(mockRefetch).toHaveBeenCalledTimes(1);

        await act(async () => {
          await Promise.resolve();
        });

        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: 'hidden',
        });
        nowSpy.mockReturnValue(2000);
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });
        expect(mockRefetch).toHaveBeenCalledTimes(1);

        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: 'visible',
        });
        nowSpy.mockReturnValue(2501);
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });
        expect(mockRefetch).toHaveBeenCalledTimes(2);

        await act(async () => {
          await Promise.resolve();
        });
      } finally {
        act(() => root.unmount());
      }

      nowSpy.mockReturnValue(4000);
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      expect(mockRefetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
      dom.cleanup();
    }
  });
});

describe('GitHubIntegrationDetails loading state', () => {
  beforeEach(() => {
    mockInstallationData = undefined;
    mockPendingCheck = undefined;
    mockInstallationIsLoading = true;
    mockIdentityCardProps.length = 0;
  });

  afterEach(() => {
    mockInstallationIsLoading = false;
  });

  test('mounts GitHubIdentityCard beside the installation skeleton while loading personally', () => {
    const html = renderGated({});
    expect(html).toContain('data-github-identity-card="true"');
    expect(html).toContain('animate-pulse');
    expect(html).not.toContain('Installation Pending Admin Approval');
    expect(mockIdentityCardProps).toEqual([{ isInstalled: undefined }]);
  });

  test('keeps GitHubIdentityCard unmounted while loading in the app shell', () => {
    const html = renderGated({ appReturnPath: '/cloud/sessions' });
    expect(html).toContain('animate-pulse');
    expect(html).not.toContain('data-github-identity-card');
    expect(mockIdentityCardProps).toHaveLength(0);
  });

  test('keeps GitHubIdentityCard unmounted while loading an organization installation', () => {
    const html = renderGated({ organizationId: 'organization-id' });
    expect(html).not.toContain('data-github-identity-card');
    expect(mockIdentityCardProps).toHaveLength(0);
  });

  test('preserves the mounted GitHubIdentityCard instance when loading finishes', () => {
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        mockInstallationData = undefined;
        mockInstallationIsLoading = true;
        act(() => {
          root.render(React.createElement(GitHubIntegrationDetails, {}));
        });
        const increment = () => {
          const button = dom.container.querySelector<HTMLButtonElement>(
            '[data-github-identity-increment]'
          );
          if (!button) throw new Error('GitHubIdentityCard increment control missing');
          act(() => {
            button.click();
          });
        };
        increment();
        expect(dom.container.textContent).toContain('identity-count:1');

        mockInstallationData = activeInstallation;
        mockInstallationIsLoading = false;
        act(() => {
          root.render(React.createElement(GitHubIntegrationDetails, {}));
        });
        expect(dom.container.textContent).toContain('identity-count:1');
        increment();
        expect(dom.container.textContent).toContain('identity-count:2');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('keeps GitHubIdentityCard unmounted on mismatch and fromApp outcome landings', () => {
    mockInstallationIsLoading = false;
    const mismatch = renderGated({ error: 'install_state_user_mismatch' });
    expect(mismatch).not.toContain('data-github-identity-card');
    const fromApp = renderGated({ fromApp: true, error: 'installation_failed' });
    expect(fromApp).not.toContain('data-github-identity-card');
    expect(mockIdentityCardProps).toHaveLength(0);
  });
});

describe('GitHubIntegrationDetails fromApp outcome CTA behavior', () => {
  it('success: Continue back to /cloud/sessions with github_install=success', () => {
    expect(buildAppReturnOutcomeView({ success: true })).toEqual({
      kind: 'installed',
      title: 'GitHub App installed',
      description: 'Your repositories are now connected.',
      cta: 'Continue',
      href: '/cloud/sessions?github_install=success',
    });
  });

  it('pending: Done back to /cloud/sessions with github_pending_approval=true', () => {
    expect(buildAppReturnOutcomeView({ pendingApproval: true })).toEqual({
      kind: 'pending',
      title: 'Awaiting admin approval',
      description: 'An organization admin must approve the installation request.',
      cta: 'Done',
      href: '/cloud/sessions?github_pending_approval=true',
    });
  });

  it('retryable failure: Try again with a return href that carries the error', () => {
    expect(buildAppReturnOutcomeView({ error: 'installation_failed' })).toEqual({
      kind: 'retryable',
      title: 'Installation failed',
      description: 'The installation did not complete. Try again or return to the Kilo App.',
      cta: 'Try again',
      href: '/cloud/sessions?error=installation_failed',
    });
  });

  it('retryable unknown error: keeps the raw code in the return href', () => {
    const view = buildAppReturnOutcomeView({ error: 'github_authorization_required' });
    expect(view.kind).toBe('retryable');
    expect(view.cta).toBe('Try again');
    expect(view.href).toBe('/cloud/sessions?error=github_authorization_required');
  });

  it('retryable listing over the bound: Try again with the listing-bound copy', () => {
    expect(buildAppReturnOutcomeView({ error: 'installation_listing_too_large' })).toEqual({
      kind: 'retryable',
      title: 'Installation failed',
      description: INSTALLATION_LISTING_TOO_LARGE_MESSAGE,
      cta: 'Try again',
      href: '/cloud/sessions?error=installation_listing_too_large',
    });
  });

  it('retryable listing over the bound: return href carries organizationId for app retry', () => {
    expect(
      buildAppReturnOutcomeView({
        error: 'installation_listing_too_large',
        organizationId: 'org-123',
      })
    ).toEqual({
      kind: 'retryable',
      title: 'Installation failed',
      description: INSTALLATION_LISTING_TOO_LARGE_MESSAGE,
      cta: 'Try again',
      href: '/cloud/sessions?error=installation_listing_too_large&organizationId=org-123',
    });
  });

  it('non-retryable admin error: Back and no retry', () => {
    expect(buildAppReturnOutcomeView({ error: 'not_installation_admin' })).toEqual({
      kind: 'blocked',
      title: 'Cannot complete installation',
      description:
        'Only a GitHub admin of that account can connect it. Ask an organization admin to install Kilo.',
      cta: 'Back',
      href: '/cloud/sessions?error=not_installation_admin',
    });
  });

  it('non-retryable claimed error: Back and no retry', () => {
    const view = buildAppReturnOutcomeView({ error: 'installation_already_claimed' });
    expect(view.kind).toBe('blocked');
    expect(view.cta).toBe('Back');
    expect(view.href).toBe('/cloud/sessions?error=installation_already_claimed');
  });

  it('non-retryable unavailable installation: names the state instead of another account', () => {
    const view = buildAppReturnOutcomeView({ error: 'installation_unavailable' });
    expect(view.kind).toBe('blocked');
    expect(view.cta).toBe('Back');
    expect(view.description).toBe(
      'This GitHub App installation is suspended or no longer available. Restore or reinstall it in GitHub, then start again.'
    );
    expect(view.description).not.toContain('another Kilo account');
    expect(view.href).toBe('/cloud/sessions?error=installation_unavailable');
  });

  it('non-retryable multiple-installation error: Back and no retry', () => {
    const view = buildAppReturnOutcomeView({ error: 'multiple_installations_disabled' });
    expect(view.kind).toBe('blocked');
    expect(view.cta).toBe('Back');
    expect(view.description).toBe(
      'This Kilo organization can currently connect only one GitHub organization.'
    );
  });

  it('non-retryable shared-access refusals: Back and no retry', () => {
    const sharedDisabled = buildAppReturnOutcomeView({ error: 'shared_installation_disabled' });
    expect(sharedDisabled.kind).toBe('blocked');
    expect(sharedDisabled.cta).toBe('Back');
    expect(sharedDisabled.description).toBe(
      'That GitHub installation is connected elsewhere, and shared access is not approved for this organization.'
    );
    expect(sharedDisabled.href).toBe('/cloud/sessions?error=shared_installation_disabled');

    const incompatible = buildAppReturnOutcomeView({ error: 'incompatible_workflow' });
    expect(incompatible.kind).toBe('blocked');
    expect(incompatible.cta).toBe('Back');
    expect(incompatible.description).toBe(
      'That GitHub installation has an existing workflow that is not yet compatible with shared access.'
    );
    expect(incompatible.href).toBe('/cloud/sessions?error=incompatible_workflow');
  });

  it('non-retryable user mismatch: Back, no retry, mismatch copy preserved', () => {
    const view = buildAppReturnOutcomeView({ error: 'install_state_user_mismatch' });
    expect(view.kind).toBe('blocked');
    expect(view.cta).toBe('Back');
    expect(view.description).toContain('different account');
  });

  it('non-retryable start refusal: Back, no retry, names who can start the install', () => {
    const view = buildAppReturnOutcomeView({ error: 'installation_start_refused' });
    expect(view.kind).toBe('blocked');
    expect(view.cta).toBe('Back');
    expect(view.title).toBe('Cannot complete installation');
    expect(view.description).toBe(
      'This installation could not be started from this account. An organization owner or admin can start it; if the organization already holds its installation, they can manage it in GitHub.'
    );
    expect(view.description).not.toContain('Try again');
    expect(view.href).toBe('/cloud/sessions?error=installation_start_refused');
  });

  it('success takes precedence over error, and pending over error (callback ordering)', () => {
    expect(buildAppReturnOutcomeView({ success: true, error: 'installation_failed' }).kind).toBe(
      'installed'
    );
    expect(
      buildAppReturnOutcomeView({ pendingApproval: true, error: 'installation_failed' }).kind
    ).toBe('pending');
  });

  it('org-scoped retryable failure: return href carries organizationId for app retry', () => {
    expect(
      buildAppReturnOutcomeView({ error: 'installation_failed', organizationId: 'org-123' })
    ).toEqual({
      kind: 'retryable',
      title: 'Installation failed',
      description: 'The installation did not complete. Try again or return to the Kilo App.',
      cta: 'Try again',
      href: '/cloud/sessions?error=installation_failed&organizationId=org-123',
    });
  });

  it('org-scoped success: return href carries organizationId', () => {
    expect(buildAppReturnOutcomeView({ success: true, organizationId: 'org-123' }).href).toBe(
      '/cloud/sessions?github_install=success&organizationId=org-123'
    );
  });

  it('org-scoped pending: return href carries organizationId', () => {
    expect(
      buildAppReturnOutcomeView({ pendingApproval: true, organizationId: 'org-123' }).href
    ).toBe('/cloud/sessions?github_pending_approval=true&organizationId=org-123');
  });

  it('org-scoped blocked: Back href carries organizationId, still no retry', () => {
    expect(
      buildAppReturnOutcomeView({ error: 'not_installation_admin', organizationId: 'org-123' })
    ).toEqual({
      kind: 'blocked',
      title: 'Cannot complete installation',
      description:
        'Only a GitHub admin of that account can connect it. Ask an organization admin to install Kilo.',
      cta: 'Back',
      href: '/cloud/sessions?error=not_installation_admin&organizationId=org-123',
    });
  });

  it('user-scoped outcomes omit organizationId from the return href', () => {
    expect(buildAppReturnOutcomeView({ error: 'installation_failed' }).href).toBe(
      '/cloud/sessions?error=installation_failed'
    );
    expect(buildAppReturnOutcomeView({ success: true }).href).toBe(
      '/cloud/sessions?github_install=success'
    );
  });
});

type SyntheticRepository = { id: number; full_name: string };

function syntheticRepositories(count: number): SyntheticRepository[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    full_name: `org/repository-${index + 1}`,
  }));
}

function KeyedSelectedRepositoryBadges({
  installationId,
  repositories,
}: {
  installationId: number;
  repositories: SyntheticRepository[];
}) {
  return React.createElement(SelectedRepositoryBadges, {
    key: installationId,
    repositories,
  });
}

describe('GitHubIntegrationDetails selected repository badges', () => {
  test('initially renders only the first ten repositories with an expandable indicator', () => {
    const html = renderToStaticMarkup(
      React.createElement(SelectedRepositoryBadges, {
        repositories: syntheticRepositories(25),
      })
    );

    expect(html).toContain('org/repository-1');
    expect(html).toContain('org/repository-10');
    expect(html).not.toContain('org/repository-11');
    expect(html).not.toContain('org/repository-25');
    expect(html).toContain('+15 more');
    expect(html).toContain('aria-expanded="false"');
  });

  test('renders every repository with no indicator when there are ten or fewer', () => {
    const repositories = syntheticRepositories(10);
    const html = renderToStaticMarkup(
      React.createElement(SelectedRepositoryBadges, { repositories })
    );

    for (const repository of repositories) {
      expect(html).toContain(repository.full_name);
    }
    expect(html).not.toContain('<button');
    expect(html).not.toContain('more');
  });

  test('expands to all repositories and collapses back to the first ten', () => {
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(SelectedRepositoryBadges, {
              repositories: syntheticRepositories(25),
            })
          );
        });

        const button = dom.container.querySelector('button');
        expect(button?.getAttribute('aria-expanded')).toBe('false');
        expect(button?.textContent).toBe('+15 more');
        expect(dom.container.textContent).not.toContain('org/repository-11');

        act(() => button?.click());

        expect(button?.getAttribute('aria-expanded')).toBe('true');
        expect(button?.textContent).toBe('Show less');
        expect(dom.container.textContent).toContain('org/repository-25');
        expect(dom.container.querySelectorAll('[data-slot="badge"]')).toHaveLength(25);

        act(() => button?.click());

        expect(button?.getAttribute('aria-expanded')).toBe('false');
        expect(button?.textContent).toBe('+15 more');
        expect(dom.container.textContent).not.toContain('org/repository-11');
        expect(dom.container.querySelectorAll('[data-slot="badge"]')).toHaveLength(10);
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('resets expansion when the displayed installation changes', () => {
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        const repositories = syntheticRepositories(25);
        const renderInstallation = (installationId: number) => {
          act(() => {
            root.render(
              React.createElement(KeyedSelectedRepositoryBadges, {
                installationId,
                repositories,
              })
            );
          });
        };

        renderInstallation(1);
        const firstButton = dom.container.querySelector('button');
        act(() => firstButton?.click());
        expect(dom.container.textContent).toContain('org/repository-25');

        renderInstallation(2);
        const secondButton = dom.container.querySelector('button');
        expect(secondButton?.getAttribute('aria-expanded')).toBe('false');
        expect(secondButton?.textContent).toBe('+15 more');
        expect(dom.container.textContent).not.toContain('org/repository-11');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('expands large lists in bounded pages of 50 and collapses to ten once all are shown', () => {
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(SelectedRepositoryBadges, {
              repositories: syntheticRepositories(120),
            })
          );
        });
        const badgeCount = () => dom.container.querySelectorAll('[data-slot="badge"]').length;
        const button = () => dom.container.querySelector('button');

        expect(badgeCount()).toBe(10);
        expect(button()?.textContent).toBe('+110 more');

        act(() => button()?.click());
        expect(badgeCount()).toBe(60);
        expect(button()?.textContent).toBe('+60 more');

        act(() => button()?.click());
        expect(badgeCount()).toBe(110);
        expect(button()?.textContent).toBe('+10 more');

        act(() => button()?.click());
        expect(badgeCount()).toBe(120);
        expect(button()?.textContent).toBe('Show less');

        act(() => button()?.click());
        expect(badgeCount()).toBe(10);
        expect(button()?.textContent).toBe('+110 more');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('loads remaining repositories on demand when totalCount exceeds the preview', async () => {
    const dom = installInteractiveDom();
    const setRepositoriesRef: {
      current?: React.Dispatch<React.SetStateAction<SyntheticRepository[]>>;
    } = {};
    const onLoadMore = jest.fn(async () => {
      setRepositoriesRef.current?.(syntheticRepositories(60));
    });
    function LoadMoreHarness() {
      const [repositories, setRepositoriesState] = React.useState(() => syntheticRepositories(10));
      setRepositoriesRef.current = setRepositoriesState;
      return React.createElement(SelectedRepositoryBadges, {
        repositories,
        totalCount: 60,
        onLoadMore,
      });
    }
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(React.createElement(LoadMoreHarness));
        });
        const badgeCount = () => dom.container.querySelectorAll('[data-slot="badge"]').length;
        const button = () => dom.container.querySelector('button');

        expect(badgeCount()).toBe(10);
        expect(button()?.textContent).toBe('+50 more');

        await act(async () => {
          button()?.click();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(onLoadMore).toHaveBeenCalledTimes(1);
        expect(badgeCount()).toBe(60);
        expect(button()?.textContent).toBe('Show less');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('never renders a dead +0 more control when a load returns no new entries', async () => {
    const dom = installInteractiveDom();
    const onLoadMore = jest.fn(async () => {});
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(SelectedRepositoryBadges, {
              repositories: syntheticRepositories(10),
              totalCount: 15,
              onLoadMore,
            })
          );
        });

        await act(async () => {
          dom.container.querySelector('button')?.click();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(onLoadMore).toHaveBeenCalledTimes(1);
        expect(dom.container.querySelector('button')?.textContent).toBe('+5 more');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('clamps the visible count when the repository list shrinks after expansion', () => {
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        const render = (repositories: SyntheticRepository[]) => {
          act(() => {
            root.render(
              React.createElement(SelectedRepositoryBadges, {
                repositories,
                totalCount: repositories.length,
              })
            );
          });
        };

        render(syntheticRepositories(60));
        act(() => dom.container.querySelector('button')?.click());
        expect(dom.container.querySelectorAll('[data-slot="badge"]')).toHaveLength(60);

        render(syntheticRepositories(5));

        expect(dom.container.querySelectorAll('[data-slot="badge"]')).toHaveLength(5);
        expect(dom.container.querySelector('button')).toBeNull();
        expect(dom.container.textContent).not.toContain('+0 more');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('surfaces a failed repository load and keeps the retry control', async () => {
    mockToastError.mockClear();
    const dom = installInteractiveDom();
    const onLoadMore = jest.fn(async () => {
      throw new Error('rate limited');
    });
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(SelectedRepositoryBadges, {
              repositories: syntheticRepositories(10),
              totalCount: 60,
              onLoadMore,
            })
          );
        });

        await act(async () => {
          dom.container.querySelector('button')?.click();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(mockToastError).toHaveBeenCalledWith('Failed to load repositories', {
          description: 'rate limited',
        });
        expect(dom.container.querySelector('button')?.textContent).toBe('+50 more');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('passes installation repositoryCount as the badge totalCount', () => {
    mockInstallationData = {
      ...activeInstallation,
      installation: {
        ...activeInstallation.installation,
        repositories: syntheticRepositories(10),
        repositoryCount: 55,
      },
    };
    const html = renderGated({});

    expect(html).toContain('org/repository-10');
    expect(html).not.toContain('org/repository-11');
    expect(html).toContain('+45 more');
  });
});

describe('GitHubIntegrationDetails loaded repository refresh', () => {
  const previewInstallation = {
    ...activeInstallation,
    installation: {
      ...activeInstallation.installation,
      repositories: syntheticRepositories(10),
      repositoryCount: 60,
    },
  };

  beforeEach(() => {
    mockInstallationData = previewInstallation;
    mockPendingCheck = undefined;
    mockMutationOptions = {};
    mockInvalidateQueries.mockReset();
    mockFetchQuery.mockReset();
  });

  test('loads the full list without stale cache and invalidates listRepositories on refresh success', async () => {
    mockFetchQuery.mockResolvedValue({ repositories: syntheticRepositories(60) });
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(React.createElement(GitHubIntegrationDetails, {}));
        });
        const repositoryBadgeCount = () =>
          Array.from(dom.container.querySelectorAll('[data-slot="badge"]')).filter(badge =>
            badge.textContent?.startsWith('org/repository-')
          ).length;
        const loadMoreButton = () =>
          Array.from(dom.container.querySelectorAll('button')).find(button =>
            button.textContent?.includes('more')
          );
        expect(repositoryBadgeCount()).toBe(10);

        await act(async () => {
          loadMoreButton()?.click();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(mockFetchQuery).toHaveBeenCalledWith(
          expect.objectContaining({
            __queryName: 'listRepositories',
            staleTime: 0,
          })
        );
        expect(repositoryBadgeCount()).toBe(60);

        act(() => {
          (mockMutationOptions.refreshInstallation?.onSuccess as (() => void) | undefined)?.();
        });

        expect(repositoryBadgeCount()).toBe(10);
        expect(mockInvalidateQueries).toHaveBeenCalledWith({
          queryKey: ['listRepositories', { integrationId: 'synthetic-integration' }],
        });
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('clears loaded repositories when installation data changes', async () => {
    mockFetchQuery.mockResolvedValue({ repositories: syntheticRepositories(60) });
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        const render = () => {
          act(() => {
            root.render(React.createElement(GitHubIntegrationDetails, {}));
          });
        };
        render();
        const repositoryBadgeCount = () =>
          Array.from(dom.container.querySelectorAll('[data-slot="badge"]')).filter(badge =>
            badge.textContent?.startsWith('org/repository-')
          ).length;
        const loadMoreButton = () =>
          Array.from(dom.container.querySelectorAll('button')).find(button =>
            button.textContent?.includes('more')
          );

        await act(async () => {
          loadMoreButton()?.click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(repositoryBadgeCount()).toBe(60);

        mockInstallationData = {
          ...previewInstallation,
          installation: {
            ...previewInstallation.installation,
            repositories: syntheticRepositories(2),
            repositoryCount: 2,
          },
        };
        render();

        expect(repositoryBadgeCount()).toBe(2);
        expect(dom.container.textContent).not.toContain('org/repository-3');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });

  test('discards an in-flight load started before refresh succeeds', async () => {
    let resolveFetch: ((value: { repositories: SyntheticRepository[] }) => void) | undefined;
    mockFetchQuery.mockReturnValue(
      new Promise(resolve => {
        resolveFetch = resolve;
      })
    );
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        mockInstallationData = {
          ...previewInstallation,
          installation: {
            ...previewInstallation.installation,
            repositoryCount: 120,
          },
        };
        act(() => {
          root.render(React.createElement(GitHubIntegrationDetails, {}));
        });
        const repositoryBadgeCount = () =>
          Array.from(dom.container.querySelectorAll('[data-slot="badge"]')).filter(badge =>
            badge.textContent?.startsWith('org/repository-')
          ).length;
        const loadMoreButton = () =>
          Array.from(dom.container.querySelectorAll('button')).find(button =>
            button.textContent?.includes('more')
          );

        await act(async () => {
          loadMoreButton()?.click();
          await Promise.resolve();
        });
        expect(mockFetchQuery).toHaveBeenCalledTimes(1);

        act(() => {
          (mockMutationOptions.refreshInstallation?.onSuccess as (() => void) | undefined)?.();
        });
        await act(async () => {
          resolveFetch?.({ repositories: syntheticRepositories(120) });
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(repositoryBadgeCount()).toBe(10);
        expect(dom.container.textContent).not.toContain('org/repository-11');

        mockFetchQuery.mockResolvedValue({ repositories: syntheticRepositories(120) });
        await act(async () => {
          loadMoreButton()?.click();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(repositoryBadgeCount()).toBe(60);
        expect(loadMoreButton()?.textContent).toBe('+60 more');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });
});

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, unknown> & {
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
    };
    document: Document;
  };
};

function installInteractiveDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}
