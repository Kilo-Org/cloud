/* eslint-disable max-lines -- the laziness, keyset pagination, and reconnect contracts share one mounted harness. */
// Audit-report laziness contract: the screen loads only the report summary and
// collapsed finding headers on mount. Events are fetched per expanded finding
// with keyset pagination pinned to the summary's dataThrough timestamp.
import { createElement, type ReactNode } from 'react';
import { onlineManager, QueryClient } from '@tanstack/react-query';
import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as SecurityAgentModule from '@kilocode/app-shared/security-agent';
import { i18n } from '@/i18n';
import { AuditReportScreen } from './audit-report-screen';

const spies = vi.hoisted(() => ({
  summaryPersonal: vi.fn(),
  summaryOrganization: vi.fn(),
  eventsPersonal: vi.fn(),
  eventsOrganization: vi.fn(),
  eventOptionCalls: [] as {
    scope: 'personal' | 'organization';
    input: Record<string, unknown>;
    options: Record<string, unknown>;
  }[],
  formatDateOptions: vi.fn<(options?: Intl.DateTimeFormatOptions) => void>(),
}));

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
vi.mock('@/lib/trpc', async () => {
  const { infiniteQueryOptions, queryOptions } = await import('@tanstack/react-query');
  const proxy = {
    securityAgent: {
      getAuditReportSummary: {
        queryOptions: (input: Record<string, unknown>) =>
          queryOptions({
            queryKey: ['securityAgent', 'getAuditReportSummary', input],
            queryFn: () => spies.summaryPersonal(),
          }),
      },
      listAuditReportFindingEvents: {
        infiniteQueryOptions: (
          input: Record<string, unknown>,
          options: Record<string, unknown>
        ) => {
          spies.eventOptionCalls.push({ scope: 'personal', input, options });
          return infiniteQueryOptions({
            enabled: options.enabled !== false,
            getNextPageParam:
              (options.getNextPageParam as
                | ((lastPage: unknown, pages: readonly unknown[]) => unknown)
                | undefined) ?? (() => undefined),
            refetchOnMount: options.refetchOnMount as boolean | 'always' | undefined,
            refetchOnReconnect: options.refetchOnReconnect as boolean | 'always' | undefined,
            networkMode: options.networkMode as 'online' | 'always' | 'offlineFirst' | undefined,
            queryKey: ['securityAgent', 'listAuditReportFindingEvents', input],
            initialPageParam: undefined,
            queryFn: ({ pageParam }: { pageParam: unknown }) =>
              spies.eventsPersonal(
                pageParam === undefined ? input : { ...input, cursor: pageParam }
              ),
          });
        },
      },
    },
    organizations: {
      securityAgent: {
        getAuditReportSummary: {
          queryOptions: (input: Record<string, unknown>) =>
            queryOptions({
              queryKey: ['organizations', 'securityAgent', 'getAuditReportSummary', input],
              queryFn: () => spies.summaryOrganization(),
            }),
        },
        listAuditReportFindingEvents: {
          infiniteQueryOptions: (
            input: Record<string, unknown>,
            options: Record<string, unknown>
          ) => {
            spies.eventOptionCalls.push({ scope: 'organization', input, options });
            return infiniteQueryOptions({
              enabled: options.enabled !== false,
              getNextPageParam:
                (options.getNextPageParam as
                  | ((lastPage: unknown, pages: readonly unknown[]) => unknown)
                  | undefined) ?? (() => undefined),
              refetchOnMount: options.refetchOnMount as boolean | 'always' | undefined,
              refetchOnReconnect: options.refetchOnReconnect as boolean | 'always' | undefined,
              networkMode: options.networkMode as 'online' | 'always' | 'offlineFirst' | undefined,
              queryKey: ['organizations', 'securityAgent', 'listAuditReportFindingEvents', input],
              initialPageParam: undefined,
              queryFn: ({ pageParam }: { pageParam: unknown }) =>
                spies.eventsOrganization(
                  pageParam === undefined ? input : { ...input, cursor: pageParam }
                ),
            });
          },
        },
      },
    },
  };
  return { useTRPC: () => proxy };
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
    spies.formatDateOptions(options);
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

type I = TestRenderer.ReactTestInstance;

function auditEvent(id: string, index: number) {
  return {
    id,
    action: 'custom.event',
    label: `p event ${index}`,
    occurredAt: '2026-01-01T00:00:00.000Z',
    sourceOccurredAt: null,
    recordedAt: '2026-01-01T00:00:00.000Z',
    actor: { type: 'system', displayName: 'Kilo system', masked: false },
    beforeState: null,
    afterState: null,
    metadata: null,
    legacySupplemental: false,
  };
}

function eventId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function pageEvents(offset: number, count: number) {
  return Array.from({ length: count }, (_, index) => {
    const absolute = offset + index;
    return auditEvent(eventId(absolute), absolute);
  });
}

function findingSummary(overrides: Record<string, unknown> = {}) {
  return {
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
    ...overrides,
  };
}

const FINDING = findingSummary();
const SECOND_FINDING = findingSummary({
  findingId: '22222222-2222-4222-8222-222222222222',
  title: 'Second finding',
});

function makeSummary(overrides: Record<string, unknown> = {}) {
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
      bySeverity: { critical: 2, high: 4, medium: 4, low: 2 },
      byAction: {},
    },
    findings: [FINDING],
    ...overrides,
  };
}

