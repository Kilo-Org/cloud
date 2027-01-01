/* eslint-disable max-lines -- the laziness, pagination, and error-state contracts share one FlashList harness. */
// Audit-report laziness contract: the screen loads only the SQL-aggregated
// summary on mount, mounts no event query while every finding is collapsed, and
// requests one 20-row keyset page the first time a finding is expanded.
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { QueryClientProvider } from '@tanstack/react-query';
import type * as ReactQueryModule from '@tanstack/react-query';
import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import { i18n } from '@/i18n';
import { createTestQueryClient } from '@/test/render-with-providers';
import { AuditReportScreen } from './audit-report-screen';

const personalQueryOptions = vi.hoisted(() => vi.fn(() => ({ queryKey: ['summary'] })));
const orgQueryOptions = vi.hoisted(() => vi.fn(() => ({ queryKey: ['org-summary'] })));
const personalEventsOptions = vi.hoisted(() =>
  vi.fn((input: unknown, options: unknown) => ({
    queryKey: ['events', input],
    input,
    ...(options as object),
  }))
);
const orgEventsOptions = vi.hoisted(() =>
  vi.fn((input: unknown, options: unknown) => ({
    queryKey: ['org-events', input],
    input,
    ...(options as object),
  }))
);
const useQuery = vi.hoisted(() => vi.fn());
const useInfiniteQuery = vi.hoisted(() => vi.fn());
const realQueryHooks = vi.hoisted(() => ({
  useInfiniteQuery: undefined as typeof ReactQueryModule.useInfiniteQuery | undefined,
}));
const formatDateOptions = vi.hoisted(() => vi.fn<(options?: Intl.DateTimeFormatOptions) => void>());

const flashListMock = vi.hoisted(() => {
  type CellProps = {
    item: unknown;
    index: number;
    renderItem?: (info: { item: unknown; index: number }) => ReactNode;
  };
  function RecyclingCell({ item, index, renderItem }: CellProps) {
    return renderItem ? renderItem({ item, index }) : null;
  }
  return (props: {
    data: readonly unknown[];
    renderItem?: (info: { item: unknown; index: number }) => ReactNode;
    keyExtractor?: (item: unknown, index: number) => string;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
  }) => {
    const rows = props.data.map((item, index) =>
      createElement(RecyclingCell, { key: index, item, index, renderItem: props.renderItem })
    );
    return createElement(
      'FlashList',
      props,
      props.ListHeaderComponent,
      ...rows,
      props.ListFooterComponent
    );
  };
});

vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  Platform: { OS: 'ios' },
  I18nManager: { isRTL: false },
}));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  FileText: 'FileText',
  ShieldOff: 'ShieldOff',
}));
vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    securityAgent: {
      getAuditReportSummary: { queryOptions: personalQueryOptions },
      listAuditReportFindingEvents: {
        infiniteQueryOptions: personalEventsOptions,
        infiniteQueryKey: (input: unknown) => ['events', input],
      },
    },
    organizations: {
      securityAgent: {
        getAuditReportSummary: { queryOptions: orgQueryOptions },
        listAuditReportFindingEvents: {
          infiniteQueryOptions: orgEventsOptions,
          infiniteQueryKey: (input: unknown) => ['org-events', input],
        },
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQueryModule>();
  realQueryHooks.useInfiniteQuery = actual.useInfiniteQuery;
  return {
    ...actual,
    useQuery,
    useInfiniteQuery,
  };
});
vi.mock('@kilocode/app-shared/security-agent', async importOriginal => {
  const actual = await importOriginal<typeof SecurityAgentModule>();
  return {
    ...actual,
    isPersonalSecurityScope: (scope: string) => scope === 'personal',
  };
});
vi.mock('@/lib/format', () => ({
  formatCalendarDate: String,
  formatDate: (value: unknown, _locale?: string, options?: Intl.DateTimeFormatOptions) => {
    formatDateOptions(options);
    return String(value);
  },
  formatNumber: String,
}));
vi.mock('@/lib/utils', () => ({
  capitalize: (value: string) => value.charAt(0).toUpperCase() + value.slice(1),
  cn: (...classes: (string | undefined)[]) => classes.filter(Boolean).join(' '),
  parseTimestamp: (value: unknown) => value,
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666' }),
}));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({ reducedMotion: false, scrollAnimated: true }),
  selectReducedMotionEntrance: <T,>(reducedMotion: boolean, entrance: T) =>
    reducedMotion ? undefined : entrance,
}));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  useSharedValue: (value: unknown) => ({ value }),
  useAnimatedStyle: () => ({}),
  withTiming: (value: unknown) => ({ __timing: true, value }),
  FadeIn: { duration: (ms: number) => ({ __fadeIn: ms }) },
  LinearTransition: { duration: (ms: number) => ({ __linearTransition: ms }) },
}));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: 'TabScreenScrollView',
  useTabBarBottomPadding: () => 0,
}));

