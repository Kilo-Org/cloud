/**
 * The Decider Registry's **Requeue failed models** control, rendered in a linkedom
 * document. Its state is a real mutation and a real query cache, so static markup cannot
 * prove the click posts `ignoreBackoff`, toasts the outcome, and refreshes the registry.
 *
 * The section is imported after the document is installed (its Radix imports read
 * `document` at module load), which is why this lives in its own file.
 */
import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { createRequire } from 'node:module';
import type { createRoot, Root } from 'react-dom/client';
import type { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { toast } from 'sonner';
import React, { act, createElement } from 'react';
import type { BenchmarkRegistryFailedEntry } from '@kilocode/auto-routing-contracts';
import type { RouterBenchmarksSection } from './BenchmarksSection';

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

/** Installed once for the whole file, at module scope, before any renderer import. */
function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

// linkedom does not implement window.matchMedia, which the requests list's viewport hook reads.
jest.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));

// The section's only network boundary; every request is answered by `mockAdminFetch`.
const mockAdminFetch = jest.fn<(url: string, init?: RequestInit) => Promise<Response>>();
jest.mock('@/lib/admin/admin-fetch', () => ({
  adminFetch: (url: string, init?: RequestInit) => mockAdminFetch(url, init),
}));

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => ({ data: { data: [] }, isLoading: false, error: null }),
}));

jest.mock('@/components/ui/confirm', () => ({
  useConfirm: () => async () => true,
}));

jest.mock('@/components/shared/ModelCombobox', () => ({ ModelCombobox: () => null }));

// Scheduler limits are presentation; mocking the card also avoids its loading branch,
// which renders JSX in a file without a React default import under the jest transform.
jest.mock('./SchedulerConfigCard', () => ({ SchedulerConfigCard: () => null }));

const mockModelFilter: { onChange?: (event: { target: { value: string } }) => void } = {};
jest.mock('@/components/ui/input', () => ({
  Input: (props: {
    'aria-label'?: string;
    onChange?: (event: { target: { value: string } }) => void;
  }) => {
    if (props['aria-label'] === 'Find a model by id') mockModelFilter.onChange = props.onChange;
    return createElement('input', { type: 'search' });
  },
}));

jest.mock('@/components/ui/select', () => {
  const container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Select: container,
    SelectTrigger: container,
    SelectContent: container,
    SelectItem: container,
    SelectValue: () => null,
  };
});

// Tabs are presentation; keeping every panel mounted renders the Policy tab at once.
jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TabsList: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  TabsTrigger: ({ children }: { children?: React.ReactNode }) =>
    createElement('button', { type: 'button' }, children),
  TabsContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));

/** Loaded inside each test after the module-scope DOM exists, because react-dom reads it. */
type SectionModules = {
  createRoot: typeof createRoot;
  QueryClient: typeof QueryClient;
  QueryClientProvider: typeof QueryClientProvider;
  RouterBenchmarksSection: typeof RouterBenchmarksSection;
  toast: typeof toast;
};

