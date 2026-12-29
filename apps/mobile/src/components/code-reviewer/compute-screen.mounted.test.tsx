/* eslint-disable max-lines -- one mounted suite covers the compute selector's states, save, refusal, and retry */
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { isolateBidiText, isolateLtrBidiText } from '@/lib/bidi';
import { ComputeScreen } from './compute-screen';

const state = vi.hoisted(() => ({
  config: {
    data: null as unknown,
    isError: false,
    isFetching: false,
    fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
    refetch: vi.fn(),
  },
  offers: {
    data: undefined as unknown,
    isError: false,
    isFetching: false,
    fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
    refetch: vi.fn(),
  },
  save: { mutateAsync: vi.fn(), isPending: false },
  scopeTitle: 'Acme Robotics',
  popBack: vi.fn(),
  trialAction: undefined as { label: string; onPress: () => void } | undefined,
  hookCalls: { config: [] as string[], offers: [] as string[] },
}));

const AWS_4G = {
  allocation: {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'c7i.large',
  },
} as const;
const AWS_8G = {
  allocation: {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'm7i.large',
  },
} as const;

vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  Platform: { OS: 'ios' },
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: state.popBack, push: vi.fn() }),
  useNavigation: () => ({
    isFocused: () => true,
    addListener: () => () => undefined,
    getState: () => ({ index: 0, routes: [{ key: 'route' }] }),
    getParent: () => undefined,
  }),
}));
vi.mock('@/components/ui/icons', () => {
  const icons: Record<string, string> = {};
  return new Proxy(icons, {
    get: (_target, name) => (typeof name === 'string' ? name : undefined),
    has: () => true,
  });
});
vi.mock('@/components/code-reviewer/reviewer-header', () => ({
  ReviewerHeader: (props: { title?: string; subtitle?: string }) =>
    createElement('ReviewerHeader', props),
}));
vi.mock('@/components/code-reviewer/reviewer-error-screen', () => ({
  ReviewerErrorScreen: (props: Record<string, unknown>) =>
    createElement('ReviewerErrorScreen', props),
}));
vi.mock('@/components/invalid-route-state', () => ({
  InvalidRouteState: (props: Record<string, unknown>) => createElement('InvalidRouteState', props),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: Record<string, unknown>) => createElement('EmptyState', props),
}));
vi.mock('@/components/refusal-status', () => ({
  RefusalStatus: (props: Record<string, unknown>) => createElement('RefusalStatus', props),
}));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode }) => createElement('Scroll', props),
}));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: (props: { message?: string | null; tone?: string }) =>
    createElement('AccessibleStatus', props),
}));
vi.mock('@/components/ui/activity-indicator', () => ({
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('@/components/ui/button', () => ({
  Button: (props: { children?: ReactNode }) => createElement('Button', props, props.children),
}));
vi.mock('@/components/ui/choice-row', () => ({
  ChoiceRow: (props: Record<string, unknown>) => createElement('ChoiceRow', props),
}));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: (props: { label?: string; children?: ReactNode }) =>
    createElement('RadioGroup', props, props.children),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) => createElement('RowGroup', props, props.children),
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666' }),
}));
vi.mock('@/lib/hooks/use-reviewer-scope-title', () => ({
  useReviewerScopeTitle: () => state.scopeTitle,
}));
vi.mock('@/lib/navigation/pop-once', () => ({
  usePopOnce: () => state.popBack,
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  reviewerOrganizationId: (scope: string) => (scope === 'personal' ? undefined : scope),
  useReviewConfig: (scope: string) => {
    state.hookCalls.config.push(scope);
    return state.config;
  },
  useSaveReviewConfig: () => state.save,
}));
vi.mock('@/lib/hooks/use-reviewer-compute', () => ({
  useReviewerCompute: (scope: string) => {
    state.hookCalls.offers.push(scope);
    return state.offers;
  },
}));
vi.mock('@/lib/hooks/use-query-body-state', () => ({
  useQueryBodyState: (read: { data: unknown; isError: boolean; refetch: () => void }) => {
    if (read.isError) {
      return {
        body: { status: 'error', variant: 'server', refetch: read.refetch },
        exhausted: false,
        retry: vi.fn(),
      };
    }
    if (read.data === undefined || read.data === null) {
      return { body: { status: 'loading' }, exhausted: false, retry: vi.fn() };
    }
    return { body: { status: 'ready' }, exhausted: false, retry: vi.fn() };
  },
  queryBodyFailure: (
    bodyState: { body: { status: string; variant?: 'server' | 'offline'; refetch?: () => void } },
    isRetrying: boolean
  ) =>
    bodyState.body.status === 'error'
      ? {
          variant: bodyState.body.variant ?? 'server',
          onRetry: bodyState.body.refetch ?? (() => undefined),
          isRetrying,
        }
      : null,
}));
vi.mock('@/lib/trial-refusal', () => ({
  useCanManageBilling: () => false,
  useTrialRefusalAction: () => state.trialAction,
  useBillingAction: () => undefined,
}));

