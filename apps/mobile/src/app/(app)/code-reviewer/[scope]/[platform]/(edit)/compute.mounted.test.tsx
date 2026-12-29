/* eslint-disable max-lines -- one mounted suite covers the compute route's fetch, save, refusal, and read-only states */
import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ReviewerPlatform } from '@/lib/code-reviewer-config';

type Capabilities = {
  enabled: boolean;
  options: {
    allocation: {
      provider: { id: string; account: string };
      instanceType: string;
    };
    unavailableReason?: string;
    repositoryUnavailableReason?: string;
  }[];
};

type ReasonAction = { label: string; onPress: () => void };

const state = vi.hoisted(() => ({
  params: { scope: 'org-1', platform: 'github' as ReviewerPlatform },
  config: {
    data: null as { sandboxAllocation: string | null } | null,
    isError: false,
    isFetching: false,
    fetchStatus: 'idle' as 'idle' | 'fetching' | 'paused',
    refetch: vi.fn(),
  },
  compute: {
    capabilities: undefined as Capabilities | undefined,
    data: undefined as Capabilities | undefined,
    isError: false,
    isFetching: false,
    fetchStatus: 'idle' as 'idle' | 'fetching' | 'paused',
    refetch: vi.fn(),
  },
  permission: { status: 'ready', canEdit: true, canManage: true },
  save: {
    isPending: false,
    mutateAsync: vi.fn<(vars: { sandboxAllocation: string | null }) => Promise<unknown>>(),
  },
  pop: vi.fn(),
  trialAction: undefined as ReasonAction | undefined,
  computeCalls: 0,
}));

vi.mock('react-native', () => ({
  View: 'View',
}));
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
vi.mock('@/components/query-error', () => ({
  QueryError: (props: Record<string, unknown>) => createElement('QueryError', props),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: Record<string, unknown>) => createElement('EmptyState', props),
}));
vi.mock('@/components/refusal-status', () => ({
  RefusalStatus: (props: Record<string, unknown>) => createElement('RefusalStatus', props),
}));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: (props: Record<string, unknown>) => createElement('AccessibleStatus', props),
}));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode }) =>
    createElement('ScrollView', null, props.children),
}));
vi.mock('@/components/ui/button', () => ({
  Button: (props: Record<string, unknown>) =>
    createElement('Button', props, props.children as ReactNode),
}));
vi.mock('@/components/ui/text', () => ({
  Text: (props: Record<string, unknown>) =>
    createElement('Text', props, props.children as ReactNode),
}));
vi.mock('@/components/ui/choice-row', () => ({
  ChoiceRow: (props: Record<string, unknown>) => createElement('ChoiceRow', props),
}));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: (props: { children?: ReactNode }) =>
    createElement('RadioGroup', null, props.children),
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) => createElement('RowGroup', null, props.children),
}));
vi.mock('@/components/ui/row-skeleton', () => ({
  RowSkeleton: (props: Record<string, unknown>) => createElement('RowSkeleton', props),
}));
vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: (props: Record<string, unknown>) => createElement('Skeleton', props),
}));
vi.mock('@/components/ui/icons', () => ({
  Server: 'Server',
  Building2: 'Building2',
}));
vi.mock('@/lib/hooks/use-reviewer-route-params', () => ({
  useReviewerRouteParams: () => state.params,
}));
vi.mock('@/lib/hooks/use-reviewer-scope-title', () => ({
  useReviewerScopeTitle: (scope: string) => (scope === 'personal' ? 'Personal' : 'Acme'),
}));
vi.mock('@/lib/hooks/use-reviewer-permission', () => ({
  useReviewerPermission: () => state.permission,
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useReviewConfig: () => state.config,
  useSaveReviewConfig: () => state.save,
}));
vi.mock('@/lib/hooks/use-reviewer-compute', () => ({
  useReviewerCompute: () => {
    state.computeCalls += 1;
    return state.compute;
  },
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => 'online',
}));
vi.mock('@/lib/navigation/pop-once', () => ({
  usePopOnce: () => state.pop,
}));
vi.mock('@/lib/trial-refusal', () => ({
  useCanManageBilling: () => false,
  useTrialRefusalAction: (isRefusal: boolean) => (isRefusal ? state.trialAction : undefined),
}));

const AWS_4G = {
  allocation: {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'c7i.large',
  },
};
const AWS_8G = {
  allocation: {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'm7i.large',
  },
};
const CONTAINERS_3 = {
  allocation: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
};

function setReadyConfig(sandboxAllocation: string | null = null) {
  state.config.data = { sandboxAllocation };
  state.config.isError = false;
  state.config.isFetching = false;
  state.config.fetchStatus = 'idle';
}

function setComputeCapabilities(options: Capabilities['options'], enabled = true) {
  state.compute.capabilities = { enabled, options };
  state.compute.data = state.compute.capabilities;
  state.compute.isError = false;
  state.compute.isFetching = false;
  state.compute.fetchStatus = 'idle';
}

