import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type CodeReviewsPageComponent from './page';

const mockDashboardData = {
  queueHealth: {
    pendingReviewCount: 0,
    pendingOverFiveMinutesCount: 0,
    oldestPendingAgeSeconds: 0,
    staleQueuedClaimCount: 0,
    runningOverNinetyMinutesCount: 0,
    ownersWithWaitingReviewsCount: 0,
  },
  overview: {},
  daily: [],
  performance: [],
  waitTime: [],
  cancellations: [],
  errors: { categories: [], details: [] },
  segmentation: { ownershipBreakdown: [], topUsers: [], topOrgs: [] },
};

const mockDashboardRefetch = jest.fn<() => Promise<void>>(() => Promise.resolve());
const mockDashboardHook = jest.fn((_params: unknown) => ({
  data: mockDashboardData as typeof mockDashboardData | undefined,
  isLoading: false,
  isFetching: false,
  error: null as Error | null,
  refetch: mockDashboardRefetch,
}));

const mockQueueHealthRefetch = jest.fn<() => Promise<void>>(() => Promise.resolve());
const mockQueueHealthHook = jest.fn((_params: unknown) => ({
  data: mockDashboardData.queueHealth as typeof mockDashboardData.queueHealth | undefined,
  isLoading: false,
  isFetching: false,
  error: null as Error | null,
  refetch: mockQueueHealthRefetch,
}));

const mockIndividualRefetch = jest.fn<() => Promise<void>>(() => Promise.resolve());
const mockIndividualHook = jest.fn((_params: unknown) => ({
  data: undefined,
  isLoading: false,
  isFetching: false,
  error: null,
  refetch: mockIndividualRefetch,
}));

const mockIndividualHooks = {
  useCodeReviewQueueHealthStats: jest.fn((params: unknown) => mockQueueHealthHook(params)),
  useCodeReviewOverviewStats: jest.fn((params: unknown) => mockIndividualHook(params)),
  useCodeReviewDailyStats: jest.fn((params: unknown) => mockIndividualHook(params)),
  useCodeReviewPerformanceStats: jest.fn((params: unknown) => mockIndividualHook(params)),
  useCodeReviewWaitTimeStats: jest.fn((params: unknown) => mockIndividualHook(params)),
  useCodeReviewCancellationAnalysis: jest.fn((params: unknown) => mockIndividualHook(params)),
  useCodeReviewErrorAnalysis: jest.fn((params: unknown) => mockIndividualHook(params)),
  useCodeReviewUserSegmentation: jest.fn((params: unknown) => mockIndividualHook(params)),
};

jest.mock('@/app/admin/api/code-reviews/hooks', () => ({
  useCodeReviewDashboardStats: (params: unknown) => mockDashboardHook(params),
  ...mockIndividualHooks,
}));

const mockGetExportData = jest.fn<(input: unknown) => Promise<unknown[]>>(() =>
  Promise.resolve([])
);
const mockFormatCsvHeader = jest.fn<(rows: unknown[]) => string>(() => 'header');
const mockFormatCsvRows = jest.fn<(rows: unknown[]) => string>(rows => `rows-${rows.length}`);
const mockDownloadCsv = jest.fn<(parts: unknown[], startDate: string, endDate: string) => void>();

jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
    admin: {
      codeReviews: {
        getExportData: { query: (input: unknown) => mockGetExportData(input) },
      },
    },
  }),
}));

jest.mock('./utils/csvExport', () => ({
  formatCodeReviewsCsvHeader: (rows: unknown[]) => mockFormatCsvHeader(rows),
  formatCodeReviewsCsvRows: (rows: unknown[]) => mockFormatCsvRows(rows),
  downloadCodeReviewsCsv: (parts: unknown[], startDate: string, endDate: string) =>
    mockDownloadCsv(parts, startDate, endDate),
}));

jest.mock('@/app/admin/components/AdminPage', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: ({ children, buttons }: { children?: React.ReactNode; buttons?: React.ReactNode }) =>
      react.createElement('main', null, buttons, children),
  };
});

jest.mock('@/components/ui/breadcrumb', () => {
  const react = jest.requireActual<typeof React>('react');
  const span = ({ children }: { children?: React.ReactNode }) =>
    react.createElement('span', null, children);
  return {
    BreadcrumbItem: span,
    BreadcrumbPage: span,
  };
});

jest.mock('@/components/ui/button', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    Button: ({
      children,
      variant: _variant,
      size: _size,
      ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string }) =>
      react.createElement('button', props, children),
  };
});

jest.mock('@/components/ui/input', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    Input: (props: React.ComponentProps<'input'>) => react.createElement('input', props),
  };
});

jest.mock('@/components/ui/switch', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    Switch: ({
      id,
      checked,
      onCheckedChange,
    }: {
      id?: string;
      checked?: boolean;
      onCheckedChange?: (checked: boolean) => void;
    }) =>
      react.createElement('input', {
        id,
        type: 'checkbox',
        checked: checked ?? false,
        onChange: () => onCheckedChange?.(!checked),
      }),
  };
});

