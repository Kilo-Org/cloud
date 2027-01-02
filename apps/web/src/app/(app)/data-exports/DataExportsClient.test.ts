/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- DOM must exist before loading React DOM. */
import { createRequire } from 'node:module';
import * as React from 'react';
import { act, createElement, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createTRPCClient, TRPCClientError } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import type { RootRouter } from '@/routers/root-router';
import type * as ReactQuery from '@tanstack/react-query';
import type * as TrpcUtils from '@/lib/trpc/utils';
import type * as DataExportsClientModule from './DataExportsClient';
import { USER_EXPORTS_POLL_INTERVAL_MS, type UserExport } from './data-export-contract';

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('sonner', () => ({
  toast: { info: jest.fn(), success: jest.fn(), error: jest.fn() },
}));
jest.mock('./DownloadCodeDialog', () => ({ DownloadCodeDialog: () => null }));
jest.mock('@/components/ui/alert', () => {
  const actual = jest.requireActual<typeof React>('react');
  const Box = ({ children }: { children?: ReactNode }) =>
    actual.createElement('div', null, children);
  return { Alert: Box, AlertDescription: Box, AlertTitle: Box };
});
jest.mock('@/components/ui/badge', () => {
  const actual = jest.requireActual<typeof React>('react');
  return {
    Badge: ({ children }: { children?: ReactNode; variant?: string }) =>
      actual.createElement('span', null, children),
  };
});
jest.mock('@/components/ui/button', () => {
  const actual = jest.requireActual<typeof React>('react');
  return {
    Button: ({
      children,
      variant: _variant,
      size: _size,
      asChild: _asChild,
      ...props
    }: ButtonHTMLAttributes<HTMLButtonElement> & {
      variant?: string;
      size?: string;
      asChild?: boolean;
    }) => actual.createElement('button', props, children),
  };
});
jest.mock('@/components/ui/card', () => {
  const actual = jest.requireActual<typeof React>('react');
  const Box = ({ children }: { children?: ReactNode }) =>
    actual.createElement('div', null, children);
  return {
    Card: Box,
    CardContent: Box,
    CardDescription: Box,
    CardHeader: Box,
    CardTitle: Box,
  };
});
jest.mock('@/components/ui/skeleton', () => {
  const actual = jest.requireActual<typeof React>('react');
  return {
    Skeleton: ({ className }: { className?: string }) => actual.createElement('div', { className }),
  };
});
jest.mock('@/components/ui/tooltip', () => {
  const actual = jest.requireActual<typeof React>('react');
  return {
    Tooltip: ({ children }: { children?: ReactNode }) =>
      actual.createElement(actual.Fragment, null, children),
    TooltipContent: ({ children }: { children?: ReactNode }) =>
      actual.createElement('span', null, children),
    TooltipTrigger: ({ children }: { children?: ReactNode }) =>
      actual.createElement(actual.Fragment, null, children),
  };
});

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
const { parseHTML } = requireFromNext('linkedom') as {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};
const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(globalThis as unknown as Record<string, unknown>, {
  React,
  window: dom.window,
  document: dom.document,
  HTMLElement: dom.window.HTMLElement,
  Event: dom.window.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// Load React Query and the component only after the DOM globals exist so TanStack's
// module-level server detection treats this as a browser environment.
const { QueryClient, QueryClientProvider } = require('@tanstack/react-query') as typeof ReactQuery;
const { TRPCProvider } = require('@/lib/trpc/utils') as typeof TrpcUtils;
const { DataExportsClient } = require('./DataExportsClient') as typeof DataExportsClientModule;

const ACTIVE_EXPORT_ID = '00000000-0000-4000-8000-000000000001';
const READY_EXPORT_ID = '00000000-0000-4000-8000-000000000002';
const SECOND_PAGE_ACTIVE_ID = '00000000-0000-4000-8000-000000000003';

type TestExport = UserExport;

function makeExport(overrides: Partial<TestExport> = {}): TestExport {
  return {
    id: ACTIVE_EXPORT_ID,
    subjectType: 'user',
    organizationId: null,
    organizationName: null,
    status: 'processing',
    requestedAt: '2026-08-01T12:00:00.000Z',
    startedAt: null,
    completedAt: null,
    expiresAt: null,
    sizeBytes: null,
    rowCount: null,
    failureMessage: null,
    ...overrides,
  };
}

type RecordedCall = { path: string; input: unknown; signal: AbortSignal | undefined };

type Handler = (
  path: string,
  input: unknown,
  signal: AbortSignal | undefined
) => unknown | Promise<unknown>;

function createTestClient(handler: Handler) {
  const calls: RecordedCall[] = [];
  const trpcClient = createTRPCClient<RootRouter>({
    links: [
      () =>
        ({ op }) =>
          observable(observer => {
            const signal = op.signal ?? undefined;
            calls.push({ path: op.path, input: op.input, signal });
            let active = true;
            Promise.resolve()
              .then(() => handler(op.path, op.input, signal))
              .then(data => {
                if (!active) {
                  observer.complete();
                  return;
                }
                observer.next({ result: { data } });
                observer.complete();
              })
              .catch(error => {
                if (active) {
                  observer.error(
                    new TRPCClientError<RootRouter>(
                      error instanceof Error ? error.message : String(error)
                    )
                  );
                }
              });
            return () => {
              active = false;
            };
          }),
    ],
  });
  return { trpcClient, calls };
}

async function flush() {
  for (let index = 0; index < 12; index += 1) {
    await act(async () => {
      await Promise.resolve();
      jest.advanceTimersByTime(0);
    });
  }
}

async function advance(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
  });
  await flush();
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    element => element.textContent?.trim() === label
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return button as HTMLButtonElement;
}

