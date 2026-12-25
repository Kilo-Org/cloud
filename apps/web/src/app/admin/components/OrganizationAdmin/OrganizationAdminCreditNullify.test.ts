/**
 * Interactive test for credit nullification. The handler is only reachable through a button
 * click, so static markup cannot exercise it. Install the linkedom DOM before loading React DOM.
 */
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type * as CreditNullifyModule from './OrganizationAdminCreditNullify';
import type { createRoot as CreateRoot } from 'react-dom/client';

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
jest.mock('sonner', () => ({
  toast: { success: mockToastSuccess, error: mockToastError },
}));

const mockMutateAsync = jest.fn<
  (input: { organizationId: string; description?: string }) => Promise<{
    message: string;
    amount_usd_nullified: number;
  }>
>();
jest.mock('@/app/admin/api/organizations/hooks', () => ({
  useNullifyOrganizationCredits: () => ({ mutateAsync: mockMutateAsync, isPending: false }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({
    data: { total_microdollars_acquired: 10_000_000, microdollars_used: 2_000_000 },
  }),
}));
jest.mock('@/app/admin/useAdminCreditManagementPermission', () => ({
  useAdminCreditManagementPermission: () => ({ canManageCredits: true }),
}));
jest.mock('@/app/admin/components/CreditManagementAccessOverlay', () => ({
  CreditManagementAccessOverlay: () => null,
}));
jest.mock('lucide-react', () => ({ Ban: () => null }));

const mockContainer = ({ children }: { children?: React.ReactNode }) =>
  createElement('div', null, children);
const mockButton = ({
  children,
  onClick,
  disabled,
}: {
  children?: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
}) => createElement('button', { onClick, disabled }, children);

jest.mock('@/components/ui/dialog', () => ({
  Dialog: mockContainer,
  DialogContent: mockContainer,
  DialogDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('p', { 'data-testid': 'dialog-description' }, children),
  DialogFooter: mockContainer,
  DialogHeader: mockContainer,
  DialogTitle: mockContainer,
  DialogTrigger: mockContainer,
}));
jest.mock('@/components/ui/button', () => ({ Button: mockButton }));
jest.mock('@/components/ui/input', () => ({ Input: () => createElement('input') }));
jest.mock('@/components/ui/label', () => ({ Label: mockContainer }));
jest.mock('@/components/ui/card', () => ({
  Card: mockContainer,
  CardContent: mockContainer,
  CardDescription: mockContainer,
  CardHeader: mockContainer,
  CardTitle: mockContainer,
}));

let OrganizationAdminCreditNullify: typeof CreditNullifyModule.OrganizationAdminCreditNullify;
let createRoot: typeof CreateRoot;

beforeAll(async () => {
  ({ OrganizationAdminCreditNullify } = await import('./OrganizationAdminCreditNullify'));
  ({ createRoot } = await import('react-dom/client'));
});

beforeEach(() => {
  mockToastSuccess.mockClear();
  mockToastError.mockClear();
  mockMutateAsync.mockReset();
  dom.container.innerHTML = '';
});

describe('OrganizationAdminCreditNullify', () => {
  it('reports the server-nullified amount instead of the cached client balance', async () => {
    mockMutateAsync.mockResolvedValue({ message: 'Nullified', amount_usd_nullified: 5.5 });
    const root = createRoot(dom.container);
    try {
      await act(async () => {
        root.render(createElement(OrganizationAdminCreditNullify, { organizationId: 'org-1' }));
      });

      const description = dom.container.querySelector('[data-testid="dialog-description"]');
      expect(description?.textContent).toContain('all remaining credits');
      expect(description?.textContent).toContain('$8.00');

      const confirmButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
        button.textContent?.includes('Confirm Nullification')
      );
      if (!confirmButton) throw new Error('Missing confirm button');

      await act(async () => {
        confirmButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      });

      expect(mockMutateAsync).toHaveBeenCalledWith({
        organizationId: 'org-1',
        description: undefined,
      });
      expect(mockToastSuccess).toHaveBeenCalledWith('Successfully nullified $5.50 credits');
    } finally {
      act(() => root.unmount());
    }
  });
});
