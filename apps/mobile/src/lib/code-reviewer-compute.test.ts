import { describe, expect, it } from 'vitest';

import {
  findReviewComputeOption,
  formatReviewComputeCapacity,
  getReviewComputeAllocation,
  getSandboxAllocationProvider,
  isReviewComputeAllocation,
  KILO_HOSTED_REVIEW_COMPUTE_REASON,
  type ReviewComputeCapabilities,
  reviewComputeChoices,
  reviewComputeChoicesForSaved,
  reviewComputeOptionLabel,
  reviewComputeSummaryLabel,
  savedReviewComputeChoice,
  savedReviewComputeReason,
  shouldShowReviewCompute,
  UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON,
} from './code-reviewer-compute';

const aws4g = {
  provider: { id: 'aws-ec2', account: 'byoc' },
  instanceType: 'c7i.large',
} as const;
const aws8g = {
  provider: { id: 'aws-ec2', account: 'byoc' },
  instanceType: 'm7i.large',
} as const;
const aws8g4 = {
  provider: { id: 'aws-ec2', account: 'byoc' },
  instanceType: 'c7i.xlarge',
} as const;
const aws16g = {
  provider: { id: 'aws-ec2', account: 'byoc' },
  instanceType: 'm7i.xlarge',
} as const;
const containers3 = {
  provider: { id: 'cloudflare-containers', account: 'kilo' },
  instanceType: 'standard-3',
} as const;

function capabilities(
  options: ReviewComputeCapabilities['options'],
  enabled = true
): ReviewComputeCapabilities {
  return { enabled, options };
}

describe('shared review compute reasons', () => {
  it('keeps the published reason sentences', () => {
    expect(KILO_HOSTED_REVIEW_COMPUTE_REASON).toContain('Kilo-hosted container sizes');
    expect(UNSUPPORTED_REVIEW_COMPUTE_PROVIDER_REASON).toContain(
      'This compute provider is not available for code reviews.'
    );
  });
});

describe('isReviewComputeAllocation', () => {
  it.each(['aws-ec2-4g', 'aws-ec2-8g', 'aws-ec2-8g-4vcpu', 'aws-ec2-16g'] as const)(
    'accepts the review-ready BYOC allocation %s',
    allocation => {
      expect(isReviewComputeAllocation(allocation)).toBe(true);
    }
  );

  it.each([
    'cloudflare-containers-standard-3',
    'cloudflare-containers-standard-4',
    'cloudflare-single',
    'cloudflare-shared',
    'isolated-standard',
    'vercel-small',
    'vercel-large',
    undefined,
  ] as const)('rejects the Kilo-hosted or retired allocation %s', allocation => {
    expect(isReviewComputeAllocation(allocation)).toBe(false);
  });
});

