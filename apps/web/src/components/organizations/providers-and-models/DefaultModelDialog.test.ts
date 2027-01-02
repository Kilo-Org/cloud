import { createRequire } from 'node:module';
import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import React, { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import type { DefaultModelDialog as DefaultModelDialogComponent } from './DefaultModelDialog';

const mockUseModelSelectorList = jest.fn();
let DefaultModelDialog: typeof DefaultModelDialogComponent;
let mockDialogContentProps:
  | {
      children?: ReactNode;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }
  | undefined;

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
    DialogContent: (props: {
      children?: ReactNode;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }) => {
      mockDialogContentProps = props;
      return props.children;
    },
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

async function mountDialog(open: boolean) {
  const { parseHTML } = createRequire(__filename)('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML(
    '<html><body><button id="opener">Open</button></body></html>'
  );
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  Object.assign(globalThis, globals);
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const opener = document.getElementById('opener') as HTMLElement;
  const rerender = async (nextOpen: boolean) => {
    await act(async () => {
      root.render(createElement(DefaultModelDialog, { ...baseProps, open: nextOpen }));
    });
  };
  await rerender(open);
  return {
    document,
    opener,
    rerender,
    unmount: () => {
      act(() => root.unmount());
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

it('restores focus to the opening element when closed', async () => {
  mockUseModelSelectorList.mockReset();
  mockUseModelSelectorList.mockReturnValue(cachedCatalog);
  const mounted = await mountDialog(false);
  try {
    const focusSpy = jest.fn();
    Object.defineProperty(mounted.opener, 'focus', {
      value: focusSpy,
      configurable: true,
    });
    const activeElement: Element | null = mounted.opener;
    Object.defineProperty(mounted.document, 'activeElement', {
      configurable: true,
      get: () => activeElement,
    });
    await mounted.rerender(true);

    const preventDefault = jest.fn();
    act(() => {
      mockDialogContentProps!.onCloseAutoFocus!({ preventDefault });
    });
    expect(preventDefault).toHaveBeenCalled();
    expect(focusSpy).toHaveBeenCalled();

    focusSpy.mockClear();
    preventDefault.mockClear();
    await mounted.rerender(false);
    await mounted.rerender(true);
    mounted.opener.remove();
    act(() => {
      mockDialogContentProps!.onCloseAutoFocus!({ preventDefault });
    });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(focusSpy).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});

it('does not restore focus when the dialog opened with body focused', async () => {
  mockUseModelSelectorList.mockReset();
  mockUseModelSelectorList.mockReturnValue(cachedCatalog);
  const mounted = await mountDialog(false);
  try {
    const preventDefault = jest.fn();
    Object.defineProperty(mounted.document, 'activeElement', {
      configurable: true,
      get: () => mounted.document.body,
    });
    await mounted.rerender(true);
    act(() => {
      mockDialogContentProps!.onCloseAutoFocus!({ preventDefault });
    });
    expect(preventDefault).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});
