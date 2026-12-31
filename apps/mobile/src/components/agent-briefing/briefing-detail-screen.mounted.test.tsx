import { createElement, type ElementType, Fragment, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { type BriefingReport } from '@/lib/agent-briefing';
import { act, TestRenderer } from '@/test/renderer';
import { BriefingDetailScreen } from './briefing-detail-screen';

type BriefingSource = BriefingReport['sources'][number];
type FlashListProps = {
  data: readonly BriefingSource[];
  keyExtractor: (source: BriefingSource, index: number) => string;
  renderItem: (info: { item: BriefingSource; index: number }) => ReactNode;
  ListHeaderComponent?: ReactNode;
  ListFooterComponent?: ReactNode;
};
const flashListState = vi.hoisted(() => ({
  props: undefined as FlashListProps | undefined,
  renderedIds: [] as string[],
  windowSize: 2,
}));
// Mirrors FlashList: the header and footer always mount, but only the initial
// viewport window of rows renders, so eager mounting fails the row assertions.
const flashListMock = vi.hoisted(() => (props: FlashListProps) => {
  flashListState.props = props;
  flashListState.renderedIds = [];
  const rows = props.data.slice(0, flashListState.windowSize).map((item, index) => {
    const id = props.keyExtractor(item, index);
    flashListState.renderedIds.push(id);
    return createElement(Fragment, { key: id }, props.renderItem({ item, index }));
  });
  return createElement(
    'FlashList',
    props,
    props.ListHeaderComponent,
    ...rows,
    props.ListFooterComponent
  );
});
vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));

