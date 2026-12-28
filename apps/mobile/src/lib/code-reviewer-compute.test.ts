import { describe, expect, it } from 'vitest';

import {
  buildReviewComputeChoices,
  type ReviewComputeCapabilities,
  reviewComputeOverviewSubtitle,
} from './code-reviewer-compute';

type Option = ReviewComputeCapabilities['options'][number];

const AWS_4G = {
  provider: { id: 'aws-ec2', account: 'byoc' },
  instanceType: 'c7i.large',
} as const;
const AWS_8G = {
  provider: { id: 'aws-ec2', account: 'byoc' },
  instanceType: 'm7i.large',
} as const;
const CONTAINERS_3 = {
  provider: { id: 'cloudflare-containers', account: 'kilo' },
  instanceType: 'standard-3',
} as const;

function offer(
  allocation: Option['allocation'],
  unavailable?: {
    unavailableReason?: string;
    repositoryUnavailableReason?: string;
  }
): Option {
  return unavailable === undefined ? { allocation } : { allocation, ...unavailable };
}

function capabilities(options: Option[], enabled = true): ReviewComputeCapabilities {
  return { enabled, options } as unknown as ReviewComputeCapabilities;
}

describe('buildReviewComputeChoices', () => {
  it('offers review-capable BYOC allocations with provider and capacity labels', () => {
    const choices = buildReviewComputeChoices(
      capabilities([offer(AWS_4G), offer(AWS_8G), offer(CONTAINERS_3)]),
      null
    );

    expect(choices).toEqual([
      { allocation: 'aws-ec2-4g', label: 'AWS EC2 · 2 vCPU · 4 GiB' },
      { allocation: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
    ]);
  });

  it('keeps an unavailable offer visible with the reason the server reported', () => {
    const choices = buildReviewComputeChoices(
      capabilities([offer(AWS_8G, { unavailableReason: 'This account is paused for compute' })]),
      null
    );

    expect(choices).toEqual([
      {
        allocation: 'aws-ec2-8g',
        label: 'AWS EC2 · 2 vCPU · 8 GiB',
        unavailableReason: {
          kind: 'reported',
          message: 'This account is paused for compute',
        },
      },
    ]);
  });

  it('returns no choices when compute selection is disabled for the organization', () => {
    expect(buildReviewComputeChoices(capabilities([], false), null)).toEqual([]);
  });

  it('does not duplicate a saved allocation that is still offered', () => {
    const choices = buildReviewComputeChoices(capabilities([offer(AWS_8G)]), 'aws-ec2-8g');

    expect(choices).toEqual([{ allocation: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' }]);
  });

  it('keeps a saved allocation that is no longer offered so it can be cleared', () => {
    const choices = buildReviewComputeChoices(capabilities([offer(AWS_4G)]), 'vercel-small');

    expect(choices).toEqual([
      { allocation: 'aws-ec2-4g', label: 'AWS EC2 · 2 vCPU · 4 GiB' },
      {
        allocation: 'vercel-small',
        label: 'vercel-small',
        unavailableReason: { kind: 'not-offered' },
      },
    ]);
  });

  it('keeps a saved Kilo-hosted allocation visible with its review-ineligibility reason', () => {
    const choices = buildReviewComputeChoices(
      capabilities([offer(AWS_4G), offer(CONTAINERS_3)]),
      'cloudflare-containers-standard-3'
    );

    expect(choices).toEqual([
      { allocation: 'aws-ec2-4g', label: 'AWS EC2 · 2 vCPU · 4 GiB' },
      {
        allocation: 'cloudflare-containers-standard-3',
        label: 'Cloudflare Containers · 2 vCPU / 8 GiB',
        unavailableReason: { kind: 'kilo-hosted' },
      },
    ]);
  });

  it('keeps a saved allocation visible with the disabled reason when selection is off', () => {
    const choices = buildReviewComputeChoices(capabilities([], false), 'aws-ec2-8g');

    expect(choices).toEqual([
      {
        allocation: 'aws-ec2-8g',
        label: 'aws-ec2-8g',
        unavailableReason: { kind: 'selection-disabled' },
      },
    ]);
  });
});

describe('reviewComputeOverviewSubtitle', () => {
  it('hides the row when no review compute is offered and nothing is saved', () => {
    expect(
      reviewComputeOverviewSubtitle(capabilities([offer(CONTAINERS_3)]), null, 'Default')
    ).toBe(undefined);
    expect(reviewComputeOverviewSubtitle(undefined, null, 'Default')).toBe(undefined);
  });

  it('hides the row when every offered allocation is unavailable and nothing is saved', () => {
    const unavailable = capabilities([
      offer(AWS_8G, { unavailableReason: 'This account is paused for compute' }),
    ]);

    expect(reviewComputeOverviewSubtitle(unavailable, null, 'Default')).toBe(undefined);
  });

  it('shows the default label when an allocation is offered and nothing is saved', () => {
    expect(reviewComputeOverviewSubtitle(capabilities([offer(AWS_8G)]), null, 'Default')).toBe(
      'Default'
    );
  });

  it('shows the saved allocation label when the saved allocation is offered', () => {
    const live = capabilities([offer(AWS_8G)]);

    expect(reviewComputeOverviewSubtitle(live, 'aws-ec2-8g', 'Default')).toBe(
      'AWS EC2 · 2 vCPU · 8 GiB'
    );
  });

  it('keeps a saved allocation visible even when it is no longer offered', () => {
    const live = capabilities([offer(AWS_4G)]);

    expect(reviewComputeOverviewSubtitle(live, 'vercel-small', 'Default')).toBe('vercel-small');
  });
});
