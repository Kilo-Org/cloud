import React from 'react';
import type * as ReactModule from 'react';
import { act, createElement } from 'react';
import { createRequire } from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { AutoTopUpToggle } from './AutoTopUpToggle';

jest.mock('@tanstack/react-query', () => ({
  useMutation: jest.fn(),
  useQuery: jest.fn(),
  useQueryClient: jest.fn(() => ({ invalidateQueries: jest.fn() })),
}));
jest.mock('@/lib/trpc/utils', () => {
  const mutationOptions = (name: string) =>
    jest.fn((options: unknown) => ({ ...(options as object), __mutation: name }));
  const trpc = {
    user: {
      getPaidCreditPolicy: {
        queryOptions: jest.fn((_input: unknown, options: { enabled?: boolean } = {}) => ({
          type: 'policy',
          ...options,
        })),
      },
      getAutoTopUpPaymentMethod: {
        queryOptions: jest.fn(() => ({ type: 'autoTopUp' })),
        queryKey: jest.fn(() => ['autoTopUp']),
      },
      toggleAutoTopUp: { mutationOptions: mutationOptions('toggleAutoTopUp') },
      changeAutoTopUpPaymentMethod: {
        mutationOptions: mutationOptions('changeAutoTopUpPaymentMethod'),
      },
      updateAutoTopUpAmount: { mutationOptions: mutationOptions('updateAutoTopUpAmount') },
      removeAutoTopUpPaymentMethod: {
        mutationOptions: mutationOptions('removeAutoTopUpPaymentMethod'),
      },
    },
  };
  return { useTRPC: () => trpc };
});
jest.mock('@/components/ui/dialog', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  const DialogContext = React.createContext<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  }>({
    open: false,
    onOpenChange: () => {},
  });
  const Container = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children);
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: React.ReactNode;
    }) =>
      React.createElement(
        DialogContext.Provider,
        { value: { open: Boolean(open), onOpenChange: onOpenChange ?? (() => {}) } },
        children
      ),
    DialogContent: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', { 'data-dialog-content': '' }, children),
    DialogTrigger: ({ children }: { children?: React.ReactElement }) => {
      const context = React.useContext(DialogContext);
      return React.cloneElement(children as React.ReactElement<{ onClick?: () => void }>, {
        onClick: () => context.onOpenChange(true),
      });
    },
    DialogDescription: Container,
    DialogFooter: Container,
    DialogHeader: Container,
    DialogTitle: Container,
  };
});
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
      id,
      className,
      'aria-label': ariaLabel,
      'aria-labelledby': ariaLabelledBy,
      children,
    }: {
      id?: string;
      className?: string;
      'aria-label'?: string;
      'aria-labelledby'?: string;
      children?: React.ReactNode;
    }) =>
      React.createElement(
        'button',
        {
          type: 'button',
          role: 'combobox',
          id,
          className,
          'aria-label': ariaLabel,
          'aria-labelledby': ariaLabelledBy,
        },
        children
      ),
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

const defaultPaymentMethod = {
  type: 'card',
  last4: '4242',
  brand: 'visa',
  linkEmail: null,
  stripePaymentMethodId: 'pm_synthetic_123',
};

let autoTopUpQuery: Record<string, unknown> = {
  data: {
    enabled: false,
    amountCents: 2000,
    paymentMethod: defaultPaymentMethod,
  },
  isSuccess: true,
  isError: false,
  refetch: jest.fn(),
};
let mutationMutates: Record<string, jest.Mock> = {};

function setQueries(policy: Record<string, unknown>) {
  mockUseQuery.mockImplementation(options =>
    (options as { type?: string }).type === 'policy'
      ? (policy as unknown as UseQueryResult)
      : (autoTopUpQuery as unknown as UseQueryResult)
  );
}

function policyQuery(
  data: unknown = { creditExpiryPolicy: 'one_year', passExpiryPolicy: 'one_year' }
) {
  return { data, isSuccess: data !== undefined, isError: false, refetch: jest.fn() };
}

