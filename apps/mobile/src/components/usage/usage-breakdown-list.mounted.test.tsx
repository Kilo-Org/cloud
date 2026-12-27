import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { UsageBreakdownList } from './usage-breakdown-list';

const fontScale = vi.hoisted(() => ({ large: false }));

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ Rows3: 'Rows3' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/lib/font-scale/system-font-scale-context', () => ({
  useIsLargeFontScale: () => fontScale.large,
}));
vi.mock('@/lib/format', () => ({ formatPercent: (value: number) => `${value}%` }));
vi.mock('./usage-format', () => ({
  formatUsageCost: (value: number) => `$${value}`,
  humanizeDimension: (value: string) => value,
}));

const ENTRIES = [
  { key: 'handbook', label: 'handbook', value: 5_000_000, percentage: 50 },
  { key: 'docs', label: 'docs', value: 5_000_000, percentage: 50 },
];

afterEach(() => {
  fontScale.large = false;
});

describe('UsageBreakdownList states', () => {
  it('renders the ranked rows when populated', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageBreakdownList, {
        title: 'Top projects',
        entries: ENTRIES,
        labelLines: 2,
      })
    );

    expect(renderer.root.findByType('Section').props.label).toBe('Top projects');
    const rows = renderer.root.findAllByType('KvRow');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.props.labelClassName).toBe('text-foreground');
    expect(rows[0]?.props.labelNumberOfLines).toBe(2);
    expect(renderer.root.findAllByType('RowSkeleton')).toHaveLength(0);
    expect(renderer.root.findAllByType('EmptyState')).toHaveLength(0);
    unmount();
  });

  it('reserves skeleton rows while loading', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageBreakdownList, {
        title: 'Top projects',
        entries: [],
        isLoading: true,
        emptyTitle: 'No project usage',
      })
    );

    expect(renderer.root.findByType('Section').props.label).toBe('Top projects');
    const skeletons = renderer.root.findAllByType('RowSkeleton');
    expect(skeletons).toHaveLength(3);
    expect(skeletons.every(skeleton => skeleton.props.trailingValue === true)).toBe(true);
    expect(skeletons.every(skeleton => skeleton.props.stack === false)).toBe(true);
    expect(renderer.root.findAllByType('KvRow')).toHaveLength(0);
    expect(renderer.root.findAllByType('EmptyState')).toHaveLength(0);
    unmount();
  });

  it('stacks skeleton rows at a large font scale', async () => {
    fontScale.large = true;
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageBreakdownList, {
        title: 'Top projects',
        entries: [],
        isLoading: true,
      })
    );

    const skeletons = renderer.root.findAllByType('RowSkeleton');
    expect(skeletons).toHaveLength(3);
    expect(skeletons.every(skeleton => skeleton.props.stack === true)).toBe(true);
    expect(skeletons.every(skeleton => skeleton.props.trailingValue === true)).toBe(true);
    unmount();
  });

  it('renders the empty state only when a title is supplied', async () => {
    const withTitle = await renderWithProviders(
      createElement(UsageBreakdownList, {
        title: 'Top projects',
        entries: [],
        emptyTitle: 'No project usage',
      })
    );
    const emptyState = withTitle.renderer.root.findByType('EmptyState');
    expect(emptyState.props.title).toBe('No project usage');
    expect(emptyState.props.align).toBe('center');
    expect(emptyState.props.placement).toBe('static');
    expect(withTitle.renderer.root.findAllByType('KvRow')).toHaveLength(0);
    withTitle.unmount();

    const withoutTitle = await renderWithProviders(
      createElement(UsageBreakdownList, { title: 'Top projects', entries: [] })
    );
    expect(withoutTitle.renderer.toJSON()).toBeNull();
    withoutTitle.unmount();
  });

  it('renders a retryable error with its retry callback', async () => {
    const onRetry = vi.fn<() => void>();
    const error = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'unavailable' } };
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageBreakdownList, {
        title: 'Top projects',
        entries: [],
        error,
        onRetry,
        isRetrying: true,
        emptyTitle: 'No project usage',
      })
    );

    const queryError = renderer.root.findByType('QueryError');
    expect(queryError.props.variant).toBe('server');
    expect(queryError.props.isRetrying).toBe(true);
    act(() => {
      (queryError.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('does not offer retry for a terminal error', async () => {
    const onRetry = vi.fn<() => void>();
    const { renderer, unmount } = await renderWithProviders(
      createElement(UsageBreakdownList, {
        title: 'Top projects',
        entries: [],
        error: { data: { code: 'FORBIDDEN', message: 'denied' } },
        onRetry,
      })
    );

    const queryError = renderer.root.findByType('QueryError');
    expect(queryError.props.variant).toBe('permission');
    expect(queryError.props.onRetry).toBeUndefined();
    unmount();
  });
});
