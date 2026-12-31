/* eslint-disable max-lines -- the shared mounted harness covers the security audit report's mock state, pagination, and query assertions. */
// Test support for audit-report-screen.mounted.test.tsx,
// audit-report-screen-evidence.mounted.test.tsx, and
// audit-report-screen-timestamps.mounted.test.tsx: the module-mock harness, the
// report fixtures, and the render/query helpers. The vi.mock registrations in
// this module body run while it is evaluated — which is why the test files
// must import this module FIRST, before the screen or any other module that
// has to resolve against these mocks.
//
// Audit-report screen contract: loading shows a skeleton; a network error and
// a `query_failed` response are retryable (inline error + Retry); the org
// billing-gate denial (FORBIDDEN/UNAUTHORIZED) is non-retryable with an
// explanation and no Retry; an empty period shows EmptyState. The screen
// branches personal vs. org on the tRPC procedure, mirroring
// use-security-agent.ts.

import { createElement, Fragment, type ReactNode, useState as reactUseState } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { vi } from 'vitest';

import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import '@/i18n';
import { AuditReportScreen } from './audit-report-screen';

type AnyQueryOptions = {
  queryKey?: unknown[];
  __input?: Record<string, unknown>;
  enabled?: boolean;
  getNextPageParam?: unknown;
};

type Connectivity = 'online' | 'offline' | 'unknown';

const hoisted = vi.hoisted(() => ({
  personalQueryOptions: vi.fn(),
  orgQueryOptions: vi.fn(),
  personalEventsQueryOptions: vi.fn(),
  orgEventsQueryOptions: vi.fn(),
  useQuery: vi.fn(),
  useInfiniteQuery: vi.fn(),
  formatDate: vi.fn(String),
  connectivity: 'online' as Connectivity,
}));

// FlashList renders through callbacks, so a host-string mock would drop its
// header, rows and footer. This mirrors the real list's data-driven children.
const flashListMock = vi.hoisted(
  () =>
    (props: {
      data: readonly unknown[];
      renderItem?: (info: { item: unknown; index: number }) => ReactNode;
      keyExtractor?: (item: unknown, index: number) => string;
      ListHeaderComponent?: ReactNode;
      ListFooterComponent?: ReactNode;
    }) => {
      const rows = props.data.map((item, index) =>
        createElement(
          Fragment,
          { key: props.keyExtractor ? props.keyExtractor(item, index) : String(index) },
          props.renderItem ? props.renderItem({ item, index }) : null
        )
      );
      return createElement(
        'FlashList',
        props,
        props.ListHeaderComponent,
        ...rows,
        props.ListFooterComponent
      );
    }
);

export const personalQueryOptions = hoisted.personalQueryOptions;
export const orgQueryOptions = hoisted.orgQueryOptions;
export const personalEventsQueryOptions = hoisted.personalEventsQueryOptions;
export const orgEventsQueryOptions = hoisted.orgEventsQueryOptions;
export const formatDate = hoisted.formatDate;
const useQuery = hoisted.useQuery;
const useInfiniteQuery = hoisted.useInfiniteQuery;

vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
}));
vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('@/components/ui/icons', () => ({
  FileText: 'FileText',
  ShieldOff: 'ShieldOff',
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => hoisted.connectivity,
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    securityAgent: {
      getAuditReportSummary: { queryOptions: hoisted.personalQueryOptions },
      getAuditReportFindingEvents: {
        infiniteQueryOptions: hoisted.personalEventsQueryOptions,
      },
    },
    organizations: {
      securityAgent: {
        getAuditReportSummary: { queryOptions: hoisted.orgQueryOptions },
        getAuditReportFindingEvents: {
          infiniteQueryOptions: hoisted.orgEventsQueryOptions,
        },
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: hoisted.useQuery,
  useInfiniteQuery: hoisted.useInfiniteQuery,
}));
// Faithful mirror of the real classifier (covered by its own suite): only the
// literal 'personal' scope is personal.
vi.mock('@kilocode/app-shared/security-agent', async importOriginal => {
  const actual = await importOriginal<typeof SecurityAgentModule>();
  return {
    ...actual,
    isPersonalSecurityScope: (scope: string) => scope === 'personal',
  };
});
vi.mock('@/lib/format', () => ({
  formatCalendarDate: String,
  formatDate: hoisted.formatDate,
  formatNumber: String,
}));
vi.mock('@/lib/utils', () => ({
  capitalize: (value: string) => value.charAt(0).toLocaleUpperCase() + value.slice(1),
  cn: (...values: unknown[]) => values.filter(Boolean).join(' '),
  parseTimestamp: (value: unknown) => value,
}));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { subtitle?: ReactNode }) =>
    createElement(
      'ScreenHeader',
      props,
      props.subtitle ? createElement('Text', { key: 'subtitle' }, props.subtitle) : null
    ),
}));
// The real state renders the title, then its description node (string or node),
// below it; the mock forwards its props and renders both, so prop-based and
// rendered-text assertions both hold.
vi.mock('@/components/empty-state', () => ({
  StateAction: 'StateAction',
  EmptyState: (props: { title?: string; description?: ReactNode }) =>
    createElement(
      'EmptyState',
      props,
      createElement('Text', { key: 'title' }, props.title),
      props.description
    ),
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/security-agent/collapsible-section', () => ({
  // The real section resolves a function child inside its expanded branch; this
  // suite renders that body (host element kept, so findByType still sees it).
  CollapsibleSection: (props: {
    children: ReactNode | (() => ReactNode);
    title: string;
    expanded?: boolean;
    onToggle?: () => void;
    animateLayout?: boolean;
  }) =>
    createElement(
      'CollapsibleSection',
      {
        title: props.title,
        expanded: props.expanded,
        onToggle: props.onToggle,
        animateLayout: props.animateLayout,
      },
      typeof props.children === 'function' ? props.children() : props.children
    ),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: 'TabScreenScrollView',
  useTabBarBottomPadding: () => 0,
}));

export type R = TestRenderer.ReactTestRenderer;
export type I = TestRenderer.ReactTestInstance;

export function makeAuditEvent(overrides: Record<string, unknown> = {}) {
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

export function makeAuditFinding(overrides: Record<string, unknown> = {}) {
  return {
    findingId: 'f1',
    source: 'dependabot',
    sourceId: null,
    repository: 'org/repo',
    title: 'Prototype pollution in lodash',
    severity: 'high',
    status: 'open',
    packageName: 'lodash',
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
    events: [makeAuditEvent()],
    ...overrides,
  };
}

export function makeReport(overrides: Record<string, unknown> = {}) {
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
      activityCount: 1,
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
      byAction: {},
    },
    findings: [makeAuditFinding()],
    ...overrides,
  };
}

type QueryState = {
  isLoading?: boolean;
  isError?: boolean;
  isPending?: boolean;
  isPaused?: boolean;
  error?: unknown;
  data?: unknown;
};

const eventsByFindingId = new Map<string, unknown[]>();
const eventsInfiniteQueryOptionsImpl =
  (prefix: string) => (input: Record<string, unknown>, options?: Record<string, unknown>) => ({
    queryKey: [prefix, 'getAuditReportFindingEvents', input],
    __input: input,
    getNextPageParam: options?.getNextPageParam,
    gcTime: options?.gcTime,
  });

function toMicrosecondIso(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(value);
  if (!match) {
    return value;
  }
  return `${match[1]}.${(match[2] ?? '').padEnd(6, '0')}Z`;
}

function timestampMicros(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/.exec(value);
  if (!match) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed * 1000;
  }
  const base = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6])
  );
  if (Number.isNaN(base)) {
    return null;
  }
  return base * 1000 + Number((match[7] ?? '').padEnd(6, '0'));
}

function eventEffectiveAt(event: Record<string, unknown>): string | null {
  if (typeof event.occurredAt === 'string') {
    return event.occurredAt;
  }
  return typeof event.recordedAt === 'string' ? event.recordedAt : null;
}

function compareEventOrder(left: Record<string, unknown>, right: Record<string, unknown>): number {
  const leftAt = timestampMicros(eventEffectiveAt(left) ?? '') ?? 0;
  const rightAt = timestampMicros(eventEffectiveAt(right) ?? '') ?? 0;
  if (leftAt !== rightAt) {
    return leftAt - rightAt;
  }
  // Mirror the server keyset: every timestamp tie falls through to id order,
  // including non-UUID fixture ids, using the same comparison as the cursor.
  const leftId = String(left.id);
  const rightId = String(right.id);
  if (leftId < rightId) {
    return -1;
  }
  if (leftId > rightId) {
    return 1;
  }
  return 0;
}