const FIRST_CURSOR = {
  occurredAt: '2026-01-01T00:00:00.000000+00',
  id: eventId(19),
};

function summaryResponse(overrides: Record<string, unknown> = {}) {
  return { status: 'ok' as const, summary: makeSummary(overrides) };
}

function textStrings(tree: I): string[] {
  return tree
    .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
    .map(node => joinText(node.props.children))
    .filter((child): child is string => typeof child === 'string');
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

function control(tree: I, accessibilityLabel: string): I | undefined {
  return tree.findAll(
    node => typeof node.type === 'string' && node.props.accessibilityLabel === accessibilityLabel
  )[0];
}

function press(tree: I, accessibilityLabel: string) {
  const [target] = tree.findAll(
    node => typeof node.type === 'string' && node.props.accessibilityLabel === accessibilityLabel
  );
  if (!target) {
    throw new Error(`no control labelled ${accessibilityLabel}`);
  }
  act(() => {
    (target.props.onPress as () => void)();
  });
}

let mounted: Awaited<ReturnType<typeof renderWithProviders>> | undefined = undefined;

async function renderScreen(scope = 'personal') {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  mounted = await renderWithProviders(createElement(AuditReportScreen, { scope }), {
    queryClient,
  });
  return mounted.renderer;
}

function root(): I {
  const renderer = mounted?.renderer;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer.root;
}

async function waitForControl(label: string) {
  await waitFor(() => control(root(), label) !== undefined);
}

function settlePromises(): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, 0);
  });
}

beforeEach(() => {
  spies.summaryPersonal.mockReset();
  spies.summaryOrganization.mockReset();
  spies.eventsPersonal.mockReset();
  spies.eventsOrganization.mockReset();
  spies.eventOptionCalls.length = 0;
  spies.formatDateOptions.mockClear();
  onlineManager.setOnline(true);
  spies.summaryPersonal.mockResolvedValue(summaryResponse());
  spies.summaryOrganization.mockResolvedValue(summaryResponse());
});

afterEach(async () => {
  if (mounted) {
    mounted.unmount();
    mounted = undefined;
  }
  onlineManager.setOnline(true);
  await i18n.changeLanguage('en');
});

