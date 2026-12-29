/* eslint-disable max-lines -- pure helper contract suite covers eligibility, labels, notice kinds, rate planning, and formatting together */
import { describe, expect, it } from 'vitest';

import {
  computePolicyLabel,
  findReviewComputeOption,
  formatHourlyRate,
  formatReviewComputeHourlyRate,
  isReviewComputeAllocation,
  KILO_HOSTED_REVIEW_COMPUTE_REASON,
  type ReviewComputeCapabilities,
  reviewComputeChoices,
  reviewComputeNoticeKind,
  type ReviewComputeOption,
  reviewComputeOptionLabel,
  reviewComputeOptionReason,
  reviewComputeRatePlan,
  reviewComputeReasonKey,
  savedReviewComputeChoice,
  savedReviewComputeReason,
  UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON,
} from './code-reviewer-compute';

const aws4g: ReviewComputeOption = {
  allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'c7i.large' },
};
const aws8g: ReviewComputeOption = {
  allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' },
};
const aws8g4vcpu: ReviewComputeOption = {
  allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'c7i.xlarge' },
};
const aws16g: ReviewComputeOption = {
  allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.xlarge' },
};
const containers: ReviewComputeOption = {
  allocation: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
};

const UNAVAILABLE_REASON = 'Connect AWS BYOC in Cloud Agent settings to use AWS compute';

const capabilities: ReviewComputeCapabilities = {
  enabled: true,
  options: [containers, aws8g, { ...aws4g, unavailableReason: UNAVAILABLE_REASON }],
};

describe('isReviewComputeAllocation', () => {
  it.each(['aws-ec2-4g', 'aws-ec2-8g', 'aws-ec2-8g-4vcpu', 'aws-ec2-16g'])(
    'accepts review-eligible BYOC allocation %s',
    allocation => {
      expect(isReviewComputeAllocation(allocation)).toBe(true);
    }
  );

  it.each([
    undefined,
    'cloudflare-containers-standard-3',
    'cloudflare-containers-standard-4',
    'cloudflare-single',
    'vercel-small',
    'not-an-allocation',
  ])('rejects missing or non-review allocation %o', allocation => {
    expect(isReviewComputeAllocation(allocation)).toBe(false);
  });
});

describe('reviewComputeChoices', () => {
  it('lists offered BYOC allocations and keeps an unavailable reason', () => {
    const choices = reviewComputeChoices(capabilities);
    expect(choices.map(choice => choice.allocation)).toEqual(['aws-ec2-8g', 'aws-ec2-4g']);
    expect(choices[1]?.unavailableReason).toContain('AWS BYOC');
    expect(choices[0]?.label).toBe('AWS EC2 · 2 vCPU · 8 GiB');
  });

  it('does not offer Kilo-hosted container sizes for reviews', () => {
    expect(reviewComputeChoices({ enabled: true, options: [containers] })).toEqual([]);
  });

  it('offers nothing when sandbox selection is disabled', () => {
    expect(reviewComputeChoices({ enabled: false, options: [] })).toEqual([]);
  });

  it('labels every review-eligible AWS allocation', () => {
    expect(reviewComputeOptionLabel(aws4g)).toBe('AWS EC2 · 2 vCPU · 4 GiB');
    expect(reviewComputeOptionLabel(aws8g4vcpu)).toBe('AWS EC2 · 4 vCPU · 8 GiB');
    expect(reviewComputeOptionLabel(aws16g)).toBe('AWS EC2 · 4 vCPU · 16 GiB');
  });

  it('finds an offered allocation by its request shape', () => {
    expect(findReviewComputeOption(capabilities, 'aws-ec2-8g')).toBe(aws8g);
    expect(findReviewComputeOption(capabilities, 'aws-ec2-16g')).toBeUndefined();
  });
});

describe('reviewComputeOptionReason', () => {
  it('prefers the offer unavailability reason over the repository reason', () => {
    expect(
      reviewComputeOptionReason({
        ...aws4g,
        unavailableReason: UNAVAILABLE_REASON,
        repositoryUnavailableReason: 'AWS is not enabled for this repository',
      })
    ).toBe(UNAVAILABLE_REASON);
    expect(
      reviewComputeOptionReason({
        ...aws8g,
        repositoryUnavailableReason: 'AWS is not enabled for this repository',
      })
    ).toBe('AWS is not enabled for this repository');
  });

  it('explains Kilo-hosted and unsupported providers', () => {
    expect(reviewComputeOptionReason(containers)).toBe(KILO_HOSTED_REVIEW_COMPUTE_REASON);
    expect(
      reviewComputeOptionReason({
        allocation: { provider: { id: 'vercel', account: 'byoc' }, instanceType: 'small' },
      })
    ).toBe(UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON);
  });
});

