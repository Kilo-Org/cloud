// Organization Code Reviewer compute picker: loading, empty, error, happy and
// unavailable-saved states, with organization-only saving and clearing back to
// Kilo default (null). Personal scopes never reach the route or query offers.

import { createElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { type ReviewComputeCapabilities } from '@/lib/code-reviewer-compute';

import { ComputeScreen } from './compute-screen';

const config = vi.hoisted(() => ({
  isLoading: false,
  isError: false,
  isFetching: false,
  fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
  data: null as unknown,
  refetch: vi.fn(),
}));

const offers = vi.hoisted(() => ({
  isLoading: false,
  isError: false,
  isFetching: false,
  fetchStatus: 'idle' as 'fetching' | 'paused' | 'idle',
  data: null as unknown,
  refetch: vi.fn(),
  calls: [] as [string, string][],
}));

const saveMutation = vi.hoisted(() => ({ mutateAsync: vi.fn() }));
const popOnce = vi.hoisted(() => vi.fn());
const header = vi.hoisted(() => [] as { title?: string; subtitle?: string }[]);

vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  useColorScheme: () => 'light',
  View: 'View',
}));
vi.mock('@/components/ui/row-skeleton', () => ({
  RowSkeleton: (props: Record<string, unknown>) => createElement('RowSkeleton', props),
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({
  Text: 'Text',
  TextClassContext: { Provider: (props: { children?: ReactNode }) => props.children },
}));
vi.mock('@/components/ui/icons', () => ({ Cpu: 'Cpu' }));
vi.mock('@/components/ui/choice-row', () => ({
  ChoiceRow: (props: Record<string, unknown>) => createElement('ChoiceRow', props),
}));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: (props: { children?: ReactNode }) => props.children,
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) => props.children,
}));
vi.mock('@/components/tab-screen', () => ({
  TabScreenScrollView: (props: { children?: ReactNode }) => props.children,
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/accessible-status', () => ({
  AccessibleStatus: (props: Record<string, unknown>) => createElement('AccessibleStatus', props),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: Record<string, unknown>) => createElement('EmptyState', props),
}));
vi.mock('@/components/query-error', () => ({
  QueryError: (props: Record<string, unknown>) => createElement('QueryError', props),
}));
vi.mock('@/components/invalid-route-state', () => ({ InvalidRouteState: 'InvalidRouteState' }));
vi.mock('@/components/code-reviewer/reviewer-header', () => ({
  ReviewerHeader: (props: { title?: string; subtitle?: string }) => {
    header.push(props);
    return createElement('ReviewerHeader', props);
  },
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useReviewConfig: () => config,
  useSaveReviewConfig: () => saveMutation,
}));
vi.mock('@/lib/hooks/use-review-compute-offers', () => ({
  useReviewComputeOffers: (scope: string, platform: string) => {
    offers.calls.push([scope, platform]);
    return offers;
  },
}));
vi.mock('@/lib/hooks/use-reviewer-scope-title', () => ({
  useReviewerScopeTitle: (scope: string) => (scope === 'personal' ? 'Personal' : 'Drain Labs'),
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedStatus: () => 'online',
  useCommittedConnectivityStatus: () => 'online',
}));
vi.mock('@/lib/navigation/pop-once', () => ({ usePopOnce: () => popOnce }));

function makeConfig(over: Record<string, unknown> = {}) {
  return {
    sandboxAllocation: null,
    ...over,
  };
}

function aws(instanceType: 'c7i.large' | 'm7i.large' | 'c7i.xlarge' | 'm7i.xlarge') {
  return {
    allocation: {
      provider: { id: 'aws-ec2' as const, account: 'byoc' as const },
      instanceType,
    },
  };
}

function containers(instanceType: 'standard-3' | 'standard-4') {
  return {
    allocation: {
      provider: { id: 'cloudflare-containers' as const, account: 'kilo' as const },
      instanceType,
    },
  };
}

const offersFixture: ReviewComputeCapabilities = {
  enabled: true,
  options: [
    aws('c7i.large'),
    {
      ...aws('m7i.large'),
      repositoryUnavailableReason: 'AWS compute is not enabled for this repository',
    },
    containers('standard-3'),
  ],
};

type ChoiceProps = {
  label?: string;
  description?: string;
  selected?: boolean;
  disabled?: boolean;
  busy?: boolean;
  onPress?: () => void;
};

function choiceRows(renderer: TestRenderer.ReactTestRenderer): ChoiceProps[] {
  return renderer.root.findAllByType('ChoiceRow' as never).map(node => node.props as ChoiceProps);
}

function row(renderer: TestRenderer.ReactTestRenderer, label: string): ChoiceProps {
  const found = choiceRows(renderer).find(candidate => candidate.label === label);
  if (!found) {
    throw new Error(`choice row ${label} not found`);
  }
  return found;
}

async function renderScreen(scope = 'org-1', platform: ReviewerPlatform = 'github') {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(ComputeScreen, { scope, platform }));
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

