import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildAppReturnOutcomeView,
  INSTALLATION_LISTING_TOO_LARGE_MESSAGE,
} from './github-app-outcome';
import {
  buildGitHubManagementInput,
  getGitHubUserConnectionErrorMessage,
  GitHubIntegrationDetails,
} from './GitHubIntegrationDetails';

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
const mockButtons: Array<{ children?: React.ReactNode; onClick?: () => Promise<void> }> = [];
let mockInstallationData: unknown;
let mockPendingCheck: unknown;
const mockModelSelectorCalls: Array<{ organizationId?: string; enabled?: boolean }> = [];
const mockQueryEnabledCalls: Array<{ name?: string; enabled?: boolean }> = [];

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    githubApps: Object.fromEntries(
      [
        'getAppType',
        'getInstallation',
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
          queryOptions: () => ({ __queryName: name }),
          mutationOptions: () => ({}),
          queryKey: () => [],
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
    return { data, isLoading: false, refetch: jest.fn() };
  },
  useMutation: () => ({ mutateAsync: mockMint, isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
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
jest.mock('./GitHubIdentityCard', () => ({ GitHubIdentityCard: () => null }));
jest.mock('@/components/shared/ModelCombobox', () => ({ ModelCombobox: () => null }));
jest.mock('@/components/ui/button', () => ({
  Button: (props: { children?: React.ReactNode; onClick?: () => Promise<void> }) => {
    mockButtons.push(props);
    return jest.requireActual<typeof React>('react').createElement('button', null, props.children);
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
  },
};

const pendingApprovalInstallation = {
  installed: false,
  installation: { ...activeInstallation.installation, status: 'awaiting_installation' },
};

const notInstalled = { installed: false, installation: null };

function renderGated(props: React.ComponentProps<typeof GitHubIntegrationDetails>) {
  mockModelSelectorCalls.length = 0;
  mockQueryEnabledCalls.length = 0;
  return renderToStaticMarkup(React.createElement(GitHubIntegrationDetails, props));
}

function latestModelSelectorEnabled() {
  return mockModelSelectorCalls.at(-1)?.enabled;
}

function mockQueryEnabled(name: string) {
  return mockQueryEnabledCalls.filter(call => call.name === name).at(-1)?.enabled;
}

describe('GitHubIntegrationDetails query gating', () => {
  beforeEach(() => {
    mockInstallationData = undefined;
    mockPendingCheck = undefined;
  });

  test('enables the model catalog only for the installed management card', () => {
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
    expect(latestModelSelectorEnabled()).toBe(false);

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
  });

  test('enables the pending-installation check only for a loaded not-installed state', () => {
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
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(false);
  });

  test('skips the pending-installation check on mismatch and fromApp outcome landings', () => {
    mockInstallationData = notInstalled;
    renderGated({ error: 'install_state_user_mismatch' });
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(false);

    renderGated({ fromApp: true, error: 'installation_failed' });
    expect(mockQueryEnabled('checkUserPendingInstallation')).toBe(false);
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
