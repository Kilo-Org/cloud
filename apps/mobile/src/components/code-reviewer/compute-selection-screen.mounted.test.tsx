import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ReviewConfigData } from '@/lib/code-reviewer-config';
import {
  type ReviewComputeCapabilities,
  type ReviewComputeChoice,
} from '@/lib/code-reviewer-compute';
import { type QueryBodyState } from '@/lib/hooks/use-query-body-state';

import { ComputeSelectionScreen, ComputeSelectionView } from './compute-selection-screen';

type HookState = {
  config: { data: ReviewConfigData | undefined; isFetching: boolean };
  capabilities: { data: ReviewComputeCapabilities | undefined; isFetching: boolean };
  configBody: QueryBodyState;
  capabilitiesBody: QueryBodyState;
  save: ReturnType<typeof vi.fn>;
  popOnce: ReturnType<typeof vi.fn>;
};

const hookState = vi.hoisted((): HookState => ({
  config: { data: undefined, isFetching: false },
  capabilities: { data: undefined, isFetching: false },
  configBody: { body: { status: 'ready' }, exhausted: false, retry: vi.fn<() => void>() },
  capabilitiesBody: { body: { status: 'ready' }, exhausted: false, retry: vi.fn<() => void>() },
  save: vi.fn(),
  popOnce: vi.fn(),
}));
function pass(name: string) {
  return (props: Record<string, unknown>) => createElement(name, props);
}
function wrap(name: string) {
  return ({ children }: { children?: ReactNode }) => createElement(name, null, children);
}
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
  AccessibleStatus: pass('AccessibleStatus'),
}));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: pass('ChoiceRow') }));
vi.mock('@/components/ui/radio-group', () => ({ RadioGroup: wrap('RadioGroup') }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: wrap('RowGroup') }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: wrap('TabScreenScrollView') }));
vi.mock('@/lib/profile-agent-navigation', () => ({
  CODE_REVIEWER_HOME_PATH: '/(app)/code-reviewer',
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  isPersonal: (scope: string) => scope === 'personal',
  useReviewComputeCapabilities: () => hookState.capabilities,
  useReviewConfig: () => hookState.config,
  useSaveReviewConfig: () => ({ mutateAsync: hookState.save }),
}));
vi.mock('@/lib/hooks/use-query-body-state', () => ({
  queryBodyFailure: (state: QueryBodyState, isRetrying: boolean) => {
    if (state.body.status === 'error') {
      return { variant: state.body.variant, onRetry: state.body.refetch, isRetrying };
    }
    if (state.exhausted) {
      return { variant: 'server', onRetry: state.retry, isRetrying };
    }
    return null;
  },
  useQueryBodyState: (read: unknown) =>
    read === hookState.config ? hookState.configBody : hookState.capabilitiesBody,
}));
vi.mock('@/lib/navigation/pop-once', () => ({ usePopOnce: () => hookState.popOnce }));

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
const CONFIG_DATA = { sandboxAllocation: null } as unknown as ReviewConfigData;
const CAPABILITIES = {
  enabled: true,
  options: [
    { allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' } },
  ],
} as unknown as ReviewComputeCapabilities;
const readyBody = (): QueryBodyState => ({
  body: { status: 'ready' },
  exhausted: false,
  retry: vi.fn<() => void>(),
});
beforeEach(() => {
  hookState.config = { data: undefined, isFetching: false };
  hookState.capabilities = { data: undefined, isFetching: false };
  hookState.configBody = readyBody();
  hookState.capabilitiesBody = readyBody();
  hookState.save = vi.fn();
  hookState.popOnce = vi.fn();
});

async function mount(component: 'view' | 'screen', over: Partial<ViewProps> = {}, scope = 'org_1') {
  const onSelect: NonNullable<ViewProps['onSelect']> =
    over.onSelect ?? vi.fn(() => Promise.resolve());
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(
      component === 'view'
        ? createElement(ComputeSelectionView, {
            isLoading: false,
            loadFailure: null,
            choices: [],
            savedAllocation: null,
            onSelect,
            ...over,
          })
        : createElement(ComputeSelectionScreen, { scope, platform: 'github' })
    );
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error(`ComputeSelection${component} did not mount`);
  }
  return { renderer: ref.current, onSelect };
}

function choiceRows(renderer: TestRenderer.ReactTestRenderer): RowProps[] {
  return renderer.root.findAllByType('ChoiceRow').map(node => node.props as RowProps);
}

