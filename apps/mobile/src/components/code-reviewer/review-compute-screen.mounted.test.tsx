/* eslint-disable max-lines -- one mounted suite covers the compute screen states and its save failure retry */
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, TestRenderer } from '@/test/renderer';

import { ReviewComputeScreen } from './review-compute-screen';

type ChoiceProps = {
  label?: string;
  description?: string;
  selected?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onPress?: () => void;
};

type FailureProps = {
  message?: string | null;
  action?: { label: string; onPress: () => void };
};

const state = vi.hoisted(() => ({
  scopeTitle: 'Drain Labs',
  config: {
    kind: 'config',
    data: null as unknown,
    isFetching: false,
  },
  offers: {
    kind: 'offers',
    data: undefined as unknown,
    isFetching: false,
  },
  bodies: {
    config: {
      body: { status: 'ready' },
      exhausted: false,
      retry: vi.fn(),
      failure: null as {
        variant: 'server' | 'offline';
        onRetry: () => void;
        isRetrying: boolean;
      } | null,
    },
    offers: {
      body: { status: 'ready' },
      exhausted: false,
      retry: vi.fn(),
      failure: null as {
        variant: 'server' | 'offline';
        onRetry: () => void;
        isRetrying: boolean;
      } | null,
    },
  },
  save: { mutateAsync: vi.fn() },
  popOnce: vi.fn(),
  canManageBilling: false,
  billingAction: undefined as { label: string; onPress: () => void } | undefined,
  choiceRows: [] as ChoiceProps[],
  radioLabels: [] as (string | undefined)[],
  refusalProps: [] as FailureProps[],
  statusMessages: [] as (string | null | undefined)[],
  errorProps: null as {
    title?: string;
    variant?: string;
    onRetry?: () => void;
    isRetrying?: boolean;
  } | null,
  emptyProps: null as { title?: string; description?: string } | null,
  buttons: [] as { accessibilityLabel?: string; onPress?: () => void; loading?: boolean }[],
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  useColorScheme: () => 'light',
  View: 'View',
  Pressable: 'Pressable',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666', warn: '#956011' }),
}));
vi.mock('@/lib/hooks/use-reviewer-scope-title', () => ({
  useReviewerScopeTitle: () => state.scopeTitle,
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  reviewerOrganizationId: (scope: string) => (scope === 'personal' ? null : scope),
  useReviewConfig: () => state.config,
  useSaveReviewConfig: () => state.save,
}));
vi.mock('@/lib/hooks/use-reviewer-compute', () => ({
  useReviewerComputeOptions: () => state.offers,
}));
vi.mock('@/lib/hooks/use-query-body-state', () => ({
  useQueryBodyState: (read: { kind: keyof typeof state.bodies }) => state.bodies[read.kind],
  queryBodyFailure: (bodyState: { failure?: unknown }) => bodyState.failure ?? null,
}));
vi.mock('@/lib/navigation/pop-once', () => ({
  usePopOnce: () => state.popOnce,
}));
vi.mock('@/lib/trial-refusal', () => ({
  useCanManageBilling: () => state.canManageBilling,
  useTrialRefusalAction: () => state.billingAction,
}));
vi.mock('@/components/code-reviewer/reviewer-header', () => ({ ReviewerHeader: 'ReviewerHeader' }));
vi.mock('@/components/code-reviewer/reviewer-error-screen', () => ({
  ReviewerErrorScreen: (props: {
    title?: string;
    variant?: string;
    onRetry?: () => void;
    isRetrying?: boolean;
  }) => {
    state.errorProps = props;
    return null;
  },
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { title?: string; description?: string }) => {
    state.emptyProps = props;
    return createElement('EmptyState', props);
  },
}));
vi.mock('@/components/refusal-status', () => ({
  RefusalStatus: (props: FailureProps) => {
    state.refusalProps.push(props);
    return null;
  },
}));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: (props: { message?: string | null }) => {
    state.statusMessages.push(props.message);
    return null;
  },
}));
vi.mock('@/components/ui/choice-row', () => ({
  ChoiceRow: (props: ChoiceProps) => {
    state.choiceRows.push(props);
    return null;
  },
}));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: (props: { label?: string; children?: ReactNode }) => {
    state.radioLabels.push(props.label);
    return createElement('RadioGroup', { label: props.label }, props.children);
  },
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) => createElement('RowGroup', null, props.children),
}));
vi.mock('@/components/ui/row-skeleton', () => ({
  RowSkeleton: 'RowSkeleton',
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: {
    accessibilityLabel?: string;
    onPress?: () => void;
    loading?: boolean;
    children?: ReactNode;
  }) => {
    state.buttons.push(props);
    return createElement('Button', null, props.children);
  },
}));
vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('Text', null, props.children),
}));
vi.mock('@/components/ui/icons', () => ({ AlertTriangle: 'AlertTriangle', Cpu: 'Cpu' }));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode }) =>
    createElement('ScrollView', null, props.children),
}));

