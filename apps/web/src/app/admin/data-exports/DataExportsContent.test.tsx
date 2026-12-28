import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { DataExportsContent as DataExportsContentComponent } from './DataExportsContent';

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

let mockSearchParams = new URLSearchParams();
const mockPush = jest.fn<(url: string, options?: { scroll?: boolean }) => void>();
const mockReplace = jest.fn<(url: string, options?: { scroll?: boolean }) => void>();
const mockListInputs: Array<{
  page: number;
  limit: number;
  health: string;
  status?: string;
  emailStatus?: string;
  search?: string;
}> = [];

let mockTotalPages = 4;

function normalizePage(page: number) {
  return mockTotalPages === 0 || page > mockTotalPages ? 1 : page;
}

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  usePathname: () => '/admin/data-exports',
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      userDataExports: {
        summary: { queryOptions: () => ({ queryKey: ['summary'] }) },
        list: {
          queryOptions: (input: (typeof mockListInputs)[number]) => {
            mockListInputs.push(input);
            return { queryKey: ['list', input] };
          },
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  keepPreviousData: Symbol('keepPreviousData'),
  useQuery: (options: { queryKey?: unknown[] }) => {
    const key = options?.queryKey;
    if (Array.isArray(key) && key[0] === 'summary') {
      return {
        data: undefined,
        isLoading: false,
        isFetching: false,
        isError: false,
        isPlaceholderData: false,
        refetch: jest.fn(),
      };
    }
    const input = key?.[1] as { page: number };
    return {
      data: {
        rows: [],
        asOf: undefined,
        pagination: { page: normalizePage(input.page), total: 100, totalPages: mockTotalPages },
      },
      isLoading: false,
      isFetching: false,
      isError: false,
      isPlaceholderData: false,
      refetch: jest.fn(),
    };
  },
}));

jest.mock('lucide-react', () => ({
  AlertCircle: () => createElement('span', null, '!'),
  RefreshCw: () => null,
  Search: () => null,
  X: () => null,
}));

jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  AlertDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  AlertTitle: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    asChild: _asChild,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: string;
    size?: string;
    asChild?: boolean;
  }) => createElement('button', props, children),
}));

jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: React.InputHTMLAttributes<HTMLInputElement>) =>
    createElement('input', { ...props, onInput: onChange }),
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) =>
    createElement('label', props, children),
}));

jest.mock('@/components/ui/select', () => {
  const SelectItem = ({ children }: { value: string; children?: React.ReactNode }) =>
    createElement('span', null, children);

  function collectOptions(children: React.ReactNode) {
    const options: Array<{ value: string; label: React.ReactNode }> = [];
    React.Children.forEach(children, child => {
      if (!React.isValidElement(child)) return;
      if (child.type === SelectItem) {
        const props = child.props as { value: string; children?: React.ReactNode };
        options.push({ value: props.value, label: props.children });
        return;
      }
      const nested = (child.props as { children?: React.ReactNode }).children;
      if (nested) options.push(...collectOptions(nested));
    });
    return options;
  }

  function collectTriggerId(children: React.ReactNode): string | undefined {
    let id: string | undefined;
    React.Children.forEach(children, child => {
      if (!React.isValidElement(child) || id) return;
      const props = child.props as { id?: string; children?: React.ReactNode };
      if (child.type === SelectTrigger && props.id) {
        id = props.id;
        return;
      }
      if (props.children) id = collectTriggerId(props.children);
    });
    return id;
  }

  function SelectTrigger({ children }: { children?: React.ReactNode }) {
    return createElement('div', null, children);
  }

  function Select({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value?: string;
    onValueChange?: (value: string) => void;
    disabled?: boolean;
    children?: React.ReactNode;
  }) {
    const id = collectTriggerId(children);
    return createElement(
      'div',
      {
        'data-select': id,
        'data-value': value ?? '',
        'data-disabled': disabled ? 'true' : 'false',
      },
      collectOptions(children).map(option =>
        createElement(
          'button',
          {
            key: option.value,
            type: 'button',
            'data-option': option.value,
            onClick: () => {
              if (!disabled) onValueChange?.(option.value);
            },
          },
          option.label
        )
      )
    );
  }

  return {
    Select,
    SelectContent: ({ children }: { children?: React.ReactNode }) =>
      createElement('div', null, children),
    SelectItem,
    SelectTrigger,
    SelectValue: () => null,
  };
});

