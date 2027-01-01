import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ComputeCharges, type ComputeChargesGroupBy } from '@/lib/hooks/use-compute-charges';
import { act } from '@/test/renderer';

import { ComputeChargesSection } from './compute-charges-section';
import {
  ALL_ORGS,
  buttonsWithTestId,
  charges,
  findAll,
  first,
  firstRowFrame,
  type HookArgs,
  MEMBERSHIP_SCOPE,
  mount,
  ORG,
  PERSONAL,
  press,
  type RowFrameProps,
} from './compute-charges-section.test-helpers';

const hook = vi.hoisted(() => ({
  result: {
    data: undefined as ComputeCharges | undefined,
    error: null as unknown,
    isFetching: false,
    refetch: vi.fn(),
  },
  calls: [] as HookArgs[],
}));
const fontScale = vi.hoisted(() => ({ value: 1 }));
const formatCalls = vi.hoisted(() => ({
  calendarDate: 0,
  duration: 0,
  hourlyRate: 0,
  amount: 0,
}));
const flashList = vi.hoisted(() => ({
  windowSize: undefined as number | undefined,
  scrollToOffset: vi.fn(),
}));

type FlashListStubProps = {
  data?: unknown[];
  renderItem?: (info: { item: unknown; index: number }) => ReactNode;
  keyExtractor?: (item: unknown, index: number) => string;
};

type LayoutEvent = { nativeEvent: { layout: { height: number } } };

vi.mock('@shopify/flash-list', async () => {
  const React = await import('react');
  return {
    FlashList: React.forwardRef<unknown, FlashListStubProps>(function FlashListStub(props, ref) {
      React.useImperativeHandle(ref, () => ({ scrollToOffset: flashList.scrollToOffset }), []);
      const data = props.data ?? [];
      const count =
        flashList.windowSize === undefined
          ? data.length
          : Math.min(flashList.windowSize, data.length);
      const cells: ReactNode[] = [];
      for (let index = 0; index < count; index += 1) {
        const item = data[index];
        const key = props.keyExtractor ? props.keyExtractor(item, index) : String(index);
        const child = props.renderItem ? props.renderItem({ item, index }) : null;
        cells.push(React.createElement(React.Fragment, { key }, child));
      }
      return React.createElement('FlashList', props, ...cells);
    }),
  };
});
vi.mock('@/lib/font-scale/system-font-scale-context', () => ({
  useLiveFontScale: () => fontScale.value,
}));

vi.mock('@/lib/hooks/use-compute-charges', () => ({
  useComputeCharges: (args: HookArgs) => {
    hook.calls.push(args);
    return hook.result;
  },
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: 'RowGroup',
  RowGroupItem: 'RowGroupItem',
  rowGroupPosition: ({ first: isFirst, last }: { first: boolean; last: boolean }) => {
    if (isFirst && last) {
      return 'only';
    }
    if (isFirst) {
      return 'first';
    }
    return last ? 'last' : 'middle';
  },
}));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ Cpu: 'Cpu' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => {
    formatCalls.calendarDate += 1;
    return `date:${value}`;
  },
  formatDurationIncludingZero: (value: number) => {
    formatCalls.duration += 1;
    return `${value}s`;
  },
}));
vi.mock('./usage-format', () => ({
  formatComputeAmount: (value: number) => {
    formatCalls.amount += 1;
    return `$${(value / 1_000_000).toFixed(6)}`;
  },
  formatComputeHourlyRate: (value: number) => {
    formatCalls.hourlyRate += 1;
    return `rate:${value}`;
  },
}));

function lastCall(): HookArgs {
  const call = hook.calls.at(-1);
  if (call === undefined) {
    throw new Error('useComputeCharges was not called');
  }
  return call;
}

function selectGroupBy(renderer: Parameters<typeof first>[0], value: ComputeChargesGroupBy): void {
  const group = first(renderer, 'SegmentedControl');
  act(() => {
    (group.props.onChange as (value: ComputeChargesGroupBy) => void)(value);
  });
}

function flashListNode(renderer: Parameters<typeof first>[0]) {
  return first(renderer, 'FlashList');
}

function rowGroupItems(renderer: Parameters<typeof first>[0]) {
  return findAll(renderer, 'RowGroupItem');
}

function rowsPage(count: number): ComputeCharges {
  const base = charges().rows[0];
  if (base === undefined) {
    throw new Error('Expected a fixture compute charge row');
  }
  return charges({
    rows: Array.from({ length: count }, (_, index) => ({
      ...base,
      day: `2026-12-${String((index % 28) + 1).padStart(2, '0')}`,
      skuId: `sku-${index}`,
      sessionId: `workspace_session_${index}`,
    })),
  });
}

