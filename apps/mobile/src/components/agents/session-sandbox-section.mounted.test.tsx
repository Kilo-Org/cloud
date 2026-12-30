/* eslint-disable max-lines -- one native-query harness covers sandbox polling plus every next-start compute-rate state. */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestRenderer } from '@/test/renderer';
import { i18n } from '@/i18n';
import { type SupportedLanguage } from '@/i18n/languages';
import { isRtlLanguage } from '@/i18n/rtl';
import { isolateLtrBidiText, isolateRtlBidiText } from '@/lib/bidi';
import { formatPrefixedMoney } from '@/lib/format';

import { SessionSandboxSection } from './session-sandbox-section';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn<() => void>(), dialog: null }),
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn<() => void>(), success: vi.fn<() => void>() },
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000', mutedForeground: '#666666' }),
}));

type CapturedQueryOptions = {
  queryKey: readonly unknown[];
  enabled?: boolean;
  retry?: boolean;
  refetchInterval?: (query: { state: { data?: unknown } }) => number | false;
};

const captured = vi.hoisted(() => ({ queries: [] as CapturedQueryOptions[] }));
const holder = vi.hoisted(() => ({
  status: undefined as unknown,
  policy: undefined as unknown,
  rates: undefined as unknown,
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: CapturedQueryOptions) => {
    captured.queries.push(options);
    const key = options.queryKey[0];
    let data: unknown = undefined;
    if (key === 'getSandboxStatus') {
      data = holder.status;
    } else if (key === 'containerPolicy') {
      data = holder.policy;
    } else if (key === 'rates') {
      data = holder.rates;
    }
    return {
      data,
      isError: false,
      isFetching: false,
      isSuccess: data !== undefined,
      refetch: vi.fn<() => void>(),
    };
  },
  useMutation: () => ({ mutate: vi.fn<() => void>(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn<() => Promise<void>>() }),
}));

vi.mock('@/lib/trpc', () => {
  const queries = {
    getSandboxStatus: {
      queryOptions: (input: unknown, options: CapturedQueryOptions): CapturedQueryOptions => ({
        ...options,
        queryKey: ['getSandboxStatus', input],
      }),
    },
    getWorkspaceSnapshotRecovery: {
      queryOptions: (input: unknown, options: CapturedQueryOptions): CapturedQueryOptions => ({
        ...options,
        queryKey: ['getWorkspaceSnapshotRecovery', input],
      }),
      queryKey: () => ['getWorkspaceSnapshotRecovery'],
    },
  };
  const computeBilling = {
    rates: {
      queryOptions: (_input: unknown, options: CapturedQueryOptions): CapturedQueryOptions => ({
        ...options,
        queryKey: ['rates'],
      }),
    },
    containerPolicy: {
      queryOptions: (input: unknown, options: CapturedQueryOptions): CapturedQueryOptions => ({
        ...options,
        queryKey: ['containerPolicy', input],
      }),
    },
  };
  return {
    useTRPC: () => ({
      cloudAgentNext: queries,
      organizations: { cloudAgentNext: queries },
      computeBilling,
    }),
    trpcClient: {
      cloudAgentNext: { removeWorkspaceSnapshot: { mutate: () => Promise.resolve({}) } },
      organizations: {
        cloudAgentNext: { removeWorkspaceSnapshot: { mutate: () => Promise.resolve({}) } },
      },
    },
  };
});

const HOSTED_STATUS = {
  status: 'active',
  provider: 'Cloudflare Containers',
  observedAt: 0,
  detailCode: 'sandbox_ready',
  runtime: {
    sandboxType: 'containers-standard-3',
    kiloCliVersion: null,
    wrapperVersion: null,
    startedAt: null,
    stoppedAt: null,
  },
  inactivityTimeoutMs: null,
  estimatedSleepAt: null,
} as const;

const RATE = {
  instance: 'standard-3',
  skuId: 'test-sandbox-sku',
  hourlyUsd: 12,
  available: true,
} as const;

