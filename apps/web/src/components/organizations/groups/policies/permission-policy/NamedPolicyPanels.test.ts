import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';

const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn(() => ({ isPending: false, mutateAsync: jest.fn() }));
const mockUseQueryClient = jest.fn(() => ({ invalidateQueries: jest.fn() }));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockUseQuery(),
  useMutation: () => mockUseMutation(),
  useQueryClient: () => mockUseQueryClient(),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      groups: {
        adminPermissionPolicy: {
          list: { queryOptions: () => ({ queryKey: ['list'] }), pathKey: () => ['list'] },
          create: { mutationOptions: () => ({}) },
          update: { mutationOptions: () => ({}) },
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
