/* eslint-disable max-lines -- shared FlashList/renderer harness and fixtures stay in one mock module. */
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

import { createElement, Fragment, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { vi } from 'vitest';

import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import '@/i18n';
import { AuditReportScreen } from './audit-report-screen';

const hoisted = vi.hoisted(() => ({
  personalQueryOptions: vi.fn((input: unknown) => ({ __input: input })),
  orgQueryOptions: vi.fn((input: unknown) => ({ __input: input })),
  personalEventsInfiniteOptions: vi.fn((input: unknown, options: unknown) => ({
    __input: input,
    __options: options,
  })),
  orgEventsInfiniteOptions: vi.fn((input: unknown, options: unknown) => ({
    __input: input,
    __options: options,
  })),
  queryClient: {
    getQueryCache: () => ({ find: () => undefined }),
    cancelQueries: vi.fn(() => Promise.resolve()),
    query: vi.fn(() => Promise.resolve()),
  },
  personalEventsInfiniteKey: vi.fn((input: unknown) => [
    ['securityAgent', 'getAuditReportFindingEvents'],
    { input, type: 'infinite' },
  ]),
  orgEventsInfiniteKey: vi.fn((input: unknown) => [
    ['organizations', 'securityAgent', 'getAuditReportFindingEvents'],
    { input, type: 'infinite' },
  ]),
  useQuery: vi.fn(),
  useInfiniteQuery: vi.fn(),
  formatDate: vi.fn(String),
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
export const personalEventsInfiniteOptions = hoisted.personalEventsInfiniteOptions;
export const orgEventsInfiniteOptions = hoisted.orgEventsInfiniteOptions;
export const formatDate = hoisted.formatDate;
const personalEventsInfiniteKey = hoisted.personalEventsInfiniteKey;
const orgEventsInfiniteKey = hoisted.orgEventsInfiniteKey;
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
      getAuditReportFindingEvents: {
        infiniteQueryOptions: personalEventsInfiniteOptions,
        infiniteQueryKey: personalEventsInfiniteKey,
      },
    },
    organizations: {
      securityAgent: {
        getAuditReportSummary: { queryOptions: orgQueryOptions },
        getAuditReportFindingEvents: {
          infiniteQueryOptions: orgEventsInfiniteOptions,
          infiniteQueryKey: orgEventsInfiniteKey,
        },
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: hoisted.useQuery,
  useInfiniteQuery: hoisted.useInfiniteQuery,
  useQueryClient: () => hoisted.queryClient,
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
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
      (() => {
        if (!props.expanded) {
          return null;
        }
        if (typeof props.children === 'function') {
          return props.children();
        }
        return props.children;
      })()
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

const findingEventsById = new Map<string, unknown[]>();

export function makeFindingEventsPage(
  findingId: string,
  events: unknown[],
  overrides: Record<string, unknown> = {}
) {
  return {
    status: 'ok',
    report: {
      reportVersion: 1,
      findingId,
      snapshot: '100:100:',
      dataThrough: '2026-01-02T00:00:00.000000Z',
      events,
      nextCursor: null,
      hasMore: false,
      ...overrides,
    },
  };
}

export function makeReport(overrides: Record<string, unknown> = {}) {
  const { findings: findingsOverride, ...rest } = overrides;
  const sourceFindings: Record<string, unknown>[] = Array.isArray(findingsOverride)
    ? (findingsOverride as Record<string, unknown>[])
    : [makeAuditFinding()];
  const findings: Record<string, unknown>[] = sourceFindings.map(finding => {
    const { events, ...header } = finding;
    if (Array.isArray(events)) {
      findingEventsById.set(String(header.findingId), events);
      const firstOccurredAt = (events[0] as { occurredAt?: string } | undefined)?.occurredAt;
      header.eventCount = events.length;
      header.firstOccurredAt = firstOccurredAt ?? '2026-01-01T00:00:00.000Z';
      return header;
    }
    return header;
  });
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
    dataThrough: '2026-01-02T00:00:00.000000Z',
    snapshot: '100:100:',
    reliableCoverageStart: '2025-01-01T00:00:00.000Z',
    evidenceBasis: 'recorded_by_kilo',
    hasLegacySupplementalActivity: false,
    summary: {
      findingCount: findings.length,
      activityCount: findings.reduce(
        (count, finding) => count + Number(finding.eventCount ?? 0),
        0
      ),
      bySeverity: { critical: 0, high: 1, medium: 0, low: 0 },
      byAction: {},
    },
    findings,
    ...rest,
  };
}

export type FindingEventsInfiniteState = {
  isPending?: boolean;
  isError?: boolean;
  isPaused?: boolean;
  isFetchNextPageError?: boolean;
  fetchStatus?: 'fetching' | 'paused' | 'idle';
  error?: unknown;
  pages?: unknown[];
  hasNextPage?: boolean;
  fetchNextPage?: () => void;
  refetch?: () => void;
  perFinding?: Record<string, Partial<FindingEventsInfiniteState>>;
};

let eventsInfiniteState: FindingEventsInfiniteState = {};

export function setFindingEventsInfiniteState(state: FindingEventsInfiniteState) {
  eventsInfiniteState = state;
}

function defaultInfiniteQueryResult(options: Record<string, unknown>) {
  const input = (options.__input ?? {}) as { findingId?: string };
  const findingId = input.findingId ?? '';
  const specific = eventsInfiniteState.perFinding?.[findingId];
  const state = { ...eventsInfiniteState, ...specific };
  const events = findingEventsById.get(findingId) ?? [];
  const pages = state.pages ?? [makeFindingEventsPage(findingId, events)];
  return {
    isPending: false,
    isError: false,
    isPaused: false,
    isFetchNextPageError: false,
    fetchStatus: 'idle',
    error: null,
    data: { pages },
    hasNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
    ...state,
  };
}

useInfiniteQuery.mockImplementation(defaultInfiniteQueryResult);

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
  personalEventsInfiniteOptions.mockClear();
  orgEventsInfiniteOptions.mockClear();
  personalEventsInfiniteKey.mockClear();
  orgEventsInfiniteKey.mockClear();
  useQuery.mockClear();
  useQuery.mockReset();
  useInfiniteQuery.mockClear();
  useInfiniteQuery.mockReset();
  useInfiniteQuery.mockImplementation(defaultInfiniteQueryResult);
  findingEventsById.clear();
  eventsInfiniteState = {};
  formatDate.mockClear();
}

export function useInfiniteQueryCalls() {
  return useInfiniteQuery.mock.calls;
}

export function expandFinding(root: I, title?: string): void {
  const sections = findByType(root, 'CollapsibleSection');
  const section =
    title === undefined ? sections[0] : sections.find(item => item.props.title === title);
  if (!section) {
    throw new Error(`no CollapsibleSection titled ${title ?? '(first)'}`);
  }
  const onToggle = section.props.onToggle as (() => void) | undefined;
  act(() => onToggle?.());
}
