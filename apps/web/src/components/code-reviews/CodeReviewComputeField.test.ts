import { describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import {
  ReviewComputeSection,
  reviewComputeChoices,
  savedReviewComputeReason,
} from './CodeReviewComputeField';

Object.assign(globalThis, { React });

const capabilities = {
  enabled: true,
  options: [
    { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
    {
      allocation: getSandboxAllocationRequest('vercel-small'),
      unavailableReason: 'Configure Vercel BYOC in Cloud Agent settings to use Vercel compute',
    },
  ],
};

describe('reviewComputeChoices', () => {
  it('lists offered allocations and keeps an unavailable reason', () => {
    expect(reviewComputeChoices(capabilities).map(choice => choice.allocation)).toEqual([
      'cloudflare-containers-standard-3',
      'vercel-small',
    ]);
    expect(reviewComputeChoices(capabilities)[1].unavailableReason).toContain('Vercel BYOC');
  });

  it('offers nothing when sandbox selection is disabled', () => {
    expect(reviewComputeChoices({ enabled: false, options: [] })).toEqual([]);
  });
});

describe('savedReviewComputeReason', () => {
  it('reports a saved allocation that is no longer offered', () => {
    expect(savedReviewComputeReason(capabilities, 'aws-ec2-8g')).toBe(
      'This compute allocation is no longer offered'
    );
  });

  it('reports disabled selection', () => {
    expect(savedReviewComputeReason({ enabled: false, options: [] }, 'vercel-small')).toBe(
      'Compute selection is not enabled for this organization'
    );
  });

  it('reports the offer reason for an unavailable saved allocation', () => {
    expect(savedReviewComputeReason(capabilities, 'vercel-small')).toContain('Vercel BYOC');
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
        choices: reviewComputeChoices(capabilities),
        savedAllocation: null,
        value: null,
        onChange,
      })
    );

    expect(html).toContain('Compute');
    expect(html).toContain('Kilo default uses the dedicated review compute');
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
