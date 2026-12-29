import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import {
  findReviewComputeOption,
  isReviewComputeAllocation,
  reviewComputeChoices,
  reviewComputeChoicesWithSaved,
  reviewComputeOptionLabel,
  reviewComputeOptionReason,
  reviewComputeOverviewSubtitle,
  savedReviewComputeChoice,
  savedReviewComputeReason,
  shouldShowReviewComputeRow,
} from './code-reviewer-compute';

type Capabilities = NonNullable<Parameters<typeof reviewComputeChoices>[0]>;
type Option = Capabilities['options'][number];
type TestOption = {
  allocation: Option['allocation'];
  unavailableReason?: string;
  repositoryUnavailableReason?: string;
};

function aws(
  instanceType: 'c7i.large' | 'm7i.large' | 'c7i.xlarge' | 'm7i.xlarge'
): Option['allocation'] {
  return { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType };
}

function containers(instanceType: 'standard-3' | 'standard-4'): Option['allocation'] {
  return { provider: { id: 'cloudflare-containers', account: 'kilo' }, instanceType };
}

function capabilities(options: TestOption[], enabled = true): Capabilities {
  return { enabled, options };
}

describe('isReviewComputeAllocation', () => {
  it('admits selectable BYOC AWS allocations', () => {
    for (const allocation of [
      'aws-ec2-4g',
      'aws-ec2-8g',
      'aws-ec2-8g-4vcpu',
      'aws-ec2-16g',
    ] as const) {
      expect(isReviewComputeAllocation(allocation)).toBe(true);
    }
  });

  it('excludes Kilo-hosted container sizes and non-selectable allocations', () => {
    for (const allocation of [
      'cloudflare-containers-standard-3',
      'cloudflare-containers-standard-4',
      'vercel-small',
      'vercel-large',
      'cloudflare-single',
      'isolated-standard',
      'unknown-allocation',
      undefined,
    ]) {
      expect(isReviewComputeAllocation(allocation)).toBe(false);
    }
  });
});

