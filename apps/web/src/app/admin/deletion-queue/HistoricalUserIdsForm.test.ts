import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient, QueryClientProvider, type UseMutationOptions } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { RootRouter } from '@/routers/root-router';
import type { HistoricalUserIdsForm as HistoricalUserIdsFormComponent } from './HistoricalUserIdsForm';

const MOCK_HISTORICAL_MAX_BATCH_SIZE = 5;
const MOCK_HISTORICAL_MAX_USER_ID_LENGTH = 1500;

jest.mock('@kilocode/web-shared/lib/user/deletion-queue/deletion-constants', () => {
  const modulePath = '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
  return {
    ...jest.requireActual<Record<string, unknown>>(modulePath),
    USER_DELETION_HISTORICAL_MAX_BATCH_SIZE: MOCK_HISTORICAL_MAX_BATCH_SIZE,
    USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH: MOCK_HISTORICAL_MAX_USER_ID_LENGTH,
  };
});

type HistoricalResults =
  inferRouterOutputs<RootRouter>['admin']['userDeletionQueue']['previewHistoricalUsers'];
type HistoricalInput = { userIds: string[] };
type HistoricalMutationOptions = UseMutationOptions<HistoricalResults, Error, HistoricalInput>;

const mockPreview = jest.fn<(input: HistoricalInput) => Promise<HistoricalResults>>();
const mockSubmit = jest.fn<(input: HistoricalInput) => Promise<HistoricalResults>>();
const mockToast = { success: jest.fn(), error: jest.fn() };
let mockViewerStatus = 'authenticated';
let mockKiloUserId = 'user-1';
let mockViewerAttempt = 'attempt-1';
let mockViewerSession = 'session-1';

const mockTrpc = {
  admin: {
    userDeletionQueue: {
      previewHistoricalUsers: {
        mutationOptions: (options?: HistoricalMutationOptions) => ({
          ...options,
          mutationFn: mockPreview,
        }),
      },
      submitHistoricalUsers: {
        mutationOptions: (options?: HistoricalMutationOptions) => ({
          ...options,
          mutationFn: mockSubmit,
        }),
      },
    },
  },
};

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ status: mockViewerStatus, kiloUserId: mockKiloUserId }),
  useUtsBrowserStatus: () => ({
    viewerAttempt: mockViewerAttempt,
    viewerSession: mockViewerSession,
  }),
}));

jest.mock('sonner', () => ({ toast: mockToast }));

jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: ComponentProps<'a'>) => createElement('a', props),
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location: new URL('http://localhost/') }
  );
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  document.oninput = null;
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    HTMLButtonElement: window.HTMLButtonElement,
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
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

async function advanceTime(milliseconds: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(milliseconds);
  });
}

async function settle(action: () => void) {
  await act(async () => {
    action();
    await jest.advanceTimersByTimeAsync(0);
  });
}

