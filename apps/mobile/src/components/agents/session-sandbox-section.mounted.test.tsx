import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { TestRenderer } from '@/test/renderer';

import { SessionSandboxSection } from './session-sandbox-section';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn<() => void>(), dialog: null }),
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn<() => void>(), success: vi.fn<() => void>() },
}));

type CapturedQueryOptions = {
  queryKey: readonly unknown[];
  refetchInterval?: (query: { state: { data?: unknown } }) => number | false;
};

const captured = vi.hoisted(() => ({ queries: [] as CapturedQueryOptions[] }));

const holder = vi.hoisted(() => ({
  sandboxStatus: undefined as unknown,
  policy: undefined as unknown,
  rates: undefined as
    | readonly { instance: string; hourlyUsd: number | null; available: boolean }[]
    | undefined,
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: CapturedQueryOptions) => {
    captured.queries.push(options);
    let data: unknown = undefined;
    if (options.queryKey[0] === 'getSandboxStatus') {
      data = holder.sandboxStatus;
    } else if (options.queryKey[0] === 'containerPolicy') {
      data = holder.policy;
    }
    return {
      data,
      isError: false,
      isFetching: false,
      isSuccess: false,
      refetch: vi.fn<() => void>(),
    };
  },
  useMutation: () => ({ mutate: vi.fn<() => void>(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn<() => Promise<void>>() }),
}));

vi.mock('@/lib/hooks/use-session-compute', () => ({
  useComputeRates: () => ({ data: holder.rates }),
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

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  captured.queries.length = 0;
  holder.sandboxStatus = undefined;
  holder.policy = undefined;
  holder.rates = undefined;
});

function renderElement(organizationId: string | undefined) {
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
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function renderSection(organizationId: string | undefined) {
  renderElement(organizationId);
  const sandboxQuery = captured.queries.find(options => options.queryKey[0] === 'getSandboxStatus');
  if (!sandboxQuery?.refetchInterval) {
    throw new Error('the sandbox read did not register a polling interval');
  }
  return sandboxQuery.refetchInterval;
}

function sandboxStatus(provider: string, sandboxType: string) {
  return {
    status: 'active',
    provider,
    observedAt: 1_700_000_000_000,
    detailCode: 'sandbox_ready',
    runtime: { sandboxType },
    inactivityTimeoutMs: null,
    estimatedSleepAt: null,
  };
}

function texts(rendered: TestRenderer.ReactTestRenderer): string[] {
  return rendered.root
    .findAllByType('Text' as never)
    .flatMap(node => node.children)
    .filter((child): child is string => typeof child === 'string');
}

function perHour(rate: string): string {
  return i18n.t('cloudAgent.compute.perHour', { rate: isolateLtrBidiText(rate) });
}

describe('SessionSandboxSection polling', () => {
  it('polls while the sandbox can still change', () => {
    const interval = renderSection(undefined);

    for (const status of ['active', 'starting', 'stopping', 'unreachable', 'unknown'] as const) {
      expect(interval({ state: { data: { status } } })).toBe(15_000);
    }
  });

  it('stops polling once the status settles', () => {
    const interval = renderSection(undefined);

    for (const status of ['sleeping', 'error'] as const) {
      expect(interval({ state: { data: { status } } })).toBe(false);
    }
  });

  it('polls before the first answer arrives', () => {
    const interval = renderSection(undefined);

    expect(interval({ state: {} })).toBe(15_000);
  });

  it('applies the same rule to the organization-scoped read', () => {
    const interval = renderSection('org-a');

    expect(interval({ state: { data: { status: 'active' } } })).toBe(15_000);
    expect(interval({ state: { data: { status: 'error' } } })).toBe(false);
  });
});

describe('SessionSandboxSection next-start compute rate', () => {
  it('shows the paid rate for a Cloudflare Containers standard-3 sandbox', () => {
    holder.sandboxStatus = sandboxStatus('Cloudflare Containers', 'containers-standard-3');
    holder.policy = { billingMode: 'paid', policy: 'charged', admitted: true };
    holder.rates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }];

    const rendered = texts(renderElement('org-a'));

    expect(rendered).toContain(i18n.t('agentChat.environment.computeNextStart'));
    expect(rendered).toContain(i18n.t('cloudAgent.compute.mediumSandbox'));
    expect(rendered).toContain(perHour('~$0.18'));
    expect(rendered).not.toContain(i18n.t('agentChat.environment.computeUpcoming'));
  });

  it('keeps rollout policy labels ahead of unresolved rates', () => {
    holder.sandboxStatus = sandboxStatus('Cloudflare Containers', 'containers-standard-4');
    holder.policy = { policy: 'shadow', admitted: true, billingMode: 'shadow' };
    holder.rates = undefined;

    const rendered = texts(renderElement(undefined));

    expect(rendered).toContain(i18n.t('cloudAgent.compute.largeSandbox'));
    expect(rendered).toContain(i18n.t('agentChat.environment.computeNoChargeRollout'));
    expect(rendered).not.toContain(i18n.t('credits.priceUnavailable'));
  });

  it('shows unavailable pricing when a resolved rate cannot be used', () => {
    holder.sandboxStatus = sandboxStatus('Cloudflare Containers', 'containers-standard-3');
    holder.policy = { billingMode: 'paid', policy: 'charged', admitted: true };
    holder.rates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: false }];

    const rendered = texts(renderElement(undefined));

    expect(rendered).toContain(i18n.t('credits.priceUnavailable'));
    expect(rendered).not.toContain(perHour('~$0.18'));
  });

  it('omits the compute rate section for other providers and sandbox classes', () => {
    holder.sandboxStatus = sandboxStatus('Vercel', 'containers-standard-3');
    holder.policy = { billingMode: 'paid', policy: 'charged', admitted: true };
    holder.rates = [{ instance: 'standard-3', hourlyUsd: 0.18, available: true }];
    expect(texts(renderElement(undefined))).not.toContain(
      i18n.t('agentChat.environment.computeNextStart')
    );

    TestRenderer.act(() => {
      renderer?.unmount();
    });
    renderer = undefined;
    holder.sandboxStatus = sandboxStatus('Cloudflare Containers', 'shared');
    expect(texts(renderElement(undefined))).not.toContain(
      i18n.t('agentChat.environment.computeNextStart')
    );
  });
});
