import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DefaultModelDialog as DefaultModelDialogComponent } from './DefaultModelDialog';

const mockUseModelSelectorList = jest.fn();
let DefaultModelDialog: typeof DefaultModelDialogComponent;

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (...args: unknown[]) => mockUseModelSelectorList(...args),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useConfigureOrganizationDefaultBehavior: () => ({
    isPending: false,
    mutateAsync: jest.fn(),
  }),
}));

jest.mock('posthog-js/react', () => ({
  useFeatureFlagEnabled: () => false,
}));

jest.mock('../LockableContainer', () => ({
  LockableContainer: ({ children }: { children: ReactNode }) => children,
}));

jest.mock('@/components/ui/dialog', () => {
  const renderChildren = ({ children }: { children: ReactNode }) => children;
  return {
    Dialog: renderChildren,
    DialogContent: renderChildren,
    DialogDescription: 'p',
    DialogFooter: renderChildren,
    DialogHeader: renderChildren,
    DialogTitle: 'h2',
  };
});

const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ DefaultModelDialog } = await import('./DefaultModelDialog'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

jest.mock('@/components/ui/select', () => {
  const renderChildren = ({ children }: { children: ReactNode }) => children;
  return {
    Select: renderChildren,
    SelectContent: renderChildren,
    SelectItem: ({ value, children }: { value: string; children: ReactNode }) =>
      createElement('div', { 'data-select-item': value }, children),
    SelectTrigger: renderChildren,
    SelectValue: ({ placeholder }: { placeholder?: string }) =>
      createElement('span', null, placeholder),
  };
});

const cachedCatalog = {
  data: {
    data: [
      { id: 'kilo-auto/balanced', name: 'Balanced' },
      { id: 'kilo-auto/frontier', name: 'Frontier' },
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', isCustomLlm: false },
    ],
  },
  isLoading: false,
};

const baseProps = {
  onOpenChange: jest.fn(),
  organizationId: 'org-1',
  organizationSettings: {},
  currentDefaultModel: undefined,
  organizationPlan: 'teams' as const,
};

it('does not fetch the catalog or derive options while closed', () => {
  mockUseModelSelectorList.mockReset();
  mockUseModelSelectorList.mockReturnValue(cachedCatalog);

  const html = renderToStaticMarkup(
    createElement(DefaultModelDialog, { ...baseProps, open: false })
  );

  expect(mockUseModelSelectorList).toHaveBeenCalledWith('org-1', false, 'member', {
    staleTime: 15 * 60 * 1000,
    gcTime: 15 * 60 * 1000,
  });
  expect(html).not.toContain('anthropic/claude-sonnet-4');
  expect(html).not.toContain('kilo-auto/balanced');
});

it('fetches the catalog and renders options when open', () => {
  mockUseModelSelectorList.mockReset();
  mockUseModelSelectorList.mockReturnValue(cachedCatalog);

  const html = renderToStaticMarkup(
    createElement(DefaultModelDialog, { ...baseProps, open: true })
  );

  expect(mockUseModelSelectorList).toHaveBeenCalledWith('org-1', true, 'member', {
    staleTime: 15 * 60 * 1000,
    gcTime: 15 * 60 * 1000,
  });
  expect(html).toContain('anthropic/claude-sonnet-4');
  expect(html).toContain('kilo-auto/balanced');
});
