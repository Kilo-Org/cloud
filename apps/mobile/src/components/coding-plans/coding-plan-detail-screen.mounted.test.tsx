/* oxlint-disable max-lines -- one mounted suite pins the detail states, quota rendering, and query gating together. */
import { type ComponentProps, createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  type CodingPlanDetailState,
  type CodingPlanUsage,
  type CodingPlanUsageState,
  deriveCodingPlanUsageState,
} from '@/lib/billing/coding-plans';
import { formatDate } from '@/lib/format';
import { numberFormat } from '@/lib/intl-cache';
import { parseTimestamp } from '@/lib/utils';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { CodingPlanDetailScreen, CodingPlanDetailView } from './coding-plan-detail-screen';
import { subscription, texts } from './coding-plans-screen.test-helpers';

const state = vi.hoisted(() => ({
  connectivity: 'online' as 'online' | 'offline' | 'unknown',
  list: vi.fn<() => Promise<unknown>>(),
  usage: vi.fn<() => Promise<unknown>>(),
  foregroundRefresh: vi.fn(),
}));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
vi.mock('@/components/ui/refresh-progress', () => ({ RefreshProgress: 'RefreshProgress' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: ({ message, tone }: { message: string | null; tone?: string }) =>
    message === null
      ? null
      : createElement('AccessibleStatus', { message, tone }, createElement('Text', null, message)),
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/icons', () => ({ Code: 'Code' }));
vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: 'min-h-[48px]' }));
vi.mock('@/components/ui/section', () => ({
  Section: ({ label, children }: { label?: string; children?: ReactNode }) =>
    createElement(
      'Section',
      { label },
      label === undefined ? null : createElement('Text', null, label),
      children
    ),
}));
vi.mock('@/components/ui/row-frame', () => ({
  RowFrame: (props: {
    children?: ReactNode;
    title?: string;
    trailing?: { kind?: string; text?: string };
  }) =>
    createElement(
      'RowFrame',
      { title: props.title },
      props.title === undefined ? null : createElement('Text', null, props.title),
      props.trailing?.kind === 'value' && props.trailing.text !== undefined
        ? createElement('Text', null, props.trailing.text)
        : null,
      props.children ?? null
    ),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codingPlans: {
      listSubscriptions: {
        queryOptions: () => ({
          queryKey: ['codingPlans', 'listSubscriptions'],
          queryFn: () => state.list(),
        }),
      },
      getUsage: {
        queryOptions: (input: { subscriptionId: string }, options?: { enabled?: boolean }) => ({
          queryKey: ['codingPlans', 'getUsage', input.subscriptionId],
          queryFn: () => state.usage(),
          enabled: options?.enabled,
        }),
      },
    },
  }),
}));
vi.mock('@/lib/hooks/use-manual-refresh', () => ({
  useManualRefresh: () => [false, vi.fn<() => void>()],
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => state.connectivity,
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: state.foregroundRefresh,
}));

const USAGE: CodingPlanUsage = {
  schemaVersion: 1,
  fetchedAt: '2026-01-10T00:00:00.000Z',
  subscription: {
    id: 'sub-active',
    planId: 'minimax-token-plan-plus',
    planName: 'Token Plan Plus',
    providerId: 'minimax',
    providerName: 'MiniMax',
    windows: [
      {
        id: 'short_term',
        remainingPercent: 80,
        resetsAt: '2026-01-15T12:00:00.000Z',
        period: { unit: 'hour', value: 5 },
      },
      {
        id: 'monthly',
        remainingPercent: 8,
        resetsAt: '2026-02-01T00:00:00.000Z',
        period: { unit: 'month', value: 1 },
      },
    ],
  },
};

type ViewProps = ComponentProps<typeof CodingPlanDetailView>;

function renderView(overrides: Partial<ViewProps> = {}) {
  const props: ViewProps = {
    state: { kind: 'loading' },
    usageState: { kind: 'unavailable' },
    errorVariant: 'neutral',
    isPermanentError: false,
    isRetrying: false,
    onRetry: vi.fn<() => void>(),
    usageErrorVariant: 'neutral',
    isUsagePermanentError: false,
    isUsageRetrying: false,
    onRetryUsage: vi.fn<() => void>(),
    refreshing: false,
    onRefresh: vi.fn<() => void>(),
    ...overrides,
  };
  return renderWithProviders(createElement(CodingPlanDetailView, props));
}