jest.mock('./DataExportsSummaryStrip', () => ({
  DataExportsSummaryStrip: () => null,
}));

jest.mock('./DataExportsTable', () => ({
  DataExportsTable: () => createElement('div', { 'data-testid': 'table' }),
}));

describe('DataExportsContent', () => {
  let Content: typeof DataExportsContentComponent;
  let root: Root;

  async function renderWithSearchParams(params = mockSearchParams) {
    mockSearchParams = params;
    await act(async () => {
      root.render(createElement(Content));
      await Promise.resolve();
    });
  }

  async function submitSearch(value: string) {
    const input = dom.container.querySelector<HTMLInputElement>('#data-export-search');
    const form = dom.container.querySelector<HTMLFormElement>('form');
    if (!input || !form) throw new Error('Search form missing');
    input.type = 'text';
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
      if (!setter) throw new Error('Input value setter missing');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
  }

  function lastListInput() {
    return mockListInputs.at(-1);
  }

  function pushedParams() {
    const url = mockPush.mock.calls.at(-1)?.[0];
    if (!url) throw new Error('No push recorded');
    return new URL(url, 'https://example.test').searchParams;
  }

  beforeEach(async () => {
    mockPush.mockClear();
    mockReplace.mockClear();
    mockListInputs.length = 0;
    mockTotalPages = 4;
    const { createRoot } = await import('react-dom/client');
    const { DataExportsContent } = await import('./DataExportsContent');
    Content = DataExportsContent;
    root = createRoot(dom.container);
    await renderWithSearchParams(new URLSearchParams());
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('runs the list query immediately for a search change while URL sync is pending', async () => {
    await renderWithSearchParams(new URLSearchParams('tab=audit'));

    await submitSearch('alice@example.com');

    expect(lastListInput()).toMatchObject({
      search: 'alice@example.com',
      page: 1,
      health: 'needs_attention',
    });
    expect(pushedParams().get('q')).toBe('alice@example.com');
    expect(pushedParams().get('tab')).toBe('audit');
    expect(dom.container.querySelector<HTMLInputElement>('#data-export-search')?.disabled).toBe(
      false
    );
    const searchButton = [...dom.container.querySelectorAll('button')].find(
      button => button.textContent === 'Search'
    );
    expect(searchButton?.disabled).not.toBe(true);
  });

  it('runs the list query immediately for select filter and pagination changes', async () => {
    const statusOption = dom.container.querySelector<HTMLButtonElement>(
      '[data-select="data-export-status-filter"] [data-option="ready"]'
    );
    if (!statusOption) throw new Error('Status option missing');
    await act(async () => {
      statusOption.dispatchEvent(new Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(lastListInput()).toMatchObject({ status: 'ready', page: 1 });
    expect(pushedParams().get('status')).toBe('ready');

    const nextButton = [...dom.container.querySelectorAll('button')].find(
      button => button.textContent === 'Next'
    );
    if (!nextButton) throw new Error('Next button missing');
    await act(async () => {
      nextButton.dispatchEvent(new Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(lastListInput()).toMatchObject({ status: 'ready', page: 2 });
    expect(pushedParams().get('page')).toBe('2');
    expect(pushedParams().get('status')).toBe('ready');
    expect(nextButton.disabled).toBe(false);
  });

  it('ignores stale self-initiated navigations and syncs external URL changes', async () => {
    await submitSearch('first');
    await submitSearch('second');

    expect(lastListInput()?.search).toBe('second');

    await renderWithSearchParams(new URLSearchParams('q=first'));
    expect(lastListInput()?.search).toBe('second');

    await renderWithSearchParams(new URLSearchParams('q=second'));
    expect(lastListInput()?.search).toBe('second');

    await renderWithSearchParams(new URLSearchParams('status=ready&q=external&page=3'));
    expect(lastListInput()).toMatchObject({
      status: 'ready',
      search: 'external',
      page: 3,
    });
    expect(dom.container.querySelector<HTMLInputElement>('#data-export-search')?.value).toBe(
      'external'
    );
  });

  it('normalizes a server-clamped page in local state and the URL without locking controls', async () => {
    await renderWithSearchParams(new URLSearchParams('page=5&tab=audit'));

    expect(lastListInput()?.page).toBe(1);
    const replacedUrl = mockReplace.mock.calls.at(-1)?.[0];
    if (!replacedUrl) throw new Error('No replace recorded');
    const replacedParams = new URL(replacedUrl, 'https://example.test').searchParams;
    expect(replacedParams.has('page')).toBe(false);
    expect(replacedParams.get('tab')).toBe('audit');
    expect(dom.container.querySelector<HTMLInputElement>('#data-export-search')?.disabled).toBe(
      false
    );
  });

  it('keeps a duplicate pending query string recognized in FIFO order', async () => {
    await submitSearch('first');
    await submitSearch('second');
    await submitSearch('first');

    expect(lastListInput()?.search).toBe('first');

    await renderWithSearchParams(new URLSearchParams('q=first'));
    expect(lastListInput()?.search).toBe('first');

    await renderWithSearchParams(new URLSearchParams('q=second'));
    expect(lastListInput()?.search).toBe('first');

    await renderWithSearchParams(new URLSearchParams('q=first'));
    expect(lastListInput()?.search).toBe('first');
  });

  it('pushes a reverted filter even when it matches unsettled search params', async () => {
    const clickStatus = async (value: string) => {
      const option = dom.container.querySelector<HTMLButtonElement>(
        `[data-select="data-export-status-filter"] [data-option="${value}"]`
      );
      if (!option) throw new Error(`Status option ${value} missing`);
      await act(async () => {
        option.dispatchEvent(new Event('click', { bubbles: true }));
        await Promise.resolve();
      });
    };

    await clickStatus('ready');
    expect(lastListInput()?.status).toBe('ready');
    expect(pushedParams().get('status')).toBe('ready');

    await clickStatus('any');
    expect(lastListInput()?.status).toBeUndefined();
    expect(pushedParams().toString()).toBe('');

    await renderWithSearchParams(new URLSearchParams('status=ready'));
    expect(lastListInput()?.status).toBeUndefined();

    await renderWithSearchParams(new URLSearchParams());
    await renderWithSearchParams(new URLSearchParams('status=ready'));
    expect(lastListInput()?.status).toBe('ready');
  });

  it('clears superseded navigation targets when the latest navigation settles', async () => {
    await submitSearch('first');
    await submitSearch('second');

    await renderWithSearchParams(new URLSearchParams('q=second'));
    expect(lastListInput()?.search).toBe('second');

    await renderWithSearchParams(new URLSearchParams('q=first'));
    expect(lastListInput()?.search).toBe('first');
    expect(dom.container.querySelector<HTMLInputElement>('#data-export-search')?.value).toBe(
      'first'
    );
  });

  it('normalizes a clamped page even while a higher page navigation is in flight', async () => {
    await renderWithSearchParams(new URLSearchParams('page=3&tab=audit'));

    const nextButton = [...dom.container.querySelectorAll('button')].find(
      button => button.textContent === 'Next'
    );
    if (!nextButton) throw new Error('Next button missing');
    mockTotalPages = 3;
    await act(async () => {
      nextButton.dispatchEvent(new Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(lastListInput()?.page).toBe(1);
    const replacedUrl = mockReplace.mock.calls.at(-1)?.[0];
    if (!replacedUrl) throw new Error('No replace recorded');
    const replacedParams = new URL(replacedUrl, 'https://example.test').searchParams;
    expect(replacedParams.has('page')).toBe(false);
    expect(replacedParams.get('tab')).toBe('audit');

    await renderWithSearchParams(new URLSearchParams('page=4&tab=audit'));
    expect(lastListInput()?.page).toBe(1);
  });
});
