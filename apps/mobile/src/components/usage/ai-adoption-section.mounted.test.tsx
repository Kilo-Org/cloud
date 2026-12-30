/* eslint-disable max-lines -- the report states, RTL charts, view switching and query options share one mounted suite */
import type * as ReactQuery from '@tanstack/react-query';
import { createElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { type AIAdoptionTimeseries } from './ai-adoption';
import { AIAdoptionSection, AIAdoptionView } from './ai-adoption-section';

const query = vi.hoisted(() => ({
  data: undefined as AIAdoptionTimeseries | undefined,
  isPending: true,
  isError: false,
  error: null as unknown,
  isFetching: false,
  refetch: vi.fn(),
}));

const trpcMock = vi.hoisted(() => ({
  calls: [] as { input: unknown; options: Record<string, unknown> }[],
}));

const layoutDirection = vi.hoisted(() => ({ isRTL: false }));

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof ReactQuery>()),
  useQuery: () => query,
}));
vi.mock('react-native', () => ({
  I18nManager: layoutDirection,
  View: 'View',
}));
vi.mock('react-native-svg', () => ({ Rect: 'Rect', default: 'Svg' }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      usageDetails: {
        getAIAdoptionTimeseries: {
          queryOptions: (input: unknown, options: Record<string, unknown>) => {
            trpcMock.calls.push({ input, options });
            return { queryKey: ['ai-adoption', input], queryFn: () => undefined };
          },
        },
      },
    },
  }),
}));
vi.mock('@/lib/query/settle-while-offline', () => ({
  SETTLE_WHILE_OFFLINE: { networkMode: 'always', refetchOnReconnect: true },
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    info: '#2260EB',
    good: '#24784A',
    warn: '#956011',
    destructive: '#B0483A',
    agentCloud: '#2F9A5F',
    ringTrack: 'rgba(20, 15, 10, 0.3)',
    mutedForeground: '#6F6A61',
  }),
}));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => `date:${value}`,
  formatNumber: String,
  formatPercent: (value: number) => `${value}%`,
  UNMEASURED_VALUE: '—',
}));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(' '),
  parseTimestamp: (value: string) => new Date(value),
}));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/segmented-control', () => ({
  SegmentedControl: 'SegmentedControl',
  SEGMENTED_FRAME_HEIGHT_CLASS: 'min-h-[55px]',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/icons', () => ({
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  CircleDot: 'CircleDot',
  Gauge: 'Gauge',
  LineChart: 'LineChart',
  MinusCircle: 'MinusCircle',
  RotateCcw: 'RotateCcw',
  Users: 'Users',
  Zap: 'Zap',
}));

const TIMESERIES: AIAdoptionTimeseries['timeseries'] = [
  { datetime: '2026-12-01T00:00:00.000Z', frequency: 24, depth: 18, coverage: 12 },
  { datetime: '2026-12-02T00:00:00.000Z', frequency: 30, depth: 22, coverage: 15 },
  { datetime: '2026-12-03T00:00:00.000Z', frequency: null, depth: null, coverage: null },
  { datetime: '2026-12-04T00:00:00.000Z', frequency: 34, depth: 28, coverage: 18 },
  { datetime: '2026-12-05T00:00:00.000Z', frequency: 32, depth: 27, coverage: 17 },
  { datetime: '2026-12-06T00:00:00.000Z', frequency: 38, depth: 30, coverage: 19 },
  { datetime: '2026-12-07T00:00:00.000Z', frequency: null, depth: null, coverage: null },
];

function makeData(overrides: Partial<AIAdoptionTimeseries> = {}): AIAdoptionTimeseries {
  return {
    timeseries: TIMESERIES,
    weeklyTrends: {
      frequency: { change: 12.4, trend: 'up' },
      depth: { change: -3.1, trend: 'down' },
      coverage: { change: 0, trend: 'neutral' },
      total: { change: 5.2, trend: 'up' },
    },
    userScores: [
      { frequency: 20, depth: 20, coverage: 12, total: 56 },
      { frequency: 36, depth: 31, coverage: 16, total: 80 },
      { frequency: 4, depth: 3, coverage: 1, total: 8 },
    ],
    isNewOrganization: false,
    unavailable: false,
    ...overrides,
  };
}

type Rendered = Awaited<ReturnType<typeof renderWithProviders>>['renderer'];

function mount(organizationId = 'org-1') {
  return renderWithProviders(createElement(AIAdoptionSection, { organizationId }));
}

