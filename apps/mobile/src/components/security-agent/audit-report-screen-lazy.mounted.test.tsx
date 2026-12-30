/* eslint-disable max-lines -- the laziness, pagination, memoization, and cell-recycling contracts share one FlashList harness. */
// Audit-report laziness contract: collapsed finding sections load no events.
// Expanding a finding asks the server for its first keyset page (never a
// preloaded finding.events array), and "Load more" advances the published
// cursor through the events procedure.

import { createElement, type ReactNode, useState } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import { i18n } from '@/i18n';
import { AuditReportScreen } from './audit-report-screen';

const personalQueryOptions = vi.hoisted(() => vi.fn());
const orgQueryOptions = vi.hoisted(() => vi.fn());
const personalEventsOptions = vi.hoisted(() => vi.fn());
const orgEventsOptions = vi.hoisted(() => vi.fn());
const useQuery = vi.hoisted(() => vi.fn());
const useInfiniteQuery = vi.hoisted(() => vi.fn());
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
      getAuditReportFindingEvents: { infiniteQueryOptions: personalEventsOptions },
    },
    organizations: {
      securityAgent: {
        getAuditReportSummary: { queryOptions: orgQueryOptions },
        getAuditReportFindingEvents: { infiniteQueryOptions: orgEventsOptions },
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery,
  useInfiniteQuery,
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

type EventsPage = {
  status: 'ok';
  events: ReturnType<typeof auditEvent>[];
  hasMore: boolean;
  nextCursor: { effectiveAt: string; id: string } | null;
};

type FailedEventsPage = {
  status: 'query_failed';
  message: string;
};

type FindingEventsPage = EventsPage | FailedEventsPage;

const FINDING = {
  findingId: 'f1',
  repository: 'org/repo',
  title: 'Prototype pollution in minimist',
  severity: 'critical',
  eventCount: 5,
  firstOccurredAt: '2026-01-01T00:00:00.000Z',
};

const DEFAULT_EVENTS = [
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
  auditEvent({
    id: 'e4',
    action: 'security.finding.status_change',
    label: 'Status changed',
    beforeState: { status: 'open' },
    afterState: { status: 'fixed' },
  }),
  auditEvent({
    id: 'e5',
    action: 'security.finding.severity_changed',
    label: 'Severity changed',
    beforeState: { severity: 'critical' },
    afterState: { severity: 'high' },
  }),
];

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
    dataThrough: '2026-01-02T00:00:00.123456Z',
    reliableCoverageStart: '2025-01-01T00:00:00.000Z',
    evidenceBasis: 'recorded_by_kilo',
    summary: {
      findingCount: 1,
      activityCount: 26,
      bySeverity: { critical: 2, high: 4, medium: 4, low: 2 },
    },
    findings: [FINDING],
    ...overrides,
  };
}

function paginatedEvents(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) =>
    auditEvent({
      id: `${prefix}${index}`,
      action: 'custom.event',
      label: `${prefix} event ${index}`,
      occurredAt: `2026-01-01T00:00:00.${String(index).padStart(3, '0')}Z`,
    })
  );
}

function pagedEvents(prefix: string, count: number, pageSize: number): EventsPage[] {
  const events = paginatedEvents(prefix, count);
  const pages: EventsPage[] = [];
  for (let offset = 0; offset < count; offset += pageSize) {
    const pageEvents = events.slice(offset, offset + pageSize);
    const hasMore = offset + pageSize < count;
    const last = pageEvents.at(-1);
    pages.push({
      status: 'ok',
      events: pageEvents,
      hasMore,
      nextCursor: hasMore && last ? { effectiveAt: last.occurredAt, id: last.id } : null,
    });
  }
  return pages;
}

const eventsPagesByFinding = new Map<string, FindingEventsPage[]>();
const loadedPagesByFinding = new Map<string, number>();
const eventErrorsByFinding = new Set<string>();
const eventsInputs: Record<string, unknown>[] = [];
const eventsOptionArgs: { input: Record<string, unknown>; options: Record<string, unknown> }[] = [];

