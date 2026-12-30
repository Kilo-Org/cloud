import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { UserDeletionRequestStatus } from '@kilocode/db/schema-types';
import type { DeletionQueueDetailContent as DeletionQueueDetailContentComponent } from './DeletionQueueDetailContent';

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
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement };
}

const dom = installDom();

type DetailQueryState = {
  state: {
    data?: { request: { status: string } };
    error?: unknown;
  };
};
type DetailRefetchInterval = (query: DetailQueryState) => number | false;
type DetailQueryOptions = {
  queryKey?: unknown[];
  refetchInterval?: number | false | DetailRefetchInterval;
};

const mockDetailQuery: { options?: DetailQueryOptions } = {};

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      userDeletionQueue: {
        detail: {
          queryOptions: (input: { requestId: string }) => ({ queryKey: ['detail', input] }),
          queryFilter: (input: { requestId: string }) => ({ queryKey: ['detail', input] }),
        },
        list: { queryFilter: () => ({ queryKey: ['list'] }) },
        summary: { queryFilter: () => ({ queryKey: ['summary'] }) },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  useMutation: () => ({
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
    isPending: false,
    reset: jest.fn(),
    error: null,
  }),
  useQuery: (options: DetailQueryOptions) => {
    if (Array.isArray(options.queryKey) && options.queryKey[0] === 'detail') {
      mockDetailQuery.options = options;
    }
    return {
      data: undefined,
      isLoading: true,
      isFetching: false,
      isError: false,
      error: null,
      refetch: jest.fn(),
    };
  },
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('lucide-react', () => ({
  AlertCircle: () => null,
  Check: () => null,
  RefreshCw: () => null,
}));

jest.mock('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}));

jest.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
}));

jest.mock('@/components/ui/alert', () => ({
  Alert: () => null,
  AlertDescription: () => null,
  AlertTitle: () => null,
}));

jest.mock('@/components/ui/badge', () => ({
  Badge: () => null,
}));

jest.mock('@/components/ui/button', () => ({
  Button: () => null,
}));

jest.mock('@/components/ui/card', () => ({
  Card: () => null,
  CardContent: () => null,
  CardDescription: () => null,
  CardHeader: () => null,
  CardTitle: () => null,
}));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: () => null,
  DialogContent: () => null,
  DialogDescription: () => null,
  DialogFooter: () => null,
  DialogHeader: () => null,
  DialogTitle: () => null,
}));

jest.mock('@/components/ui/label', () => ({
  Label: () => null,
}));

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => null,
}));

jest.mock('@/components/ui/table', () => ({
  Table: () => null,
  TableBody: () => null,
  TableCell: () => null,
  TableHead: () => null,
  TableHeader: () => null,
  TableRow: () => null,
}));

jest.mock('@/components/ui/tabs', () => ({
  Tabs: () => null,
  TabsContent: () => null,
  TabsList: () => null,
  TabsTrigger: () => null,
}));

jest.mock('@/components/ui/textarea', () => ({
  Textarea: () => null,
}));

describe('DeletionQueueDetailContent polling', () => {
  let DetailContent: typeof DeletionQueueDetailContentComponent;
  let root: Root;

  beforeEach(async () => {
    mockDetailQuery.options = undefined;
    const { createRoot } = await import('react-dom/client');
    const { DeletionQueueDetailContent } = await import('./DeletionQueueDetailContent');
    DetailContent = DeletionQueueDetailContent;
    root = createRoot(dom.container);
    await act(async () => {
      root.render(createElement(DetailContent, { requestId: 'request-1' }));
      await Promise.resolve();
    });
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  function detailRefetchInterval(): DetailRefetchInterval {
    const interval = mockDetailQuery.options?.refetchInterval;
    if (typeof interval !== 'function') {
      throw new Error('detail refetchInterval must be a function');
    }
    return interval;
  }

  it('polls active requests every 15 seconds', () => {
    const interval = detailRefetchInterval();
    for (const status of [
      UserDeletionRequestStatus.Pending,
      UserDeletionRequestStatus.InProgress,
      UserDeletionRequestStatus.Finalizing,
    ]) {
      expect(interval({ state: { data: { request: { status } } } })).toBe(15_000);
    }
  });

  it('stops polling terminal and unloaded requests', () => {
    const interval = detailRefetchInterval();
    for (const status of [
      UserDeletionRequestStatus.Completed,
      UserDeletionRequestStatus.Cancelled,
    ]) {
      expect(interval({ state: { data: { request: { status } } } })).toBe(false);
    }
    expect(interval({ state: { data: undefined } })).toBe(false);
    expect(interval({ state: {} })).toBe(false);
    expect(interval({ state: { error: new Error('not found') } })).toBe(false);
  });

  it('schedules no further detail reads once a request reaches a terminal status', () => {
    const interval = detailRefetchInterval();
    const activeTicks = 8;
    const ticks = (4 * 60 * 60 * 1000) / 15_000;
    let scheduledPolls = 0;

    for (let tick = 0; tick < ticks; tick++) {
      const status =
        tick < activeTicks
          ? UserDeletionRequestStatus.InProgress
          : UserDeletionRequestStatus.Completed;
      if (interval({ state: { data: { request: { status } } } }) !== false) {
        scheduledPolls++;
      }
    }

    expect(scheduledPolls).toBe(activeTicks);
  });
});
