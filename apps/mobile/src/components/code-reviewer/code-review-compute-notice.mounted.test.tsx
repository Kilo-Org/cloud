/* eslint-disable max-lines -- one mounted suite for the compute notice query plan, states and retry actions */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatPrefixedMoney } from '@/lib/format';
import { act, TestRenderer } from '@/test/renderer';

import {
  CodeReviewComputeNoticeCard,
  useCodeReviewComputeNotice,
} from './code-review-compute-notice';

type QueryRoute = 'offers' | 'defaultRate' | 'allocationRate';

type ResultState = {
  data?: unknown;
  isPending?: boolean;
  isError: boolean;
  refetch: ReturnType<typeof vi.fn>;
};

const world = vi.hoisted(() => {
  const offers: ResultState = {
    data: undefined,
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  };
  const defaultRate: ResultState = {
    data: undefined,
    isError: false,
    refetch: vi.fn(),
  };
  const allocationRate: ResultState = {
    data: undefined,
    isError: false,
    refetch: vi.fn(),
  };
  return {
    calls: [] as {
      route: QueryRoute;
      input: unknown;
      enabled: boolean;
      networkMode?: string;
      refetchOnReconnect?: boolean;
    }[],
    routes: { offers, defaultRate, allocationRate },
    notice: null as null | {
      state: unknown;
      isLoading: boolean;
      onRetry: () => void;
    },
  };
});

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: {
    __route?: QueryRoute;
    __input?: unknown;
    enabled?: boolean;
    networkMode?: string;
    refetchOnReconnect?: boolean;
  }) => {
    const route = options.__route;
    if (route === undefined) {
      throw new Error('useQuery received an unrouted options object');
    }
    world.calls.push({
      route,
      input: options.__input,
      enabled: options.enabled === true,
      networkMode: options.networkMode,
      refetchOnReconnect: options.refetchOnReconnect,
    });
    const result = world.routes[route];
    return {
      data: result.data,
      isPending: result.isPending ?? false,
      isError: result.isError,
      refetch: result.refetch,
    };
  },
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      cloudAgentNext: {
        getSandboxSelectionOptions: {
          queryOptions: (input: unknown) => ({
            queryKey: ['offers', input],
            __route: 'offers' as const,
            __input: input,
          }),
        },
      },
    },
    computeBilling: {
      codeReviewRate: {
        queryOptions: (input: { allocation?: string }) => ({
          queryKey: ['rate', input],
          __route:
            input.allocation === undefined ? ('defaultRate' as const) : ('allocationRate' as const),
          __input: input,
        }),
      },
    },
  }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({ Server: 'Server' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000000' }),
}));

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const UNAVAILABLE_REASON = 'Connect AWS BYOC in Cloud Agent settings to use AWS compute';

const CAPABILITIES = {
  enabled: true,
  options: [
    {
      allocation: {
        provider: { id: 'cloudflare-containers', account: 'kilo' },
        instanceType: 'standard-3',
      },
      unavailableReason:
        'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.',
    },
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
      unavailableReason: UNAVAILABLE_REASON,
    },
  ],
};

const PAID_RATE = {
  enabled: true,
  hourlyUsd: 0.5,
  policy: 'charged',
  admitted: true,
  placement: 'dedicated',
};

function expectedHourlyRate(hourlyUsd: number, language = i18n.language): string {
  return i18n.t('cloudAgent.compute.perHour', {
    rate: isolateLtrBidiText(formatPrefixedMoney(hourlyUsd, language)),
  });
}

function expectedComputeLabel(label: string): string {
  return isolateLtrBidiText(label);
}

function resetWorld() {
  world.calls.length = 0;
  world.notice = null;
  world.routes.offers = {
    data: undefined,
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  };
  world.routes.defaultRate = {
    data: undefined,
    isError: false,
    refetch: vi.fn(),
  };
  world.routes.allocationRate = {
    data: undefined,
    isError: false,
    refetch: vi.fn(),
  };
}