function setFindingPages(findingId: string, pages: FindingEventsPage[]): void {
  eventsPagesByFinding.set(findingId, pages);
  loadedPagesByFinding.delete(findingId);
}

personalEventsOptions.mockImplementation(
  (input: Record<string, unknown>, options: Record<string, unknown> = {}) => {
    eventsOptionArgs.push({ input, options });
    return { ...options, input, queryKey: ['personal.events', input] };
  }
);
orgEventsOptions.mockImplementation(
  (input: Record<string, unknown>, options: Record<string, unknown> = {}) => {
    eventsOptionArgs.push({ input, options });
    return { ...options, input, queryKey: ['org.events', input] };
  }
);

useInfiniteQuery.mockImplementation((options: { input: Record<string, unknown> }) => {
  const input = options.input;
  eventsInputs.push(input);
  const findingId = typeof input.findingId === 'string' ? input.findingId : '';
  const pages = eventsPagesByFinding.get(findingId) ?? [];
  const [loadedPages, setLoadedPages] = useState(() => loadedPagesByFinding.get(findingId) ?? 1);
  const [, setRefetchVersion] = useState(0);
  const pageLimit = Math.max(pages.length, 1);
  const clampedLoadedPages = Math.min(loadedPages, pageLimit);
  const fetchNextPage = vi.fn(() => {
    setLoadedPages(current => {
      const next = Math.min(current + 1, pageLimit);
      loadedPagesByFinding.set(findingId, next);
      return next;
    });
    return Promise.resolve();
  });
  const refetch = vi.fn(() => {
    setRefetchVersion(version => version + 1);
    return Promise.resolve();
  });
  return {
    data: { pages: pages.slice(0, clampedLoadedPages), pageParams: [] },
    hasNextPage: clampedLoadedPages < pages.length,
    isFetchingNextPage: false,
    isError: eventErrorsByFinding.has(findingId),
    refetch,
    fetchNextPage,
  };
});

let mounted: R | undefined = undefined;

function queryResult(report: ReturnType<typeof makeReport>) {
  return {
    isLoading: false,
    isError: false,
    isPending: false,
    isPaused: false,
    error: null,
    data: { status: 'ok', summary: report },
    refetch: vi.fn(),
  };
}

function setReport(report: ReturnType<typeof makeReport>) {
  useQuery.mockReturnValue(queryResult(report));
}

function renderScreen(report?: ReturnType<typeof makeReport>): R {
  if (report) {
    setReport(report);
  }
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

function queryErrors(root: I): I[] {
  return root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'QueryError'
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
  eventsInputs.length = 0;
  eventsOptionArgs.length = 0;
  eventsPagesByFinding.clear();
  loadedPagesByFinding.clear();
  eventErrorsByFinding.clear();
  formatDateOptions.mockClear();
  setFindingPages(FINDING.findingId, [
    { status: 'ok', events: DEFAULT_EVENTS, hasMore: false, nextCursor: null },
  ]);
  setReport(makeReport());
});

afterEach(async () => {
  act(() => mounted?.unmount());
  mounted = undefined;
  await i18n.changeLanguage('en');
});

