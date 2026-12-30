import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as DiscordIntegrationDetailsModule from './DiscordIntegrationDetails';

globalThis.React = React;

let mockInstallationData: unknown;
let mockInstallationLoading = false;
const mockSelectorCalls: Array<{
  organizationId: string | undefined;
  enabled: boolean | undefined;
  audience: string | undefined;
}> = [];
const mockComboboxProps: Array<{ models: Array<{ id: string }>; value?: string }> = [];

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    discord: {
      getInstallation: { queryOptions: () => ({}), queryKey: () => [] },
      uninstallApp: { mutationOptions: () => ({}) },
      testConnection: { mutationOptions: () => ({}) },
      updateModel: { mutationOptions: () => ({}) },
      devRemoveDbRowOnly: { mutationOptions: () => ({}) },
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: mockInstallationData,
    isLoading: mockInstallationLoading,
    refetch: jest.fn(),
  }),
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (
    organizationId: string | undefined,
    enabled?: boolean,
    audience?: string
  ) => {
    mockSelectorCalls.push({ organizationId, enabled, audience });
    // Mirrors the real hook: disabled queries return no catalog data.
    return {
      data: enabled ? { data: [{ id: 'synthetic/model', name: 'Synthetic Model' }] } : undefined,
      isLoading: false,
    };
  },
}));
jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: (props: { models: Array<{ id: string }>; value?: string }) => {
    mockComboboxProps.push(props);
    return jest.requireActual<typeof React>('react').createElement('div', null, 'model-picker');
  },
}));
jest.mock('@/components/ui/button', () => ({
  Button: (props: { children?: React.ReactNode }) =>
    jest.requireActual<typeof React>('react').createElement('button', null, props.children),
}));
jest.mock('@/components/ui/card', () => ({
  Card: (props: { children?: React.ReactNode }) =>
    jest.requireActual<typeof React>('react').createElement('div', null, props.children),
  CardContent: (props: { children?: React.ReactNode }) =>
    jest.requireActual<typeof React>('react').createElement('div', null, props.children),
  CardHeader: (props: { children?: React.ReactNode }) =>
    jest.requireActual<typeof React>('react').createElement('div', null, props.children),
  CardTitle: (props: { children?: React.ReactNode }) =>
    jest.requireActual<typeof React>('react').createElement('div', null, props.children),
  CardDescription: (props: { children?: React.ReactNode }) =>
    jest.requireActual<typeof React>('react').createElement('div', null, props.children),
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: (props: { children?: React.ReactNode }) =>
    jest.requireActual<typeof React>('react').createElement('span', null, props.children),
}));
jest.mock('@/components/ui/alert', () => ({
  Alert: (props: { children?: React.ReactNode }) =>
    jest.requireActual<typeof React>('react').createElement('div', null, props.children),
  AlertDescription: (props: { children?: React.ReactNode }) =>
    jest.requireActual<typeof React>('react').createElement('div', null, props.children),
}));

let DiscordIntegrationDetails: typeof DiscordIntegrationDetailsModule.DiscordIntegrationDetails;

beforeAll(() => {
  const actual = jest.requireActual<typeof DiscordIntegrationDetailsModule>(
    './DiscordIntegrationDetails'
  );
  DiscordIntegrationDetails = actual.DiscordIntegrationDetails;
});

const activeInstallation = {
  installed: true,
  installation: {
    guildName: 'Synthetic Guild',
    scopes: ['bot'],
    installedAt: '2026-01-01T00:00:00.000Z',
    modelSlug: 'synthetic/model',
  },
};

const inactiveInstallation = {
  installed: false,
  installation: {
    guildName: 'Synthetic Guild',
    scopes: ['bot'],
    installedAt: '2026-01-01T00:00:00.000Z',
    modelSlug: null,
  },
};

const notConnectedInstallation = { installed: false, installation: null };

function renderCard() {
  mockSelectorCalls.length = 0;
  mockComboboxProps.length = 0;
  return renderToStaticMarkup(
    React.createElement(DiscordIntegrationDetails, { organizationId: 'org-1' })
  );
}

describe('DiscordIntegrationDetails model catalog loading', () => {
  beforeEach(() => {
    mockInstallationData = undefined;
    mockInstallationLoading = false;
  });

  test('does not request the catalog while installation status is loading', () => {
    mockInstallationLoading = true;
    renderCard();
    expect(mockSelectorCalls).toHaveLength(1);
    expect(mockSelectorCalls[0]?.enabled).toBe(false);
  });

  test('does not request the catalog when not connected', () => {
    mockInstallationData = notConnectedInstallation;
    renderCard();
    expect(mockSelectorCalls).toHaveLength(1);
    expect(mockSelectorCalls[0]?.enabled).toBe(false);
  });

  test('does not request the catalog for an inactive installation', () => {
    mockInstallationData = inactiveInstallation;
    const markup = renderCard();
    expect(markup).toContain('Disconnect');
    expect(mockSelectorCalls).toHaveLength(1);
    expect(mockSelectorCalls[0]?.enabled).toBe(false);
  });

  test('requests the catalog with the existing audience for an active installation', () => {
    mockInstallationData = activeInstallation;
    renderCard();
    expect(mockSelectorCalls).toHaveLength(1);
    expect(mockSelectorCalls[0]).toEqual({
      organizationId: 'org-1',
      enabled: true,
      audience: 'shared_services',
    });
    expect(mockComboboxProps.at(-1)?.models.map(model => model.id)).toEqual(['synthetic/model']);
  });

  test('derives the selected model synchronously from the installation', () => {
    mockInstallationData = activeInstallation;
    renderCard();
    expect(mockComboboxProps.at(-1)?.value).toBe('synthetic/model');
  });

  test('clears the selected model when the server model is cleared', () => {
    mockInstallationData = activeInstallation;
    renderCard();
    expect(mockComboboxProps.at(-1)?.value).toBe('synthetic/model');

    mockInstallationData = {
      ...activeInstallation,
      installation: { ...activeInstallation.installation, modelSlug: null },
    };
    renderCard();
    expect(mockComboboxProps.at(-1)?.value).toBe('');
  });
});
