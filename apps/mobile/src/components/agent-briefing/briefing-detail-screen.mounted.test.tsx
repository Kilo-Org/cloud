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
  summaryStatus: undefined as { status: string } | undefined,
  dataUpdatedAt: 1,
  error: undefined as unknown,
  offline: false,
  accessEnabled: true,
  getRefetch: vi.fn(),
  options: undefined as
    | undefined
    | {
        queryKey?: unknown;
        enabled?: boolean;
        refetchInterval?: unknown;
      },
  summaryStatusOptions: undefined as
    | undefined
    | {
        queryKey?: unknown;
        enabled?: boolean;
        refetchInterval?: () => number | false;
      },
  timestamp: vi.fn(() => ({ text: 'formatted source time', timeZone: 'Europe/Berlin' })),
}));
const router = vi.hoisted(() => ({ push: vi.fn(), back: vi.fn() }));
const organization = vi.hoisted(() => ({ setOrganizationId: vi.fn() }));
const openExternalUrl = vi.hoisted(() => vi.fn());
const readMark = vi.hoisted(() => ({
  mutate: vi.fn(),
  options: undefined as
    | undefined
    | { onError?: (error: Error, variables: { reportId: string }) => void },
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
  useQuery: (options: { queryKey?: unknown } & Record<string, unknown>) => {
    if (options.queryKey === 'summaryStatus') {
      state.summaryStatusOptions = options as typeof state.summaryStatusOptions;
      return {
        data: state.summaryStatus,
        isPending: false,
        isError: false,
        refetch: vi.fn(),
        dataUpdatedAt: 2,
      };
    }
    state.options = options as typeof state.options;
    return {
      data: state.report,
      isPending: false,
      isError: false,
      error: state.error,
      refetch: state.getRefetch,
      dataUpdatedAt: state.dataUpdatedAt,
    };
  },
  useMutation: (options: typeof readMark.options) => {
    readMark.options = options;
    return { mutate: readMark.mutate };
  },
  useQueryClient: () => ({ removeQueries: vi.fn() }),
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: announce }));
// The failed read mark used to raise a bare `sonner-native` toast; spy on it so
// a regression back to that path fails here instead of going unnoticed.
vi.mock('sonner-native', () => ({ toast: sonner }));
vi.mock('@/lib/agent-briefing', () => ({
  BRIEFING_PATH: '/(app)/agent-briefing',
  useBriefingAccess: () => ({ enabled: state.accessEnabled, canRead: () => true }),
  useBriefingDismissals: () => ({ dismiss: vi.fn(), isSuccess: true }),
  useBriefingInvalidation: vi.fn(),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentBriefing: {
      get: { queryOptions: () => ({ queryKey: 'get' }), queryKey: () => ['get'] },
      summaryStatus: {
        queryOptions: () => ({ queryKey: 'summaryStatus' }),
        queryKey: () => ['summaryStatus'],
      },
      read: { mutationOptions: (options: unknown) => options },
    },
  }),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useOfflineBannerState: () => state.offline,
}));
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
  state.summaryStatus = undefined;
  state.dataUpdatedAt = 1;
  state.error = undefined;
  state.offline = false;
  state.accessEnabled = true;
  state.options = undefined;
  state.summaryStatusOptions = undefined;
  readMark.options = undefined;
  flashListState.props = undefined;
  flashListState.renderedIds = [];
  vi.clearAllMocks();
});
afterEach(() => act(() => renderer?.unmount()));
function summaryStatusOptions() {
  return state.summaryStatusOptions;
}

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

