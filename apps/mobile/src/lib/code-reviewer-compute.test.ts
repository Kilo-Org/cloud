import { describe, expect, it } from 'vitest';

import {
  findReviewComputeOption,
  isReviewComputeAllocation,
  type ReviewComputeCapabilities,
  reviewComputeChoices,
  reviewComputeModel,
  reviewComputeOptionLabel,
  reviewComputeOptionReason,
  savedReviewComputeChoice,
  savedReviewComputeReason,
} from './code-reviewer-compute';

const ALLOCATION_REQUESTS = {
  'aws-ec2-4g': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'c7i.large',
  },
  'aws-ec2-8g': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'm7i.large',
  },
  'aws-ec2-8g-4vcpu': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'c7i.xlarge',
  },
  'aws-ec2-16g': {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'm7i.xlarge',
  },
  'cloudflare-containers-standard-3': {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
} as const;

type TestAllocation = keyof typeof ALLOCATION_REQUESTS;
type TestOption = ReviewComputeCapabilities['options'][number];

function option(
  allocation: TestAllocation,
  extra: Partial<Pick<TestOption, 'unavailableReason' | 'repositoryUnavailableReason'>> = {}
): TestOption {
  return { allocation: ALLOCATION_REQUESTS[allocation], ...extra };
}

function capabilities(
  options: ReviewComputeCapabilities['options'],
  enabled = true
): ReviewComputeCapabilities {
  return { enabled, options };
}