function setComputeError() {
  state.compute.capabilities = undefined;
  state.compute.data = undefined;
  state.compute.isError = true;
  state.compute.isFetching = false;
  state.compute.fetchStatus = 'idle';
}

function resetState() {
  state.params = { scope: 'org-1', platform: 'github' };
  state.config = {
    data: null,
    isError: false,
    isFetching: false,
    fetchStatus: 'idle',
    refetch: vi.fn(),
  };
  state.compute = {
    capabilities: undefined,
    data: undefined,
    isError: false,
    isFetching: false,
    fetchStatus: 'idle',
    refetch: vi.fn(),
  };
  state.permission = { status: 'ready', canEdit: true, canManage: true };
  state.save.isPending = false;
  state.save.mutateAsync.mockReset();
  state.pop.mockReset();
  state.trialAction = undefined;
  state.computeCalls = 0;
}

beforeEach(() => {
  resetState();
  state.save.mutateAsync.mockResolvedValue({ success: true });
});

async function mount() {
  const { default: ReviewComputeRoute } = await import('./compute');
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(ReviewComputeRoute));
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

function nodes(renderer: TestRenderer.ReactTestRenderer, type: string) {
  return renderer.root.findAll(node => String(node.type) === type);
}

function choiceRow(renderer: TestRenderer.ReactTestRenderer, label: string) {
  const row = nodes(renderer, 'ChoiceRow').find(node => node.props.label === label);
  if (!row) {
    throw new Error(`choice row ${label} not rendered`);
  }
  return row;
}

function choiceLabels(renderer: TestRenderer.ReactTestRenderer): string[] {
  return nodes(renderer, 'ChoiceRow').map(node => String(node.props.label));
}

describe('ReviewComputeRoute scope and read states', () => {
  it('shows the organization-only refusal for a personal scope without reading offers', async () => {
    state.params = { scope: 'personal', platform: 'github' };

    const renderer = await mount();

    expect(nodes(renderer, 'EmptyState')[0]?.props.title).toBe(
      i18n.t('codeReviewer.compute.organizationOnlyTitle')
    );
    expect(state.computeCalls).toBe(0);
    renderer.unmount();
  });

  it('paints row skeletons while the config and offers reads are in flight', async () => {
    state.config.isFetching = true;
    state.config.fetchStatus = 'fetching';
    state.compute.isFetching = true;
    state.compute.fetchStatus = 'fetching';

    const renderer = await mount();

    expect(nodes(renderer, 'RowSkeleton').length).toBeGreaterThan(0);
    expect(nodes(renderer, 'ChoiceRow')).toHaveLength(0);
    renderer.unmount();
  });

  it('shows the config error with retry', async () => {
    state.config.isError = true;

    const renderer = await mount();

    const error = nodes(renderer, 'ReviewerErrorScreen')[0];
    expect(error?.props.variant).toBe('server');
    expect(typeof error?.props.onRetry).toBe('function');
    renderer.unmount();
  });

  it('shows the empty state when no eligible offer exists and nothing is saved', async () => {
    setReadyConfig(null);
    setComputeCapabilities([CONTAINERS_3]);

    const renderer = await mount();

    expect(nodes(renderer, 'EmptyState')[0]?.props.title).toBe(
      i18n.t('codeReviewer.compute.emptyTitle')
    );
    renderer.unmount();
  });

  it('shows the offers error with retry when nothing is saved', async () => {
    setReadyConfig(null);
    setComputeError();

    const renderer = await mount();

    const error = nodes(renderer, 'QueryError')[0];
    expect(error?.props.variant).toBe('server');
    expect(error?.props.placement).toBe('top');
    act(() => {
      (error?.props.onRetry as (() => void) | undefined)?.();
    });
    expect(state.compute.refetch).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });
});