function enabledRoutes(): QueryRoute[] {
  return world.calls
    .filter(call => call.enabled)
    .map(call => call.route)
    .sort();
}

function collectText(node: unknown): string[] {
  if (node == null) {
    return [];
  }
  if (typeof node === 'string') {
    return [node];
  }
  if (Array.isArray(node)) {
    return node.flatMap(item => collectText(item));
  }
  if (typeof node === 'object' && 'children' in node) {
    return collectText((node as { children?: unknown }).children);
  }
  return [];
}

function CodeReviewComputeNotice(props: {
  organizationId?: string;
  repositoryType: 'github' | 'gitlab' | 'bitbucket';
  allocation?: string | null;
}) {
  const notice = useCodeReviewComputeNotice(props);
  world.notice = notice;
  if (notice.state === null) {
    return null;
  }
  return createElement(CodeReviewComputeNoticeCard, {
    state: notice.state,
    onRetry: notice.onRetry,
  });
}

async function renderNotice(
  props: {
    organizationId?: string;
    repositoryType?: 'github' | 'gitlab' | 'bitbucket';
    allocation?: string | null;
  } = {}
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(
      createElement(CodeReviewComputeNotice, {
        repositoryType: props.repositoryType ?? 'github',
        ...(props.organizationId === undefined ? {} : { organizationId: props.organizationId }),
        ...(props.allocation === undefined ? {} : { allocation: props.allocation }),
      })
    );
    await Promise.resolve();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

beforeEach(() => {
  resetWorld();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('CodeReviewComputeNotice', () => {
  it('settles every notice query offline instead of staying paused on the skeleton', async () => {
    world.routes.offers.isPending = true;

    const renderer = await renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-8g',
    });

    const enabled = world.calls.filter(call => call.enabled);
    expect(enabled.map(call => call.route).sort()).toEqual([
      'allocationRate',
      'defaultRate',
      'offers',
    ]);
    for (const call of enabled) {
      expect(call.networkMode).toBe('always');
      expect(call.refetchOnReconnect).toBe(true);
    }
    renderer.unmount();
  });

  it('renders paid compute with the formatted hourly rate and no action', async () => {
    world.routes.defaultRate.data = PAID_RATE;

    const renderer = await renderNotice({ organizationId: ORGANIZATION_ID });
    const copy = collectText(renderer.toJSON());

    expect(renderer.root.findAllByType('Card' as never)).toHaveLength(1);
    expect(renderer.root.findAllByType('Server' as never)).toHaveLength(1);
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(0);
    expect(copy).toContain(i18n.t('codeReviewer.computeNotice.paidTitle'));
    expect(copy).toContain(i18n.t('codeReviewer.computeNotice.paidDescription'));
    expect(copy).toContain(
      i18n.t('codeReviewer.computeNotice.paidUsage', { rate: expectedHourlyRate(0.5) })
    );
    expect(copy.join(' ')).not.toMatch(/https?:|checkout|purchase/i);
    renderer.unmount();
  });

  it('states the price is unavailable when the paid rate carries no hourly price', async () => {
    world.routes.defaultRate.data = { enabled: true, hourlyUsd: null };

    const renderer = await renderNotice({ organizationId: ORGANIZATION_ID });
    const copy = collectText(renderer.toJSON());

    expect(copy).toContain(
      i18n.t('codeReviewer.computeNotice.paidUsage', {
        rate: i18n.t('codeReviewer.computeNotice.priceUnavailable'),
      })
    );
    renderer.unmount();
  });

  it('renders nothing when compute billing is disabled', async () => {
    world.routes.defaultRate.data = { enabled: false, hourlyUsd: null };

    const renderer = await renderNotice({ organizationId: ORGANIZATION_ID });

    expect(renderer.toJSON()).toBeNull();
    renderer.unmount();
  });

  it('runs default and allocation rate queries in parallel while offers load', async () => {
    world.routes.offers.isPending = true;

    const renderer = await renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-8g',
    });

    expect(renderer.toJSON()).toBeNull();
    expect(world.notice?.isLoading).toBe(true);
    expect(enabledRoutes()).toEqual(['allocationRate', 'defaultRate', 'offers']);
    expect(world.calls.find(call => call.route === 'defaultRate')?.input).toEqual({
      organizationId: ORGANIZATION_ID,
    });
    expect(world.calls.find(call => call.route === 'allocationRate')?.input).toEqual({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-8g',
    });
    renderer.unmount();
  });

  it('reports loading while the active rate is pending, including fallback rates', async () => {
    world.routes.offers.data = CAPABILITIES;
    world.routes.defaultRate.isPending = true;

    const pending = await renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-4g',
    });

    expect(world.notice?.isLoading).toBe(true);
    pending.unmount();

    resetWorld();
    world.routes.offers.data = CAPABILITIES;
    world.routes.defaultRate.data = PAID_RATE;
    const settled = await renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-4g',
    });

    expect(world.notice?.isLoading).toBe(false);
    expect(settled.toJSON()).not.toBeNull();
    settled.unmount();
  });

  it('renders nothing while a saved allocation has pending or errored offers', async () => {
    world.routes.offers.data = CAPABILITIES;
    world.routes.offers.isPending = true;
    world.routes.allocationRate.data = {
      enabled: false,
      hourlyUsd: null,
      policy: 'exempt',
      admitted: true,
      placement: 'byoc',
    };

    const pending = await renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-8g',
    });
    expect(pending.toJSON()).toBeNull();
    expect(world.notice?.isLoading).toBe(true);
    pending.unmount();

    resetWorld();
    world.routes.offers.data = CAPABILITIES;
    world.routes.offers.isError = true;
    const errored = await renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-8g',
    });
    expect(errored.toJSON()).toBeNull();
    expect(world.notice?.isLoading).toBe(false);
    errored.unmount();
  });

  it('renders nothing for a saved allocation without an organization', async () => {
    const renderer = await renderNotice({ allocation: 'aws-ec2-8g' });

    expect(renderer.toJSON()).toBeNull();
    expect(enabledRoutes()).toEqual([]);
    renderer.unmount();
  });

  it('keeps the hourly rate and BYOC capacity isolated in Arabic copy', async () => {
    await i18n.changeLanguage('ar');
    try {
      world.routes.defaultRate.data = PAID_RATE;
      const paid = await renderNotice({ organizationId: ORGANIZATION_ID });
      expect(collectText(paid.toJSON())).toContain(
        i18n.t('codeReviewer.computeNotice.paidUsage', {
          rate: expectedHourlyRate(0.5, 'ar'),
        })
      );
      paid.unmount();

      resetWorld();
      world.routes.offers.data = CAPABILITIES;
      world.routes.allocationRate.data = {
        enabled: false,
        hourlyUsd: null,
        policy: 'exempt',
        admitted: true,
        placement: 'byoc',
      };
      const byoc = await renderNotice({
        organizationId: ORGANIZATION_ID,
        allocation: 'aws-ec2-8g',
      });
      const label = expectedComputeLabel('AWS EC2 · 2 vCPU · 8 GiB');
      expect(collectText(byoc.toJSON())).toContain(
        i18n.t('codeReviewer.computeNotice.byocDescription', { compute: label })
      );
      byoc.unmount();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('renders BYOC compute naming the provider and capacity', async () => {
    world.routes.offers.data = CAPABILITIES;
    world.routes.defaultRate.data = PAID_RATE;
    world.routes.allocationRate.data = {
      enabled: false,
      hourlyUsd: null,
      policy: 'exempt',
      admitted: true,
      placement: 'byoc',
    };

    const renderer = await renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-8g',
    });
    const copy = collectText(renderer.toJSON());

    expect(enabledRoutes()).toEqual(['allocationRate', 'offers']);
    expect(world.calls.find(call => call.route === 'defaultRate')?.enabled).toBe(false);
    expect(copy).toContain(i18n.t('codeReviewer.computeNotice.byocTitle'));
    expect(copy).toContain(
      i18n.t('codeReviewer.computeNotice.byocDescription', {
        compute: expectedComputeLabel('AWS EC2 · 2 vCPU · 8 GiB'),
      })
    );
    expect(renderer.root.findAllByType('Button' as never)).toHaveLength(0);
    renderer.unmount();
  });

  it('renders the fallback notice with its reason and default rate', async () => {
    world.routes.offers.data = CAPABILITIES;
    world.routes.defaultRate.data = PAID_RATE;
    world.routes.allocationRate.data = {
      enabled: false,
      hourlyUsd: null,
      policy: 'exempt',
      admitted: true,
      placement: 'byoc',
    };

    const renderer = await renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-4g',
    });
    const copy = collectText(renderer.toJSON());

    expect(enabledRoutes()).toEqual(['defaultRate', 'offers']);
    expect(world.calls.find(call => call.route === 'allocationRate')?.enabled).toBe(false);
    expect(copy).toContain(i18n.t('codeReviewer.computeNotice.fallbackTitle'));
    expect(copy).toContain(UNAVAILABLE_REASON);
    expect(copy).toContain(i18n.t('codeReviewer.computeNotice.fallbackRunsOnDefault'));
    expect(copy).toContain(expectedHourlyRate(0.5));
    renderer.unmount();
  });

  it.each([
    ['included', 'policyIncluded'],
    ['rollout', 'policyRollout'],
    ['unavailable', 'policyUnavailable'],
  ] as const)('renders the %s policy status', async (policy, copyKey) => {
    world.routes.defaultRate.data = {
      enabled: false,
      hourlyUsd: null,
      policy: policy === 'included' ? 'exempt' : 'shadow',
      admitted: policy === 'rollout',
    };

    const renderer = await renderNotice({ organizationId: ORGANIZATION_ID });
    const copy = collectText(renderer.toJSON());

    expect(copy).toContain(i18n.t('codeReviewer.computeNotice.policyTitle'));
    expect(copy).toContain(i18n.t(`codeReviewer.computeNotice.${copyKey}`));
    renderer.unmount();
  });

  it('offers retry for a failed rate query and refetches only the active query', async () => {
    world.routes.offers.data = CAPABILITIES;
    world.routes.defaultRate.isError = true;

    const renderer = await renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-4g',
    });
    const copy = collectText(renderer.toJSON());
    const [button] = renderer.root.findAllByType('Button' as never);

    expect(copy).toContain(i18n.t('codeReviewer.computeNotice.errorTitle'));
    expect(copy).toContain(i18n.t('codeReviewer.computeNotice.errorDescription'));
    expect(copy).toContain(i18n.t('common.retry'));
    expect(button).toBeDefined();
    const onPress = button?.props.onPress;
    if (typeof onPress !== 'function') {
      throw new TypeError('Expected the compute notice retry button to have an onPress handler');
    }
    act(() => {
      (onPress as () => void)();
    });
    expect(world.routes.defaultRate.refetch).toHaveBeenCalledTimes(1);
    expect(world.routes.allocationRate.refetch).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('retries the allocation rate query when BYOC pricing fails', async () => {
    world.routes.offers.data = CAPABILITIES;
    world.routes.defaultRate.data = PAID_RATE;
    world.routes.allocationRate.isError = true;

    const renderer = await renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: 'aws-ec2-8g',
    });
    const [button] = renderer.root.findAllByType('Button' as never);

    expect(button).toBeDefined();
    const onPress = button?.props.onPress;
    if (typeof onPress !== 'function') {
      throw new TypeError('Expected the compute notice retry button to have an onPress handler');
    }
    act(() => {
      (onPress as () => void)();
    });
    expect(world.routes.allocationRate.refetch).toHaveBeenCalledTimes(1);
    expect(world.routes.defaultRate.refetch).not.toHaveBeenCalled();
    renderer.unmount();
  });
});