function perHour(hourlyUsd: number, prefix = ''): string {
  const amount = isolateLtrBidiText(`${prefix}${formatPrefixedMoney(hourlyUsd, i18n.language)}`);
  const phrase = i18n.t('cloudAgent.compute.perHour', { rate: amount });
  const anchored = phrase.replaceAll('/', '/\u200E');
  return isRtlLanguage(i18n.language as SupportedLanguage)
    ? isolateRtlBidiText(anchored)
    : anchored;
}

const PAID_RATE = perHour(12, '~');

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  captured.queries.length = 0;
  holder.status = undefined;
  holder.policy = undefined;
  holder.rates = undefined;
});

function renderSection(organizationId: string | undefined) {
  const element = (
    <SessionSandboxSection
      cloudAgentSessionId="workspace_session"
      organizationId={organizationId}
      startFailed={false}
      isReadOnly={false}
    />
  );
  TestRenderer.act(() => {
    if (renderer) {
      renderer.update(element);
    } else {
      renderer = TestRenderer.create(element);
    }
  });
  return renderer;
}

function query(key: string): CapturedQueryOptions | undefined {
  return captured.queries.find(options => options.queryKey[0] === key);
}

function texts(): string[] {
  const current = renderer;
  if (!current) {
    throw new Error('the section was not mounted');
  }
  return current.root
    .findAll(node => String(node.type) === 'Text')
    .map(node => node.props.children)
    .filter((value): value is string => typeof value === 'string');
}

function hasComputeSection(): boolean {
  const current = renderer;
  if (!current) {
    return false;
  }
  return (
    current.root.findAll(node => node.props.testID === 'session-sandbox-compute-rate').length > 0
  );
}

describe('SessionSandboxSection polling', () => {
  it('polls while the sandbox can still change', () => {
    renderSection(undefined);
    const interval = query('getSandboxStatus')?.refetchInterval;
    if (!interval) {
      throw new Error('the sandbox read did not register a polling interval');
    }

    for (const status of ['active', 'starting', 'stopping', 'unreachable', 'unknown'] as const) {
      expect(interval({ state: { data: { status } } })).toBe(15_000);
    }
  });

  it('stops polling once the status settles', () => {
    renderSection(undefined);
    const interval = query('getSandboxStatus')?.refetchInterval;
    if (!interval) {
      throw new Error('the sandbox read did not register a polling interval');
    }

    for (const status of ['sleeping', 'error'] as const) {
      expect(interval({ state: { data: { status } } })).toBe(false);
    }
  });

  it('polls before the first answer arrives', () => {
    renderSection(undefined);
    const interval = query('getSandboxStatus')?.refetchInterval;
    if (!interval) {
      throw new Error('the sandbox read did not register a polling interval');
    }

    expect(interval({ state: {} })).toBe(15_000);
  });

  it('applies the same rule to the organization-scoped read', () => {
    renderSection('org-a');
    const interval = query('getSandboxStatus')?.refetchInterval;
    if (!interval) {
      throw new Error('the sandbox read did not register a polling interval');
    }

    expect(interval({ state: { data: { status: 'active' } } })).toBe(15_000);
    expect(interval({ state: { data: { status: 'error' } } })).toBe(false);
  });
});