describe('reviewComputeChoices', () => {
  it('lists offered BYOC allocations and keeps their unavailable reasons', () => {
    const choices = reviewComputeChoices(
      capabilities([
        option('aws-ec2-4g', {
          unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
        }),
        option('aws-ec2-8g'),
      ])
    );

    expect(choices).toEqual([
      {
        allocation: 'aws-ec2-4g',
        label: 'AWS EC2 · 2 vCPU · 4 GiB',
        unavailableReason: {
          kind: 'offer',
          message: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
        },
      },
      { allocation: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
    ]);
  });

  it('prefers the offer reason over the repository reason', () => {
    const choices = reviewComputeChoices(
      capabilities([
        option('aws-ec2-4g', {
          unavailableReason: 'Offer-wide reason',
          repositoryUnavailableReason: 'Repository-only reason',
        }),
        option('aws-ec2-8g', { repositoryUnavailableReason: 'Repository-only reason' }),
      ])
    );

    expect(choices.map(choice => choice.unavailableReason)).toEqual([
      { kind: 'offer', message: 'Offer-wide reason' },
      { kind: 'offer', message: 'Repository-only reason' },
    ]);
  });

  it('excludes Kilo-hosted container sizes from selectable review choices', () => {
    expect(
      reviewComputeChoices(
        capabilities([option('cloudflare-containers-standard-3'), option('aws-ec2-8g-4vcpu')])
      ).map(choice => choice.allocation)
    ).toEqual(['aws-ec2-8g-4vcpu']);
  });

  it('offers nothing when sandbox selection is disabled', () => {
    expect(reviewComputeChoices(capabilities([option('aws-ec2-4g')], false))).toEqual([]);
    expect(reviewComputeChoices(undefined)).toEqual([]);
  });
});

describe('isReviewComputeAllocation', () => {
  it('accepts only selectable BYOC AWS EC2 allocations', () => {
    expect(isReviewComputeAllocation('aws-ec2-4g')).toBe(true);
    expect(isReviewComputeAllocation('aws-ec2-8g')).toBe(true);
    expect(isReviewComputeAllocation('aws-ec2-8g-4vcpu')).toBe(true);
    expect(isReviewComputeAllocation('aws-ec2-16g')).toBe(true);
    expect(isReviewComputeAllocation('cloudflare-containers-standard-3')).toBe(false);
    expect(isReviewComputeAllocation('vercel-small')).toBe(false);
    expect(isReviewComputeAllocation(undefined)).toBe(false);
  });
});

describe('findReviewComputeOption', () => {
  it('matches an offered allocation request by its normalized allocation id', () => {
    const offers = capabilities([option('aws-ec2-8g')]);

    expect(findReviewComputeOption(offers, 'aws-ec2-8g')).toEqual(option('aws-ec2-8g'));
    expect(findReviewComputeOption(offers, 'aws-ec2-16g')).toBeUndefined();
  });
});

describe('labels and reasons', () => {
  it('formats the provider and capacity label for BYOC and container offers', () => {
    expect(
      reviewComputeOptionLabel({
        allocation: ALLOCATION_REQUESTS['aws-ec2-16g'],
      })
    ).toBe('AWS EC2 · 4 vCPU · 16 GiB');
    expect(
      reviewComputeOptionLabel({
        allocation: ALLOCATION_REQUESTS['cloudflare-containers-standard-3'],
      })
    ).toBe('Cloudflare Containers · 2 vCPU / 8 GiB');
  });

  it('reports a Kilo-hosted container offer as review-ineligible even with a server reason', () => {
    expect(
      reviewComputeOptionReason({
        allocation: ALLOCATION_REQUESTS['cloudflare-containers-standard-3'],
      })
    ).toEqual({ kind: 'kilo-hosted' });
    expect(
      reviewComputeOptionReason(
        option('cloudflare-containers-standard-3', {
          unavailableReason:
            'Kilo-hosted containers cannot publish pull request reviews. Choose a BYOC allocation.',
          repositoryUnavailableReason: 'Repository-only reason',
        })
      )
    ).toEqual({ kind: 'kilo-hosted' });
    expect(
      reviewComputeOptionReason(
        option('cloudflare-containers-standard-3', {
          repositoryUnavailableReason: 'Repository-only reason',
        })
      )
    ).toEqual({ kind: 'kilo-hosted' });
    expect(
      reviewComputeOptionReason({
        allocation: {
          provider: { id: 'cloudflare-containers', account: 'kilo' },
          instanceType: 'standard-9',
        },
        unavailableReason: 'Server reason',
      })
    ).toEqual({ kind: 'kilo-hosted' });
  });

  it('reports a saved allocation that is no longer offered', () => {
    const offers = capabilities([option('aws-ec2-8g')]);

    expect(savedReviewComputeReason(offers, 'aws-ec2-16g')).toEqual({ kind: 'not-offered' });
    expect(savedReviewComputeReason(offers, 'vercel-small')).toEqual({ kind: 'not-offered' });
  });

  it('reports disabled selection and the offer reason for a saved allocation', () => {
    expect(savedReviewComputeReason(capabilities([], false), 'aws-ec2-4g')).toEqual({
      kind: 'disabled',
    });
    expect(
      savedReviewComputeReason(
        capabilities([option('aws-ec2-4g', { unavailableReason: 'Connect AWS BYOC' })]),
        'aws-ec2-4g'
      )
    ).toEqual({ kind: 'offer', message: 'Connect AWS BYOC' });
    expect(savedReviewComputeReason(undefined, 'aws-ec2-4g')).toBeUndefined();
  });

  it('reports the shared reason for a saved Kilo-hosted allocation', () => {
    expect(
      savedReviewComputeReason(
        capabilities([option('cloudflare-containers-standard-3')]),
        'cloudflare-containers-standard-3'
      )
    ).toEqual({ kind: 'kilo-hosted' });
  });

  it('keeps a saved ineligible allocation visible with its real label and reason', () => {
    const choice = savedReviewComputeChoice(
      capabilities([option('cloudflare-containers-standard-3')]),
      'cloudflare-containers-standard-3',
      { kind: 'kilo-hosted' }
    );

    expect(choice.label).toBe('Cloudflare Containers · 2 vCPU / 8 GiB');
    expect(choice.unavailableReason).toEqual({ kind: 'kilo-hosted' });
  });

  it('labels a saved allocation that is no longer an offer', () => {
    const choice = savedReviewComputeChoice(capabilities([]), 'aws-ec2-16g', {
      kind: 'not-offered',
    });

    expect(choice.label).toBe('AWS EC2 · 4 vCPU · 16 GiB');
    expect(choice.unavailableReason).toEqual({ kind: 'not-offered' });
  });
});

describe('reviewComputeModel', () => {
  it('hides the section when there is no review offer and nothing saved', () => {
    expect(reviewComputeModel(capabilities([]), null)).toEqual({
      choices: [],
      savedChoice: undefined,
      hasOfferedChoice: false,
      visible: false,
    });
    expect(
      reviewComputeModel(capabilities([option('cloudflare-containers-standard-3')]), null).visible
    ).toBe(false);
  });

  it('keeps a saved-but-unoffered allocation in the picker model for clearing', () => {
    const model = reviewComputeModel(capabilities([option('aws-ec2-4g')]), 'aws-ec2-16g');

    expect(model.choices.map(choice => choice.allocation)).toEqual(['aws-ec2-4g', 'aws-ec2-16g']);
    expect(model.savedChoice).toEqual({
      allocation: 'aws-ec2-16g',
      label: 'AWS EC2 · 4 vCPU · 16 GiB',
      unavailableReason: { kind: 'not-offered' },
    });
    expect(model.visible).toBe(true);
  });

  it('keeps a saved-but-ineligible allocation in the model with its real label and reason', () => {
    const model = reviewComputeModel(
      capabilities([option('aws-ec2-4g'), option('cloudflare-containers-standard-3')]),
      'cloudflare-containers-standard-3'
    );

    expect(model.choices.map(choice => choice.allocation)).toEqual([
      'aws-ec2-4g',
      'cloudflare-containers-standard-3',
    ]);
    expect(model.savedChoice).toEqual({
      allocation: 'cloudflare-containers-standard-3',
      label: 'Cloudflare Containers · 2 vCPU / 8 GiB',
      unavailableReason: { kind: 'kilo-hosted' },
    });
    expect(model.hasOfferedChoice).toBe(true);
  });

  it('preserves a saved allocation while offers are unavailable', () => {
    const model = reviewComputeModel(undefined, 'aws-ec2-8g');

    expect(model.choices).toEqual([
      { allocation: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
    ]);
    expect(model.savedChoice?.unavailableReason).toBeUndefined();
    expect(model.hasOfferedChoice).toBe(false);
    expect(model.visible).toBe(true);
  });
});
