import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrganizationGitHubInstallations } from './OrganizationGitHubInstallations';
import { ReviewRepositoryAssignments } from './ReviewRepositoryAssignments';
import { getGitHubAppInstallationErrorMessage } from './github-app-outcome';

let mockRole: 'workflow' | 'agent_only' | null | undefined = 'workflow';
let mockStatus = 'connected';
let mockGithubAppType: 'standard' | 'lite' = 'standard';
let mockEgressEnabled: boolean | undefined;
let mockSearchParams = new URLSearchParams();
let mockListReviewAssignmentsQueries = 0;
let mockInstallationsLoading = false;
let mockInstallationsError = false;
const mockModelSelectorListCalls: Array<{
  organizationId: string | undefined;
  enabled: boolean;
}> = [];
type MockInstallation = {
  id: string;
  githubInstallationId: string;
  installationId: string;
  accountLogin: string;
  status: string;
  connectionRole: 'workflow' | 'agent_only' | null | undefined;
  modelSlug: string | null;
  repositorySelection: string;
  repositories: Array<{ id: number; name: string; full_name: string; private: boolean }>;
  canManageModel: boolean;
  canDisconnect: boolean;
  canUninstall: boolean;
  canManageReviewAssignments: boolean;
  reviewAssignments: Array<{ repositoryId: number; organizationId: string }>;
};
let mockInstallations: MockInstallation[] | null = null;

const mockReviewAssignmentOrganizations = [
  { id: 'org-1', name: 'Test org', isInstallationOwner: true },
];
const mockUseOrganizationWithMembers = jest.fn((..._args: unknown[]) => {
  throw new Error('useOrganizationWithMembers must not be called');
});
const previousReact = Reflect.get(globalThis, 'React');
beforeAll(() => Object.assign(globalThis, { React }));
afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

jest.mock('next/navigation', () => ({ useSearchParams: () => mockSearchParams }));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (organizationId: string | undefined, enabled = true) => {
    mockModelSelectorListCalls.push({ organizationId, enabled });
    return { data: { data: [] }, isLoading: false };
  },
}));
jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
jest.mock('@/components/ui/dropdown-menu', () => {
  const R = jest.requireActual<typeof React>('react');
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    R.createElement('div', null, children);
  return {
    DropdownMenu: PassThrough,
    DropdownMenuContent: PassThrough,
    DropdownMenuItem: PassThrough,
    DropdownMenuSeparator: PassThrough,
    DropdownMenuTrigger: PassThrough,
  };
});
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: ({ helperText, disabled }: { helperText: string; disabled: boolean }) =>
    React.createElement(
      'div',
      { 'data-testid': 'github-model-selector', 'data-model-disabled': String(disabled) },
      helperText
    ),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    githubApps: Object.fromEntries(
      [
        'listOrganizationInstallations',
        'getConnectionAttempt',
        'refreshInstallation',
        'updateModel',
        'uninstallApp',
        'disconnectConnection',
        'cancelPendingInstallation',
        'mintInstallState',
        'beginConnection',
        'selectConnectionInstallation',
        'listReviewRepositoryAssignments',
        'assignReviewRepository',
        'unassignReviewRepository',
      ].map(name => [
        name,
        {
          queryOptions: (input?: unknown) =>
            typeof input === 'symbol' ? input : { fixture: name },
          queryKey: () => [name],
          mutationOptions: () => ({}),
        },
      ])
    ),
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  skipToken: Symbol('skipToken'),
  useQuery: (options: { fixture?: string } | symbol) => {
    const fixture =
      typeof options === 'symbol'
        ? undefined
        : (options as { fixture?: string } | undefined)?.fixture;
    if (fixture === 'listReviewRepositoryAssignments') {
      mockListReviewAssignmentsQueries += 1;
    }
    return {
      isLoading: fixture === 'listOrganizationInstallations' ? mockInstallationsLoading : false,
      isError: fixture === 'listOrganizationInstallations' ? mockInstallationsError : false,
      data:
        fixture === 'listOrganizationInstallations'
          ? {
              organization: {
                name: 'Test org',
                githubAppType: mockGithubAppType,
                githubEgressEnabled: mockEgressEnabled,
              },
              connectionManagementEnabled: true,
              canManageConnections: true,
              canInstallAdditional: false,
              reviewAssignmentOrganizations: mockReviewAssignmentOrganizations,
              installations: mockInstallations ?? [
                {
                  id: 'installation-1',
                  installationId: 'installation-1',
                  accountLogin: 'acme',
                  status: mockStatus,
                  connectionRole: mockRole,
                  modelSlug: null,
                  repositorySelection: 'all',
                  repositories: [],
                  canManageModel: true,
                  canDisconnect: true,
                  canUninstall: false,
                  canManageReviewAssignments: false,
                  reviewAssignments: [],
                },
              ],
            }
          : fixture === 'listReviewRepositoryAssignments'
            ? {
                organizations: mockReviewAssignmentOrganizations,
                repositories: [
                  {
                    id: 101,
                    name: 'widgets',
                    fullName: 'acme/widgets',
                    private: false,
                  },
                ],
                assignments: [],
              }
            : undefined,
    };
  },
  useMutation: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