beforeEach(() => {
  hook.calls = [];
  hook.result = {
    data: undefined,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  };
  fontScale.value = 1;
  flashList.windowSize = undefined;
  flashList.scrollToOffset.mockClear();
  formatCalls.calendarDate = 0;
  formatCalls.duration = 0;
  formatCalls.hourlyRate = 0;
  formatCalls.amount = 0;
});

describe('ComputeChargesSection states', () => {
  it('renders the select-one-organization notice without reading compute charges for all organizations', async () => {
    const ui = await mount(ALL_ORGS, '30d');

    expect(hook.calls).toHaveLength(0);
    expect(findAll(ui.renderer, 'Card')).toHaveLength(1);
    const texts = findAll(ui.renderer, 'Text').map(node => node.props.children);
    expect(texts).toContain(i18n.t('usage.compute.selectOneOrg'));
    expect(findAll(ui.renderer, 'RowSkeleton')).toHaveLength(0);
    expect(findAll(ui.renderer, 'RowGroup')).toHaveLength(0);
    ui.unmount();
  });

  it('reads the selected organization for a personal-context membership', async () => {
    hook.result.data = charges();
    const ui = await mount(MEMBERSHIP_SCOPE, '30d');

    expect(lastCall().scope).toEqual(MEMBERSHIP_SCOPE);
    expect(firstRowFrame(ui.renderer).secondSubtitle).toEqual({
      text: 'Ada Lovelace',
      face: 'default',
    });
    const texts = findAll(ui.renderer, 'Text').map(node => node.props.children);
    expect(texts).toContain(
      i18n.t('usage.compute.payerNotice', { payer: i18n.t('common.organization') })
    );
    ui.unmount();
  });

  it('shows member attribution for a personal-context membership across groupings and fallbacks', async () => {
    hook.result.data = charges();
    const ui = await mount(MEMBERSHIP_SCOPE, '30d');

    expect(firstRowFrame(ui.renderer).secondSubtitle).toEqual({
      text: 'Ada Lovelace',
      face: 'default',
    });
    selectGroupBy(ui.renderer, 'session');
    expect(firstRowFrame(ui.renderer).secondSubtitle).toEqual({
      text: 'workspace_session_1 · Ada Lovelace',
      face: 'mono',
    });
    ui.unmount();

    const baseRow = charges().rows[0];
    if (baseRow === undefined) {
      throw new Error('Expected a fixture compute charge row');
    }
    hook.result.data = charges({
      rows: [
        { ...baseRow, memberName: null, memberId: 'user-2' },
        { ...baseRow, memberName: null, memberId: null },
      ],
    });
    const fallbackUi = await mount(MEMBERSHIP_SCOPE, '30d');
    const rows = findAll(fallbackUi.renderer, 'RowFrame').map(node => node.props as RowFrameProps);
    expect(rows.map(row => row.secondSubtitle)).toEqual([
      { text: 'user-2', face: 'default' },
      { text: i18n.t('usage.compute.unassignedMember'), face: 'default' },
    ]);
    fallbackUi.unmount();
  });

  it('omits member context for a pure personal scope in day grouping', async () => {
    hook.result.data = charges();
    const ui = await mount(PERSONAL, '30d');

    expect(firstRowFrame(ui.renderer).secondSubtitle).toBeUndefined();
    ui.unmount();
  });

  it('reserves skeleton lines matching member attribution for pending reads', async () => {
    const personalUi = await mount(PERSONAL, '30d');
    expect(findAll(personalUi.renderer, 'RowSkeleton').map(node => node.props.lines)).toEqual([
      2, 2, 2, 2, 2,
    ]);
    personalUi.unmount();

    const membershipUi = await mount(MEMBERSHIP_SCOPE, '30d');
    expect(findAll(membershipUi.renderer, 'RowSkeleton').map(node => node.props.lines)).toEqual([
      3, 3, 3, 3, 3,
    ]);
    membershipUi.unmount();
  });

  it('shows row skeletons while the first read is pending', async () => {
    const ui = await mount(PERSONAL, '30d');

    expect(findAll(ui.renderer, 'RowSkeleton')).toHaveLength(5);
    expect(findAll(ui.renderer, 'EmptyState')).toHaveLength(0);
    expect(findAll(ui.renderer, 'QueryError')).toHaveLength(0);
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-previous')).toHaveLength(0);
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-next')).toHaveLength(0);
    ui.unmount();
  });

  it('shows the empty state when the read has no rows', async () => {
    hook.result.data = charges({ rows: [] });
    const ui = await mount(PERSONAL, '30d');

    const empty = findAll(ui.renderer, 'EmptyState');
    expect(empty).toHaveLength(1);
    expect(empty[0]?.props.title).toBe(i18n.t('usage.compute.emptyTitle'));
    expect(findAll(ui.renderer, 'RowSkeleton')).toHaveLength(0);
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-previous')).toHaveLength(0);
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-next')).toHaveLength(0);
    ui.unmount();
  });

  it('offers a retry on a retryable failure', async () => {
    hook.result.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const ui = await mount(PERSONAL, '30d');

    expect(findAll(ui.renderer, 'QueryError')).toHaveLength(1);
    const error = first(ui.renderer, 'QueryError');
    expect(error.props.variant).toBe('server');
    expect(typeof error.props.onRetry).toBe('function');
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-previous')).toHaveLength(0);
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-next')).toHaveLength(0);
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(hook.result.refetch).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('keeps loaded rows and pagination when a background refetch fails', async () => {
    hook.result.data = charges();
    hook.result.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const ui = await mount(PERSONAL, '30d');

    expect(findAll(ui.renderer, 'QueryError')).toHaveLength(0);
    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(1);
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-next')).toHaveLength(1);
    ui.unmount();
  });

  it('replaces loaded rows when a refetch ends in a terminal error', async () => {
    hook.result.data = charges({ truncated: true });
    hook.result.error = { data: { code: 'NOT_FOUND' } };
    const ui = await mount(PERSONAL, '30d');

    expect(findAll(ui.renderer, 'QueryError')).toHaveLength(1);
    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(0);
    expect(
      findAll(ui.renderer, 'Text').filter(
        node => node.props.children === i18n.t('usage.compute.truncated')
      )
    ).toHaveLength(0);
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-next')).toHaveLength(0);
    ui.unmount();
  });

  it('shows a terminal refusal without retry', async () => {
    hook.result.error = { data: { code: 'FORBIDDEN' } };
    const ui = await mount(PERSONAL, '30d');

    const error = findAll(ui.renderer, 'QueryError');
    expect(error).toHaveLength(1);
    expect(error[0]?.props.variant).toBe('permission');
    expect(error[0]?.props.onRetry).toBeUndefined();
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-previous')).toHaveLength(0);
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-next')).toHaveLength(0);
    ui.unmount();
  });

  it('lists rows with duration, rate and amount and shows the truncation notice', async () => {
    hook.result.data = charges({ truncated: true });
    const ui = await mount(PERSONAL, '30d');

    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(1);
    const row = firstRowFrame(ui.renderer);
    expect(row.title).toBe('Medium sandbox');
    expect(row.subtitle.text).toContain('date:2026-12-18');
    expect(row.subtitle.text).toContain('3600s');
    expect(row.subtitle.text).toContain(i18n.t('cloudAgent.compute.perHour', { rate: 'rate:0.2' }));
    expect(row.trailing.text).toBe('$7.200000');
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-previous')).toHaveLength(1);
    expect(buttonsWithTestId(ui.renderer, 'compute-charges-next')).toHaveLength(1);

    const texts = findAll(ui.renderer, 'Text').map(node => node.props.children);
    expect(texts).toContain(
      i18n.t('usage.compute.payerNotice', {
        payer: i18n.t('usage.compute.payerPersonal'),
      })
    );
    expect(texts).toContain(i18n.t('usage.compute.truncated'));
    ui.unmount();
  });

  it('shows session and member context in an organization session grouping', async () => {
    hook.result.data = charges();
    const ui = await mount(ORG, '30d');

    selectGroupBy(ui.renderer, 'session');

    const row = firstRowFrame(ui.renderer);
    expect(row.secondSubtitle).toEqual({
      text: 'workspace_session_1 · Ada Lovelace',
      face: 'mono',
    });
    const texts = findAll(ui.renderer, 'Text').map(node => node.props.children);
    expect(texts).toContain(
      i18n.t('usage.compute.payerNotice', { payer: i18n.t('common.organization') })
    );
    ui.unmount();
  });
});

describe('ComputeChargesSection pagination', () => {
  it('resets the page when range, grouping or scope changes', async () => {
    hook.result.data = charges({ hasMore: true });
    const ui = await mount(PERSONAL, '30d');
    expect(lastCall()).toMatchObject({ range: '30d', groupBy: 'day', page: 0 });

    press(ui.renderer, 'compute-charges-next');
    expect(lastCall().page).toBe(1);

    act(() => {
      ui.renderer.update(createElement(ComputeChargesSection, { scope: PERSONAL, range: '90d' }));
    });
    expect(lastCall()).toMatchObject({ range: '90d', groupBy: 'day', page: 0 });

    press(ui.renderer, 'compute-charges-next');
    expect(lastCall().page).toBe(1);
    selectGroupBy(ui.renderer, 'session');
    expect(lastCall()).toMatchObject({ range: '90d', groupBy: 'session', page: 0 });

    press(ui.renderer, 'compute-charges-next');
    expect(lastCall().page).toBe(1);
    act(() => {
      ui.renderer.update(createElement(ComputeChargesSection, { scope: ORG, range: '90d' }));
    });
    expect(lastCall()).toMatchObject({ scope: ORG, page: 0 });
    ui.unmount();
  });
});

describe('ComputeChargesSection virtualization', () => {
  it('renders a 100-row page through FlashList with grouped positions and a capped viewport', async () => {
    hook.result.data = rowsPage(100);
    const ui = await mount(PERSONAL, '30d');

    const list = flashListNode(ui.renderer);
    expect(list.props.nestedScrollEnabled).toBe(true);
    expect(list.props.maintainVisibleContentPosition).toEqual({ disabled: true });
    expect(list.props.style).toEqual({ flex: 0, height: 420 });
    const items = rowGroupItems(ui.renderer);
    expect(items).toHaveLength(100);
    expect(items[0]?.props.position).toBe('first');
    expect(items[1]?.props.position).toBe('middle');
    expect(items[99]?.props.position).toBe('last');
    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(100);
    ui.unmount();

    hook.result.data = charges();
    const single = await mount(PERSONAL, '30d');
    expect(rowGroupItems(single.renderer)[0]?.props.position).toBe('only');
    single.unmount();
  });

  it('mounts and formats only the viewport rows a windowed FlashList renders', async () => {
    hook.result.data = rowsPage(100);
    flashList.windowSize = 8;
    const ui = await mount(ORG, '30d');

    expect(flashListNode(ui.renderer)).toBeDefined();
    expect(findAll(ui.renderer, 'RowFrame')).toHaveLength(8);
    expect(formatCalls.calendarDate).toBe(8);
    expect(formatCalls.duration).toBe(8);
    expect(formatCalls.hourlyRate).toBe(8);
    expect(formatCalls.amount).toBe(8);
    ui.unmount();
  });

  it('sizes the viewport from row lines and font scale, and measures only short lists', async () => {
    hook.result.data = charges();
    const twoLine = await mount(PERSONAL, '30d');
    expect(flashListNode(twoLine.renderer).props.style).toEqual({ flex: 0, height: 54.25 });
    twoLine.unmount();

    const threeLine = await mount(ORG, '30d');
    expect(flashListNode(threeLine.renderer).props.style).toEqual({ flex: 0, height: 70 });
    threeLine.unmount();

    fontScale.value = 2;
    const scaled = await mount(PERSONAL, '30d');
    expect(flashListNode(scaled.renderer).props.style).toEqual({ flex: 0, height: 85.75 });
    scaled.unmount();

    fontScale.value = 1;
    const shortList = await mount(PERSONAL, '30d');
    const item = rowGroupItems(shortList.renderer)[0];
    const onLayout = item?.props.onLayout as ((event: LayoutEvent) => void) | undefined;
    expect(typeof onLayout).toBe('function');
    act(() => {
      onLayout?.({ nativeEvent: { layout: { height: 90 } } });
    });
    expect(flashListNode(shortList.renderer).props.style).toEqual({ flex: 0, height: 90 });
    shortList.unmount();

    hook.result.data = rowsPage(100);
    const capped = await mount(PERSONAL, '30d');
    expect(rowGroupItems(capped.renderer)[0]?.props.onLayout).toBeUndefined();
    expect(flashListNode(capped.renderer).props.style).toEqual({ flex: 0, height: 420 });
    capped.unmount();
  });

  it('resets scroll to the top on range, grouping, scope, and page changes', async () => {
    hook.result.data = charges({ hasMore: true });
    const ui = await mount(PERSONAL, '30d');
    expect(flashList.scrollToOffset).toHaveBeenCalledTimes(1);
    expect(flashList.scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false });

    act(() => {
      ui.renderer.update(createElement(ComputeChargesSection, { scope: PERSONAL, range: '90d' }));
    });
    expect(flashList.scrollToOffset).toHaveBeenCalledTimes(2);

    selectGroupBy(ui.renderer, 'session');
    expect(flashList.scrollToOffset).toHaveBeenCalledTimes(3);

    press(ui.renderer, 'compute-charges-next');
    expect(flashList.scrollToOffset).toHaveBeenCalledTimes(4);

    act(() => {
      ui.renderer.update(createElement(ComputeChargesSection, { scope: ORG, range: '90d' }));
    });
    expect(flashList.scrollToOffset).toHaveBeenCalledTimes(5);
    expect(flashList.scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false });
    ui.unmount();
  });

  it('handles stale undefined items in renderItem and keyExtractor', async () => {
    hook.result.data = charges();
    const ui = await mount(PERSONAL, '30d');
    const list = flashListNode(ui.renderer);
    const props = list.props as FlashListStubProps;

    expect(props.renderItem?.({ item: undefined, index: 0 })).toBeNull();
    expect(props.keyExtractor?.(undefined, 3)).toBe('3');
    expect(typeof props.keyExtractor?.(charges().rows[0], 0)).toBe('string');
    ui.unmount();
  });
});