function statusMessages(renderer: TestRenderer.ReactTestRenderer): (string | null | undefined)[] {
  return renderer.root
    .findAllByType('AccessibleStatus')
    .map(node => (node.props as { message?: string | null }).message);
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
    await Promise.resolve();
  });
}

describe('ComputeSelectionScreen', () => {
  it('refuses the personal scope without rendering compute choices', async () => {
    const { renderer } = await mount('screen', {}, 'personal');
    expect(renderer.root.findAllByType('InvalidRouteState')).toHaveLength(1);
  });

  it('loads the organization choices, saves the selection, and pops once', async () => {
    hookState.config = { data: CONFIG_DATA, isFetching: false };
    hookState.capabilities = { data: CAPABILITIES, isFetching: false };
    hookState.save.mockResolvedValue(undefined);

    const { renderer } = await mount('screen');
    expect(choiceRows(renderer).map(row => row.label)).toEqual([
      i18n.t('codeReviewer.compute.kiloDefault'),
      'AWS EC2 · 2 vCPU · 8 GiB',
    ]);
    await press(renderer, 'AWS EC2 · 2 vCPU · 8 GiB');
    expect(hookState.save).toHaveBeenCalledWith({ sandboxAllocation: 'aws-ec2-8g' });
    expect(hookState.popOnce).toHaveBeenCalledTimes(1);
  });

  it('reissues every failed organization read from one Retry', async () => {
    const configRefetch = vi.fn<() => void>();
    const capabilitiesRefetch = vi.fn<() => void>();
    hookState.configBody = {
      body: { status: 'error', variant: 'server', isRetrying: false, refetch: configRefetch },
      exhausted: false,
      retry: vi.fn<() => void>(),
    };
    hookState.capabilitiesBody = {
      body: {
        status: 'error',
        variant: 'offline',
        isRetrying: false,
        refetch: capabilitiesRefetch,
      },
      exhausted: false,
      retry: vi.fn<() => void>(),
    };

    const { renderer } = await mount('screen');
    const error = renderer.root.findAllByType('ReviewerErrorScreen')[0];
    expect(error?.props.variant).toBe('offline');
    (error?.props.onRetry as (() => void) | undefined)?.();
    expect(configRefetch).toHaveBeenCalledTimes(1);
    expect(capabilitiesRefetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the organization screen mounted and reports a failed save inline', async () => {
    hookState.config = { data: CONFIG_DATA, isFetching: false };
    hookState.capabilities = { data: CAPABILITIES, isFetching: false };
    hookState.save.mockRejectedValue(new Error('save failed'));

    const { renderer } = await mount('screen');
    await press(renderer, 'AWS EC2 · 2 vCPU · 8 GiB');
    expect(hookState.popOnce).not.toHaveBeenCalled();
    expect(statusMessages(renderer)).toContain(i18n.t('codeReviewer.configSaveFailed'));
  });
});

describe('ComputeSelectionView states', () => {
  it('paints the intro copy and skeleton rows while loading', async () => {
    const { renderer } = await mount('view', { isLoading: true });
    expect(
      renderer.root
        .findAllByType('Text')
        .some(node => node.props.children === i18n.t('codeReviewer.compute.description'))
    ).toBe(true);
    expect(renderer.root.findAllByType('RowSkeleton')).toHaveLength(3);
    expect(renderer.root.findAllByType('EmptyState')).toHaveLength(0);
    expect(choiceRows(renderer)).toHaveLength(0);
  });

  it('paints the empty state when no allocation is offered and nothing is saved', async () => {
    const { renderer } = await mount('view');
    expect(renderer.root.findAllByType('EmptyState')[0]?.props.title).toBe(
      i18n.t('codeReviewer.compute.emptyTitle')
    );
    expect(choiceRows(renderer)).toHaveLength(0);
  });

  it('paints the load failure with its retry action', async () => {
    const onRetry = vi.fn<() => void>();
    const { renderer } = await mount('view', {
      loadFailure: { variant: 'server', onRetry, isRetrying: false },
    });
    const error = renderer.root.findAllByType('ReviewerErrorScreen')[0];
    expect(error?.props.variant).toBe('server');
    expect(error?.props.errorTitle).toBe(i18n.t('codeReviewer.compute.loadFailed'));
    (error?.props.onRetry as (() => void) | undefined)?.();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('selects an offered allocation and sends its canonical key', async () => {
    const { renderer, onSelect } = await mount('view', {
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

  it('keeps an unavailable saved allocation visible with its reason but not selectable', async () => {
    const { renderer, onSelect } = await mount('view', {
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
    expect(statusMessages(renderer)).toContain(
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