beforeEach(() => {
  mockSearchParams = new URLSearchParams();
  mockGithubAppType = 'standard';
  mockEgressEnabled = undefined;
  mockRole = 'workflow';
  mockStatus = 'connected';
  mockListReviewAssignmentsQueries = 0;
  mockInstallations = null;
  mockInstallationsLoading = false;
  mockInstallationsError = false;
  mockModelSelectorListCalls.length = 0;
});

test('enables the model catalog query only when a connected workflow installation is rendered', () => {
  mockRole = 'workflow';
  mockStatus = 'connected';
  renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  expect(mockModelSelectorListCalls).toEqual([{ organizationId: 'org-1', enabled: true }]);
});

test.each([
  ['agent-only connected', 'agent_only', 'connected', false],
  ['agent-only disconnected', 'agent_only', 'disconnected', false],
  ['workflow disconnected', 'workflow', 'disconnected', false],
  ['workflow pending', 'workflow', 'pending', false],
  ['workflow suspended', 'workflow', 'suspended', false],
  ['workflow needs attention', 'workflow', 'needs_attention', false],
  ['unassigned role', null, 'connected', false],
] as const)(
  'disables the model catalog query for %s installations',
  (_label, role, status, expectedEnabled) => {
    mockRole = role;
    mockStatus = status;
    renderToStaticMarkup(
      React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
    );
    expect(mockModelSelectorListCalls).toEqual([
      { organizationId: 'org-1', enabled: expectedEnabled },
    ]);
  }
);

test('disables the model catalog query when installations are loading', () => {
  mockInstallationsLoading = true;
  renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  expect(mockModelSelectorListCalls).toEqual([{ organizationId: 'org-1', enabled: false }]);
});

test('disables the model catalog query when installations fail to load', () => {
  mockInstallationsError = true;
  renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  expect(mockModelSelectorListCalls).toEqual([{ organizationId: 'org-1', enabled: false }]);
});

test('disables the model catalog query when there are no installations', () => {
  mockInstallations = [];
  renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  expect(mockModelSelectorListCalls).toEqual([{ organizationId: 'org-1', enabled: false }]);
});

test.each([true, false, undefined])(
  'shows both shared IPs only when GitHub egress is enabled (%s)',
  enabled => {
    mockEgressEnabled = enabled;
    const html = renderToStaticMarkup(
      React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
    );
    const addresses = html.match(/<li[^>]*>\d+\.\d+\.\d+\.\d+<\/li>/g) ?? [];
    expect(addresses).toHaveLength(enabled ? 2 : 0);
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
  }
);

test('uses the lite GitHub App name from the installations response', () => {
  const previousLiteAppName = process.env.NEXT_PUBLIC_GITHUB_LITE_APP_NAME;
  process.env.NEXT_PUBLIC_GITHUB_LITE_APP_NAME = 'FixtureLiteApp';
  try {
    mockGithubAppType = 'lite';
    const html = renderToStaticMarkup(
      React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
    );
    expect(html).toContain('https://github.com/apps/FixtureLiteApp/installations/installation-1');
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
  } finally {
    if (previousLiteAppName === undefined) {
      delete process.env.NEXT_PUBLIC_GITHUB_LITE_APP_NAME;
    } else {
      process.env.NEXT_PUBLIC_GITHUB_LITE_APP_NAME = previousLiteAppName;
    }
  }
});

test('workflow model help remains scoped to GitHub bot usage', () => {
  mockRole = 'workflow';
  mockStatus = 'connected';
  const html = renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  expect(html).toContain('GitHub bot mentions');
  expect(html).toContain('data-model-disabled="false"');
  expect(html).not.toContain('Access unavailable');
  expect(mockModelSelectorListCalls).toEqual([{ organizationId: 'org-1', enabled: true }]);
});