function makeConfig(sandboxAllocation: string | null = null) {
  return { sandboxAllocation };
}

function offeredCapabilities() {
  return {
    enabled: true,
    options: [
      {
        allocation: {
          provider: { id: 'aws-ec2', account: 'byoc' },
          instanceType: 'm7i.large',
        },
      },
      {
        allocation: {
          provider: { id: 'aws-ec2', account: 'byoc' },
          instanceType: 'c7i.large',
        },
        unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
      },
      {
        allocation: {
          provider: { id: 'cloudflare-containers', account: 'kilo' },
          instanceType: 'standard-3',
        },
      },
    ],
  };
}

const mountedRenderers: TestRenderer.ReactTestRenderer[] = [];

async function renderScreen(
  scope = 'org_1',
  platform: 'github' | 'gitlab' | 'bitbucket' = 'github'
) {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(ReviewComputeScreen, { scope, platform }));
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  mountedRenderers.push(ref.current);
  return ref.current;
}

function choiceRow(label: string) {
  return state.choiceRows.find(row => row.label === label);
}

beforeEach(() => {
  state.scopeTitle = 'Drain Labs';
  state.config.data = makeConfig();
  state.config.isFetching = false;
  state.offers.data = offeredCapabilities();
  state.offers.isFetching = false;
  state.bodies.config.body = { status: 'ready' };
  state.bodies.offers.body = { status: 'ready' };
  state.bodies.config.failure = null;
  state.bodies.offers.failure = null;
  state.bodies.config.retry.mockReset();
  state.bodies.offers.retry.mockReset();
  state.save.mutateAsync.mockReset();
  state.save.mutateAsync.mockResolvedValue({ success: true });
  state.popOnce.mockReset();
  state.canManageBilling = false;
  state.billingAction = undefined;
  state.choiceRows.length = 0;
  state.radioLabels.length = 0;
  state.refusalProps.length = 0;
  state.statusMessages.length = 0;
  state.errorProps = null;
  state.emptyProps = null;
  state.buttons.length = 0;
});

