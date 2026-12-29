/* eslint-disable max-lines -- mounted notice suite pins gating, query planning, copy, and retry across every compute state */
import { type SandboxAllocation } from '@kilocode/app-shared/cloud-agent';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { i18n } from '@/i18n';
import { KILO_HOSTED_REVIEW_COMPUTE_REASON } from '@/lib/code-reviewer-compute';

import { CodeReviewComputeNotice, ComputeNoticeCard } from './compute-notice';

type RateSnapshot = {
  data: unknown;
  isError: boolean;
  isFetching: boolean;
  refetch: Mock<() => void>;
};

const state = vi.hoisted(() => ({
  offers: {
    data: undefined as unknown,
    isPending: false,
    isError: false,
  },
  defaultRate: {
    data: undefined as unknown,
    isError: false,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  },
  allocationRate: {
    data: undefined as unknown,
    isError: false,
    isFetching: false,
    refetch: vi.fn<() => void>(),
  },
  offersCalls: [] as { organizationId?: string; repositoryType: string; enabled?: boolean }[],
  rateCalls: [] as { organizationId?: string; allocation?: string; enabled: boolean }[],
}));

function queryResult(snapshot: RateSnapshot) {
  return {
    data: snapshot.data,
    isPending: false,
    isError: snapshot.isError,
    isFetching: snapshot.isFetching,
    refetch: snapshot.refetch,
  };
}

vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('@/components/ui/card', () => ({
  Card: (props: { children?: ReactNode }) => createElement('CardMock', null, props.children),
}));
vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('TextMock', null, props.children),
}));
vi.mock('@/components/ui/button', () => ({
  Button: (props: { children?: ReactNode; [key: string]: unknown }) =>
    createElement('ButtonMock', props, props.children),
}));
vi.mock('@/lib/hooks/use-code-reviewer-compute', () => ({
  useReviewComputeOffers: (args: {
    organizationId?: string;
    repositoryType: string;
    enabled?: boolean;
  }) => {
    state.offersCalls.push(args);
    return {
      data: args.enabled === false ? undefined : state.offers.data,
      isPending: state.offers.isPending,
      isError: state.offers.isError,
    };
  },
  useCodeReviewRate: (args: { organizationId?: string; allocation?: string; enabled: boolean }) => {
    state.rateCalls.push(args);
    const snapshot = args.allocation === undefined ? state.defaultRate : state.allocationRate;
    return queryResult(snapshot);
  },
}));

const capabilities = {
  enabled: true,
  options: [
    {
      allocation: {
        provider: { id: 'cloudflare-containers', account: 'kilo' },
        instanceType: 'standard-3',
      },
    },
    {
      allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' },
    },
    {
      allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'c7i.large' },
      unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
    },
  ],
};

function reset(
  overrides: {
    offers?: Partial<typeof state.offers>;
    defaultRate?: Partial<RateSnapshot>;
    allocationRate?: Partial<RateSnapshot>;
  } = {}
) {
  state.offersCalls.length = 0;
  state.rateCalls.length = 0;
  state.offers.data = overrides.offers?.data;
  state.offers.isPending = overrides.offers?.isPending ?? false;
  state.offers.isError = overrides.offers?.isError ?? false;
  state.defaultRate.data = overrides.defaultRate?.data;
  state.defaultRate.isError = overrides.defaultRate?.isError ?? false;
  state.defaultRate.isFetching = overrides.defaultRate?.isFetching ?? false;
  state.defaultRate.refetch = overrides.defaultRate?.refetch ?? vi.fn<() => void>();
  state.allocationRate.data = overrides.allocationRate?.data;
  state.allocationRate.isError = overrides.allocationRate?.isError ?? false;
  state.allocationRate.isFetching = overrides.allocationRate?.isFetching ?? false;
  state.allocationRate.refetch = overrides.allocationRate?.refetch ?? vi.fn<() => void>();
}

function render(element: ReactElement) {
  const ref: { current?: TestRenderer.ReactTestRenderer } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(element);
  });
  if (!ref.current) {
    throw new Error('renderer was not created');
  }
  return ref.current;
}

