/**
 * BulkCreditsTab derives its UI from the match/grant mutations and guards async
 * completions with a batch identity. These tests drive the real component with a real
 * QueryClient and controllable mutations/FileReader to prove stale responses and
 * out-of-order file reads cannot overwrite the active CSV batch.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import type { createRoot as CreateRoot, Root } from 'react-dom/client';
import type {
  QueryClient as QueryClientType,
  QueryClientProvider as QueryClientProviderType,
} from '@tanstack/react-query';
import type { toast as toastType } from 'sonner';
import React, { act, createElement } from 'react';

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
  const globals = globalThis as unknown as Record<string, unknown>;
  Object.assign(globals, {
    window,
    self: window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  document.oninput = null;
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();

type MatchResult = {
  matched: { email: string; userId: string; userName: string | null }[];
  unmatched: { email: string }[];
};

type GrantResult = {
  email: string;
  userId: string;
  success: boolean;
  error?: string;
}[];

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const matchRequests: Deferred<MatchResult>[] = [];
const grantRequests: Deferred<GrantResult>[] = [];

jest.mock('sonner', () => ({
  toast: {
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

jest.mock('@/lib/admin-csv', () => ({
  ...(jest.requireActual('@/lib/admin-csv') as Record<string, unknown>),
  downloadCsv: jest.fn(),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      bulkUserCredits: {
        matchUsers: {
          mutationOptions: () => ({
            mutationFn: () => {
              const deferred = createDeferred<MatchResult>();
              matchRequests.push(deferred);
              return deferred.promise;
            },
          }),
        },
        grantBulkCredits: {
          mutationOptions: () => ({
            mutationFn: () => {
              const deferred = createDeferred<GrantResult>();
              grantRequests.push(deferred);
              return deferred.promise;
            },
          }),
        },
      },
    },
  }),
}));

jest.mock('@/app/admin/useAdminCreditManagementPermission', () => ({
  useAdminCreditManagementPermission: () => ({ canManageCredits: true }),
}));

jest.mock('@/app/admin/components/AdminPage', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}));

jest.mock('@/app/admin/components/KiloclawExtendTrial', () => ({
  KiloclawExtendTrial: () => null,
}));

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: () => {} }),
  usePathname: () => '/admin/bulk-credits',
}));

type MockFileReaderInstance = {
  result: string | null;
  onload: ((event: { target: { result: string | null } }) => void) | null;
  readAsText: (file: { content: string }) => void;
  complete: () => void;
};

const fileReaders: MockFileReaderInstance[] = [];

class MockFileReader implements MockFileReaderInstance {
  result: string | null = null;
  onload: ((event: { target: { result: string | null } }) => void) | null = null;
  private content = '';

  readAsText(file: { content: string }) {
    this.content = file.content;
    fileReaders.push(this);
  }

  complete() {
    this.result = this.content;
    this.onload?.({ target: { result: this.result } });
  }
}

(globalThis as unknown as Record<string, unknown>).FileReader = MockFileReader;

type TabModules = {
  createRoot: typeof CreateRoot;
  QueryClient: typeof QueryClientType;
  QueryClientProvider: typeof QueryClientProviderType;
  BulkCreditsTab: () => React.ReactElement | null;
  toast: typeof toastType;
  downloadCsv: unknown;
};

async function loadModules(): Promise<TabModules> {
  const [reactDom, reactQuery, page, sonner, adminCsv] = await Promise.all([
    import('react-dom/client'),
    import('@tanstack/react-query'),
    import('./BulkCreditsTab'),
    import('sonner'),
    import('@/lib/admin-csv'),
  ]);
  return {
    createRoot: reactDom.createRoot,
    QueryClient: reactQuery.QueryClient,
    QueryClientProvider: reactQuery.QueryClientProvider,
    BulkCreditsTab: page.BulkCreditsTab,
    toast: sonner.toast,
    downloadCsv: adminCsv.downloadCsv,
  };
}

async function renderTab() {
  const mods = await loadModules();
  const queryClient = new mods.QueryClient({
    defaultOptions: { mutations: { retry: false, gcTime: Infinity } },
  });
  const root: Root = mods.createRoot(dom.container);
  await act(async () => {
    root.render(
      createElement(
        mods.QueryClientProvider,
        { client: queryClient },
        createElement(mods.BulkCreditsTab)
      )
    );
  });
  return { ...mods, root, container: dom.container };
}

function uploadCsv(container: HTMLElement, content: string) {
  const input = container.querySelector('input[type="file"]');
  if (!input) throw new Error('Missing file input');
  Object.defineProperty(input, 'files', {
    value: [{ name: 'batch.csv', content }],
    configurable: true,
  });
  act(() => {
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
}

function completeReader(index: number) {
  const reader = fileReaders[index];
  if (!reader) throw new Error(`Missing file reader ${index}`);
  act(() => reader.complete());
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(candidate =>
    candidate.textContent?.includes(label)
  );
  if (!button) throw new Error(`Missing button containing "${label}"`);
  return button;
}

async function click(button: HTMLButtonElement) {
  await act(async () => {
    button.click();
    await new Promise(resolve => setTimeout(resolve, 25));
  });
}

function setInputValue(container: HTMLElement, selector: string, value: string) {
  const input = container.querySelector(selector) as HTMLInputElement | null;
  if (!input) throw new Error(`Missing input ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(
    dom.window.HTMLInputElement.prototype,
    'value'
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
}

async function settle<T>(deferred: Deferred<T>, value: T) {
  await act(async () => {
    deferred.resolve(value);
    await new Promise(resolve => setTimeout(resolve, 25));
  });
}

async function reject<T>(deferred: Deferred<T>, error: Error) {
  await act(async () => {
    deferred.reject(error);
    await new Promise(resolve => setTimeout(resolve, 25));
  });
}

let rendered!: Awaited<ReturnType<typeof renderTab>>;

beforeEach(async () => {
  matchRequests.length = 0;
  grantRequests.length = 0;
  fileReaders.length = 0;
  if (rendered) {
    await act(async () => rendered.root.unmount());
  }
  dom.container.innerHTML = '';
  jest.clearAllMocks();
  rendered = await renderTab();
});

describe('BulkCreditsTab batch isolation', () => {
  it('ignores a stale match response after a new CSV is uploaded', async () => {
    const { container, toast } = rendered;

    uploadCsv(container, 'first@example.com\n');
    completeReader(0);
    await click(findButton(container, 'Match 1 Emails to Users'));
    expect(matchRequests).toHaveLength(1);

    uploadCsv(container, 'second@example.com\n');
    completeReader(1);

    await settle(matchRequests[0], {
      matched: [{ email: 'first@example.com', userId: 'user-1', userName: null }],
      unmatched: [],
    });

    expect(container.textContent).not.toContain('Matched Users');
    expect(container.textContent).toContain('second@example.com');
    expect(container.textContent).toContain('Match 1 Emails to Users');
    expect(toast.success).not.toHaveBeenCalled();

    await click(findButton(container, 'Match 1 Emails to Users'));
    await settle(matchRequests[1], {
      matched: [{ email: 'second@example.com', userId: 'user-2', userName: 'Second' }],
      unmatched: [],
    });

    expect(container.textContent).toContain('Matched Users (1)');
    expect(container.textContent).toContain('second@example.com');
    expect(toast.success).toHaveBeenCalledWith('All 1 emails matched to users');
  });

  it('ignores a stale match response after Clear', async () => {
    const { container, toast } = rendered;

    uploadCsv(container, 'first@example.com\n');
    completeReader(0);
    await click(findButton(container, 'Match 1 Emails to Users'));
    await click(findButton(container, 'Clear'));

    await settle(matchRequests[0], {
      matched: [{ email: 'first@example.com', userId: 'user-1', userName: null }],
      unmatched: [],
    });

    expect(container.textContent).not.toContain('Matched Users');
    expect(container.textContent).not.toContain('first@example.com');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('disables batch-changing actions while a grant is pending', async () => {
    const { container, toast } = rendered;

    uploadCsv(container, 'first@example.com\n');
    completeReader(0);
    await click(findButton(container, 'Match 1 Emails to Users'));
    await settle(matchRequests[0], {
      matched: [{ email: 'first@example.com', userId: 'user-1', userName: null }],
      unmatched: [],
    });

    setInputValue(container, '#amount', '10');
    await click(findButton(container, 'Send Credits to 1 Users'));
    expect(grantRequests).toHaveLength(1);

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput.disabled).toBe(true);
    expect(findButton(container, 'Clear & Start Over').disabled).toBe(true);

    await settle(grantRequests[0], [
      { email: 'first@example.com', userId: 'user-1', success: true },
    ]);

    expect(container.textContent).toContain('Credit Results');
    expect(toast.success).toHaveBeenCalledWith('Successfully added credits to 1 accounts');
    expect(findButton(container, 'Clear & Upload New').disabled).toBe(false);
  });

  it('suppresses stale match errors and reports active-batch match errors', async () => {
    const { container, toast } = rendered;

    uploadCsv(container, 'first@example.com\n');
    completeReader(0);
    await click(findButton(container, 'Match 1 Emails to Users'));

    uploadCsv(container, 'second@example.com\n');
    completeReader(1);
    await reject(matchRequests[0], new Error('stale match failed'));
    expect(toast.error).not.toHaveBeenCalled();

    await click(findButton(container, 'Match 1 Emails to Users'));
    await reject(matchRequests[1], new Error('active match failed'));
    expect(toast.error).toHaveBeenCalledWith('active match failed');
  });

  it('keeps the grant batch until the pending grant settles, then allows clearing', async () => {
    const { container, toast } = rendered;

    uploadCsv(container, 'first@example.com\n');
    completeReader(0);
    await click(findButton(container, 'Match 1 Emails to Users'));
    await settle(matchRequests[0], {
      matched: [{ email: 'first@example.com', userId: 'user-1', userName: null }],
      unmatched: [],
    });

    setInputValue(container, '#amount', '10');
    await click(findButton(container, 'Send Credits to 1 Users'));
    await click(findButton(container, 'Clear & Start Over'));
    expect(container.textContent).toContain('Matched Users (1)');

    await reject(grantRequests[0], new Error('grant failed'));
    expect(toast.error).toHaveBeenCalledWith('grant failed');
    expect(findButton(container, 'Clear & Start Over').disabled).toBe(false);

    await click(findButton(container, 'Clear & Start Over'));
    expect(container.textContent).not.toContain('Matched Users');
  });

  it('keeps matching, granting, and CSV export working for the active batch', async () => {
    const { container, toast, downloadCsv } = rendered;

    uploadCsv(container, 'first@example.com\n');
    completeReader(0);
    await click(findButton(container, 'Match 1 Emails to Users'));
    await settle(matchRequests[0], {
      matched: [{ email: 'first@example.com', userId: 'user-1', userName: null }],
      unmatched: [],
    });

    setInputValue(container, '#amount', '10');
    await click(findButton(container, 'Send Credits to 1 Users'));
    await settle(grantRequests[0], [
      { email: 'first@example.com', userId: 'user-1', success: true },
    ]);

    expect(container.textContent).toContain('Credit Results');
    expect(toast.success).toHaveBeenCalledWith('Successfully added credits to 1 accounts');

    await click(findButton(container, 'Export Successful'));
    expect(downloadCsv).toHaveBeenCalledWith('email\nfirst@example.com', 'successful-credits.csv');
  });

  it('escapes formula-like unmatched emails in CSV exports', async () => {
    const { container, downloadCsv } = rendered;

    uploadCsv(container, 'first@example.com\n');
    completeReader(0);
    await click(findButton(container, 'Match 1 Emails to Users'));
    await settle(matchRequests[0], {
      matched: [{ email: 'first@example.com', userId: 'user-1', userName: null }],
      unmatched: [{ email: '+cmd@example.com' }, { email: '-flag@example.com' }],
    });

    await click(findButton(container, 'Download Unmatched'));
    expect(downloadCsv).toHaveBeenCalledWith(
      "email\n'+cmd@example.com\n'-flag@example.com",
      'unmatched-emails.csv'
    );
  });

  it('ignores out-of-order FileReader completions', async () => {
    const { container } = rendered;

    uploadCsv(container, 'first@example.com\n');
    uploadCsv(container, 'second@example.com\n');

    completeReader(1);
    completeReader(0);

    expect(container.textContent).toContain('second@example.com');
    expect(container.textContent).not.toContain('first@example.com');
    expect(container.textContent).toContain('Found 1 email in CSV');
  });

  it('clears matched users and ignores late results after a peer-tab sign-out notice', async () => {
    const { container, toast } = rendered;
    const signOutValue = JSON.stringify({
      event: 'session',
      data: { trigger: 'signout' },
      timestamp: 1,
    });
    const dispatchStorage = (key: string, newValue: string, storageArea: unknown = null) => {
      act(() => {
        const event = new dom.window.Event('storage');
        Object.assign(event, { key, newValue, storageArea });
        dom.window.dispatchEvent(event);
      });
    };

    uploadCsv(container, 'first@example.com\n');
    completeReader(0);
    await click(findButton(container, 'Match 1 Emails to Users'));
    await settle(matchRequests[0], {
      matched: [{ email: 'first@example.com', userId: 'user-1', userName: 'First' }],
      unmatched: [],
    });
    expect(container.textContent).toContain('Matched Users (1)');
    expect(container.textContent).toContain('first@example.com');

    dispatchStorage('unrelated-key', 'value');
    dispatchStorage('nextauth.message', signOutValue, {});
    expect(container.textContent).toContain('Matched Users (1)');
    expect(container.textContent).toContain('first@example.com');

    setInputValue(container, '#amount', '10');
    await click(findButton(container, 'Send Credits to 1 Users'));
    expect(grantRequests).toHaveLength(1);

    dispatchStorage('nextauth.message', signOutValue);
    expect(container.textContent).toBe('');

    await settle(grantRequests[0], [
      { email: 'first@example.com', userId: 'user-1', success: true },
    ]);
    expect(container.textContent).toBe('');
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});
