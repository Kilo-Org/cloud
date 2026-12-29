import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { isolateBidiText, isolateLtrBidiText } from '@/lib/bidi';
import {
  buildReviewComputeChoices,
  headingWithoutTrailingStop,
  type ReviewComputeCapabilities,
  reviewComputeCurrentLabel,
  reviewComputeSavedNotice,
} from '@/lib/code-reviewer-compute';

const AWS_4G = {
  allocation: {
    provider: { id: 'aws-ec2' as const, account: 'byoc' as const },
    instanceType: 'c7i.large' as const,
  },
} as const;
const AWS_8G = {
  allocation: {
    provider: { id: 'aws-ec2' as const, account: 'byoc' as const },
    instanceType: 'm7i.large' as const,
  },
} as const;
const CONTAINERS_3 = {
  allocation: {
    provider: { id: 'cloudflare-containers' as const, account: 'kilo' as const },
    instanceType: 'standard-3' as const,
  },
} as const;

function capabilities(
  overrides: Partial<ReviewComputeCapabilities> = {}
): ReviewComputeCapabilities {
  return { enabled: true, options: [], ...overrides };
}

describe('buildReviewComputeChoices', () => {
  it('includes review-eligible BYOC offers with readable provider and capacity labels', () => {
    const choices = buildReviewComputeChoices(capabilities({ options: [AWS_4G, AWS_8G] }), null);

    expect(choices).toEqual([
      {
        allocation: 'aws-ec2-4g',
        label: `${isolateBidiText(i18n.t('codeReviewer.compute.provider.awsEc2'))} · ${isolateBidiText(i18n.t('codeReviewer.compute.capacity', { vcpus: 2, memory: 4 }))}`,
      },
      {
        allocation: 'aws-ec2-8g',
        label: `${isolateBidiText(i18n.t('codeReviewer.compute.provider.awsEc2'))} · ${isolateBidiText(i18n.t('codeReviewer.compute.capacity', { vcpus: 2, memory: 8 }))}`,
      },
    ]);
  });

  it('excludes Kilo-hosted container sizes and retired providers', () => {
    const choices = buildReviewComputeChoices(
      capabilities({ options: [CONTAINERS_3, AWS_4G] }),
      null
    );

    expect(choices.map(choice => choice.allocation)).toEqual(['aws-ec2-4g']);
  });

  it('keeps unavailable offers with their reported reason', () => {
    const choices = buildReviewComputeChoices(
      capabilities({
        options: [
          { ...AWS_4G, unavailableReason: 'No capacity right now.' },
          { ...AWS_8G, repositoryUnavailableReason: 'Repository cannot use this size.' },
        ],
      }),
      null
    );

    expect(choices).toEqual([
      expect.objectContaining({
        allocation: 'aws-ec2-4g',
        unavailableReason: 'No capacity right now.',
      }),
      expect.objectContaining({
        allocation: 'aws-ec2-8g',
        unavailableReason: 'Repository cannot use this size.',
      }),
    ]);
  });

  it('preserves a saved allocation absent from the offers so it can be cleared', () => {
    const choices = buildReviewComputeChoices(capabilities({ options: [AWS_4G] }), 'aws-ec2-8g');

    expect(choices.map(choice => choice.allocation)).toEqual(['aws-ec2-4g', 'aws-ec2-8g']);
    expect(choices[1]).toEqual({
      allocation: 'aws-ec2-8g',
      label: isolateLtrBidiText('aws-ec2-8g'),
      unavailableReason: i18n.t('codeReviewer.compute.noLongerOffered'),
    });
  });

  it('preserves a saved allocation when compute selection is disabled', () => {
    const choices = buildReviewComputeChoices(capabilities({ enabled: false }), 'aws-ec2-4g');

    expect(choices).toEqual([
      {
        allocation: 'aws-ec2-4g',
        label: isolateLtrBidiText('aws-ec2-4g'),
        unavailableReason: i18n.t('codeReviewer.compute.selectionDisabled'),
      },
    ]);
  });

  it('returns no choices without capabilities or offers', () => {
    expect(buildReviewComputeChoices(undefined, null)).toEqual([]);
    expect(buildReviewComputeChoices(capabilities(), null)).toEqual([]);
  });
});