function findEventsPage(input: Record<string, unknown>): EventsPage {
  const findingId = typeof input.findingId === 'string' ? input.findingId : '';
  const allEvents = (eventsByFindingId.get(findingId) ?? []).filter(
    (event): event is Record<string, unknown> => typeof event === 'object' && event !== null
  );
  const startDate = typeof input.startDate === 'string' ? input.startDate : undefined;
  const endDate = typeof input.endDate === 'string' ? input.endDate : undefined;
  const dataThrough = typeof input.dataThrough === 'string' ? input.dataThrough : undefined;
  const filtered = allEvents
    .filter(event => {
      const effectiveAt = eventEffectiveAt(event);
      if (!effectiveAt) {
        return false;
      }
      if (startDate !== undefined && effectiveAt.slice(0, 10) < startDate) {
        return false;
      }
      if (endDate !== undefined && effectiveAt.slice(0, 10) > endDate) {
        return false;
      }
      if (
        dataThrough !== undefined &&
        typeof event.recordedAt === 'string' &&
        (timestampMicros(event.recordedAt) ?? 0) > (timestampMicros(dataThrough) ?? 0)
      ) {
        return false;
      }
      return true;
    })
    .sort(compareEventOrder);
  const cursor = input.cursor as { effectiveAt: string; id: string } | undefined;
  const afterCursor =
    cursor === undefined
      ? filtered
      : filtered.filter(event => {
          const effectiveAt = eventEffectiveAt(event) ?? '';
          const at = timestampMicros(effectiveAt) ?? 0;
          const cursorAt = timestampMicros(cursor.effectiveAt) ?? 0;
          return at > cursorAt || (at === cursorAt && String(event.id) > cursor.id);
        });
  const limit = typeof input.limit === 'number' && input.limit > 0 ? input.limit : 20;
  const pageEvents = afterCursor.slice(0, limit);
  const lastEvent = pageEvents.at(-1);
  const lastEffectiveAt = lastEvent ? eventEffectiveAt(lastEvent) : null;
  return {
    status: 'ok',
    events: pageEvents,
    nextCursor:
      afterCursor.length > limit && lastEvent && lastEffectiveAt
        ? { effectiveAt: toMicrosecondIso(lastEffectiveAt), id: String(lastEvent.id) }
        : null,
  };
}

function readReportFindings(state: QueryState | undefined): Record<string, unknown>[] {
  const data = state?.data as { status?: string; report?: { findings?: unknown[] } } | undefined;
  if (data?.status !== 'ok' || !Array.isArray(data.report?.findings)) {
    return [];
  }
  return data.report.findings.filter(
    (finding): finding is Record<string, unknown> => typeof finding === 'object' && finding !== null
  );
}

function syncEventsFromState(state: QueryState | undefined): void {
  eventsByFindingId.clear();
  for (const finding of readReportFindings(state)) {
    const findingId = finding.findingId;
    const events = finding.events;
    if (typeof findingId === 'string' && Array.isArray(events)) {
      eventsByFindingId.set(findingId, events);
    }
  }
}

export function setQueryState(state: QueryState) {
  syncEventsFromState(state);
  useQuery.mockReturnValue({
    isLoading: false,
    isError: false,
    isPending: false,
    isPaused: false,
    error: null,
    data: undefined,
    refetch: vi.fn(),
    ...state,
  });
}

type EventsPage = {
  status: 'ok' | 'query_failed';
  events?: unknown[];
  nextCursor?: { effectiveAt: string; id: string } | null;
};

type EventsQueryOverride = {
  isPending?: boolean;
  isPaused?: boolean;
  isError?: boolean;
  isFetchNextPageError?: boolean;
  isFetchingNextPage?: boolean;
  isRefetching?: boolean;
  pages?: EventsPage[];
  hasNextPage?: boolean;
  refetch?: () => void;
  fetchNextPage?: () => void;
};

let eventsQueryOverride: EventsQueryOverride | null = null;

export function setEventsQueryState(state: EventsQueryOverride | null) {
  eventsQueryOverride = state;
}

export function setCommittedConnectivity(state: Connectivity) {
  hoisted.connectivity = state;
}

export function setEventsQueryStateFromFinding(findingId: string, events: unknown[]) {
  eventsByFindingId.set(findingId, events);
}

let infiniteQueryCalls: { input: Record<string, unknown>; enabled: boolean }[] = [];

export function eventsQueryCalls(): { input: Record<string, unknown>; enabled: boolean }[] {
  return infiniteQueryCalls.filter(call => call.enabled);
}