describe('ReviewComputeRoute happy and unavailable-saved states', () => {
  it('offers Kilo default and the review-ready BYOC allocations only', async () => {
    setReadyConfig(null);
    setComputeCapabilities([AWS_4G, CONTAINERS_3, AWS_8G]);

    const renderer = await mount();

    expect(choiceLabels(renderer)).toEqual([
      i18n.t('organization.auditLog.detail.dataCollection.followSetting'),
      'AWS EC2 · 2 vCPU · 4 GiB',
      'AWS EC2 · 2 vCPU · 8 GiB',
    ]);
    expect(
      choiceRow(renderer, i18n.t('organization.auditLog.detail.dataCollection.followSetting')).props
        .selected
    ).toBe(true);
    renderer.unmount();
  });

  it('keeps an unavailable offer visible and disabled with its reason', async () => {
    setReadyConfig(null);
    setComputeCapabilities([
      { allocation: AWS_4G.allocation, unavailableReason: 'Connect AWS BYOC' },
    ]);

    const renderer = await mount();

    const row = choiceRow(renderer, 'AWS EC2 · 2 vCPU · 4 GiB');
    expect(row.props.disabled).toBe(true);
    expect(row.props.description).toBe('Connect AWS BYOC');
    renderer.unmount();
  });

  it('saves the selected allocation and pops only after the save confirms', async () => {
    setReadyConfig(null);
    setComputeCapabilities([AWS_4G]);
    let resolveSave: ((value: unknown) => void) | undefined = undefined;
    state.save.mutateAsync.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveSave = resolve;
        })
    );
    const renderer = await mount();

    await act(async () => {
      (choiceRow(renderer, 'AWS EC2 · 2 vCPU · 4 GiB').props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(state.save.mutateAsync).toHaveBeenCalledWith({ sandboxAllocation: 'aws-ec2-4g' });
    expect(state.pop).not.toHaveBeenCalled();

    await act(async () => {
      resolveSave?.({ success: true });
      await Promise.resolve();
    });
    expect(state.pop).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('saves Kilo default as null to clear a saved allocation', async () => {
    setReadyConfig('aws-ec2-8g');
    setComputeCapabilities([AWS_8G]);
    const renderer = await mount();

    await act(async () => {
      (
        choiceRow(renderer, i18n.t('organization.auditLog.detail.dataCollection.followSetting'))
          .props.onPress as () => void
      )();
      await Promise.resolve();
    });

    expect(state.save.mutateAsync).toHaveBeenCalledWith({ sandboxAllocation: null });
    expect(state.pop).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('keeps an unavailable saved allocation visible and disabled with its reason and banner', async () => {
    setReadyConfig('cloudflare-containers-standard-3');
    setComputeCapabilities([CONTAINERS_3, AWS_4G]);

    const renderer = await mount();

    const saved = choiceRow(renderer, 'Cloudflare Containers · 2 vCPU · 8 GiB');
    expect(saved.props.disabled).toBe(true);
    expect(saved.props.description).toContain('Kilo-hosted container sizes');
    expect(saved.props.selected).toBe(true);
    expect(nodes(renderer, 'AccessibleStatus')[0]?.props.message).toBe(
      i18n.t('codeReviewer.compute.savedUnavailable', {
        reason: i18n.t('codeReviewer.compute.reasonKiloHosted'),
      })
    );
    expect(
      choiceRow(renderer, i18n.t('organization.auditLog.detail.dataCollection.followSetting')).props
        .disabled
    ).toBe(false);
    renderer.unmount();
  });

  it('disables every row for a read-only viewer', async () => {
    setReadyConfig('aws-ec2-8g');
    setComputeCapabilities([AWS_8G]);
    state.permission = { status: 'ready', canEdit: false, canManage: false };

    const renderer = await mount();

    expect(nodes(renderer, 'ChoiceRow').every(row => row.props.disabled === true)).toBe(true);
    expect(
      nodes(renderer, 'Text').some(
        node => node.props.children === i18n.t('profile.providerKeys.kiloCreditsFallback.readOnly')
      )
    ).toBe(true);
    renderer.unmount();
  });
});

describe('ReviewComputeRoute save failure and offers error recovery', () => {
  it('keeps the screen open with an inline refusal and retries the failed selection', async () => {
    setReadyConfig(null);
    setComputeCapabilities([AWS_4G]);
    state.save.mutateAsync.mockRejectedValueOnce(new Error('save failed'));
    const renderer = await mount();

    await act(async () => {
      (choiceRow(renderer, 'AWS EC2 · 2 vCPU · 4 GiB').props.onPress as () => void)();
      await Promise.resolve();
    });

    expect(state.pop).not.toHaveBeenCalled();
    const refusal = nodes(renderer, 'RefusalStatus')[0];
    expect(refusal?.props.message).toBe(i18n.t('codeReviewer.configSaveFailed'));

    state.save.mutateAsync.mockResolvedValueOnce({ success: true });
    const retry = nodes(renderer, 'Button')[0];
    if (!retry) {
      throw new Error('retry button not rendered');
    }
    await act(async () => {
      (retry.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(state.save.mutateAsync).toHaveBeenCalledTimes(2);
    expect(state.save.mutateAsync).toHaveBeenLastCalledWith({
      sandboxAllocation: 'aws-ec2-4g',
    });
    expect(state.pop).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('keeps Kilo default and a saved allocation clearable when offers fail', async () => {
    setReadyConfig('aws-ec2-8g');
    setComputeError();

    const renderer = await mount();

    expect(nodes(renderer, 'QueryError')[0]?.props.compact).toBe(true);
    expect(choiceLabels(renderer)).toEqual([
      i18n.t('organization.auditLog.detail.dataCollection.followSetting'),
      'aws-ec2-8g',
    ]);

    await act(async () => {
      (
        choiceRow(renderer, i18n.t('organization.auditLog.detail.dataCollection.followSetting'))
          .props.onPress as () => void
      )();
      await Promise.resolve();
    });
    expect(state.save.mutateAsync).toHaveBeenCalledWith({ sandboxAllocation: null });
    renderer.unmount();
  });
});