describe('reviewComputeChoices', () => {
  it('lists eligible offers, keeps unavailable reasons, and excludes container sizes', () => {
    const choices = reviewComputeChoices(
      capabilities([
        { allocation: containers('standard-3') },
        {
          allocation: aws('c7i.large'),
          unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
        },
        { allocation: aws('m7i.large') },
      ])
    );

    expect(choices.map(choice => choice.allocation)).toEqual(['aws-ec2-4g', 'aws-ec2-8g']);
    expect(choices.map(choice => choice.label)).toEqual([
      'AWS EC2 · 2 vCPU · 4 GiB',
      'AWS EC2 · 2 vCPU · 8 GiB',
    ]);
    expect(choices[0]?.unavailableReason).toBe(
      'Connect AWS BYOC in Cloud Agent settings to use AWS compute'
    );
    expect(choices[1]?.unavailableReason).toBeUndefined();
  });

  it('prefers the offer reason over the repository reason', () => {
    const choices = reviewComputeChoices(
      capabilities([
        {
          allocation: aws('c7i.large'),
          unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
        {
          allocation: aws('m7i.large'),
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
      ])
    );

    expect(choices.map(choice => choice.unavailableReason)).toEqual([
      'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
      'AWS is not enabled for this repository',
    ]);
  });

  it('returns no choices when sandbox selection is disabled', () => {
    expect(reviewComputeChoices(capabilities([{ allocation: aws('m7i.large') }], false))).toEqual(
      []
    );
    expect(reviewComputeChoices(undefined)).toEqual([]);
  });

  it('labels AWS and container options with their provider and capacity', () => {
    expect(reviewComputeOptionLabel({ allocation: aws('c7i.xlarge') })).toBe(
      'AWS EC2 · 4 vCPU · 8 GiB'
    );
    expect(reviewComputeOptionLabel({ allocation: aws('m7i.xlarge') })).toBe(
      'AWS EC2 · 4 vCPU · 16 GiB'
    );
    expect(reviewComputeOptionLabel({ allocation: containers('standard-3') })).toBe(
      'Cloudflare Containers · 2 vCPU / 8 GiB'
    );
    expect(reviewComputeOptionLabel({ allocation: containers('standard-4') })).toBe(
      'Cloudflare Containers · 4 vCPU / 12 GiB'
    );
  });
});

describe('reviewComputeOptionReason', () => {
  it('reports the Kilo-hosted reason for container sizes', () => {
    expect(reviewComputeOptionReason({ allocation: containers('standard-3') })).toBe(
      i18n.t('codeReviewer.compute.reasons.kiloHosted')
    );
  });

  it('reports no reason for an offered eligible allocation', () => {
    expect(reviewComputeOptionReason({ allocation: aws('m7i.large') })).toBeUndefined();
  });
});

describe('savedReviewComputeReason and savedReviewComputeChoice', () => {
  const offered = capabilities([
    { allocation: aws('c7i.large') },
    { allocation: aws('m7i.large'), unavailableReason: 'AWS BYOC is not connected' },
    { allocation: containers('standard-3') },
  ]);

  it('returns undefined when capabilities have not settled', () => {
    expect(savedReviewComputeReason(undefined, 'aws-ec2-8g')).toBeUndefined();
  });

  it('reports disabled compute selection', () => {
    expect(savedReviewComputeReason(capabilities([], false), 'aws-ec2-8g')).toBe(
      i18n.t('codeReviewer.compute.reasons.notEnabled')
    );
  });

  it('reports a saved allocation that is no longer offered', () => {
    expect(savedReviewComputeReason(offered, 'aws-ec2-16g')).toBe(
      i18n.t('codeReviewer.compute.reasons.noLongerOffered')
    );
  });

  it('keeps the offer reason for an unavailable saved allocation', () => {
    expect(savedReviewComputeReason(offered, 'aws-ec2-8g')).toBe('AWS BYOC is not connected');
  });

  it('reports the eligibility reason for a saved ineligible allocation', () => {
    expect(savedReviewComputeReason(offered, 'cloudflare-containers-standard-3')).toBe(
      i18n.t('codeReviewer.compute.reasons.kiloHosted')
    );
  });

  it('labels a saved unoffered allocation with its raw key and reason', () => {
    expect(savedReviewComputeChoice(offered, 'aws-ec2-16g', 'No longer offered')).toEqual({
      allocation: 'aws-ec2-16g',
      label: 'aws-ec2-16g',
      unavailableReason: 'No longer offered',
    });
  });

  it('labels a saved ineligible allocation from its capability option', () => {
    expect(
      savedReviewComputeChoice(
        offered,
        'cloudflare-containers-standard-3',
        i18n.t('codeReviewer.compute.reasons.kiloHosted')
      )
    ).toEqual({
      allocation: 'cloudflare-containers-standard-3',
      label: 'Cloudflare Containers · 2 vCPU / 8 GiB',
      unavailableReason: i18n.t('codeReviewer.compute.reasons.kiloHosted'),
    });
  });

  it('finds a capability option by canonical allocation key', () => {
    expect(findReviewComputeOption(offered, 'aws-ec2-8g')?.allocation).toEqual(aws('m7i.large'));
    expect(findReviewComputeOption(offered, 'aws-ec2-16g')).toBeUndefined();
  });
});

describe('reviewComputeChoicesWithSaved', () => {
  const offered = capabilities([
    { allocation: aws('c7i.large') },
    { allocation: containers('standard-3') },
  ]);

  it('appends a saved allocation that is not already a choice', () => {
    const choices = reviewComputeChoicesWithSaved(offered, 'aws-ec2-16g');

    expect(choices.map(choice => choice.allocation)).toEqual(['aws-ec2-4g', 'aws-ec2-16g']);
    expect(choices[1]?.unavailableReason).toBe(
      i18n.t('codeReviewer.compute.reasons.noLongerOffered')
    );
  });

  it('does not duplicate a saved allocation that is already a choice', () => {
    expect(
      reviewComputeChoicesWithSaved(offered, 'aws-ec2-4g').map(choice => choice.allocation)
    ).toEqual(['aws-ec2-4g']);
  });

  it('keeps a saved ineligible allocation with its reason', () => {
    const choices = reviewComputeChoicesWithSaved(offered, 'cloudflare-containers-standard-3');

    expect(choices.map(choice => choice.allocation)).toEqual([
      'aws-ec2-4g',
      'cloudflare-containers-standard-3',
    ]);
    expect(choices[1]?.unavailableReason).toBe(i18n.t('codeReviewer.compute.reasons.kiloHosted'));
  });
});

describe('overview compute row helpers', () => {
  it('shows the row when an eligible offer exists or a saved allocation is set', () => {
    const choice = { allocation: 'aws-ec2-4g' as const, label: 'AWS EC2 · 2 vCPU · 4 GiB' };

    expect(shouldShowReviewComputeRow([choice], null)).toBe(true);
    expect(shouldShowReviewComputeRow([], 'aws-ec2-8g')).toBe(true);
    expect(shouldShowReviewComputeRow([], null)).toBe(false);
  });

  it('names Kilo default when nothing is saved and the saved label when one is', () => {
    const choice = { allocation: 'aws-ec2-4g' as const, label: 'AWS EC2 · 2 vCPU · 4 GiB' };

    expect(reviewComputeOverviewSubtitle([choice], null)).toBe(
      i18n.t('codeReviewer.compute.defaultLabel')
    );
    expect(reviewComputeOverviewSubtitle([choice], 'aws-ec2-4g')).toBe('AWS EC2 · 2 vCPU · 4 GiB');
    expect(reviewComputeOverviewSubtitle([], 'aws-ec2-16g')).toBe('aws-ec2-16g');
  });
});
