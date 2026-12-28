import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  normalizeReviewerComputeOptions,
  reviewerComputeAllocationLabel,
  type ReviewerComputeCapabilities,
  type ReviewerComputeOption,
} from '@/lib/code-reviewer-config';

import { useReviewerComputeOptions } from './use-reviewer-compute-options';

const mockState = vi.hoisted(() => ({
  queryInputs: [] as unknown[],
  useQueryOptions: [] as unknown[],
  queryOptionsResult: { queryKey: ['sandboxSelectionOptions'] },
  sentinel: { data: undefined },
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: Record<string, unknown>) => {
    mockState.useQueryOptions.push(options);
    return mockState.sentinel;
  },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      cloudAgentNext: {
        getSandboxSelectionOptions: {
          queryOptions: (input: Record<string, unknown>) => {
            mockState.queryInputs.push(input);
            return mockState.queryOptionsResult;
          },
        },
      },
    },
  }),
}));

type FixtureOption = {
  allocation: {
    provider: { id: 'aws-ec2' | 'cloudflare-containers'; account: 'byoc' | 'kilo' };
    instanceType: string;
  };
  unavailableReason?: string;
  repositoryUnavailableReason?: string;
};

function capabilities(options: FixtureOption[], enabled = true): ReviewerComputeCapabilities {
  return { enabled, options } as unknown as ReviewerComputeCapabilities;
}

beforeEach(() => {
  mockState.queryInputs.length = 0;
  mockState.useQueryOptions.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('normalizeReviewerComputeOptions', () => {
  it('maps offered allocations to allocation keys, labels, and server reasons', () => {
    const options: ReviewerComputeOption[] = normalizeReviewerComputeOptions(
      capabilities([
        {
          allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'c7i.large' },
          unavailableReason: 'AWS compute setup is not ready',
          repositoryUnavailableReason: 'Repository is not enrolled',
        },
        {
          allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' },
          repositoryUnavailableReason: 'Repository is not enrolled',
        },
        {
          allocation: {
            provider: { id: 'cloudflare-containers', account: 'kilo' },
            instanceType: 'standard-3',
          },
          unavailableReason: 'Kilo-hosted container sizes are not available for code reviews',
        },
      ])
    );

    expect(options).toEqual([
      {
        allocation: 'aws-ec2-4g',
        label: 'AWS EC2 · 2 vCPU · 4 GiB',
        unavailableReason: 'AWS compute setup is not ready',
      },
      {
        allocation: 'aws-ec2-8g',
        label: 'AWS EC2 · 2 vCPU · 8 GiB',
        unavailableReason: 'Repository is not enrolled',
      },
    ]);
  });

  it('filters Kilo-hosted cloudflare-containers offers while keeping their saved labels', () => {
    const options = normalizeReviewerComputeOptions(
      capabilities([
        {
          allocation: {
            provider: { id: 'cloudflare-containers', account: 'kilo' },
            instanceType: 'standard-3',
          },
          unavailableReason: 'Kilo-hosted container sizes are not available for code reviews',
        },
        {
          allocation: {
            provider: { id: 'cloudflare-containers', account: 'kilo' },
            instanceType: 'standard-4',
          },
        },
      ])
    );

    expect(options).toEqual([]);
    expect(reviewerComputeAllocationLabel('cloudflare-containers-standard-3')).toBe(
      'Cloudflare Containers · 2 vCPU / 8 GiB'
    );
  });

  it('offers nothing when compute selection is disabled or absent', () => {
    expect(normalizeReviewerComputeOptions(undefined)).toEqual([]);
    expect(normalizeReviewerComputeOptions(capabilities([], false))).toEqual([]);
  });

  it('falls back to the raw allocation for an unknown label', () => {
    expect(reviewerComputeAllocationLabel('aws-ec2-4g')).toBe('AWS EC2 · 2 vCPU · 4 GiB');
    expect(reviewerComputeAllocationLabel('retired-allocation')).toBe('retired-allocation');
  });

  it('resolves known allocation labels through the i18n catalog', () => {
    const translate = vi.spyOn(i18n, 't');
    const key = 'codeReviewer.compute.allocationLabels.awsEc2FourGb';

    expect(reviewerComputeAllocationLabel('aws-ec2-4g')).toBe(i18n.t(key));
    expect(translate).toHaveBeenCalledWith(key);
  });
});

describe('useReviewerComputeOptions', () => {
  it('reads review-ready offers for an organization scope', () => {
    const result = useReviewerComputeOptions('org-1');

    expect(result).toBe(mockState.sentinel);
    expect(mockState.queryInputs).toEqual([{ organizationId: 'org-1', capability: 'review' }]);
    expect(mockState.useQueryOptions).toEqual([{ ...mockState.queryOptionsResult, enabled: true }]);
  });

  it('keeps the query disabled on the personal scope', () => {
    useReviewerComputeOptions('personal');

    expect(mockState.useQueryOptions).toEqual([
      { ...mockState.queryOptionsResult, enabled: false },
    ]);
  });
});
