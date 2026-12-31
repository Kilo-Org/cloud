import { describe, expect, it } from 'vitest';
import {
  getSandboxAllocationRequest,
  type SandboxSelectionCapabilities,
} from './sandbox-presentation';
import {
  KILO_HOSTED_REVIEW_COMPUTE_REASON,
  UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON,
  isReviewComputeAllocation,
  resolveCodeReviewComputeNoticeState,
  reviewComputeAllocationReason,
  reviewComputeChoices,
  reviewComputeNoticeKind,
  reviewComputeOptionReason,
  reviewComputePolicy,
  reviewComputePolicyLabel,
  reviewComputeRatePlan,
  savedReviewComputeReason,
} from './review-compute';

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const OFFER_REASON = 'Connect AWS BYOC in Cloud Agent settings to use AWS compute';
const REPO_REASON = 'AWS is not enabled for this repository';

const option = <A extends Parameters<typeof getSandboxAllocationRequest>[0]>(
  allocation: A,
  extra: { unavailableReason?: string; repositoryUnavailableReason?: string } = {}
) => ({ allocation: getSandboxAllocationRequest(allocation), ...extra });

const capabilities = (
  options: SandboxSelectionCapabilities['options'],
  enabled = true
): SandboxSelectionCapabilities => ({ enabled, options });

describe('review compute eligibility', () => {
  it.each(['aws-ec2-4g', 'aws-ec2-8g', 'aws-ec2-8g-4vcpu', 'aws-ec2-16g'] as const)(
    'accepts selectable BYOC allocation %s',
    allocation => {
      expect(isReviewComputeAllocation(allocation)).toBe(true);
      expect(reviewComputeAllocationReason(allocation)).toBeUndefined();
    }
  );

  it.each(['cloudflare-containers-standard-3', 'cloudflare-containers-standard-4'] as const)(
    'refuses hosted allocation %s with the hosted reason',
    allocation => {
      expect(isReviewComputeAllocation(allocation)).toBe(false);
      expect(reviewComputeAllocationReason(allocation)).toBe(KILO_HOSTED_REVIEW_COMPUTE_REASON);
    }
  );

  it.each(['cloudflare-single', 'vercel-small', undefined] as const)(
    'refuses ineligible allocation %s with the unsupported reason',
    allocation => {
      expect(isReviewComputeAllocation(allocation)).toBe(false);
      expect(reviewComputeAllocationReason(allocation)).toBe(
        UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON
      );
    }
  );
});

describe('review compute option reasons', () => {
  it('reports the eligibility reason before an offer reason for ineligible offers', () => {
    expect(
      reviewComputeOptionReason(
        option('cloudflare-containers-standard-3', {
          unavailableReason: 'Server hosted reason',
          repositoryUnavailableReason: REPO_REASON,
        })
      )
    ).toEqual({ kind: 'kilo-hosted' });
    expect(
      reviewComputeOptionReason(
        option('vercel-small', { unavailableReason: 'Server unsupported reason' })
      )
    ).toEqual({ kind: 'unsupported-provider' });
  });

  it('prefers the offer reason over the repository reason for eligible offers', () => {
    expect(
      reviewComputeOptionReason(
        option('aws-ec2-8g', {
          unavailableReason: OFFER_REASON,
          repositoryUnavailableReason: REPO_REASON,
        })
      )
    ).toEqual({ kind: 'offer', message: OFFER_REASON });
    expect(
      reviewComputeOptionReason(option('aws-ec2-4g', { repositoryUnavailableReason: REPO_REASON }))
    ).toEqual({ kind: 'offer', message: REPO_REASON });
    expect(reviewComputeOptionReason(option('aws-ec2-8g'))).toBeUndefined();
  });

  it('keeps only review-eligible offers in review choices', () => {
    const choices = reviewComputeChoices(
      capabilities([
        option('cloudflare-containers-standard-3'),
        option('aws-ec2-4g', { unavailableReason: OFFER_REASON }),
        option('aws-ec2-8g'),
      ])
    );
    expect(choices.map(choice => choice.allocation)).toEqual(['aws-ec2-4g', 'aws-ec2-8g']);
    expect(choices[0]?.unavailableReason).toEqual({ kind: 'offer', message: OFFER_REASON });
    expect(choices[1]?.unavailableReason).toBeUndefined();
  });

  it('reports disabled and not-offered saved allocations distinctly', () => {
    expect(savedReviewComputeReason(capabilities([], false), 'aws-ec2-4g')).toEqual({
      kind: 'disabled',
    });
    expect(savedReviewComputeReason(capabilities([]), 'aws-ec2-4g')).toEqual({
      kind: 'not-offered',
    });
    expect(savedReviewComputeReason(undefined, 'aws-ec2-4g')).toBeUndefined();
  });
});