describe('SessionSandboxSection next-start compute rate', () => {
  it('does not read rates or policy and renders no section without a metered sandbox', () => {
    holder.status = { ...HOSTED_STATUS, provider: 'Vercel' };
    holder.policy = { billingMode: 'paid' };
    holder.rates = [RATE];
    renderSection(undefined);

    expect(hasComputeSection()).toBe(false);
    expect(query('rates')?.enabled).toBe(false);
    expect(query('containerPolicy')?.enabled).toBe(false);
    expect(query('containerPolicy')?.retry).toBe(false);
  });

  it('enables both reads for a Kilo-hosted container sandbox', () => {
    holder.status = HOSTED_STATUS;
    holder.policy = { billingMode: 'paid' };
    holder.rates = [RATE];
    renderSection('org-a');

    expect(query('rates')?.enabled).toBe(true);
    expect(query('containerPolicy')?.enabled).toBe(true);
    expect(query('containerPolicy')?.queryKey[1]).toEqual({
      instance: 'standard-3',
      organizationId: 'org-a',
    });
  });

  it('shows the medium sandbox size and approximate paid rate without the upcoming label', () => {
    holder.status = HOSTED_STATUS;
    holder.policy = { billingMode: 'paid' };
    holder.rates = [RATE];
    renderSection(undefined);

    expect(texts()).toContain(i18n.t('cloudAgent.compute.computeAtNextStart'));
    expect(texts()).toContain(i18n.t('cloudAgent.compute.mediumSandbox'));
    expect(texts()).toContain(PAID_RATE);
    expect(texts()).not.toContain(i18n.t('cloudAgent.compute.upcomingComputePrice'));
    expect(texts()).toContain(i18n.t('cloudAgent.compute.idleTimeNote'));
  });

  it('shows the large sandbox size for the standard-4 instance', () => {
    holder.status = {
      ...HOSTED_STATUS,
      runtime: { ...HOSTED_STATUS.runtime, sandboxType: 'containers-standard-4' },
    };
    holder.policy = { billingMode: 'paid' };
    holder.rates = undefined;
    renderSection(undefined);

    expect(texts()).toContain(i18n.t('cloudAgent.compute.largeSandbox'));
  });

  it('shows a compact loading cue without a placeholder dash while pending', () => {
    holder.status = HOSTED_STATUS;
    renderSection(undefined);

    expect(texts()).not.toContain('—');
    expect(texts()).not.toContain(i18n.t('credits.priceUnavailable'));
    const indicators = renderer?.root.findAll(node => String(node.type) === 'ActivityIndicator');
    expect(indicators).toHaveLength(1);
    expect(indicators?.[0]?.props.size).toBe(12);
  });

  it('renders the rate in right-to-left phrase order with the amount isolated', async () => {
    await i18n.changeLanguage('ar');
    try {
      holder.status = HOSTED_STATUS;
      holder.policy = { billingMode: 'paid' };
      holder.rates = [RATE];
      renderSection(undefined);

      expect(texts()).toContain(perHour(12, '~'));

      holder.policy = { billingMode: 'shadow' };
      renderSection(undefined);

      const label = i18n.t('cloudAgent.compute.upcomingComputePrice');
      expect(texts()).toContain(`${label}: ${perHour(12, '~')}`);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('labels a shadow-mode rate without a policy as upcoming', () => {
    holder.status = HOSTED_STATUS;
    holder.policy = { billingMode: 'shadow' };
    holder.rates = [RATE];
    renderSection(undefined);

    expect(texts()).toContain(`${i18n.t('cloudAgent.compute.upcomingComputePrice')}: ${PAID_RATE}`);
  });

  it('shows policy labels ahead of rates', () => {
    holder.status = HOSTED_STATUS;
    holder.policy = { policy: 'exempt', billingMode: 'paid' };
    holder.rates = [RATE];
    renderSection(undefined);

    expect(texts()).toContain(i18n.t('cloudAgent.compute.included'));
    expect(texts()).not.toContain(PAID_RATE);

    holder.policy = { policy: 'shadow', admitted: true, billingMode: 'shadow' };
    holder.rates = undefined;
    renderSection(undefined);
    expect(texts()).toContain(i18n.t('cloudAgent.compute.noChargeRollout'));

    holder.policy = { policy: 'shadow', admitted: false, billingMode: 'shadow' };
    holder.rates = [RATE];
    renderSection(undefined);
    expect(texts()).toContain(i18n.t('agentChat.modelSelector.unavailable'));
    expect(texts()).not.toContain(PAID_RATE);
  });

  it('never paints an unavailable rate as a numeric charge', () => {
    holder.status = HOSTED_STATUS;
    holder.policy = { billingMode: 'paid' };
    holder.rates = [{ ...RATE, available: false }];
    renderSection(undefined);

    expect(texts()).toContain(i18n.t('credits.priceUnavailable'));
    expect(texts()).not.toContain(PAID_RATE);
  });
});