const state = vi.hoisted(() => ({
  report: undefined as BriefingReport | undefined,
  dataUpdatedAt: 1,
  getError: undefined as unknown,
  queryFetching: false,
  refetch: vi.fn(),
  statusData: undefined as { status: string } | undefined,
  statusError: undefined as unknown,
  statusFetching: false,
  removeQueries: vi.fn(),
  options: undefined as
    | undefined
    | {
        queryKey?: unknown;
        queryFn?: (context: { signal: AbortSignal }) => Promise<BriefingReport>;
        refetchInterval: (query: { state: { data?: BriefingReport } }) => number | false;
        networkMode?: string;
        staleTime?: number;
      },
  statusOptions: undefined as
    | undefined
    | {
        enabled?: boolean;
        initialData?: { status: string };
        initialDataUpdatedAt?: number;
        staleTime?: number;
        refetchIntervalInBackground?: boolean;
        refetchInterval?: (query: {
          state: { data?: { status: string }; error?: unknown };
        }) => number | false;
        refetchOnMount?: (query: { state: { error?: unknown } }) => boolean;
        refetchOnWindowFocus?: (query: { state: { error?: unknown } }) => boolean;
        refetchOnReconnect?: (query: { state: { error?: unknown } }) => boolean;
        retry?: (failureCount: number, error: unknown) => boolean;
      },
  timestamp: vi.fn(() => ({ text: 'formatted source time', timeZone: 'Europe/Berlin' })),
}));
const briefingInvalidation = vi.hoisted(() => ({ hook: vi.fn() }));
const router = vi.hoisted(() => ({ push: vi.fn(), back: vi.fn() }));
const organization = vi.hoisted(() => ({ setOrganizationId: vi.fn() }));
const openExternalUrl = vi.hoisted(() => vi.fn());
const openReport = vi.hoisted(() => ({
  mutate: vi.fn(),
  queryKey: vi.fn((input: { reportId: string }) => [
    ['agentBriefing', 'get'],
    { input, type: 'query' },
  ]),
}));
const announce = vi.hoisted(() => ({ error: vi.fn() }));
const sonner = vi.hoisted(() => ({ error: vi.fn() }));
const formatNumber = vi.hoisted(() => vi.fn(String));
vi.mock('@/lib/format', () => ({ formatNumber }));
vi.mock('react-native', () => ({ View: 'View', ScrollView: 'ScrollView', Pressable: 'Pressable' }));
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ 'report-id': 'report-1' }),
  useRouter: () => router,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQueries: ({ queries }: { queries: Record<string, unknown>[] }) => {
    const [options] = queries;
    if (!options) {
      state.statusOptions = undefined;
      return [];
    }
    state.statusOptions = options as unknown as typeof state.statusOptions;
    return [
      {
        data: state.statusData ?? options.initialData,
        error: state.statusError,
        isPending: false,
        isError: state.statusError !== undefined,
        isFetching: state.statusFetching,
        refetch: vi.fn(),
      },
    ];
  },
  useQuery: (options: Record<string, unknown>) => {
    state.options = options as unknown as typeof state.options;
    return {
      data: state.report,
      error: state.getError,
      isPending: false,
      isError: state.getError !== undefined,
      isFetching: state.queryFetching,
      refetch: state.refetch,
      dataUpdatedAt: state.dataUpdatedAt,
    };
  },
  useQueryClient: () => ({
    removeQueries: state.removeQueries,
    getQueryCache: () => ({
      find: () =>
        state.statusError === undefined ? undefined : { state: { error: state.statusError } },
    }),
  }),
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: announce }));
// The failed read mark used to raise a bare `sonner-native` toast; spy on it so
// a regression back to that path fails here instead of going unnoticed.
vi.mock('sonner-native', () => ({ toast: sonner }));
vi.mock('@/lib/agent-briefing', () => ({
  BRIEFING_PATH: '/(app)/agent-briefing',
  useBriefingAccess: () => ({ enabled: true, canRead: () => true }),
  useBriefingDismissals: () => ({ dismiss: vi.fn(), isSuccess: true }),
  useBriefingInvalidation: briefingInvalidation.hook,
}));
vi.mock('@/lib/trpc', () => ({
  trpcClient: { agentBriefing: { open: { mutate: openReport.mutate } } },
  useTRPC: () => ({
    agentBriefing: {
      get: { queryKey: openReport.queryKey },
      summaryStatus: {
        queryOptions: (_input: unknown, options?: Record<string, unknown>) => options ?? {},
        queryKey: ({ reportId }: { reportId: string }) => [
          ['agentBriefing', 'summaryStatus'],
          { input: { reportId }, type: 'query' },
        ],
      },
    },
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({ useOfflineBannerState: () => false }));
vi.mock('@/lib/organization-context', () => ({ useOrganization: () => organization }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/utils', () => ({ cn: (...c: unknown[]) => c.filter(Boolean).join(' ') }));

vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('./briefing-card', () => ({ BriefingScorecard: 'Scorecard' }));
vi.mock('./briefing-period-label', () => ({ BriefingPeriodLabel: 'PeriodLabel' }));
vi.mock('./briefing-session-list', () => ({ BriefingSessionList: 'SessionList' }));
vi.mock('./briefing-summary', () => ({ BriefingSummary: 'Summary' }));
vi.mock('./briefing-window', () => ({ formatBriefingTimestamp: state.timestamp }));
vi.mock('./briefing-session-href', () => ({
  briefingSourceHref: (_report: unknown, source: { url: string }) =>
    source.url.startsWith('https://') ? null : '/session',
}));

const report: BriefingReport = {
  id: 'report-1',
  createdAt: '2026-10-28T08:00:00Z',
  capturedAt: '2026-10-28T08:00:00Z',
  truncated: false,
  timezone: 'Europe/Berlin',
  localDate: '2026-10-28',
  context: { id: 'personal', organizationId: null, name: 'Personal' },
  nightStartAt: '2026-10-27T22:00:00Z',
  cutoffAt: '2026-10-28T08:00:00Z',
  morningEndAt: '2026-10-28T12:00:00Z',
  publishedAt: '2026-10-28T08:00:00Z',
  updatedAt: '2026-10-28T08:00:00Z',
  expiresAt: '2026-10-28T12:00:00Z',
  readAt: '2026-10-28T09:00:00Z',
  dismissedAt: null,
  scorecard: { sessions: 1, pullRequests: 0, blockers: 0 },
  coverage: { activity: 'partial', pullRequests: 'partial', blockers: 'partial' },
  sessions: [],
  sources: [],
  summary: {
    status: 'unavailable',
    text: null,
    model: null,
    costMicrodollars: 0,
    chargeStatus: 'settled',
    estimatedCostMicrodollars: null,
    startedAt: null,
    finishedAt: null,
    error: null,
  },
};
let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
beforeEach(() => {
  state.report = report;
  state.dataUpdatedAt = 1;
  state.getError = undefined;
  state.queryFetching = false;
  state.refetch.mockReset();
  state.refetch.mockResolvedValue({ isSuccess: true });
  state.statusData = undefined;
  state.statusError = undefined;
  state.statusFetching = false;
  state.removeQueries.mockReset();
  state.options = undefined;
  state.statusOptions = undefined;
  flashListState.props = undefined;
  flashListState.renderedIds = [];
  vi.clearAllMocks();
  openReport.mutate.mockReset();
  openReport.mutate.mockImplementation(() => ({
    report: state.report,
    readMarkFailed: false,
  }));
});
afterEach(() => act(() => renderer?.unmount()));
function mount() {
  act(() => {
    renderer = TestRenderer.create(createElement(BriefingDetailScreen));
  });
  if (!renderer) {
    throw new Error('Detail screen did not mount');
  }
  return renderer;
}

it('explains a quiet snapshot without rendering an AI error or empty evidence sections', () => {
  state.report = { ...report, scorecard: { sessions: 0, pullRequests: 0, blockers: 0 } };
  const mounted = mount();
  const texts = mounted.root.findAllByType('Text' as ElementType).map(node => node.props.children);
  expect(texts).toContain('agentBriefing.quietSnapshot');
  const sectionLabels = mounted.root
    .findAllByType('Section' as ElementType)
    .map(node => node.props.label);
  expect(sectionLabels).not.toContain('agentBriefing.sources');
  expect(mounted.root.findAllByType('Summary' as ElementType)).toHaveLength(0);
  expect(mounted.root.findAllByType('SessionList' as ElementType)).toHaveLength(0);
  expect(mounted.root.findAllByType('ScrollView' as ElementType)).toHaveLength(0);
  expect(mounted.root.findAllByType('FlashList' as ElementType)).toHaveLength(1);
  expect(flashListState.props?.data).toEqual([]);
});

it('polls the narrow summary status without refetching the full report until completion', () => {
  state.report = { ...report, summary: { ...report.summary, status: 'pending' } };
  mount();
  expect(state.options).toBeDefined();
  expect(state.options?.refetchInterval({ state: { data: state.report } })).toBe(false);
  expect(state.statusOptions).toMatchObject({
    enabled: true,
    initialData: { status: 'pending' },
    initialDataUpdatedAt: 1,
    staleTime: 15_000,
    refetchIntervalInBackground: false,
  });
  const interval = state.statusOptions?.refetchInterval;
  if (!interval) {
    throw new Error('Summary status interval was not configured');
  }
  const statuses = ['pending', 'running', 'ready', 'failed', 'unavailable', 'disabled'] as const;
  for (const status of statuses) {
    const expected = status === 'pending' || status === 'running' ? 15_000 : false;
    expect(interval({ state: { data: { status } } })).toBe(expected);
  }
  const retry = state.statusOptions?.retry;
  expect(retry?.(0, new Error('transient'))).toBe(true);
  expect(retry?.(3, new Error('transient'))).toBe(false);
  expect(retry?.(0, { data: { code: 'NOT_FOUND' } })).toBe(false);
  expect(retry?.(0, { data: { code: 'FORBIDDEN' } })).toBe(false);
  expect(state.refetch).not.toHaveBeenCalled();
});

it('does not create a summary status query for missing, unavailable or terminal reports', () => {
  state.report = { ...report, summary: { ...report.summary, status: 'ready' } };
  const mounted = mount();
  expect(state.statusOptions).toBeUndefined();
  for (const status of ['failed', 'unavailable', 'disabled'] as const) {
    state.report = { ...report, summary: { ...report.summary, status } };
    act(() => {
      mounted.update(createElement(BriefingDetailScreen));
    });
    expect(state.statusOptions).toBeUndefined();
  }
  state.report = undefined;
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.statusOptions).toBeUndefined();
});

it('does not create a summary status cache entry before the full report is available', () => {
  state.report = undefined;
  const mounted = mount();
  expect(state.statusOptions).toBeUndefined();

  state.report = { ...report, summary: { ...report.summary, status: 'pending' } };
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.statusOptions).toMatchObject({
    enabled: true,
    initialData: { status: 'pending' },
    initialDataUpdatedAt: 1,
    staleTime: 15_000,
  });
});

it('refetches the full report once when the summary reaches a terminal status', () => {
  state.report = { ...report, summary: { ...report.summary, status: 'running' } };
  state.statusData = { status: 'running' };
  const mounted = mount();
  expect(state.refetch).not.toHaveBeenCalled();

  state.statusFetching = true;
  state.statusData = { status: 'ready' };
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.refetch).not.toHaveBeenCalled();

  state.statusFetching = false;
  state.queryFetching = true;
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.refetch).not.toHaveBeenCalled();

  state.queryFetching = false;
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.refetch).toHaveBeenCalledTimes(1);

  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.refetch).toHaveBeenCalledTimes(1);

  state.dataUpdatedAt = 2;
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.refetch).toHaveBeenCalledTimes(2);
});