jest.mock('lucide-react', () => ({
  RefreshCw: () => null,
  Download: () => null,
}));

jest.mock('./ScopeFilters', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    ScopeFilters: (props: {
      onOwnershipTypeChange?: (type: 'all' | 'personal' | 'organization') => void;
      onClearFilters?: () => void;
    }) =>
      react.createElement(
        'div',
        null,
        react.createElement(
          'button',
          { onClick: () => props.onOwnershipTypeChange?.('personal') },
          'Personal only'
        ),
        react.createElement('button', { onClick: () => props.onClearFilters?.() }, 'Clear filters')
      ),
  };
});

const mockEmptyComponent = () => {
  const react = jest.requireActual<typeof React>('react');
  return react.createElement('div');
};

jest.mock('@/app/admin/components/CodeReviewStats', () => ({
  __esModule: true,
  CodeReviewStats: mockEmptyComponent,
}));
jest.mock('@/app/admin/components/CodeReviewQueueHealthSummary', () => ({
  __esModule: true,
  CodeReviewQueueHealthSummary: mockEmptyComponent,
}));
jest.mock('@/app/admin/components/CodeReviewDailyChart', () => ({
  __esModule: true,
  CodeReviewDailyChart: mockEmptyComponent,
}));
jest.mock('@/app/admin/components/CodeReviewCancellationAnalysis', () => ({
  __esModule: true,
  CodeReviewCancellationAnalysis: mockEmptyComponent,
}));
jest.mock('@/app/admin/components/CodeReviewErrorAnalysis', () => ({
  __esModule: true,
  CodeReviewErrorAnalysis: mockEmptyComponent,
}));
jest.mock('@/app/admin/components/CodeReviewPerformanceChart', () => ({
  __esModule: true,
  CodeReviewPerformanceChart: mockEmptyComponent,
}));
jest.mock('@/app/admin/components/CodeReviewWaitTimeChart', () => ({
  __esModule: true,
  CodeReviewWaitTimeChart: mockEmptyComponent,
}));
jest.mock('@/app/admin/components/CodeReviewWaitTimeSummary', () => ({
  __esModule: true,
  CodeReviewWaitTimeSummary: mockEmptyComponent,
}));
jest.mock('@/app/admin/components/CodeReviewUserSegmentation', () => ({
  __esModule: true,
  CodeReviewUserSegmentation: mockEmptyComponent,
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('CodeReviewsPage dashboard query', () => {
  let root: Root;
  let container: HTMLElement;
  let cleanup: () => void;
  let Page: typeof CodeReviewsPageComponent;

  beforeEach(async () => {
    jest.clearAllMocks();
    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, replacements);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    const { default: CodeReviewsPage }: { default: typeof CodeReviewsPageComponent } =
      await import('./page');
    Page = CodeReviewsPage;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function render() {
    act(() => root.render(createElement(Page)));
  }

  function buttonContaining(text: string): HTMLButtonElement {
    const match = Array.from(container.querySelectorAll('button')).find(button =>
      (button.textContent ?? '').includes(text)
    );
    if (!match) throw new Error(`Button containing "${text}" missing`);
    return match;
  }

  function expectOnlyQueueHealthAndDashboardHooksUsed() {
    expect(mockDashboardHook).toHaveBeenCalled();
    expect(mockQueueHealthHook).toHaveBeenCalled();
    for (const [name, hook] of Object.entries(mockIndividualHooks)) {
      if (name === 'useCodeReviewQueueHealthStats') continue;
      expect(hook).not.toHaveBeenCalled();
    }
    expect(mockIndividualHook).not.toHaveBeenCalled();
  }

  it('keeps queue health scoped while consolidating historical dashboard queries', () => {
    render();
    expect(mockDashboardHook).toHaveBeenCalledTimes(1);
    expect(mockDashboardHook.mock.calls[0]?.[0]).toMatchObject({
      includeQueueHealth: false,
      ownershipType: 'all',
    });
    expect(mockQueueHealthHook).toHaveBeenCalledTimes(1);
    expect(mockQueueHealthHook.mock.calls[0]?.[0]).toEqual({
      userId: undefined,
      organizationId: undefined,
      ownershipType: 'all',
    });
    expectOnlyQueueHealthAndDashboardHooksUsed();

    act(() => buttonContaining('Personal only').click());
    expect(mockDashboardHook.mock.calls.at(-1)?.[0]).toMatchObject({
      ownershipType: 'personal',
      includeQueueHealth: false,
    });
    expect(mockQueueHealthHook.mock.calls.at(-1)?.[0]).toEqual({
      userId: undefined,
      organizationId: undefined,
      ownershipType: 'personal',
    });
    expectOnlyQueueHealthAndDashboardHooksUsed();

    const intervalRadio = container.querySelector<HTMLInputElement>('input[value="interval"]');
    if (!intervalRadio) throw new Error('Interval range radio missing');
    act(() => intervalRadio.click());
    expect(container.textContent).toContain('Start datetime');

    const retrySwitch = container.querySelector<HTMLInputElement>('#retry-aware-metrics');
    if (!retrySwitch) throw new Error('Retry accounting switch missing');
    act(() => retrySwitch.click());
    expect(mockDashboardHook.mock.calls.at(-1)?.[0]).toMatchObject({
      retryAccountingMode: 'all_attempts',
      includeQueueHealth: false,
    });
    expect(mockQueueHealthHook.mock.calls.at(-1)?.[0]).toEqual({
      userId: undefined,
      organizationId: undefined,
      ownershipType: 'personal',
    });
    expectOnlyQueueHealthAndDashboardHooksUsed();

    mockDashboardRefetch.mockClear();
    mockQueueHealthRefetch.mockClear();
    act(() => buttonContaining('Refresh').click());
    expect(mockDashboardRefetch).toHaveBeenCalledTimes(1);
    expect(mockQueueHealthRefetch).toHaveBeenCalledTimes(1);
    expect(mockIndividualRefetch).not.toHaveBeenCalled();
    expectOnlyQueueHealthAndDashboardHooksUsed();
  });

  it('refreshes queue health without refetching the superseded preset interval', () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-01-10T12:00:30.000Z'));
      render();
      const initialDashboardParams = mockDashboardHook.mock.calls.at(-1)?.[0] as {
        startDate: string;
        endDate: string;
      };

      jest.setSystemTime(new Date('2026-01-10T12:05:30.000Z'));
      mockDashboardRefetch.mockClear();
      mockQueueHealthRefetch.mockClear();
      act(() => buttonContaining('Refresh').click());

      const refreshedDashboardParams = mockDashboardHook.mock.calls.at(-1)?.[0] as {
        startDate: string;
        endDate: string;
      };
      expect(refreshedDashboardParams.startDate).not.toBe(initialDashboardParams.startDate);
      expect(refreshedDashboardParams.endDate).not.toBe(initialDashboardParams.endDate);
      expect(mockDashboardRefetch).not.toHaveBeenCalled();
      expect(mockQueueHealthRefetch).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('renders a single shared dashboard error instead of attributing it to one section', () => {
    mockDashboardHook.mockImplementationOnce(() => ({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: new Error('dashboard failed'),
      refetch: mockDashboardRefetch,
    }));

    render();

    expect(container.textContent).toContain('Error loading dashboard data: dashboard failed');
    expect(container.textContent).not.toContain('Error loading queue health');
    expect(container.textContent?.match(/Error loading dashboard data:/g)).toHaveLength(1);
  });

  it('renders queue health errors in the shared error alert', () => {
    mockQueueHealthHook.mockImplementationOnce(() => ({
      data: undefined,
      isLoading: false,
      isFetching: false,
      error: new Error('queue health failed'),
      refetch: mockQueueHealthRefetch,
    }));

    render();

    expect(container.textContent).toContain('Error loading dashboard data: queue health failed');
    expect(container.textContent?.match(/Error loading dashboard data:/g)).toHaveLength(1);
  });

  it('exports CSV pages sequentially with cursor forwarding and downloads once', async () => {
    const makeRow = (index: number) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      created_at: `2035-01-10T00:00:00.${String(index).padStart(6, '0')}Z`,
    });
    const firstPage = Array.from({ length: 500 }, (_, index) => makeRow(index));
    const secondPage = [makeRow(500)];
    mockGetExportData.mockResolvedValueOnce(firstPage).mockResolvedValueOnce(secondPage);

    render();
    await act(async () => {
      buttonContaining('Export CSV').click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(mockGetExportData).toHaveBeenCalledTimes(2);
    expect(mockGetExportData.mock.calls[0]?.[0]).toMatchObject({ limit: 500 });
    expect(mockGetExportData.mock.calls[0]?.[0]).not.toHaveProperty('cursor');
    expect(mockGetExportData.mock.calls[1]?.[0]).toMatchObject({
      limit: 500,
      cursor: {
        createdAt: firstPage[firstPage.length - 1].created_at,
        id: firstPage[firstPage.length - 1].id,
      },
    });
    expect(mockFormatCsvHeader).toHaveBeenCalledTimes(1);
    expect(mockFormatCsvRows).toHaveBeenCalledTimes(2);
    expect(mockDownloadCsv).toHaveBeenCalledTimes(1);
    const parts = mockDownloadCsv.mock.calls[0]?.[0] as string[];
    expect(parts).toHaveLength(2);
    expect(parts[0]).toContain('header');
    expect(parts[1]).toBe('\nrows-1');
  });
});
