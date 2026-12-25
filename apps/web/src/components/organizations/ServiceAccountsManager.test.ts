import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  // linkedom does not expose an `oninput` property, so React's input-event feature
  // check falls back to its legacy keyup polyfill; advertise support like a browser.
  document.oninput = null;
  Object.assign(globalThis as unknown as Record<string, unknown>, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();

const mockMutation = { mutate: jest.fn(), isPending: false };
const trpcMock = {
  organizations: {
    serviceAccounts: {
      list: {
        queryOptions: (input: { organizationId: string }) => ({
          queryKey: ['organization-service-accounts', input.organizationId],
        }),
      },
      create: { mutationOptions: () => ({}) },
      update: { mutationOptions: () => ({}) },
      setStatus: { mutationOptions: () => ({}) },
      delete: { mutationOptions: () => ({}) },
    },
  },
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: [], isLoading: false, isError: false, error: null, refetch: jest.fn() }),
  useMutation: () => mockMutation,
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => trpcMock,
}));

jest.mock('./ServiceAccountCredentialsPanel', () => ({
  ServiceAccountCredentialsPanel: () => null,
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: React.ComponentProps<'input'>) => createElement('input', props),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) =>
    createElement('button', props, children),
}));

jest.mock('@/components/ui/card', () => {
  const Container = ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) =>
    createElement('div', props, children);
  return {
    Card: Container,
    CardContent: Container,
    CardHeader: Container,
    CardTitle: Container,
    CardDescription: Container,
  };
});

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.ComponentProps<'label'>) =>
    createElement('label', props, children),
}));

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children, ...props }: React.ComponentProps<'span'>) =>
    createElement('span', props, children),
}));

const ORG_ID = '00000000-0000-4000-8000-000000000002';

function setInputValue(input: HTMLInputElement, value: string) {
  // linkedom leaves `input.type` null when the attribute is absent; browsers report "text".
  if (!input.type) input.type = 'text';
  const proto = dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

async function submitForm(form: HTMLFormElement) {
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

describe('ServiceAccountsManager form limits', () => {
  let root: Root;

  beforeEach(async () => {
    mockMutation.mutate.mockClear();
    const { createRoot } = await import('react-dom/client');
    const { ServiceAccountsManager } = await import('./ServiceAccountsManager');
    root = createRoot(dom.container);
    await act(async () => {
      root.render(
        createElement(ServiceAccountsManager, { organizationId: ORG_ID, sessionRef: null })
      );
      await Promise.resolve();
    });
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  async function openCreateForm() {
    const newAccountButton = [...dom.container.querySelectorAll('button')].find(button =>
      button.textContent?.includes('New Service Account')
    );
    if (!newAccountButton) throw new Error('New Service Account button missing');
    await act(async () => {
      newAccountButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });
  }

  it('renders canonical field and spending limits', async () => {
    await openCreateForm();

    const nameInput = dom.container.querySelector('#sa-name') as HTMLInputElement | null;
    const descriptionInput = dom.container.querySelector(
      '#sa-description'
    ) as HTMLInputElement | null;
    const dailyInput = dom.container.querySelector('#sa-daily-limit') as HTMLInputElement | null;
    const monthlyInput = dom.container.querySelector(
      '#sa-monthly-limit'
    ) as HTMLInputElement | null;

    expect(nameInput?.getAttribute('maxLength')).toBe('100');
    expect(descriptionInput?.getAttribute('maxLength')).toBe('500');
    expect(dailyInput?.getAttribute('min')).toBe('0');
    expect(dailyInput?.getAttribute('max')).toBe('2000');
    expect(monthlyInput?.getAttribute('min')).toBe('0');
    expect(monthlyInput?.getAttribute('max')).toBe('100000');
  });

  it('rejects out-of-range limits and accepts boundary values', async () => {
    await openCreateForm();

    const nameInput = dom.container.querySelector('#sa-name') as HTMLInputElement;
    const dailyInput = dom.container.querySelector('#sa-daily-limit') as HTMLInputElement;
    const monthlyInput = dom.container.querySelector('#sa-monthly-limit') as HTMLInputElement;
    const createForm = nameInput.closest('form');
    if (!createForm) throw new Error('Create form missing');

    await act(async () => {
      setInputValue(nameInput, 'CI Runner');
      setInputValue(dailyInput, '2001');
      setInputValue(monthlyInput, '100000');
      await Promise.resolve();
    });
    await submitForm(createForm);
    expect(mockMutation.mutate).not.toHaveBeenCalled();
    expect(dom.container.textContent).toContain('Daily limit must be between $0 and $2000');

    await act(async () => {
      setInputValue(dailyInput, '2000');
      await Promise.resolve();
    });
    await submitForm(createForm);
    expect(mockMutation.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_ID,
        dailyLimitUsd: 2000,
        monthlyLimitUsd: 100000,
      })
    );

    mockMutation.mutate.mockClear();
    await act(async () => {
      setInputValue(monthlyInput, '100001');
      await Promise.resolve();
    });
    await submitForm(createForm);
    expect(mockMutation.mutate).not.toHaveBeenCalled();
    expect(dom.container.textContent).toContain('Monthly limit must be between $0 and $100000');
  });
});
