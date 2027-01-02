import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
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
  return { container: container as HTMLElement };
}

const dom = installDom();

let mockViewerEmail: string | undefined;
type MockQueryResult = {
  data?: unknown;
  error?: { message?: string };
  isError?: boolean;
  isFetching?: boolean;
  isPending?: boolean;
  refetch: jest.Mock;
};
let mockTemplatesQuery: MockQueryResult;
let mockPreviewQuery: MockQueryResult;

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ email: mockViewerEmail }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      emailTesting: {
        getTemplates: {
          queryOptions: () => ({ queryKey: ['templates'] }),
        },
        getPreview: {
          queryOptions: () => ({ queryKey: ['preview'] }),
        },
        sendTest: {
          mutationOptions: () => ({}),
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey?: unknown[] }) => {
    if (Array.isArray(options?.queryKey) && options.queryKey[0] === 'templates') {
      return mockTemplatesQuery;
    }
    return mockPreviewQuery;
  },
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
}));

jest.mock('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}));

jest.mock('lucide-react', () => ({
  Eye: () => null,
  Mail: () => null,
  Send: () => null,
}));

jest.mock('@/app/admin/components/AdminPage', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}));

jest.mock('@/components/ui/breadcrumb', () => ({
  BreadcrumbItem: ({ children }: { children?: React.ReactNode }) =>
    createElement('span', null, children),
  BreadcrumbPage: ({ children }: { children?: React.ReactNode }) =>
    createElement('span', null, children),
}));

jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  CardContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  CardDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  CardHeader: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  CardTitle: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', props, children),
}));

jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: React.InputHTMLAttributes<HTMLInputElement>) =>
    createElement('input', { ...props, onInput: onChange }),
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) =>
    createElement('label', props, children),
}));

jest.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  SelectContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  SelectItem: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  SelectTrigger: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  SelectValue: () => null,
}));

describe('EmailTestingPage recipient', () => {
  let Page: React.ComponentType;
  let root: Root;

  function getInput() {
    const input = dom.container.querySelector<HTMLInputElement>('#recipient');
    if (!input) throw new Error('Recipient input missing');
    return input;
  }

  async function renderPage() {
    await act(async () => {
      root.render(createElement(Page));
      await Promise.resolve();
    });
  }

  async function setInputValue(value: string) {
    const input = getInput();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
      if (!setter) throw new Error('Input value setter missing');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  beforeEach(async () => {
    mockViewerEmail = 'viewer@example.com';
    mockTemplatesQuery = {
      data: [{ name: 'orgSubscription' }],
      isError: false,
      isFetching: false,
      refetch: jest.fn(),
    };
    mockPreviewQuery = {
      data: undefined,
      isError: false,
      isFetching: false,
      isPending: false,
      refetch: jest.fn(),
    };
    const { createRoot } = await import('react-dom/client');
    const { default: EmailTestingPage } = await import('./page');
    Page = EmailTestingPage;
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('defaults the recipient to the current viewer email', async () => {
    await renderPage();
    expect(getInput().value).toBe('viewer@example.com');
  });

  it('keeps the cleared recipient empty instead of restoring the viewer email', async () => {
    await renderPage();
    await setInputValue('');
    expect(getInput().value).toBe('');
  });

  it('derives the new viewer email when the viewer switches', async () => {
    await renderPage();
    await setInputValue('override@example.com');
    expect(getInput().value).toBe('override@example.com');

    mockViewerEmail = 'other@example.com';
    await renderPage();
    expect(getInput().value).toBe('other@example.com');
  });

  it('discards a cleared override when the viewer switches', async () => {
    await renderPage();
    await setInputValue('');
    expect(getInput().value).toBe('');

    mockViewerEmail = 'other@example.com';
    await renderPage();
    expect(getInput().value).toBe('other@example.com');
  });

  it('clears the recipient when the viewer signs out', async () => {
    await renderPage();
    mockViewerEmail = undefined;
    await renderPage();
    expect(getInput().value).toBe('');
  });

  it('does not treat an undefined viewer email as matching a stale override', async () => {
    mockViewerEmail = undefined;
    await renderPage();
    await setInputValue('override@example.com');
    mockViewerEmail = undefined;
    await renderPage();
    expect(getInput().value).toBe('override@example.com');

    mockViewerEmail = 'viewer@example.com';
    await renderPage();
    expect(getInput().value).toBe('viewer@example.com');
  });
});

describe('EmailTestingPage query errors', () => {
  let Page: React.ComponentType;
  let root: Root;

  async function renderPage() {
    await act(async () => {
      root.render(createElement(Page));
      await Promise.resolve();
    });
  }

  beforeEach(async () => {
    mockViewerEmail = 'viewer@example.com';
    mockTemplatesQuery = {
      data: [{ name: 'orgSubscription' }],
      isError: false,
      isFetching: false,
      refetch: jest.fn(),
    };
    mockPreviewQuery = {
      data: undefined,
      isError: false,
      isFetching: false,
      isPending: false,
      refetch: jest.fn(),
    };
    const { createRoot } = await import('react-dom/client');
    const { default: EmailTestingPage } = await import('./page');
    Page = EmailTestingPage;
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('surfaces the templates query error and retries on click', async () => {
    const refetch = jest.fn();
    mockTemplatesQuery = {
      data: undefined,
      isError: true,
      error: { message: 'Templates unavailable' },
      isFetching: false,
      refetch,
    };
    await renderPage();
    const alert = dom.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Templates unavailable');
    const retry = alert?.querySelector('button');
    await act(async () => {
      retry?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('uses a fallback message when the templates query error has no message', async () => {
    mockTemplatesQuery = {
      data: undefined,
      isError: true,
      error: {},
      isFetching: false,
      refetch: jest.fn(),
    };
    await renderPage();
    expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
      'Failed to load email templates.'
    );
  });

  it('surfaces the preview query error and retries on click', async () => {
    const refetch = jest.fn();
    mockPreviewQuery = {
      data: undefined,
      isError: true,
      error: { message: 'Preview unavailable' },
      isFetching: false,
      refetch,
    };
    await renderPage();
    const alert = dom.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Preview unavailable');
    const retry = alert?.querySelector('button');
    await act(async () => {
      retry?.dispatchEvent(new Event('click', { bubbles: true }));
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('uses a fallback message when the preview query error has no message', async () => {
    mockPreviewQuery = {
      data: undefined,
      isError: true,
      error: {},
      isFetching: false,
      refetch: jest.fn(),
    };
    await renderPage();
    expect(dom.container.querySelector('[role="alert"]')?.textContent).toContain(
      'Failed to load email preview.'
    );
  });
});