describe('HistoricalUserIdsForm', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let queryClient: QueryClient;
  let createRoot: typeof createReactRoot;
  let HistoricalUserIdsForm: typeof HistoricalUserIdsFormComponent;
  const onSubmitted = jest.fn<() => void>();
  const onSubmittingChange = jest.fn<(submitting: boolean) => void>();

  function renderForm() {
    act(() => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(HistoricalUserIdsForm, { onSubmitted, onSubmittingChange })
        )
      );
    });
  }

  function mountForm() {
    root = createRoot(dom.container);
    renderForm();
  }

  function textarea() {
    const input = dom.container.querySelector('textarea');
    if (!input) throw new Error('User IDs textarea missing');
    return input;
  }

  function editText(value: string) {
    const input = textarea();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Textarea value setter missing');
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function findButton(text: string) {
    return Array.from(dom.container.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === text
    );
  }

  function button(text: string) {
    const found = findButton(text);
    if (!found) throw new Error(`Button missing: ${text}`);
    return found;
  }

  function resultText() {
    return dom.container.querySelector('ul')?.textContent ?? '';
  }

  function errorText() {
    return dom.container.querySelector('#historical-deletion-error')?.textContent ?? '';
  }

  async function dispatchPeerSignOut() {
    await act(async () => {
      const event = new Event('storage');
      Object.defineProperty(event, 'key', { value: 'nextauth.message' });
      Object.defineProperty(event, 'newValue', {
        value: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
      });
      window.dispatchEvent(event);
      await jest.advanceTimersByTimeAsync(0);
    });
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockPreview.mockReset().mockResolvedValue([]);
    mockSubmit.mockReset().mockResolvedValue([]);
    mockViewerStatus = 'authenticated';
    mockKiloUserId = 'user-1';
    mockViewerAttempt = 'attempt-1';
    mockViewerSession = 'session-1';
    dom = installDom();
    ({ createRoot } = await import('react-dom/client'));
    ({ HistoricalUserIdsForm } = await import('./HistoricalUserIdsForm'));
    queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false, gcTime: Infinity } },
    });
    mountForm();
  });

  afterEach(() => {
    try {
      act(() => root?.unmount());
      queryClient?.clear();
    } finally {
      try {
        dom?.cleanup();
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    }
  });

  it('checks only the latest IDs after 400 ms of inactivity without submitting', async () => {
    const preview = Promise.withResolvers<HistoricalResults>();
    mockPreview.mockReturnValueOnce(preview.promise);
    expect(findButton('Preview user IDs')).toBeUndefined();
    expect(findButton('Retry check')).toBeUndefined();
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    await advanceTime(1000);
    expect(mockPreview).not.toHaveBeenCalled();

    editText('obsolete-user');
    await advanceTime(399);
    editText(' oauth/Current \n\noauth/Current\noauth/current ');
    await advanceTime(399);
    expect(mockPreview).not.toHaveBeenCalled();
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    await advanceTime(1);
    expect(mockPreview.mock.calls.map(([input]) => input)).toEqual([
      { userIds: ['oauth/Current', 'oauth/current'] },
    ]);
    await advanceTime(1);
    expect(textarea().disabled).toBe(false);
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    expect(dom.container.querySelector('[aria-live="polite"]')?.textContent).toContain(
      'Checking user IDs'
    );

    await settle(() =>
      preview.resolve([
        { userId: 'oauth/Current', status: 'eligible' },
        { userId: 'oauth/current', status: 'refused', code: 'user_not_found' },
      ])
    );
    expect(button('Confirm ID-only cleanup').disabled).toBe(false);
    expect(resultText()).toContain('User ID not found.');
    expect(findButton('Retry check')).toBeUndefined();
    await advanceTime(1200);
    expect(mockPreview).toHaveBeenCalledTimes(1);
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(onSubmittingChange).not.toHaveBeenCalled();
  });

  it('derives the batch and length limits from shared constants', async () => {
    const modulePath = '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
    const actualConstants =
      jest.requireActual<
        Record<
          'USER_DELETION_HISTORICAL_MAX_BATCH_SIZE' | 'USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH',
          number
        >
      >(modulePath);
    expect(actualConstants.USER_DELETION_HISTORICAL_MAX_BATCH_SIZE).toBe(100);
    expect(actualConstants.USER_DELETION_HISTORICAL_MAX_USER_ID_LENGTH).toBe(1024);

    const helpText = dom.container.querySelector('#historical-deletion-help')?.textContent ?? '';
    expect(helpText).toContain(`Up to ${MOCK_HISTORICAL_MAX_BATCH_SIZE} IDs`);

    editText(
      Array.from({ length: MOCK_HISTORICAL_MAX_BATCH_SIZE }, (_, index) => `user-${index}`).join(
        '\n'
      )
    );
    expect(errorText()).toBe('');

    editText('x'.repeat(MOCK_HISTORICAL_MAX_USER_ID_LENGTH));
    expect(errorText()).toBe('');
  });

  it('cancels cleared input and removes eligibility for empty or invalid edits', async () => {
    editText('abandoned-user');
    await advanceTime(399);
    editText(' \n ');
    await advanceTime(1000);
    expect(mockPreview).not.toHaveBeenCalled();

    mockPreview.mockResolvedValueOnce([{ userId: 'eligible-user', status: 'eligible' }]);
    editText('eligible-user');
    await advanceTime(401);
    expect(button('Confirm ID-only cleanup').disabled).toBe(false);

    for (const [text, message] of [
      [
        Array.from(
          { length: MOCK_HISTORICAL_MAX_BATCH_SIZE + 1 },
          (_, index) => `user-${index}`
        ).join('\n'),
        `Paste no more than ${MOCK_HISTORICAL_MAX_BATCH_SIZE} unique user IDs at a time.`,
      ],
      [
        'x'.repeat(MOCK_HISTORICAL_MAX_USER_ID_LENGTH + 1),
        `Each user ID must be at most ${MOCK_HISTORICAL_MAX_USER_ID_LENGTH.toLocaleString('en-US')} characters.`,
      ],
      ['', ''],
    ]) {
      editText(text);
      expect(resultText()).toBe('');
      expect(button('Confirm ID-only cleanup').disabled).toBe(true);
      expect(errorText()).toBe(message);
      expect(textarea().getAttribute('aria-invalid')).toBe(String(Boolean(message)));
      expect(findButton('Retry check')).toBeUndefined();
      await advanceTime(1000);
    }
    expect(mockPreview).toHaveBeenCalledTimes(1);

    mockPreview.mockRejectedValueOnce(new Error('Previous check failed'));
    editText('failed-check');
    await advanceTime(401);
    expect(errorText()).toBe('Previous check failed');
    editText('');
    expect(errorText()).toBe('');
    expect(findButton('Retry check')).toBeUndefined();
    await advanceTime(1000);
    expect(mockPreview).toHaveBeenCalledTimes(2);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it.each(['success', 'error'] as const)(
    'ignores stale preview %s during debounce and after newer results',
    async outcome => {
      const first = Promise.withResolvers<HistoricalResults>();
      const second = Promise.withResolvers<HistoricalResults>();
      const current = Promise.withResolvers<HistoricalResults>();
      mockPreview
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockReturnValueOnce(current.promise);
      editText('first-user');
      await advanceTime(401);
      expect(textarea().disabled).toBe(false);
      editText('second-user');
      await settle(() => {
        if (outcome === 'success') first.resolve([{ userId: 'first-user', status: 'eligible' }]);
        else first.reject(new Error('First preview failed'));
      });
      expect(resultText()).toBe('');
      expect(errorText()).toBe('');
      expect(button('Confirm ID-only cleanup').disabled).toBe(true);
      expect(findButton('Retry check')).toBeUndefined();
      expect(mockPreview).toHaveBeenCalledTimes(1);

      await advanceTime(401);
      editText('current-user');
      await advanceTime(401);
      await settle(() => current.resolve([{ userId: 'current-user', status: 'eligible' }]));
      await settle(() => {
        if (outcome === 'success') second.resolve([{ userId: 'second-user', status: 'eligible' }]);
        else second.reject(new Error('Second preview failed'));
      });
      expect(mockPreview.mock.calls.map(([input]) => input.userIds)).toEqual([
        ['first-user'],
        ['second-user'],
        ['current-user'],
      ]);
      expect(resultText()).toContain('current-user');
      expect(resultText()).not.toContain('first-user');
      expect(resultText()).not.toContain('second-user');
      expect(errorText()).toBe('');
      expect(findButton('Retry check')).toBeUndefined();
      expect(button('Confirm ID-only cleanup').disabled).toBe(false);
      expect(mockSubmit).not.toHaveBeenCalled();
      expect(mockToast.error).not.toHaveBeenCalled();
    }
  );

  it('cancels its debounce on unmount and ignores in-flight success and error', async () => {
    editText('never-checked');
    await advanceTime(399);
    act(() => root.unmount());
    await advanceTime(1000);
    expect(mockPreview).not.toHaveBeenCalled();

    mountForm();
    const first = Promise.withResolvers<HistoricalResults>();
    const second = Promise.withResolvers<HistoricalResults>();
    mockPreview.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    editText('first-user');
    await advanceTime(401);
    editText('second-user');
    await advanceTime(401);
    act(() => root.unmount());
    await settle(() => {
      first.resolve([{ userId: 'first-user', status: 'eligible' }]);
      second.reject(new Error('Unmounted preview failed'));
    });
    await advanceTime(1000);
    expect(dom.container.textContent).toBe('');
    expect(mockPreview).toHaveBeenCalledTimes(2);
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(onSubmittingChange).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();

    mountForm();
    expect(textarea().value).toBe('');
    expect(resultText()).toBe('');
    expect(errorText()).toBe('');
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
  });

  it('retries a preview error for unchanged IDs using the same debounce', async () => {
    const retry = Promise.withResolvers<HistoricalResults>();
    mockPreview
      .mockRejectedValueOnce(new Error('Preview temporarily unavailable'))
      .mockReturnValueOnce(retry.promise);
    editText('retry-user');
    await advanceTime(401);
    expect(errorText()).toBe('Preview temporarily unavailable');
    expect(textarea().getAttribute('aria-describedby')).toContain('historical-deletion-error');
    expect(
      textarea().parentElement?.contains(dom.container.querySelector('#historical-deletion-error'))
    ).toBe(true);
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    expect(findButton('Preview user IDs')).toBeUndefined();

    act(() => button('Retry check').click());
    expect(errorText()).toBe('');
    expect(resultText()).toBe('');
    expect(textarea().value).toBe('retry-user');
    expect(findButton('Retry check')).toBeUndefined();
    await advanceTime(399);
    expect(mockPreview).toHaveBeenCalledTimes(1);
    await advanceTime(1);
    expect(mockPreview.mock.calls.map(([input]) => input)).toEqual([
      { userIds: ['retry-user'] },
      { userIds: ['retry-user'] },
    ]);
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    await settle(() => retry.resolve([{ userId: 'retry-user', status: 'eligible' }]));
    expect(errorText()).toBe('');
    expect(button('Confirm ID-only cleanup').disabled).toBe(false);
    expect(findButton('Retry check')).toBeUndefined();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('requires a debounced recheck and fresh confirmation after a submit error', async () => {
    mockPreview.mockResolvedValue([{ userId: 'retry-user', status: 'eligible' }]);
    mockSubmit.mockRejectedValueOnce(new Error('Queue temporarily unavailable'));
    editText('retry-user');
    await advanceTime(401);
    act(() => button('Confirm ID-only cleanup').click());
    await advanceTime(0);
    expect(errorText()).toBe('Queue temporarily unavailable');
    expect(resultText()).toBe('');
    expect(textarea().disabled).toBe(false);
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(onSubmittingChange.mock.calls).toEqual([[true], [false]]);

    act(() => button('Retry check').click());
    expect(errorText()).toBe('');
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    await advanceTime(399);
    expect(mockPreview).toHaveBeenCalledTimes(1);
    await advanceTime(2);
    expect(mockPreview.mock.calls.map(([input]) => input.userIds)).toEqual([
      ['retry-user'],
      ['retry-user'],
    ]);
    expect(button('Confirm ID-only cleanup').disabled).toBe(false);
    expect(findButton('Retry check')).toBeUndefined();
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });

  it('offers rechecks for per-ID failures in both preview and queue outcomes', async () => {
    mockPreview
      .mockResolvedValueOnce([{ userId: 'failed-user', status: 'failed' }])
      .mockResolvedValueOnce([{ userId: 'failed-user', status: 'eligible' }])
      .mockResolvedValueOnce([{ userId: 'failed-user', status: 'eligible' }]);
    mockSubmit.mockResolvedValueOnce([{ userId: 'failed-user', status: 'failed' }]);
    editText('failed-user');
    await advanceTime(401);
    expect(resultText()).toContain('Could not confirm the result.');
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    act(() => button('Retry check').click());
    expect(resultText()).toBe('');
    await advanceTime(399);
    expect(mockPreview).toHaveBeenCalledTimes(1);
    await advanceTime(2);
    expect(findButton('Retry check')).toBeUndefined();
    expect(button('Confirm ID-only cleanup').disabled).toBe(false);
    expect(mockSubmit).not.toHaveBeenCalled();

    act(() => button('Confirm ID-only cleanup').click());
    await advanceTime(0);
    expect(dom.container.textContent).toContain('Queue results');
    expect(resultText()).toContain('Could not confirm the result.');
    act(() => button('Retry check').click());
    expect(resultText()).toBe('');
    expect(dom.container.textContent).not.toContain('Queue results');
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    await advanceTime(399);
    expect(mockPreview).toHaveBeenCalledTimes(2);
    await advanceTime(2);
    expect(mockPreview.mock.calls.map(([input]) => input.userIds)).toEqual([
      ['failed-user'],
      ['failed-user'],
      ['failed-user'],
    ]);
    expect(button('Confirm ID-only cleanup').disabled).toBe(false);
    expect(findButton('Retry check')).toBeUndefined();
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });

  it.each([
    { userId: 'changed-user', status: 'refused', code: 'live_subscription' },
    { userId: 'changed-user', status: 'failed' },
  ] satisfies HistoricalResults)(
    'reports $status submission outcomes as queue errors',
    async outcome => {
      mockPreview.mockResolvedValueOnce([
        { userId: 'eligible-user', status: 'eligible' },
        { userId: 'changed-user', status: 'eligible' },
      ]);
      mockSubmit.mockResolvedValueOnce([
        {
          userId: 'eligible-user',
          status: 'enqueued',
          requestId: '00000000-0000-4000-8000-000000000001',
        },
        outcome,
      ]);
      editText('eligible-user\nchanged-user');
      await advanceTime(401);
      act(() => button('Confirm ID-only cleanup').click());
      await advanceTime(0);
      expect(dom.container.textContent).toContain('Queue results');
      expect(resultText()).toContain('Queued');
      expect(mockToast.error).toHaveBeenCalledWith(
        'Some users could not be queued. Review the results.'
      );
      expect(mockToast.success).not.toHaveBeenCalled();
    }
  );

  it('submits only confirmed eligible IDs and preserves merged queue results across rerenders', async () => {
    const submission = Promise.withResolvers<HistoricalResults>();
    const requestId = '00000000-0000-4000-8000-000000000001';
    mockPreview.mockResolvedValueOnce([
      { userId: 'eligible-user', status: 'eligible' },
      { userId: 'refused-user', status: 'refused', code: 'not_canonical_soft_deleted_user' },
    ]);
    mockSubmit.mockReturnValueOnce(submission.promise);
    editText('eligible-user\nrefused-user');
    await advanceTime(401);
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(findButton('Retry check')).toBeUndefined();
    act(() => button('Confirm ID-only cleanup').click());
    await advanceTime(0);
    expect(mockSubmit.mock.calls.map(([input]) => input)).toEqual([{ userIds: ['eligible-user'] }]);
    expect(textarea().disabled).toBe(true);
    expect(button('Queueing…').disabled).toBe(true);
    expect(onSubmittingChange.mock.calls).toEqual([[true]]);
    expect(onSubmitted).not.toHaveBeenCalled();
    act(() => button('Queueing…').click());
    renderForm();
    await advanceTime(1200);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockPreview).toHaveBeenCalledTimes(1);

    await settle(() =>
      submission.resolve([{ userId: 'eligible-user', status: 'enqueued', requestId }])
    );
    expect(dom.container.textContent).toContain('Queue results');
    expect(resultText()).toContain('eligible-user');
    expect(resultText()).toContain('Queued');
    expect(resultText()).toContain('refused-user');
    expect(resultText()).toContain('This is not a recognized soft-deleted account.');
    const requestLink = dom.container.querySelector('a');
    expect(requestLink?.getAttribute('href')).toBe(`/admin/deletion-queue/${requestId}`);
    expect(requestLink?.getAttribute('target')).toBeNull();
    expect(requestLink?.getAttribute('rel')).toBeNull();
    expect(textarea().disabled).toBe(false);
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    expect(findButton('Retry check')).toBeUndefined();
    expect(onSubmitted).toHaveBeenCalledTimes(1);
    expect(onSubmittingChange.mock.calls).toEqual([[true], [false]]);
    expect(mockToast.success).toHaveBeenCalledWith(
      '1 requests queued. No notifications will be sent.'
    );
    expect(mockToast.error).not.toHaveBeenCalled();

    const queuedResults = resultText();
    renderForm();
    await advanceTime(1200);
    expect(dom.container.textContent).toContain('Queue results');
    expect(resultText()).toBe(queuedResults);
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
    expect(mockPreview).toHaveBeenCalledTimes(1);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmitted).toHaveBeenCalledTimes(1);
  });

  it('does not reset results or recheck when text edits keep the same parsed IDs', async () => {
    mockPreview.mockResolvedValue([{ userId: 'stable-user', status: 'eligible' }]);
    editText('stable-user');
    await advanceTime(401);
    expect(mockPreview).toHaveBeenCalledTimes(1);
    expect(resultText()).toContain('Ready to queue');

    editText('  stable-user  \n\nstable-user\n');
    expect(resultText()).toContain('Ready to queue');
    await advanceTime(1000);
    expect(mockPreview).toHaveBeenCalledTimes(1);
    expect(resultText()).toContain('stable-user');
    expect(button('Confirm ID-only cleanup').disabled).toBe(false);
  });

  it('requests only uncached IDs and merges cached outcomes in input order', async () => {
    mockPreview.mockImplementation(async ({ userIds }) =>
      userIds.map(userId => ({ userId, status: 'eligible' as const }))
    );
    editText('user-a');
    await advanceTime(401);
    expect(mockPreview.mock.calls.map(([input]) => input.userIds)).toEqual([['user-a']]);

    editText('user-a\nuser-b');
    await advanceTime(401);
    expect(mockPreview.mock.calls.map(([input]) => input.userIds)).toEqual([
      ['user-a'],
      ['user-b'],
    ]);
    expect(resultText().indexOf('user-a')).toBeLessThan(resultText().indexOf('user-b'));
    expect(dom.container.textContent).toContain('Ready to queue: 2 of 2');

    editText('user-b');
    await advanceTime(401);
    expect(mockPreview).toHaveBeenCalledTimes(2);
    expect(resultText()).toContain('user-b');
    expect(resultText()).not.toContain('user-a');

    editText('user-b\nuser-a');
    await advanceTime(401);
    expect(mockPreview).toHaveBeenCalledTimes(2);
    expect(resultText().indexOf('user-b')).toBeLessThan(resultText().indexOf('user-a'));
  });

  it('preserves input order when a fresh ID precedes a cached ID', async () => {
    mockPreview.mockImplementation(async ({ userIds }) =>
      userIds.map(userId => ({ userId, status: 'eligible' as const }))
    );
    editText('user-a');
    await advanceTime(401);
    expect(mockPreview.mock.calls.map(([input]) => input.userIds)).toEqual([['user-a']]);

    editText('user-b\nuser-a');
    await advanceTime(401);
    expect(mockPreview.mock.calls.map(([input]) => input.userIds)).toEqual([
      ['user-a'],
      ['user-b'],
    ]);
    expect(resultText().indexOf('user-b')).toBeLessThan(resultText().indexOf('user-a'));
    expect(dom.container.textContent).toContain('Ready to queue: 2 of 2');
  });

  it('does not cache failed preview outcomes for incremental edits', async () => {
    mockPreview
      .mockResolvedValueOnce([{ userId: 'flaky-user', status: 'failed' }])
      .mockResolvedValueOnce([
        { userId: 'flaky-user', status: 'eligible' },
        { userId: 'new-user', status: 'eligible' },
      ]);
    editText('flaky-user');
    await advanceTime(401);
    expect(resultText()).toContain('Could not confirm the result.');

    editText('flaky-user\nnew-user');
    await advanceTime(401);
    expect(mockPreview.mock.calls.map(([input]) => input.userIds)).toEqual([
      ['flaky-user'],
      ['flaky-user', 'new-user'],
    ]);
    expect(dom.container.textContent).toContain('Ready to queue: 2 of 2');
  });

  it('rechecks cached IDs after Retry check and clears the preview cache on submit', async () => {
    mockPreview
      .mockResolvedValueOnce([
        { userId: 'failed-user', status: 'failed' },
        { userId: 'cached-user', status: 'eligible' },
      ])
      .mockResolvedValueOnce([
        { userId: 'failed-user', status: 'eligible' },
        { userId: 'cached-user', status: 'eligible' },
      ])
      .mockResolvedValueOnce([
        { userId: 'failed-user', status: 'eligible' },
        { userId: 'cached-user', status: 'eligible' },
        { userId: 'new-user', status: 'eligible' },
      ]);
    mockSubmit.mockResolvedValueOnce([
      { userId: 'failed-user', status: 'enqueued', requestId: 'request-1' },
      { userId: 'cached-user', status: 'enqueued', requestId: 'request-2' },
    ]);
    editText('failed-user\ncached-user');
    await advanceTime(401);

    act(() => button('Retry check').click());
    await advanceTime(401);
    expect(mockPreview.mock.calls.map(([input]) => input.userIds)).toEqual([
      ['failed-user', 'cached-user'],
      ['failed-user', 'cached-user'],
    ]);

    act(() => button('Confirm ID-only cleanup').click());
    await advanceTime(0);
    await settle(() => undefined);

    editText('failed-user\ncached-user\nnew-user');
    await advanceTime(401);
    expect(mockPreview.mock.calls.map(([input]) => input.userIds)).toEqual([
      ['failed-user', 'cached-user'],
      ['failed-user', 'cached-user'],
      ['failed-user', 'cached-user', 'new-user'],
    ]);
  });

  it('bounds the preview cache with a 60 second TTL and 500 entry LRU eviction', async () => {
    const { HistoricalPreviewCache } = await import('./HistoricalUserIdsForm');
    const cache = new HistoricalPreviewCache();
    const eligible = { userId: 'eligible', status: 'eligible' as const };
    cache.set('expiring', eligible, 1000);
    expect(cache.get('expiring', 1000 + 60_000 - 1)).toEqual(eligible);
    expect(cache.get('expiring', 1000 + 60_000)).toBeUndefined();
    cache.set('failed', { userId: 'failed', status: 'failed' }, 1000);
    expect(cache.get('failed', 1000)).toBeUndefined();

    const lru = new HistoricalPreviewCache();
    for (let index = 0; index < 500; index++) lru.set(`user-${index}`, eligible, 1000);
    lru.get('user-0', 1001);
    lru.set('overflow', eligible, 1002);
    expect(lru.get('user-0', 1002)).toEqual(eligible);
    expect(lru.get('user-1', 1002)).toBeUndefined();
    expect(lru.get('overflow', 1002)).toEqual(eligible);
    lru.clear();
    expect(lru.get('user-0', 1002)).toBeUndefined();
  });

  it('clears results and cancels pending previews on a peer-tab sign-out notice', async () => {
    mockPreview.mockResolvedValueOnce([{ userId: 'visible-user', status: 'eligible' }]);
    editText('visible-user');
    await advanceTime(401);
    expect(resultText()).toContain('visible-user');
    expect(button('Confirm ID-only cleanup').disabled).toBe(false);

    await act(async () => {
      const event = new Event('storage');
      Object.assign(event, { key: 'unrelated-key', newValue: 'value', storageArea: null });
      window.dispatchEvent(event);
      const sessionEvent = new Event('storage');
      Object.assign(sessionEvent, {
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 }),
        storageArea: {},
      });
      window.dispatchEvent(sessionEvent);
    });
    expect(resultText()).toContain('visible-user');
    expect(button('Confirm ID-only cleanup').disabled).toBe(false);

    editText('pending-user');
    await act(async () => {
      const event = new Event('storage');
      Object.assign(event, {
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 }),
        storageArea: null,
      });
      window.dispatchEvent(event);
    });
    expect(dom.container.innerHTML).toBe('');
    await advanceTime(1000);
    expect(mockPreview).toHaveBeenCalledTimes(1);
  });

  it('clears drafts and results when the viewer session changes', async () => {
    mockPreview.mockResolvedValue([{ userId: 'viewer-user', status: 'eligible' }]);
    editText('viewer-user');
    await advanceTime(401);
    expect(resultText()).toContain('viewer-user');

    mockKiloUserId = 'user-2';
    mockViewerAttempt = 'attempt-2';
    mockViewerSession = 'session-2';
    renderForm();

    expect(textarea().value).toBe('');
    expect(resultText()).toBe('');
    expect(button('Confirm ID-only cleanup').disabled).toBe(true);
  });

  it('ignores an in-flight submit completion after peer-tab sign-out', async () => {
    const submission = Promise.withResolvers<HistoricalResults>();
    mockPreview.mockResolvedValue([{ userId: 'submitted-user', status: 'eligible' }]);
    mockSubmit.mockReturnValueOnce(submission.promise);
    editText('submitted-user');
    await advanceTime(401);
    await settle(() => button('Confirm ID-only cleanup').click());
    expect(onSubmittingChange.mock.calls).toEqual([[true]]);
    expect(textarea().disabled).toBe(true);

    await dispatchPeerSignOut();

    expect(dom.container.innerHTML).toBe('');
    expect(onSubmittingChange.mock.calls).toEqual([[true], [false]]);

    await settle(() =>
      submission.resolve([
        { userId: 'submitted-user', status: 'enqueued', requestId: 'request-after-signout' },
      ])
    );
    expect(dom.container.innerHTML).toBe('');
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(onSubmittingChange.mock.calls).toEqual([[true], [false]]);
  });

  it('ignores an in-flight submit rejection after peer-tab sign-out', async () => {
    const submission = Promise.withResolvers<HistoricalResults>();
    mockPreview.mockResolvedValue([{ userId: 'submitted-user', status: 'eligible' }]);
    mockSubmit.mockReturnValueOnce(submission.promise);
    editText('submitted-user');
    await advanceTime(401);
    await settle(() => button('Confirm ID-only cleanup').click());
    expect(onSubmittingChange.mock.calls).toEqual([[true]]);
    expect(textarea().disabled).toBe(true);

    await dispatchPeerSignOut();

    expect(dom.container.innerHTML).toBe('');
    expect(onSubmittingChange.mock.calls).toEqual([[true], [false]]);

    await settle(() => submission.reject(new Error('Late submit failure')));
    expect(dom.container.innerHTML).toBe('');
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(onSubmittingChange.mock.calls).toEqual([[true], [false]]);
  });

  it('ignores an in-flight submit completion after the viewer changes', async () => {
    const submission = Promise.withResolvers<HistoricalResults>();
    mockPreview.mockResolvedValue([{ userId: 'submitted-user', status: 'eligible' }]);
    mockSubmit.mockReturnValueOnce(submission.promise);
    editText('submitted-user');
    await advanceTime(401);
    await settle(() => button('Confirm ID-only cleanup').click());
    expect(onSubmittingChange.mock.calls).toEqual([[true]]);

    mockKiloUserId = 'user-2';
    mockViewerAttempt = 'attempt-2';
    mockViewerSession = 'session-2';
    renderForm();

    expect(textarea().value).toBe('');
    expect(resultText()).toBe('');
    expect(onSubmittingChange.mock.calls).toEqual([[true], [false]]);

    await settle(() =>
      submission.resolve([
        { userId: 'submitted-user', status: 'enqueued', requestId: 'request-after-viewer-change' },
      ])
    );
    expect(textarea().value).toBe('');
    expect(resultText()).toBe('');
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(onSubmittingChange.mock.calls).toEqual([[true], [false]]);
  });

  it('ignores an in-flight submit rejection after the viewer changes', async () => {
    const submission = Promise.withResolvers<HistoricalResults>();
    mockPreview.mockResolvedValue([{ userId: 'submitted-user', status: 'eligible' }]);
    mockSubmit.mockReturnValueOnce(submission.promise);
    editText('submitted-user');
    await advanceTime(401);
    await settle(() => button('Confirm ID-only cleanup').click());
    expect(onSubmittingChange.mock.calls).toEqual([[true]]);

    mockKiloUserId = 'user-2';
    mockViewerAttempt = 'attempt-2';
    mockViewerSession = 'session-2';
    renderForm();

    await settle(() => submission.reject(new Error('Late submit failure')));
    expect(textarea().value).toBe('');
    expect(resultText()).toBe('');
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(onSubmittingChange.mock.calls).toEqual([[true], [false]]);
  });

  it('ignores an in-flight preview result after the viewer changes', async () => {
    const preview = Promise.withResolvers<HistoricalResults>();
    mockPreview.mockReturnValueOnce(preview.promise);
    editText('late-user');
    await advanceTime(401);
    expect(mockPreview).toHaveBeenCalledTimes(1);

    mockKiloUserId = 'user-2';
    mockViewerAttempt = 'attempt-2';
    mockViewerSession = 'session-2';
    renderForm();

    await settle(() => preview.resolve([{ userId: 'late-user', status: 'eligible' }]));
    expect(textarea().value).toBe('');
    expect(resultText()).toBe('');
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it('ignores an in-flight preview rejection after the viewer changes', async () => {
    const preview = Promise.withResolvers<HistoricalResults>();
    mockPreview.mockReturnValueOnce(preview.promise);
    editText('late-user');
    await advanceTime(401);
    expect(mockPreview).toHaveBeenCalledTimes(1);

    mockKiloUserId = 'user-2';
    mockViewerAttempt = 'attempt-2';
    mockViewerSession = 'session-2';
    renderForm();

    await settle(() => preview.reject(new Error('Late preview failure')));
    expect(textarea().value).toBe('');
    expect(resultText()).toBe('');
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it('ignores an in-flight preview result after peer-tab sign-out', async () => {
    const preview = Promise.withResolvers<HistoricalResults>();
    mockPreview.mockReturnValueOnce(preview.promise);
    editText('late-user');
    await advanceTime(401);
    expect(mockPreview).toHaveBeenCalledTimes(1);

    await dispatchPeerSignOut();
    await settle(() => preview.resolve([{ userId: 'late-user', status: 'eligible' }]));

    expect(dom.container.innerHTML).toBe('');
  });

  it('disables View request navigation while historical cleanup is submitting', async () => {
    const existingId = '11111111-1111-4111-8111-111111111111';
    const enqueuedId = '22222222-2222-4222-8222-222222222222';
    mockPreview.mockResolvedValue([
      {
        userId: 'existing-user',
        status: 'existing',
        requestId: existingId,
        requestStatus: 'pending',
      },
      { userId: 'eligible-user', status: 'eligible' },
    ]);
    const submission = Promise.withResolvers<HistoricalResults>();
    mockSubmit.mockReturnValue(submission.promise);

    editText('existing-user\neligible-user');
    await advanceTime(400);

    const beforeLink = dom.container.querySelector('a');
    expect(beforeLink?.getAttribute('href')).toBe(`/admin/deletion-queue/${existingId}`);
    expect(beforeLink?.getAttribute('target')).toBeNull();

    await settle(() => button('Confirm ID-only cleanup').click());
    expect(dom.container.querySelector('a')).toBeNull();
    expect(dom.container.querySelector('[aria-disabled="true"]')?.textContent).toBe('View request');

    await settle(() =>
      submission.resolve([{ userId: 'eligible-user', status: 'enqueued', requestId: enqueuedId }])
    );
    const links = Array.from(dom.container.querySelectorAll('a'));
    expect(links.map(link => link.getAttribute('href'))).toEqual([
      `/admin/deletion-queue/${existingId}`,
      `/admin/deletion-queue/${enqueuedId}`,
    ]);
    expect(links.every(link => link.getAttribute('target') === null)).toBe(true);
  });
});