function renderClient(trpcClient: ReturnType<typeof createTestClient>['trpcClient']) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
  const container = dom.document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  container.innerHTML = '';
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TRPCProvider, {
          trpcClient,
          queryClient,
          children: createElement(DataExportsClient),
        })
      )
    );
  });
  return { queryClient, root, container: container as HTMLElement };
}

describe('DataExportsClient targeted status polling', () => {
  let root: Root | undefined;

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
    }
    root = undefined;
    jest.useRealTimers();
  });

  it('polls active statuses across all loaded pages without refetching list pages', async () => {
    let pollCount = 0;
    const byId = new Map<string, TestExport>([
      [ACTIVE_EXPORT_ID, makeExport({ id: ACTIVE_EXPORT_ID, status: 'processing' })],
      [READY_EXPORT_ID, makeExport({ id: READY_EXPORT_ID, status: 'ready', expiresAt: null })],
      [SECOND_PAGE_ACTIVE_ID, makeExport({ id: SECOND_PAGE_ACTIVE_ID, status: 'queued' })],
    ]);
    const { trpcClient, calls } = createTestClient((path, input) => {
      if (path === 'userExports.list') {
        const cursor = (input as { cursor?: string } | undefined)?.cursor;
        if (cursor === 'cursor-2') {
          return {
            exports: [makeExport({ id: SECOND_PAGE_ACTIVE_ID, status: 'queued' })],
            nextCursor: null,
          };
        }
        return {
          exports: [
            makeExport({ id: ACTIVE_EXPORT_ID, status: 'processing' }),
            makeExport({ id: READY_EXPORT_ID, status: 'ready', expiresAt: null }),
          ],
          nextCursor: 'cursor-2',
        };
      }
      if (path === 'userExports.exportableOrganizations') {
        return { organizations: [] };
      }
      if (path === 'userExports.statuses') {
        pollCount += 1;
        const exportIds = (input as { exportIds: string[] }).exportIds;
        return {
          exports: exportIds.map(id =>
            pollCount >= 2
              ? makeExport({ ...byId.get(id), id, status: 'ready' })
              : (byId.get(id) ?? makeExport({ id }))
          ),
        };
      }
      throw new Error(`Unexpected path ${path}`);
    });
    const rendered = renderClient(trpcClient);
    root = rendered.root;
    const view = rendered.container;
    await flush();

    const listCalls = () => calls.filter(call => call.path === 'userExports.list');
    const statusCalls = () => calls.filter(call => call.path === 'userExports.statuses');

    expect(listCalls()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(0);
    expect(listCalls()[0]?.signal).toBeInstanceOf(AbortSignal);

    act(() => findButton(view, 'Load more').click());
    await flush();
    expect(listCalls()).toHaveLength(2);
    expect(statusCalls()).toHaveLength(0);

    await advance(USER_EXPORTS_POLL_INTERVAL_MS);
    expect(listCalls()).toHaveLength(2);
    expect(statusCalls()).toHaveLength(1);
    const firstStatusCall = statusCalls()[0];
    if (!firstStatusCall) throw new Error('Expected a status poll');
    expect((firstStatusCall.input as { exportIds: string[] }).exportIds).toEqual([
      ACTIVE_EXPORT_ID,
      SECOND_PAGE_ACTIVE_ID,
    ]);
    expect(firstStatusCall.signal).toBeInstanceOf(AbortSignal);
    expect(view.textContent).toContain('Processing');

    await advance(USER_EXPORTS_POLL_INTERVAL_MS);
    expect(statusCalls()).toHaveLength(2);
    expect(listCalls()).toHaveLength(2);
    expect(view.textContent).toContain('Ready');

    await advance(USER_EXPORTS_POLL_INTERVAL_MS);
    expect(statusCalls()).toHaveLength(2);
    expect(listCalls()).toHaveLength(2);
  });

  it('drops polled ids omitted by the server and stops polling with no active export', async () => {
    const { trpcClient, calls } = createTestClient((path, input) => {
      if (path === 'userExports.list') {
        return {
          exports: [makeExport({ id: ACTIVE_EXPORT_ID, status: 'processing' })],
          nextCursor: null,
        };
      }
      if (path === 'userExports.exportableOrganizations') {
        return { organizations: [] };
      }
      if (path === 'userExports.statuses') {
        expect((input as { exportIds: string[] }).exportIds).toEqual([ACTIVE_EXPORT_ID]);
        return { exports: [] };
      }
      throw new Error(`Unexpected path ${path}`);
    });
    const rendered = renderClient(trpcClient);
    root = rendered.root;
    const view = rendered.container;
    await flush();

    await advance(USER_EXPORTS_POLL_INTERVAL_MS);
    expect(view.textContent).toContain('No exports yet.');
    const statusCount = calls.filter(call => call.path === 'userExports.statuses').length;
    expect(statusCount).toBe(1);

    await advance(USER_EXPORTS_POLL_INTERVAL_MS);
    expect(calls.filter(call => call.path === 'userExports.statuses')).toHaveLength(1);
    expect(calls.filter(call => call.path === 'userExports.list')).toHaveLength(1);
  });

  it('cancels status polls before resetting the list after a request mutation', async () => {
    const { trpcClient, calls } = createTestClient(path => {
      if (path === 'userExports.list') {
        return {
          exports: [makeExport({ id: READY_EXPORT_ID, status: 'ready', expiresAt: null })],
          nextCursor: null,
        };
      }
      if (path === 'userExports.exportableOrganizations') {
        return { organizations: [] };
      }
      if (path === 'userExports.request') {
        return { status: 'queued' };
      }
      throw new Error(`Unexpected path ${path}`);
    });
    const rendered = renderClient(trpcClient);
    root = rendered.root;
    const view = rendered.container;
    await flush();

    const cancelSpy = jest.spyOn(rendered.queryClient, 'cancelQueries');
    const resetSpy = jest.spyOn(rendered.queryClient, 'resetQueries');

    act(() => findButton(view, 'Request export').click());
    await flush();

    expect(calls.some(call => call.path === 'userExports.request')).toBe(true);
    expect(cancelSpy).toHaveBeenCalled();
    expect(resetSpy).toHaveBeenCalled();
    expect(cancelSpy.mock.invocationCallOrder[0]).toBeLessThan(
      resetSpy.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('shows a ready export as expired locally without refetching loaded pages', async () => {
    const expiresAt = new Date(Date.now() + 5_000).toISOString();
    const { trpcClient, calls } = createTestClient(path => {
      if (path === 'userExports.list') {
        return {
          exports: [
            makeExport({
              id: READY_EXPORT_ID,
              status: 'ready',
              expiresAt,
            }),
          ],
          nextCursor: null,
        };
      }
      if (path === 'userExports.exportableOrganizations') {
        return { organizations: [] };
      }
      throw new Error(`Unexpected path ${path}`);
    });
    const rendered = renderClient(trpcClient);
    root = rendered.root;
    const view = rendered.container;
    await flush();

    expect(view.textContent).toContain('Ready');
    expect(calls.filter(call => call.path === 'userExports.list')).toHaveLength(1);

    await advance(5_000);

    expect(view.textContent).toContain('Expired');
    expect(view.textContent).not.toContain('No exports yet.');
    expect(findButton(view, 'Download').getAttribute('aria-label') ?? '').toContain(
      'Download expired'
    );
    expect(calls.filter(call => call.path === 'userExports.list')).toHaveLength(1);
    expect(calls.filter(call => call.path === 'userExports.statuses')).toHaveLength(0);
  });
});