async function loadModules(): Promise<SectionModules> {
  const [reactDom, reactQuery, section, sonner] = await Promise.all([
    import('react-dom/client'),
    import('@tanstack/react-query'),
    import('./BenchmarksSection'),
    import('sonner'),
  ]);
  return {
    createRoot: reactDom.createRoot,
    QueryClient: reactQuery.QueryClient,
    QueryClientProvider: reactQuery.QueryClientProvider,
    RouterBenchmarksSection: section.RouterBenchmarksSection,
    toast: sonner.toast,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const now = Date.now();
const pastRetry = new Date(now - 3_600_000).toISOString();
const futureRetry = new Date(now + 3_600_000).toISOString();

function retryable(
  model: string,
  queues: BenchmarkRegistryFailedEntry['queues'],
  retryAfter = futureRetry
) {
  return {
    model,
    variant: null,
    queues,
    runId: null,
    failure: {
      kind: 'retryable' as const,
      failureClass: 'provider_unavailable' as const,
      reason: 'Benchmark lane did not finish.',
      attempts: 1,
      firstFailedAt: new Date(now - 7_200_000).toISOString(),
      lastFailedAt: new Date(now - 3_600_000).toISOString(),
      retryAfter,
    },
  };
}

function permanent(model: string) {
  return {
    model,
    variant: null,
    queues: ['platform' as const],
    runId: null,
    failure: {
      kind: 'permanent' as const,
      failureClass: 'catalog_absent' as const,
      reason: 'Not in the catalog.',
      attempts: 1,
      firstFailedAt: '2026-11-20T11:00:00.000Z',
      lastFailedAt: '2026-11-20T12:00:00.000Z',
      cause: 'terminal_class' as const,
    },
  };
}

function registryFixture(failedEntries: unknown[], requeueablePlatformFailed?: number) {
  return {
    engineIdentity: 'v1:abc',
    router: 'efficient',
    repetitions: 1,
    platform: { pending: 0, running: 0, ready: 0, failed: failedEntries.length },
    user: { pending: 0, running: 0, ready: 0, failed: 0 },
    platformEntries: [],
    failedEntries,
    ...(requeueablePlatformFailed === undefined ? {} : { requeueablePlatformFailed }),
  };
}

const retryablePlatformAndPermanent = [
  retryable('vendor/due', ['platform'], pastRetry),
  retryable('vendor/backoff', ['platform']),
  retryable('vendor/user-only', ['user']),
  permanent('vendor/permanent'),
];

/** The admin worker's answers; a test overrides only the requeue reply. */
function answerAdminRequests(request: {
  registry: unknown;
  requeue?: () => Response;
  onRegistryRead?: () => void;
}) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.startsWith('/admin/api/auto-routing/benchmark-registry')) {
      if (init?.method === 'POST') {
        return request.requeue ? request.requeue() : jsonResponse({ requeued: 2 });
      }
      request.onRegistryRead?.();
      return jsonResponse(request.registry);
    }
    if (url.startsWith('/admin/api/auto-routing/benchmark-runs')) {
      return jsonResponse({ runs: [], runningRunIds: [] });
    }
    if (url.startsWith('/admin/api/auto-routing/benchmark-config')) {
      return jsonResponse({ config: null });
    }
    if (url.startsWith('/admin/api/auto-routing/benchmark-routing-table')) {
      return jsonResponse({ table: null, publishedAt: null });
    }
    if (url.startsWith('/admin/api/auto-routing/benchmark-scheduler-config')) {
      const limit = { effective: 8, source: 'default', override: null, fallback: 8 };
      return jsonResponse({
        settings: { slots: limit, modelConcurrency: limit },
        updatedAt: null,
        updatedBy: null,
      });
    }
    if (url.startsWith('/admin/api/auto-routing/system-one-models')) {
      return jsonResponse({ data: [] });
    }
    if (url.startsWith('/admin/api/auto-routing/benchmark-requests')) {
      return jsonResponse({ requests: [], nextCursor: null });
    }
    throw new Error(`unexpected admin request: ${url}`);
  };
}

type Rendered = {
  client: QueryClient;
  root: Root;
};

function dispose(rendered: Rendered) {
  act(() => rendered.root.unmount());
  rendered.client.clear();
}

async function renderSection(modules: SectionModules): Promise<Rendered> {
  const client = new modules.QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } },
  });
  const root = modules.createRoot(dom.container);
  await act(async () => {
    root.render(
      createElement(
        modules.QueryClientProvider,
        { client },
        createElement(modules.RouterBenchmarksSection, { router: 'efficient' as const })
      )
    );
    await Promise.resolve();
  });
  return { client, root };
}

function requeueButtonOrNull(): HTMLButtonElement | null {
  return (
    [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(candidate =>
      (candidate.textContent ?? '').includes('Requeue failed models')
    ) ?? null
  );
}

function requeueButton(): HTMLButtonElement {
  const button = requeueButtonOrNull();
  if (!button) throw new Error('Requeue failed models button missing');
  return button;
}

function requeueLabel(): string {
  return requeueButtonOrNull()?.textContent ?? '';
}

async function clickRequeue() {
  const button = requeueButton();
  if (button.disabled) throw new Error('Requeue failed models button is disabled');
  await act(async () => {
    button.dispatchEvent(new (dom.window.Event as typeof Event)('click', { bubbles: true }));
    await Promise.resolve();
  });
}

async function waitFor(predicate: () => boolean, condition = 'condition', timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) {
      throw new Error(
        `${condition} not met; rendered: ${(dom.container.textContent ?? '').slice(0, 400)}`
      );
    }
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });
  }
}

