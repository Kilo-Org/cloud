import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrganizationGitHubInstallations } from './OrganizationGitHubInstallations';

let mockRole: 'workflow' | 'agent_only' | null | undefined = 'workflow';
let mockStatus = 'connected';
let mockEgressEnabled: boolean | undefined;
let mockSearchParams = new URLSearchParams();
let mockGithubInstallationId: string | undefined;
let mockRepositories: Array<{
  id: number;
  name: string;
  full_name: string;
  private: boolean;
}> = [];
let mockReviewRepositoryAssignments: Array<{ repositoryId: number; organizationId: string }> = [];
let mockReviewAssignmentOrganizations: Array<{
  id: string;
  name: string;
  isInstallationOwner: boolean;
}> = [];
let mockQueryFixtures: string[] = [];
const previousReact = Reflect.get(globalThis, 'React');
beforeAll(() => Object.assign(globalThis, { React }));
afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

jest.mock('next/navigation', () => ({ useSearchParams: () => mockSearchParams }));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({
    data: { name: 'Test org', settings: { github_egress_enabled: mockEgressEnabled } },
  }),
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => ({ data: { data: [] }, isLoading: false }),
}));
jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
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
        'listReviewRepositoryAssignments',
        'assignReviewRepository',
        'unassignReviewRepository',
        'getConnectionAttempt',
        'refreshInstallation',
        'updateModel',
        'uninstallApp',
        'disconnectConnection',
        'cancelPendingInstallation',
        'mintInstallState',
        'beginConnection',
        'selectConnectionInstallation',
      ].map(name => [
        name,
        {
          queryOptions: () => ({ fixture: name }),
          queryKey: (input?: unknown) => [name, input],
          mutationOptions: () => ({}),
        },
      ])
    ),
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: ({ fixture }: { fixture: string }) => {
    mockQueryFixtures.push(fixture);
    return {
      isLoading: false,
      data:
        fixture === 'listOrganizationInstallations'
          ? {
              connectionManagementEnabled: true,
              canManageConnections: true,
              canInstallAdditional: false,
              reviewAssignmentOrganizations: mockReviewAssignmentOrganizations,
              installations: [
                {
                  id: 'installation-1',
                  accountLogin: 'acme',
                  status: mockStatus,
                  connectionRole: mockRole,
                  modelSlug: null,
                  repositorySelection: 'all',
                  repositories: mockRepositories,
                  githubInstallationId: mockGithubInstallationId,
                  reviewRepositoryAssignments: mockReviewRepositoryAssignments,
                  canManageModel: true,
                  canManageReviewAssignments: true,
                  canDisconnect: true,
                  canUninstall: false,
                },
              ],
            }
          : undefined,
    };
  },
  useMutation: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

beforeEach(() => {
  mockSearchParams = new URLSearchParams();
  mockGithubInstallationId = undefined;
  mockRepositories = [];
  mockReviewRepositoryAssignments = [];
  mockReviewAssignmentOrganizations = [];
  mockQueryFixtures = [];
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
  }
);

test('workflow model help remains scoped to GitHub bot usage', () => {
  mockRole = 'workflow';
  mockStatus = 'connected';
  const html = renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  expect(html).toContain('GitHub bot mentions');
  expect(html).toContain('data-model-disabled="false"');
  expect(html).not.toContain('Access unavailable');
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

test('renders batched review repository assignments without a per-installation query', () => {
  mockRole = 'workflow';
  mockStatus = 'connected';
  mockGithubInstallationId = 'canonical-installation-1';
  mockRepositories = [{ id: 123, name: 'widgets', full_name: 'acme/widgets', private: true }];
  mockReviewAssignmentOrganizations = [
    { id: 'org-1', name: 'Holder', isInstallationOwner: true },
    { id: 'org-2', name: 'Sibling', isInstallationOwner: false },
  ];
  mockReviewRepositoryAssignments = [{ repositoryId: 123, organizationId: 'org-2' }];

  const html = renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );

  expect(html).toContain('Code review repository assignment');
  expect(html).toContain('acme/widgets');
  expect(html).toContain('Unassigned repositories are reviewed for Holder.');
  expect(mockQueryFixtures).toContain('listOrganizationInstallations');
  expect(mockQueryFixtures).not.toContain('listReviewRepositoryAssignments');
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