it('polls only the narrow summary status while the loaded report summary is generating', () => {
  state.report = { ...report, summary: { ...report.summary, status: 'pending' } };
  const mounted = mount();
  expect(state.options).toBeDefined();
  expect(state.options).not.toHaveProperty('refetchInterval');
  for (const status of ['pending', 'running'] as const) {
    state.report = { ...report, summary: { ...report.summary, status } };
    state.summaryStatusOptions = undefined;
    act(() => {
      mounted.update(createElement(BriefingDetailScreen));
    });
    expect(summaryStatusOptions()?.enabled).toBe(true);
    expect(summaryStatusOptions()?.refetchInterval?.()).toBe(15_000);
  }
  for (const status of ['ready', 'failed', 'unavailable', 'disabled'] as const) {
    state.report = { ...report, summary: { ...report.summary, status } };
    state.summaryStatusOptions = undefined;
    act(() => {
      mounted.update(createElement(BriefingDetailScreen));
    });
    expect(summaryStatusOptions()?.enabled).toBe(false);
    expect(summaryStatusOptions()?.refetchInterval?.()).toBe(false);
  }
});

it('pauses summary status polling while offline, disabled, or after the report is gone', () => {
  state.report = { ...report, summary: { ...report.summary, status: 'running' } };
  state.offline = true;
  const mounted = mount();
  expect(state.summaryStatusOptions?.enabled).toBe(false);
  expect(state.summaryStatusOptions?.refetchInterval?.()).toBe(false);

  state.offline = false;
  state.accessEnabled = false;
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.summaryStatusOptions?.enabled).toBe(false);
  expect(state.summaryStatusOptions?.refetchInterval?.()).toBe(false);

  state.accessEnabled = true;
  state.error = { data: { code: 'NOT_FOUND' } };
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.summaryStatusOptions?.enabled).toBe(false);
  expect(state.summaryStatusOptions?.refetchInterval?.()).toBe(false);
});

it('refetches the full report once per report and payload generation when the summary completes', () => {
  state.report = { ...report, summary: { ...report.summary, status: 'running' } };
  state.summaryStatus = { status: 'running' };
  const mounted = mount();
  expect(state.getRefetch).not.toHaveBeenCalled();

  state.summaryStatus = { status: 'ready' };
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.getRefetch).toHaveBeenCalledTimes(1);
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.getRefetch).toHaveBeenCalledTimes(1);

  state.dataUpdatedAt = 2;
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.getRefetch).toHaveBeenCalledTimes(2);
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(state.getRefetch).toHaveBeenCalledTimes(2);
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

it('announces one localized failure when the read mark fails', () => {
  state.report = unreadReport;
  mount();
  readMark.options?.onError?.(new Error('read mark failed'), { reportId: 'report-1' });
  expect(announce.error).toHaveBeenCalledTimes(1);
  expect(announce.error).toHaveBeenCalledWith('agentBriefing.readMarkFailed');
  expect(announce.error).not.toHaveBeenCalledWith('common.somethingWentWrong');
  expect(sonner.error).not.toHaveBeenCalled();
});

it('announces a failing mark once per report in the visit', () => {
  state.report = unreadReport;
  mount();
  readMark.options?.onError?.(new Error('first failure'), { reportId: 'report-1' });
  readMark.options?.onError?.(new Error('second failure'), { reportId: 'report-1' });
  expect(announce.error).toHaveBeenCalledTimes(1);
});

it('does not announce the same report again after a later payload fails', () => {
  state.report = unreadReport;
  const mounted = mount();
  readMark.options?.onError?.(new Error('first failure'), { reportId: 'report-1' });
  state.dataUpdatedAt = 2;
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(readMark.mutate).toHaveBeenCalledTimes(2);
  readMark.options?.onError?.(new Error('polled failure'), { reportId: 'report-1' });
  expect(announce.error).toHaveBeenCalledTimes(1);
});

it('marks an unread report once per mount and payload, then again after refetch', () => {
  state.report = unreadReport;
  const mounted = mount();
  expect(readMark.mutate).toHaveBeenCalledTimes(1);
  expect(readMark.mutate).toHaveBeenCalledWith({ reportId: 'report-1' });
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(readMark.mutate).toHaveBeenCalledTimes(1);
  state.dataUpdatedAt = 2;
  act(() => {
    mounted.update(createElement(BriefingDetailScreen));
  });
  expect(readMark.mutate).toHaveBeenCalledTimes(2);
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
