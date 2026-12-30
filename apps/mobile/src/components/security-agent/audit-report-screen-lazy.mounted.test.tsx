/* eslint-disable max-lines -- the laziness, memoization, and cell-recycling contracts share one FlashList harness. */
// Audit-report laziness contract: a collapsed finding section must not read its
// events. `FindingSection` used to build its whole body — `eventEvidenceLines`,
// `formatUtcTimestamp` and `actorLabel` — on every render, so a report whose
// sections are all closed still formatted one timestamp per event. The section
// now takes a function child, so the body is evaluated inside the expanded
// branch only.
//
// This mounts the REAL CollapsibleSection (its evidence sibling mocks it away)
// and counts `formatDate` calls carrying the per-event UTC options: the
// header's `generatedAt` is the only one while collapsed — pre-fix the count was
// one more per event — and header plus one per event once the section opens.

import { createElement, type ReactNode, useState as reactUseState } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import { i18n } from '@/i18n';
import { AuditReportScreen } from './audit-report-screen';

const personalQueryOptions = vi.hoisted(() => vi.fn());
const orgQueryOptions = vi.hoisted(() => vi.fn());
const personalEventsQueryOptions = vi.hoisted(() => vi.fn());
const orgEventsQueryOptions = vi.hoisted(() => vi.fn());
const useQuery = vi.hoisted(() => vi.fn());
const useInfiniteQuery = vi.hoisted(() => vi.fn());
const formatDateOptions = vi.hoisted(() => vi.fn<(options?: Intl.DateTimeFormatOptions) => void>());