describe('AuditReportScreen collapsed finding sections', () => {
  it('leaves the events of a collapsed finding unread without opening an events query', () => {
    const root = renderScreen();

    expect(eventTimestampReads()).toBe(1);
    expect(eventsInputs).toEqual([]);
    expect(textStrings(root.root)).not.toContain('Reason: Vulnerable code is not used');
  });

  it('loads the first page once the section is expanded', () => {
    const root = renderScreen();
    press(root.root, FINDING.title);

    expect(eventsInputs).toHaveLength(2);
    expect(eventsInputs.find(input => input.organizationId === undefined)).toMatchObject({
      findingId: FINDING.findingId,
      startDate: '2026-01-01',
      endDate: '2026-01-01',
      dataThrough: '2026-01-02T00:00:00.123456Z',
      limit: 20,
    });
    expect(eventTimestampReads()).toBe(1 + DEFAULT_EVENTS.length);
    expect(textStrings(root.root)).toContain('Reason: Vulnerable code is not used');
    expect(textStrings(root.root)).toContain('Confidence: High');
  });

  it('does not rebuild an unaffected expanded finding when another one toggles', () => {
    setFindingPages('f1', [
      { status: 'ok', events: DEFAULT_EVENTS, hasMore: false, nextCursor: null },
    ]);
    setFindingPages('f2', [
      { status: 'ok', events: DEFAULT_EVENTS, hasMore: false, nextCursor: null },
    ]);
    const findings = [
      { ...FINDING, findingId: 'f1', title: 'Finding A' },
      { ...FINDING, findingId: 'f2', title: 'Finding B' },
    ];
    const root = renderScreen(makeReport({ findings }));

    press(root.root, 'Finding A');
    press(root.root, 'Finding B');
    formatDateOptions.mockClear();

    press(root.root, 'Finding A');

    expect(eventTimestampReads()).toBe(0);
    expect(textStrings(root.root)).toContain('Confidence: High');
  });
});