describe('reviewComputeChoices', () => {
  it('lists offered BYOC allocations and keeps an unavailable reason', () => {
    const choices = reviewComputeChoices(
      capabilities([
        { allocation: containers3 },
        {
          allocation: aws4g,
          unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
        },
      ])
    );
    expect(choices.map(choice => choice.allocation)).toEqual(['aws-ec2-4g']);
    expect(choices[0]?.unavailableReason).toContain('AWS BYOC');
  });

  it('prefers the offer unavailability reason over the repository reason', () => {
    const choices = reviewComputeChoices(
      capabilities([
        {
          allocation: aws4g,
          unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
        {
          allocation: aws8g,
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
      ])
    );

    expect(choices.map(choice => choice.unavailableReason)).toEqual([
      'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
      'AWS is not enabled for this repository',
    ]);
  });

  it('does not offer Kilo-hosted container sizes for reviews', () => {
    expect(reviewComputeChoices(capabilities([{ allocation: containers3 }]))).toEqual([]);
  });

  it('offers nothing when sandbox selection is disabled', () => {
    expect(reviewComputeChoices(capabilities([{ allocation: aws4g }], false))).toEqual([]);
  });

  it('formats the provider and capacity label', () => {
    const [choice] = reviewComputeChoices(
      capabilities([{ allocation: aws4g }, { allocation: containers3 }])
    );
    expect(choice?.label).toBe('AWS EC2 · 2 vCPU · 4 GiB');
    expect(reviewComputeOptionLabel({ allocation: aws8g })).toBe('AWS EC2 · 2 vCPU · 8 GiB');
    expect(reviewComputeOptionLabel({ allocation: aws8g4 })).toBe('AWS EC2 · 4 vCPU · 8 GiB');
    expect(reviewComputeOptionLabel({ allocation: aws16g })).toBe('AWS EC2 · 4 vCPU · 16 GiB');
    expect(reviewComputeOptionLabel({ allocation: containers3 })).toBe(
      'Cloudflare Containers · 2 vCPU · 8 GiB'
    );
  });

  it('maps option requests back to their allocation key', () => {
    expect(getReviewComputeAllocation(aws8g)).toBe('aws-ec2-8g');
    expect(getReviewComputeAllocation(containers3)).toBe('cloudflare-containers-standard-3');
    expect(formatReviewComputeCapacity(aws16g)).toBe('4 vCPU · 16 GiB');
    expect(getSandboxAllocationProvider('aws-ec2-8g')).toBe('aws-ec2');
    expect(findReviewComputeOption(capabilities([{ allocation: aws4g }]), 'aws-ec2-4g')).toEqual({
      allocation: aws4g,
    });
  });
});

describe('savedReviewComputeReason', () => {
  const current = capabilities([{ allocation: aws4g }]);

  it.each(['aws-ec2-8g', 'vercel-small'] as const)(
    'reports a saved allocation that is no longer offered: %s',
    allocation => {
      expect(savedReviewComputeReason(current, allocation)).toBe(
        'This compute allocation is no longer offered'
      );
    }
  );

  it('reports disabled selection', () => {
    expect(savedReviewComputeReason(capabilities([], false), 'aws-ec2-4g')).toBe(
      'Compute selection is not enabled for this organization'
    );
  });

  it('reports the offer reason for an unavailable saved allocation', () => {
    expect(
      savedReviewComputeReason(
        capabilities([
          {
            allocation: aws4g,
            unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
          },
        ]),
        'aws-ec2-4g'
      )
    ).toContain('AWS BYOC');
  });

  it('keeps a saved ineligible allocation visible with its label and reason', () => {
    const reason = savedReviewComputeReason(
      capabilities([{ allocation: containers3 }]),
      'cloudflare-containers-standard-3'
    );
    const choice = savedReviewComputeChoice(
      capabilities([{ allocation: containers3 }]),
      'cloudflare-containers-standard-3',
      reason
    );

    expect(choice.label).toBe('Cloudflare Containers · 2 vCPU · 8 GiB');
    expect(choice.unavailableReason).toContain('Kilo-hosted container sizes');
  });

  it('uses the raw allocation key when the saved value is not in capabilities', () => {
    const choice = savedReviewComputeChoice(
      current,
      'vercel-small',
      'This compute allocation is no longer offered'
    );
    expect(choice.label).toBe('vercel-small');
    expect(choice.unavailableReason).toBe('This compute allocation is no longer offered');
  });
});

describe('reviewComputeChoicesForSaved', () => {
  it('appends a saved allocation that is no longer offered as a disabled choice', () => {
    const choices = reviewComputeChoicesForSaved(
      capabilities([{ allocation: aws4g }]),
      'aws-ec2-8g'
    );
    expect(choices.map(choice => choice.allocation)).toEqual(['aws-ec2-4g', 'aws-ec2-8g']);
    expect(choices[1]?.unavailableReason).toBe('This compute allocation is no longer offered');
  });

  it('keeps a saved allocation visible when capabilities are unavailable', () => {
    const choices = reviewComputeChoicesForSaved(undefined, 'aws-ec2-8g');
    expect(choices).toEqual([{ allocation: 'aws-ec2-8g', label: 'aws-ec2-8g' }]);
  });
});

describe('reviewComputeSummaryLabel', () => {
  it('reads Kilo default when no allocation is saved', () => {
    expect(reviewComputeSummaryLabel(capabilities([{ allocation: aws4g }]), null)).toBe(
      'Kilo default'
    );
  });

  it('formats the saved allocation when the offer is present', () => {
    expect(reviewComputeSummaryLabel(capabilities([{ allocation: aws4g }]), 'aws-ec2-4g')).toBe(
      'AWS EC2 · 2 vCPU · 4 GiB'
    );
  });

  it('falls back to the raw saved key when the offer is absent', () => {
    expect(reviewComputeSummaryLabel(capabilities([{ allocation: aws4g }]), 'vercel-small')).toBe(
      'vercel-small'
    );
  });
});

describe('shouldShowReviewCompute', () => {
  it('never shows the row on a personal scope', () => {
    expect(
      shouldShowReviewCompute({
        isPersonalScope: true,
        capabilities: capabilities([{ allocation: aws4g }]),
        savedAllocation: null,
      })
    ).toBe(false);
  });

  it('shows the row when an eligible offer exists', () => {
    expect(
      shouldShowReviewCompute({
        isPersonalScope: false,
        capabilities: capabilities([{ allocation: aws4g }]),
        savedAllocation: null,
      })
    ).toBe(true);
  });

  it('hides the row when only Kilo-hosted containers are offered', () => {
    expect(
      shouldShowReviewCompute({
        isPersonalScope: false,
        capabilities: capabilities([{ allocation: containers3 }]),
        savedAllocation: null,
      })
    ).toBe(false);
  });

  it('hides the row when every eligible offer is unavailable', () => {
    expect(
      shouldShowReviewCompute({
        isPersonalScope: false,
        capabilities: capabilities([{ allocation: aws4g, unavailableReason: 'Connect AWS BYOC' }]),
        savedAllocation: null,
      })
    ).toBe(false);
  });

  it('hides the row when the offers read failed and nothing is saved', () => {
    expect(
      shouldShowReviewCompute({
        isPersonalScope: false,
        capabilities: capabilities([{ allocation: aws4g }]),
        savedAllocation: null,
        offersUnavailable: true,
      })
    ).toBe(false);
  });

  it('keeps the row when a saved allocation exists even if offers failed', () => {
    expect(
      shouldShowReviewCompute({
        isPersonalScope: false,
        capabilities: undefined,
        savedAllocation: 'aws-ec2-8g',
        offersUnavailable: true,
      })
    ).toBe(true);
  });
});