type R = TestRenderer.ReactTestRenderer;
type I = TestRenderer.ReactTestInstance;

const EVENT_TIMESTAMP_OPTIONS: Intl.DateTimeFormatOptions = {
  timeZone: 'UTC',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
};

function auditEvent(overrides: Record<string, unknown>) {
  return {
    id: 'e1',
    action: 'security.finding.created',
    label: 'Imported',
    occurredAt: '2026-01-01T00:00:00.000Z',
    sourceOccurredAt: null,
    recordedAt: '2026-01-01T00:00:00.000Z',
    actor: { type: 'system', displayName: 'Kilo system', masked: false },
    beforeState: null,
    afterState: null,
    metadata: null,
    legacySupplemental: false,
    ...overrides,
  };
}

const FINDING = {
  findingId: '11111111-1111-4111-8111-111111111111',
  source: 'dependabot',
  sourceId: null,
  repository: 'org/repo',
  title: 'Prototype pollution in minimist',
  severity: 'critical',
  status: 'ignored',
  packageName: 'minimist',
  packageEcosystem: 'npm',
  manifestPath: 'package.json',
  patchedVersion: null,
  ghsaId: null,
  cveId: null,
  cweIds: [],
  cvssScore: null,
  dependabotUrl: null,
  firstDetectedAt: '2026-01-01T00:00:00.000Z',
  canonicalFindingId: null,
  deleted: false,
  sla: { status: 'unknown', deadline: null, reason: 'missing_recorded_deadline' },
  hasLegacySupplementalActivity: false,
  firstOccurredAt: '2026-01-01T00:00:00.000Z',
  eventCount: 5,
};

function makeReport(overrides: Record<string, unknown> = {}) {
  return {
    reportVersion: 1,
    owner: { type: 'user', id: 'u1', displayName: 'Personal owner' },
    period: {
      start: '2026-01-01T00:00:00.000Z',
      endExclusive: '2026-01-02T00:00:00.000Z',
      displayEnd: '2026-01-01',
      timeZone: 'UTC',
    },
    generatedAt: '2026-01-02T00:00:00.000Z',
    dataThrough: '2026-01-02T00:00:00.000Z',
    reliableCoverageStart: '2025-01-01T00:00:00.000Z',
    evidenceBasis: 'recorded_by_kilo',
    hasLegacySupplementalActivity: false,
    totalFindingCount: 1,
    availableRepositories: ['org/repo'],
    summary: {
      findingCount: 1,
      activityCount: 26,
      bySeverity: { critical: 1, high: 0, medium: 0, low: 0 },
      byAction: {},
    },
    findings: [FINDING],
    ...overrides,
  };
}

let mounted: R | undefined = undefined;

function queryResult(report: ReturnType<typeof makeReport>) {
  return {
    isLoading: false,
    isError: false,
    isPending: false,
    isPaused: false,
    error: null,
    data: { status: 'ok', report, summary: report },
    refetch: vi.fn(),
  };
}

function infiniteState(overrides: Record<string, unknown> = {}) {
  return {
    data: undefined,
    isLoading: false,
    isPending: false,
    isPaused: false,
    isError: false,
    isFetchNextPageError: false,
    isFetchingNextPage: false,
    error: null,
    refetch: vi.fn(),
    fetchNextPage: vi.fn(),
    hasNextPage: false,
    ...overrides,
  };
}