it('retries the completion refetch after a failed attempt instead of staying on the cached report', async () => {
  vi.useFakeTimers();
  try {
    state.report = { ...report, summary: { ...report.summary, status: 'pending' } };
    state.statusData = { status: 'ready' };
    state.refetch.mockResolvedValue({ isSuccess: false });
    const mounted = mount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.refetch).toHaveBeenCalledTimes(1);

    act(() => {
      mounted.update(createElement(BriefingDetailScreen));
    });
    expect(state.refetch).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.refetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('falls back to polling the full report when the summary status procedure is missing', () => {
  state.report = { ...report, summary: { ...report.summary, status: 'pending' } };
  state.statusData = { status: 'pending' };
  const mounted = mount();
  state.statusError = {
    message: 'No "query"-procedure on path "agentBriefing.summaryStatus"',
    data: { code: 'NOT_FOUND' },
  };
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.removeQueries).not.toHaveBeenCalled();
  expect(mounted.root.findAllByType('FlashList' as ElementType)).toHaveLength(1);
  expect(state.statusOptions?.enabled).toBe(false);
  expect(state.statusOptions?.refetchOnMount?.({ state: { error: state.statusError } })).toBe(
    false
  );
  expect(state.statusOptions?.refetchOnWindowFocus?.({ state: { error: state.statusError } })).toBe(
    false
  );
  expect(state.statusOptions?.refetchOnReconnect?.({ state: { error: state.statusError } })).toBe(
    false
  );
  expect(state.statusOptions?.retry?.(0, state.statusError)).toBe(false);
  expect(state.options?.refetchInterval({ state: { data: state.report } })).toBe(15_000);
});

it('clears both caches and shows missing when summary status reports NOT_FOUND', () => {
  state.report = { ...report, summary: { ...report.summary, status: 'pending' } };
  state.statusData = { status: 'pending' };
  const mounted = mount();
  state.statusError = { data: { code: 'NOT_FOUND' } };
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.removeQueries).toHaveBeenCalledWith({
    queryKey: [['agentBriefing', 'get'], { input: { reportId: 'report-1' }, type: 'query' }],
    exact: true,
  });
  expect(state.removeQueries).toHaveBeenCalledWith({
    queryKey: [
      ['agentBriefing', 'summaryStatus'],
      { input: { reportId: 'report-1' }, type: 'query' },
    ],
    exact: true,
  });
  const queryError = mounted.root.findByType('QueryError' as ElementType);
  expect(queryError.props.variant).toBe('not-found');
});