function makeConfig(sandboxAllocation: string | null) {
  return { sandboxAllocation };
}

async function mount(scope = 'org-1') {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(ComputeScreen, { scope, platform: 'github' }));
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

function choiceRows(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root
    .findAll(node => String(node.type) === 'ChoiceRow')
    .map(
      node =>
        node.props as {
          label?: string;
          description?: string;
          selected?: boolean;
          disabled?: boolean;
          busy?: boolean;
          onPress?: () => void;
        }
    );
}

function rowByLabel(renderer: TestRenderer.ReactTestRenderer, label: string) {
  const row = choiceRows(renderer).find(candidate => candidate.label === label);
  if (!row) {
    throw new Error(`row ${label} not found`);
  }
  return row;
}

beforeEach(() => {
  state.config.data = null;
  state.config.isError = false;
  state.config.isFetching = false;
  state.config.fetchStatus = 'idle';
  state.config.refetch.mockReset();
  state.offers.data = undefined;
  state.offers.isError = false;
  state.offers.isFetching = false;
  state.offers.fetchStatus = 'idle';
  state.offers.refetch.mockReset();
  state.save.mutateAsync.mockReset();
  state.save.mutateAsync.mockResolvedValue({ success: true });
  state.popBack.mockReset();
  state.trialAction = undefined;
  state.hookCalls.config.length = 0;
  state.hookCalls.offers.length = 0;
});

describe('ComputeScreen organization-only guard', () => {
  it('refuses a personal scope without querying config or compute offers', async () => {
    const renderer = await mount('personal');

    expect(renderer.root.findAll(node => String(node.type) === 'InvalidRouteState')).toHaveLength(
      1
    );
    expect(state.hookCalls.config).toEqual([]);
    expect(state.hookCalls.offers).toEqual([]);
    renderer.unmount();
  });
});

describe('ComputeScreen read states', () => {
  it('paints the loading skeleton while the offers are pending', async () => {
    state.config.data = makeConfig(null);
    state.offers.data = undefined;

    const renderer = await mount();

    expect(renderer.root.findAll(node => String(node.type) === 'RowSkeleton')).toHaveLength(3);
    expect(
      renderer.root.findAll(
        node =>
          String(node.type) === 'Text' &&
          node.props.children === i18n.t('codeReviewer.compute.description')
      )
    ).toHaveLength(1);
    expect(choiceRows(renderer)).toEqual([]);
    renderer.unmount();
  });

  it('paints the empty state when no review offers exist and nothing is saved', async () => {
    state.config.data = makeConfig(null);
    state.offers.data = { enabled: true, options: [] };

    const renderer = await mount();

    const empty = renderer.root.find(node => String(node.type) === 'EmptyState');
    expect(empty.props.title).toBe(i18n.t('codeReviewer.compute.emptyTitle'));
    expect(choiceRows(renderer)).toEqual([]);
    renderer.unmount();
  });

  it('paints the error state and retries the offers query', async () => {
    state.config.data = makeConfig(null);
    state.offers.isError = true;

    const renderer = await mount();

    const error = renderer.root.find(node => String(node.type) === 'ReviewerErrorScreen');
    expect(error.props.title).toBe(i18n.t('codeReviewer.compute.title'));
    expect(error.props.subtitle).toBe(state.scopeTitle);
    expect(error.props.errorTitle).toBe(i18n.t('queryError.serverTitle'));
    expect(error.props.variant).toBe('server');
    (error.props.onRetry as () => void)();
    expect(state.offers.refetch).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });
});

