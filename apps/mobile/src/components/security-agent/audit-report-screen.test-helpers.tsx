/* eslint-disable max-lines -- shared audit-report screen mount harness, fixtures, and query helpers live together */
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
  personalQueryOptions: vi.fn(),
  orgQueryOptions: vi.fn(),
  personalEventsOptions: vi.fn(),
  orgEventsOptions: vi.fn(),
  useQuery: vi.fn(),
  useInfiniteQuery: vi.fn(),
  useQueryClient: vi.fn(() => ({
    getQueryCache: () => ({ find: () => undefined }),
  })),
  onlineManager: { subscribe: vi.fn(() => () => undefined) },
  currentFindingEvents: new Map<string, unknown[]>(),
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
      listAuditReportFindingEvents: { infiniteQueryOptions: personalEventsOptions },
    },
    organizations: {
      securityAgent: {
        getAuditReportSummary: { queryOptions: orgQueryOptions },
        listAuditReportFindingEvents: { infiniteQueryOptions: orgEventsOptions },
      },
    },
  }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useQuery: hoisted.useQuery,
    useInfiniteQuery: hoisted.useInfiniteQuery,
    useQueryClient: hoisted.useQueryClient,
    onlineManager: hoisted.onlineManager,
  };
});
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

function readReport(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== 'object' || data === null || !('status' in data)) {
    return undefined;
  }
  const record = data as Record<string, unknown>;
  if (record.status !== 'ok') {
    return undefined;
  }
  const report = record.report ?? record.summary;
  return typeof report === 'object' && report !== null
    ? (report as Record<string, unknown>)
    : undefined;
}

function normalizeSummaryData(data: unknown): unknown {
  if (typeof data !== 'object' || data === null || !('status' in data)) {
    return data;
  }
  const record = data as Record<string, unknown>;
  if (record.status === 'ok' && 'report' in record && !('summary' in record)) {
    return { ...record, summary: record.report };
  }
  return data;
}

export function setQueryState(state: {
  isLoading?: boolean;
  isError?: boolean;
  isPending?: boolean;
  isPaused?: boolean;
  error?: unknown;
  data?: unknown;
}) {
  const report = readReport(state.data);
  hoisted.currentFindingEvents.clear();
  const findings = report?.findings;
  if (Array.isArray(findings)) {
    for (const finding of findings) {
      if (typeof finding === 'object' && finding !== null) {
        const record = finding as Record<string, unknown>;
        if (typeof record.findingId === 'string') {
          const events = Array.isArray(record.events) ? record.events : [];
          hoisted.currentFindingEvents.set(record.findingId, events);
        }
      }
    }
  }
  const { data: _rawData, ...rest } = state;
  useQuery.mockReturnValue({
    isLoading: false,
    isError: false,
    isPending: false,
    isPaused: false,
    error: null,
    refetch: vi.fn(),
    ...rest,
    data: normalizeSummaryData(state.data),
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

function installInfiniteQueryMocks(): void {
  personalEventsOptions.mockImplementation((input: { findingId: string }, options: object) => ({
    ...options,
    input,
    queryKey: ['events', input.findingId],
  }));
  orgEventsOptions.mockImplementation((input: { findingId: string }, options: object) => ({
    ...options,
    input,
    queryKey: ['events', input.findingId],
  }));
  useInfiniteQuery.mockImplementation((options: { input?: { findingId?: string } }) => ({
    data: {
      pages: [
        {
          status: 'ok',
          events: hoisted.currentFindingEvents.get(options.input?.findingId ?? '') ?? [],
          nextCursor: null,
        },
      ],
      pageParams: [undefined],
    },
    isPending: false,
    isError: false,
    isFetchingNextPage: false,
    isFetchNextPageError: false,
    hasNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  }));
}

installInfiniteQueryMocks();

export function resetQueryMocks(): void {
  personalQueryOptions.mockClear();
  orgQueryOptions.mockClear();
  personalEventsOptions.mockReset();
  orgEventsOptions.mockReset();
  useQuery.mockClear();
  useQuery.mockReset();
  useInfiniteQuery.mockClear();
  useInfiniteQuery.mockReset();
  hoisted.onlineManager.subscribe.mockClear();
  installInfiniteQueryMocks();
  hoisted.currentFindingEvents.clear();
  formatDate.mockClear();
}