it('shows denied and invalidates on FORBIDDEN from summary status', () => {
  state.report = { ...report, summary: { ...report.summary, status: 'pending' } };
  state.statusData = { status: 'pending' };
  const mounted = mount();
  const error = { data: { code: 'FORBIDDEN' } };
  state.statusError = error;
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(briefingInvalidation.hook).toHaveBeenCalledWith(error);
  const queryError = mounted.root.findByType('QueryError' as ElementType);
  expect(queryError.props.variant).toBe('permission');
  expect(state.statusOptions?.enabled).toBe(false);
  expect(state.statusOptions?.refetchOnMount?.({ state: { error } })).toBe(false);
  expect(state.statusOptions?.refetchOnWindowFocus?.({ state: { error } })).toBe(false);
  expect(state.statusOptions?.refetchOnReconnect?.({ state: { error } })).toBe(false);
  expect(state.statusOptions?.retry?.(0, error)).toBe(false);
  expect(
    state.statusOptions?.refetchInterval?.({
      state: { data: { status: 'pending' }, error },
    })
  ).toBe(false);
});

it('keeps the cached report rendered on transient summary status errors', () => {
  state.report = { ...report, summary: { ...report.summary, status: 'pending' } };
  state.statusData = { status: 'pending' };
  const mounted = mount();
  state.statusError = new Error('network');
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(mounted.root.findAllByType('FlashList' as ElementType)).toHaveLength(1);
  expect(mounted.root.findAllByType('QueryError' as ElementType)).toHaveLength(0);
  expect(state.statusOptions?.enabled).toBe(true);
  expect(state.statusOptions?.refetchOnMount?.({ state: { error: state.statusError } })).toBe(true);
  expect(state.statusOptions?.retry?.(0, state.statusError)).toBe(true);
  expect(
    state.statusOptions?.refetchInterval?.({
      state: { data: { status: 'pending' }, error: state.statusError },
    })
  ).toBe(15_000);
});

