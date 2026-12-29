import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type UsageBenchmarkCharges } from '@/lib/hooks/use-usage-analytics';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { BenchmarkChargesSection } from './benchmark-charges-section';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/icons', () => ({ Gauge: 'Gauge' }));
vi.mock('@/lib/format', () => ({ formatNumber: String }));
vi.mock('./usage-format', () => ({
  formatBenchmarkCost: (value: number) => `$${(value / 1_000_000).toFixed(2)}`,
}));

const ROUTER_ID = '00000000-0000-4000-8000-000000000001';

function charges(overrides: Partial<UsageBenchmarkCharges> = {}): UsageBenchmarkCharges {
  return {
    status: 'ok',
    totalCostMicrodollars: 1_240_000,
    totalRequestCount: 28,
    hasMorePools: true,
    pools: [
      {
        projectId: `Auto-routing benchmarks / user/faq-bot/${ROUTER_ID}`,
        poolSlug: 'faq-bot',
        routerId: ROUTER_ID,
        poolScope: 'user',
        costMicrodollars: 1_240_000,
        requestCount: 25,
        models: [{ model: 'acme/model-a', costMicrodollars: 1_000_000, requestCount: 1 }],
        otherModelsCostMicrodollars: 240_000,
        otherModelsRequestCount: 2,
      },
    ],
    ...overrides,
  };
}

type RowFrameProps = {
  title: string;
  leading?: unknown;
  titleBadge?: unknown;
  titleClassName?: string;
  subtitle: { text: string; className?: string };
  trailing: { text: string; face?: string; className?: string };
};

function nodes(
  renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer'],
  type: string
) {
  return renderer.root.findAll(node => Object.is(node.type, type));
}

describe('BenchmarkChargesSection states', () => {
  it('lists pool, model and other-model rows with pluralized requests and isolated costs', async () => {
    const ui = await renderWithProviders(
      createElement(BenchmarkChargesSection, {
        data: charges(),
        error: null,
        loading: false,
        isRetrying: false,
        onRetry: () => undefined,
      })
    );

    expect(nodes(ui.renderer, 'Section')[0]?.props.label).toBe(
      i18n.t('usage.benchmarkCharges.title')
    );
    const frames = nodes(ui.renderer, 'RowFrame').map(node => node.props as RowFrameProps);
    expect(frames.map(frame => frame.title)).toEqual([
      'faq-bot',
      'acme/model-a',
      i18n.t('usage.benchmarkCharges.otherModels'),
    ]);
    expect(frames.map(frame => frame.subtitle.text)).toEqual([
      i18n.t('usage.benchmarkCharges.requests', { count: 25, displayCount: '25' }),
      i18n.t('usage.benchmarkCharges.requests', { count: 1, displayCount: '1' }),
      i18n.t('usage.benchmarkCharges.requests', { count: 2, displayCount: '2' }),
    ]);
    expect(frames.map(frame => frame.trailing.text)).toEqual([
      '\u2066$1.24\u2069',
      '\u2066$1.00\u2069',
      '\u2066$0.24\u2069',
    ]);
    expect(frames[0]?.leading).toBeUndefined();
    expect(frames[0]?.trailing.className).toContain('font-semibold');
    expect(frames[1]?.leading).toBeDefined();
    expect(frames[2]?.leading).toBeDefined();
    expect(frames[1]?.trailing.className).toBeUndefined();
    const texts = nodes(ui.renderer, 'Text').map(node => node.props.children);
    expect(texts).toContain(i18n.t('usage.benchmarkCharges.truncated'));
    expect(nodes(ui.renderer, 'EmptyState')).toHaveLength(0);
    expect(nodes(ui.renderer, 'QueryError')).toHaveLength(0);
    ui.unmount();
  });

  it('hides the truncation notice when every pool is listed', async () => {
    const ui = await renderWithProviders(
      createElement(BenchmarkChargesSection, {
        data: charges({ hasMorePools: false }),
        error: null,
      })
    );
    const texts = nodes(ui.renderer, 'Text').map(node => node.props.children);
    expect(texts).not.toContain(i18n.t('usage.benchmarkCharges.truncated'));
    ui.unmount();
  });

  it('reserves row skeletons while loading', async () => {
    const ui = await renderWithProviders(
      createElement(BenchmarkChargesSection, {
        data: undefined,
        error: null,
        loading: true,
      })
    );
    const skeletons = nodes(ui.renderer, 'RowSkeleton');
    expect(skeletons).toHaveLength(5);
    expect(skeletons.every(node => node.props.shortSubtitle === true)).toBe(true);
    expect(skeletons.every(node => node.props.trailingValue === true)).toBe(true);
    expect(nodes(ui.renderer, 'RowFrame')).toHaveLength(0);
    expect(nodes(ui.renderer, 'EmptyState')).toHaveLength(0);
    expect(nodes(ui.renderer, 'QueryError')).toHaveLength(0);
    ui.unmount();
  });

  it('shows the empty state for a period without benchmark charges', async () => {
    const ui = await renderWithProviders(
      createElement(BenchmarkChargesSection, {
        data: {
          status: 'empty',
          totalCostMicrodollars: 0,
          totalRequestCount: 0,
          hasMorePools: false,
          pools: [],
        },
        error: null,
      })
    );
    const empty = nodes(ui.renderer, 'EmptyState');
    expect(empty).toHaveLength(1);
    expect(empty[0]?.props.title).toBe(i18n.t('usage.benchmarkCharges.emptyTitle'));
    expect(empty[0]?.props.description).toBe(i18n.t('usage.benchmarkCharges.emptyDescription'));
    expect(nodes(ui.renderer, 'RowFrame')).toHaveLength(0);
    expect(nodes(ui.renderer, 'RowSkeleton')).toHaveLength(0);
    ui.unmount();
  });

  it('offers retry only on a retryable failure', async () => {
    const onRetry = vi.fn<() => void>();
    const ui = await renderWithProviders(
      createElement(BenchmarkChargesSection, {
        data: undefined,
        error: { data: { code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' } },
        onRetry,
      })
    );
    const error = nodes(ui.renderer, 'QueryError')[0];
    expect(error?.props.variant).toBe('server');
    const retry = error?.props.onRetry as (() => void) | undefined;
    expect(typeof retry).toBe('function');
    act(() => {
      retry?.();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(nodes(ui.renderer, 'RowSkeleton')).toHaveLength(0);
    ui.unmount();

    const terminal = await renderWithProviders(
      createElement(BenchmarkChargesSection, {
        data: undefined,
        error: { data: { code: 'FORBIDDEN', message: 'denied' } },
        onRetry,
      })
    );
    const terminalError = nodes(terminal.renderer, 'QueryError')[0];
    expect(terminalError?.props.variant).toBe('permission');
    expect(terminalError?.props.onRetry).toBeUndefined();
    terminal.unmount();
  });
});