afterEach(() => {
  for (const renderer of mountedRenderers.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
});

describe('ReviewComputeScreen states', () => {
  it('paints the loading skeletons while the read is not ready', async () => {
    state.bodies.config.body = { status: 'loading' };

    const renderer = await renderScreen();

    expect(renderer.root.findAll(node => String(node.type) === 'RowSkeleton')).toHaveLength(2);
    expect(state.choiceRows).toHaveLength(0);
  });

  it('paints the empty state when no eligible option or saved allocation remains', async () => {
    state.offers.data = {
      enabled: true,
      options: [
        {
          allocation: {
            provider: { id: 'cloudflare-containers', account: 'kilo' },
            instanceType: 'standard-3',
          },
        },
      ],
    };

    await renderScreen();

    expect(state.emptyProps?.title).toBe(i18n.t('codeReviewer.compute.emptyTitle'));
    expect(state.choiceRows).toHaveLength(0);
  });

  it('paints the reviewer error screen and retries the failed offers read', async () => {
    const retry = vi.fn<() => void>();
    state.bodies.offers.body = { status: 'error' };
    state.bodies.offers.failure = { variant: 'offline', onRetry: retry, isRetrying: true };

    await renderScreen();

    expect(state.errorProps).toMatchObject({
      title: i18n.t('cloudAgent.compute.title'),
      variant: 'offline',
      isRetrying: true,
    });
    state.errorProps?.onRetry?.();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('paints the empty state for a personal scope without offering choices', async () => {
    await renderScreen('personal');

    expect(state.emptyProps?.title).toBe(i18n.t('codeReviewer.compute.emptyTitle'));
    expect(state.choiceRows).toHaveLength(0);
  });
});

describe('ReviewComputeScreen happy state', () => {
  it('lists Kilo default and eligible offers, keeping unavailable offers disabled with their reason', async () => {
    await renderScreen();

    expect(state.radioLabels).toContain(i18n.t('cloudAgent.compute.title'));
    expect(choiceRow(i18n.t('codeReviewer.compute.defaultLabel'))).toMatchObject({
      selected: true,
      disabled: false,
    });
    expect(choiceRow('AWS EC2 · 2 vCPU · 8 GiB')).toMatchObject({
      selected: false,
      disabled: false,
    });
    expect(choiceRow('AWS EC2 · 2 vCPU · 4 GiB')).toMatchObject({
      selected: false,
      disabled: true,
      description: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
    });
    expect(choiceRow('Cloudflare Containers · 2 vCPU / 8 GiB')).toBeUndefined();
  });

  it('saves the chosen allocation and pops on success', async () => {
    await renderScreen();

    await act(async () => {
      choiceRow('AWS EC2 · 2 vCPU · 8 GiB')?.onPress?.();
      await Promise.resolve();
    });

    expect(state.save.mutateAsync).toHaveBeenCalledWith({ sandboxAllocation: 'aws-ec2-8g' });
    expect(state.popOnce).toHaveBeenCalledTimes(1);
  });

  it('keeps a saved unavailable allocation visible with a status notice and clears to null', async () => {
    state.config.data = makeConfig('cloudflare-containers-standard-3');

    await renderScreen();

    const savedLabel = 'Cloudflare Containers · 2 vCPU / 8 GiB';
    const reason = i18n.t('codeReviewer.compute.reasons.kiloHosted');
    expect(choiceRow(savedLabel)).toMatchObject({
      selected: true,
      disabled: true,
      description: reason,
    });
    expect(state.statusMessages).toContain(
      i18n.t('codeReviewer.compute.savedUnavailable', { reason })
    );

    await act(async () => {
      choiceRow(i18n.t('codeReviewer.compute.defaultLabel'))?.onPress?.();
      await Promise.resolve();
    });

    expect(state.save.mutateAsync).toHaveBeenCalledWith({ sandboxAllocation: null });
    expect(state.popOnce).toHaveBeenCalledTimes(1);
  });

  it('keeps a saved allocation that left the offers visible with its reason', async () => {
    state.config.data = makeConfig('aws-ec2-16g');

    await renderScreen();

    const savedLabel = 'aws-ec2-16g';
    expect(choiceRow(savedLabel)).toMatchObject({
      selected: true,
      disabled: true,
      description: i18n.t('codeReviewer.compute.reasons.noLongerOffered'),
    });
  });
});

describe('ReviewComputeScreen save failure', () => {
  it('shows an inline refusal and retries the same allocation', async () => {
    state.save.mutateAsync.mockRejectedValueOnce(new Error('Network down'));
    state.save.mutateAsync.mockResolvedValueOnce({ success: true });

    await renderScreen();

    await act(async () => {
      choiceRow('AWS EC2 · 2 vCPU · 8 GiB')?.onPress?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.popOnce).not.toHaveBeenCalled();
    expect(state.refusalProps.at(-1)?.message).toBe(i18n.t('codeReviewer.configSaveFailed'));

    const retry = state.buttons.find(
      button => button.accessibilityLabel === i18n.t('common.retry')
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry?.onPress?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.save.mutateAsync).toHaveBeenCalledTimes(2);
    expect(state.save.mutateAsync).toHaveBeenLastCalledWith({ sandboxAllocation: 'aws-ec2-8g' });
    expect(state.popOnce).toHaveBeenCalledTimes(1);
  });
});
