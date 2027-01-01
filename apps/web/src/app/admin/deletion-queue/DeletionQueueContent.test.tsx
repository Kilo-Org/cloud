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
const mockTabsState: { onValueChange?: (value: string) => void } = {};
const mockRetireCallbacks: Array<() => void> = [];
const mockQueryClient = {
  invalidateQueries: jest.fn(),
  cancelQueries: jest.fn(),
  removeQueries: jest.fn(),
  getMutationCache: jest.fn(),
};
const mockMutationCache = {
  findAll: jest.fn(),
  remove: jest.fn(),
};
const mockMutationEntries = [
  { key: ['replaceSubstackCredential'], label: 'replace' },
  { key: ['testSubstackCredential'], label: 'test' },
  { key: ['deleteSubstackCredential'], label: 'delete' },
];
type MutationControl = {
  mutate: jest.Mock;
  mutateAsync: jest.Mock;
  isPending: boolean;
  reset: jest.Mock;
  error: null;
};
const mockMutationControls = new Map<string, MutationControl>();
const mockMutationOptions = new Map<string, Record<string, unknown>>();
const mockQueryOptions: Array<{ queryKey?: unknown[]; enabled?: boolean; gcTime?: number }> = [];
let mockSubstackQueryData: unknown = undefined;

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
          queryFilter: () => ({ queryKey: ['substackCredential'] }),
        },
        replaceSubstackCredential: {
          mutationOptions: (options: Record<string, unknown> = {}) => ({
            mutationKey: ['replaceSubstackCredential'],
            ...options,
          }),
          mutationKey: () => ['replaceSubstackCredential'],
        },
        testSubstackCredential: {
          mutationOptions: (options: Record<string, unknown> = {}) => ({
            mutationKey: ['testSubstackCredential'],
            ...options,
          }),
          mutationKey: () => ['testSubstackCredential'],
        },
        deleteSubstackCredential: {
          mutationOptions: (options: Record<string, unknown> = {}) => ({
            mutationKey: ['deleteSubstackCredential'],
            ...options,
          }),
          mutationKey: () => ['deleteSubstackCredential'],
        },
        bulkRetryTasks: { mutationOptions: () => ({}) },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  keepPreviousData: Symbol('keepPreviousData'),
  useQueryClient: () => mockQueryClient,
  useMutation: (options: { mutationKey?: unknown[]; gcTime?: number } = {}) => {
    const name = String(options?.mutationKey?.[0] ?? 'anonymous');
    mockMutationOptions.set(name, options);
    let control = mockMutationControls.get(name);
    if (!control) {
      control = {
        mutate: jest.fn(),
        mutateAsync: jest.fn(async () => undefined),
        isPending: false,
        reset: jest.fn(),
        error: null,
      };
      mockMutationControls.set(name, control);
    }
    return control;
  },
  useQuery: (options: { queryKey?: unknown[]; enabled?: boolean; gcTime?: number }) => {
    mockQueryOptions.push(options);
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
    if (Array.isArray(key) && key[0] === 'substackCredential') {
      return {
        data: mockSubstackQueryData,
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
  useRetireSecretDrafts: (retire: () => void) => {
    mockRetireCallbacks.push(retire);
  },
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
  Dialog: ({
    children,
    open,
    onOpenChange,
  }: {
    children?: React.ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) =>
    open
      ? createElement(
          'div',
          null,
          createElement(
            'button',
            {
              type: 'button',
              onClick: () => onOpenChange?.(false),
            },
            'Close dialog'
          ),
          children
        )
      : null,
  DialogContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogFooter: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogHeader: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogTitle: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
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

jest.mock('@/components/ui/textarea', () => ({
  Textarea: ({ onChange, ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) =>
    createElement('textarea', { ...props, onInput: onChange }),
}));

jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({
    children,
    onValueChange,
  }: {
    children?: React.ReactNode;
    onValueChange?: (value: string) => void;
  }) => {
    mockTabsState.onValueChange = onValueChange;
    return createElement('div', null, children);
  },
  TabsContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  TabsList: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TabsTrigger: ({ children, value }: { children?: React.ReactNode; value: string }) =>
    createElement(
      'button',
      { type: 'button', onClick: () => mockTabsState.onValueChange?.(value) },
      children
    ),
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

  function replacedUrls() {
    return mockReplace.mock.calls.map(call => new URL(call[0], 'https://example.test'));
  }

  function replacedParams() {
    const url = replacedUrls().at(-1);
    if (!url) throw new Error('No replace recorded');
    return url.searchParams;
  }

  function urlsExposeCanary(canary: string) {
    const navigations = [...mockReplace.mock.calls, ...mockPush.mock.calls];
    return navigations.some(call => {
      const rawUrl = call[0];
      if (rawUrl.includes(canary)) return true;
      try {
        if (decodeURIComponent(rawUrl).includes(canary)) return true;
      } catch {
        // Ignore malformed percent-encoding and fall through to URL parsing.
      }
      const url = new URL(rawUrl, 'https://example.test');
      if (decodeURIComponent(url.hash).includes(canary)) return true;
      for (const value of url.searchParams.values()) {
        if (value.includes(canary)) return true;
      }
      return false;
    });
  }

  function replacedUrlsOmitEmail() {
    return replacedUrls().every(url => !url.searchParams.has('email'));
  }

  async function clickTab(label: string) {
    const tabButton = [...dom.container.querySelectorAll('button')].find(
      button => button.textContent === label
    );
    if (!tabButton) throw new Error(`Tab ${label} missing`);
    await act(async () => {
      tabButton.dispatchEvent(new Event('click', { bubbles: true }));
      await Promise.resolve();
    });
    const navigation = mockReplace.mock.calls.at(-1);
    if (navigation) {
      await renderWithSearchParams(new URL(navigation[0], 'https://example.test').searchParams);
    }
  }

  beforeEach(async () => {
    mockSearchParams = new URLSearchParams();
    mockReplace.mockClear();
    mockPush.mockClear();
    mockListInputs.length = 0;
    mockTabsState.onValueChange = undefined;
    mockRetireCallbacks.length = 0;
    mockQueryOptions.length = 0;
    mockMutationControls.clear();
    mockMutationOptions.clear();
    mockSubstackQueryData = undefined;
    mockQueryClient.invalidateQueries.mockReset();
    mockQueryClient.cancelQueries.mockReset();
    mockQueryClient.removeQueries.mockReset();
    mockQueryClient.getMutationCache.mockReset();
    mockQueryClient.getMutationCache.mockReturnValue(mockMutationCache);
    mockMutationCache.findAll.mockReset();
    mockMutationCache.findAll.mockImplementation((filters: unknown) =>
      mockMutationEntries.filter(
        entry =>
          JSON.stringify(entry.key) ===
          JSON.stringify((filters as { mutationKey?: unknown } | undefined)?.mutationKey)
      )
    );
    mockMutationCache.remove.mockReset();
    const { createRoot } = await import('react-dom/client');
    const { DeletionQueueContent } = await import('./DeletionQueueContent');
    Content = DeletionQueueContent;
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('hydrates from a legacy URL email parameter and scrubs it while preserving tab state', async () => {
    const canary = 'legacy-canary@example.com';
    await renderWithSearchParams(new URLSearchParams({ tab: 'completed', email: canary }));

    expect(getInput().value).toBe(canary);
    expect(mockListInputs.at(-1)?.searchEmail).toBe(canary);
    expect(mockListInputs.at(-1)?.tab).toBe('completed');
    expect(mockReplace).toHaveBeenCalledTimes(1);
    const scrubbed = replacedParams();
    expect(scrubbed.has('email')).toBe(false);
    expect(scrubbed.get('tab')).toBe('completed');
    expect(urlsExposeCanary(canary)).toBe(false);

    await renderWithSearchParams(new URLSearchParams({ tab: 'completed' }));
    expect(getInput().value).toBe(canary);
    expect(mockListInputs.at(-1)?.searchEmail).toBe(canary);
    expect(mockReplace).toHaveBeenCalledTimes(1);
  });

  it('adopts and scrubs external legacy email navigations, including round-trips', async () => {
    const firstCanary = 'first-canary@example.com';
    const secondCanary = 'second-canary@example.com';
    await renderWithSearchParams(new URLSearchParams({ email: firstCanary }));
    expect(getInput().value).toBe(firstCanary);
    expect(mockListInputs.at(-1)?.searchEmail).toBe(firstCanary);

    await renderWithSearchParams(new URLSearchParams());
    expect(getInput().value).toBe(firstCanary);
    expect(mockListInputs.at(-1)?.searchEmail).toBe(firstCanary);

    await renderWithSearchParams(new URLSearchParams({ email: secondCanary }));
    expect(getInput().value).toBe(secondCanary);
    expect(mockListInputs.at(-1)?.searchEmail).toBe(secondCanary);

    await renderWithSearchParams(new URLSearchParams());
    expect(getInput().value).toBe(secondCanary);
    expect(mockListInputs.at(-1)?.searchEmail).toBe(secondCanary);

    await renderWithSearchParams(new URLSearchParams({ email: firstCanary }));
    expect(getInput().value).toBe(firstCanary);
    expect(mockListInputs.at(-1)?.searchEmail).toBe(firstCanary);

    expect(mockReplace).toHaveBeenCalledTimes(3);
    expect(replacedUrls().every(url => !url.searchParams.has('email'))).toBe(true);
    expect(urlsExposeCanary(firstCanary)).toBe(false);
    expect(urlsExposeCanary(secondCanary)).toBe(false);
  });

  it('clears the filter and scrubs the URL for whitespace-only legacy email values', async () => {
    await renderWithSearchParams(new URLSearchParams({ tab: 'completed', email: '   ' }));

    expect(getInput().value).toBe('');
    expect(mockListInputs.at(-1)?.searchEmail).toBeUndefined();
    expect(mockListInputs.at(-1)?.tab).toBe('completed');
    expect(mockReplace).toHaveBeenCalledTimes(1);
    const scrubbed = replacedParams();
    expect(scrubbed.has('email')).toBe(false);
    expect(scrubbed.get('tab')).toBe('completed');
  });

  it('discards an unsubmitted draft when an external legacy filter changes', async () => {
    const canary = 'external-canary@example.com';
    await renderWithSearchParams(new URLSearchParams({ email: 'seed@example.com' }));
    await typeDraft('unsaved draft');

    await renderWithSearchParams(new URLSearchParams({ email: canary }));

    expect(getInput().value).toBe(canary);
    expect(mockReplace).toHaveBeenCalledTimes(2);
    expect(replacedUrlsOmitEmail()).toBe(true);
    expect(urlsExposeCanary('unsaved draft')).toBe(false);
    expect(urlsExposeCanary(canary)).toBe(false);
  });

  it('does not navigate on submit or blur when the trimmed draft matches', async () => {
    await renderWithSearchParams();

    await typeDraft('  match@example.com  ');
    await submitForm();
    expect(getInput().value).toBe('match@example.com');
    expect(mockListInputs.at(-1)?.searchEmail).toBe('match@example.com');
    expect(mockReplace).not.toHaveBeenCalled();

    await typeDraft('  match@example.com  ');
    await blurInput();
    expect(mockListInputs.at(-1)?.searchEmail).toBe('match@example.com');
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('updates the local filter on submit and blur without writing emails to the URL', async () => {
    const submitCanary = 'submit-canary@example.com';
    const blurCanary = 'blur-canary@example.com';
    await renderWithSearchParams();

    await typeDraft(`  ${submitCanary}  `);
    await submitForm();
    expect(getInput().value).toBe(submitCanary);
    expect(mockListInputs.at(-1)?.searchEmail).toBe(submitCanary);
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();

    await typeDraft(blurCanary);
    await blurInput();
    expect(getInput().value).toBe(blurCanary);
    expect(mockListInputs.at(-1)?.searchEmail).toBe(blurCanary);
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(urlsExposeCanary(submitCanary)).toBe(false);
    expect(urlsExposeCanary(blurCanary)).toBe(false);
  });

  it('clears the local filter without navigating even with an unsubmitted draft', async () => {
    const canary = 'clear-canary@example.com';
    await renderWithSearchParams();
    await typeDraft(canary);
    await blurInput();
    expect(mockListInputs.at(-1)?.searchEmail).toBe(canary);

    await typeDraft('draft-canary@example.com');
    await clickClear();

    expect(getInput().value).toBe('');
    expect(mockListInputs.at(-1)?.searchEmail).toBeUndefined();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalled();
    expect(urlsExposeCanary(canary)).toBe(false);
    expect(urlsExposeCanary('draft-canary@example.com')).toBe(false);
  });

  it('keeps newer keystrokes when a legacy email scrub commits', async () => {
    const legacyCanary = 'legacy-scrub@example.com';
    const newerCanary = 'newer-keystroke@example.com';
    await renderWithSearchParams(new URLSearchParams({ email: legacyCanary }));
    expect(mockReplace).toHaveBeenCalledTimes(1);

    await typeDraft(newerCanary);
    await renderWithSearchParams(new URLSearchParams());

    expect(getInput().value).toBe(newerCanary);
    expect(mockListInputs.at(-1)?.searchEmail).toBe(legacyCanary);
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(replacedUrlsOmitEmail()).toBe(true);
    expect(urlsExposeCanary(legacyCanary)).toBe(false);
    expect(urlsExposeCanary(newerCanary)).toBe(false);

    await blurInput();
    expect(mockListInputs.at(-1)?.searchEmail).toBe(newerCanary);
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(replacedUrlsOmitEmail()).toBe(true);
    expect(urlsExposeCanary(newerCanary)).toBe(false);
  });

  it('preserves the local email filter and strips residual email params on tab changes', async () => {
    const canary = 'tab-canary@example.com';
    await renderWithSearchParams(new URLSearchParams({ email: canary }));
    expect(mockReplace).toHaveBeenCalledTimes(1);

    await clickTab('Completed');

    expect(mockListInputs.at(-1)?.tab).toBe('completed');
    expect(mockListInputs.at(-1)?.searchEmail).toBe(canary);
    expect(getInput().value).toBe(canary);
    expect(mockReplace).toHaveBeenCalledTimes(2);
    const tabUrl = replacedParams();
    expect(tabUrl.get('tab')).toBe('completed');
    expect(tabUrl.has('email')).toBe(false);
    expect(urlsExposeCanary(canary)).toBe(false);
  });

  it('does not navigate when clicking the active tab', async () => {
    await renderWithSearchParams(new URLSearchParams({ tab: 'completed' }));

    await clickTab('Completed');

    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('does not navigate when clicking the active tab after scrubbing a legacy email', async () => {
    const canary = 'active-tab-canary@example.com';
    await renderWithSearchParams(new URLSearchParams({ email: canary }));
    expect(mockReplace).toHaveBeenCalledTimes(1);

    await clickTab('Open');

    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(urlsExposeCanary(canary)).toBe(false);
  });

  async function openCredentialDialog() {
    const button = [...dom.container.querySelectorAll('button')].find(candidate =>
      candidate.textContent?.includes('Substack credential')
    );
    if (!button) throw new Error('Substack credential button missing');
    await act(async () => {
      button.dispatchEvent(new Event('click', { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function closeDialog() {
    const button = [...dom.container.querySelectorAll('button')].find(
      candidate => candidate.textContent === 'Close dialog'
    );
    if (!button) throw new Error('Dialog close button missing');
    await act(async () => {
      button.dispatchEvent(new Event('click', { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function clickDialogButton(label: string) {
    const button = [...dom.container.querySelectorAll('button')].find(
      candidate => candidate.textContent?.trim() === label
    );
    if (!button) throw new Error(`Button ${label} missing`);
    await act(async () => {
      button.dispatchEvent(new Event('click', { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function typeMaterial(value: string) {
    const textarea = dom.container.querySelector<HTMLTextAreaElement>('#substack-material');
    if (!textarea) throw new Error('Substack material textarea missing');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), 'value')?.set;
      if (!setter) throw new Error('Textarea value setter missing');
      setter.call(textarea, value);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function latestRetireCallback() {
    const callback = mockRetireCallbacks.at(-1);
    if (!callback) throw new Error('Retire callback missing');
    return callback;
  }

  async function retireSession() {
    await act(async () => {
      latestRetireCallback()();
      await Promise.resolve();
    });
  }

  function lastQueryOptions(name: string) {
    return mockQueryOptions.filter(options => options.queryKey?.[0] === name).at(-1);
  }

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('clears metadata, cached mutations, and closes the dialog when the session retires', async () => {
    await renderWithSearchParams();
    await openCredentialDialog();

    expect(lastQueryOptions('substackCredential')?.enabled).toBe(true);
    expect(lastQueryOptions('substackCredential')?.gcTime).toBe(0);
    for (const name of [
      'replaceSubstackCredential',
      'testSubstackCredential',
      'deleteSubstackCredential',
    ]) {
      expect(mockMutationOptions.get(name)?.gcTime).toBe(0);
    }

    for (const control of mockMutationControls.values()) {
      control.reset.mockClear();
    }

    await retireSession();

    expect(mockQueryClient.cancelQueries).toHaveBeenCalledWith({
      queryKey: ['substackCredential'],
    });
    expect(mockQueryClient.removeQueries).toHaveBeenCalledWith({
      queryKey: ['substackCredential'],
    });
    expect(mockMutationCache.remove).toHaveBeenCalledTimes(mockMutationEntries.length);
    for (const entry of mockMutationEntries) {
      expect(mockMutationCache.remove).toHaveBeenCalledWith(entry);
    }
    for (const name of [
      'replaceSubstackCredential',
      'testSubstackCredential',
      'deleteSubstackCredential',
    ]) {
      expect(mockMutationControls.get(name)?.reset).toHaveBeenCalled();
    }
    expect(lastQueryOptions('substackCredential')?.enabled).toBe(false);
    expect(dom.container.querySelector('#substack-material')).toBeNull();
  });

  it('removes cached metadata when the credential dialog closes normally', async () => {
    await renderWithSearchParams();
    await openCredentialDialog();
    mockQueryClient.cancelQueries.mockClear();
    mockQueryClient.removeQueries.mockClear();

    await closeDialog();

    expect(mockQueryClient.cancelQueries).toHaveBeenCalledWith({
      queryKey: ['substackCredential'],
    });
    expect(mockQueryClient.removeQueries).toHaveBeenCalledWith({
      queryKey: ['substackCredential'],
    });
    expect(lastQueryOptions('substackCredential')?.enabled).toBe(false);
  });

  it('ignores late store completion after the dialog closes and reopens', async () => {
    await renderWithSearchParams();
    await openCredentialDialog();
    await typeMaterial('connect.sid=first-cookie');

    const deferred = createDeferred<void>();
    const control = mockMutationControls.get('replaceSubstackCredential');
    if (!control) throw new Error('Store mutation missing');
    control.mutateAsync.mockImplementationOnce(() => deferred.promise);

    await clickDialogButton('Store credential');
    await closeDialog();
    await openCredentialDialog();
    await typeMaterial('connect.sid=second-cookie');
    await act(async () => {
      deferred.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const textarea = dom.container.querySelector<HTMLTextAreaElement>('#substack-material');
    expect(textarea?.value).toBe('connect.sid=second-cookie');
    const { toast } = jest.requireMock('sonner') as { toast: { success: jest.Mock } };
    expect(toast.success).not.toHaveBeenCalled();
    expect(mockQueryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('ignores late store credential completion after retirement', async () => {
    await renderWithSearchParams();
    await openCredentialDialog();
    await typeMaterial('connect.sid=synthetic-cookie');

    const deferred = createDeferred<void>();
    const control = mockMutationControls.get('replaceSubstackCredential');
    if (!control) throw new Error('Store mutation missing');
    control.mutateAsync.mockImplementationOnce(() => deferred.promise);

    await clickDialogButton('Store credential');
    await retireSession();
    await act(async () => {
      deferred.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const { toast } = jest.requireMock('sonner') as { toast: { success: jest.Mock } };
    expect(toast.success).not.toHaveBeenCalled();
    expect(mockQueryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('ignores late disconnect completion after the dialog closes and reopens', async () => {
    mockSubstackQueryData = {
      configured: true,
      savedAt: undefined,
      savedByEmail: undefined,
      savedByName: 'operator',
      updatedAt: undefined,
      totpConfigured: false,
    };
    await renderWithSearchParams();
    await openCredentialDialog();

    const deferred = createDeferred<void>();
    const control = mockMutationControls.get('deleteSubstackCredential');
    if (!control) throw new Error('Delete mutation missing');
    control.mutateAsync.mockImplementationOnce(() => deferred.promise);

    await clickDialogButton('Disconnect');
    await closeDialog();
    await openCredentialDialog();
    await typeMaterial('connect.sid=fresh-cookie');
    await act(async () => {
      deferred.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const textarea = dom.container.querySelector<HTMLTextAreaElement>('#substack-material');
    expect(textarea?.value).toBe('connect.sid=fresh-cookie');
    const { toast } = jest.requireMock('sonner') as { toast: { success: jest.Mock } };
    expect(toast.success).not.toHaveBeenCalled();
    expect(mockQueryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('ignores late disconnect completion after retirement', async () => {
    mockSubstackQueryData = {
      configured: true,
      savedAt: undefined,
      savedByEmail: undefined,
      savedByName: 'operator',
      updatedAt: undefined,
      totpConfigured: false,
    };
    await renderWithSearchParams();
    await openCredentialDialog();

    const deferred = createDeferred<void>();
    const control = mockMutationControls.get('deleteSubstackCredential');
    if (!control) throw new Error('Delete mutation missing');
    control.mutateAsync.mockImplementationOnce(() => deferred.promise);

    await clickDialogButton('Disconnect');
    await retireSession();
    await act(async () => {
      deferred.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const { toast } = jest.requireMock('sonner') as { toast: { success: jest.Mock } };
    expect(toast.success).not.toHaveBeenCalled();
    expect(mockQueryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('ignores late test completion after retirement', async () => {
    mockSubstackQueryData = {
      configured: true,
      savedAt: undefined,
      savedByEmail: undefined,
      savedByName: 'operator',
      updatedAt: undefined,
      totpConfigured: false,
    };
    await renderWithSearchParams();
    await openCredentialDialog();

    const deferred = createDeferred<{
      refreshedCookie?: string;
      result: { status: string; totpVerified?: boolean };
    }>();
    const control = mockMutationControls.get('testSubstackCredential');
    if (!control) throw new Error('Test mutation missing');
    control.mutateAsync.mockImplementationOnce(() => deferred.promise);

    await clickDialogButton('Test');
    await retireSession();
    await act(async () => {
      deferred.resolve({
        refreshedCookie: 'connect.sid=refreshed-cookie',
        result: { status: 'healthy', totpVerified: false },
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    const { toast } = jest.requireMock('sonner') as {
      toast: { success: jest.Mock; error: jest.Mock };
    };
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(mockQueryClient.invalidateQueries).not.toHaveBeenCalled();
  });
});
