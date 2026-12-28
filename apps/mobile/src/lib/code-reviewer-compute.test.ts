import { describe, expect, it } from 'vitest';

import {
  type ReviewComputeCapabilities,
  reviewComputePickerChoices,
  reviewComputePickerState,
  savedReviewComputeLabel,
  savedReviewComputeReason,
  shouldShowReviewComputeRow,
} from './code-reviewer-compute';

function enabled(options: ReviewComputeCapabilities['options']): ReviewComputeCapabilities {
  return { enabled: true, options };
}

const AWS_4G = {
  allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'c7i.large' },
} as const;

const AWS_8G = {
  allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.large' },
} as const;

const AWS_16G = {
  allocation: { provider: { id: 'aws-ec2', account: 'byoc' }, instanceType: 'm7i.xlarge' },
} as const;

const CONTAINERS_3 = {
  allocation: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
} as const;

describe('review compute offers', () => {
  it('lists review-capable BYOC offers with labels and server unavailability reasons', () => {
    const capabilities = enabled([
      CONTAINERS_3,
      AWS_4G,
      { ...AWS_8G, unavailableReason: 'Connect AWS BYOC in Cloud Agent settings' },
      { ...AWS_16G, repositoryUnavailableReason: 'AWS is not enabled for this repository' },
    ]);

    const choices = reviewComputePickerChoices(capabilities, null);

    expect(choices.map(choice => choice.allocation)).toEqual([
      'aws-ec2-4g',
      'aws-ec2-8g',
      'aws-ec2-16g',
    ]);
    expect(choices.map(choice => choice.label)).toEqual([
      'AWS EC2 · 2 vCPU · 4 GiB',
      'AWS EC2 · 2 vCPU · 8 GiB',
      'AWS EC2 · 4 vCPU · 16 GiB',
    ]);
    expect(choices[0]?.unavailableReason).toBeUndefined();
    expect(choices[1]?.unavailableReason).toEqual({
      kind: 'server',
      message: 'Connect AWS BYOC in Cloud Agent settings',
    });
    expect(choices[2]?.unavailableReason).toEqual({
      kind: 'server',
      message: 'AWS is not enabled for this repository',
    });
  });

  it('offers nothing when sandbox selection is disabled', () => {
    expect(reviewComputePickerChoices({ enabled: false, options: [] }, null)).toEqual([]);
  });

  it('keeps an unavailable saved allocation visible so it can be cleared', () => {
    const choices = reviewComputePickerChoices(enabled([AWS_4G]), 'vercel-small');

    expect(choices.map(choice => choice.allocation)).toEqual(['aws-ec2-4g', 'vercel-small']);
    expect(choices[1]).toEqual({
      allocation: 'vercel-small',
      label: 'vercel-small',
      unavailableReason: {
        kind: 'local',
        key: 'codeReviewer.compute.reasons.notOffered',
      },
    });
  });

  it('keeps a saved Kilo-hosted allocation visible with its label and hosted reason', () => {
    const choices = reviewComputePickerChoices(
      enabled([CONTAINERS_3]),
      'cloudflare-containers-standard-3'
    );

    expect(choices).toEqual([
      {
        allocation: 'cloudflare-containers-standard-3',
        label: 'Cloudflare Containers · 2 vCPU / 8 GiB',
        unavailableReason: {
          kind: 'local',
          key: 'codeReviewer.compute.reasons.hosted',
        },
      },
    ]);
  });
});

describe('saved review compute reason', () => {
  const capabilities = enabled([
    CONTAINERS_3,
    AWS_4G,
    { ...AWS_8G, unavailableReason: 'AWS quota reached' },
  ]);

  it('reports no reason until the offers are known', () => {
    expect(savedReviewComputeReason(undefined, 'aws-ec2-4g')).toBeUndefined();
  });

  it('reports disabled selection', () => {
    expect(savedReviewComputeReason({ enabled: false, options: [] }, 'aws-ec2-4g')).toEqual({
      kind: 'local',
      key: 'codeReviewer.compute.reasons.disabled',
    });
  });

  it('reports a saved allocation that is no longer offered', () => {
    expect(savedReviewComputeReason(capabilities, 'vercel-small')).toEqual({
      kind: 'local',
      key: 'codeReviewer.compute.reasons.notOffered',
    });
  });

  it('reports the offer reason for an unavailable saved allocation', () => {
    expect(savedReviewComputeReason(capabilities, 'aws-ec2-8g')).toEqual({
      kind: 'server',
      message: 'AWS quota reached',
    });
  });

  it('reports the shared hosted reason for a Kilo container saved allocation', () => {
    expect(savedReviewComputeReason(capabilities, 'cloudflare-containers-standard-3')).toEqual({
      kind: 'local',
      key: 'codeReviewer.compute.reasons.hosted',
    });
  });

  it('reports no reason for an offered, available saved allocation', () => {
    expect(savedReviewComputeReason(capabilities, 'aws-ec2-4g')).toBeUndefined();
  });
});