beforeEach(() => {
  config.isLoading = false;
  config.isError = false;
  config.isFetching = false;
  config.fetchStatus = 'idle';
  config.data = null;
  config.refetch.mockReset();
  offers.isLoading = false;
  offers.isError = false;
  offers.isFetching = false;
  offers.fetchStatus = 'idle';
  offers.data = null;
  offers.refetch.mockReset();
  offers.calls.length = 0;
  saveMutation.mutateAsync.mockReset();
  saveMutation.mutateAsync.mockResolvedValue({ success: true });
  popOnce.mockReset();
  header.length = 0;
});

describe('ComputeScreen states', () => {
  it('paints the loading skeleton while the config and offers reads settle', async () => {
    config.fetchStatus = 'fetching';
    offers.fetchStatus = 'fetching';

    const renderer = await renderScreen();

    expect(renderer.root.findAllByType('RowSkeleton' as never).length).toBeGreaterThan(0);
    expect(renderer.root.findAllByType('ChoiceRow' as never)).toHaveLength(0);
    expect(renderer.root.findAllByType('EmptyState' as never)).toHaveLength(0);
  });

  it('paints a retryable QueryError when the offers read fails', async () => {
    config.data = makeConfig();
    offers.isError = true;

    const renderer = await renderScreen();
    const error = renderer.root.findByType('QueryError' as never);

    expect(error.props.title).toBe(i18n.t('codeReviewer.compute.couldNotLoad'));
    expect(error.props.variant).toBe('server');
    expect(typeof error.props.onRetry).toBe('function');
  });

  it('paints the empty state when the organization has no offers and no saved allocation', async () => {
    config.data = makeConfig();
    offers.data = { enabled: true, options: [] };

    const renderer = await renderScreen();

    expect(renderer.root.findByType('EmptyState' as never).props.title).toBe(
      i18n.t('codeReviewer.compute.emptyTitle')
    );
  });

  it('paints the eligible choices, excludes Kilo-hosted containers, and disables unavailable offers', async () => {
    config.data = makeConfig({ sandboxAllocation: 'aws-ec2-4g' });
    offers.data = offersFixture;

    const renderer = await renderScreen();
    const rows = choiceRows(renderer);
    const labels = rows.map(candidate => candidate.label);

    expect(labels).toEqual([
      i18n.t('codeReviewer.compute.kiloDefault'),
      'AWS EC2 · 2 vCPU · 4 GiB',
      'AWS EC2 · 2 vCPU · 8 GiB',
    ]);
    expect(labels).not.toContain('Cloudflare Containers · 2 vCPU · 8 GiB');
    expect(rows[1]?.selected).toBe(true);
    expect(rows[2]?.disabled).toBe(true);
    expect(rows[2]?.description).toBe('AWS compute is not enabled for this repository');
    expect(header.at(-1)?.subtitle).toBe('Drain Labs');
  });

  it('saves the selected allocation and dismisses only on success', async () => {
    config.data = makeConfig({ sandboxAllocation: null });
    offers.data = offersFixture;

    const renderer = await renderScreen();
    const target = row(renderer, 'AWS EC2 · 2 vCPU · 4 GiB');

    await act(async () => {
      target.onPress?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(saveMutation.mutateAsync).toHaveBeenCalledWith({ sandboxAllocation: 'aws-ec2-4g' });
    expect(popOnce).toHaveBeenCalledTimes(1);
  });

  it('keeps an unavailable saved allocation visible with its reason and clears it with Kilo default', async () => {
    config.data = makeConfig({ sandboxAllocation: 'cloudflare-containers-standard-3' });
    offers.data = offersFixture;

    const renderer = await renderScreen();
    const saved = row(renderer, 'Cloudflare Containers · 2 vCPU · 8 GiB');
    const savedReason = i18n.t('codeReviewer.compute.reason.kiloHosted');

    expect(saved.selected).toBe(true);
    expect(saved.disabled).toBe(true);
    expect(saved.description).toBe(savedReason);
    expect(
      renderer.root.findAllByType('AccessibleStatus' as never).map(node => node.props.message)
    ).toContain(i18n.t('codeReviewer.compute.savedUnavailable', { reason: savedReason }));

    const kiloDefault = row(renderer, i18n.t('codeReviewer.compute.kiloDefault'));
    await act(async () => {
      kiloDefault.onPress?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(saveMutation.mutateAsync).toHaveBeenCalledWith({ sandboxAllocation: null });
    expect(popOnce).toHaveBeenCalledTimes(1);
  });

  it('keeps a saved allocation that is no longer offered visible and clearable', async () => {
    config.data = makeConfig({ sandboxAllocation: 'vercel-small' });
    offers.data = { enabled: true, options: [aws('c7i.large')] };

    const renderer = await renderScreen();
    const saved = row(renderer, 'vercel-small');

    expect(saved.selected).toBe(true);
    expect(saved.disabled).toBe(true);
    expect(saved.description).toBe(i18n.t('codeReviewer.compute.reason.notOffered'));
  });
});

describe('ComputeScreen personal scope', () => {
  it('renders the invalid-route state and never queries offers for personal scopes', async () => {
    const renderer = await renderScreen('personal');

    expect(renderer.root.findAllByType('InvalidRouteState' as never)).toHaveLength(1);
    expect(offers.calls).toEqual([]);
    expect(saveMutation.mutateAsync).not.toHaveBeenCalled();
  });
});