hoisted.useInfiniteQuery.mockImplementation((options: AnyQueryOptions) => {
  const input = options.__input ?? {};
  const enabled = options.enabled !== false;
  infiniteQueryCalls.push({ input, enabled });
  if (!enabled) {
    return {
      isPending: true,
      isPaused: false,
      isError: false,
      isFetchNextPageError: false,
      error: null,
      data: undefined,
      hasNextPage: false,
      isFetchingNextPage: false,
      isRefetching: false,
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
    };
  }
  if (eventsQueryOverride) {
    const override = eventsQueryOverride;
    return {
      isPending: override.isPending ?? false,
      isPaused: override.isPaused ?? false,
      isError: override.isError ?? false,
      isFetchNextPageError: override.isFetchNextPageError ?? false,
      error: override.isError ? { data: { code: 'INTERNAL_SERVER_ERROR' } } : null,
      data: { pages: override.pages ?? [] },
      hasNextPage: override.hasNextPage ?? false,
      isFetchingNextPage: override.isFetchingNextPage ?? false,
      isRefetching: override.isRefetching ?? false,
      fetchNextPage: override.fetchNextPage ?? vi.fn(),
      refetch: override.refetch ?? vi.fn(),
    };
  }
  const getNextPageParam = options.getNextPageParam as
    | ((lastPage: EventsPage, allPages: EventsPage[]) => unknown)
    | undefined;
  const [pages, setPages] = reactUseState<EventsPage[]>(() => [findEventsPage(input)]);
  const lastPage = pages.at(-1);
  const hasNextPage = lastPage !== undefined && getNextPageParam?.(lastPage, pages) !== undefined;
  const fetchNextPage = vi.fn(() => {
    if (!lastPage || !getNextPageParam) {
      return Promise.resolve();
    }
    const nextCursor = getNextPageParam(lastPage, pages);
    if (nextCursor === undefined) {
      return Promise.resolve();
    }
    const cursorInput = { ...input, cursor: nextCursor as Record<string, unknown> };
    infiniteQueryCalls.push({ input: cursorInput, enabled: true });
    setPages(current => [...current, findEventsPage(cursorInput)]);
    return Promise.resolve();
  });
  return {
    isPending: false,
    isPaused: false,
    isError: false,
    isFetchNextPageError: false,
    error: null,
    data: { pages },
    hasNextPage,
    isFetchingNextPage: false,
    isRefetching: false,
    fetchNextPage,
    refetch: vi.fn(),
  };
});
// Keep the options factories attached to the mocked functions.
hoisted.personalEventsQueryOptions.mockImplementation(
  eventsInfiniteQueryOptionsImpl('securityAgent')
);
hoisted.orgEventsQueryOptions.mockImplementation(
  eventsInfiniteQueryOptionsImpl('organizations.securityAgent')
);

const mountedRenderers: R[] = [];

export function renderScreen(scope: string): R {
  const ref: { current: R | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(AuditReportScreen, { scope }));
  });
  const r = ref.current;
  if (!r) {
    throw new Error('renderer was not created');
  }
  mountedRenderers.push(r);
  return r;
}

export function unmountScreens(): void {
  for (const renderer of mountedRenderers.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
}

export function findByType(root: I, type: string): I[] {
  return root.findAll(n => typeof n.type === 'string' && (n.type as string) === type);
}

function isInstance(child: I | string): child is I {
  return typeof child !== 'string';
}

// The renderer keeps the top function component as `root.root`; its first
// child is the screen's root View, whose first child must be the header.
export function firstChildTypeOfScreenRoot(root: I): string | undefined {
  const screenView = root.children.find(isInstance);
  const first = screenView?.children.find(isInstance);
  if (!first) {
    return undefined;
  }
  if (typeof first.type === 'string') {
    return first.type;
  }
  // Composite mocks render a host element of the same name underneath.
  const host = first.children.find(isInstance);
  return host && typeof host.type === 'string' ? host.type : undefined;
}

export function useQueryEnabledFlags(): boolean[] {
  return useQuery.mock.calls.map(call => {
    const options: unknown = call[0];
    return typeof options === 'object' && options !== null && 'enabled' in options
      ? options.enabled === true
      : false;
  });
}

export function resetQueryMocks(): void {
  personalQueryOptions.mockClear();
  orgQueryOptions.mockClear();
  personalEventsQueryOptions.mockClear();
  orgEventsQueryOptions.mockClear();
  useQuery.mockClear();
  useQuery.mockReset();
  useInfiniteQuery.mockClear();
  formatDate.mockClear();
  eventsByFindingId.clear();
  eventsQueryOverride = null;
  infiniteQueryCalls = [];
  hoisted.connectivity = 'online';
}
