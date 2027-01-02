import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import type {
  CodeReviewComputeNotice as CodeReviewComputeNoticeComponent,
  reviewComputeNoticeKind as ReviewComputeNoticeKindFn,
  reviewComputeRatePlan as ReviewComputeRatePlanFn,
} from './CodeReviewComputeNotice';

let CodeReviewComputeNotice: typeof CodeReviewComputeNoticeComponent;
let reviewComputeNoticeKind: typeof ReviewComputeNoticeKindFn;
let reviewComputeRatePlan: typeof ReviewComputeRatePlanFn;

beforeAll(async () => {
  ({ CodeReviewComputeNotice, reviewComputeNoticeKind, reviewComputeRatePlan } =
    await import('./CodeReviewComputeNotice'));
});

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const UNAVAILABLE_REASON = 'Connect AWS BYOC in Cloud Agent settings to use AWS compute';
const KILO_HOSTED_REASON =
  'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.';
const ORGANIZATION_ID = 'test-org';
const OFFERED_ALLOCATION = 'aws-ec2-8g';

const capabilities = {
  enabled: true,
  options: [
    {
      allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
      unavailableReason: KILO_HOSTED_REASON,
    },
    { allocation: getSandboxAllocationRequest('aws-ec2-8g') },
    {
      allocation: getSandboxAllocationRequest('aws-ec2-4g'),
      unavailableReason: UNAVAILABLE_REASON,
    },
  ],
};

type QueryRoute = 'offers' | 'defaultRate' | 'allocationRate';
type RateQueryInput = { organizationId?: string; allocation?: string };

type QueryState = {
  data?: unknown;
  isPending: boolean;
  isError: boolean;
  refetch: jest.Mock<() => Promise<unknown>>;
};

type QueryOptions = {
  __route?: QueryRoute;
  __input?: unknown;
  enabled?: boolean;
};

type QueryCall = {
  route: QueryRoute;
  input: unknown;
  enabled: boolean;
};

let queryStates: Record<QueryRoute, QueryState>;
let queryCalls: QueryCall[];

const defaultRateData = { enabled: true, placement: 'dedicated', hourlyUsd: 0.5 };
const allocationRateData = { enabled: true, placement: 'byoc', hourlyUsd: 0.5 };

const offersQueryOptions = (input: unknown) => ({
  queryKey: ['offers', input],
  __route: 'offers' as const,
  __input: input,
});

const rateQueryOptions = (input: RateQueryInput) => ({
  queryKey: ['rate', input.organizationId ?? null, input.allocation ?? null],
  __route: (input.allocation === undefined ? 'defaultRate' : 'allocationRate') as QueryRoute,
  __input: input,
});

const mockTrpc = {
  organizations: {
    cloudAgentNext: {
      getSandboxSelectionOptions: { queryOptions: offersQueryOptions },
    },
  },
  computeBilling: {
    codeReviewRate: { queryOptions: rateQueryOptions },
  },
};

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptions) => {
    const route = options.__route;
    if (route === undefined) throw new Error('useQuery received an unrouted options object');
    queryCalls.push({ route, input: options.__input, enabled: Boolean(options.enabled) });
    const state = queryStates[route];
    return {
      data: state.data,
      isPending: state.isPending,
      isError: state.isError,
      refetch: state.refetch,
    };
  },
}));

jest.mock('lucide-react', () => ({ Server: () => null }));

function resetQueries(overrides: Partial<Record<QueryRoute, Partial<QueryState>>> = {}): void {
  queryCalls = [];
  queryStates = {
    offers: {
      isPending: true,
      isError: false,
      refetch: jest.fn<() => Promise<unknown>>(),
      ...overrides.offers,
    },
    defaultRate: {
      isPending: false,
      isError: false,
      refetch: jest.fn<() => Promise<unknown>>(),
      ...overrides.defaultRate,
    },
    allocationRate: {
      isPending: false,
      isError: false,
      refetch: jest.fn<() => Promise<unknown>>(),
      ...overrides.allocationRate,
    },
  };
}

