/* eslint-disable max-lines -- the laziness, pagination, and cell-recycling contracts share one FlashList harness. */
// Audit-report laziness contract: a collapsed finding section must not mount its
// event card or fetch any event page. Expanding the section issues one keyset
// page request (limit 20) and `Load more` calls `fetchNextPage` instead of
// slicing a locally downloaded event array.

import { createElement, type ReactNode, useState } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import { i18n } from '@/i18n';
import { AuditReportScreen } from './audit-report-screen';

const personalQueryOptions = vi.hoisted(() => vi.fn((input: unknown) => ({ __input: input })));
const orgQueryOptions = vi.hoisted(() => vi.fn((input: unknown) => ({ __input: input })));
const personalEventsOptions = vi.hoisted(() =>
  vi.fn((input: unknown, options: unknown) => ({ __input: input, __options: options }))
);
const orgEventsOptions = vi.hoisted(() =>
  vi.fn((input: unknown, options: unknown) => ({ __input: input, __options: options }))
);
const useQuery = vi.hoisted(() => vi.fn());
const useInfiniteQuery = vi.hoisted(() => vi.fn());
const personalEventsKey = vi.hoisted(() =>
  vi.fn((input: unknown) => [
    ['securityAgent', 'getAuditReportFindingEvents'],
    { input, type: 'infinite' },
  ])
);
const orgEventsKey = vi.hoisted(() =>
  vi.fn((input: unknown) => [
    ['organizations', 'securityAgent', 'getAuditReportFindingEvents'],
    { input, type: 'infinite' },
  ])
);
const connectivity = vi.hoisted(() => ({ status: 'online' as 'online' | 'offline' | 'unknown' }));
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
      getAuditReportFindingEvents: {
        infiniteQueryOptions: personalEventsOptions,
        infiniteQueryKey: personalEventsKey,
      },
    },
    organizations: {
      securityAgent: {
        getAuditReportSummary: { queryOptions: orgQueryOptions },
        getAuditReportFindingEvents: {
          infiniteQueryOptions: orgEventsOptions,
          infiniteQueryKey: orgEventsKey,
        },
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery,
  useInfiniteQuery,
  useQueryClient: () => ({
    getQueryCache: () => ({ find: () => undefined }),
    cancelQueries: () => Promise.resolve(),
    query: () => Promise.resolve(),
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => connectivity.status,
}));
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

type AuditEvent = {
  id: string;
  action: string;
  label: string;
  occurredAt: string;
  sourceOccurredAt: string | null;
  recordedAt: string;
  actor: { type: string; displayName: string; masked: boolean };
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  metadata: Record<string, unknown> | null;
  legacySupplemental: boolean;
};

function auditEvent(overrides: Record<string, unknown>): AuditEvent {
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

const EVENTS: AuditEvent[] = [
  auditEvent({}),
  auditEvent({
    id: 'e2',
    action: 'security.finding.analysis_completed',
    label: 'Analysis completed',
    afterState: { analysis_status: 'completed', confidence: 'medium' },
  }),
  auditEvent({
    id: 'e3',
    action: 'security.finding.auto_dismissed',
    label: 'Auto dismissed',
    afterState: { status: 'ignored', reason_code: 'not_used' },
    metadata: { reason_code: 'not_used', confidence: 'high' },
  }),
];

function paginatedEvents(prefix: string, count: number): AuditEvent[] {
  return Array.from({ length: count }, (_, index) =>
    auditEvent({
      id: `${prefix}${index}`,
      action: 'custom.event',
      label: `${prefix} event ${index}`,
    })
  );
}

function finding(findingId: string, title: string, eventCount = EVENTS.length) {
  return {
    findingId,
    source: 'dependabot',
    sourceId: null,
    repository: 'org/repo',
    title,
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
    eventCount,
    firstOccurredAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeSummary(findings: ReturnType<typeof finding>[]) {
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
    dataThrough: '2026-01-02T00:00:00.123456Z',
    snapshot: '100:100:',
    reliableCoverageStart: '2025-01-01T00:00:00.000Z',
    evidenceBasis: 'recorded_by_kilo',
    hasLegacySupplementalActivity: false,
    summary: {
      findingCount: findings.length,
      activityCount: findings.reduce((sum, item) => sum + item.eventCount, 0),
      bySeverity: { critical: findings.length, high: 0, medium: 0, low: 0 },
      byAction: {},
    },
    findings,
  };
}

let eventsByFinding = new Map<string, AuditEvent[]>();
let pageCounts = new Map<string, number>();
let eventsOverride:
  | ((input: { findingId: string }) => Record<string, unknown> | undefined)
  | undefined = undefined;
let currentSummary = makeSummary([finding('f1', 'Finding A')]);
let mounted: R | undefined = undefined;

function setSummary(findings: ReturnType<typeof finding>[]) {
  currentSummary = makeSummary(findings);
}

function setEvents(findingId: string, events: AuditEvent[]) {
  eventsByFinding.set(findingId, events);
}

function useEventsQueryMock(options: Record<string, unknown>) {
  const input = (options.__input ?? {}) as {
    findingId: string;
    limit?: number;
  };
  const override = eventsOverride?.(input);
  const [, forceRender] = useState(0);
  if (override) {
    return {
      isPending: false,
      isError: false,
      isPaused: false,
      isFetchNextPageError: false,
      fetchStatus: 'idle',
      error: null,
      data: { pages: [] },
      hasNextPage: false,
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
      ...override,
    };
  }
  const all = eventsByFinding.get(input.findingId) ?? [];
  const limit = input.limit ?? 20;
  const pageCount = pageCounts.get(input.findingId) ?? 1;
  const pages = Array.from({ length: pageCount }, (_, pageIndex) => {
    const pageEvents = all.slice(pageIndex * limit, (pageIndex + 1) * limit);
    const pageHasMore = (pageIndex + 1) * limit < all.length;
    return {
      status: 'ok',
      report: {
        reportVersion: 1,
        findingId: input.findingId,
        snapshot: currentSummary.snapshot,
        dataThrough: currentSummary.dataThrough,
        events: pageEvents,
        nextCursor: pageHasMore
          ? {
              effectiveAt: pageEvents.at(-1)?.occurredAt ?? currentSummary.dataThrough,
              id: pageEvents.at(-1)?.id ?? '',
            }
          : null,
        hasMore: pageHasMore,
      },
    };
  });
  const hasNextPage = pageCount * limit < all.length;
  return {
    isPending: false,
    isError: false,
    isPaused: false,
    isFetchNextPageError: false,
    fetchStatus: 'idle',
    error: null,
    data: { pages },
    hasNextPage,
    fetchNextPage: () => {
      pageCounts.set(input.findingId, pageCount + 1);
      forceRender(count => count + 1);
    },
    refetch: vi.fn(),
  };
}

function queryResult(summary: ReturnType<typeof makeSummary>) {
  return {
    isLoading: false,
    isError: false,
    isPending: false,
    isPaused: false,
    error: null,
    data: { status: 'ok', report: summary },
    refetch: vi.fn(),
  };
}

function renderScreen(): R {
  act(() => {
    mounted = TestRenderer.create(createElement(AuditReportScreen, { scope: 'personal' }));
  });
  const r = mounted;
  if (!r) {
    throw new Error('renderer was not created');
  }
  return r;
}

function rerenderScreen(): R {
  act(() => {
    mounted?.update(createElement(AuditReportScreen, { scope: 'personal' }));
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

function loadMoreButtons(root: I): I[] {
  return root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'Button' &&
      node.props.accessibilityLabel === i18n.t('common.loadMore')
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

function queryErrorNodes(root: I): I[] {
  return root.findAll(node => (node.type as unknown) === 'QueryError');
}

function eventTimestampReads(): number {
  return formatDateOptions.mock.calls.filter(([options]) => hasEventTimestampOptions(options))
    .length;
}

beforeEach(() => {
  useQuery.mockReset();
  useInfiniteQuery.mockReset();
  personalEventsOptions.mockClear();
  orgEventsOptions.mockClear();
  formatDateOptions.mockClear();
  personalEventsKey.mockClear();
  orgEventsKey.mockClear();
  connectivity.status = 'online';
  eventsByFinding = new Map();
  pageCounts = new Map();
  eventsOverride = undefined;
  setEvents('f1', EVENTS);
  setSummary([finding('f1', 'Finding A')]);
  useQuery.mockImplementation(() => queryResult(currentSummary));
  useInfiniteQuery.mockImplementation(useEventsQueryMock);
});

afterEach(async () => {
  act(() => mounted?.unmount());
  mounted = undefined;
  await i18n.changeLanguage('en');
});

describe('AuditReportScreen event laziness and server pagination', () => {
  it('mounts no event card and fires zero event queries while collapsed', () => {
    const root = renderScreen();

    expect(eventTimestampReads()).toBe(1);
    expect(personalEventsOptions).not.toHaveBeenCalled();
    expect(orgEventsOptions).not.toHaveBeenCalled();
    expect(useInfiniteQuery).not.toHaveBeenCalled();
    expect(textStrings(root.root)).not.toContain('Reason: Vulnerable code is not used');
  });

  it('fetches the first keyset page only after the finding expands', () => {
    const root = renderScreen();
    expect(useInfiniteQuery).not.toHaveBeenCalled();

    press(root.root, 'Finding A');

    expect(personalEventsOptions).toHaveBeenCalledWith(
      {
        startDate: '2026-01-01',
        endDate: '2026-01-01',
        findingId: 'f1',
        snapshot: '100:100:',
        dataThrough: '2026-01-02T00:00:00.123456Z',
        limit: 20,
      },
      expect.objectContaining({ getNextPageParam: expect.any(Function) })
    );
    expect(orgEventsOptions).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'personal', findingId: 'f1' }),
      expect.objectContaining({ getNextPageParam: expect.any(Function) })
    );
    expect(eventTimestampReads()).toBe(1 + EVENTS.length);
    expect(textStrings(root.root)).toContain('Reason: Vulnerable code is not used');
    expect(textStrings(root.root)).toContain('Confidence: High');
  });

  it('loads further pages through fetchNextPage without slicing locally', () => {
    setEvents('f1', paginatedEvents('p', 55));
    const root = renderScreen();
    press(root.root, 'Finding A');

    expect(eventTimestampReads()).toBe(1 + 20);
    expect(textStrings(root.root)).toContain('p event 19');
    expect(textStrings(root.root)).not.toContain('p event 20');
    expect(loadMoreButtons(root.root)).toHaveLength(1);
    formatDateOptions.mockClear();

    press(root.root, i18n.t('common.loadMore'));

    expect(eventTimestampReads()).toBe(20);
    expect(textStrings(root.root)).toContain('p event 39');
    expect(textStrings(root.root)).not.toContain('p event 40');
    expect(loadMoreButtons(root.root)).toHaveLength(1);

    press(root.root, i18n.t('common.loadMore'));
    expect(textStrings(root.root)).toContain('p event 54');
    expect(loadMoreButtons(root.root)).toHaveLength(0);
  });

  it('hides load more when the first page is the whole result', () => {
    const root = renderScreen();
    press(root.root, 'Finding A');

    expect(loadMoreButtons(root.root)).toHaveLength(0);
  });

  it('keeps page state per finding when cells are recycled', () => {
    setEvents('f1', paginatedEvents('a', 55));
    setEvents('f2', paginatedEvents('b', 55));
    setSummary([finding('f1', 'Finding A', 55), finding('f2', 'Finding B', 55)]);
    const root = renderScreen();
    press(root.root, 'Finding A');
    press(root.root, 'Finding B');
    press(root.root, i18n.t('common.loadMore'));
    expect(textStrings(root.root)).toContain('a event 39');

    setSummary([finding('f2', 'Finding B', 55), finding('f1', 'Finding A', 55)]);
    rerenderScreen();

    const texts = textStrings(root.root);
    expect(texts).toContain('a event 39');
    expect(texts).toContain('b event 19');
  });

  it('shows loading, offline, error, and query_failed states inside the event card', () => {
    const renderExpandedWith = (override: () => Record<string, unknown>) => {
      act(() => mounted?.unmount());
      mounted = undefined;
      eventsOverride = override;
      const root = renderScreen();
      press(root.root, 'Finding A');
      return root;
    };

    const loading = renderExpandedWith(() => ({ isPending: true }));
    expect(textStrings(loading.root)).toContain(i18n.t('common.loading'));

    connectivity.status = 'offline';
    const offline = renderExpandedWith(() => ({
      isPending: true,
      isPaused: true,
      fetchStatus: 'paused',
    }));
    expect(queryErrorNodes(offline.root).some(node => node.props.variant === 'offline')).toBe(true);
    connectivity.status = 'online';

    const failed = renderExpandedWith(() => ({
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    }));
    expect(
      queryErrorNodes(failed.root).some(
        node => node.props.message === 'Could not load the audit report'
      )
    ).toBe(true);

    const queryFailed = renderExpandedWith(() => ({
      data: {
        pages: [
          {
            status: 'query_failed',
            message: 'Report query did not finish',
          },
        ],
      },
    }));
    expect(
      queryErrorNodes(queryFailed.root).some(
        node => node.props.message === 'Report query did not finish. Try again.'
      )
    ).toBe(true);
  });

  it('stops loading at the retention bound and shows the capped state', () => {
    setEvents('f1', paginatedEvents('p', 200));
    const root = renderScreen();
    press(root.root, 'Finding A');
    for (let page = 1; page < 5; page += 1) {
      press(root.root, i18n.t('common.loadMore'));
    }

    expect(textStrings(root.root)).toContain('p event 99');
    expect(textStrings(root.root)).not.toContain('p event 100');
    expect(loadMoreButtons(root.root)).toHaveLength(0);
    expect(textStrings(root.root)).toContain(i18n.t('organization.auditLog.truncated'));
  });

  it('keeps loaded events when a later page fails and retries that page', () => {
    setEvents('f1', EVENTS);
    const fetchNextPage = vi.fn();
    const refetch = vi.fn();
    eventsOverride = () => ({
      isError: true,
      isFetchNextPageError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      data: {
        pages: [
          {
            status: 'ok',
            report: {
              reportVersion: 1,
              findingId: 'f1',
              snapshot: currentSummary.snapshot,
              dataThrough: currentSummary.dataThrough,
              events: EVENTS,
              nextCursor: { effectiveAt: EVENTS[0]?.occurredAt ?? '', id: EVENTS[0]?.id ?? '' },
              hasMore: true,
            },
          },
        ],
      },
      hasNextPage: true,
      fetchNextPage,
      refetch,
    });
    const root = renderScreen();
    press(root.root, 'Finding A');

    expect(textStrings(root.root)).toContain('Reason: Vulnerable code is not used');
    const eventErrors = queryErrorNodes(root.root).filter(
      node => node.props.message === i18n.t('common.couldNotLoadMore')
    );
    expect(eventErrors).toHaveLength(1);
    act(() => {
      (eventErrors[0]?.props.onRetry as (() => void) | undefined)?.();
    });
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    expect(refetch).not.toHaveBeenCalled();
  });

  it('keeps loaded events when a background refetch fails and retries the refetch', () => {
    setEvents('f1', EVENTS);
    const fetchNextPage = vi.fn();
    const refetch = vi.fn();
    eventsOverride = () => ({
      isError: true,
      isFetchNextPageError: false,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      data: {
        pages: [
          {
            status: 'ok',
            report: {
              reportVersion: 1,
              findingId: 'f1',
              snapshot: currentSummary.snapshot,
              dataThrough: currentSummary.dataThrough,
              events: EVENTS,
              nextCursor: { effectiveAt: EVENTS[0]?.occurredAt ?? '', id: EVENTS[0]?.id ?? '' },
              hasMore: true,
            },
          },
        ],
      },
      hasNextPage: true,
      fetchNextPage,
      refetch,
    });
    const root = renderScreen();
    press(root.root, 'Finding A');

    expect(textStrings(root.root)).toContain('Reason: Vulnerable code is not used');
    const eventErrors = queryErrorNodes(root.root).filter(
      node => node.props.message === i18n.t('common.couldNotLoadMore')
    );
    expect(eventErrors).toHaveLength(1);
    act(() => {
      (eventErrors[0]?.props.onRetry as (() => void) | undefined)?.();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(fetchNextPage).not.toHaveBeenCalled();
  });

  it('keeps loaded events when a later query_failed page arrives', () => {
    setEvents('f1', EVENTS);
    const refetch = vi.fn();
    eventsOverride = () => ({
      data: {
        pages: [
          {
            status: 'ok',
            report: {
              reportVersion: 1,
              findingId: 'f1',
              snapshot: currentSummary.snapshot,
              dataThrough: currentSummary.dataThrough,
              events: EVENTS,
              nextCursor: { effectiveAt: EVENTS[0]?.occurredAt ?? '', id: EVENTS[0]?.id ?? '' },
              hasMore: true,
            },
          },
          { status: 'query_failed', message: 'Report query did not finish' },
        ],
      },
      hasNextPage: false,
      fetchNextPage: vi.fn(),
      refetch,
    });
    const root = renderScreen();
    press(root.root, 'Finding A');

    expect(textStrings(root.root)).toContain('Reason: Vulnerable code is not used');
    const failures = queryErrorNodes(root.root).filter(
      node => node.props.message === i18n.t('securityAgent.auditReport.queryFailed')
    );
    expect(failures).toHaveLength(1);
    act(() => {
      (failures[0]?.props.onRetry as (() => void) | undefined)?.();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('relabels mounted event rows when the language changes', async () => {
    setEvents('f1', [auditEvent({ id: 'system', label: 'Imported' })]);
    const root = renderScreen();
    press(root.root, 'Finding A');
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