test('agent-only model help points to actual Slack and Cloud Agent model selection', () => {
  mockRole = 'agent_only';
  mockStatus = 'connected';
  const html = renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  expect(html).toContain('assigned Code Review');
  expect(html).toContain('Choose the Slack model in Slack integration settings');
  expect(html).toContain('Cloud Agent model in the session');
  expect(html).not.toContain('github-model-selector');
  expect(html).not.toContain('GitHub bot mentions');
});

test.each([null, undefined])(
  'unassigned role %s is explicitly unavailable rather than described as agent-only',
  role => {
    mockRole = role;
    mockStatus = 'connected';
    const html = renderToStaticMarkup(
      React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
    );
    expect(html).toContain('Access unavailable');
    expect(html).toContain('needs role reconciliation');
    expect(html).not.toContain('github-model-selector');
    expect(html).not.toContain('GitHub bot mentions');
    expect(html).not.toContain('Slack and Cloud Agent only');
  }
);

test('disconnected agent access is not represented as currently available', () => {
  mockRole = 'agent_only';
  mockStatus = 'disconnected';
  const html = renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  expect(html).not.toContain('Agent access</span>');
  expect(html).toContain('Disconnected from this Kilo organization');
  expect(html).toContain('access is unavailable until fresh verification');
  expect(html).not.toContain('github-model-selector');
});

test.each([
  ['claimed_by_other_owner', 'installation_already_claimed'],
  ['shared_installation_disabled', 'shared_installation_disabled'],
  ['incompatible_workflow', 'incompatible_workflow'],
])('uses canonical installation error copy for %s', (connectionError, canonicalCode) => {
  mockRole = 'workflow';
  mockStatus = 'connected';
  mockSearchParams = new URLSearchParams({ github_connection_error: connectionError });
  const html = renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  const canonicalMessage = getGitHubAppInstallationErrorMessage(canonicalCode);
  expect(canonicalMessage).toBeDefined();
  expect(html).toContain(canonicalMessage!);
});

test('tells a user that organization SSO sign-in is required instead of asking for a retry', () => {
  mockRole = 'workflow';
  mockStatus = 'connected';
  mockSearchParams = new URLSearchParams({ github_connection_error: 'sso_required' });
  const html = renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  expect(html).toContain(
    'This organization requires SSO sign-in. Sign in with SSO, then start the GitHub connection again.'
  );
  expect(html).not.toContain(
    'The GitHub connection could not be completed. Start again or install the App on GitHub.'
  );
});

test('renders preloaded review assignments for every installation without per-installation queries', () => {
  mockStatus = 'connected';
  mockRole = 'workflow';
  mockInstallations = [
    {
      id: 'installation-1',
      installationId: 'installation-1',
      githubInstallationId: 'installation-1',
      accountLogin: 'acme',
      status: 'connected',
      connectionRole: 'workflow',
      modelSlug: null,
      repositorySelection: 'selected',
      repositories: [{ id: 101, name: 'widgets', full_name: 'acme/widgets', private: false }],
      canManageModel: true,
      canDisconnect: true,
      canUninstall: false,
      canManageReviewAssignments: true,
      reviewAssignments: [{ repositoryId: 101, organizationId: 'org-1' }],
    },
    {
      id: 'installation-2',
      installationId: 'installation-2',
      githubInstallationId: 'installation-2',
      accountLogin: 'beta',
      status: 'connected',
      connectionRole: 'workflow',
      modelSlug: null,
      repositorySelection: 'selected',
      repositories: [{ id: 102, name: 'gadgets', full_name: 'acme/gadgets', private: false }],
      canManageModel: true,
      canDisconnect: true,
      canUninstall: false,
      canManageReviewAssignments: true,
      reviewAssignments: [],
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );

  expect(html).toContain('acme/widgets');
  expect(html).toContain('acme/gadgets');
  expect(mockListReviewAssignmentsQueries).toBe(0);
});

test('standalone review assignments still load their own query', () => {
  const html = renderToStaticMarkup(
    React.createElement(ReviewRepositoryAssignments, {
      organizationId: 'org-1',
      integrationId: 'installation-1',
    })
  );

  expect(html).toContain('acme/widgets');
  expect(mockListReviewAssignmentsQueries).toBe(1);
});