describe('reviewComputeCurrentLabel', () => {
  it('uses the saved offer label when the allocation is offered', () => {
    const choices = buildReviewComputeChoices(capabilities({ options: [AWS_4G] }), 'aws-ec2-4g');

    expect(reviewComputeCurrentLabel(choices, 'aws-ec2-4g')).toBe(choices[0]?.label);
  });

  it('falls back to the raw key for a saved-but-unoffered allocation', () => {
    const choices = buildReviewComputeChoices(capabilities(), 'aws-ec2-8g');

    expect(reviewComputeCurrentLabel(choices, 'aws-ec2-8g')).toBe(isolateLtrBidiText('aws-ec2-8g'));
  });

  it('names Kilo default when nothing is saved', () => {
    expect(reviewComputeCurrentLabel([], null)).toBe(i18n.t('codeReviewer.compute.defaultOption'));
  });
});

describe('reviewComputeSavedNotice', () => {
  it('reports the reason a saved allocation is unavailable', () => {
    const choices = buildReviewComputeChoices(
      capabilities({ options: [{ ...AWS_4G, unavailableReason: 'No capacity right now.' }] }),
      'aws-ec2-4g'
    );

    expect(reviewComputeSavedNotice(choices, 'aws-ec2-4g')).toBe(
      i18n.t('codeReviewer.compute.savedUnavailableNotice', {
        reason: isolateBidiText('No capacity right now.'),
      })
    );
  });

  it('terminates a server reason with no trailing punctuation before the next sentence', () => {
    const choices = buildReviewComputeChoices(
      capabilities({
        options: [{ ...AWS_4G, unavailableReason: 'AWS compute setup is not ready' }],
      }),
      'aws-ec2-4g'
    );

    expect(reviewComputeSavedNotice(choices, 'aws-ec2-4g')).toBe(
      i18n.t('codeReviewer.compute.savedUnavailableNotice', {
        reason: isolateBidiText('AWS compute setup is not ready.'),
      })
    );
  });

  it('reports a saved-but-unoffered allocation as no longer offered', () => {
    const choices = buildReviewComputeChoices(capabilities(), 'aws-ec2-8g');

    expect(reviewComputeSavedNotice(choices, 'aws-ec2-8g')).toBe(
      i18n.t('codeReviewer.compute.savedUnavailableNotice', {
        reason: isolateBidiText(i18n.t('codeReviewer.compute.noLongerOffered')),
      })
    );
  });

  it('renders no notice for a usable or absent saved allocation', () => {
    const choices = buildReviewComputeChoices(capabilities({ options: [AWS_4G] }), 'aws-ec2-4g');

    expect(reviewComputeSavedNotice(choices, 'aws-ec2-4g')).toBeNull();
    expect(reviewComputeSavedNotice(choices, null)).toBeNull();
  });
});

describe('headingWithoutTrailingStop', () => {
  it('drops a terminal sentence stop from an error heading', () => {
    expect(headingWithoutTrailingStop('Could not load')).toBe('Could not load');
    expect(headingWithoutTrailingStop('تعذّر التحميل.')).toBe('تعذّر التحميل');
    expect(headingWithoutTrailingStop('تعذّر التحميل۔')).toBe('تعذّر التحميل');
    expect(headingWithoutTrailingStop('无法加载。')).toBe('无法加载');
    expect(headingWithoutTrailingStop('लोड नहीं हो सका।')).toBe('लोड नहीं हो सका');
    expect(headingWithoutTrailingStop('Չհաջողվեց բեռնել։')).toBe('Չհաջողվեց բեռնել');
    expect(headingWithoutTrailingStop('መጫን አልተሳካም።')).toBe('መጫን አልተሳካም');
    expect(headingWithoutTrailingStop('ဖွင့်၍မရပါ။')).toBe('ဖွင့်၍မရပါ');
  });
});