function setAutoTopUpQuery(
  data:
    | {
        enabled: boolean;
        amountCents: number;
        paymentMethod?: typeof defaultPaymentMethod;
      }
    | undefined,
  isSuccess = data !== undefined
) {
  autoTopUpQuery = { data, isSuccess, isError: false, refetch: jest.fn() };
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

function findButton(container: HTMLElement, text: string) {
  const button = Array.from(container.querySelectorAll('button')).find(candidate =>
    candidate.textContent?.includes(text)
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  return button;
}

function findSelect(container: HTMLElement) {
  const select = container.querySelector('[data-select]');
  if (!select) throw new Error('Missing select');
  return select;
}

async function click(dom: ReturnType<typeof installDom>, element: Element) {
  await act(async () => {
    element.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    await Promise.resolve();
  });
}

async function selectAmount(select: Element, value: string) {
  const onValueChange = (select as Element & { onValueChange?: (value: string) => void })
    .onValueChange;
  if (!onValueChange) throw new Error('Missing select handler');
  await act(async () => {
    onValueChange(value);
    await Promise.resolve();
  });
}

describe('AutoTopUpToggle expired-policy notice', () => {
  beforeEach(() => {
    mutationMutates = {};
    setQueries(policyQuery());
    setAutoTopUpQuery({
      enabled: false,
      amountCents: 2000,
      paymentMethod: defaultPaymentMethod,
    });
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

  it('shows loading status when expiry notices are hidden and policy is pending', () => {
    setQueries({ data: undefined, isSuccess: false, isError: false, refetch: jest.fn() });
    const html = renderToStaticMarkup(<AutoTopUpToggle showExpiryNotice={false} />);
    expect(html).toContain('data-testid="credit-expiry-loading"');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain('Loading credit expiration terms...');
    expect(html).not.toContain('Purchased credits expire one year after purchase.');
  });

  it('shows retry status when expiry notices are hidden and policy loading fails', () => {
    setQueries({ data: undefined, isSuccess: false, isError: true, refetch: jest.fn() });
    const html = renderToStaticMarkup(<AutoTopUpToggle showExpiryNotice={false} />);
    expect(html).toContain('Credit expiration terms are unavailable.');
    expect(html).toContain('Retry loading terms');
    expect(html).not.toContain('Purchased credits expire one year after purchase.');
  });

  it('omits the notice when expiry notices are hidden and policy is ready', () => {
    setQueries(policyQuery());
    const html = renderToStaticMarkup(<AutoTopUpToggle showExpiryNotice={false} />);
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('data-testid="credit-expiry-loading"');
    expect(html).not.toContain('Credit expiration terms are unavailable.');
    expect(html).not.toContain('Purchased credits expire one year after purchase.');
  });

  it('renders the expiry notice once when shown and policy is ready', () => {
    setQueries(policyQuery());
    const html = renderToStaticMarkup(<AutoTopUpToggle />);
    expect(html.match(/Purchased credits expire one year after purchase\./g)).toHaveLength(1);
  });
});

describe('AutoTopUpToggle auto top-up amount state', () => {
  beforeEach(() => {
    mutationMutates = {};
    setQueries(policyQuery());
    setAutoTopUpQuery(undefined, false);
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
      root.render(createElement(AutoTopUpToggle));
      await Promise.resolve();
    });
    return root;
  }

  it('displays and submits the loaded server amount when the query resolves while open', async () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      root = await render(dom.container);
      await click(dom, findButton(dom.container, 'Configure automatic top-up'));
      expect(findSelect(dom.container).getAttribute('data-value')).toBe('5000');

      setAutoTopUpQuery({
        enabled: false,
        amountCents: 10000,
        paymentMethod: defaultPaymentMethod,
      });
      await act(async () => {
        root?.render(createElement(AutoTopUpToggle));
        await Promise.resolve();
      });
      expect(findSelect(dom.container).getAttribute('data-value')).toBe('10000');

      const toggleAutoTopUp = mutationMutates.toggleAutoTopUp;
      await click(dom, findButton(dom.container, 'Enable automatic top-up'));
      expect(toggleAutoTopUp).toHaveBeenCalledWith({
        currentEnabled: false,
        amountCents: 10000,
      });
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('keeps an explicit draft selection and clears it after submitting or reopening', async () => {
    setAutoTopUpQuery({
      enabled: false,
      amountCents: 2000,
      paymentMethod: defaultPaymentMethod,
    });
    const dom = installDom();
    let root: Root | undefined;
    try {
      root = await render(dom.container);
      await click(dom, findButton(dom.container, 'Configure automatic top-up'));
      await selectAmount(findSelect(dom.container), '5000');
      expect(findSelect(dom.container).getAttribute('data-value')).toBe('5000');

      setAutoTopUpQuery({
        enabled: false,
        amountCents: 10000,
        paymentMethod: defaultPaymentMethod,
      });
      await act(async () => {
        root?.render(createElement(AutoTopUpToggle));
        await Promise.resolve();
      });
      expect(findSelect(dom.container).getAttribute('data-value')).toBe('5000');

      const toggleAutoTopUp = mutationMutates.toggleAutoTopUp;
      await click(dom, findButton(dom.container, 'Enable automatic top-up'));
      expect(toggleAutoTopUp).toHaveBeenCalledWith({
        currentEnabled: false,
        amountCents: 5000,
      });

      await click(dom, findButton(dom.container, 'Configure automatic top-up'));
      expect(findSelect(dom.container).getAttribute('data-value')).toBe('10000');
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('labels the enabled auto top-up amount selector for assistive technologies', async () => {
    setAutoTopUpQuery({
      enabled: true,
      amountCents: 5000,
      paymentMethod: defaultPaymentMethod,
    });
    const dom = installDom();
    let root: Root | undefined;
    try {
      root = await render(dom.container);
      const combobox = dom.container.querySelector('[role="combobox"]');
      if (!combobox) throw new Error('Missing amount selector');
      expect(combobox.getAttribute('aria-label')).toBe('Top up amount');
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('disables auto top-up with the live server amount', async () => {
    setAutoTopUpQuery({
      enabled: true,
      amountCents: 5000,
      paymentMethod: defaultPaymentMethod,
    });
    const dom = installDom();
    let root: Root | undefined;
    try {
      root = await render(dom.container);
      setAutoTopUpQuery({
        enabled: true,
        amountCents: 10000,
        paymentMethod: defaultPaymentMethod,
      });
      await act(async () => {
        root?.render(createElement(AutoTopUpToggle));
        await Promise.resolve();
      });

      const toggle = dom.container.querySelector('button[data-switch]');
      if (!toggle) throw new Error('Missing toggle');
      await click(dom, toggle);
      expect(mutationMutates.toggleAutoTopUp).toHaveBeenCalledWith({
        currentEnabled: true,
        amountCents: 10000,
      });
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
