import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

type MutationOptions = { onSuccess?: () => unknown };

const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn((_options?: MutationOptions) => ({
  isPending: false,
  mutateAsync: jest.fn(async () => undefined),
}));
const mockUseQueryClient = jest.fn(() => ({ invalidateQueries: jest.fn() }));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockUseQuery(),
  useMutation: (options: MutationOptions) => mockUseMutation(options),
  useQueryClient: () => mockUseQueryClient(),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      groups: {
        adminPermissionPolicy: {
          pathKey: () => ['list'],
          list: { queryOptions: () => ({ queryKey: ['list'] }), pathKey: () => ['list'] },
          create: { mutationOptions: (options: unknown) => options },
          update: { mutationOptions: (options: unknown) => options },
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
  mockUseMutation.mockReset();
  mockUseMutation.mockImplementation(() => ({
    isPending: false,
    mutateAsync: jest.fn(async () => undefined),
  }));
  mockUseQueryClient.mockReturnValue({ invalidateQueries: jest.fn() });
});

describe('NamedPolicyEditorPanel invalid policy message', () => {
  const renderPanel = () =>
    renderToStaticMarkup(
      createElement(NamedPolicyEditorPanel, {
        organizationId: 'organization-id',
        policyId: 'policy-id',
        defaultKind: 'agent_permissions',
        onClose: jest.fn(),
      })
    );
  const list = (policy: Record<string, unknown>) => ({
    data: {
      activeSchemaVersion: 2,
      organizationLocksEnabled: false,
      writesEnabled: true,
      policies: [policy],
    },
  });

  it('does not say an invalid active-schema document is incompatible with the active schema', () => {
    mockUseQuery.mockReturnValue(list({ id: 'policy-id', schema_version: 2, compatible: false }));
    const html = renderPanel();
    expect(html).toContain(
      'This schema 2 policy cannot be edited because its document is invalid.'
    );
    expect(html).not.toContain('cannot be edited while schema 2 is active');
  });

  it('keeps the schema mismatch message for inactive schema records', () => {
    mockUseQuery.mockReturnValue(list({ id: 'policy-id', schema_version: 1, compatible: false }));
    const html = renderPanel();
    expect(html).toContain('This schema 1 policy cannot be edited while schema 2 is active.');
  });
});

describe('NamedPolicyEditorPanel save invalidation', () => {
  it('fires list invalidation asynchronously so create and update saves do not block on it', () => {
    const invalidateQueries = jest.fn((_options?: unknown) => new Promise<void>(() => {}));
    mockUseQueryClient.mockReturnValue({ invalidateQueries });
    mockUseQuery.mockReturnValue({
      data: {
        activeSchemaVersion: 2,
        organizationLocksEnabled: false,
        writesEnabled: true,
        policies: [
          {
            id: 'policy-id',
            kind: 'client_configuration',
            name: 'Client configuration',
            schema_version: 2,
            compatible: true,
            document: {},
            restrict_to_organization: false,
          },
        ],
      },
    });
    renderToStaticMarkup(
      createElement(NamedPolicyEditorPanel, {
        organizationId: 'organization-id',
        policyId: 'policy-id',
        defaultKind: 'agent_permissions',
        onClose: jest.fn(),
      })
    );

    expect(mockUseMutation).toHaveBeenCalledTimes(2);
    for (const [options] of mockUseMutation.mock.calls as [MutationOptions][]) {
      expect(options.onSuccess?.()).toBeUndefined();
    }
    expect(invalidateQueries).toHaveBeenCalledTimes(2);
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['list'] });
  });
});
