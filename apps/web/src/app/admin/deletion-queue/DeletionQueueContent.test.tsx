import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { DeletionQueueContent as DeletionQueueContentComponent } from './DeletionQueueContent';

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

let mockSearchParams = new URLSearchParams();
const mockReplace = jest.fn<(url: string, options?: { scroll?: boolean }) => void>();
const mockPush = jest.fn<(url: string, options?: { scroll?: boolean }) => void>();
const mockListInputs: Array<{ tab: string; searchEmail?: string; limit: number }> = [];

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  usePathname: () => '/admin/deletion-queue',
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      userDeletionQueue: {
        summary: { queryOptions: () => ({ queryKey: ['summary'] }) },
        list: {
          queryOptions: (input: (typeof mockListInputs)[number]) => {
            mockListInputs.push(input);
            return { queryKey: ['list', input] };
          },
        },
        attentionGroups: {
          queryOptions: () => ({ queryKey: ['attentionGroups'] }),
          queryFilter: () => ({}),
        },
        preview: { mutationOptions: () => ({}) },
        submit: { mutationOptions: () => ({}) },
        substackCredential: {
          queryOptions: () => ({ queryKey: ['substackCredential'] }),
          queryFilter: () => ({}),
        },
        replaceSubstackCredential: { mutationOptions: () => ({}) },
        testSubstackCredential: { mutationOptions: () => ({}) },
        deleteSubstackCredential: { mutationOptions: () => ({}) },
        bulkRetryTasks: { mutationOptions: () => ({}) },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  keepPreviousData: Symbol('keepPreviousData'),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  useMutation: () => ({
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
    isPending: false,
    reset: jest.fn(),
    error: null,
  }),
  useQuery: (options: { queryKey?: unknown[] }) => {
    const key = options?.queryKey;
    if (Array.isArray(key) && key[0] === 'summary') {
      return {
        data: undefined,
        isLoading: false,
        isFetching: false,
        isError: false,
        refetch: jest.fn(),
      };
    }
    if (Array.isArray(key) && key[0] === 'list') {
      return {
        data: { rows: [], asOf: undefined },
        isLoading: false,
        isFetching: false,
        isError: false,
        refetch: jest.fn(),
      };
    }
    return {
      data: undefined,
      isLoading: false,
      isFetching: false,
      isError: false,
      refetch: jest.fn(),
    };
  },
}));

jest.mock('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}));

jest.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}));

jest.mock('@/lib/user/deletion-queue/deletion-hints', () => ({
  deletionAttentionHint: () => undefined,
}));

jest.mock('@/lib/user/deletion-queue/deletion-types', () => ({
  isActiveRequestStatus: () => false,
  isAttentionTaskStatus: () => false,
  isSuccessfulTaskStatus: () => false,
}));

jest.mock('./deletion-queue-format', () => ({
  DELETION_QUEUE_TABS: [
    { value: 'open', label: 'Open' },
    { value: 'completed', label: 'Completed' },
  ],
  formatAge: () => '',
  formatTimestamp: () => '',
  humanizeToken: (value: string) => value,
  parseDeletionEntries: () => [],
  parseDeletionQueueTab: (value: string | null) => (value === 'completed' ? 'completed' : 'open'),
  shortId: (value: string) => value,
  statusBadgeClass: () => '',
}));

jest.mock('@kilocode/web-shared/lib/user/deletion-queue/deletion-constants', () => ({
  USER_DELETION_BULK_RETRY_MAX: 10,
}));

jest.mock('@/components/auth/useRetireSecretDrafts', () => ({
  useRetireSecretDrafts: jest.fn(),
}));

jest.mock('./[id]/DeletionQueueDetailContent', () => ({
  DeletionQueueDetailContent: () => null,
}));

jest.mock('./HistoricalUserIdsForm', () => ({
  HistoricalUserIdsForm: () => null,
}));

jest.mock('lucide-react', () => ({
  AlertCircle: () => null,
  KeyRound: () => null,
  Plus: () => null,
  RefreshCw: () => null,
  RotateCcw: () => null,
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

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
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

jest.mock('@/components/ui/dialog', () => ({
  Dialog: () => null,
  DialogContent: () => null,
  DialogDescription: () => null,
  DialogFooter: () => null,
  DialogHeader: () => null,
  DialogTitle: () => null,
}));

jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: React.InputHTMLAttributes<HTMLInputElement>) =>
    createElement('input', { ...props, onInput: onChange }),
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) =>
    createElement('label', props, children),
}));

jest.mock('@/components/ui/sheet', () => ({
  Sheet: () => null,
  SheetContent: () => null,
  SheetDescription: () => null,
  SheetHeader: () => null,
  SheetTitle: () => null,
}));

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => null,
}));

jest.mock('@/components/ui/table', () => ({
  Table: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TableBody: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TableCell: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TableHead: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TableHeader: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  TableRow: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}));

jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TabsContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  TabsList: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TabsTrigger: ({ children }: { children?: React.ReactNode }) =>
    createElement('span', null, children),
}));