const flashListMock = vi.hoisted(() => {
  type CellProps = {
    item: unknown;
    index: number;
    renderItem?: (info: { item: unknown; index: number }) => ReactNode;
  };
  // FlashList recycles cells by slot: the same component instance is handed a
  // new item when the data changes. Keying cells by slot mirrors that reuse so
  // a finding's identity change is owned by the rendered row, not the harness.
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
      getAuditReportFindingEvents: { infiniteQueryOptions: personalEventsQueryOptions },
    },
    organizations: {
      securityAgent: {
        getAuditReportSummary: { queryOptions: orgQueryOptions },
        getAuditReportFindingEvents: { infiniteQueryOptions: orgEventsQueryOptions },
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
  // The options of each call are what this suite observes, not the text.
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

/** The options `formatUtcTimestamp` passes; the report period's own call does not match. */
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
  findingId: 'f1',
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
  events: [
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
  ],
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
    summary: {
      findingCount: 1,
      activityCount: 26,
      bySeverity: { critical: 2, high: 4, medium: 4, low: 2 },
      byAction: {},
    },
    findings: [FINDING],
    ...overrides,
  };
}

const eventsByFinding = new Map<string, unknown[]>();
let activeFetchNextPage: ReturnType<typeof vi.fn> | undefined = undefined;

const eventsOptionsImpl =
  (prefix: string) => (input: Record<string, unknown>, options?: Record<string, unknown>) => ({
    queryKey: [prefix, 'getAuditReportFindingEvents', input],
    __input: input,
    getNextPageParam: options?.getNextPageParam,
    gcTime: options?.gcTime,
  });
personalEventsQueryOptions.mockImplementation(eventsOptionsImpl('securityAgent'));
orgEventsQueryOptions.mockImplementation(eventsOptionsImpl('organizations.securityAgent'));
useInfiniteQuery.mockImplementation(
  (options: { enabled?: boolean; __input?: { findingId?: string; limit?: number } }) => {
    const enabled = options.enabled !== false;
    const [pageCount, setPageCount] = reactUseState(1);
    if (!enabled) {
      return {
        isPending: true,
        isError: false,
        error: null,
        data: undefined,
        hasNextPage: false,
        isFetchingNextPage: false,
        fetchNextPage: vi.fn(),
        refetch: vi.fn(),
      };
    }
    const findingId = options.__input?.findingId ?? '';
    const allEvents = eventsByFinding.get(findingId) ?? [];
    const limit = options.__input?.limit ?? 20;
    const pages = Array.from({ length: pageCount }, (_, index) => {
      const nextIndex = (index + 1) * limit;
      return {
        status: 'ok' as const,
        events: allEvents.slice(index * limit, nextIndex),
        nextCursor:
          nextIndex < allEvents.length
            ? { effectiveAt: '2026-01-01T00:00:00.000000Z', id: String(nextIndex) }
            : null,
      };
    });
    const fetchNextPage = vi.fn(() => {
      setPageCount(count => count + 1);
      return Promise.resolve();
    });
    activeFetchNextPage = fetchNextPage;
    return {
      isPending: false,
      isError: false,
      error: null,
      data: { pages },
      hasNextPage: pageCount * limit < allEvents.length,
      isFetchingNextPage: false,
      fetchNextPage,
      refetch: vi.fn(),
    };
  }
);

let mounted: R | undefined = undefined;

function queryResult(report: ReturnType<typeof makeReport>) {
  return {
    isLoading: false,
    isError: false,
    isPending: false,
    isPaused: false,
    error: null,
    data: { status: 'ok', report },
    refetch: vi.fn(),
  };
}

function setReport(report: ReturnType<typeof makeReport>) {
  eventsByFinding.clear();
  for (const finding of report.findings as { findingId?: string; events?: unknown[] }[]) {
    if (finding.findingId && Array.isArray(finding.events)) {
      eventsByFinding.set(finding.findingId, finding.events);
    }
  }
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
  return (
    root
      // The host-node names this suite mocks in are not part of React's own tag
      // union, so the check compares the runtime string, like the sibling suites.
      .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
      .map(node => joinText(node.props.children))
      .filter((child): child is string => typeof child === 'string')
  );
}

function paginatedEvents(prefix: string, count: number) {
  return Array.from({ length: count }, (_, index) =>
    auditEvent({
      id: `${prefix}${index}`,
      action: 'custom.event',
      label: `${prefix} event ${index}`,
    })
  );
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

/** Timestamps formatted with the per-event UTC options: one per rendered event row. */
function eventTimestampReads(): number {
  return formatDateOptions.mock.calls.filter(([options]) => hasEventTimestampOptions(options))
    .length;
}

beforeEach(() => {
  useQuery.mockReset();
  useInfiniteQuery.mockClear();
  activeFetchNextPage = undefined;
  formatDateOptions.mockClear();
  setReport(makeReport());
});

afterEach(async () => {
  act(() => mounted?.unmount());
  mounted = undefined;
  await i18n.changeLanguage('en');
});

describe('AuditReportScreen expanded finding event pagination', () => {
  it('renders only the first page of events and offers load more', () => {
    const finding = { ...FINDING, events: paginatedEvents('p', 55) };
    const root = renderScreen(makeReport({ findings: [finding] }));
    expect(eventTimestampReads()).toBe(1);

    press(root.root, finding.title);

    // One header timestamp plus one per row on the first page.
    expect(eventTimestampReads()).toBe(1 + 20);
    expect(textStrings(root.root)).toContain('p event 19');
    expect(textStrings(root.root)).not.toContain('p event 20');
    expect(loadMoreButtons(root.root)).toHaveLength(1);

    const fetchNextPage = activeFetchNextPage;
    press(root.root, i18n.t('common.loadMore'));
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('parses and formats only the newly revealed page on each load more press', () => {
    const finding = { ...FINDING, events: paginatedEvents('p', 55) };
    const root = renderScreen(makeReport({ findings: [finding] }));
    press(root.root, finding.title);
    formatDateOptions.mockClear();

    press(root.root, i18n.t('common.loadMore'));

    // Rows from the first page are memoized, so only the next 20 format.
    expect(eventTimestampReads()).toBe(20);
    expect(textStrings(root.root)).toContain('p event 39');
    expect(textStrings(root.root)).not.toContain('p event 40');
    expect(loadMoreButtons(root.root)).toHaveLength(1);
  });

  it('hides load more once every event is visible', () => {
    const finding = { ...FINDING, events: paginatedEvents('p', 55) };
    const root = renderScreen(makeReport({ findings: [finding] }));
    press(root.root, finding.title);

    press(root.root, i18n.t('common.loadMore'));
    press(root.root, i18n.t('common.loadMore'));

    expect(textStrings(root.root)).toContain('p event 54');
    expect(loadMoreButtons(root.root)).toHaveLength(0);
    expect(eventTimestampReads()).toBe(1 + 55);
  });

  it('does not show load more when a finding has at most one page of events', () => {
    const finding = { ...FINDING, events: paginatedEvents('p', 20) };
    const root = renderScreen(makeReport({ findings: [finding] }));

    press(root.root, finding.title);

    expect(textStrings(root.root)).toContain('p event 19');
    expect(loadMoreButtons(root.root)).toHaveLength(0);
    expect(eventTimestampReads()).toBe(1 + 20);
  });

  it('resets to the first page when a finding collapses and expands again', () => {
    const finding = { ...FINDING, events: paginatedEvents('p', 55) };
    const root = renderScreen(makeReport({ findings: [finding] }));
    press(root.root, finding.title);
    press(root.root, i18n.t('common.loadMore'));
    expect(textStrings(root.root)).toContain('p event 39');

    press(root.root, finding.title);
    formatDateOptions.mockClear();
    press(root.root, finding.title);

    // The memoized header does not re-render, so only the fresh page formats.
    expect(eventTimestampReads()).toBe(20);
    expect(textStrings(root.root)).toContain('p event 19');
    expect(textStrings(root.root)).not.toContain('p event 20');
    expect(loadMoreButtons(root.root)).toHaveLength(1);
  });

  it('keeps page state per finding when cells are recycled', () => {
    const findingA = {
      ...FINDING,
      findingId: 'f1',
      title: 'Finding A',
      events: paginatedEvents('a', 55),
    };
    const findingB = {
      ...FINDING,
      findingId: 'f2',
      title: 'Finding B',
      events: paginatedEvents('b', 55),
    };
    const root = renderScreen(makeReport({ findings: [findingA, findingB] }));
    press(root.root, 'Finding A');
    press(root.root, 'Finding B');
    // The first Load more belongs to Finding A.
    press(root.root, i18n.t('common.loadMore'));
    expect(textStrings(root.root)).toContain('a event 39');

    setReport(makeReport({ findings: [findingB, findingA] }));
    rerenderScreen();

    const texts = textStrings(root.root);
    expect(texts).toContain('a event 19');
    expect(texts).toContain('b event 19');
    expect(texts).not.toContain('a event 20');
    expect(texts).not.toContain('b event 20');
    expect(loadMoreButtons(root.root)).toHaveLength(2);
  });

  it('preserves another expanded finding page when one finding toggles', () => {
    const findingA = {
      ...FINDING,
      findingId: 'f1',
      title: 'Finding A',
      events: paginatedEvents('a', 55),
    };
    const findingB = {
      ...FINDING,
      findingId: 'f2',
      title: 'Finding B',
      events: paginatedEvents('b', 55),
    };
    const root = renderScreen(makeReport({ findings: [findingA, findingB] }));
    press(root.root, 'Finding A');
    press(root.root, 'Finding B');
    press(root.root, i18n.t('common.loadMore'));
    expect(textStrings(root.root)).toContain('a event 39');
    formatDateOptions.mockClear();

    press(root.root, 'Finding B');

    expect(eventTimestampReads()).toBe(0);
    expect(textStrings(root.root)).toContain('a event 39');
    expect(textStrings(root.root)).not.toContain('a event 40');
    expect(loadMoreButtons(root.root)).toHaveLength(1);
  });

  it('relabels mounted event rows when the language changes', async () => {
    const finding = {
      ...FINDING,
      events: [auditEvent({ id: 'system', label: 'Imported' })],
    };
    const root = renderScreen(makeReport({ findings: [finding] }));
    press(root.root, finding.title);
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

describe('AuditReportScreen collapsed finding sections', () => {
  it('leaves the events of a collapsed finding unread', () => {
    const root = renderScreen();

    // Only the header's generatedAt reads a timestamp; the five event rows are
    // not built while the section is collapsed.
    expect(eventTimestampReads()).toBe(1);
    expect(textStrings(root.root)).not.toContain('Reason: Vulnerable code is not used');
    expect(useInfiniteQuery).not.toHaveBeenCalled();
  });

  it('reads every event once the section is expanded', () => {
    const root = renderScreen();
    expect(eventTimestampReads()).toBe(1);

    press(root.root, FINDING.title);

    expect(
      useInfiniteQuery.mock.calls.some(call => (call[0] as { enabled?: boolean }).enabled === true)
    ).toBe(true);
    expect(eventTimestampReads()).toBe(1 + FINDING.events.length);
    expect(textStrings(root.root)).toContain('Reason: Vulnerable code is not used');
    expect(textStrings(root.root)).toContain('Confidence: High');
  });

  it('does not rebuild an unaffected expanded finding when another one toggles', () => {
    const findings = [
      { ...FINDING, findingId: 'f1', title: 'Finding A' },
      { ...FINDING, findingId: 'f2', title: 'Finding B' },
    ];
    const root = renderScreen(makeReport({ findings }));

    press(root.root, 'Finding A');
    press(root.root, 'Finding B');
    formatDateOptions.mockClear();

    // Collapsing A must not re-render B, whose expanded body would otherwise
    // re-run eventEvidenceLines and format every one of its timestamps again.
    press(root.root, 'Finding A');

    expect(eventTimestampReads()).toBe(0);
    expect(textStrings(root.root)).toContain('Confidence: High');
  });

  it('starts a recycled cell at the new finding state without an entrance animation', () => {
    const findingA = {
      ...FINDING,
      findingId: 'f1',
      title: 'Finding A',
      events: [auditEvent({ id: 'a1', action: 'custom.event_a', label: 'Event A' })],
    };
    const findingB = {
      ...FINDING,
      findingId: 'f2',
      title: 'Finding B',
      events: [auditEvent({ id: 'b1', action: 'custom.event_b', label: 'Event B' })],
    };
    const root = renderScreen(makeReport({ findings: [findingA, findingB] }));

    press(root.root, 'Finding B');
    // Reorder the findings: slot 0 was collapsed A and is now expanded B.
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
});
