import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { GuiCreditCategory } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import type { UserAdminCreditGrant as UserAdminCreditGrantComponent } from './UserAdminCreditGrant';

// The component is compiled with the classic JSX transform in the Jest SWC pipeline.
(globalThis as { React: typeof React }).React = React;

const mockAdminFetch =
  jest.fn<(url: string, init: { method?: string; body?: string }) => Promise<Response>>();

jest.mock('@/lib/admin/admin-fetch', () => ({
  adminFetch: (url: string, init: { method?: string; body?: string }) => mockAdminFetch(url, init),
}));
jest.mock('@/app/admin/useAdminCreditManagementPermission', () => ({
  useAdminCreditManagementPermission: () => ({ canManageCredits: true }),
}));
jest.mock('@/components/ui/card', () => {
  const Container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return { Card: Container, CardTitle: Container };
});
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    disabled,
    type,
  }: {
    children?: React.ReactNode;
    disabled?: boolean;
    type?: 'button' | 'submit';
  }) => createElement('button', { disabled, type }, children),
}));
jest.mock('@/components/ui/input', () => ({
  Input: ({
    onChange,
    ...props
  }: React.InputHTMLAttributes<HTMLInputElement> & {
    onChange?: (event: React.ChangeEvent<HTMLInputElement>) => void;
  }) => createElement('input', { ...props, onInput: onChange }),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: { children?: React.ReactNode }) =>
    createElement('label', props, children),
}));
jest.mock('@/components/ui/select', () => ({
  Select: ({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    disabled?: boolean;
    children?: React.ReactNode;
  }) =>
    createElement(
      'select',
      {
        value,
        disabled,
        onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
          onValueChange(event.target.value),
      },
      children
    ),
  SelectContent: ({ children }: { children?: React.ReactNode }) =>
    createElement(React.Fragment, null, children),
  SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) =>
    createElement('option', { value }, children),
  SelectTrigger: () => null,
  SelectValue: () => null,
}));
jest.mock('lucide-react', () => ({ DollarSign: () => null }));
jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return {
    window,
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

async function settle(action: () => void = () => {}) {
  await act(async () => {
    action();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

const categories = [
  {
    credit_category: 'custom',
    adminUI_label: 'Custom',
  },
] as unknown as readonly GuiCreditCategory[];

describe('UserAdminCreditGrant', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let queryClient: QueryClient;
  let createRoot: typeof createReactRoot;
  let UserAdminCreditGrant: typeof UserAdminCreditGrantComponent;

  function setNativeProperty(element: Element, property: 'value' | 'checked', value: unknown) {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), property)?.set;
    if (!setter) throw new Error(`${property} setter missing`);
    setter.call(element, value);
  }

  function setInput(id: string, value: string) {
    const input = dom.container.querySelector(`#${id}`) as HTMLInputElement | null;
    if (!input) throw new Error(`Input missing: ${id}`);
    setNativeProperty(input, 'value', value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  }

  function neverExpireCheckbox() {
    const found = Array.from(dom.container.querySelectorAll('input[type="checkbox"]')).find(
      element => element.parentElement?.textContent?.includes('Never expire')
    );
    if (!found) throw new Error('Never expire checkbox missing');
    return found as HTMLInputElement;
  }

  function checkNeverExpire() {
    const checkbox = neverExpireCheckbox();
    checkbox.checked = true;
    checkbox.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
  }

  function selectCreditKind(value: string) {
    const selects = Array.from(dom.container.querySelectorAll('select'));
    const select = selects[1] as HTMLSelectElement | undefined;
    if (!select) throw new Error('Credit kind select missing');
    const option = Array.from(select.querySelectorAll('option')).find(
      candidate => candidate.value === value
    );
    if (!option) throw new Error(`Credit kind option missing: ${value}`);
    option.selected = true;
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  }

  async function submitGrant() {
    const form = dom.container.querySelector('form');
    if (!form) throw new Error('Form missing');
    await settle(() => {
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
  }

  function submittedBody() {
    const call = mockAdminFetch.mock.calls.at(-1);
    if (!call) throw new Error('adminFetch was not called');
    const [, init] = call;
    return JSON.parse(init.body ?? '{}') as Record<string, unknown>;
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    mockAdminFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ message: 'ok' }),
    } as Response);
    dom = installDom();
    ({ createRoot } = await import('react-dom/client'));
    ({ UserAdminCreditGrant } = await import('./UserAdminCreditGrant'));
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    root = createRoot(dom.container);
    await settle(() => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(UserAdminCreditGrant, {
            id: 'user-1',
            google_user_email: 'recipient@example.com',
            promoCreditCategories: categories,
          } as ComponentProps<typeof UserAdminCreditGrant>)
        )
      );
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    dom.cleanup();
  });

  it('sends never_expire true and omits expiry fields when Never expire is checked', async () => {
    await settle(() => setInput('amount', '10'));
    await settle(() => checkNeverExpire());

    await submitGrant();

    const body = submittedBody();
    expect(body.never_expire).toBe(true);
    expect(body).not.toHaveProperty('credit_expiry_date');
    expect(body).not.toHaveProperty('expiry_hours');
  });

  it('omits never_expire when Never expire is unchecked', async () => {
    await settle(() => setInput('amount', '10'));

    await submitGrant();

    const body = submittedBody();
    expect(body).not.toHaveProperty('never_expire');
  });

  it('omits never_expire for paid credits', async () => {
    await settle(() => setInput('amount', '10'));
    await settle(() => selectCreditKind('paid'));

    await submitGrant();

    const body = submittedBody();
    expect(body.creditKind).toBe('paid');
    expect(body).not.toHaveProperty('never_expire');
  });

  it('submits the displayed user id instead of the email prop', async () => {
    await settle(() => setInput('amount', '10'));
    await settle(() => selectCreditKind('paid'));

    await submitGrant();

    const body = submittedBody();
    expect(body.kilo_user_id).toBe('user-1');
    expect(body).not.toHaveProperty('email');
    expect(dom.container.textContent).toContain('Successfully added credit transaction to user-1');
    expect(dom.container.textContent).not.toContain('recipient@example.com');
  });
});