describe('DeletionQueueContent email filter', () => {
  let Content: typeof DeletionQueueContentComponent;
  let root: Root;

  async function renderWithSearchParams(params = mockSearchParams) {
    mockSearchParams = params;
    await act(async () => {
      root.render(createElement(Content));
      await Promise.resolve();
    });
  }

  function getInput() {
    const input = dom.container.querySelector<HTMLInputElement>('#deletion-queue-search');
    if (!input) throw new Error('Search input missing');
    return input;
  }

  async function typeDraft(value: string) {
    const input = getInput();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
      if (!setter) throw new Error('Input value setter missing');
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function blurInput() {
    await act(async () => {
      getInput().dispatchEvent(new Event('focusout', { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function submitForm() {
    const form = dom.container.querySelector<HTMLFormElement>('form');
    if (!form) throw new Error('Search form missing');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
  }

  async function clickClear() {
    const clearButton = [...dom.container.querySelectorAll('button')].find(button =>
      button.textContent?.includes('Clear email filter')
    );
    if (!clearButton) throw new Error('Clear button missing');
    await act(async () => {
      clearButton.dispatchEvent(new Event('click', { bubbles: true }));
      await Promise.resolve();
    });
  }

  function replacedParams() {
    const url = mockReplace.mock.calls.at(-1)?.[0];
    if (!url) throw new Error('No replace recorded');
    return new URL(url, 'https://example.test').searchParams;
  }

  beforeEach(async () => {
    mockSearchParams = new URLSearchParams();
    mockReplace.mockClear();
    mockPush.mockClear();
    mockListInputs.length = 0;
    const { createRoot } = await import('react-dom/client');
    const { DeletionQueueContent } = await import('./DeletionQueueContent');
    Content = DeletionQueueContent;
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('hydrates the input from the URL email parameter', async () => {
    await renderWithSearchParams(new URLSearchParams('email=alice%40example.com'));

    expect(getInput().value).toBe('alice@example.com');
    expect(mockListInputs.at(-1)?.searchEmail).toBe('alice@example.com');
  });

  it('syncs the input when the URL email changes externally, including round-trips', async () => {
    await renderWithSearchParams(new URLSearchParams('email=alice%40example.com'));
    expect(getInput().value).toBe('alice@example.com');

    await renderWithSearchParams(new URLSearchParams('email=bob%40example.com'));
    expect(getInput().value).toBe('bob@example.com');
    expect(mockListInputs.at(-1)?.searchEmail).toBe('bob@example.com');

    await renderWithSearchParams(new URLSearchParams());
    expect(getInput().value).toBe('');
    expect(mockListInputs.at(-1)?.searchEmail).toBeUndefined();

    await renderWithSearchParams(new URLSearchParams('email=alice%40example.com'));
    expect(getInput().value).toBe('alice@example.com');
  });

  it('discards an unsubmitted draft when the applied URL filter changes', async () => {
    await renderWithSearchParams(new URLSearchParams('email=alice%40example.com'));
    await typeDraft('unsaved draft');

    await renderWithSearchParams(new URLSearchParams('email=bob%40example.com'));

    expect(getInput().value).toBe('bob@example.com');
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('does not replace the URL on submit or blur when the trimmed draft matches', async () => {
    await renderWithSearchParams(new URLSearchParams('email=alice%40example.com'));

    await submitForm();
    await blurInput();
    expect(mockReplace).not.toHaveBeenCalled();

    await typeDraft('  alice@example.com  ');
    await submitForm();
    await blurInput();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('updates the URL email parameter on user submit and blur', async () => {
    await renderWithSearchParams();

    await typeDraft('  new@example.com  ');
    await submitForm();
    expect(replacedParams().get('email')).toBe('new@example.com');

    await typeDraft('blur@example.com');
    await blurInput();
    expect(replacedParams().get('email')).toBe('blur@example.com');
  });

  it('overwrites a differing applied filter on blur', async () => {
    await renderWithSearchParams(new URLSearchParams('email=alice%40example.com'));

    await typeDraft('bob@example.com');
    await blurInput();

    expect(replacedParams().get('email')).toBe('bob@example.com');
  });

  it('clears the URL email parameter even when clearing a focused unsubmitted draft', async () => {
    await renderWithSearchParams(new URLSearchParams('email=alice%40example.com'));
    await typeDraft('draft@example.com');

    await blurInput();
    expect(replacedParams().get('email')).toBe('draft@example.com');

    await clickClear();

    expect(mockReplace).toHaveBeenCalledTimes(2);
    const [blurUrl, clearUrl] = mockReplace.mock.calls.map(
      call => new URL(call[0], 'https://example.test')
    );
    expect(blurUrl.searchParams.get('email')).toBe('draft@example.com');
    expect(clearUrl.searchParams.has('email')).toBe(false);
    expect(getInput().value).toBe('');
  });

  it('keeps newer keystrokes when its own navigation commits', async () => {
    await renderWithSearchParams(new URLSearchParams('email=alice%40example.com'));
    await typeDraft('bob@example.com');
    await submitForm();

    await typeDraft('bob@example.com!');
    await renderWithSearchParams(new URLSearchParams('email=bob%40example.com'));

    expect(getInput().value).toBe('bob@example.com!');
  });

  it('issues a navigation when reverting to the applied email while another is in flight', async () => {
    await renderWithSearchParams(new URLSearchParams('email=alice%40example.com'));
    await typeDraft('bob@example.com');
    await submitForm();
    await typeDraft('alice@example.com');
    await submitForm();

    expect(mockReplace).toHaveBeenCalledTimes(2);
    const urls = mockReplace.mock.calls.map(call => new URL(call[0], 'https://example.test'));
    expect(urls[0].searchParams.get('email')).toBe('bob@example.com');
    expect(urls[1].searchParams.get('email')).toBe('alice@example.com');
  });
});
