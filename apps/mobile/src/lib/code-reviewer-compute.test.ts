import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';

import {
  type ReviewComputeCapabilities,
  reviewComputeChoices,
  reviewComputeChoicesForSaved,
  reviewComputeSummary,
  savedReviewComputeChoice,
  savedReviewComputeReason,
  shouldShowReviewCompute,
} from './code-reviewer-compute';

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

describe('reviewComputeChoices', () => {
  it('lists eligible BYOC offers with their labels and preserves unavailable reasons', () => {
    const capabilities: ReviewComputeCapabilities = {
      enabled: true,
      options: [
        aws('c7i.large'),
        {
          ...aws('m7i.large'),
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
        {
          ...aws('c7i.xlarge'),
          unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
      ],
    };

    expect(reviewComputeChoices(capabilities)).toEqual([
      { allocation: 'aws-ec2-4g', label: 'AWS EC2 · 2 vCPU · 4 GiB' },
      {
        allocation: 'aws-ec2-8g',
        label: 'AWS EC2 · 2 vCPU · 8 GiB',
        unavailableReason: 'AWS is not enabled for this repository',
      },
      {
        allocation: 'aws-ec2-8g-4vcpu',
        label: 'AWS EC2 · 4 vCPU · 8 GiB',
        unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
      },
    ]);
  });

  it('excludes Kilo-hosted container allocations from review choices', () => {
    expect(
      reviewComputeChoices({
        enabled: true,
        options: [containers('standard-3'), containers('standard-4')],
      })
    ).toEqual([]);
  });

  it('offers nothing when sandbox selection is disabled', () => {
    expect(reviewComputeChoices({ enabled: false, options: [] })).toEqual([]);
    expect(reviewComputeChoices(undefined)).toEqual([]);
  });
});

describe('savedReviewComputeReason', () => {
  const capabilities: ReviewComputeCapabilities = {
    enabled: true,
    options: [
      aws('c7i.large'),
      {
        ...aws('m7i.large'),
        unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
      },
    ],
  };

  it('reports a saved allocation that is no longer offered', () => {
    expect(savedReviewComputeReason(capabilities, 'vercel-small')).toBe(
      'This compute allocation is no longer offered.'
    );
  });

  it('reports disabled selection', () => {
    expect(savedReviewComputeReason({ enabled: false, options: [] }, 'aws-ec2-4g')).toBe(
      'Compute selection is not enabled for this organization.'
    );
  });

  it('reports the offer reason for an unavailable saved allocation', () => {
    expect(savedReviewComputeReason(capabilities, 'aws-ec2-8g')).toContain('AWS BYOC');
  });

  it('reports the shared reason for a saved Kilo-hosted container allocation', () => {
    expect(
      savedReviewComputeReason(
        { enabled: true, options: [containers('standard-3')] },
        'cloudflare-containers-standard-3'
      )
    ).toBe(
      'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.'
    );
  });

  it('describes a saved ineligible allocation with its label and reason', () => {
    const reason = savedReviewComputeReason(
      { enabled: true, options: [containers('standard-3')] },
      'cloudflare-containers-standard-3'
    );
    const choice = savedReviewComputeChoice(
      { enabled: true, options: [containers('standard-3')] },
      'cloudflare-containers-standard-3',
      reason
    );

    expect(choice.label).toBe('Cloudflare Containers · 2 vCPU · 8 GiB');
    expect(choice.unavailableReason).toContain('Kilo-hosted container sizes');
  });

  it('keeps a saved allocation that is no longer offered in the choices list', () => {
    const choices = reviewComputeChoicesForSaved(capabilities, 'vercel-small');

    expect(choices.map(choice => choice.allocation)).toEqual([
      'aws-ec2-4g',
      'aws-ec2-8g',
      'vercel-small',
    ]);
    expect(choices.at(-1)?.unavailableReason).toBe('This compute allocation is no longer offered.');
  });

  it('does not duplicate a saved allocation that is still offered', () => {
    expect(
      reviewComputeChoicesForSaved(capabilities, 'aws-ec2-4g').map(choice => choice.allocation)
    ).toEqual(['aws-ec2-4g', 'aws-ec2-8g']);
  });
});

describe('shouldShowReviewCompute', () => {
  it('returns false when an organization has no offers and no saved allocation', () => {
    expect(shouldShowReviewCompute(undefined, null)).toBe(false);
    expect(shouldShowReviewCompute({ enabled: true, options: [] }, null)).toBe(false);
    expect(
      shouldShowReviewCompute({ enabled: true, options: [containers('standard-3')] }, null)
    ).toBe(false);
  });

  it('shows the row when a review-eligible offer exists', () => {
    expect(shouldShowReviewCompute({ enabled: true, options: [aws('c7i.large')] }, null)).toBe(
      true
    );
  });

  it('keeps the row when a saved allocation must remain visible and clearable', () => {
    expect(shouldShowReviewCompute({ enabled: false, options: [] }, 'aws-ec2-4g')).toBe(true);
    expect(shouldShowReviewCompute(undefined, 'vercel-small')).toBe(true);
  });
});

describe('reviewComputeSummary', () => {
  it('reports Kilo default when no allocation is stored', () => {
    expect(reviewComputeSummary({ enabled: true, options: [aws('c7i.large')] }, null)).toBe(
      i18n.t('codeReviewer.compute.kiloDefault')
    );
  });

  it('reports the saved offer label', () => {
    expect(reviewComputeSummary({ enabled: true, options: [aws('c7i.large')] }, 'aws-ec2-4g')).toBe(
      'AWS EC2 · 2 vCPU · 4 GiB'
    );
  });

  it('falls back to the raw saved allocation when it is no longer offered', () => {
    expect(reviewComputeSummary({ enabled: true, options: [] }, 'vercel-small')).toBe(
      'vercel-small'
    );
  });
});
