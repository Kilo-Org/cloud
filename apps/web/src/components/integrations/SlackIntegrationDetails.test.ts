import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SlackIntegrationDetailsModule from './SlackIntegrationDetails';

globalThis.React = React;

let mockInstallationData: unknown;
const mockModelSelectorCalls: Array<{ organizationId?: string; enabled?: boolean }> = [];

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    slack: {
      getInstallation: { queryOptions: () => ({}), queryKey: () => [] },
      uninstallApp: { mutationOptions: () => ({}) },
      testConnection: { mutationOptions: () => ({}) },
      updateModel: { mutationOptions: () => ({}) },
      devRemoveDbRowOnly: { mutationOptions: () => ({}) },
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mockInstallationData, isLoading: false, refetch: jest.fn() }),
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (organizationId: string | undefined, enabled?: boolean) => {
    mockModelSelectorCalls.push({ organizationId, enabled });
    return { data: { data: [] }, isLoading: false };
  },
}));
jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: () => React.createElement('div', null, 'model-picker'),
}));
jest.mock('@/components/ui/button', () => ({
  Button: (props: { children?: React.ReactNode }) =>
    React.createElement('button', null, props.children),
}));

let SlackIntegrationDetails: typeof SlackIntegrationDetailsModule.SlackIntegrationDetails;

beforeAll(() => {
  const actual = jest.requireActual<typeof SlackIntegrationDetailsModule>(
    './SlackIntegrationDetails'
  );
  SlackIntegrationDetails = actual.SlackIntegrationDetails;
});

const activeInstallation = {
  installed: true,
  installation: {
    organizationId: 'synthetic-slack-workspace',
    teamName: 'Synthetic Workspace',
    status: 'active',
    suspendedAt: null,
    suspendedBy: null,
    scopes: ['chat:write'],
    missingScopes: [],
    installedAt: '2026-01-01T00:00:00.000Z',
    modelSlug: 'synthetic/model',
  },
};

const suspendedInstallation = {
  ...activeInstallation,
  installed: false,
  installation: { ...activeInstallation.installation, status: 'suspended' },
};

const notConnectedInstallation = { installed: false, installation: null };

function renderCard(props: React.ComponentProps<typeof SlackIntegrationDetails>) {
  mockModelSelectorCalls.length = 0;
  return renderToStaticMarkup(React.createElement(SlackIntegrationDetails, props));
}

describe('SlackIntegrationDetails model catalog query gating', () => {
  test('enables the catalog when an installation renders the model picker', () => {
    mockInstallationData = activeInstallation;
    renderCard({ organizationId: 'organization-id' });

    expect(mockModelSelectorCalls).toEqual([{ organizationId: 'organization-id', enabled: true }]);
  });

  test('enables the catalog for a suspended installation that still renders the picker', () => {
    mockInstallationData = suspendedInstallation;
    renderCard({ organizationId: 'organization-id' });

    expect(mockModelSelectorCalls).toEqual([{ organizationId: 'organization-id', enabled: true }]);
  });

  test('skips the catalog while installation status is loading or disconnected', () => {
    mockInstallationData = undefined;
    renderCard({ organizationId: 'organization-id' });
    expect(mockModelSelectorCalls.at(-1)?.enabled).toBe(false);

    mockInstallationData = notConnectedInstallation;
    renderCard({ organizationId: 'organization-id' });
    expect(mockModelSelectorCalls.at(-1)?.enabled).toBe(false);
  });
});