describe('ComputeScreen selection and save', () => {
  it('lists Kilo default and BYOC offers and saves the chosen allocation', async () => {
    state.config.data = makeConfig(null);
    state.offers.data = { enabled: true, options: [AWS_4G, AWS_8G] };

    const renderer = await mount();
    const rows = choiceRows(renderer);

    expect(rows.map(row => row.label)).toEqual([
      i18n.t('codeReviewer.compute.defaultOption'),
      expect.stringContaining(i18n.t('codeReviewer.compute.provider.awsEc2')),
      expect.stringContaining(i18n.t('codeReviewer.compute.provider.awsEc2')),
    ]);
    expect(rowByLabel(renderer, i18n.t('codeReviewer.compute.defaultOption')).selected).toBe(true);

    await act(async () => {
      rowByLabel(renderer, rows[1]?.label ?? '').onPress?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.save.mutateAsync).toHaveBeenCalledWith({
      sandboxAllocation: 'aws-ec2-4g',
    });
    expect(state.popBack).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('sends null when clearing the saved allocation back to Kilo default', async () => {
    state.config.data = makeConfig('aws-ec2-4g');
    state.offers.data = { enabled: true, options: [AWS_4G] };

    const renderer = await mount();
    expect(rowByLabel(renderer, choiceRows(renderer)[1]?.label ?? '').selected).toBe(true);

    await act(async () => {
      rowByLabel(renderer, i18n.t('codeReviewer.compute.defaultOption')).onPress?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.save.mutateAsync).toHaveBeenCalledWith({ sandboxAllocation: null });
    expect(state.popBack).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('keeps the ready view while clearing the only saved allocation', async () => {
    state.config.data = makeConfig('aws-ec2-8g');
    state.offers.data = { enabled: true, options: [] };
    let resolveSave: ((value: unknown) => void) | undefined = undefined;
    state.save.mutateAsync.mockImplementationOnce(() => {
      // The mutation writes the optimistic null into the config cache first.
      state.config.data = makeConfig(null);
      return new Promise(resolve => {
        resolveSave = resolve;
      });
    });

    const renderer = await mount();
    await act(async () => {
      rowByLabel(renderer, i18n.t('codeReviewer.compute.defaultOption')).onPress?.();
      await Promise.resolve();
      renderer.update(createElement(ComputeScreen, { scope: 'org-1', platform: 'github' }));
    });

    expect(renderer.root.findAll(node => String(node.type) === 'EmptyState')).toHaveLength(0);
    const defaultRow = rowByLabel(renderer, i18n.t('codeReviewer.compute.defaultOption'));
    expect(defaultRow.selected).toBe(true);
    expect(defaultRow.busy).toBe(true);

    await act(async () => {
      resolveSave?.({ success: true });
      await Promise.resolve();
    });
    renderer.unmount();
  });

  it('shows unavailable offers disabled with their reported reason', async () => {
    state.config.data = makeConfig(null);
    state.offers.data = {
      enabled: true,
      options: [
        {
          ...AWS_4G,
          unavailableReason: 'No EC2 capacity is available right now.',
        },
      ],
    };

    const renderer = await mount();
    const row = rowByLabel(
      renderer,
      `${isolateBidiText(i18n.t('codeReviewer.compute.provider.awsEc2'))} · ${isolateBidiText(i18n.t('codeReviewer.compute.capacity', { vcpus: 2, memory: 4 }))}`
    );

    expect(row.disabled).toBe(true);
    expect(row.description).toBe(isolateBidiText('No EC2 capacity is available right now.'));
    renderer.unmount();
  });

  it('keeps a saved-but-unoffered allocation visible with a notice and lets it clear', async () => {
    state.config.data = makeConfig('aws-ec2-8g');
    state.offers.data = { enabled: true, options: [AWS_4G] };

    const renderer = await mount();
    const savedRow = rowByLabel(renderer, isolateLtrBidiText('aws-ec2-8g'));

    expect(savedRow.selected).toBe(true);
    expect(savedRow.disabled).toBe(true);
    expect(savedRow.description).toBe(
      isolateBidiText(i18n.t('codeReviewer.compute.noLongerOffered'))
    );

    const notice = renderer.root.find(node => String(node.type) === 'AccessibleStatus');
    expect(notice.props.message).toBe(
      i18n.t('codeReviewer.compute.savedUnavailableNotice', {
        reason: isolateBidiText(i18n.t('codeReviewer.compute.noLongerOffered')),
      })
    );

    await act(async () => {
      rowByLabel(renderer, i18n.t('codeReviewer.compute.defaultOption')).onPress?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.save.mutateAsync).toHaveBeenCalledWith({ sandboxAllocation: null });
    renderer.unmount();
  });
});

describe('ComputeScreen save refusal', () => {
  it('keeps the screen open, shows the refusal with Retry, and pops after a successful retry', async () => {
    state.config.data = makeConfig(null);
    state.offers.data = { enabled: true, options: [AWS_4G] };
    state.save.mutateAsync.mockRejectedValueOnce(new Error('Network unreachable'));

    const renderer = await mount();
    const offerRow = choiceRows(renderer)[1];
    if (!offerRow) {
      throw new Error('offer row not found');
    }
    await act(async () => {
      offerRow.onPress?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.popBack).not.toHaveBeenCalled();
    const refusal = renderer.root.find(node => String(node.type) === 'RefusalStatus');
    expect(refusal.props.message).toBe(i18n.t('codeReviewer.configSaveFailed'));

    const retry = renderer.root.find(
      node =>
        String(node.type) === 'Button' && node.props.accessibilityLabel === i18n.t('common.retry')
    );
    await act(async () => {
      (retry.props.onPress as () => void)();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.save.mutateAsync).toHaveBeenCalledTimes(2);
    expect(state.save.mutateAsync).toHaveBeenLastCalledWith({ sandboxAllocation: 'aws-ec2-4g' });
    expect(state.popBack).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });
});