describe('AuditReportScreen lazy finding events', () => {
  it('loads only the summary and collapsed finding headers on mount', async () => {
    await renderScreen();
    await waitForControl(FINDING.title);

    expect(spies.summaryPersonal).toHaveBeenCalledTimes(1);
    expect(spies.summaryOrganization).not.toHaveBeenCalled();
    expect(spies.eventsPersonal).not.toHaveBeenCalled();
    expect(spies.eventsOrganization).not.toHaveBeenCalled();
    expect(spies.eventOptionCalls).toHaveLength(0);
  });

  it('requests one bounded, dataThrough-pinned page only when a finding expands', async () => {
    spies.eventsPersonal.mockResolvedValue({
      status: 'ok',
      events: pageEvents(0, 20),
      nextCursor: FIRST_CURSOR,
    });
    await renderScreen();
    await waitForControl(FINDING.title);

    press(root(), FINDING.title);
    await waitFor(() => spies.eventsPersonal.mock.calls.length === 1);
    await waitFor(() => textStrings(root()).includes('p event 19'));

    const personalOption = spies.eventOptionCalls.find(call => call.scope === 'personal');
    expect(personalOption?.input).toEqual({
      findingId: FINDING.findingId,
      dataThrough: '2026-01-02T00:00:00.000Z',
      startDate: '2026-01-01',
      endDate: '2026-01-01',
      limit: 20,
    });
    expect(spies.eventsPersonal).toHaveBeenCalledTimes(1);
    expect(spies.eventsPersonal.mock.calls[0]?.[0]).toMatchObject({
      findingId: FINDING.findingId,
      dataThrough: '2026-01-02T00:00:00.000Z',
      limit: 20,
    });
    expect(spies.eventsPersonal.mock.calls[0]?.[0]).not.toHaveProperty('cursor');
    expect(spies.eventsOrganization).not.toHaveBeenCalled();
    expect(textStrings(root())).toContain('p event 19');
    expect(textStrings(root())).not.toContain('p event 20');
    expect(control(root(), i18n.t('common.loadMore'))).toBeDefined();
  });

  it('forwards the keyset cursor when loading the next page', async () => {
    spies.eventsPersonal.mockImplementation((input: { cursor?: { id: string } }) => {
      if (!input.cursor) {
        return Promise.resolve({
          status: 'ok' as const,
          events: pageEvents(0, 20),
          nextCursor: FIRST_CURSOR,
        });
      }
      if (input.cursor.id === FIRST_CURSOR.id) {
        return Promise.resolve({
          status: 'ok' as const,
          events: pageEvents(20, 20),
          nextCursor: null,
        });
      }
      return Promise.reject(new Error('unexpected cursor'));
    });
    await renderScreen();
    await waitForControl(FINDING.title);
    press(root(), FINDING.title);
    await waitFor(() => textStrings(root()).includes('p event 19'));

    press(root(), i18n.t('common.loadMore'));
    await waitFor(() => spies.eventsPersonal.mock.calls.length === 2);
    await waitFor(() => textStrings(root()).includes('p event 39'));

    expect(spies.eventsPersonal.mock.calls[0]?.[0]).not.toHaveProperty('cursor');
    expect(spies.eventsPersonal.mock.calls[1]?.[0]).toMatchObject({
      findingId: FINDING.findingId,
      dataThrough: '2026-01-02T00:00:00.000Z',
      cursor: FIRST_CURSOR,
    });
    expect(control(root(), i18n.t('common.loadMore'))).toBeUndefined();
    await act(async () => {
      await settlePromises();
    });
    expect(spies.eventsPersonal).toHaveBeenCalledTimes(2);
  });

  it('reconciles only the first page when an expanded finding is remounted', async () => {
    spies.eventsPersonal.mockImplementation((input: { cursor?: { id: string } }) => {
      if (!input.cursor) {
        return Promise.resolve({
          status: 'ok' as const,
          events: pageEvents(0, 20),
          nextCursor: FIRST_CURSOR,
        });
      }
      if (input.cursor.id === FIRST_CURSOR.id) {
        return Promise.resolve({
          status: 'ok' as const,
          events: pageEvents(20, 20),
          nextCursor: null,
        });
      }
      return Promise.reject(new Error('unexpected cursor'));
    });
    await renderScreen();
    await waitForControl(FINDING.title);
    press(root(), FINDING.title);
    await waitFor(() => textStrings(root()).includes('p event 19'));
    press(root(), i18n.t('common.loadMore'));
    await waitFor(() => textStrings(root()).includes('p event 39'));

    press(root(), FINDING.title);
    press(root(), FINDING.title);

    await waitFor(() => spies.eventsPersonal.mock.calls.length === 3);
    await waitFor(() => !textStrings(root()).includes('p event 39'));
    await waitFor(() => textStrings(root()).includes('p event 19'));
    expect(spies.eventsPersonal.mock.calls[2]?.[0]).not.toHaveProperty('cursor');
    expect(textStrings(root())).not.toContain('p event 39');
    await act(async () => {
      await settlePromises();
    });
    expect(spies.eventsPersonal).toHaveBeenCalledTimes(3);
  });

  it('keeps collapsed and unexpanded findings from querying events', async () => {
    spies.summaryPersonal.mockResolvedValue(
      summaryResponse({ findings: [FINDING, SECOND_FINDING] })
    );
    spies.eventsPersonal.mockResolvedValue({
      status: 'ok',
      events: pageEvents(0, 5),
      nextCursor: null,
    });
    await renderScreen();
    await waitForControl(FINDING.title);
    await waitForControl(SECOND_FINDING.title);
    expect(spies.eventsPersonal).not.toHaveBeenCalled();

    press(root(), FINDING.title);
    await waitFor(() => spies.eventsPersonal.mock.calls.length === 1);
    expect(spies.eventsPersonal.mock.calls[0]?.[0]).toMatchObject({
      findingId: FINDING.findingId,
    });

    press(root(), SECOND_FINDING.title);
    await waitFor(() => spies.eventsPersonal.mock.calls.length === 2);
    expect(spies.eventsPersonal.mock.calls[1]?.[0]).toMatchObject({
      findingId: SECOND_FINDING.findingId,
    });
  });

  it('retries a failed first page on reconnect without requesting later pages', async () => {
    spies.eventsPersonal.mockRejectedValueOnce(new Error('network unavailable')).mockResolvedValue({
      status: 'ok',
      events: pageEvents(0, 5),
      nextCursor: null,
    });
    await renderScreen();
    await waitForControl(FINDING.title);
    press(root(), FINDING.title);
    await waitFor(() => spies.eventsPersonal.mock.calls.length === 1);
    await waitFor(
      () =>
        root().findAll(
          node => typeof node.type === 'string' && (node.type as string) === 'QueryError'
        ).length > 0
    );

    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await settlePromises();
    });

    await waitFor(() => spies.eventsPersonal.mock.calls.length === 2);
    await waitFor(() => textStrings(root()).includes('p event 4'));
    expect(spies.eventsPersonal.mock.calls[1]?.[0]).not.toHaveProperty('cursor');
  });
});