describe('decider registry requeue failed models', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('disables the button and omits a count when no retryable platform pair failed', async () => {
    mockAdminFetch.mockImplementation(answerAdminRequests({ registry: registryFixture([], 0) }));
    let rendered: Rendered | undefined;
    try {
      const modules = await loadModules();
      rendered = await renderSection(modules);
      await waitFor(() => requeueLabel().includes('Requeue failed models'));
      const button = requeueButton();
      expect(button.disabled).toBe(true);
      expect(button.textContent).toContain('Requeue failed models');
      expect(button.textContent).not.toContain('(');
      expect(dom.container.textContent).not.toContain('Requeue retryable');
    } finally {
      if (rendered) dispose(rendered);
    }
  });

  it('counts every retryable platform pair from the full registry, not the search filter', async () => {
    mockAdminFetch.mockImplementation(
      answerAdminRequests({ registry: registryFixture(retryablePlatformAndPermanent, 2) })
    );
    let rendered: Rendered | undefined;
    try {
      const modules = await loadModules();
      rendered = await renderSection(modules);
      await waitFor(() => requeueLabel().includes('(2)'));
      expect(requeueButton().disabled).toBe(false);

      const changeFilter = mockModelFilter.onChange;
      if (!changeFilter) throw new Error('model filter input missing');
      await act(async () => {
        changeFilter({ target: { value: 'vendor/nothing-matched' } });
        await Promise.resolve();
      });
      // The filter hides every row, but the button still counts what a bulk requeue moves.
      expect(dom.container.textContent).toContain('No failed models');
      expect(requeueButton().textContent).toContain('Requeue failed models (2)');
    } finally {
      if (rendered) dispose(rendered);
    }
  });

  it('posts ignoreBackoff, toasts the count, and refreshes the registry', async () => {
    let registryReads = 0;
    mockAdminFetch.mockImplementation(
      answerAdminRequests({
        registry: registryFixture(retryablePlatformAndPermanent, 2),
        requeue: () => jsonResponse({ requeued: 2 }),
        onRegistryRead: () => {
          registryReads += 1;
        },
      })
    );
    let rendered: Rendered | undefined;
    try {
      const modules = await loadModules();
      rendered = await renderSection(modules);
      await waitFor(() => requeueLabel().includes('(2)'));
      expect(registryReads).toBe(1);

      await clickRequeue();

      await waitFor(() => jest.mocked(modules.toast.success).mock.calls.length > 0);
      expect(modules.toast.success).toHaveBeenCalledWith('2 failed platform models requeued');
      const post = mockAdminFetch.mock.calls.find(
        ([url, init]) =>
          url === '/admin/api/auto-routing/benchmark-registry' && init?.method === 'POST'
      );
      if (!post) throw new Error('requeue POST missing');
      expect(JSON.parse(post[1]?.body as string)).toEqual({
        scope: 'platform',
        router: 'efficient',
        ignoreBackoff: true,
      });
      // The mutation invalidated the registry query, which refetched it.
      await waitFor(() => registryReads >= 2, 'registry refetch');
      expect(registryReads).toBe(2);
    } finally {
      if (rendered) dispose(rendered);
    }
  });

  it('toasts the honest empty result of an already-clear queue', async () => {
    mockAdminFetch.mockImplementation(
      answerAdminRequests({
        registry: registryFixture(retryablePlatformAndPermanent, 2),
        requeue: () => jsonResponse({ requeued: 0 }),
      })
    );
    let rendered: Rendered | undefined;
    try {
      const modules = await loadModules();
      rendered = await renderSection(modules);
      await waitFor(() => requeueLabel().includes('(2)'));
      await clickRequeue();
      await waitFor(() => jest.mocked(modules.toast.success).mock.calls.length > 0);
      expect(modules.toast.success).toHaveBeenCalledWith('No models requeued');
    } finally {
      if (rendered) dispose(rendered);
    }
  });

  it('offers a Retry when the registry read fails, then loads the requeue control', async () => {
    const fixture = registryFixture(retryablePlatformAndPermanent, 2);
    const answer = answerAdminRequests({ registry: fixture });
    let registryReads = 0;
    mockAdminFetch.mockImplementation(async (url, init) => {
      if (url.startsWith('/admin/api/auto-routing/benchmark-registry') && init?.method !== 'POST') {
        registryReads += 1;
        return registryReads === 1
          ? jsonResponse({ error: 'D1 unavailable' }, 503)
          : jsonResponse(fixture);
      }
      return answer(url, init);
    });
    let rendered: Rendered | undefined;
    try {
      const modules = await loadModules();
      rendered = await renderSection(modules);
      await waitFor(() => dom.container.textContent?.includes('D1 unavailable') ?? false);
      const retry = [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.textContent === 'Retry'
      );
      if (!retry) throw new Error('registry retry button missing');
      await act(async () => {
        retry.dispatchEvent(new (dom.window.Event as typeof Event)('click', { bubbles: true }));
        await Promise.resolve();
      });
      await waitFor(() => requeueLabel().includes('(2)'));
      expect(requeueButton().disabled).toBe(false);
      expect(registryReads).toBe(2);
    } finally {
      if (rendered) dispose(rendered);
    }
  });

  it.each([
    { status: 503, error: 'D1 unavailable', kind: 'a retryable worker failure' },
    { status: 400, error: 'benchmark config not set', kind: 'a non-retryable refusal' },
  ])('toasts $kind and re-enables the button', async ({ status, error }) => {
    mockAdminFetch.mockImplementation(
      answerAdminRequests({
        registry: registryFixture(retryablePlatformAndPermanent, 2),
        requeue: () => jsonResponse({ error }, status),
      })
    );
    let rendered: Rendered | undefined;
    try {
      const modules = await loadModules();
      rendered = await renderSection(modules);
      await waitFor(() => requeueLabel().includes('(2)'));
      await clickRequeue();

      await waitFor(() => jest.mocked(modules.toast.error).mock.calls.length > 0);
      expect(modules.toast.error).toHaveBeenCalledWith(error);
      await waitFor(
        () =>
          requeueLabel().includes('Requeue failed models (2)') &&
          requeueButtonOrNull()?.disabled === false,
        'button re-enabled'
      );
    } finally {
      if (rendered) dispose(rendered);
    }
  });
});