describe('review compute notice kind', () => {
  const offers = capabilities([
    option('cloudflare-containers-standard-3', { unavailableReason: 'Server hosted reason' }),
    option('aws-ec2-8g'),
    option('aws-ec2-4g', { unavailableReason: OFFER_REASON }),
  ]);

  it('describes the default, offered BYOC, and shared eligibility fallbacks', () => {
    expect(reviewComputeNoticeKind(null, offers)).toEqual({ kind: 'default' });
    expect(reviewComputeNoticeKind('aws-ec2-8g', offers)).toEqual({
      kind: 'byoc',
      label: 'AWS EC2 · 2 vCPU · 8 GiB',
    });
    expect(reviewComputeNoticeKind('cloudflare-containers-standard-3', offers)).toEqual({
      kind: 'fallback',
      reason: { kind: 'kilo-hosted' },
    });
    expect(reviewComputeNoticeKind('aws-ec2-4g', offers)).toEqual({
      kind: 'fallback',
      reason: { kind: 'offer', message: OFFER_REASON },
    });
    expect(reviewComputeNoticeKind('aws-ec2-16g', offers)).toEqual({ kind: 'fallback' });
  });

  it('waits for offers and reports disabled selection', () => {
    expect(reviewComputeNoticeKind('aws-ec2-8g', undefined)).toBeUndefined();
    expect(reviewComputeNoticeKind('aws-ec2-8g', capabilities([], false))).toEqual({
      kind: 'fallback',
      reason: { kind: 'selection-disabled' },
    });
  });
});

describe('review compute rate plan', () => {
  it('schedules both candidates while offers load and one active candidate afterwards', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: 'aws-ec2-8g',
        kind: undefined,
      })
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: true,
      active: undefined,
      allocation: 'aws-ec2-8g',
    });
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc' },
      })
    ).toEqual({
      defaultEnabled: false,
      allocationEnabled: true,
      active: 'allocation',
      allocation: 'aws-ec2-8g',
    });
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
    expect(
      reviewComputeRatePlan({
        organizationId: ORGANIZATION_ID,
        allocation: null,
        kind: { kind: 'default' },
      })
    ).toEqual({ defaultEnabled: true, allocationEnabled: false, active: 'default' });
    expect(
      reviewComputeRatePlan({
        organizationId: undefined,
        allocation: 'aws-ec2-8g',
        kind: undefined,
      })
    ).toEqual({
      defaultEnabled: false,
      allocationEnabled: false,
      active: undefined,
      allocation: 'aws-ec2-8g',
    });
  });
});

describe('review compute billing policy and notice state', () => {
  it('maps billing policy statuses to one policy and label contract', () => {
    expect(reviewComputePolicy({ policy: 'exempt' })).toBe('included');
    expect(reviewComputePolicy({ policy: 'shadow', admitted: true })).toBe('rollout');
    expect(reviewComputePolicy({ policy: 'shadow', admitted: false })).toBe('unavailable');
    expect(reviewComputePolicy({ policy: 'charged', admitted: true })).toBeUndefined();
    expect(reviewComputePolicyLabel({ policy: 'exempt' })).toBe('Included');
    expect(reviewComputePolicyLabel({ policy: 'shadow', admitted: true })).toBe(
      'No charge (rollout)'
    );
    expect(reviewComputePolicyLabel({ policy: 'shadow', admitted: false })).toBe('Unavailable');
    expect(reviewComputePolicyLabel({ policy: 'charged', admitted: true })).toBeUndefined();
  });

  it('resolves policy, paid, fallback, error, and hidden notice states', () => {
    const base = {
      organizationId: ORGANIZATION_ID,
      allocation: null,
      kind: { kind: 'default' as const },
      offers: { isPending: false, isError: false },
      rateError: false,
    };
    expect(
      resolveCodeReviewComputeNoticeState({
        ...base,
        rate: { enabled: true, hourlyUsd: 0.5, policy: 'charged', admitted: true },
      })
    ).toEqual({ kind: 'paid', hourlyUsd: 0.5 });
    expect(
      resolveCodeReviewComputeNoticeState({
        ...base,
        rate: { enabled: false, hourlyUsd: null, policy: 'shadow', admitted: true },
      })
    ).toEqual({ kind: 'policy', policy: 'rollout' });
    expect(
      resolveCodeReviewComputeNoticeState({
        ...base,
        allocation: 'aws-ec2-4g',
        kind: { kind: 'fallback', reason: { kind: 'offer', message: OFFER_REASON } },
        rate: { enabled: true, hourlyUsd: 0.5 },
      })
    ).toEqual({
      kind: 'fallback',
      reason: { kind: 'offer', message: OFFER_REASON },
      rate: { hourlyUsd: 0.5 },
    });
    expect(resolveCodeReviewComputeNoticeState({ ...base, rate: undefined })).toBeNull();
    expect(
      resolveCodeReviewComputeNoticeState({
        ...base,
        kind: { kind: 'byoc', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
        rateError: true,
        rate: undefined,
      })
    ).toEqual({ kind: 'error' });
  });
});