it('uses the frozen report timezone and a localized artifact heading for readable metadata', () => {
  const source: BriefingReport['sources'][number] = {
    id: 'metadata:session',
    sessionId: 'session',
    kind: 'artifact',
    // A stored report still carries the old server-composed English title; the
    // row label stays the localized kind label for every non-activity kind.
    title: 'Captured session metadata',
    excerpt: 'Plan: one step remaining.\n\nChanges: updated files.',
    url: '/cloud/sessions/session',
    occurredAt: '2026-10-28T07:00:00Z',
  };
  state.report = {
    ...report,
    sources: [source],
    sessions: [
      { sessionId: 'session', title: 'Session', url: source.url, status: null, sources: [source] },
    ],
  };
  const mounted = mount();
  expect(state.timestamp).toHaveBeenCalledWith('2026-10-28T07:00:00Z', 'en', 'Europe/Berlin');
  const texts = mounted.root.findAllByType('Text' as ElementType).map(node => node.props.children);
  expect(texts).toContain('agentBriefing.sourceMetadata');
  expect(texts).toContain('Plan: one step remaining.\n\nChanges: updated files.');
  expect(texts).not.toContain('Captured session metadata');
});

it('renders structured metadata from the typed payload', () => {
  const source: BriefingReport['sources'][number] = {
    id: 'metadata:session',
    sessionId: 'session',
    kind: 'artifact',
    url: '/cloud/sessions/session',
    occurredAt: '2026-10-28T07:00:00Z',
    metadata: {
      plan: { done: 1, total: 3, current: 'Editing auth.ts' },
      changes: { files: 2, added: 1200, removed: 4 },
      failure: { kind: 'tool' },
    },
  };
  state.report = { ...report, sources: [source], sessions: [] };
  const mounted = mount();
  const texts = mounted.root.findAllByType('Text' as ElementType).map(node => node.props.children);
  expect(texts).toContain('agentBriefing.sourceMetadata');
  expect(texts).toContain('agentBriefing.metadataPlan');
  expect(texts).toContain('agentBriefing.metadataPlanCurrent');
  expect(texts).toContain('agentBriefing.metadataFiles');
  expect(texts).toContain('agentBriefing.metadataLinesAdded');
  expect(texts).toContain('agentBriefing.metadataLinesRemoved');
  expect(texts).toContain('agentBriefing.metadataFailure');
  expect(texts.some(text => typeof text === 'string' && text.startsWith('Plan: '))).toBe(false);
  expect(formatNumber).toHaveBeenCalledWith(1200, 'en');
});

it('keeps the stored excerpt for a row without structured metadata', () => {
  const source: BriefingReport['sources'][number] = {
    id: 'metadata:session',
    sessionId: 'session',
    kind: 'artifact',
    excerpt: 'Plan: one step remaining.',
    url: '/cloud/sessions/session',
    occurredAt: '2026-10-28T07:00:00Z',
  };
  state.report = { ...report, sources: [source], sessions: [] };
  const mounted = mount();
  const texts = mounted.root.findAllByType('Text' as ElementType).map(node => node.props.children);
  expect(texts).toContain('Plan: one step remaining.');
  expect(texts).not.toContain('agentBriefing.metadataPlan');
});

it('virtualizes source rows in one windowed FlashList keyed by source id', () => {
  const sources: BriefingReport['sources'][number][] = Array.from({ length: 12 }, (_, index) => ({
    id: `source-${index}`,
    sessionId: 'session',
    kind: 'activity',
    title: `Source ${index}`,
    url: `/cloud/sessions/session/${index}`,
    occurredAt: '2026-10-28T07:00:00Z',
  }));
  state.report = { ...report, sources, sessions: [] };
  const mounted = mount();
  expect(mounted.root.findAllByType('FlashList' as ElementType)).toHaveLength(1);
  expect(mounted.root.findAllByType('ScrollView' as ElementType)).toHaveLength(0);
  expect(flashListState.props?.data).toBe(sources);
  for (const source of sources) {
    expect(flashListState.props?.keyExtractor(source, 0)).toBe(source.id);
  }
  expect(flashListState.renderedIds).toEqual(['source-0', 'source-1']);
  expect(flashListState.renderedIds.length).toBeLessThan(sources.length);
  expect(mounted.root.findAllByType('Pressable' as ElementType)).toHaveLength(
    flashListState.windowSize
  );
});