function setReport(report: ReturnType<typeof makeReport>) {
  useQuery.mockReturnValue(queryResult(report));
}

type EventsState =
  | Record<string, unknown>
  | ((input: { findingId: string }) => Record<string, unknown>);

function setEvents(state: EventsState = {}) {
  useInfiniteQuery.mockImplementation(
    (options: { enabled?: boolean; queryKey?: readonly unknown[] }) => {
      if (!options.enabled) {
        return infiniteState({ enabled: false });
      }
      if (typeof state === 'function') {
        const input = options.queryKey?.[1] as { findingId?: string } | undefined;
        return infiniteState(input?.findingId ? state({ findingId: input.findingId }) : {});
      }
      return infiniteState(state);
    }
  );
}

function renderScreen(report: ReturnType<typeof makeReport> = makeReport()): R {
  setReport(report);
  act(() => {
    mounted = TestRenderer.create(createElement(AuditReportScreen, { scope: 'personal' }));
  });
  const r = mounted;
  if (!r) {
    throw new Error('renderer was not created');
  }
  return r;
}

function press(root: I, accessibilityLabel: string) {
  const [control] = root.findAll(
    node => typeof node.type === 'string' && node.props.accessibilityLabel === accessibilityLabel
  );
  if (!control) {
    throw new Error(`no control labelled ${accessibilityLabel}`);
  }
  act(() => {
    (control.props.onPress as () => void)();
  });
}

function joinText(children: unknown): string | undefined {
  if (typeof children === 'string') {
    return children;
  }
  if (typeof children === 'number') {
    return String(children);
  }
  if (Array.isArray(children)) {
    return children.map(child => joinText(child)).join('');
  }
  return undefined;
}

function textStrings(root: I): string[] {
  return root
    .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
    .map(node => joinText(node.props.children))
    .filter((child): child is string => typeof child === 'string');
}

function paginatedEvents(prefix: string, count: number, labelPrefix = prefix) {
  return Array.from({ length: count }, (_, index) =>
    auditEvent({
      id: `${prefix}${index}`,
      action: 'custom.event',
      label: `${labelPrefix} event ${index}`,
      occurredAt: '2026-01-01T00:00:00.000Z',
    })
  );
}

function hasEventTimestampOptions(options: unknown): boolean {
  if (typeof options !== 'object' || options === null) {
    return false;
  }
  return Object.entries(EVENT_TIMESTAMP_OPTIONS).every(
    ([key, expected]) => (options as Record<string, unknown>)[key] === expected
  );
}

function eventTimestampReads(): number {
  return formatDateOptions.mock.calls.filter(([options]) => hasEventTimestampOptions(options))
    .length;
}

beforeEach(() => {
  useQuery.mockReset();
  useInfiniteQuery.mockReset();
  personalQueryOptions.mockClear();
  personalEventsOptions.mockClear();
  formatDateOptions.mockClear();
  setEvents();
});

afterEach(async () => {
  act(() => mounted?.unmount());
  mounted = undefined;
  await i18n.changeLanguage('en');
});

describe('AuditReportScreen collapsed finding sections', () => {
  it('leaves the events of a collapsed finding unread', () => {
    setEvents({
      data: {
        pages: [
          {
            status: 'ok',
            events: [
              auditEvent({
                id: 'e1',
                action: 'security.finding.auto_dismissed',
                label: 'Auto dismissed',
                afterState: { status: 'ignored', reason_code: 'not_used' },
                metadata: { reason_code: 'not_used', confidence: 'high' },
              }),
            ],
            nextCursor: null,
          },
        ],
        pageParams: [undefined],
      },
    });
    const root = renderScreen();

    expect(eventTimestampReads()).toBe(1);
    expect(textStrings(root.root)).not.toContain('Reason: Vulnerable code is not used');
    expect(textStrings(root.root)).not.toContain('Confidence: High');
  });

  it('reads every event once the section is expanded', () => {
    const events = [
      auditEvent({
        id: 'e1',
        action: 'security.finding.auto_dismissed',
        label: 'Auto dismissed',
        afterState: { status: 'ignored', reason_code: 'not_used' },
        metadata: { reason_code: 'not_used', confidence: 'high' },
      }),
      auditEvent({ id: 'e2' }),
    ];
    setEvents({
      data: {
        pages: [{ status: 'ok', events, nextCursor: null }],
        pageParams: [undefined],
      },
    });
    const root = renderScreen();
    expect(eventTimestampReads()).toBe(1);

    press(root.root, FINDING.title);

    expect(eventTimestampReads()).toBe(1 + events.length);
    expect(textStrings(root.root)).toContain('Reason: Vulnerable code is not used');
    expect(textStrings(root.root)).toContain('Confidence: High');
  });
});

