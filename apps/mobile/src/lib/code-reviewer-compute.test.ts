import { describe, expect, it } from 'vitest';

import {
  type AWS_EC2_ALLOCATION_META,
  buildReviewComputeChoices,
  findReviewComputeOption,
  formatReviewComputeLabel,
  resolveReviewComputeState,
  type ReviewComputeCapabilities,
  reviewComputeOptionReason,
  savedReviewComputeReason,
} from './code-reviewer-compute';

type Option = ReviewComputeCapabilities['options'][number];
type AwsInstanceType = keyof typeof AWS_EC2_ALLOCATION_META;

function awsOption(
  instanceType: AwsInstanceType,
  reasons: { unavailableReason?: string; repositoryUnavailableReason?: string } = {}
): Option {
  return {
    allocation: {
      provider: { id: 'aws-ec2', account: 'byoc' },
      instanceType,
    },
    ...reasons,
  };
}

function containersOption(
  instanceType: 'standard-3' | 'standard-4',
  reasons: { unavailableReason?: string; repositoryUnavailableReason?: string } = {}
): Option {
  return {
    allocation: {
      provider: { id: 'cloudflare-containers', account: 'kilo' },
      instanceType,
    },
    ...reasons,
  };
}

function capabilities(
  options: Option[],
  { enabled = true }: { enabled?: boolean } = {}
): ReviewComputeCapabilities {
  return { enabled, options };
}

describe('buildReviewComputeChoices', () => {
  it('offers only the selectable AWS EC2 BYOC allocations and excludes Kilo-hosted containers', () => {
    const choices = buildReviewComputeChoices(
      capabilities([
        awsOption('c7i.large'),
        awsOption('m7i.large'),
        awsOption('c7i.xlarge'),
        awsOption('m7i.xlarge'),
        containersOption('standard-3'),
        containersOption('standard-4'),
      ])
    );

    expect(choices).toEqual([
      { allocation: 'aws-ec2-4g', label: 'AWS EC2 · 2 vCPU · 4 GiB' },
      { allocation: 'aws-ec2-8g', label: 'AWS EC2 · 2 vCPU · 8 GiB' },
      { allocation: 'aws-ec2-8g-4vcpu', label: 'AWS EC2 · 4 vCPU · 8 GiB' },
      { allocation: 'aws-ec2-16g', label: 'AWS EC2 · 4 vCPU · 16 GiB' },
    ]);
    expect(choices.some(choice => choice.allocation.startsWith('cloudflare-containers'))).toBe(
      false
    );
  });

  it('returns no choices when selection is disabled', () => {
    expect(
      buildReviewComputeChoices(capabilities([awsOption('m7i.large')], { enabled: false }))
    ).toEqual([]);
    expect(buildReviewComputeChoices(undefined)).toEqual([]);
  });

  it('keeps an offer-reported reason on a choice', () => {
    const choices = buildReviewComputeChoices(
      capabilities([
        awsOption('m7i.large', {
          unavailableReason: 'Provider unavailable',
          repositoryUnavailableReason: 'Repository unsupported',
        }),
      ])
    );

    expect(choices).toEqual([
      {
        allocation: 'aws-ec2-8g',
        label: 'AWS EC2 · 2 vCPU · 8 GiB',
        unavailableReason: 'Provider unavailable',
      },
    ]);
  });
});

describe('reviewComputeOptionReason', () => {
  it('prefers the offer-reported reason over the client eligibility reason', () => {
    expect(
      reviewComputeOptionReason(
        containersOption('standard-3', { repositoryUnavailableReason: 'Repository unsupported' })
      )
    ).toBe('Repository unsupported');
  });

  it('returns undefined for an available AWS EC2 offer', () => {
    expect(reviewComputeOptionReason(awsOption('m7i.large'))).toBeUndefined();
  });

  it('names the client eligibility reason for a Kilo-hosted container option', () => {
    expect(reviewComputeOptionReason(containersOption('standard-3'))).toMatch(/Kilo-hosted/);
  });
});