it('keeps the sources section label and an empty list for activity with no sources', () => {
  state.report = { ...report, sources: [], sessions: [] };
  const mounted = mount();
  const sectionLabels = mounted.root
    .findAllByType('Section' as ElementType)
    .map(node => node.props.label);
  expect(sectionLabels).toContain('agentBriefing.sources');
  expect(flashListState.props?.data).toEqual([]);
});

const unreadReport: BriefingReport = { ...report, readAt: null };

it('loads and marks an unread report through one open mutation under the read query key', async () => {
  state.report = unreadReport;
  mount();
  expect(state.options?.queryKey).toEqual([
    ['agentBriefing', 'get'],
    { input: { reportId: 'report-1' }, type: 'query' },
  ]);
  expect(state.options?.networkMode).toBeUndefined();
  expect(state.options?.staleTime).toBe(0);
  const signal = new AbortController().signal;
  const result = await state.options?.queryFn?.({ signal });
  expect(openReport.mutate).toHaveBeenCalledTimes(1);
  expect(openReport.mutate).toHaveBeenCalledWith({ reportId: 'report-1' }, { signal });
  expect(result).toBe(unreadReport);
  expect(announce.error).not.toHaveBeenCalled();
});

it('announces one localized failure when the open reports a failed read mark', async () => {
  state.report = unreadReport;
  openReport.mutate.mockResolvedValue({ report: unreadReport, readMarkFailed: true });
  mount();
  const signal = new AbortController().signal;
  await state.options?.queryFn?.({ signal });
  await state.options?.queryFn?.({ signal });
  expect(announce.error).toHaveBeenCalledTimes(1);
  expect(announce.error).toHaveBeenCalledWith('agentBriefing.readMarkFailed');
  expect(announce.error).not.toHaveBeenCalledWith('common.somethingWentWrong');
  expect(sonner.error).not.toHaveBeenCalled();
});

it('does not announce a failed read mark after the request aborts or the screen unmounts', async () => {
  state.report = unreadReport;

  let resolveAborted: (value: { report: BriefingReport; readMarkFailed: boolean }) => void = () =>
    undefined;
  openReport.mutate.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        resolveAborted = resolve;
      })
  );
  const mounted = mount();
  const aborted = new AbortController();
  const abortedPromise = state.options?.queryFn?.({ signal: aborted.signal });
  aborted.abort();
  resolveAborted({ report: unreadReport, readMarkFailed: true });
  await abortedPromise;
  expect(announce.error).not.toHaveBeenCalled();

  let resolveUnmounted: (value: { report: BriefingReport; readMarkFailed: boolean }) => void = () =>
    undefined;
  openReport.mutate.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        resolveUnmounted = resolve;
      })
  );
  const options = state.options;
  const unmountedPromise = options?.queryFn?.({ signal: new AbortController().signal });
  act(() => {
    mounted.unmount();
  });
  renderer = undefined;
  resolveUnmounted({ report: unreadReport, readMarkFailed: true });
  await unmountedPromise;
  expect(announce.error).not.toHaveBeenCalled();
});

function openSource(source: BriefingReport['sources'][number]) {
  state.report = { ...report, sources: [source], sessions: [] };
  const mounted = mount();
  const row = mounted.root.findByType('Pressable' as ElementType);
  const press = row.props.onPress as () => void;
  act(press);
}

it('opens session and external sources without changing the global organization', () => {
  openSource({
    id: 'activity:session',
    sessionId: 'session',
    kind: 'activity',
    title: 'Session state',
    url: '/cloud/sessions/session',
    occurredAt: '2026-10-28T07:00:00Z',
  });
  expect(router.push).toHaveBeenCalledWith('/session');
  openSource({
    id: 'pr:one',
    sessionId: 'session',
    kind: 'pull_request',
    url: 'https://example.com/pr/1',
    occurredAt: '2026-10-28T07:00:00Z',
  });
  expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/pr/1', {
    label: 'common.pullRequest',
  });
  expect(router.push).toHaveBeenCalledTimes(1);
  expect(organization.setOrganizationId).not.toHaveBeenCalled();
});