function collectText(node: unknown): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return [];
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return [String(node)];
  }
  if (Array.isArray(node)) {
    return node.flatMap(child => collectText(child));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

function renderNotice(props: {
  organizationId?: string;
  repositoryType?: 'github' | 'gitlab' | 'bitbucket';
  allocation?: SandboxAllocation | null;
}) {
  return render(
    createElement(CodeReviewComputeNotice, {
      organizationId: props.organizationId,
      repositoryType: props.repositoryType ?? 'github',
      allocation: props.allocation ?? null,
    })
  );
}

beforeEach(() => {
  reset();
});

describe('CodeReviewComputeNotice gating and queries', () => {
  it('renders the paid compute card with a locale-formatted hourly rate for the Kilo default', () => {
    reset({
      defaultRate: { data: { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 } },
    });

    const renderer = renderNotice({});
    const text = collectText(renderer.toJSON()).join(' ');

    expect(text).toContain(i18n.t('codeReviewer.compute.noticePaidTitle'));
    expect(text).toContain('$0.50/hr');
    expect(text).toContain(i18n.t('codeReviewer.compute.noticePaidBody'));
    expect(state.offersCalls[0]?.enabled).toBe(false);
    expect(state.rateCalls).toEqual([
      { organizationId: undefined, enabled: true },
      { organizationId: undefined, allocation: undefined, enabled: false },
    ]);
    expect(renderer.root.findAll(node => String(node.type) === 'ButtonMock')).toHaveLength(0);
  });

  it('renders nothing when compute billing is disabled', () => {
    reset({ defaultRate: { data: { enabled: false, hourlyUsd: null } } });
    expect(renderNotice({}).toJSON()).toBeNull();
  });

  it('renders nothing for a selected allocation without an organization', () => {
    reset({
      offers: { data: capabilities },
      defaultRate: { data: { enabled: true, hourlyUsd: 0.5 } },
    });
    const renderer = renderNotice({ allocation: 'aws-ec2-8g' });
    expect(renderer.toJSON()).toBeNull();
    expect(state.rateCalls.every(call => !call.enabled)).toBe(true);
  });

  it('starts both candidate rate queries while offers load and renders nothing', () => {
    reset({ offers: { isPending: true } });
    const renderer = renderNotice({
      organizationId: 'org-1',
      allocation: 'aws-ec2-8g',
    });

    expect(renderer.toJSON()).toBeNull();
    expect(state.offersCalls[0]).toMatchObject({
      organizationId: 'org-1',
      repositoryType: 'github',
      enabled: true,
    });
    expect(state.rateCalls).toEqual([
      { organizationId: 'org-1', enabled: true },
      { organizationId: 'org-1', allocation: 'aws-ec2-8g', enabled: true },
    ]);
  });

  it('renders nothing while selected offers are pending or errored', () => {
    reset({
      offers: { data: capabilities, isPending: true },
      defaultRate: { data: { enabled: true, hourlyUsd: 0.5 } },
    });
    expect(renderNotice({ organizationId: 'org-1', allocation: 'aws-ec2-8g' }).toJSON()).toBeNull();

    reset({
      offers: { data: capabilities, isError: true },
      defaultRate: { data: { enabled: true, hourlyUsd: 0.5 } },
    });
    expect(renderNotice({ organizationId: 'org-1', allocation: 'aws-ec2-8g' }).toJSON()).toBeNull();
  });

  it('reads the allocation rate for an offered BYOC allocation and renders its usage card', () => {
    reset({
      offers: { data: capabilities },
      defaultRate: { data: { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 } },
      allocationRate: { data: { enabled: true, placement: 'byoc', hourlyUsd: 0.5 } },
    });

    const renderer = renderNotice({
      organizationId: 'org-1',
      allocation: 'aws-ec2-8g',
    });
    const text = collectText(renderer.toJSON()).join(' ');

    expect(text).toContain(i18n.t('codeReviewer.compute.noticeByocTitle'));
    expect(text).toContain('AWS EC2 · 2 vCPU · 8 GiB');
    expect(state.rateCalls).toContainEqual({
      organizationId: 'org-1',
      allocation: 'aws-ec2-8g',
      enabled: true,
    });
    expect(state.rateCalls).toContainEqual({
      organizationId: 'org-1',
      allocation: undefined,
      enabled: false,
    });
  });

  it('reports unavailable and retired allocations as falling back to the Kilo default', () => {
    reset({
      offers: { data: capabilities },
      defaultRate: { data: { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 } },
    });
    const unavailable = collectText(
      renderNotice({ organizationId: 'org-1', allocation: 'aws-ec2-4g' }).toJSON()
    ).join(' ');
    expect(unavailable).toContain(i18n.t('codeReviewer.compute.noticeUnavailableTitle'));
    expect(unavailable).toContain('Connect AWS BYOC in Cloud Agent settings to use AWS compute');
    expect(unavailable).toContain(i18n.t('codeReviewer.compute.noticeFallbackDefault'));

    reset({
      offers: { data: capabilities },
      defaultRate: { data: { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 } },
    });
    const retired = collectText(
      renderNotice({ organizationId: 'org-1', allocation: 'aws-ec2-16g' }).toJSON()
    ).join(' ');
    expect(retired).toContain(i18n.t('codeReviewer.compute.noticeUnavailableTitle'));
    expect(retired).toContain(i18n.t('codeReviewer.compute.noticeUnavailableDefault'));
  });

  it('treats an offered BYOC allocation placed on dedicated compute as a fallback', () => {
    reset({
      offers: { data: capabilities },
      allocationRate: { data: { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 } },
    });
    const text = collectText(
      renderNotice({ organizationId: 'org-1', allocation: 'aws-ec2-8g' }).toJSON()
    ).join(' ');
    expect(text).toContain(i18n.t('codeReviewer.compute.noticeUnavailableTitle'));
    expect(text).not.toContain(i18n.t('codeReviewer.compute.noticeByocTitle'));
  });

  it('renders policy labels for exempt and shadow billing', () => {
    reset({
      offers: { data: capabilities },
      defaultRate: { data: { enabled: true, policy: 'exempt', hourlyUsd: 0.5 } },
    });
    expect(collectText(renderNotice({ organizationId: 'org-1' }).toJSON()).join(' ')).toContain(
      i18n.t('codeReviewer.compute.policyIncluded')
    );

    reset({
      offers: { data: capabilities },
      defaultRate: { data: { enabled: true, policy: 'shadow', admitted: true } },
    });
    const rollout = collectText(renderNotice({ organizationId: 'org-1' }).toJSON()).join(' ');
    expect(rollout).toContain(i18n.t('codeReviewer.compute.noticePolicyTitle'));
    expect(rollout).toContain(i18n.t('codeReviewer.compute.policyRollout'));
  });

  it('renders the pricing-unavailable card and retries the active rate query', () => {
    reset({
      offers: { data: capabilities },
      defaultRate: { data: { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 } },
      allocationRate: { isError: true, isFetching: true },
    });
    const renderer = renderNotice({
      organizationId: 'org-1',
      allocation: 'aws-ec2-8g',
    });
    const text = collectText(renderer.toJSON()).join(' ');
    expect(text).toContain(i18n.t('codeReviewer.compute.noticePricingUnavailableTitle'));
    const retry = renderer.root.find(node => String(node.type) === 'ButtonMock');
    expect(retry.props.accessibilityLabel).toBe(i18n.t('common.retry'));
    expect(retry.props.loading).toBe(true);
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(state.allocationRate.refetch).toHaveBeenCalledTimes(1);
    expect(state.defaultRate.refetch).not.toHaveBeenCalled();
  });

  it('falls back to default rate pricing error retry for an unavailable allocation', () => {
    reset({
      offers: { data: capabilities },
      defaultRate: { isError: true },
    });
    const renderer = renderNotice({
      organizationId: 'org-1',
      allocation: 'aws-ec2-4g',
    });
    const retry = renderer.root.find(node => String(node.type) === 'ButtonMock');
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(state.defaultRate.refetch).toHaveBeenCalledTimes(1);
    expect(state.allocationRate.refetch).not.toHaveBeenCalled();
  });

  it('shows a Kilo-hosted fallback reason translated from the shared helper', () => {
    reset({
      offers: { data: capabilities },
      defaultRate: { data: { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 } },
    });
    const text = collectText(
      renderNotice({
        organizationId: 'org-1',
        allocation: 'cloudflare-containers-standard-3',
      }).toJSON()
    ).join(' ');
    expect(text).toContain(i18n.t('codeReviewer.compute.noticeUnavailableTitle'));
    expect(text).toContain(i18n.t('codeReviewer.compute.reasonKiloHosted'));
  });
});

describe('ComputeNoticeCard', () => {
  it('renders a fallback card without any billing or checkout link', () => {
    const renderer = render(
      createElement(ComputeNoticeCard, {
        kind: { kind: 'fallback', reason: KILO_HOSTED_REVIEW_COMPUTE_REASON },
        rate: { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 },
        isError: false,
        onRetry: vi.fn<() => void>(),
      })
    );
    const text = collectText(renderer.toJSON()).join(' ');
    expect(text).toContain(i18n.t('codeReviewer.compute.noticeUnavailableTitle'));
    expect(text).toContain(i18n.t('codeReviewer.compute.reasonKiloHosted'));
    expect(text).toContain('$0.50/hr');
  });
});