function enabledRoutes(): QueryRoute[] {
  return queryCalls
    .filter(call => call.enabled)
    .map(call => call.route)
    .sort();
}

function renderNotice(
  props: {
    organizationId?: string;
    repositoryType?: 'github' | 'gitlab' | 'bitbucket';
    allocation?: string | null;
  } = {}
): string {
  return renderToStaticMarkup(
    createElement(CodeReviewComputeNotice, {
      organizationId: props.organizationId,
      repositoryType: props.repositoryType ?? 'github',
      allocation: props.allocation ?? null,
    })
  );
}

type ButtonElement = ReactElement<{ onClick?: () => void }>;

function findButton(node: ReactNode): ButtonElement | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const button = findButton(child);
      if (button !== undefined) return button;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  if (node.type === 'button') return node as unknown as ButtonElement;
  return findButton((node.props as { children?: ReactNode }).children);
}

describe('reviewComputeNoticeKind', () => {
  it('describes the Kilo default when no allocation is chosen', () => {
    expect(reviewComputeNoticeKind(null, capabilities)).toEqual({ kind: 'default' });
  });

  it('labels the default fallback for a Kilo-hosted container size', () => {
    expect(reviewComputeNoticeKind('cloudflare-containers-standard-3', capabilities)).toEqual({
      kind: 'fallback',
      reason: KILO_HOSTED_REASON,
    });
  });

  it('labels the default fallback for a Kilo-hosted container size without an offer reason', () => {
    expect(
      reviewComputeNoticeKind('cloudflare-containers-standard-3', {
        enabled: true,
        options: [{ allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') }],
      })
    ).toEqual({ kind: 'fallback', reason: KILO_HOSTED_REASON });
  });

  it('prefers the offer unavailability reason over the repository reason', () => {
    const sessionCapabilities = {
      enabled: true,
      options: [
        {
          allocation: getSandboxAllocationRequest('aws-ec2-8g'),
          unavailableReason: UNAVAILABLE_REASON,
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
        {
          allocation: getSandboxAllocationRequest('aws-ec2-4g'),
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
      ],
    };

    expect(reviewComputeNoticeKind('aws-ec2-8g', sessionCapabilities)).toEqual({
      kind: 'fallback',
      reason: UNAVAILABLE_REASON,
    });
    expect(reviewComputeNoticeKind('aws-ec2-4g', sessionCapabilities)).toEqual({
      kind: 'fallback',
      reason: 'AWS is not enabled for this repository',
    });
  });

  it.each(['aws-ec2-8g'] as const)(
    'describes an offered provider-billed allocation: %s',
    allocation => {
      expect(reviewComputeNoticeKind(allocation, capabilities)).toEqual({
        kind: 'byoc',
        label: expect.stringContaining('AWS'),
      });
    }
  );

  it('labels the default fallback with the offer reason when a saved allocation is unavailable', () => {
    expect(reviewComputeNoticeKind('aws-ec2-4g', capabilities)).toEqual({
      kind: 'fallback',
      reason: UNAVAILABLE_REASON,
    });
  });

  it.each(['aws-ec2-16g', 'vercel-large'])(
    'labels the default fallback when the allocation left the offers: %s',
    allocation => {
      expect(reviewComputeNoticeKind(allocation, capabilities)).toEqual({ kind: 'fallback' });
    }
  );

  it('waits for the offers before describing a chosen allocation', () => {
    expect(reviewComputeNoticeKind('aws-ec2-4g', undefined)).toBeUndefined();
  });
});

describe('reviewComputeRatePlan', () => {
  it('schedules both candidate rate queries while offers load', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: OFFERED_ALLOCATION,
        kind: undefined,
      })
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: true,
      active: undefined,
      allocation: OFFERED_ALLOCATION,
    });
  });

  it('keeps only the allocation query active for offered BYOC compute', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: OFFERED_ALLOCATION,
        kind: { kind: 'byoc', label: 'AWS' },
      })
    ).toEqual({
      defaultEnabled: false,
      allocationEnabled: true,
      active: 'allocation',
      allocation: OFFERED_ALLOCATION,
    });
  });

  it('keeps only the default query active for fallbacks', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: 'aws-ec2-4g',
        kind: { kind: 'fallback' },
      })
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: false,
      active: 'default',
      allocation: 'aws-ec2-4g',
    });
  });

  it('schedules only the default query when no allocation is chosen', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: null,
        kind: { kind: 'default' },
      })
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: false,
      active: 'default',
    });
  });

  it('schedules nothing for a saved allocation without an organization', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: undefined,
        allocation: OFFERED_ALLOCATION,
        kind: undefined,
      })
    ).toEqual({
      defaultEnabled: false,
      allocationEnabled: false,
      active: undefined,
      allocation: OFFERED_ALLOCATION,
    });
  });

  it('does not schedule an allocation query for an unrecognized allocation', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: 'not-an-allocation',
        kind: undefined,
      })
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: false,
      active: undefined,
    });
  });
});