describe('findReviewComputeOption and savedReviewComputeReason', () => {
  it('finds an AWS offer by its stored allocation name', () => {
    const option = awsOption('m7i.large');
    const offered = capabilities([option]);

    expect(findReviewComputeOption(offered, 'aws-ec2-8g')).toBe(option);
    expect(findReviewComputeOption(offered, 'aws-ec2-16g')).toBeUndefined();
    expect(formatReviewComputeLabel(option)).toBe('AWS EC2 · 2 vCPU · 8 GiB');
  });

  it('explains a saved allocation that is disabled, no longer offered, or unavailable', () => {
    expect(
      savedReviewComputeReason(
        capabilities([awsOption('m7i.large')], { enabled: false }),
        'aws-ec2-8g'
      )
    ).toMatch(/not enabled/);
    expect(savedReviewComputeReason(capabilities([awsOption('m7i.large')]), 'aws-ec2-16g')).toMatch(
      /no longer offered/
    );
    expect(
      savedReviewComputeReason(
        capabilities([
          awsOption('m7i.large', { repositoryUnavailableReason: 'Repository unsupported' }),
        ]),
        'aws-ec2-8g'
      )
    ).toBe('Repository unsupported');
    expect(
      savedReviewComputeReason(capabilities([awsOption('m7i.large')]), 'aws-ec2-8g')
    ).toBeUndefined();
    expect(savedReviewComputeReason(undefined, 'aws-ec2-8g')).toBeUndefined();
  });
});

describe('resolveReviewComputeState', () => {
  const base = { capabilities: undefined, isLoading: false, isError: false };

  it('stays hidden while loading or failing with no saved allocation', () => {
    expect(resolveReviewComputeState({ ...base, savedAllocation: null, isLoading: true })).toEqual({
      status: 'hidden',
    });
    expect(resolveReviewComputeState({ ...base, savedAllocation: null, isError: true })).toEqual({
      status: 'hidden',
    });
  });

  it('stays hidden when no review-capable BYOC offer exists and nothing is saved', () => {
    expect(
      resolveReviewComputeState({
        ...base,
        savedAllocation: null,
        capabilities: capabilities([containersOption('standard-3')]),
      })
    ).toEqual({ status: 'hidden' });
    expect(
      resolveReviewComputeState({
        ...base,
        savedAllocation: null,
        capabilities: capabilities([], { enabled: false }),
      })
    ).toEqual({ status: 'hidden' });
    expect(
      resolveReviewComputeState({
        ...base,
        savedAllocation: null,
        capabilities: capabilities([
          awsOption('m7i.large', { unavailableReason: 'Provider unavailable' }),
        ]),
      })
    ).toEqual({ status: 'hidden' });
  });

  it('shows a loading state for a saved allocation while offers load', () => {
    expect(
      resolveReviewComputeState({
        ...base,
        savedAllocation: 'aws-ec2-8g',
        isLoading: true,
      })
    ).toEqual({ status: 'loading', savedAllocation: 'aws-ec2-8g' });
  });

  it('keeps a saved allocation visible with its reason when the offers read fails', () => {
    const state = resolveReviewComputeState({
      ...base,
      savedAllocation: 'aws-ec2-8g',
      isError: true,
    });

    expect(state.status).toBe('error');
    if (state.status === 'error') {
      expect(state.savedAllocation).toBe('aws-ec2-8g');
      expect(state.savedChoice.allocation).toBe('aws-ec2-8g');
      expect(state.savedChoice.unavailableReason).toBeTruthy();
    }
  });

  it('lists the available choices and keeps a saved allocation that is no longer offered', () => {
    const ready = resolveReviewComputeState({
      ...base,
      savedAllocation: 'aws-ec2-8g',
      capabilities: capabilities([awsOption('m7i.large')]),
    });
    expect(ready.status).toBe('ready');
    if (ready.status === 'ready') {
      expect(ready.choices.map(choice => choice.allocation)).toEqual(['aws-ec2-8g']);
      expect(ready.savedReason).toBeNull();
    }

    const unavailable = resolveReviewComputeState({
      ...base,
      savedAllocation: 'aws-ec2-16g',
      capabilities: capabilities([awsOption('m7i.large')]),
    });
    expect(unavailable.status).toBe('ready');
    if (unavailable.status === 'ready') {
      expect(unavailable.choices.map(choice => choice.allocation)).toEqual([
        'aws-ec2-8g',
        'aws-ec2-16g',
      ]);
      expect(unavailable.savedReason).toMatch(/no longer offered/);
      expect(unavailable.choices[1]?.unavailableReason).toMatch(/no longer offered/);
    }
  });

  it('keeps a retired saved allocation visible when selection itself is disabled', () => {
    const state = resolveReviewComputeState({
      ...base,
      savedAllocation: 'vercel-small',
      capabilities: capabilities([], { enabled: false }),
    });

    expect(state.status).toBe('ready');
    if (state.status === 'ready') {
      expect(state.choices).toHaveLength(1);
      expect(state.choices[0]?.allocation).toBe('vercel-small');
      expect(state.savedReason).toMatch(/not enabled/);
    }
  });
});
