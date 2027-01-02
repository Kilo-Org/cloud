import React from 'react';
import type * as ReactModule from 'react';
import { act, createElement } from 'react';
import { createRequire } from 'node:module';
import type { Root } from 'react-dom/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { OrganizationAutoTopUpToggle } from './OrganizationAutoTopUpToggle';

jest.mock('@tanstack/react-query', () => ({
  useMutation: jest.fn(),
  useQuery: jest.fn(),
  useQueryClient: jest.fn(() => ({ invalidateQueries: jest.fn() })),
}));
jest.mock('@/lib/trpc/utils', () => {
  const mutationOptions = (name: string) =>
    jest.fn((options: unknown) => ({ ...(options as object), __mutation: name }));
  const trpc = {
    organizations: {
      autoTopUp: {
        getConfig: {
          queryOptions: jest.fn((input: unknown) => ({ type: 'orgAutoTopUp', input })),
          queryKey: jest.fn((input: unknown) => ['orgAutoTopUp', input]),
        },
        toggle: { mutationOptions: mutationOptions('toggle') },
        changePaymentMethod: { mutationOptions: mutationOptions('changePaymentMethod') },
        updateAmount: { mutationOptions: mutationOptions('updateAmount') },
        updateThreshold: { mutationOptions: mutationOptions('updateThreshold') },
      },
    },
  };
  return { useTRPC: () => trpc };
});
jest.mock('@/components/organizations/OrganizationAutoTopUpConfigureDialog', () => ({
  OrganizationAutoTopUpConfigureDialog: () => null,
}));
jest.mock('@/components/payment/CreditExpiryNotice', () => ({
  CreditExpiryNotice: () => null,
}));
jest.mock('@/components/ui/select', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  return {
    Select: ({
      value,
      onValueChange,
      disabled,
      children,
    }: {
      value?: string;
      onValueChange?: (value: string) => void;
      disabled?: boolean;
      children?: React.ReactNode;
    }) =>
      React.createElement(
        'div',
        {
          'data-select': '',
          'data-value': value,
          'data-disabled': String(Boolean(disabled)),
          ref: (node: Element | null) => {
            if (node) Object.assign(node, { onValueChange });
          },
        },
        children
      ),
    SelectContent: ({ children }: { children?: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) =>
      React.createElement('option', { value }, children),
    SelectTrigger: ({
      children,
      ...props
    }: {
      children?: React.ReactNode;
      [key: string]: unknown;
    }) => React.createElement('button', { type: 'button', role: 'combobox', ...props }, children),
    SelectValue: () => null,
  };
});
jest.mock('@/components/ui/switch', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  return {
    Switch: ({
      checked,
      onCheckedChange,
      disabled,
    }: {
      checked?: boolean;
      onCheckedChange?: (checked: boolean) => void;
      disabled?: boolean;
    }) =>
      React.createElement('button', {
        type: 'button',
        role: 'switch',
        'data-switch': '',
        'data-checked': String(Boolean(checked)),
        disabled,
        onClick: () => onCheckedChange?.(!checked),
      }),
  };
});
jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

Object.assign(globalThis, { React });

const mockUseQuery = jest.mocked(useQuery);
const mockUseMutation = jest.mocked(useMutation);
const mockUseQueryClient = jest.mocked(useQueryClient);

let configQuery: Record<string, unknown> = {
  data: { enabled: true, amountCents: 50000, thresholdCents: 2000, paymentMethod: null },
  isLoading: false,
  isError: false,
  refetch: jest.fn(),
};
let mutationMutates: Record<string, jest.Mock> = {};

function setConfigQuery(data: Record<string, unknown> | undefined) {
  configQuery = {
    data,
    isLoading: data === undefined,
    isError: false,
    refetch: jest.fn(),
  };
}

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    window,
    container,
    cleanup: () => {
      for (const [name, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

async function click(dom: ReturnType<typeof installDom>, element: Element) {
  await act(async () => {
    element.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    await Promise.resolve();
  });
}

describe('OrganizationAutoTopUpToggle', () => {
  beforeEach(() => {
    mutationMutates = {};
    setConfigQuery({
      enabled: true,
      amountCents: 50000,
      thresholdCents: 2000,
      paymentMethod: null,
    });
    mockUseQuery.mockImplementation(() => configQuery as unknown as UseQueryResult);
    mockUseMutation.mockImplementation(options => {
      const mutate = jest.fn();
      const name = (options as { __mutation?: string }).__mutation;
      if (name) mutationMutates[name] = mutate;
      return { isPending: false, mutate } as unknown as ReturnType<typeof useMutation>;
    });
    mockUseQueryClient.mockReturnValue({
      invalidateQueries: jest.fn(),
    } as unknown as ReturnType<typeof useQueryClient>);
  });

  async function render(container: HTMLElement) {
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(OrganizationAutoTopUpToggle, { organizationId: 'org_1' }));
      await Promise.resolve();
    });
    return root;
  }

  it('disables auto top-up with the latest server amount after rerender', async () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      root = await render(dom.container);

      setConfigQuery({
        enabled: true,
        amountCents: 100000,
        thresholdCents: 2000,
        paymentMethod: null,
      });
      await act(async () => {
        root?.render(createElement(OrganizationAutoTopUpToggle, { organizationId: 'org_1' }));
        await Promise.resolve();
      });

      const toggle = dom.container.querySelector('button[data-switch]');
      if (!toggle) throw new Error('Missing toggle');
      await click(dom, toggle);
      expect(mutationMutates.toggle).toHaveBeenCalledWith({
        organizationId: 'org_1',
        currentEnabled: true,
        amountCents: 100000,
      });
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('falls back to the default amount when enabled config omits amountCents', async () => {
    setConfigQuery({ enabled: true, thresholdCents: 2000, paymentMethod: null });
    const dom = installDom();
    let root: Root | undefined;
    try {
      root = await render(dom.container);

      const toggle = dom.container.querySelector('button[data-switch]');
      if (!toggle) throw new Error('Missing toggle');
      await click(dom, toggle);
      expect(mutationMutates.toggle).toHaveBeenCalledWith({
        organizationId: 'org_1',
        currentEnabled: true,
        amountCents: 50000,
      });
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