describe('AuditReportScreen lazy finding event loading', () => {
  it('loads only the summary and fetches zero event pages while findings stay collapsed', () => {
    const root = renderScreen();

    expect(personalQueryOptions).toHaveBeenCalledWith({});
    expect(personalEventsOptions).not.toHaveBeenCalled();
    expect(useInfiniteQuery).not.toHaveBeenCalled();
    expect(eventTimestampReads()).toBe(1);
    expect(textStrings(root.root)).not.toContain('p event 0');
  });

  it('fetches page one lazily on expand with the summary period, cutoff, and limit', () => {
    const firstPage = paginatedEvents('p', 20);
    setEvents({
      data: {
        pages: [
          {
            status: 'ok',
            events: firstPage,
            nextCursor: { effectiveAt: '2026-01-01T00:00:00.000000Z', id: 'p19' },
          },
        ],
        pageParams: [undefined],
      },
    });
    const root = renderScreen();

    press(root.root, FINDING.title);

    expect(personalEventsOptions).toHaveBeenCalledWith(
      {
        startDate: '2026-01-01',
        endDate: '2026-01-01',
        findingId: FINDING.findingId,
        limit: 20,
        dataThroughCursor: '2026-01-02T00:00:00.000Z',
      },
      expect.objectContaining({ getNextPageParam: expect.any(Function) })
    );
    const enabledOptions = useInfiniteQuery.mock.calls
      .map(call => call[0] as { enabled?: boolean; maxPages?: number })
      .find(options => options.enabled === true);
    expect(enabledOptions).toMatchObject({
      maxPages: 5,
      refetchOnMount: false,
      refetchOnReconnect: false,
    });
    expect(textStrings(root.root)).toContain('p event 0');
    expect(textStrings(root.root)).toContain('p event 19');
    expect(eventTimestampReads()).toBe(1 + 20);
  });

  it('loads the next keyset page through fetchNextPage instead of slicing in memory', () => {
    const fetchNextPage = vi.fn();
    setEvents({
      data: {
        pages: [
          {
            status: 'ok',
            events: paginatedEvents('p', 20),
            nextCursor: { effectiveAt: '2026-01-01T00:00:00.000001Z', id: 'p19' },
          },
        ],
        pageParams: [undefined],
      },
      hasNextPage: true,
      fetchNextPage,
    });
    const root = renderScreen();
    press(root.root, FINDING.title);

    press(root.root, i18n.t('common.loadMore'));

    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('reconciles stale retained event pages on mount after the observer subscribes', async () => {
    const queryClient = createTestQueryClient();
    const input = {
      startDate: '2026-01-01',
      endDate: '2026-01-01',
      findingId: FINDING.findingId,
      limit: 20,
      dataThroughCursor: '2026-01-02T00:00:00.000Z',
    };
    const key = ['events', input];
    const cursor = { effectiveAt: '2026-01-01T00:00:00.000001Z', id: 'old19' };
    queryClient.setQueryData(key, {
      pages: Array.from({ length: 3 }, (_, page) => ({
        status: 'ok',
        events: paginatedEvents(`old${page}-`, 20),
        nextCursor: cursor,
      })),
      pageParams: [0, 1, 2],
    });
    await queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' });

    const requestedPageParams: unknown[] = [];
    const originalEventsOptions = personalEventsOptions.getMockImplementation();
    personalEventsOptions.mockImplementation((inputArg: unknown, options: unknown) => ({
      queryKey: ['events', inputArg],
      input: inputArg,
      initialPageParam: 0,
      queryFn: ({ pageParam }: { pageParam: unknown }) => {
        requestedPageParams.push(pageParam);
        return Promise.resolve({
          status: 'ok',
          events: paginatedEvents('fresh', 20),
          nextCursor: null,
        });
      },
      ...(options as object),
    }));
    useInfiniteQuery.mockImplementation(realQueryHooks.useInfiniteQuery as never);

    try {
      setReport(makeReport());
      const created: { renderer?: R } = {};
      await act(async () => {
        created.renderer = TestRenderer.create(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(AuditReportScreen, { scope: 'personal' })
          )
        );
        await Promise.resolve();
      });
      const renderer = created.renderer;
      mounted = renderer;
      if (!renderer) {
        throw new Error('renderer was not created');
      }
      press(renderer.root, FINDING.title);
      await act(async () => {
        await new Promise<void>(resolve => {
          setTimeout(resolve, 0);
        });
      });

      expect(requestedPageParams).toEqual([0]);
      const entry = queryClient.getQueryCache().find({ queryKey: key, exact: true });
      expect(entry).toBeDefined();
      expect((entry?.state.data as { pages: unknown[] } | undefined)?.pages).toHaveLength(1);
    } finally {
      if (originalEventsOptions) {
        personalEventsOptions.mockImplementation(originalEventsOptions);
      }
    }
  });

  it('stops offering pages at the bounded retention limit', () => {
    const pages = Array.from({ length: 5 }, (_, page) => ({
      status: 'ok',
      events: paginatedEvents(`p${page}-`, 20),
      nextCursor: { effectiveAt: '2026-01-01T00:00:00.000001Z', id: `p${page}-19` },
    }));
    setEvents({
      data: { pages, pageParams: pages.map(() => undefined) },
      hasNextPage: true,
    });
    const root = renderScreen();
    press(root.root, FINDING.title);

    expect(
      root.root.findAll(
        node =>
          typeof node.type === 'string' &&
          (node.type as string) === 'Button' &&
          node.props.accessibilityLabel === i18n.t('common.loadMore')
      )
    ).toHaveLength(0);
    expect(textStrings(root.root)).toContain(i18n.t('common.truncated'));
  });

  it('does not claim truncation when the server has no further pages', () => {
    setEvents({
      data: {
        pages: [
          {
            status: 'ok',
            events: paginatedEvents('p', 20),
            nextCursor: null,
          },
        ],
        pageParams: [undefined],
      },
    });
    const root = renderScreen();
    press(root.root, FINDING.title);

    expect(textStrings(root.root)).not.toContain(i18n.t('common.truncated'));
  });

  it('renders the initial loading, empty, and retryable error states inside an expanded finding', () => {
    setEvents({ isLoading: true, isPending: true });
    const root = renderScreen();
    press(root.root, FINDING.title);
    expect(
      root.root.findAll(
        node => typeof node.type === 'string' && (node.type as string) === 'Skeleton'
      ).length
    ).toBeGreaterThan(0);

    act(() => mounted?.unmount());
    setEvents({
      data: { pages: [{ status: 'ok', events: [], nextCursor: null }], pageParams: [undefined] },
    });
    const emptyRoot = renderScreen();
    press(emptyRoot.root, FINDING.title);
    expect(textStrings(emptyRoot.root)).not.toContain('p event 0');

    act(() => mounted?.unmount());
    const refetch = vi.fn();
    setEvents({ isError: true, error: { data: { code: 'INTERNAL_SERVER_ERROR' } }, refetch });
    const errorRoot = renderScreen();
    press(errorRoot.root, FINDING.title);
    const errors = errorRoot.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'QueryError'
    );
    expect(errors).toHaveLength(1);
    expect(typeof errors[0]?.props.onRetry).toBe('function');
    const retry = errors[0]?.props.onRetry as (() => void) | undefined;
    act(() => {
      retry?.();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('surfaces a query_failed event page as a retryable error', () => {
    const refetch = vi.fn();
    setEvents({
      data: {
        pages: [{ status: 'query_failed', message: 'Report query did not finish' }],
        pageParams: [undefined],
      },
      refetch,
    });
    const root = renderScreen();
    press(root.root, FINDING.title);

    const [error] = root.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'QueryError'
    );
    expect(error?.props.message).toBe(i18n.t('securityAgent.auditReport.queryFailed'));
    expect(typeof error?.props.onRetry).toBe('function');
    const retry = error?.props.onRetry as (() => void) | undefined;
    act(() => {
      retry?.();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('renders an offline error instead of an empty timeline while paused', () => {
    setEvents({ isPending: true, isPaused: true });
    const root = renderScreen();
    press(root.root, FINDING.title);

    const [error] = root.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'QueryError'
    );
    expect(error?.props.variant).toBe('offline');
    expect(typeof error?.props.onRetry).toBe('function');
  });

  it('does not offer a retry for a non-retryable FORBIDDEN event query', () => {
    setEvents({ isError: true, error: { data: { code: 'FORBIDDEN' } } });
    const root = renderScreen();
    press(root.root, FINDING.title);

    const [error] = root.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'QueryError'
    );
    expect(error).toBeDefined();
    expect(error?.props.onRetry).toBeUndefined();
  });

  it('offers a retry for a failed next-page fetch', () => {
    const fetchNextPage = vi.fn();
    setEvents({
      data: {
        pages: [
          {
            status: 'ok',
            events: paginatedEvents('p', 20),
            nextCursor: { effectiveAt: '2026-01-01T00:00:00.000001Z', id: 'p19' },
          },
        ],
        pageParams: [undefined],
      },
      isFetchNextPageError: true,
      fetchNextPage,
    });
    const root = renderScreen();
    press(root.root, FINDING.title);

    const [retry] = root.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Button' &&
        node.props.accessibilityLabel === i18n.t('common.retryLoadingMore')
    );
    expect(retry).toBeDefined();
    const onPress = retry?.props.onPress as (() => void) | undefined;
    act(() => {
      onPress?.();
    });
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('renders same-millisecond tiebreak events in one page without dropping rows', () => {
    const tied = [
      auditEvent({
        id: 't1',
        action: 'custom.event',
        label: 'tie one',
        occurredAt: '2026-01-01T00:00:00.123456Z',
      }),
      auditEvent({
        id: 't2',
        action: 'custom.event',
        label: 'tie two',
        occurredAt: '2026-01-01T00:00:00.123456Z',
      }),
    ];
    setEvents({
      data: { pages: [{ status: 'ok', events: tied, nextCursor: null }], pageParams: [undefined] },
    });
    const root = renderScreen();
    press(root.root, FINDING.title);

    expect(textStrings(root.root)).toContain('tie one');
    expect(textStrings(root.root)).toContain('tie two');
  });

  it('does not rebuild an unaffected expanded finding when another one toggles', () => {
    const findingA = {
      ...FINDING,
      findingId: '11111111-1111-4111-8111-111111111111',
      title: 'Finding A',
    };
    const findingB = {
      ...FINDING,
      findingId: '22222222-2222-4222-8222-222222222222',
      title: 'Finding B',
    };
    setEvents(({ findingId }) => ({
      data: {
        pages: [
          {
            status: 'ok',
            events: [
              auditEvent({
                id: findingId,
                action: 'custom.event',
                label: findingId === findingA.findingId ? 'Event A' : 'Event B',
              }),
            ],
            nextCursor: null,
          },
        ],
        pageParams: [undefined],
      },
    }));
    const root = renderScreen(makeReport({ findings: [findingA, findingB] }));

    press(root.root, 'Finding A');
    press(root.root, 'Finding B');
    formatDateOptions.mockClear();

    press(root.root, 'Finding A');

    expect(eventTimestampReads()).toBe(0);
    expect(textStrings(root.root)).toContain('Event B');
  });

  it('starts a recycled cell at the new finding state without an entrance animation', () => {
    const findingA = {
      ...FINDING,
      findingId: '11111111-1111-4111-8111-111111111111',
      title: 'Finding A',
    };
    const findingB = {
      ...FINDING,
      findingId: '22222222-2222-4222-8222-222222222222',
      title: 'Finding B',
    };
    setEvents(({ findingId }) => ({
      data: {
        pages: [
          {
            status: 'ok',
            events: [
              auditEvent({
                id: findingId,
                action: 'custom.event',
                label: findingId === findingA.findingId ? 'Event A' : 'Event B',
              }),
            ],
            nextCursor: null,
          },
        ],
        pageParams: [undefined],
      },
    }));
    const root = renderScreen(makeReport({ findings: [findingA, findingB] }));

    press(root.root, 'Finding B');
    setReport(makeReport({ findings: [findingB, findingA] }));
    act(() => {
      mounted?.update(createElement(AuditReportScreen, { scope: 'personal' }));
    });

    const expandedBodies = root.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Animated.View' &&
        String(node.props.className ?? '').includes('gap-3 pt-3')
    );
    expect(expandedBodies).toHaveLength(1);
    expect(expandedBodies[0]?.props.entering).toBeUndefined();
    expect(textStrings(root.root)).toContain('Event B');
  });

  it('keeps each finding event query and page state isolated when cells are recycled', () => {
    const findingA = {
      ...FINDING,
      findingId: '11111111-1111-4111-8111-111111111111',
      title: 'Finding A',
    };
    const findingB = {
      ...FINDING,
      findingId: '22222222-2222-4222-8222-222222222222',
      title: 'Finding B',
    };
    const fetchNextA = vi.fn();
    const fetchNextB = vi.fn();
    setEvents(({ findingId }) => ({
      data: {
        pages: [
          {
            status: 'ok',
            events: paginatedEvents(
              `${findingId}-`,
              20,
              findingId === findingA.findingId ? 'a' : 'b'
            ),
            nextCursor: {
              effectiveAt: '2026-01-01T00:00:00.000001Z',
              id: findingId,
            },
          },
        ],
        pageParams: [undefined],
      },
      hasNextPage: true,
      fetchNextPage: findingId === findingA.findingId ? fetchNextA : fetchNextB,
    }));
    const root = renderScreen(makeReport({ findings: [findingA, findingB] }));
    press(root.root, 'Finding A');
    press(root.root, 'Finding B');

    const loadMore = root.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Button' &&
        node.props.accessibilityLabel === i18n.t('common.loadMore')
    );
    expect(loadMore).toHaveLength(2);
    const onPress = loadMore[0]?.props.onPress as (() => void) | undefined;
    act(() => {
      onPress?.();
    });
    expect(fetchNextA).toHaveBeenCalledTimes(1);
    expect(fetchNextB).not.toHaveBeenCalled();

    setReport(makeReport({ findings: [findingB, findingA] }));
    act(() => {
      mounted?.update(createElement(AuditReportScreen, { scope: 'personal' }));
    });

    const texts = textStrings(root.root);
    expect(texts).toContain('a event 0');
    expect(texts).toContain('b event 0');
  });

  it('relabels mounted event rows when the language changes', async () => {
    setEvents({
      data: {
        pages: [{ status: 'ok', events: [auditEvent({ id: 'system' })], nextCursor: null }],
        pageParams: [undefined],
      },
    });
    const root = renderScreen();
    press(root.root, FINDING.title);
    const hasActor = (label: string) =>
      textStrings(root.root).some(line => line.endsWith(`· ${label}`));
    const englishLabel = i18n.t('securityAgent.auditReport.actorSystem');
    expect(hasActor(englishLabel)).toBe(true);

    await act(async () => {
      await i18n.changeLanguage('de');
    });

    const germanLabel = i18n.t('securityAgent.auditReport.actorSystem');
    expect(germanLabel).not.toBe(englishLabel);
    expect(hasActor(germanLabel)).toBe(true);
  });
});
