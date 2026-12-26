import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ComputeCharges, type ComputeChargesGroupBy } from '@/lib/hooks/use-compute-charges';
import { type UsageScope } from '@/lib/hooks/use-usage-analytics';
import { type UsageRange } from '@/lib/hooks/usage-window';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { ComputeChargesSection } from './compute-charges-section';

type HookArgs = {
  scope: UsageScope;
  range: UsageRange;
  groupBy: ComputeChargesGroupBy;
  page: number;
};

const hook = vi.hoisted(() => ({
  result: {
    data: undefined as ComputeCharges | undefined,
    error: null as unknown,
    isFetching: false,
    refetch: vi.fn(),
  },
  calls: [] as HookArgs[],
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
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({ Cpu: 'Cpu' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/lib/format', () => ({
  formatCalendarDate: (value: string) => `date:${value}`,
  formatDurationIncludingZero: (value: number) => `${value}s`,
}));
vi.mock('./usage-format', () => ({
  formatComputeAmount: (value: number) => `$${(value / 1_000_000).toFixed(6)}`,
  formatComputeHourlyRate: (value: number) => `rate:${value}`,
}));

const PERSONAL: UsageScope = { kind: 'personal' };
const ORG: UsageScope = { kind: 'organization', organizationId: 'org-1', orgWide: true };
const ALL_ORGS: UsageScope = {
  kind: 'all-organizations',
  organizationIds: ['org-1', 'org-child-1'],
};

function charges(overrides: Partial<ComputeCharges> = {}): ComputeCharges {
  return {
    rows: [
      {
        day: '2026-12-18',
        sessionId: 'workspace_session_1',
        memberId: 'user-1',
        memberName: 'Ada Lovelace',
        skuId: 'sku-1',
        skuName: 'Medium sandbox',
        rateCentsPerSecond: 0.2,
        seconds: 3600,
        amountMicrodollars: 7_200_000,
      },
    ],
    hasMore: true,
    truncated: false,
    payer: { type: 'user', id: 'user-1' },
    ...overrides,
  };
}

async function mount(scope: UsageScope, range: UsageRange) {
  const ui = await renderWithProviders(createElement(ComputeChargesSection, { scope, range }));
  return ui;
}

function findAll(renderer: ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => Object.is(node.type, type));
}

function first(renderer: ReactTestRenderer, type: string) {
  const node = findAll(renderer, type)[0];
  if (node === undefined) {
    throw new Error(`Expected a ${type} node`);
  }
  return node;
}

type RowFrameProps = {
  title: string;
  subtitle: { text: string };
  secondSubtitle?: { text: string; face: string };
  trailing: { text: string };
};

function firstRowFrame(renderer: ReactTestRenderer): RowFrameProps {
  const node = findAll(renderer, 'RowFrame')[0];
  if (node === undefined) {
    throw new Error('Expected a RowFrame node');
  }
  return node.props as RowFrameProps;
}

function lastCall(): HookArgs {
  const call = hook.calls.at(-1);
  if (call === undefined) {
    throw new Error('useComputeCharges was not called');
  }
  return call;
}

function buttonsWithTestId(renderer: ReactTestRenderer, testID: string) {
  return findAll(renderer, 'Button').filter(node => node.props.testID === testID);
}

function press(renderer: ReactTestRenderer, testID: string): void {
  const button = renderer.root.find(
    node => Object.is(node.type, 'Button') && node.props.testID === testID
  );
  act(() => {
    (button.props.onPress as () => void)();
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
    const scope: UsageScope = {
      kind: 'personal',
      includeOrgs: true,
      organizationId: 'org-2',
    };
    hook.result.data = charges();
    const ui = await mount(scope, '30d');

    expect(lastCall().scope).toEqual(scope);
    const texts = findAll(ui.renderer, 'Text').map(node => node.props.children);
    expect(texts).toContain(
      i18n.t('usage.compute.payerNotice', { payer: i18n.t('common.organization') })
    );
    ui.unmount();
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

    const group = first(ui.renderer, 'SegmentedControl');
    act(() => {
      (group.props.onChange as (value: ComputeChargesGroupBy) => void)('session');
    });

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
    const group = first(ui.renderer, 'SegmentedControl');
    act(() => {
      (group.props.onChange as (value: ComputeChargesGroupBy) => void)('session');
    });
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
