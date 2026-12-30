/* eslint-disable max-lines -- the mounted audit-report suites share one mock harness and fixture set */
// Test support for audit-report-screen.mounted.test.tsx,
// audit-report-screen-evidence.mounted.test.tsx, and
// audit-report-screen-timestamps.mounted.test.tsx: the module-mock harness, the
// summary and event fixtures, and the render/query helpers. The vi.mock
// registrations in this module body run while it is evaluated — which is why
// the test files must import this module FIRST, before the screen or any other
// module that has to resolve against these mocks.

import { createElement, Fragment, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { vi } from 'vitest';

import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import '@/i18n';
import { AuditReportScreen } from './audit-report-screen';

export type AuditEventFixture = ReturnType<typeof makeAuditEvent>;

const hoisted = vi.hoisted(() => ({
  personalQueryOptions: vi.fn(),
  orgQueryOptions: vi.fn(),
  personalEventsOptions: vi.fn(),
  orgEventsOptions: vi.fn(),
  useQuery: vi.fn(),
  useInfiniteQuery: vi.fn(),
  formatDate: vi.fn(String),
}));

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
export const personalEventsOptions = hoisted.personalEventsOptions;
export const orgEventsOptions = hoisted.orgEventsOptions;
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
  useQuery: hoisted.useQuery,
  useInfiniteQuery: hoisted.useInfiniteQuery,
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
  // The real section only evaluates its function child while expanded; do the
  // same here so collapsed sections never mount their event card.
  CollapsibleSection: (props: {
    children: ReactNode | (() => ReactNode);
    title: string;
    expanded?: boolean;
    onToggle?: () => void;
    animateLayout?: boolean;
  }) => {
    let children: ReactNode = null;
    if (props.expanded) {
      children = typeof props.children === 'function' ? props.children() : props.children;
    }
    return createElement(
      'CollapsibleSection',
      {
        title: props.title,
        expanded: props.expanded,
        onToggle: props.onToggle,
        animateLayout: props.animateLayout,
      },
      children
    );
  },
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
    repository: 'org/repo',
    title: 'Prototype pollution in lodash',
    severity: 'high',
    eventCount: 1,
    firstOccurredAt: '2026-01-01T00:00:00.000Z',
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
    summary: {
      findingCount: 1,
      activityCount: 1,
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
    },
    findings: [makeAuditFinding()],
    ...overrides,
  };
}

export function makeFindingEventsPage(
  events: readonly Record<string, unknown>[],
  nextCursor: { effectiveAt: string; id: string } | null = null
) {
  return {
    status: 'ok' as const,
    events,
    hasMore: nextCursor !== null,
    nextCursor,
  };
}

type EventsState = {
  pages: ReturnType<typeof makeFindingEventsPage>[];
  hasNextPage: boolean;
  isFetchingNextPage?: boolean;
  isError?: boolean;
  refetch?: () => Promise<void>;
  fetchNextPage?: () => Promise<void>;
};

let eventsState: EventsState = {
  pages: [],
  hasNextPage: false,
  isFetchingNextPage: false,
  isError: false,
};

export function setEventsState(state: Partial<EventsState>): void {
  eventsState = {
    pages: state.pages ?? [],
    hasNextPage: state.hasNextPage ?? false,
    isFetchingNextPage: state.isFetchingNextPage ?? false,
    isError: state.isError ?? false,
    refetch: state.refetch ?? vi.fn(),
    fetchNextPage: state.fetchNextPage ?? vi.fn(),
  };
}

export function setQueryState(state: {
  isLoading?: boolean;
  isError?: boolean;
  isPending?: boolean;
  isPaused?: boolean;
  error?: unknown;
  data?: unknown;
}) {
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

export function firstChildTypeOfScreenRoot(root: I): string | undefined {
  const screenView = root.children.find(isInstance);
  const first = screenView?.children.find(isInstance);
  if (!first) {
    return undefined;
  }
  if (typeof first.type === 'string') {
    return first.type;
  }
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

export function useInfiniteQueryEnabledFlags(): boolean[] {
  return useInfiniteQuery.mock.calls.map(call => {
    const options: unknown = call[0];
    return typeof options === 'object' && options !== null && 'enabled' in options
      ? options.enabled === true
      : false;
  });
}

export function infiniteQueryCallCount(): number {
  return useInfiniteQuery.mock.calls.length;
}

function setupInfiniteOptions(mock: typeof hoisted.personalEventsOptions, label: string) {
  mock.mockImplementation((input: unknown, options: Record<string, unknown> = {}) => ({
    ...options,
    queryKey: [label, input],
    input,
  }));
}

setupInfiniteOptions(personalEventsOptions, 'personal.events');
setupInfiniteOptions(orgEventsOptions, 'org.events');

useInfiniteQuery.mockImplementation(() => ({
  data: { pages: eventsState.pages, pageParams: [] },
  hasNextPage: eventsState.hasNextPage,
  isFetchingNextPage: eventsState.isFetchingNextPage ?? false,
  isError: eventsState.isError ?? false,
  refetch: eventsState.refetch ?? vi.fn(),
  fetchNextPage: eventsState.fetchNextPage ?? vi.fn(),
}));

export function resetQueryMocks(): void {
  personalQueryOptions.mockClear();
  orgQueryOptions.mockClear();
  personalEventsOptions.mockClear();
  orgEventsOptions.mockClear();
  useQuery.mockClear();
  useQuery.mockReset();
  useInfiniteQuery.mockClear();
  formatDate.mockClear();
  setEventsState({});
}