describe('CodeReviewComputeNotice queries', () => {
  beforeEach(() => resetQueries());

  it('starts both candidate rate queries in parallel with the offers request', () => {
    resetQueries({
      offers: { isPending: true },
      defaultRate: { data: defaultRateData },
      allocationRate: { data: allocationRateData },
    });

    const html = renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: OFFERED_ALLOCATION,
    });

    expect(html).toBe('');
    expect(enabledRoutes()).toEqual(['allocationRate', 'defaultRate', 'offers']);
    expect(queryCalls.find(call => call.route === 'defaultRate')?.input).toEqual({
      organizationId: ORGANIZATION_ID,
    });
    expect(queryCalls.find(call => call.route === 'allocationRate')?.input).toEqual({
      organizationId: ORGANIZATION_ID,
      allocation: OFFERED_ALLOCATION,
    });
  });

  it('reads the allocation rate and disables the default query when cached offers include the allocation', () => {
    resetQueries({
      offers: { isPending: false, data: capabilities },
      defaultRate: { data: defaultRateData },
      allocationRate: { data: allocationRateData },
    });

    const html = renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: OFFERED_ALLOCATION,
    });

    expect(enabledRoutes()).toEqual(['allocationRate', 'offers']);
    expect(queryCalls.find(call => call.route === 'defaultRate')?.enabled).toBe(false);
    expect(html).toContain('Code reviews use your cloud compute');
    expect(html).not.toContain('Selected compute is unavailable');
  });

  it('renders offered BYOC compute when the active rate omits placement', () => {
    resetQueries({
      offers: { isPending: false, data: capabilities },
      defaultRate: { data: defaultRateData },
      allocationRate: { data: { enabled: true, hourlyUsd: 0.5 } },
    });

    const html = renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: OFFERED_ALLOCATION,
    });

    expect(html).toContain('Code reviews use your cloud compute');
    expect(html).not.toContain('Selected compute is unavailable');
  });

  it('falls back when an offered BYOC rate reports dedicated placement', () => {
    resetQueries({
      offers: { isPending: false, data: capabilities },
      defaultRate: { data: defaultRateData },
      allocationRate: { data: { ...allocationRateData, placement: 'dedicated' } },
    });

    const html = renderNotice({
      organizationId: ORGANIZATION_ID,
      allocation: OFFERED_ALLOCATION,
    });

    expect(html).toContain('Selected compute is unavailable');
    expect(html).not.toContain('Code reviews use your cloud compute');
  });

  it.each(['aws-ec2-4g', 'aws-ec2-16g'])(
    'reads the default rate and disables the allocation query for fallback %s',
    allocation => {
      resetQueries({
        offers: { isPending: false, data: capabilities },
        defaultRate: { data: defaultRateData },
        allocationRate: { data: allocationRateData },
      });

      const html = renderNotice({ organizationId: ORGANIZATION_ID, allocation });

      expect(enabledRoutes()).toEqual(['defaultRate', 'offers']);
      expect(queryCalls.find(call => call.route === 'allocationRate')?.enabled).toBe(false);
      expect(html).toContain('Selected compute is unavailable');
      expect(html).not.toContain('Code reviews use your cloud compute');
    }
  );

  it('runs no allocation-scoped query for an unrecognized allocation and falls back to default', () => {
    resetQueries({
      offers: { isPending: true },
      defaultRate: { data: defaultRateData },
      allocationRate: { data: allocationRateData },
    });

    expect(renderNotice({ organizationId: ORGANIZATION_ID, allocation: 'not-an-allocation' })).toBe(
      ''
    );
    expect(enabledRoutes()).toEqual(['defaultRate', 'offers']);
    expect(
      queryCalls.some(call => (call.input as RateQueryInput | undefined)?.allocation !== undefined)
    ).toBe(false);

    resetQueries({
      offers: { isPending: false, data: capabilities },
      defaultRate: { data: defaultRateData },
      allocationRate: { data: allocationRateData },
    });

    expect(
      renderNotice({ organizationId: ORGANIZATION_ID, allocation: 'not-an-allocation' })
    ).toContain('Selected compute is unavailable');
    expect(enabledRoutes()).toEqual(['defaultRate', 'offers']);
    expect(queryCalls.find(call => call.route === 'allocationRate')).toBeUndefined();
  });

  it.each([
    { scope: 'personal', organizationId: undefined },
    { scope: 'organization', organizationId: ORGANIZATION_ID },
  ])(
    'runs only the default rate query when no allocation is chosen ($scope)',
    ({ organizationId }) => {
      resetQueries({
        offers: { isPending: false, data: capabilities },
        defaultRate: { data: { enabled: true, hourlyUsd: 1.25 } },
        allocationRate: { data: allocationRateData },
      });

      const html = renderNotice({ organizationId });

      expect(enabledRoutes()).toEqual(['defaultRate']);
      expect(queryCalls.find(call => call.route === 'offers')?.enabled).toBe(false);
      const enabledDefaultCalls = queryCalls.filter(
        call => call.route === 'defaultRate' && call.enabled
      );
      expect(enabledDefaultCalls).toHaveLength(1);
      expect(enabledDefaultCalls[0]?.input).toEqual({ organizationId });
      expect(html).toContain('Code reviews use paid Cloud Agents');
    }
  );

  it('runs no queries and renders nothing for a saved allocation without an organization', () => {
    resetQueries({
      offers: { isPending: false, data: capabilities },
      defaultRate: { isError: true },
      allocationRate: { data: allocationRateData },
    });

    const html = renderNotice({ allocation: OFFERED_ALLOCATION });

    expect(html).toBe('');
    expect(queryCalls.every(call => !call.enabled)).toBe(true);
  });

  it('retries the active allocation rate query when BYOC pricing fails', () => {
    resetQueries({
      offers: { isPending: false, data: capabilities },
      defaultRate: { data: defaultRateData },
      allocationRate: { isError: true },
    });

    const tree = CodeReviewComputeNotice({
      organizationId: ORGANIZATION_ID,
      repositoryType: 'github',
      allocation: OFFERED_ALLOCATION,
    });
    const button = findButton(tree);
    if (button === undefined) throw new Error('Missing retry button');
    button.props.onClick?.();

    expect(queryStates.allocationRate.refetch).toHaveBeenCalledTimes(1);
    expect(queryStates.defaultRate.refetch).not.toHaveBeenCalled();
  });

  it('retries the active default rate query when fallback pricing fails', () => {
    resetQueries({
      offers: { isPending: false, data: capabilities },
      defaultRate: { isError: true },
      allocationRate: { data: allocationRateData },
    });

    const tree = CodeReviewComputeNotice({
      organizationId: ORGANIZATION_ID,
      repositoryType: 'github',
      allocation: 'aws-ec2-4g',
    });
    const button = findButton(tree);
    if (button === undefined) throw new Error('Missing retry button');
    button.props.onClick?.();

    expect(queryStates.defaultRate.refetch).toHaveBeenCalledTimes(1);
    expect(queryStates.allocationRate.refetch).not.toHaveBeenCalled();
  });
});
