import { describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import {
  ReviewComputeSection,
  reviewComputeChoices,
  savedReviewComputeReason,
} from './CodeReviewComputeField';
import { savedReviewComputeChoice } from './review-compute-offers';

Object.assign(globalThis, { React });

const capabilities = {
  enabled: true,
  options: [
    { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
    {
      allocation: getSandboxAllocationRequest('aws-ec2-4g'),
      unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
    },
  ],
};

describe('reviewComputeChoices', () => {
  it('lists offered BYOC allocations and keeps an unavailable reason', () => {
    expect(reviewComputeChoices(capabilities).map(choice => choice.allocation)).toEqual([
      'aws-ec2-4g',
    ]);
    expect(reviewComputeChoices(capabilities)[0].unavailableReason).toContain('AWS BYOC');
  });

  it('prefers the offer unavailability reason over the repository reason', () => {
    const choices = reviewComputeChoices({
      enabled: true,
      options: [
        {
          allocation: getSandboxAllocationRequest('aws-ec2-4g'),
          unavailableReason: 'Connect AWS BYOC in Cloud Agent settings to use AWS compute',
          repositoryUnavailableReason: 'AWS is not enabled for this repository',
        },
        {
          allocation: getSandboxAllocationRequest('aws-ec2-8g'),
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
    expect(
      reviewComputeChoices({
        enabled: true,
        options: [{ allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') }],
      })
    ).toEqual([]);
  });

  it('offers nothing when sandbox selection is disabled', () => {
    expect(reviewComputeChoices({ enabled: false, options: [] })).toEqual([]);
  });
});

describe('savedReviewComputeReason', () => {
  it.each(['aws-ec2-8g', 'vercel-small'])(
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

  it('keeps a saved ineligible allocation visible with its label and reason', () => {
    const reason =
      'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.';
    const choice = savedReviewComputeChoice(
      capabilities,
      'cloudflare-containers-standard-3',
      reason
    );

    expect(choice.label).toContain('Cloudflare Containers ·');
    expect(choice.unavailableReason).toBe(reason);
  });

  it('reports the shared reason for a Kilo-hosted container saved allocation', () => {
    expect(
      savedReviewComputeReason(
        {
          enabled: true,
          options: [
            { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
          ],
        },
        'cloudflare-containers-standard-3'
      )
    ).toBe(
      'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.'
    );
  });

  it('reports the shared reason for a Kilo-hosted allocation even when the server supplies one', () => {
    expect(
      savedReviewComputeReason(
        {
          enabled: true,
          options: [
            {
              allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
              unavailableReason: 'Server reason',
            },
          ],
        },
        'cloudflare-containers-standard-3'
      )
    ).toBe(
      'Kilo-hosted container sizes are not available for code reviews. Choose Kilo default or a BYOC allocation.'
    );
  });
});

describe('ReviewComputeSection', () => {
  const onChange = jest.fn();

  it('renders nothing for an owner with no offered allocation', () => {
    expect(
      renderToStaticMarkup(
        createElement(ReviewComputeSection, {
          choices: [],
          savedAllocation: null,
          value: null,
          onChange,
        })
      )
    ).toBe('');
  });

  it('renders for an eligible organization', () => {
    const html = renderToStaticMarkup(
      createElement(ReviewComputeSection, {
        choices: reviewComputeChoices({
          enabled: true,
          options: [{ allocation: getSandboxAllocationRequest('aws-ec2-4g') }],
        }),
        savedAllocation: null,
        value: null,
        onChange,
      })
    );

    expect(html).toContain('Compute');
    expect(html).toContain('Kilo default uses the dedicated review compute');
    expect(html).toMatch(/<section[^>]*class="[^"]*rounded-lg[^"]*border[^"]*p-4[^"]*"/);
    expect(html).not.toMatch(/<section[^>]*class="[^"]*border-t/);
  });

  it('uses a top divider when rendered in a flattened layout', () => {
    const html = renderToStaticMarkup(
      createElement(ReviewComputeSection, {
        choices: reviewComputeChoices({
          enabled: true,
          options: [{ allocation: getSandboxAllocationRequest('aws-ec2-4g') }],
        }),
        savedAllocation: null,
        value: null,
        onChange,
        variant: 'divider',
      })
    );

    expect(html).toMatch(/<section[^>]*class="[^"]*border-t[^"]*border-border[^"]*pt-6[^"]*"/);
    expect(html).not.toMatch(/<section[^>]*class="[^"]*rounded-lg/);
  });

  it('renders when only a saved allocation that left the offers remains', () => {
    const html = renderToStaticMarkup(
      createElement(ReviewComputeSection, {
        choices: [
          {
            allocation: 'aws-ec2-8g',
            label: 'AWS EC2',
            unavailableReason: 'This compute allocation is no longer offered',
          },
        ],
        savedAllocation: 'aws-ec2-8g',
        value: 'aws-ec2-8g',
        onChange,
      })
    );

    expect(html).toContain('Compute');
    expect(html).not.toBe('');
  });
});