function mountView(initialView: 'timeline' | 'distribution' = 'timeline') {
  return renderWithProviders(
    createElement(AIAdoptionView, {
      data: makeData(),
      error: null,
      isPending: false,
      isFetching: false,
      onRetry: () => undefined,
      initialView,
    })
  );
}

function host(renderer: Rendered, type: string) {
  return renderer.root.find(node => Object.is(node.type, type));
}

function hosts(renderer: Rendered, type: string) {
  return renderer.root.findAll(node => Object.is(node.type, type));
}

function rectsByFill(renderer: Rendered, fill: string) {
  return hosts(renderer, 'Rect').filter(node => node.props.fill === fill);
}

beforeEach(() => {
  query.data = undefined;
  query.isPending = true;
  query.isError = false;
  query.error = null;
  query.isFetching = false;
  query.refetch.mockReset();
  trpcMock.calls = [];
  layoutDirection.isRTL = false;
});

describe('AIAdoptionSection states', () => {
  it('renders matching-geometry skeletons while loading', async () => {
    const { renderer, unmount } = await mount();

    expect(host(renderer, 'Section').props.label).toBe(i18n.t('usage.aiAdoption.title'));
    expect(hosts(renderer, 'Card')).toHaveLength(2);
    expect(hosts(renderer, 'Skeleton').length).toBeGreaterThanOrEqual(4);
    expect(hosts(renderer, 'RowSkeleton')).toHaveLength(4);
    expect(hosts(renderer, 'RowFrame')).toHaveLength(0);
    expect(hosts(renderer, 'EmptyState')).toHaveLength(0);
    unmount();
  });

  it.each([
    ['new organization', makeData({ isNewOrganization: true })],
    ['empty timeseries', makeData({ timeseries: [], weeklyTrends: null })],
    [
      'no scored days',
      makeData({
        timeseries: TIMESERIES.filter(point => point.frequency === null),
        weeklyTrends: null,
      }),
    ],
  ] as const)('renders the empty state for %s', async (_label, data) => {
    query.isPending = false;
    query.data = data;
    const { renderer, unmount } = await mount();

    expect(host(renderer, 'EmptyState').props.title).toBe(i18n.t('usage.aiAdoption.emptyTitle'));
    expect(hosts(renderer, 'Card')).toHaveLength(0);
    expect(hosts(renderer, 'RowFrame')).toHaveLength(0);
    unmount();
  });

  it.each([
    ['INTERNAL_SERVER_ERROR', 'server', true],
    ['FORBIDDEN', 'permission', false],
    ['NOT_FOUND', 'not-found', false],
  ] as const)('maps %s errors to the %s state with retry %s', async (code, variant, showsRetry) => {
    query.isPending = false;
    query.isError = true;
    query.error = { data: { code } };
    const { renderer, unmount } = await mount();

    const errorNode = host(renderer, 'QueryError');
    expect(errorNode.props.variant).toBe(variant);
    if (showsRetry) {
      expect(errorNode.props.onRetry).toBeTypeOf('function');
      act(() => {
        (errorNode.props.onRetry as () => void)();
      });
      expect(query.refetch).toHaveBeenCalledTimes(1);
    } else {
      expect(errorNode.props.onRetry).toBeUndefined();
    }
    unmount();
  });

  it('renders the unavailable state with a retry action', async () => {
    query.isPending = false;
    query.data = makeData({
      timeseries: [],
      weeklyTrends: null,
      userScores: [],
      unavailable: true,
    });
    const { renderer, unmount } = await mount();

    const empty = host(renderer, 'EmptyState');
    expect(empty.props.title).toBe(i18n.t('usage.aiAdoption.unavailableTitle'));
    const action = empty.props.action as ReactElement<{ onPress: () => void; label: string }>;
    expect(action.props.label).toBe(i18n.t('common.retry'));
    act(() => {
      action.props.onPress();
    });
    expect(query.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('queries the rounded window unbatched with the degraded stale time', async () => {
    query.isPending = false;
    query.data = makeData();
    const { unmount } = await mount();
    const call = trpcMock.calls[0];
    if (call === undefined) {
      throw new Error('expected AI adoption query call');
    }
    expect(call.input).toMatchObject({ organizationId: 'org-1' });
    expect((call.input as { startDate: string }).startDate).toMatch(/T\d{2}:00:00\.000Z$/);
    expect((call.input as { endDate: string }).endDate).toMatch(/T\d{2}:00:00\.000Z$/);
    expect(call.options.trpc).toEqual({ context: { skipBatch: true } });
    expect(call.options.networkMode).toBe('always');
    const staleTime = call.options.staleTime as (input: {
      state: { data?: { unavailable?: boolean } };
    }) => number;
    expect(staleTime({ state: { data: { unavailable: false } } })).toBe(20 * 60 * 1000);
    expect(staleTime({ state: { data: { unavailable: true } } })).toBe(60 * 1000);
    unmount();
  });
});

describe('AIAdoptionSection timeline and distribution', () => {
  it('shows the latest active score across trailing gap days without zero bars', async () => {
    query.isPending = false;
    query.data = makeData();
    const { renderer, unmount } = await mount();

    expect(hosts(renderer, 'Section')).toHaveLength(1);
    const segmented = host(renderer, 'SegmentedControl');
    expect(segmented.props.semantics).toBe('tabs');
    expect(hosts(renderer, 'Card').some(node => node.props.accessibilityRole === 'image')).toBe(
      true
    );
    const figureTexts = hosts(renderer, 'Text')
      .filter(node => node.props.variant === 'figure')
      .map(node => node.props.children);
    expect(figureTexts).toEqual(['87%']);
    // Score bar, baseline plus three stacked bars for each of the five scored days.
    expect(hosts(renderer, 'Rect')).toHaveLength(2 + 1 + 5 * 3);
    expect(rectsByFill(renderer, '#2260EB')).toHaveLength(5);
    expect(hosts(renderer, 'RowFrame')).toHaveLength(4);
    unmount();
  });

  it('mirrors the stacked timeline bars in right-to-left layouts', async () => {
    query.isPending = false;
    query.data = makeData();

    const ltr = await mount();
    const ltrX = rectsByFill(ltr.renderer, '#2260EB')[0]?.props.x;
    ltr.unmount();

    layoutDirection.isRTL = true;
    const rtl = await mount();
    const rtlX = rectsByFill(rtl.renderer, '#2260EB')[0]?.props.x;
    rtl.unmount();

    const step = 100 / TIMESERIES.length;
    const barWidth = step * 0.64;
    const left = (step - barWidth) / 2;
    expect(ltrX).toBeCloseTo(left);
    expect(rtlX).toBeCloseTo(100 - left - barWidth);
  });

  it('switches to the sorted distribution and renders its histogram', async () => {
    query.isPending = false;
    query.data = makeData();
    const { renderer, unmount } = await mount();

    const segmented = host(renderer, 'SegmentedControl');
    act(() => {
      (segmented.props.onChange as (value: string) => void)('distribution');
    });

    const rows = hosts(renderer, 'RowFrame');
    expect(rows).toHaveLength(3);
    expect(rows.map(row => row.props.title)).toEqual([
      i18n.t('usage.aiAdoption.userLabel', { index: 1 }),
      i18n.t('usage.aiAdoption.userLabel', { index: 2 }),
      i18n.t('usage.aiAdoption.userLabel', { index: 3 }),
    ]);
    expect(rows.map(row => (row.props.trailing as { text: string }).text)).toEqual([
      '80%',
      '56%',
      '8%',
    ]);
    // Score bar, baseline plus one bar for each occupied bucket.
    expect(hosts(renderer, 'Rect')).toHaveLength(2 + 1 + 3);
    unmount();
  });

  it('mirrors the distribution histogram bars in right-to-left layouts', async () => {
    const ltr = await mountView('distribution');
    const ltrX = rectsByFill(ltr.renderer, '#B0483A')[0]?.props.x;
    ltr.unmount();

    layoutDirection.isRTL = true;
    const rtl = await mountView('distribution');
    const rtlX = rectsByFill(rtl.renderer, '#B0483A')[0]?.props.x;
    rtl.unmount();

    const step = 100 / 20;
    const barWidth = step * 0.72;
    const left = step + (step - barWidth) / 2;
    expect(ltrX).toBeCloseTo(left);
    expect(rtlX).toBeCloseTo(100 - left - barWidth);
  });

  it('renders the distribution empty state when there are no member scores', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(AIAdoptionView, {
        data: makeData({ userScores: [] }),
        error: null,
        isPending: false,
        isFetching: false,
        onRetry: () => undefined,
        initialView: 'distribution',
      })
    );

    expect(host(renderer, 'EmptyState').props.title).toBe(
      i18n.t('usage.aiAdoption.distributionEmptyTitle')
    );
    unmount();
  });
});