describe('AuditReportScreen server keyset finding event pagination', () => {
  it('renders only the first server page and offers load more', () => {
    setFindingPages('f1', pagedEvents('p', 55, 20));
    const root = renderScreen(makeReport());

    expect(eventsInputs).toEqual([]);
    expect(eventTimestampReads()).toBe(1);

    press(root.root, FINDING.title);

    expect(eventTimestampReads()).toBe(1 + 20);
    expect(textStrings(root.root)).toContain('p event 19');
    expect(textStrings(root.root)).not.toContain('p event 20');
    expect(loadMoreButtons(root.root)).toHaveLength(1);
  });

  it('publishes the first page cursor through getNextPageParam', () => {
    setFindingPages('f1', pagedEvents('p', 55, 20));
    const root = renderScreen(makeReport());
    expect(eventsOptionArgs).toEqual([]);

    press(root.root, FINDING.title);

    const personalCall = eventsOptionArgs.find(args => args.input.organizationId === undefined);
    expect(personalCall).toBeDefined();
    const getNextPageParam = personalCall?.options.getNextPageParam as
      | ((lastPage: EventsPage) => unknown)
      | undefined;
    const firstPage = pagedEvents('p', 55, 20)[0];
    if (!firstPage) {
      throw new Error('expected a first page');
    }
    expect(getNextPageParam?.(firstPage)).toEqual({
      effectiveAt: '2026-01-01T00:00:00.019Z',
      id: 'p19',
    });
  });

  it('fetches the next keyset page on load more and hides load more at the end', () => {
    setFindingPages('f1', pagedEvents('p', 45, 20));
    const root = renderScreen(makeReport());
    press(root.root, FINDING.title);
    formatDateOptions.mockClear();

    press(root.root, i18n.t('common.loadMore'));
    rerenderScreen();

    expect(eventTimestampReads()).toBe(20);
    expect(textStrings(root.root)).toContain('p event 39');
    expect(textStrings(root.root)).not.toContain('p event 40');
    expect(loadMoreButtons(root.root)).toHaveLength(1);

    press(root.root, i18n.t('common.loadMore'));
    rerenderScreen();

    expect(textStrings(root.root)).toContain('p event 44');
    expect(loadMoreButtons(root.root)).toHaveLength(0);
  });

  it('keeps loaded events visible when a later page resolves query_failed and recovers on retry', () => {
    const [firstPage] = pagedEvents('p', 20, 20);
    if (!firstPage) {
      throw new Error('expected a first page');
    }
    setFindingPages('f1', [
      { ...firstPage, hasMore: true, nextCursor: { effectiveAt: 'cursor-1', id: 'e-1' } },
      { status: 'query_failed', message: 'Report query did not finish' },
    ]);
    const root = renderScreen(makeReport());
    press(root.root, FINDING.title);
    press(root.root, i18n.t('common.loadMore'));
    rerenderScreen();

    expect(queryErrors(root.root)).toHaveLength(1);
    expect(textStrings(root.root)).toContain('p event 0');
    expect(textStrings(root.root)).toContain('p event 19');
    expect(loadMoreButtons(root.root)).toHaveLength(0);

    setFindingPages('f1', pagedEvents('p', 45, 20));
    const [retry] = queryErrors(root.root);
    if (!retry) {
      throw new Error('expected a retry control');
    }
    act(() => {
      (retry.props.onRetry as () => void)();
    });
    rerenderScreen();

    expect(queryErrors(root.root)).toHaveLength(0);
    expect(textStrings(root.root)).toContain('p event 39');
    expect(loadMoreButtons(root.root)).toHaveLength(1);
  });

  it('keeps loaded events visible when fetching the next page errors and recovers on retry', () => {
    setFindingPages('f1', pagedEvents('p', 25, 20));
    const root = renderScreen(makeReport());
    press(root.root, FINDING.title);

    eventErrorsByFinding.add('f1');
    press(root.root, i18n.t('common.loadMore'));
    rerenderScreen();

    expect(queryErrors(root.root)).toHaveLength(1);
    expect(textStrings(root.root)).toContain('p event 19');

    eventErrorsByFinding.delete('f1');
    const [retry] = queryErrors(root.root);
    if (!retry) {
      throw new Error('expected a retry control');
    }
    act(() => {
      (retry.props.onRetry as () => void)();
    });
    rerenderScreen();

    expect(queryErrors(root.root)).toHaveLength(0);
    expect(textStrings(root.root)).toContain('p event 24');
  });

  it('does not show load more when a finding has at most one page of events', () => {
    setFindingPages('f1', pagedEvents('p', 20, 20));
    const root = renderScreen(makeReport());
    press(root.root, FINDING.title);

    expect(textStrings(root.root)).toContain('p event 19');
    expect(loadMoreButtons(root.root)).toHaveLength(0);
    expect(eventTimestampReads()).toBe(1 + 20);
  });

  it('keeps page state per finding when cells are recycled', () => {
    setFindingPages('f1', pagedEvents('a', 55, 20));
    setFindingPages('f2', pagedEvents('b', 55, 20));
    const findingA = { ...FINDING, findingId: 'f1', title: 'Finding A' };
    const findingB = { ...FINDING, findingId: 'f2', title: 'Finding B' };
    const root = renderScreen(makeReport({ findings: [findingA, findingB] }));
    press(root.root, 'Finding A');
    press(root.root, 'Finding B');
    press(root.root, i18n.t('common.loadMore'));
    rerenderScreen();
    expect(textStrings(root.root)).toContain('a event 39');

    setReport(makeReport({ findings: [findingB, findingA] }));
    rerenderScreen();

    const texts = textStrings(root.root);
    expect(texts).toContain('a event 19');
    expect(texts).toContain('b event 19');
    expect(texts).not.toContain('a event 40');
    expect(loadMoreButtons(root.root)).toHaveLength(2);
  });

  it('starts a recycled cell at the new finding state without an entrance animation', () => {
    setFindingPages('f1', [
      {
        status: 'ok',
        events: [auditEvent({ id: 'a1', action: 'custom.event', label: 'Event A' })],
        hasMore: false,
        nextCursor: null,
      },
    ]);
    setFindingPages('f2', [
      {
        status: 'ok',
        events: [auditEvent({ id: 'b1', action: 'custom.event', label: 'Event B' })],
        hasMore: false,
        nextCursor: null,
      },
    ]);
    const findingA = { ...FINDING, findingId: 'f1', title: 'Finding A' };
    const findingB = { ...FINDING, findingId: 'f2', title: 'Finding B' };
    const root = renderScreen(makeReport({ findings: [findingA, findingB] }));

    press(root.root, 'Finding B');
    setReport(makeReport({ findings: [findingB, findingA] }));
    rerenderScreen();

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

  it('relabels mounted event rows when the language changes', async () => {
    setFindingPages('f1', [
      {
        status: 'ok',
        events: [auditEvent({ id: 'system', label: 'Imported' })],
        hasMore: false,
        nextCursor: null,
      },
    ]);
    const root = renderScreen(makeReport());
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
