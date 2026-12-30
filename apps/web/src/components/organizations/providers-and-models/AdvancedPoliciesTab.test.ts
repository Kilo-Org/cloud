import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AdvancedPoliciesTab as AdvancedPoliciesTabComponent } from './AdvancedPoliciesTab';

const mockInvalidateQueries = jest.fn();
const mockMutationOptions: Array<Record<string, unknown>> = [];
let AdvancedPoliciesTab: typeof AdvancedPoliciesTabComponent;

jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: Record<string, unknown>) => {
    mockMutationOptions.push(options);
    return { mutate: jest.fn(), isPending: false };
  },
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      getSummary: { queryKey: () => ['organization-summary', 'org-1'] },
      getPaymentSummary: { queryKey: () => ['organization-payment-summary', 'org-1'] },
      settings: {
        getGatewaySettings: { queryKey: () => ['gateway-settings'] },
        listAvailableModels: { pathKey: () => ['available-models'] },
        getProvidersAndModelsSummary: { pathKey: () => ['providers-and-models-summary'] },
        updateGatewaySettings: {
          mutationOptions: (options: Record<string, unknown>) => ({
            kind: 'updateGatewaySettings',
            ...options,
          }),
        },
        updateNewModelsPolicy: {
          mutationOptions: (options: Record<string, unknown>) => ({
            kind: 'updateNewModelsPolicy',
            ...options,
          }),
        },
      },
      withMembers: { queryKey: () => ['members'] },
    },
    models: {
      selectorList: { pathKey: () => ['model-selector-list'] },
    },
  }),
}));

jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: () => false,
}));

jest.mock('@/components/organizations/OrganizationDataCollectionCard', () => ({
  DataCollectionSelect: () => null,
}));

jest.mock('@kilocode/db/schema-types', () => ({
  OrganizationDataRegionSchema: { options: ['us'], parse: (value: string) => value },
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/gateway-config', () => ({
  ORGANIZATION_DATA_REGION_NAMES: { us: 'United States' },
}));

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

jest.mock('@/components/ui/card', () => {
  const renderChildren = ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children);
  return {
    Card: renderChildren,
    CardContent: renderChildren,
    CardDescription: renderChildren,
    CardHeader: renderChildren,
    CardTitle: renderChildren,
  };
});

jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: { children?: ReactNode }) => createElement('label', null, children),
}));

jest.mock('@/components/ui/switch', () => ({ Switch: () => null }));

jest.mock('@/components/ui/select', () => {
  const renderChildren = ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children);
  return {
    Select: renderChildren,
    SelectContent: renderChildren,
    SelectItem: renderChildren,
    SelectTrigger: renderChildren,
    SelectValue: () => null,
  };
});

const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ AdvancedPoliciesTab } = await import('./AdvancedPoliciesTab'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

beforeEach(() => {
  mockInvalidateQueries.mockReset();
  mockMutationOptions.length = 0;
});

function renderTab() {
  renderToStaticMarkup(
    createElement(AdvancedPoliciesTab, {
      organizationId: 'org-1',
      canEdit: true,
      settings: {
        data_region: null,
        disable_openrouter: false,
        disable_new_models: false,
      } as never,
      dataCollection: 'allow' as never,
    })
  );
}

describe('AdvancedPoliciesTab', () => {
  it('invalidates the model lists and summary after saving gateway settings', async () => {
    renderTab();
    const mutation = mockMutationOptions.find(option => option.kind === 'updateGatewaySettings');
    expect(mutation).toBeDefined();
    if (!mutation) throw new Error('expected updateGatewaySettings mutation');

    await (mutation.onSuccess as () => Promise<void>)();

    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['gateway-settings'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['available-models'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['providers-and-models-summary'],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['model-selector-list'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organization-summary', 'org-1'],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organization-payment-summary', 'org-1'],
    });
  });

  it('invalidates the model lists and summary after saving the new models policy', async () => {
    renderTab();
    const mutation = mockMutationOptions.find(option => option.kind === 'updateNewModelsPolicy');
    expect(mutation).toBeDefined();
    if (!mutation) throw new Error('expected updateNewModelsPolicy mutation');

    await (mutation.onSuccess as () => Promise<void>)();

    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['members'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organization-defaults', 'org-1'],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['available-models'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['providers-and-models-summary'],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['model-selector-list'] });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organization-summary', 'org-1'],
    });
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organization-payment-summary', 'org-1'],
    });
  });
});
