import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ReviewComputeChoice } from '@/lib/code-reviewer-compute';

import { ComputeSelectionScreen, ComputeSelectionView } from './compute-selection-screen';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/icons', () => ({ Server: 'Server' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/invalid-route-state', () => ({ InvalidRouteState: 'InvalidRouteState' }));
vi.mock('@/components/code-reviewer/reviewer-error-screen', () => ({
  ReviewerErrorScreen: (props: Record<string, unknown>) =>
    createElement('ReviewerErrorScreen', props),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: Record<string, unknown>) => createElement('EmptyState', props),
}));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: (props: { message?: string | null }) =>
    createElement('AccessibleStatus', props),
}));
vi.mock('@/components/ui/choice-row', () => ({
  ChoiceRow: (props: Record<string, unknown>) => createElement('ChoiceRow', props),
}));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: ({ children }: { children?: ReactNode }) =>
    createElement('RadioGroup', null, children),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: ({ children }: { children?: ReactNode }) => createElement('RowGroup', null, children),
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: ({ children }: { children?: ReactNode }) =>
    createElement('TabScreenScrollView', null, children),
}));
vi.mock('@/lib/profile-agent-navigation', () => ({
  CODE_REVIEWER_HOME_PATH: '/(app)/code-reviewer',
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  isPersonal: (scope: string) => scope === 'personal',
  useReviewComputeCapabilities: () => ({}),
  useReviewConfig: () => ({}),
  useSaveReviewConfig: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@/lib/hooks/use-query-body-state', () => ({
  queryBodyFailure: () => null,
  useQueryBodyState: () => ({ retry: vi.fn() }),
}));
vi.mock('@/lib/navigation/pop-once', () => ({ usePopOnce: () => vi.fn() }));

type RowProps = {
  label?: string;
  description?: string;
  selected?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onPress?: () => void;
};

type ViewProps = Parameters<typeof ComputeSelectionView>[0];

const OFFERED_CHOICES: readonly ReviewComputeChoice[] = [
  { allocation: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
];

async function mountView(over: Partial<ViewProps> = {}) {
  const onSelect: NonNullable<ViewProps['onSelect']> =
    over.onSelect ?? vi.fn(() => Promise.resolve());
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(
      createElement(ComputeSelectionView, {
        isLoading: false,
        loadFailure: null,
        choices: [],
        savedAllocation: null,
        onSelect,
        ...over,
      })
    );
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('ComputeSelectionView did not mount');
  }
  return { renderer: ref.current, onSelect };
}

function choiceRows(renderer: TestRenderer.ReactTestRenderer): RowProps[] {
  return renderer.root.findAllByType('ChoiceRow').map(node => node.props as RowProps);
}

async function press(renderer: TestRenderer.ReactTestRenderer, label: string) {
  const row = renderer.root
    .findAllByType('ChoiceRow')
    .find(node => (node.props as RowProps).label === label);
  if (!row) {
    throw new Error(`ChoiceRow ${label} not found`);
  }
  await act(async () => {
    (row.props as RowProps).onPress?.();
    await Promise.resolve();
  });
}

describe('ComputeSelectionScreen', () => {
  it('refuses the personal scope without rendering compute choices', () => {
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(
        createElement(ComputeSelectionScreen, { scope: 'personal', platform: 'github' })
      );
    });

    expect(ref.current?.root.findAllByType('InvalidRouteState')).toHaveLength(1);
  });
});

describe('ComputeSelectionView states', () => {
  it('paints skeleton rows while loading', async () => {
    const { renderer } = await mountView({ isLoading: true });

    expect(renderer.root.findAllByType('RowSkeleton')).toHaveLength(3);
    expect(renderer.root.findAllByType('EmptyState')).toHaveLength(0);
    expect(choiceRows(renderer)).toHaveLength(0);
  });

  it('paints the empty state when no allocation is offered and nothing is saved', async () => {
    const { renderer } = await mountView();

    const empty = renderer.root.findAllByType('EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('codeReviewer.compute.emptyTitle'));
    expect(choiceRows(renderer)).toHaveLength(0);
  });

  it('paints the load failure with its retry action', async () => {
    const onRetry = vi.fn<() => void>();
    const { renderer } = await mountView({
      loadFailure: { variant: 'server', onRetry, isRetrying: false },
    });

    const error = renderer.root.findAllByType('ReviewerErrorScreen')[0];
    expect(error?.props.variant).toBe('server');
    expect(error?.props.errorTitle).toBe(i18n.t('codeReviewer.compute.loadFailed'));
    (error?.props.onRetry as (() => void) | undefined)?.();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('selects an offered allocation and sends its canonical key', async () => {
    const { renderer, onSelect } = await mountView({
      choices: OFFERED_CHOICES,
      savedAllocation: null,
    });

    const rows = choiceRows(renderer);
    expect(rows.map(row => row.label)).toEqual([
      i18n.t('codeReviewer.compute.kiloDefault'),
      'AWS EC2 · 2 vCPU · 8 GiB',
    ]);
    expect(rows[0]?.selected).toBe(true);
    expect(rows[1]?.selected).toBe(false);

    await press(renderer, 'AWS EC2 · 2 vCPU · 8 GiB');
    expect(onSelect).toHaveBeenCalledWith('aws-ec2-8g');
  });

  it('selects Kilo default by clearing the saved allocation', async () => {
    const { renderer, onSelect } = await mountView({
      choices: OFFERED_CHOICES,
      savedAllocation: 'aws-ec2-8g',
    });

    expect(choiceRows(renderer)[0]?.selected).toBe(false);
    await press(renderer, i18n.t('codeReviewer.compute.kiloDefault'));
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('keeps an unavailable saved allocation visible with its reason but not selectable', async () => {
    const { renderer, onSelect } = await mountView({
      choices: [
        {
          allocation: 'vercel-small',
          label: 'vercel-small',
          unavailableReason: { kind: 'not-offered' },
        },
      ],
      savedAllocation: 'vercel-small',
    });

    const unavailable = choiceRows(renderer).find(row => row.label === 'vercel-small');
    expect(unavailable?.selected).toBe(true);
    expect(unavailable?.disabled).toBe(true);
    expect(unavailable?.description).toBe(i18n.t('codeReviewer.compute.reasonNotOffered'));

    const statuses = renderer.root
      .findAllByType('AccessibleStatus')
      .map(node => (node.props as { message?: string | null }).message);
    expect(statuses).toContain(
      i18n.t('codeReviewer.compute.savedUnavailable', {
        reason: i18n.t('codeReviewer.compute.reasonNotOffered'),
      })
    );

    await press(renderer, 'vercel-small');
    expect(onSelect).not.toHaveBeenCalled();

    await press(renderer, i18n.t('codeReviewer.compute.kiloDefault'));
    expect(onSelect).toHaveBeenCalledWith(null);
  });
});
