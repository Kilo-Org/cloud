import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

type QueryOptions = { __name?: string };
const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn(() => ({ isPending: false, mutateAsync: jest.fn() }));
const mockUseQueryClient = jest.fn(() => ({ invalidateQueries: jest.fn() }));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptions) => mockUseQuery(options),
  useMutation: () => mockUseMutation(),
  useQueryClient: () => mockUseQueryClient(),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      groups: {
        adminPermissionPolicy: {
          list: { queryOptions: () => ({ __name: 'list', queryKey: ['list'] }) },
          get: {
            queryOptions: (input: unknown) => ({
              __name: 'get',
              input,
              queryKey: ['get', input],
            }),
          },
          create: { mutationOptions: () => ({}) },
          update: { mutationOptions: () => ({}) },
          pathKey: () => ['adminPermissionPolicy'],
        },
      },
    },
  }),
}));

import type { NamedPolicyEditorPanel as NamedPolicyEditorPanelComponent } from './NamedPolicyPanels';

let NamedPolicyEditorPanel: typeof NamedPolicyEditorPanelComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', {
    configurable: true,
    writable: true,
    value: { createElement },
  });
  ({ NamedPolicyEditorPanel } = await import('./NamedPolicyPanels'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

beforeEach(() => {
  jest.clearAllMocks();
  mockUseQuery.mockReset();
  mockUseMutation.mockReturnValue({ isPending: false, mutateAsync: jest.fn() });
  mockUseQueryClient.mockReturnValue({ invalidateQueries: jest.fn() });
});

describe('NamedPolicyEditorPanel invalid policy message', () => {
  const renderPanel = (policyId: string | null = 'policy-id') =>
    renderToStaticMarkup(
      createElement(NamedPolicyEditorPanel, {
        organizationId: 'organization-id',
        policyId,
        defaultKind: 'agent_permissions',
        onClose: jest.fn(),
      })
    );
  const get = (policy: Record<string, unknown> | null) => ({
    data: {
      activeSchemaVersion: 2,
      organizationLocksEnabled: false,
      writesEnabled: true,
      policy,
    },
  });

  it('does not say an invalid active-schema document is incompatible with the active schema', () => {
    mockUseQuery.mockReturnValue(get({ id: 'policy-id', schema_version: 2, compatible: false }));
    const html = renderPanel();
    expect(html).toContain(
      'This schema 2 policy cannot be edited because its document is invalid.'
    );
    expect(html).not.toContain('cannot be edited while schema 2 is active');
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
    expect(mockUseQuery.mock.calls[0]?.[0]).toMatchObject({ __name: 'get' });
  });

  it('keeps the schema mismatch message for inactive schema records', () => {
    mockUseQuery.mockReturnValue(get({ id: 'policy-id', schema_version: 1, compatible: false }));
    const html = renderPanel();
    expect(html).toContain('This schema 1 policy cannot be edited while schema 2 is active.');
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
    expect(mockUseQuery.mock.calls[0]?.[0]).toMatchObject({ __name: 'get' });
  });

  it('reports a missing single policy', () => {
    mockUseQuery.mockReturnValue(get(null));
    const html = renderPanel();
    expect(html).toContain('Policy not found.');
  });

  it('fetches only the list when creating a policy', () => {
    mockUseQuery.mockReturnValue({ isError: true });
    const html = renderPanel(null);
    expect(html).toContain('Unable to load policies.');
    expect(mockUseQuery).toHaveBeenCalledTimes(1);
    expect(mockUseQuery.mock.calls[0]?.[0]).toMatchObject({ __name: 'list' });
  });
});