describe('saved review compute label', () => {
  const capabilities = enabled([AWS_4G, CONTAINERS_3]);

  it('resolves the default when nothing is saved', () => {
    expect(savedReviewComputeLabel(capabilities, null)).toBeNull();
  });

  it('labels an offered saved allocation from its offer', () => {
    expect(savedReviewComputeLabel(capabilities, 'aws-ec2-4g')).toBe('AWS EC2 · 2 vCPU · 4 GiB');
  });

  it('falls back to the raw key for an allocation outside the offers', () => {
    expect(savedReviewComputeLabel(capabilities, 'vercel-large')).toBe('vercel-large');
    expect(savedReviewComputeLabel(undefined, 'aws-ec2-8g')).toBe('aws-ec2-8g');
  });
});

describe('compute row visibility', () => {
  it('hides the row when no review-capable offer exists and nothing is saved', () => {
    expect(shouldShowReviewComputeRow(undefined, null)).toBe(false);
    expect(shouldShowReviewComputeRow({ enabled: false, options: [] }, null)).toBe(false);
    expect(shouldShowReviewComputeRow(enabled([CONTAINERS_3]), null)).toBe(false);
    expect(
      shouldShowReviewComputeRow(
        enabled([{ ...AWS_4G, unavailableReason: 'AWS BYOC not connected' }]),
        null
      )
    ).toBe(false);
  });

  it('shows the row when a review-capable offer is available', () => {
    expect(shouldShowReviewComputeRow(enabled([AWS_4G]), null)).toBe(true);
  });

  it('shows the row when a saved allocation exists to clear, even without offers', () => {
    expect(shouldShowReviewComputeRow(undefined, 'aws-ec2-8g')).toBe(true);
    expect(shouldShowReviewComputeRow({ enabled: false, options: [] }, 'aws-ec2-8g')).toBe(true);
  });
});

describe('compute picker states', () => {
  const capabilities = enabled([AWS_4G, CONTAINERS_3]);

  it('distinguishes loading and error', () => {
    expect(
      reviewComputePickerState({
        capabilities: undefined,
        isLoading: true,
        isError: true,
        savedAllocation: null,
      })
    ).toBe('loading');
    expect(
      reviewComputePickerState({
        capabilities: undefined,
        isLoading: false,
        isError: true,
        savedAllocation: null,
      })
    ).toBe('error');
  });

  it('distinguishes empty and happy', () => {
    expect(
      reviewComputePickerState({
        capabilities: enabled([CONTAINERS_3]),
        isLoading: false,
        isError: false,
        savedAllocation: null,
      })
    ).toBe('empty');
    expect(
      reviewComputePickerState({
        capabilities,
        isLoading: false,
        isError: false,
        savedAllocation: null,
      })
    ).toBe('happy');
  });

  it('reports an unavailable saved value even while other offers exist', () => {
    expect(
      reviewComputePickerState({
        capabilities,
        isLoading: false,
        isError: false,
        savedAllocation: 'aws-ec2-8g',
      })
    ).toBe('unavailable');
    expect(
      reviewComputePickerState({
        capabilities: enabled([{ ...AWS_4G, unavailableReason: 'AWS BYOC not connected' }]),
        isLoading: false,
        isError: false,
        savedAllocation: 'aws-ec2-4g',
      })
    ).toBe('unavailable');
    expect(
      reviewComputePickerState({
        capabilities,
        isLoading: false,
        isError: false,
        savedAllocation: 'aws-ec2-4g',
      })
    ).toBe('happy');
  });
});