describe('savedReviewComputeReason', () => {
  it.each(['aws-ec2-16g', 'vercel-small'])(
    'reports a saved allocation that is no longer offered: %s',
    allocation => {
      expect(savedReviewComputeReason(capabilities, allocation)).toBe(
        'This compute allocation is no longer offered'
      );
    }
  );

  it('reports disabled selection', () => {
    expect(savedReviewComputeReason({ enabled: false, options: [] }, 'aws-ec2-4g')).toBe(
      'Compute selection is not enabled for this organization'
    );
  });

  it('reports the offer reason for an unavailable saved allocation', () => {
    expect(savedReviewComputeReason(capabilities, 'aws-ec2-4g')).toContain('AWS BYOC');
  });

  it('reports the shared reason for a Kilo-hosted container saved allocation', () => {
    expect(savedReviewComputeReason(capabilities, 'cloudflare-containers-standard-3')).toBe(
      KILO_HOSTED_REVIEW_COMPUTE_REASON
    );
  });

  it('keeps a saved ineligible allocation visible with its label and reason', () => {
    const choice = savedReviewComputeChoice(
      capabilities,
      'cloudflare-containers-standard-3',
      KILO_HOSTED_REVIEW_COMPUTE_REASON
    );
    expect(choice.label).toContain('Cloudflare Containers ·');
    expect(choice.unavailableReason).toBe(KILO_HOSTED_REVIEW_COMPUTE_REASON);
  });

  it('keeps a retired saved allocation visible with its raw key', () => {
    const choice = savedReviewComputeChoice(
      capabilities,
      'vercel-small',
      'This compute allocation is no longer offered'
    );
    expect(choice).toEqual({
      allocation: 'vercel-small',
      label: 'vercel-small',
      unavailableReason: 'This compute allocation is no longer offered',
    });
  });
});

describe('reviewComputeNoticeKind', () => {
  it('describes the Kilo default when no allocation is chosen', () => {
    expect(reviewComputeNoticeKind(null, capabilities)).toEqual({ kind: 'default' });
  });

  it('labels the default fallback when selection is disabled', () => {
    expect(reviewComputeNoticeKind('aws-ec2-8g', { enabled: false, options: [] })).toEqual({
      kind: 'fallback',
      reason: 'Compute selection is not enabled for this organization',
    });
  });

  it('labels the default fallback for a Kilo-hosted container size', () => {
    expect(reviewComputeNoticeKind('cloudflare-containers-standard-3', capabilities)).toEqual({
      kind: 'fallback',
      reason: KILO_HOSTED_REVIEW_COMPUTE_REASON,
    });
  });

  it('labels the default fallback for a Kilo-hosted container without an offer reason', () => {
    expect(
      reviewComputeNoticeKind('cloudflare-containers-standard-3', {
        enabled: true,
        options: [containers],
      })
    ).toEqual({ kind: 'fallback', reason: KILO_HOSTED_REVIEW_COMPUTE_REASON });
  });

  it('reports unavailable offer reasons as a fallback', () => {
    expect(reviewComputeNoticeKind('aws-ec2-4g', capabilities)).toEqual({
      kind: 'fallback',
      reason: UNAVAILABLE_REASON,
    });
  });

  it('describes an offered provider-billed allocation', () => {
    expect(reviewComputeNoticeKind('aws-ec2-8g', capabilities)).toEqual({
      kind: 'byoc',
      label: 'AWS EC2 · 2 vCPU · 8 GiB',
    });
  });

  it('labels an allocation that left the offers as a fallback', () => {
    expect(reviewComputeNoticeKind('aws-ec2-16g', capabilities)).toEqual({ kind: 'fallback' });
  });

  it('waits for the offers before describing a chosen allocation', () => {
    expect(reviewComputeNoticeKind('aws-ec2-4g', undefined)).toBeUndefined();
  });
});

describe('reviewComputeRatePlan', () => {
  it('schedules both candidate rate queries while offers load', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: 'org-1',
        allocation: 'aws-ec2-8g',
        kind: undefined,
      })
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: true,
      active: undefined,
      allocation: 'aws-ec2-8g',
    });
  });

  it('falls back to the default query for an unrecognized allocation', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: 'org-1',
        allocation: 'aws-8g',
        kind: { kind: 'byoc', label: 'AWS' },
      })
    ).toEqual({
      defaultEnabled: true,
      allocationEnabled: false,
      active: 'default',
    });
  });

  it('keeps only the allocation query active for an offered BYOC allocation', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: 'org-1',
        allocation: 'aws-ec2-8g',
        kind: { kind: 'byoc', label: 'AWS' },
      })
    ).toEqual({
      defaultEnabled: false,
      allocationEnabled: true,
      active: 'allocation',
      allocation: 'aws-ec2-8g',
    });
  });

  it('keeps only the default query active for fallbacks', () => {
    expect(
      reviewComputeRatePlan({
        organizationId: 'org-1',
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
        organizationId: 'org-1',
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

describe('computePolicyLabel and formatting', () => {
  it('labels exempt and shadow policies', () => {
    expect(computePolicyLabel({ policy: 'exempt' })).toBe('Included');
    expect(computePolicyLabel({ policy: 'shadow', admitted: true })).toBe('No charge (rollout)');
    expect(computePolicyLabel({ policy: 'shadow', admitted: false })).toBe('Unavailable');
    expect(computePolicyLabel({ policy: 'charged' })).toBeUndefined();
  });

  it('formats hourly rates for the active locale', () => {
    expect(formatHourlyRate(0.5, 'en')).toBe('$0.50/hr');
    expect(formatReviewComputeHourlyRate(0.5, 'en')).toBe('$0.50/hr');
    expect(formatReviewComputeHourlyRate(0.5, 'de')).toContain('0,50');
  });

  it('maps app-owned reasons to catalog keys', () => {
    expect(reviewComputeReasonKey(KILO_HOSTED_REVIEW_COMPUTE_REASON)).toBe(
      'codeReviewer.compute.reasonKiloHosted'
    );
    expect(reviewComputeReasonKey(UNAVAILABLE_REASON)).toBeUndefined();
  });
});
