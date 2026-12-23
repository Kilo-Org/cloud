import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrganizationGitHubInstallations } from './OrganizationGitHubInstallations';

type MockInstallation = {
  id: string;
  accountLogin: string | null;
  status: string;
  connectionRole: 'workflow' | 'agent_only' | null | undefined;
  modelSlug: string | null;
  repositorySelection: string;
  repositories: Array<{ id: number; name: string; full_name: string; private: boolean }>;
  canManageModel: boolean;
  canDisconnect: boolean;
  canUninstall: boolean;
  githubInstallationId?: string | null;
  canManageReviewAssignments?: boolean;
};

let mockRole: 'workflow' | 'agent_only' | null | undefined = 'workflow';
let mockStatus = 'connected';
let mockEgressEnabled: boolean | undefined;
let mockInstallations: MockInstallation[] | null = null;
let mockReviewAssignmentsData: unknown = null;
const mockQueryCalls: Array<{ fixture: string; enabled?: boolean; input?: unknown }> = [];
const previousReact = Reflect.get(globalThis, 'React');
beforeEach(() => {
  mockInstallations = null;
  mockReviewAssignmentsData = null;
  mockQueryCalls.length = 0;
});
beforeAll(() => Object.assign(globalThis, { React }));
afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

jest.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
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
        'listOrganizationReviewRepositoryAssignments',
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
          queryOptions: (input?: unknown) => ({ fixture: name, input }),
          queryKey: (input?: unknown) => [name, input],
          mutationOptions: () => ({}),
        },
      ])
    ),
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { fixture: string; enabled?: boolean; input?: unknown }) => {
    mockQueryCalls.push({
      fixture: options.fixture,
      enabled: options.enabled,
      input: options.input,
    });
    if (options.fixture === 'listOrganizationInstallations') {
      return {
        isLoading: false,
        isError: false,
        data: {
          connectionManagementEnabled: true,
          canManageConnections: true,
          canInstallAdditional: false,
          installations: mockInstallations ?? [
            {
              id: 'installation-1',
              accountLogin: 'acme',
              status: mockStatus,
              connectionRole: mockRole,
              modelSlug: null,
              repositorySelection: 'all',
              repositories: [],
              canManageModel: true,
              canDisconnect: true,
              canUninstall: false,
              githubInstallationId: 'gh-installation-1',
              canManageReviewAssignments: true,
            },
          ],
        },
      };
    }
    if (options.fixture === 'listOrganizationReviewRepositoryAssignments') {
      return {
        isLoading: false,
        isError: false,
        data: mockReviewAssignmentsData,
      };
    }
    return {
      isLoading: false,
      isError: false,
      data: undefined,
    };
  },
  useMutation: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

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

function reviewInstallation(
  id: string,
  githubInstallationId: string,
  overrides: Partial<MockInstallation> = {}
): MockInstallation {
  return {
    id,
    accountLogin: id,
    status: 'connected',
    connectionRole: 'workflow',
    modelSlug: null,
    repositorySelection: 'selected',
    repositories: [],
    canManageModel: true,
    canDisconnect: true,
    canUninstall: false,
    githubInstallationId,
    canManageReviewAssignments: true,
    ...overrides,
  };
}

test('batches review repository assignments into one query for multiple installations', () => {
  mockInstallations = [
    reviewInstallation('installation-1', 'gh-installation-1'),
    reviewInstallation('installation-2', 'gh-installation-2'),
  ];
  mockReviewAssignmentsData = {
    installations: [
      {
        integrationId: 'installation-1',
        installationId: 'gh-installation-1',
        holderOrganizationId: 'org-1',
        organizations: [
          { id: 'org-1', name: 'Test org', isInstallationOwner: true },
          { id: 'org-child', name: 'Child org', isInstallationOwner: false },
        ],
        repositories: [{ id: 11, name: 'alpha', fullName: 'acme/alpha', private: false }],
        assignments: [{ repositoryId: 11, organizationId: 'org-child' }],
      },
      {
        integrationId: 'installation-2',
        installationId: 'gh-installation-2',
        holderOrganizationId: 'org-1',
        organizations: [{ id: 'org-1', name: 'Test org', isInstallationOwner: true }],
        repositories: [{ id: 22, name: 'beta', fullName: 'acme/beta', private: true }],
        assignments: [],
      },
    ],
  };

  const html = renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  const reviewQueries = mockQueryCalls.filter(
    call => call.fixture === 'listOrganizationReviewRepositoryAssignments'
  );
  expect(reviewQueries).toHaveLength(1);
  expect(reviewQueries[0]).toMatchObject({
    enabled: true,
    input: { organizationId: 'org-1' },
  });
  expect(html).toContain('acme/alpha');
  expect(html).toContain('acme/beta');
  expect(html).toContain('Code review organization for acme/alpha');
  expect(html).toContain('Code review organization for acme/beta');
  expect(html.match(/Code review repository assignment/g) ?? []).toHaveLength(2);
});

test('disables the batched review assignment query when no installation is eligible', () => {
  mockInstallations = [
    reviewInstallation('installation-1', 'gh-installation-1', {
      canManageReviewAssignments: false,
    }),
    reviewInstallation('installation-2', 'gh-installation-2', { connectionRole: 'agent_only' }),
  ];

  const html = renderToStaticMarkup(
    React.createElement(OrganizationGitHubInstallations, { organizationId: 'org-1' })
  );
  const reviewQueries = mockQueryCalls.filter(
    call => call.fixture === 'listOrganizationReviewRepositoryAssignments'
  );
  expect(reviewQueries).toHaveLength(1);
  expect(reviewQueries[0].enabled).toBe(false);
  expect(html).not.toContain('Code review repository assignment');
});
