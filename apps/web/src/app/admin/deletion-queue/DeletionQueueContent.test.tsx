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
const mockParsedEntries: {
  value: Array<{ email?: string; pylonTicket?: string }>;
} = { value: [] };
const mockPreviewResult: { value: unknown } = {
  value: { accepted: [], rejected: [] },
};
const mockSubmitResult: { value: unknown } = { value: [] };
const mockPreviewMutateAsync = jest.fn<(input: unknown) => Promise<unknown>>();
const mockSubmitMutateAsync = jest.fn<(input: unknown) => Promise<unknown>>();
const mockInvalidateQueries = jest.fn<(filters?: unknown) => Promise<void>>();
const mockToastError = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastInfo = jest.fn();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  usePathname: () => '/admin/deletion-queue',
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      userDeletionQueue: {
        summary: { queryOptions: () => ({ queryKey: ['summary'] }), queryFilter: () => ({}) },
        list: {
          queryOptions: (input: (typeof mockListInputs)[number]) => {
            mockListInputs.push(input);
            return { queryKey: ['list', input] };
          },
          queryFilter: () => ({}),
        },
        attentionGroups: {
          queryOptions: () => ({ queryKey: ['attentionGroups'] }),
          queryFilter: () => ({}),
        },
        preview: { mutationOptions: () => ({ mutationKey: ['preview'] }) },
        submit: { mutationOptions: () => ({ mutationKey: ['submit'] }) },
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
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
  useMutation: (options?: { mutationKey?: string[] }) => {
    const key = options?.mutationKey?.[0];
    return {
      mutate: jest.fn(),
      mutateAsync:
        key === 'preview'
          ? mockPreviewMutateAsync
          : key === 'submit'
            ? mockSubmitMutateAsync
            : jest.fn(),
      isPending: false,
      reset: jest.fn(),
      error: null,
    };
  },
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
  toast: { error: mockToastError, success: mockToastSuccess, info: mockToastInfo },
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
  parseDeletionEntries: (text: string) => (text.trim() ? mockParsedEntries.value : []),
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
  Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
    open ? createElement('div', null, children) : null,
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

jest.mock('@/components/ui/textarea', () => ({
  Textarea: ({ onChange, ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement>) =>
    createElement('textarea', { ...props, onInput: onChange }),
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
});

describe('DeletionQueueContent add requests dialog', () => {
  let Content: typeof DeletionQueueContentComponent;
  let root: Root;

  function findButton(label: string) {
    const button = [...dom.container.querySelectorAll('button')].find(
      candidate => candidate.textContent?.trim() === label
    );
    if (!button) throw new Error(`Button ${label} missing`);
    return button;
  }

  async function renderContent() {
    await act(async () => {
      root.render(createElement(Content));
      await Promise.resolve();
    });
  }

  async function clickButton(label: string) {
    await act(async () => {
      findButton(label).dispatchEvent(new Event('click', { bubbles: true }));
      await Promise.resolve();
    });
  }

  async function typeEntries(value: string) {
    const textarea = dom.container.querySelector<HTMLTextAreaElement>('#deletion-entries');
    if (!textarea) throw new Error('Entries textarea missing');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), 'value')?.set;
      if (!setter) throw new Error('Textarea value setter missing');
      setter.call(textarea, value);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  beforeEach(async () => {
    mockSearchParams = new URLSearchParams();
    mockReplace.mockClear();
    mockPush.mockClear();
    mockListInputs.length = 0;
    mockTabsState.onValueChange = undefined;
    mockParsedEntries.value = [];
    mockPreviewResult.value = { accepted: [], rejected: [] };
    mockSubmitResult.value = [];
    mockPreviewMutateAsync.mockReset();
    mockPreviewMutateAsync.mockImplementation(async () => mockPreviewResult.value);
    mockSubmitMutateAsync.mockReset();
    mockSubmitMutateAsync.mockImplementation(async () => mockSubmitResult.value);
    mockInvalidateQueries.mockReset();
    mockInvalidateQueries.mockResolvedValue(undefined);
    mockToastError.mockClear();
    mockToastSuccess.mockClear();
    mockToastInfo.mockClear();
    const { createRoot } = await import('react-dom/client');
    const { DeletionQueueContent } = await import('./DeletionQueueContent');
    Content = DeletionQueueContent;
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('forwards previewed user IDs for emails and omits them for tickets', async () => {
    mockParsedEntries.value = [
      { email: 'person@example.com' },
      { email: 'absent@example.com' },
      { pylonTicket: '#123' },
    ] as Array<{ email: string; pylonTicket?: string }>;
    mockPreviewResult.value = {
      accepted: [
        {
          ok: true,
          email: 'person@example.com',
          pylonTicket: null,
          warnings: [],
          userId: 'user-1',
        },
        {
          ok: true,
          email: 'absent@example.com',
          pylonTicket: null,
          warnings: [],
          userId: null,
        },
        {
          ok: true,
          email: '',
          pylonTicket: '#123',
          warnings: [],
          userId: null,
        },
      ],
      rejected: [],
    };
    mockSubmitResult.value = [
      { status: 'enqueued', requestId: 'request-1' },
      { status: 'enqueued', requestId: 'request-2' },
      { status: 'enqueued', requestId: 'request-3' },
    ];
    await renderContent();
    await clickButton('Add requests');
    await typeEntries('person@example.com\nabsent@example.com\n#123');
    await clickButton('Preview');
    await clickButton('Confirm submit');

    expect(mockSubmitMutateAsync).toHaveBeenCalledTimes(1);
    const payload = mockSubmitMutateAsync.mock.calls[0]?.[0] as {
      entries: Array<Record<string, unknown>>;
    };
    expect(payload.entries).toEqual([
      {
        email: 'person@example.com',
        pylonTicket: undefined,
        trustedUserId: 'user-1',
      },
      {
        email: 'absent@example.com',
        pylonTicket: undefined,
        trustedUserId: null,
      },
      {
        email: '',
        pylonTicket: '#123',
      },
    ]);
    expect(payload.entries[2]).not.toHaveProperty('trustedUserId');
    expect(mockToastSuccess).toHaveBeenCalledWith('Requests submitted');
  });

  it('keeps the dialog open and clears stale preview on invalid submit', async () => {
    mockParsedEntries.value = [{ email: 'person@example.com' }];
    mockPreviewResult.value = {
      accepted: [
        {
          ok: true,
          email: 'person@example.com',
          pylonTicket: null,
          warnings: [],
          userId: 'user-1',
        },
      ],
      rejected: [],
    };
    mockSubmitResult.value = [{ status: 'invalid', code: 'user_hint_mismatch' }];
    await renderContent();
    await clickButton('Add requests');
    await typeEntries('person@example.com');
    await clickButton('Preview');
    expect(dom.container.textContent).toContain('Accepted (1)');

    await clickButton('Confirm submit');

    expect(mockToastError).toHaveBeenCalledWith(expect.stringContaining('user_hint_mismatch'));
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).toHaveBeenCalled();
    const textarea = dom.container.querySelector<HTMLTextAreaElement>('#deletion-entries');
    expect(textarea?.value).toBe('person@example.com');
    expect(dom.container.textContent).not.toContain('Accepted (1)');
    expect(findButton('Confirm submit')).toBeDefined();
  });
});
