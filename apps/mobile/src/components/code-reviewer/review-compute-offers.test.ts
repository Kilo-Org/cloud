import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';

import {
  reviewComputeChoices,
  savedReviewComputeChoice,
  savedReviewComputeReason,
} from './review-compute-offers';

const AWS_4G = {
  allocation: {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'c7i.large',
  },
};

const AWS_8G = {
  allocation: {
    provider: { id: 'aws-ec2', account: 'byoc' },
    instanceType: 'm7i.large',
  },
};

const CLOUDFLARE_STANDARD_3 = {
  allocation: {
    provider: { id: 'cloudflare-containers', account: 'kilo' },
    instanceType: 'standard-3',
  },
};

describe('reviewComputeChoices', () => {
  it('lists offered BYOC allocations with provider and capacity labels', () => {
    const choices = reviewComputeChoices({ enabled: true, options: [AWS_4G] });

    expect(choices).toEqual([{ allocation: 'aws-ec2-4g', label: 'AWS EC2 · 2 vCPU / 4 GiB' }]);
  });

  it('keeps unavailable offers and prefers the offer reason over the repository reason', () => {
    const choices = reviewComputeChoices({
      enabled: true,
      options: [
        {
          ...AWS_4G,
          unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
        {
          ...AWS_8G,
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
      ],
    });

    expect(choices.map(choice => choice.unavailableReason)).toEqual([
      'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
      'AWS is not enabled for this repository',
    ]);
  });

  it('does not offer Kilo-hosted container sizes for reviews', () => {
    expect(reviewComputeChoices({ enabled: true, options: [CLOUDFLARE_STANDARD_3] })).toEqual([]);
    expect(
      reviewComputeChoices({
        enabled: true,
        options: [AWS_4G, CLOUDFLARE_STANDARD_3],
      }).map(choice => choice.allocation)
    ).toEqual(['aws-ec2-4g']);
  });

  it('offers nothing when sandbox selection is disabled', () => {
    expect(reviewComputeChoices({ enabled: false, options: [AWS_4G] })).toEqual([]);
  });
});

describe('savedReviewComputeReason', () => {
  it('reports a saved allocation that is no longer offered', () => {
    expect(savedReviewComputeReason({ enabled: true, options: [AWS_4G] }, 'aws-ec2-8g')).toBe(
      i18n.t('codeReviewer.compute.noLongerOffered')
    );
    expect(savedReviewComputeReason({ enabled: true, options: [AWS_4G] }, 'vercel-small')).toBe(
      i18n.t('codeReviewer.compute.noLongerOffered')
    );
  });

  it('reports disabled selection', () => {
    expect(savedReviewComputeReason({ enabled: false, options: [] }, 'aws-ec2-4g')).toBe(
      i18n.t('codeReviewer.compute.disabledReason')
    );
  });

  it('reports the offer reason for an unavailable saved allocation', () => {
    expect(
      savedReviewComputeReason(
        {
          enabled: true,
          options: [{ ...AWS_4G, unavailableReason: 'AWS BYOC is not connected' }],
        },
        'aws-ec2-4g'
      )
    ).toBe('AWS BYOC is not connected');
  });

  it('reports the shared reason for a Kilo-hosted saved allocation', () => {
    expect(
      savedReviewComputeReason(
        { enabled: true, options: [CLOUDFLARE_STANDARD_3] },
        'cloudflare-containers-standard-3'
      )
    ).toBe(i18n.t('codeReviewer.compute.kiloHostedReason'));
  });
});

describe('savedReviewComputeChoice', () => {
  it('keeps a saved ineligible allocation visible with its label and reason', () => {
    const reason = i18n.t('codeReviewer.compute.kiloHostedReason');
    const choice = savedReviewComputeChoice(
      { enabled: true, options: [CLOUDFLARE_STANDARD_3] },
      'cloudflare-containers-standard-3',
      reason
    );

    expect(choice.allocation).toBe('cloudflare-containers-standard-3');
    expect(choice.label).toBe('Cloudflare Containers · 2 vCPU / 8 GiB');
    expect(choice.unavailableReason).toBe(reason);
  });

  it('keeps a stale saved allocation visible for clearing when selection is disabled', () => {
    const capabilities = { enabled: false, options: [] };
    const choice = savedReviewComputeChoice(
      capabilities,
      'aws-ec2-8g',
      savedReviewComputeReason(capabilities, 'aws-ec2-8g')
    );

    expect(choice).toEqual({
      allocation: 'aws-ec2-8g',
      label: 'aws-ec2-8g',
      unavailableReason: i18n.t('codeReviewer.compute.disabledReason'),
    });
  });

  it('keeps a saved allocation that left the offers visible for clearing', () => {
    const reason = savedReviewComputeReason({ enabled: true, options: [AWS_4G] }, 'aws-ec2-8g');
    const choice = savedReviewComputeChoice(
      { enabled: true, options: [AWS_4G] },
      'aws-ec2-8g',
      reason
    );

    expect(choice).toEqual({
      allocation: 'aws-ec2-8g',
      label: 'aws-ec2-8g',
      unavailableReason: i18n.t('codeReviewer.compute.noLongerOffered'),
    });
  });
});