function windowLabel(unit: 'hour' | 'month', value: number): string {
  const period = numberFormat(i18n.language, {
    style: 'unit',
    unit,
    unitDisplay: 'long',
  }).format(value);
  return i18n.t('codingPlans.quotaWindow', { period });
}

function formattedReset(value: string): string {
  return formatDate(parseTimestamp(value), i18n.language, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

afterEach(() => {
  state.connectivity = 'online';
  state.list.mockReset();
  state.usage.mockReset();
  state.foregroundRefresh.mockReset();
});

describe('CodingPlanDetailView', () => {
  it('renders loading skeletons for both sections', async () => {
    const { renderer, unmount } = await renderView();

    expect(renderer.root.findAllByType('RowGroup')).toHaveLength(2);
    expect(renderer.root.findAllByType('RowSkeleton')).toHaveLength(6);
    expect(renderer.root.findAllByType('RowFrame')).toHaveLength(0);
    expect(renderer.root.findAllByType('QueryError')).toHaveLength(0);
    expect(renderer.root.findAllByType('EmptyState')).toHaveLength(0);
    unmount();
  });

  it('renders the not-found empty state without an action', async () => {
    const { renderer, unmount } = await renderView({ state: { kind: 'not-found' } });

    const empty = renderer.root.findByType('EmptyState');
    expect(empty.props.title).toBe(i18n.t('codingPlans.detailNotFoundTitle'));
    expect(empty.props.description).toBe(i18n.t('codingPlans.detailNotFoundDescription'));
    expect(empty.props.action).toBeUndefined();
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    unmount();
  });

  it('shows the connectivity-aware error with retry and omits retry when permanent', async () => {
    const onRetry = vi.fn<() => void>();
    const retryable = await renderView({
      state: { kind: 'error' },
      errorVariant: 'offline',
      onRetry,
    });
    const error = retryable.renderer.root.findByType('QueryError');
    expect(error.props.variant).toBe('offline');
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    retryable.unmount();

    const permanent = await renderView({
      state: { kind: 'error' },
      errorVariant: 'permission',
      isPermanentError: true,
    });
    expect(permanent.renderer.root.findByType('QueryError').props.onRetry).toBeUndefined();
    permanent.unmount();
  });

  it('renders subscription details, features, attention note, and quota windows', async () => {
    const active = subscription({
      status: 'past_due',
      paymentGraceExpiresAt: '2026-01-15T12:00:00.000Z',
      features: ['Feature one', 'Feature two'],
    });
    const detail: CodingPlanDetailState = {
      kind: 'ready',
      subscription: active,
      stale: false,
    };
    const usageState: CodingPlanUsageState = {
      kind: 'ready',
      windows: USAGE.subscription.windows,
      stale: false,
    };
    const { renderer, unmount } = await renderView({ state: detail, usageState });

    const rendered = texts(renderer);
    const joined = rendered.join(' ');
    expect(rendered).toContain('MiniMax');
    expect(rendered).toContain('Token Plan Plus');
    expect(rendered).toContain(i18n.t('kiloPass.statusPastDue'));
    expect(rendered).toContain(i18n.t('codingPlans.priceMonthly', { amount: '$20' }));
    const graceDate = formatDate(parseTimestamp('2026-01-15T12:00:00.000Z'), i18n.language, {
      dateStyle: 'medium',
    });
    expect(rendered).toContain(i18n.t('codingPlans.attentionPastDue', { date: graceDate }));
    expect(rendered).toContain('Feature one');
    expect(rendered).toContain('Feature two');
    expect(rendered).toContain(windowLabel('hour', 5));
    expect(rendered).toContain(windowLabel('month', 1));
    expect(rendered).toContain('80%');
    expect(rendered).toContain('8%');
    expect(rendered).toContain(i18n.t('codingPlans.quotaLow'));
    expect(rendered).toContain(
      i18n.t('codingPlans.quotaResetsAt', {
        date: formattedReset('2026-01-15T12:00:00.000Z'),
      })
    );
    const usedLabel = (percent: string) => `${i18n.t('agentChat.contextUsage.used')} ${percent}`;
    expect(rendered).toContain(usedLabel('20%'));
    expect(rendered).toContain(usedLabel('92%'));
    const progressBarNodes = renderer.root.findAll(
      node => node.props.accessibilityRole === 'progressbar'
    );
    expect(progressBarNodes.map(node => node.props.accessibilityValue)).toEqual([
      {
        min: 0,
        max: 100,
        now: 20,
        text: usedLabel('20%'),
      },
      {
        min: 0,
        max: 100,
        now: 92,
        text: usedLabel('92%'),
      },
    ]);
    const lowSegments = progressBarNodes[1]?.findAllByType('View') ?? [];
    expect(
      lowSegments.filter(
        node =>
          typeof node.props.className === 'string' &&
          node.props.className.includes('bg-destructive-solid')
      )
    ).toHaveLength(9);
    expect(
      lowSegments.filter(
        node =>
          typeof node.props.className === 'string' && node.props.className.includes('bg-muted-soft')
      )
    ).toHaveLength(1);
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    expect(joined).not.toMatch(/buy|purchase|checkout|upgrade|manage on web|external/i);
    unmount();
  });

  it('shows the calm unavailable quota state when usage cannot be queried', async () => {
    const detail: CodingPlanDetailState = {
      kind: 'ready',
      subscription: subscription({ canQueryUsage: false }),
      stale: false,
    };
    const usageState = deriveCodingPlanUsageState({
      canQueryUsage: false,
      isPending: true,
      isError: false,
      data: undefined,
    });
    const { renderer, unmount } = await renderView({ state: detail, usageState });

    expect(texts(renderer)).toContain(i18n.t('codingPlans.quotaUnavailable'));
    expect(renderer.root.findAllByType('RowSkeleton')).toHaveLength(0);
    expect(
      renderer.root.findAll(node => node.props.accessibilityRole === 'progressbar')
    ).toHaveLength(0);
    unmount();
  });

  it('keeps settled content on a stale refresh and offers Retry inline', async () => {
    const detail: CodingPlanDetailState = {
      kind: 'ready',
      subscription: subscription(),
      stale: true,
    };
    const usageState: CodingPlanUsageState = {
      kind: 'ready',
      windows: USAGE.subscription.windows,
      stale: true,
    };
    const onRetry = vi.fn<() => void>();
    const { renderer, unmount } = await renderView({
      state: detail,
      usageState,
      onRetry,
    });

    expect(texts(renderer)).toContain(i18n.t('codingPlans.staleRefresh'));
    expect(renderer.root.findAllByType('RefreshProgress')).toHaveLength(1);
    const scroll = renderer.root.findByType('TabScreenScrollView');
    const refresh = scroll.props.refreshControl as {
      type: string;
      props: { onRefresh?: () => void };
    };
    expect(refresh.type).toBe('RefreshControl');
    const retry = renderer.root.findByType('Button');
    expect(retry.props.accessibilityLabel).toBe(i18n.t('common.retry'));
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(texts(renderer)).toContain(windowLabel('hour', 5));
    unmount();
  });
});

describe('CodingPlanDetailScreen query wiring', () => {
  it('does not query usage when the owned subscription cannot query it', async () => {
    state.list.mockResolvedValueOnce([subscription({ id: 'sub-disabled', canQueryUsage: false })]);
    const view = await renderWithProviders(
      createElement(CodingPlanDetailScreen, { subscriptionId: 'sub-disabled' })
    );
    await waitFor(() => texts(view.renderer).includes(i18n.t('codingPlans.quotaUnavailable')));

    expect(state.list).toHaveBeenCalledTimes(1);
    expect(state.usage).not.toHaveBeenCalled();
    expect(state.foregroundRefresh).toHaveBeenCalledWith([[['codingPlans']]]);
    view.unmount();
  });

  it('queries usage for an eligible subscription and renders its windows', async () => {
    state.list.mockResolvedValueOnce([subscription({ id: 'sub-active', canQueryUsage: true })]);
    state.usage.mockResolvedValueOnce(USAGE);
    const view = await renderWithProviders(
      createElement(CodingPlanDetailScreen, { subscriptionId: 'sub-active' })
    );
    await waitFor(() => texts(view.renderer).includes(windowLabel('hour', 5)));

    expect(state.usage).toHaveBeenCalledTimes(1);
    expect(texts(view.renderer)).toContain('80%');
    view.unmount();
  });
});
